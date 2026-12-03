#!/usr/bin/env node
/**
 * 隔离核实真实 Codex CLI (`codex app-server`) 原生目标模式（Goals）的协议行为：
 * - 隔离 HOME / CODEX_HOME + localhost-only 假模型（零真实模型调用、零公网访问）
 * - 核实 thread/goal/set | get | clear、thread/goal/updated | cleared
 * - 核实 set 后是否自动启轮、轮末自主续跑、暂停/恢复、tokenBudget 触发 budgetLimited、
 *   origin: "user" 语义、以及跨 app-server 进程 thread/resume 后的持久化状态。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function findCodexBinary() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const candidates = [
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return 'codex';
}

const codexBin = findCodexBinary();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-codex-goal-')));
const home = join(root, 'home');
const codexHome = join(home, '.codex');
const worktree = join(root, 'worktree');
mkdirSync(codexHome, { recursive: true });
mkdirSync(worktree, { recursive: true });
execFileSync('git', ['init', '-q', worktree], { stdio: 'ignore' });

const observedRequests = [];
let responseDelayMs = 0;
let reportUsageTokens = 5;
let callIndex = 0;
let customResponseFn = null;

const fakeServer = createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', async () => {
    const id = ++callIndex;
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const urlPath = (req.url || '').split('?')[0];
    const toolNames = (body.tools || []).map(t => t.name || t.type).filter(Boolean);
    const goalTools = (body.tools || []).filter(t => /goal/i.test(JSON.stringify(t)));
    const lastInput = Array.isArray(body.input) ? body.input.slice(-3) : [];
    observedRequests.push({
      id,
      urlPath,
      model: body.model,
      toolCount: toolNames.length,
      goalToolNames: goalTools.map(t => t.name || t.type),
      goalToolSchemas: goalTools,
      instructionsHasGoal: /goal/i.test(String(body.instructions || '')),
      inputHasGoal: /goal/i.test(JSON.stringify(body.input || '')),
      lastInputSnippet: JSON.stringify(lastInput).slice(0, 600),
    });

    if (responseDelayMs > 0) await delay(responseDelayMs);
    if (!urlPath.includes('/responses')) {
      res.writeHead(404);
      res.end();
      return;
    }

    const sse = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sse('response.created', { response: { id: `r_${id}` } });

    const reply = customResponseFn ? customResponseFn({ id, body, goalTools }) : null;
    if (reply?.functionCall) {
      sse('response.output_item.done', {
        output_index: 0,
        item: {
          id: `fc_${id}`,
          type: 'function_call',
          call_id: `call_${id}`,
          name: reply.functionCall.name,
          arguments: JSON.stringify(reply.functionCall.arguments ?? {}),
          status: 'completed',
        },
      });
    } else {
      const text = reply?.text ?? `Step ${id} completed.`;
      sse('response.output_item.done', {
        output_index: 0,
        item: {
          id: `m_${id}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        },
      });
    }
    const inTok = reportUsageTokens;
    const outTok = reportUsageTokens;
    sse('response.completed', {
      response: {
        id: `r_${id}`,
        usage: {
          input_tokens: inTok,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: outTok,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: inTok + outTok,
        },
      },
    });
    res.end();
  });
});

await new Promise(resolve => fakeServer.listen(0, '127.0.0.1', resolve));
const port = fakeServer.address().port;

const providerArgs = [
  '-c', 'model_provider="cockpit_probe"',
  '-c', 'model="gpt-test"',
  '-c', 'model_providers.cockpit_probe.name="Local fake model"',
  '-c', `model_providers.cockpit_probe.base_url="http://127.0.0.1:${port}/v1"`,
  '-c', 'model_providers.cockpit_probe.env_key="OPENAI_API_KEY"',
  '-c', 'model_providers.cockpit_probe.wire_api="responses"',
  '-c', 'features.respect_system_proxy=false',
  '-c', 'features.system_proxy_fallback=false',
  '-c', 'features.unbounded_connection_retries=false',
  '-c', 'model_providers.cockpit_probe.request_max_retries=0',
  '-c', 'model_providers.cockpit_probe.stream_max_retries=0',
  '-c', 'otel.metrics_exporter="none"',
];

const fakeEnv = {
  PATH: process.env.PATH,
  HOME: home,
  CODEX_HOME: codexHome,
  TMPDIR: root,
  OPENAI_API_KEY: ['local', 'probe', 'only'].join('-'),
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

const children = new Set();
const alive = c => c && c.exitCode === null && c.signalCode === null;

function launchAppServer() {
  const args = ['--disable', 'plugins', 'app-server', ...providerArgs];
  const child = canNestedSandbox
    ? spawn('/usr/bin/sandbox-exec', ['-p', sandboxProfile, codexBin, ...args], { cwd: worktree, env: fakeEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(codexBin, args, { cwd: worktree, env: fakeEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  return child;
}

async function stopChild(child) {
  if (!alive(child)) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  if (await Promise.race([exited.then(() => false), delay(1500).then(() => true)])) child.kill('SIGKILL');
  await exited;
}

async function until(fn, desc, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(30);
  }
  throw new Error(`Timeout waiting for: ${desc}`);
}

class CodexClient {
  nextId = 1;
  pending = new Map();
  turnsStarted = [];
  turnsCompleted = [];
  goalUpdates = [];
  goalCleared = [];
  allMethods = [];
  stderr = '';

  constructor() {
    this.child = launchAppServer();
    let buf = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', d => { this.stderr = (this.stderr + d).slice(-4000); });
    this.child.stdout.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.method) {
          this.allMethods.push(msg.method);
          if (msg.method === 'turn/started') this.turnsStarted.push(msg.params);
          if (msg.method === 'turn/completed') this.turnsCompleted.push(msg.params);
          if (msg.method === 'thread/goal/updated') this.goalUpdates.push(msg.params);
          if (msg.method === 'thread/goal/cleared') this.goalCleared.push(msg.params);
          if (msg.id !== undefined) {
            this.send({ id: msg.id, error: { code: -32601, message: 'probe stub' } });
          }
        } else if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (!entry) continue;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(Object.assign(new Error(String(msg.error.message ?? 'RPC error')), { code: msg.error.code, data: msg.error.data }));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  send(obj) { this.child.stdin.write(`${JSON.stringify(obj)}\n`); }
  rpc(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, 15_000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  async initialize() {
    await this.rpc('initialize', { clientInfo: { name: 'cockpit-goal-probe', title: 'Goal probe', version: '1' } });
    this.send({ method: 'initialized' });
  }
}

const report = {
  codexBin,
  version: execFileSync(codexBin, ['--version'], { encoding: 'utf8', env: fakeEnv }).trim(),
  nestedSandbox: canNestedSandbox,
  checks: {},
};

try {
  const c1 = new CodexClient();
  await c1.initialize();
  const started = await c1.rpc('thread/start', { cwd: worktree, approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  const threadId = started.thread.id;
  report.checks.threadStartGoalField = 'goal' in (started.thread || {}) ? started.thread.goal : '(absent)';

  // 1. Check initial thread/goal/get
  const initialGet = await c1.rpc('thread/goal/get', { threadId });
  assert.equal(initialGet.goal, null, 'initial goal should be null');
  report.checks.initialGet = initialGet;

  // 2. Check thread/goal/set WITHOUT origin (provenance requirement!)
  let setWithoutOrigin;
  try {
    const res = await c1.rpc('thread/goal/set', { threadId, objective: 'No origin test', status: 'active' });
    setWithoutOrigin = { ok: true, goal: res.goal };
  } catch (err) {
    setWithoutOrigin = { ok: false, code: err.code, message: err.message };
  }
  await delay(500);
  if (setWithoutOrigin.ok) {
    await c1.rpc('thread/goal/clear', { threadId, origin: 'user' }).catch(() => {});
    await until(() => c1.turnsCompleted.length >= c1.turnsStarted.length, 'setWithoutOrigin turns settled');
  }
  report.checks.setWithoutOrigin = setWithoutOrigin;

  // 3. Set goal WITH origin: 'user' on clean idle thread and observe auto-start + autonomous multi-turn loop!
  // Let fake model reply plain text on turn 1 (without completing goal), then observe whether Codex auto-starts turn 2!
  const reqsBeforeSet = observedRequests.length;
  const turnsBeforeSet = c1.turnsStarted.length;
  const completedBeforeSet = c1.turnsCompleted.length;
  const updatesBeforeSet = c1.goalUpdates.length;
  responseDelayMs = 150;
  const setRes = await c1.rpc('thread/goal/set', {
    threadId,
    origin: 'user',
    objective: 'Fix all performance bottlenecks until benchmarks pass',
    status: 'active',
    tokenBudget: 50000,
  });
  // Wait for at least 1 turn to complete, then observe up to 2.5s for autonomous turn #2
  await until(() => c1.turnsCompleted.length > completedBeforeSet, 'auto-started goal turn 1 completed');
  await delay(2200);
  // Pause to stop further autonomous turns
  const pauseRes = await c1.rpc('thread/goal/set', { threadId, origin: 'user', status: 'paused' });
  await until(() => c1.turnsCompleted.length >= c1.turnsStarted.length, 'all goal turns completed');
  const setTurnSlice = c1.turnsCompleted.slice(completedBeforeSet);
  assert.ok(observedRequests.length > reqsBeforeSet, 'fake model must have received at least one request');
  report.checks.setAndAutonomousLoop = {
    goal: setRes.goal,
    autoStartedTurnsCount: c1.turnsStarted.length - turnsBeforeSet,
    completedTurns: setTurnSlice.map(t => ({ id: t.turn?.id, status: t.turn?.status, error: t.turn?.error })),
    goalUpdates: c1.goalUpdates.slice(updatesBeforeSet).map(u => ({
      turnId: u.turnId,
      status: u.goal?.status,
      tokensUsed: u.goal?.tokensUsed,
      timeUsedSeconds: u.goal?.timeUsedSeconds,
    })),
    pausedGoal: pauseRes.goal,
    modelObservedRequests: observedRequests.slice(reqsBeforeSet).map(r => ({
      id: r.id,
      goalToolNames: r.goalToolNames,
      instructionsHasGoal: r.instructionsHasGoal,
      inputHasGoal: r.inputHasGoal,
      lastInputSnippet: r.lastInputSnippet,
    })),
    firstGoalToolSchemas: observedRequests.slice(reqsBeforeSet).find(r => r.goalToolSchemas.length)?.goalToolSchemas ?? [],
  };

  // 4. Test mid-turn pause behavior (does pausing while turn is in-flight interrupt or let it complete?)
  responseDelayMs = 900;
  const completedBeforeMidPause = c1.turnsCompleted.length;
  const startedBeforeMidPause = c1.turnsStarted.length;
  await c1.rpc('thread/goal/set', { threadId, origin: 'user', status: 'active' });
  await until(() => c1.turnsStarted.length > startedBeforeMidPause, 'resumed goal auto-started a turn');
  await delay(200);
  const midPauseRes = await c1.rpc('thread/goal/set', { threadId, origin: 'user', status: 'paused' });
  await until(() => c1.turnsCompleted.length >= c1.turnsStarted.length, 'mid-turn pause turn settled');
  const midPauseTurns = c1.turnsCompleted.slice(completedBeforeMidPause);
  responseDelayMs = 0;
  report.checks.midTurnPause = {
    autoStartedOnResume: c1.turnsStarted.length - startedBeforeMidPause,
    pauseStatus: midPauseRes.goal.status,
    inFlightTurnsFinalStatuses: midPauseTurns.map(t => ({ id: t.turn?.id, status: t.turn?.status, error: t.turn?.error })),
  };

  // 5. Test tokenBudget -> budgetLimited (clear old goal first so tokensUsed resets to 0!)
  await c1.rpc('thread/goal/clear', { threadId, origin: 'user' });
  reportUsageTokens = 500;
  const completedBeforeBudget = c1.turnsCompleted.length;
  const startedBeforeBudget = c1.turnsStarted.length;
  const budgetSet = await c1.rpc('thread/goal/set', {
    threadId,
    origin: 'user',
    objective: 'Budget limit check',
    status: 'active',
    tokenBudget: 100,
  });
  if (budgetSet.goal.status === 'active') {
    await until(() => c1.turnsCompleted.length > completedBeforeBudget, 'budget turn completed');
    await delay(800);
    await until(() => c1.turnsCompleted.length >= c1.turnsStarted.length, 'budget turns settled');
  }
  const afterBudgetGet = await c1.rpc('thread/goal/get', { threadId });
  report.checks.tokenBudget = {
    setGoal: budgetSet.goal,
    turnsStarted: c1.turnsStarted.length - startedBeforeBudget,
    afterTurnGoal: afterBudgetGet.goal,
  };
  reportUsageTokens = 5;

  // 6. Test persistence across app-server restart (thread/resume + thread/goal/get)
  await c1.rpc('thread/goal/set', {
    threadId,
    origin: 'user',
    objective: 'Persisted goal across restart',
    status: 'paused',
    tokenBudget: 12345,
  });
  await stopChild(c1.child);

  const c2 = new CodexClient();
  await c2.initialize();
  const resumed = await c2.rpc('thread/resume', { threadId, cwd: worktree, approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  const resumedGet = await c2.rpc('thread/goal/get', { threadId });
  report.checks.resumePersistence = {
    resumeResponseHasGoal: 'goal' in (resumed || {}) || 'goal' in (resumed?.thread || {}),
    resumedGoalGet: resumedGet.goal,
  };

  // 7. Test clear WITHOUT origin vs WITH origin: 'user'
  let clearWithoutOrigin;
  try {
    const r = await c2.rpc('thread/goal/clear', { threadId });
    clearWithoutOrigin = { ok: true, result: r };
  } catch (err) {
    clearWithoutOrigin = { ok: false, code: err.code, message: err.message };
  }
  if (clearWithoutOrigin.ok) {
    await c2.rpc('thread/goal/set', { threadId, origin: 'user', objective: 'Clear with origin test', status: 'paused' });
  }
  const clearedBefore = c2.goalCleared.length;
  const clearWithOrigin = await c2.rpc('thread/goal/clear', { threadId, origin: 'user' });
  await delay(200);
  const afterClearGet = await c2.rpc('thread/goal/get', { threadId });
  report.checks.clear = {
    clearWithoutOrigin,
    clearWithOrigin,
    goalClearedNotifications: c2.goalCleared.length - clearedBefore,
    afterClearGet: afterClearGet.goal,
  };

  await stopChild(c2.child);
  report.passed = true;
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error('PARTIAL REPORT:', JSON.stringify(report, null, 2));
  throw err;
} finally {
  for (const child of children) await stopChild(child).catch(() => {});
  fakeServer.closeAllConnections();
  await new Promise(resolve => fakeServer.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
