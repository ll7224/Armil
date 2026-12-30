#!/usr/bin/env node
/**
 * 隔离核实真实 Claude Code (`-p stream-json`) 经仓库真实 `agent-os-relay` 作为协作父/子会话的行为：
 * - 隔离 HOME / CLAUDE_CONFIG_DIR + localhost-only 假模型（零真实模型调用、零公网访问）
 * - 核实：
 *   1. 注入环境变量（`YANSHI_COLLAB_*`）透传与 HTTP / UDS / File-Box 三通道 IPC；
 *   2. `--permission-mode auto`（含 `--allowedTools "Bash(yanshi-collab-probe*)"` 对比）下调用轻 CLI 是否免额外审批；
 *   3. 子会话 `--disallowedTools Edit,Write,NotebookEdit` 是否真正从模型 `tools` schema 移除写文件工具，同时保留 `Bash`；
 *   4. 非阻塞派发后父会话停机休眠再 `--resume <sessionId>` 唤醒接收 `[协作回传]` 与 `local-snapshots.cjs` 兼容；
 *   5. 子会话停机后 `--resume <childSessionId>` 续接复检是否保留首轮校验上下文；
 *   6. 子会话以 default + stdio 经过真实宿主审批逻辑，跨轮生成、运行临时脚本不需要人工点击。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tsImport } from 'tsx/esm/api';

const { receiveApproval } = await tsImport('../../../src/task-center/delegation-approvals.ts', import.meta.url);
const { AttemptInbox, claudeApprovalRequest } = await tsImport('../../../src/task-center/live-input.ts', import.meta.url);

const claudeBin = process.env.CLAUDE_BIN || execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-claude-delegation-')));
const home = join(root, 'home');
const worktree = join(root, 'worktree');
const binDir = join(root, 'bin');
const collabDir = join(root, 'collab-ipc');
const verificationDir = join(root, 'verification');
const verificationCommands = new Map([
  ['child-readonly', `mkdir -p "${verificationDir}" && cd "${verificationDir}" && cat > probe.mjs <<'CODE'
const check = () => 'ARMIL_VERIFICATION_OK';
console.log(check());
CODE`],
  ['child-resume-recheck', `for s in probe; do node "${verificationDir}/$s.mjs"; done`],
]);
const udsPath = join(root, 'collab.sock');
mkdirSync(home, { recursive: true });
mkdirSync(worktree, { recursive: true });
mkdirSync(binDir, { recursive: true });
mkdirSync(collabDir, { recursive: true });

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(worktree, 'init');
git(worktree, 'config', 'user.email', 'probe@example.invalid');
git(worktree, 'config', 'user.name', 'Delegation Probe');
writeFileSync(join(worktree, 'app.ts'), 'export const v = 1;\n');
git(worktree, 'add', '.');
git(worktree, 'commit', '-m', 'init');
const baseHead = git(worktree, 'rev-parse', 'HEAD');

const helperPath = join(binDir, 'yanshi-collab-probe');
writeFileSync(helperPath, `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

async function testHttp(url) {
  if (!url) return { ok: false, error: 'missing url' };
  return new Promise(resolve => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, timeout: 2500 }, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, body }));
    });
    req.on('error', err => resolve({ ok: false, code: err.code, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end(JSON.stringify({ kind: 'http-probe' }));
  });
}

async function testUds(sockPath) {
  if (!sockPath) return { ok: false, error: 'missing sockPath' };
  return new Promise(resolve => {
    const sock = net.createConnection(sockPath);
    let data = '';
    const timer = setTimeout(() => { sock.destroy(); resolve({ ok: false, error: 'timeout' }); }, 2500);
    sock.on('connect', () => { sock.write(JSON.stringify({ kind: 'uds-probe' }) + '\\n'); });
    sock.on('data', chunk => {
      data += chunk.toString('utf8');
      if (data.includes('\\n')) { clearTimeout(timer); sock.end(); resolve({ ok: true, reply: data.trim() }); }
    });
    sock.on('error', err => { clearTimeout(timer); resolve({ ok: false, code: err.code, error: err.message }); });
  });
}

async function testFileBox(dir) {
  if (!dir) return { ok: false, error: 'missing dir' };
  try {
    const id = 'req-' + Date.now() + '-' + process.pid;
    const reqFile = path.join(dir, id + '.req.json');
    const tmpFile = reqFile + '.tmp';
    const resFile = path.join(dir, id + '.res.json');
    fs.writeFileSync(tmpFile, JSON.stringify({ id, to: 'codex', mode: 'readonly', task: 'verify' }), 'utf8');
    fs.renameSync(tmpFile, reqFile);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (fs.existsSync(resFile)) return { ok: true, res: JSON.parse(fs.readFileSync(resFile, 'utf8')) };
      await new Promise(r => setTimeout(r, 30));
    }
    return { ok: false, error: 'response timeout' };
  } catch (err) {
    return { ok: false, code: err.code, error: err.message };
  }
}

(async () => {
  const envReport = {
    hasCollabDir: Boolean(process.env.YANSHI_COLLAB_DIR),
    hasCollabHttp: Boolean(process.env.YANSHI_COLLAB_HTTP),
    hasCollabUds: Boolean(process.env.YANSHI_COLLAB_UDS),
    hasCollabToken: Boolean(process.env.YANSHI_COLLAB_TOKEN),
    hasCollabSessionRef: Boolean(process.env.YANSHI_COLLAB_SESSION_REF),
    hasCollabNonce: Boolean(process.env.YANSHI_COLLAB_NONCE),
  };
  const [httpRes, udsRes, fileBoxRes] = await Promise.all([
    testHttp(process.env.YANSHI_COLLAB_HTTP),
    testUds(process.env.YANSHI_COLLAB_UDS),
    testFileBox(process.env.YANSHI_COLLAB_DIR),
  ]);
  process.stdout.write(JSON.stringify({ envReport, httpRes, udsRes, fileBoxRes }) + '\\n');
})();
`, 'utf8');
chmodSync(helperPath, 0o755);

let httpHits = 0;
const collabHttpServer = createHttpServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    httpHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ delegationId: `d_http_${httpHits}` }));
  });
});
await new Promise(resolve => collabHttpServer.listen(0, '127.0.0.1', resolve));
const collabHttpPort = collabHttpServer.address().port;

let udsHits = 0;
const collabUdsServer = createNetServer(sock => {
  let buf = '';
  sock.on('data', chunk => {
    buf += chunk.toString('utf8');
    if (buf.includes('\n')) {
      udsHits++;
      sock.end(JSON.stringify({ delegationId: `d_uds_${udsHits}` }) + '\n');
    }
  });
});
await new Promise(resolve => collabUdsServer.listen(udsPath, resolve));
chmodSync(udsPath, 0o666);

let fileBoxHits = 0;
const fileBoxTimer = setInterval(() => {
  try {
    for (const name of readdirSync(collabDir)) {
      if (!name.endsWith('.req.json')) continue;
      const reqPath = join(collabDir, name);
      const resPath = join(collabDir, name.replace(/\.req\.json$/, '.res.json'));
      if (existsSync(resPath)) continue;
      const payload = JSON.parse(readFileSync(reqPath, 'utf8'));
      fileBoxHits++;
      const tmp = `${resPath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ delegationId: `d_file_${fileBoxHits}`, echo: payload.to }), 'utf8');
      renameSync(tmp, resPath);
    }
  } catch {}
}, 25);

const observedRequests = [];
const allHttpUrls = [];
let totalCalls = 0;
let scenario = 'parent-delegate';

const fakeServer = createHttpServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const urlPath = (req.url || '').split('?')[0];
    allHttpUrls.push(`${req.method} ${urlPath}`);
    if (urlPath.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"input_tokens":10}');
      return;
    }
    if (!urlPath.startsWith('/v1/messages')) {
      res.writeHead(404);
      res.end();
      return;
    }
    const id = ++totalCalls;
    const body = JSON.parse(raw);
    const msgs = body.messages || [];
    let toolResult;
    for (let i = msgs.length - 1; i >= 0 && !toolResult; i--) {
      if (Array.isArray(msgs[i]?.content)) {
        toolResult = msgs[i].content.find(b => b.type === 'tool_result');
      }
    }
    const toolNames = (body.tools || []).map(t => t.name);
    const isClassifier = !Array.isArray(body.tools) || body.tools.length === 0;

    observedRequests.push({
      id,
      scenario,
      isClassifier,
      toolNames,
      hasToolResult: Boolean(toolResult),
      toolResultSnippet: toolResult ? JSON.stringify(toolResult.content).slice(0, 2000) : undefined,
      messagesText: JSON.stringify(msgs),
    });

    if (isClassifier) {
      const replyText = JSON.stringify({ should_block: false, reason: 'safe probe' });
      if (body.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: replyText }], stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      sse('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: replyText } });
      sse('content_block_stop', { index: 0 });
      sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } });
      sse('message_stop', {});
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const sse = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    sse('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1 } } });

    const command = scenario === 'parent-delegate' && !toolResult ? 'yanshi-collab-probe' : verificationCommands.get(scenario);
    if (command && toolNames.includes('Bash')) {
      verificationCommands.delete(scenario);
      sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: {} } });
      sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'delegate probe' }) } });
      sse('content_block_stop', { index: 0 });
      sse('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } });
    } else {
      const replyText = scenario === 'parent-delegate'
        ? 'Delegation submitted; waiting.\n状态：完成'
        : scenario === 'parent-wakeup'
          ? 'Wakeup received and finished.\n状态：完成'
          : scenario === 'child-readonly'
            ? 'Readonly audit complete: found 2 issues.\n状态：完成'
            : 'Re-verification complete.\n状态：完成';
      sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: replyText } });
      sse('content_block_stop', { index: 0 });
      sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } });
    }
    sse('message_stop', {});
    res.end();
  });
});

await new Promise(resolve => fakeServer.listen(0, '127.0.0.1', resolve));
const fakePort = fakeServer.address().port;

const fakeKey = ['probe', 'fake', 'key'].join('-');
const fakeEnv = {
  PATH: `${binDir}:${process.env.PATH}`,
  HOME: home,
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  TMPDIR: root,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${fakePort}`,
  ANTHROPIC_API_KEY: fakeKey,
  ANTHROPIC_AUTH_TOKEN: fakeKey,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  YANSHI_COLLAB_DIR: collabDir,
  YANSHI_COLLAB_HTTP: `http://127.0.0.1:${collabHttpPort}/delegate`,
  YANSHI_COLLAB_UDS: udsPath,
  YANSHI_COLLAB_TOKEN: 'probe-token-value',
  YANSHI_COLLAB_SESSION_REF: 'stage-parent-claude',
  YANSHI_COLLAB_NONCE: 'probe-nonce-value',
  HTTP_PROXY: '',
  HTTPS_PROXY: '',
  http_proxy: '',
  https_proxy: '',
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
};

const children = new Set();
const alive = c => c && c.exitCode === null && c.signalCode === null;

async function until(fn, desc, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(40);
  }
  const msg = typeof desc === 'function' ? desc() : desc;
  throw new Error(`timeout waiting for ${msg}`);
}

function launchRelaySession(name, { sessionId, resume, readonly = false, extraArgs = [] }) {
  const ctrl = join(root, `ctrl-${name}`);
  const inbox = new AttemptInbox(ctrl);
  const env = readonly ? Object.fromEntries(Object.entries(fakeEnv).filter(([key]) => !key.startsWith('YANSHI_COLLAB_'))) : fakeEnv;
  copyFileSync(resolve('scripts/cockpit/agent-os-relay'), join(ctrl, 'relay.cjs'));
  copyFileSync(resolve('scripts/cockpit/local-snapshots.cjs'), join(ctrl, 'local-snapshots.cjs'));
  writeFileSync(join(ctrl, 'local.json'), JSON.stringify({
    engine: 'claude-code',
    sessionId,
    worktree,
    base: baseHead,
    isGitRepo: true,
    controlDir: ctrl,
  }));
  const cmd = [
    claudeBin, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--replay-user-messages', '--allow-dangerously-skip-permissions',
    '--permission-mode', readonly ? 'default' : 'auto', '--permission-prompt-tool', 'stdio',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', JSON.stringify({ env }),
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
    ...extraArgs,
  ];
  writeFileSync(join(ctrl, 'relay-command.json'), JSON.stringify({ command: cmd }));
  const logFile = join(ctrl, 'stdout.log');
  const child = spawn(process.execPath, [join(ctrl, 'relay.cjs'), ctrl, '--local'], {
    cwd: worktree,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  const events = [];
  const canUseTool = [];
  const sendLine = obj => inbox.send(JSON.stringify(obj));
  let buf = '';
  let stderrBuf = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderrBuf = (stderrBuf + chunk).slice(-4000); });
  child.stdout.on('data', chunk => {
    writeFileSync(logFile, chunk, { flag: 'a' });
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      events.push(msg);
      if (msg.type === 'control_request' && msg.request?.subtype === 'can_use_tool') {
        canUseTool.push({ toolName: msg.request.tool_name, input: msg.request.input });
        if (readonly) {
          const request = claudeApprovalRequest(line);
          assert.ok(request);
          const pending = receiveApproval(inbox, request, {
            worktree, engine: 'claude-code', protocol: 'claude-stream', permission: 'bypassPermissions',
            protectedDirs: [ctrl, collabDir],
            child: { permission: 'bypassPermissions', mode: 'readonly', active: true, takenOver: false, verificationDir },
          });
          if (pending) inbox.answer(request.id, false, 'probe', '验证命令不应弹卡');
          continue;
        }
        sendLine({
          type: 'control_response',
          response: { subtype: 'success', request_id: msg.request_id, response: { behavior: 'allow', updatedInput: msg.request.input } },
        });
      }
    }
  });
  return {
    ctrl,
    inbox,
    child,
    events,
    canUseTool,
    sendUser(text) {
      sendLine({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' });
    },
    async waitReady() {
      await until(() => events.some(e => e.type === 'control_response' && e.response?.request_id === 'cockpit-snapshot-initialize') || child.exitCode !== null, `${name} init`, 15_000);
      if (child.exitCode !== null) {
        const st = existsSync(join(ctrl, 'receipts', 'state.json')) ? readFileSync(join(ctrl, 'receipts', 'state.json'), 'utf8') : '(no state)';
        throw new Error(`${name} relay exited early (${child.exitCode}): state=${st} stderr=${stderrBuf}`);
      }
    },
    async waitResult(count = 1) {
      const res = await until(() => {
        if (child.exitCode !== null) return { __exited: true };
        const results = events.filter(e => e.type === 'result');
        return results.length >= count ? results[count - 1] : null;
      }, () => `${name} result #${count} (events=${events.length}, urls=${JSON.stringify(allHttpUrls.slice(-5))}, ack=${existsSync(join(ctrl, 'receipts', 'ack.json')) ? readFileSync(join(ctrl, 'receipts', 'ack.json'), 'utf8') : 'none'}, lastEvents=${JSON.stringify(events.slice(-3)).slice(0, 800)}, stderr=${stderrBuf.slice(-300)})`, 20_000);
      if (res.__exited) {
        const st = existsSync(join(ctrl, 'receipts', 'state.json')) ? readFileSync(join(ctrl, 'receipts', 'state.json'), 'utf8') : '(no state)';
        throw new Error(`${name} exited before result #${count}: state=${st} stderr=${stderrBuf} lastEvents=${JSON.stringify(events.slice(-4))}`);
      }
      return res;
    },
    async close() {
      writeFileSync(join(ctrl, 'inbox', 'close'), '');
      await until(() => !alive(child), `${name} exit`, 10_000).catch(() => { try { child.kill('SIGTERM'); } catch {} });
    },
  };
}

try {
  const version = execFileSync(claudeBin, ['--version'], { encoding: 'utf8' }).trim();
  const parentSid = randomUUID();
  const childSid = randomUUID();

  // Case 1: 父会话 (permission-mode auto + --allowedTools "Bash(yanshi-collab-probe*)") 派发与三通道实测
  scenario = 'parent-delegate';
  const p1 = launchRelaySession('p1', {
    sessionId: parentSid,
    resume: false,
    extraArgs: ['--allowedTools', 'Bash(yanshi-collab-probe*)'],
  });
  await p1.waitReady();
  p1.sendUser('CLAUDE_PARENT_TURN_1_MARKER: run delegation probe');
  const p1Res = await p1.waitResult(1);
  assert.equal(p1Res.is_error, false);
  const toolReq = observedRequests.find(r => r.scenario === 'parent-delegate' && r.hasToolResult);
  assert.ok(toolReq, 'expected Bash tool_result');
  const rawContent = JSON.parse(toolReq.toolResultSnippet);
  const textOut = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent);
  const jsonMatch = /\{[\s\S]*"envReport"[\s\S]*\}/.exec(textOut);
  assert.ok(jsonMatch, `could not parse probe json from: ${textOut}`);
  const ipcProbe = JSON.parse(jsonMatch[0]);
  await p1.close();

  // Case 2: 子会话 --disallowedTools Edit,Write,NotebookEdit 核验工具列表真正剔除写工具
  scenario = 'child-readonly';
  const ch1 = launchRelaySession('ch1', {
    sessionId: childSid,
    readonly: true,
    resume: false,
    extraArgs: ['--disallowedTools', 'Edit,Write,NotebookEdit'],
  });
  await ch1.waitReady();
  ch1.sendUser('CLAUDE_CHILD_REVIEW_TURN_1_MARKER: readonly audit');
  const ch1Res = await ch1.waitResult(1);
  assert.equal(ch1Res.is_error, false);
  const childReq = observedRequests.find(r => r.scenario === 'child-readonly' && !r.isClassifier);
  assert.ok(childReq, 'expected child main request');
  const writeToolsRemoved = !childReq.toolNames.includes('Edit')
    && !childReq.toolNames.includes('Write')
    && !childReq.toolNames.includes('NotebookEdit');
  const bashStillAvailable = childReq.toolNames.includes('Bash');
  assert.equal(writeToolsRemoved, true, 'Edit/Write/NotebookEdit must be removed');
  assert.equal(bashStillAvailable, true, 'Bash must remain available for git diff / tests');
  assert.deepEqual(ch1.inbox.approvals(), [], '写入临时脚本不应产生审批卡');
  assert.ok(existsSync(join(verificationDir, 'probe.mjs')), '验证脚本应实际生成');
  await ch1.close();

  // Case 3: 父会话停机休眠后 --resume 接收 [协作回传]
  scenario = 'parent-wakeup';
  const p2 = launchRelaySession('p2', {
    sessionId: parentSid,
    resume: true,
    extraArgs: ['--allowedTools', 'Bash(yanshi-collab-probe*)'],
  });
  await p2.waitReady();
  p2.sendUser('[协作回传 #d1] 发现 2 个问题，请修复');
  const p2Res = await p2.waitResult(1);
  assert.equal(p2Res.is_error, false);
  const wakeupReq = observedRequests.find(r => r.scenario === 'parent-wakeup' && !r.isClassifier);
  const parentWakeupSawTurn1 = wakeupReq.messagesText.includes('CLAUDE_PARENT_TURN_1_MARKER');
  const parentWakeupSawCallback = wakeupReq.messagesText.includes('[协作回传 #d1]');
  assert.ok(parentWakeupSawTurn1 && parentWakeupSawCallback, 'parent resume must preserve turn 1 and callback');
  await p2.close();

  // Case 4: 子会话 --resume 续接复检
  scenario = 'child-resume-recheck';
  const ch2 = launchRelaySession('ch2', {
    sessionId: childSid,
    readonly: true,
    resume: true,
    extraArgs: ['--disallowedTools', 'Edit,Write,NotebookEdit'],
  });
  await ch2.waitReady();
  ch2.sendUser('请复检此前发现的 2 个问题');
  const ch2Res = await ch2.waitResult(1);
  assert.equal(ch2Res.is_error, false);
  const childResumeReq = observedRequests.find(r => r.scenario === 'child-resume-recheck' && !r.isClassifier);
  const childResumeSawTurn1 = childResumeReq.messagesText.includes('CLAUDE_CHILD_REVIEW_TURN_1_MARKER');
  assert.ok(childResumeSawTurn1, 'child resume must preserve turn 1');
  const approvalCards = ch1.inbox.approvals().length + ch2.inbox.approvals().length;
  assert.equal(approvalCards, 0, '生成及复检临时脚本均不应产生审批卡');
  assert.ok(observedRequests.some(r => r.scenario === 'child-resume-recheck' && r.toolResultSnippet?.includes('ARMIL_VERIFICATION_OK')));
  const childRequests = ch1.canUseTool.length + ch2.canUseTool.length;
  const autoAnswers = [ch1, ch2].flatMap(c => c.inbox.entries().filter(e => e.kind === 'approval_auto' && e.allow));
  assert.ok(childRequests > 0, '本探针应实测至少一次真实 stdio 审批回调');
  assert.equal(autoAnswers.length, childRequests);
  await ch2.close();

  console.log(JSON.stringify({
    passed: true,
    version,
    parentApprovalsDuringDelegate: p1.canUseTool.length,
    childVerification: { requests: childRequests, autoAllowed: autoAnswers.length, approvalCards },
    ipcProbe,
    hostCounters: { httpHits, udsHits, fileBoxHits },
    readonlyTools: {
      writeToolsRemoved,
      bashStillAvailable,
      totalToolCount: childReq.toolNames.length,
    },
    parentWakeup: { sawTurn1: parentWakeupSawTurn1, sawCallback: parentWakeupSawCallback },
    childResume: { sawTurn1: childResumeSawTurn1 },
  }, null, 2));
} finally {
  clearInterval(fileBoxTimer);
  for (const child of children) {
    if (alive(child)) { try { child.kill('SIGKILL'); } catch {} }
  }
  collabHttpServer.close();
  collabUdsServer.close();
  fakeServer.close();
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
