#!/usr/bin/env node
/**
 * 隔离核实真实 Antigravity CLI (`agy acp`) 原生 `/goal` 的协议行为：
 * - 隔离 HOME + localhost-only 假模型（零真实模型调用、零公网访问）
 * - 核实：
 *   1. ACP `available_commands_update` 是否上报 `goal`；
 *   2. `session/prompt` 发送 `/goal <任务>` 时，agy 是否注入目标模式提示词与 `<!-- GOAL_COMPLETE -->` 约定；
 *   3. 模型首轮未输出 `<!-- GOAL_COMPLETE -->` 时，`NewGoalStopHook` 是否在同一 `session/prompt` 内自动续跑；
 *   4. 模型输出 `<!-- GOAL_COMPLETE -->` 后是否正常结束，且后续普通 prompt 不再触发旧目标循环；
 *   5. 运行中发送 `session/cancel` 是否干净打断退出目标循环，且后续普通 prompt 不再残留旧目标。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const agyBin = process.env.AGY_BIN || execFileSync('which', ['agy'], { encoding: 'utf8' }).trim();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-agy-goal-')));
const home = join(root, 'home');
const worktree = join(root, 'worktree');
mkdirSync(join(home, 'app'), { recursive: true });
mkdirSync(join(home, 'gemini'), { recursive: true });
mkdirSync(worktree, { recursive: true });
execFileSync('git', ['init', '-q', worktree], { stdio: 'ignore' });

const observedRequests = [];
let callIndex = 0;
let scenario = 'loop-then-complete'; // 'loop-then-complete' | 'normal' | 'cancel-via-marker' | 'slow-cancel'
let mainCallsInScenario = 0;

const fakeServer = createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', async () => {
    const id = ++callIndex;
    const urlPath = (req.url || '').split('?')[0];
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const bodyText = JSON.stringify(body);
    const contents = Array.isArray(body.contents) ? body.contents : [];
    const lastContent = contents.at(-1);
    const isStream = urlPath.includes(':streamGenerateContent');
    const isMainAgentCall = bodyText.includes('<USER_REQUEST>');

    if (!urlPath.includes(':streamGenerateContent') && !urlPath.includes(':generateContent')) {
      res.writeHead(404);
      res.end();
      return;
    }

    let replyText;
    if (!isMainAgentCall) {
      replyText = 'Perf Audit';
    } else if (scenario === 'loop-then-complete') {
      mainCallsInScenario++;
      replyText = mainCallsInScenario === 1
        ? 'Iteration 1 progress: still investigating.'
        : 'Iteration 2 complete: all checks pass.\n<!-- GOAL_COMPLETE -->';
    } else if (scenario === 'cancel-via-marker') {
      mainCallsInScenario++;
      replyText = 'Goal cancelled as requested.\n<!-- GOAL_CANCELLED -->';
    } else if (scenario === 'slow-cancel') {
      mainCallsInScenario++;
      await delay(1200);
      replyText = `Slow iteration ${mainCallsInScenario}, not done yet.`;
    } else {
      mainCallsInScenario++;
      replyText = `Normal reply #${id}.`;
    }

    observedRequests.push({
      id,
      scenario,
      isMainAgentCall,
      urlPath,
      hasGoalPromptInjection: bodyText.includes('marked this task with /goal') || bodyText.includes('GOAL_COMPLETE'),
      lastContentSnippet: JSON.stringify(lastContent || '').slice(0, 400),
      replyText,
    });

    const chunk = {
      candidates: [{ content: { role: 'model', parts: [{ text: replyText }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 12, totalTokenCount: 27 },
    };
    if (isStream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(chunk));
    }
  });
});

await new Promise(resolve => fakeServer.listen(0, '127.0.0.1', resolve));
const port = fakeServer.address().port;

const fakeEnv = {
  PATH: process.env.PATH,
  HOME: home,
  TMPDIR: root,
  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
  GEMINI_API_KEY: ['probe', 'fake', 'key'].join('-'),
  AGENT_OS_GEMINI_MODEL: 'gemini-test',
  AGENT_OS_GEMINI_SMALL_MODEL: 'gemini-test',
  HTTP_PROXY: '',
  HTTPS_PROXY: '',
  http_proxy: '',
  https_proxy: '',
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
};

const sandboxProfile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}") (literal "/dev/null")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:${port}"))`;
const canNestedSandbox = process.platform === 'darwin'
  && spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile, '/usr/bin/true'], { stdio: 'ignore' }).status === 0;

const acpArgs = ['acp', '--app-data-dir', 'app', '--gemini-dir', 'gemini', '--log-file', join(root, 'agy.log')];
const acp = canNestedSandbox
  ? spawn('/usr/bin/sandbox-exec', ['-p', sandboxProfile, agyBin, ...acpArgs], { cwd: worktree, env: fakeEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  : spawn(agyBin, acpArgs, { cwd: worktree, env: fakeEnv, stdio: ['pipe', 'pipe', 'pipe'] });

const pending = new Map();
const updates = [];
let availableCommands = [];
let nextId = 1;
let stderr = '';
let buf = '';

function send(msg) { acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`); }
function rpc(method, params, timeoutMs = 25_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer, method });
    send({ id, method, params });
  });
}

acp.stdout.setEncoding('utf8');
acp.stderr.setEncoding('utf8');
acp.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
acp.stdout.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && msg.method) {
      send({ id: msg.id, error: { code: -32601, message: 'probe stub' } });
    } else if (msg.id !== undefined) {
      const item = pending.get(msg.id);
      if (!item) continue;
      clearTimeout(item.timer);
      pending.delete(msg.id);
      if (msg.error) item.reject(Object.assign(new Error(`${item.method}: ${msg.error.message ?? 'RPC error'}`), { code: msg.error.code }));
      else item.resolve(msg.result);
    } else if (msg.method === 'session/update') {
      const u = msg.params?.update;
      updates.push(u);
      if (u?.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
        availableCommands = u.availableCommands;
      }
    }
  }
});

const report = {
  agyBin,
  version: execFileSync(agyBin, ['--version'], { encoding: 'utf8', env: fakeEnv }).trim(),
  nestedSandbox: canNestedSandbox,
  checks: {},
};

try {
  await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
  await rpc('authenticate', { methodId: 'gemini-api-key' });
  const session = await rpc('session/new', { cwd: worktree, mcpServers: [] });
  await delay(300);

  report.checks.sessionMeta = {
    sessionId: session.sessionId,
    modes: session.modes ?? null,
    configOptionIds: (session.configOptions ?? []).map(c => c.id),
    availableCommandNames: availableCommands.map(c => c.name),
    hasGoalCommand: availableCommands.some(c => c.name === 'goal'),
  };

  // 1. Send `/goal <task>` and observe NewGoalStopHook loop -> GOAL_COMPLETE
  scenario = 'loop-then-complete';
  mainCallsInScenario = 0;
  const uStart1 = updates.length;
  const rStart1 = observedRequests.length;
  const p1 = await rpc('session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: '/goal Audit and fix all performance bottlenecks' }],
  });
  const reqs1 = observedRequests.slice(rStart1).filter(r => r.isMainAgentCall);
  const upd1 = updates.slice(uStart1);
  report.checks.goalLoopAndComplete = {
    stopReason: p1?.stopReason,
    mainModelCallsCount: reqs1.length,
    injectedGoalInstructions: reqs1.some(r => r.hasGoalPromptInjection),
    requests: reqs1,
    updateKinds: [...new Set(upd1.map(u => u?.sessionUpdate))],
    agentChunks: upd1
      .filter(u => u?.sessionUpdate === 'agent_message_chunk')
      .map(u => u.content?.text ?? '')
      .join(''),
  };

  // 2. Follow-up normal prompt should run only once (no lingering goal hook!)
  scenario = 'normal';
  mainCallsInScenario = 0;
  const rStart2 = observedRequests.length;
  const p2 = await rpc('session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: 'Just say hello once.' }],
  });
  report.checks.postCompleteNormalPrompt = {
    stopReason: p2?.stopReason,
    mainModelCallsCount: observedRequests.slice(rStart2).filter(r => r.isMainAgentCall).length,
  };

  // 3. Cancel active `/goal` mid-turn via session/cancel, then test whether a cancel prompt emitting <!-- GOAL_CANCELLED --> cleanly exits the lingering goal!
  scenario = 'slow-cancel';
  mainCallsInScenario = 0;
  const rStart3 = observedRequests.length;
  const p3Promise = rpc('session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: '/goal Long overnight refactor that will be cancelled' }],
  }).catch(err => ({ error: err.message }));
  await delay(500);
  send({ method: 'session/cancel', params: { sessionId: session.sessionId } });
  const p3 = await p3Promise;
  await delay(200);

  // Now explicitly cancel the goal via follow-up message (simulating user/host asking agy to cancel -> <!-- GOAL_CANCELLED -->)
  scenario = 'cancel-via-marker';
  mainCallsInScenario = 0;
  const rStartCancel = observedRequests.length;
  const pCancel = await rpc('session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: 'Please stop and cancel the current goal.' }],
  });

  // Follow-up normal prompt after GOAL_CANCELLED should run exactly once!
  scenario = 'normal';
  mainCallsInScenario = 0;
  const rStart4 = observedRequests.length;
  const p4 = await rpc('session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: 'Post-cancel normal check.' }],
  });
  report.checks.cancelAndPostCancel = {
    sessionCancelResult: p3,
    callsDuringCancelledGoal: observedRequests.slice(rStart3, rStartCancel).filter(r => r.isMainAgentCall).length,
    explicitCancelStopReason: pCancel?.stopReason,
    explicitCancelModelCalls: observedRequests.slice(rStartCancel, rStart4).filter(r => r.isMainAgentCall).length,
    postCancelNormalStopReason: p4?.stopReason,
    postCancelNormalModelCalls: observedRequests.slice(rStart4).filter(r => r.isMainAgentCall).length,
  };

  report.passed = true;
  console.log(JSON.stringify(report, null, 2));
} finally {
  try { acp.kill('SIGTERM'); } catch {}
  await delay(200);
  try { acp.kill('SIGKILL'); } catch {}
  fakeServer.closeAllConnections();
  await new Promise(resolve => fakeServer.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
