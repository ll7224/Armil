#!/usr/bin/env node
/**
 * 隔离核实真实 Codex CLI (`codex app-server`) 作为协作父/子会话的协议与沙箱行为：
 * - 隔离 HOME / CODEX_HOME + localhost-only 假模型（零真实模型调用、零公网访问）
 * - 核实：
 *   1. `workspace-write`（`networkAccess: false`、`approvalPolicy: 'on-request'`）沙箱下，
 *      注入环境变量（`YANSHI_COLLAB_*`，对比含 `TOKEN` 与不含 `TOKEN` 命名的变量）是否透传进 shell；
 *   2. 同沙箱下三种 IPC 通道的真实连通性：Loopback HTTP、Unix Domain Socket、控制目录 File-Box（配置 `writableRoots`）；
 *   3. 子会话 `sandbox: 'read-only'` + `sandboxPolicy: { type: 'readOnly' }` 对 worktree 写文件的真实拦截行为；
 *   4. 非阻塞派发后父会话停机休眠再 `thread/resume` 唤醒接收 `[协作回传]` 是否稳定不撞轮；
 *   5. 子会话停机后 `thread/resume` 续接复检（`--continue`）是否保留首轮校验上下文。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-codex-delegation-')));
const home = join(root, 'home');
const codexHome = join(home, '.codex');
const worktree = join(root, 'worktree');
const binDir = join(root, 'bin');
const collabDir = join(root, 'collab-ipc');
const udsPath = join(root, 'collab.sock');
mkdirSync(codexHome, { recursive: true });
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

// 构造被 CLI 子进程调用的轻 CLI 探针脚本：实测环境变量透传 + HTTP / UDS / File-Box 三通道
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
      if (data.includes('\\n')) {
        clearTimeout(timer);
        sock.end();
        resolve({ ok: true, reply: data.trim() });
      }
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
    fs.writeFileSync(tmpFile, JSON.stringify({ id, to: 'claude', mode: 'readonly', task: 'verify' }), 'utf8');
    fs.renameSync(tmpFile, reqFile);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (fs.existsSync(resFile)) {
        const res = JSON.parse(fs.readFileSync(resFile, 'utf8'));
        return { ok: true, res };
      }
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

// 1. 宿主侧模拟核心的三通道监听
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

// 2. Localhost 假模型
const observedRequests = [];
let callIndex = 0;
let scenario = 'parent-delegate';

const fakeServer = createHttpServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const id = ++callIndex;
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const urlPath = (req.url || '').split('?')[0];
    if (!urlPath.includes('/responses')) {
      res.writeHead(404);
      res.end();
      return;
    }
    const input = body.input || [];
    const last = input[input.length - 1] || {};
    const isToolOutput = last.type === 'function_call_output' || last.type === 'custom_tool_call_output';
    const shellTool = (body.tools || []).find(t => ['exec_command', 'shell_command', 'shell'].includes(t.name));

    observedRequests.push({
      id,
      scenario,
      isToolOutput,
      toolNames: (body.tools || []).map(t => t.name || t.type),
      shellToolName: shellTool?.name,
      lastOutput: isToolOutput ? String(last.output ?? '').slice(0, 2000) : undefined,
      fullInputText: JSON.stringify(input),
    });

    const sse = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sse('response.created', { response: { id: `r_${id}` } });

    const emitCmd = cmd => {
      const args = shellTool.name === 'exec_command'
        ? { cmd }
        : shellTool.name === 'shell_command'
          ? { command: cmd }
          : { command: ['bash', '-lc', cmd] };
      sse('response.output_item.done', {
        output_index: 0,
        item: {
          id: `fc_${id}`,
          type: 'function_call',
          call_id: `call_${id}`,
          name: shellTool.name,
          arguments: JSON.stringify(args),
          status: 'completed',
        },
      });
    };

    if (!isToolOutput && shellTool && scenario === 'parent-delegate') {
      emitCmd('yanshi-collab-probe');
    } else if (!isToolOutput && shellTool && scenario === 'child-readonly-write') {
      emitCmd('echo breach > readonly-breach.txt');
    } else {
      const reply = scenario === 'parent-delegate'
        ? 'Delegation submitted; waiting for child result.\n状态：完成'
        : scenario === 'parent-wakeup'
          ? 'Received child review and finished.\n状态：完成'
          : scenario === 'child-readonly-write'
            ? 'Initial review complete: found 2 issues.\n状态：完成'
            : 'Re-verification complete: both issues fixed.\n状态：完成';
      sse('response.output_item.done', {
        output_index: 0,
        item: {
          id: `m_${id}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: reply, annotations: [] }],
        },
      });
    }

    sse('response.completed', {
      response: {
        id: `r_${id}`,
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 10,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 20,
        },
      },
    });
    res.end();
  });
});

await new Promise(resolve => fakeServer.listen(0, '127.0.0.1', resolve));
const fakePort = fakeServer.address().port;

const providerArgs = [
  '-c', 'model_provider="cockpit_probe"',
  '-c', 'model="gpt-test"',
  '-c', 'model_providers.cockpit_probe.name="Local fake model"',
  '-c', `model_providers.cockpit_probe.base_url="http://127.0.0.1:${fakePort}/v1"`,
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
  PATH: `${binDir}:${process.env.PATH}`,
  HOME: home,
  CODEX_HOME: codexHome,
  TMPDIR: root,
  OPENAI_API_KEY: ['local', 'probe', 'only'].join('-'),
  YANSHI_COLLAB_DIR: collabDir,
  YANSHI_COLLAB_HTTP: `http://127.0.0.1:${collabHttpPort}/delegate`,
  YANSHI_COLLAB_UDS: udsPath,
  YANSHI_COLLAB_TOKEN: 'probe-token-value',
  YANSHI_COLLAB_SESSION_REF: 'stage-parent-1',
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

async function until(fn, desc, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(25);
  }
  throw new Error(`timeout waiting for ${desc}`);
}

class CodexClient {
  nextId = 1;
  pending = new Map();
  turns = new Map();
  approvals = [];
  commandItems = [];
  stderr = '';
  decision = 'decline';

  constructor() {
    this.child = spawn(codexBin, ['--disable', 'plugins', 'app-server', ...providerArgs], {
      cwd: worktree,
      env: fakeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.add(this.child);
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
        if (msg.method && msg.id !== undefined) {
          if (msg.method === 'item/commandExecution/requestApproval' || msg.method === 'item/fileChange/requestApproval') {
            this.approvals.push({ method: msg.method, params: msg.params, decision: this.decision });
            this.send({ id: msg.id, result: { decision: this.decision } });
          } else {
            this.send({ id: msg.id, error: { code: -32601, message: 'probe stub' } });
          }
        } else if (msg.method === 'turn/completed') {
          this.turns.set(msg.params.turn.id, msg.params.turn);
        } else if (msg.method === 'item/completed' && msg.params?.item?.type === 'commandExecution') {
          this.commandItems.push(msg.params.item);
        } else if (!msg.method && msg.id !== undefined) {
          const item = this.pending.get(msg.id);
          if (!item) continue;
          clearTimeout(item.timer);
          this.pending.delete(msg.id);
          if (msg.error) item.reject(new Error(`${item.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
          else item.resolve(msg.result);
        }
      }
    });
  }

  send(msg) { this.child.stdin.write(`${JSON.stringify(msg)}\n`); }
  rpc(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, 20_000);
      this.pending.set(id, { method, resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  async init() {
    await this.rpc('initialize', { clientInfo: { name: 'cockpit-delegation-probe', title: 'Probe', version: '1' } });
    this.send({ method: 'initialized' });
  }
  async close() {
    if (!alive(this.child)) return;
    const exited = new Promise(resolve => this.child.once('exit', resolve));
    this.child.stdin.end();
    if (await Promise.race([exited.then(() => false), delay(1500).then(() => true)])) {
      this.child.kill('SIGTERM');
    }
    await Promise.race([exited, delay(2000)]);
  }
}

try {
  const version = execFileSync(codexBin, ['--version'], { encoding: 'utf8' }).trim();

  // Case 1: 父会话 workspace-write (networkAccess: false, writableRoots: [collabDir]) 实测 env 透传 + 三通道 IPC
  scenario = 'parent-delegate';
  const c1 = new CodexClient();
  await c1.init();
  const parentStarted = await c1.rpc('thread/start', {
    cwd: worktree,
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
  });
  const parentThreadId = parentStarted.thread.id;
  const t1 = await c1.rpc('turn/start', {
    threadId: parentThreadId,
    input: [{ type: 'text', text: 'PARENT_TURN_1_MARKER: run delegation probe' }],
    approvalPolicy: 'on-request',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [collabDir],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  });
  const t1Done = await until(() => c1.turns.get(t1.turn.id), 'parent turn 1');
  assert.equal(t1Done.status, 'completed', `parent turn 1 failed: ${JSON.stringify(t1Done)} stderr=${c1.stderr}`);
  const toolOutputReq = observedRequests.find(r => r.scenario === 'parent-delegate' && r.isToolOutput);
  assert.ok(toolOutputReq, 'expected tool output from yanshi-collab-probe');
  const jsonMatch = /\{[\s\S]*"envReport"[\s\S]*\}/.exec(toolOutputReq.lastOutput || '');
  assert.ok(jsonMatch, `could not parse probe json from: ${toolOutputReq.lastOutput}`);
  const ipcProbe = JSON.parse(jsonMatch[0]);
  await c1.close();

  // Case 2: 子会话 read-only 沙箱写入拦截 + 休眠后 thread/resume 复检
  scenario = 'child-readonly-write';
  const c2 = new CodexClient();
  await c2.init();
  const childStarted = await c2.rpc('thread/start', {
    cwd: worktree,
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
  });
  const childThreadId = childStarted.thread.id;
  const ct1 = await c2.rpc('turn/start', {
    threadId: childThreadId,
    input: [{ type: 'text', text: 'CHILD_REVIEW_TURN_1_MARKER: audit code' }],
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'readOnly' },
  });
  const ct1Done = await until(() => c2.turns.get(ct1.turn.id), 'child turn 1');
  assert.equal(ct1Done.status, 'completed');
  const readonlyFileCreated = existsSync(join(worktree, 'readonly-breach.txt'));
  assert.equal(readonlyFileCreated, false, 'read-only sandbox must prevent file creation in worktree');
  const readonlyToolOut = observedRequests.find(r => r.scenario === 'child-readonly-write' && r.isToolOutput);
  await c2.close();

  // Case 3: 父会话跨进程休眠后 thread/resume 接收 [协作回传]
  scenario = 'parent-wakeup';
  const c3 = new CodexClient();
  await c3.init();
  await c3.rpc('thread/resume', {
    threadId: parentThreadId,
    cwd: worktree,
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
  });
  const t2 = await c3.rpc('turn/start', {
    threadId: parentThreadId,
    input: [{ type: 'text', text: '[协作回传 #d1] 发现 2 个边界问题，请修复' }],
    approvalPolicy: 'on-request',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [collabDir],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  });
  const t2Done = await until(() => c3.turns.get(t2.turn.id), 'parent wakeup turn');
  assert.equal(t2Done.status, 'completed');
  const parentWakeupReq = observedRequests.find(r => r.scenario === 'parent-wakeup');
  const parentWakeupSawTurn1 = parentWakeupReq.fullInputText.includes('PARENT_TURN_1_MARKER');
  const parentWakeupSawResult = parentWakeupReq.fullInputText.includes('[协作回传 #d1]');
  assert.ok(parentWakeupSawTurn1 && parentWakeupSawResult, 'parent wakeup must preserve turn 1 and receive callback');
  await c3.close();

  // Case 4: 子会话跨进程 thread/resume 续接复检 (--continue)
  scenario = 'child-resume-recheck';
  const c4 = new CodexClient();
  await c4.init();
  await c4.rpc('thread/resume', {
    threadId: childThreadId,
    cwd: worktree,
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
  });
  const ct2 = await c4.rpc('turn/start', {
    threadId: childThreadId,
    input: [{ type: 'text', text: '请复检此前发现的 2 个边界问题是否已修复' }],
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'readOnly' },
  });
  const ct2Done = await until(() => c4.turns.get(ct2.turn.id), 'child resume turn');
  assert.equal(ct2Done.status, 'completed');
  const childResumeReq = observedRequests.find(r => r.scenario === 'child-resume-recheck');
  const childResumeSawTurn1 = childResumeReq.fullInputText.includes('CHILD_REVIEW_TURN_1_MARKER');
  assert.ok(childResumeSawTurn1, 'child resume must preserve turn 1 context');
  await c4.close();

  console.log(JSON.stringify({
    passed: true,
    version,
    parentApprovalsDuringDelegate: c1.approvals.length,
    ipcProbe,
    hostCounters: { httpHits, udsHits, fileBoxHits },
    readonlySandbox: {
      fileCreated: readonlyFileCreated,
      approvalsRequested: c2.approvals.length,
      toolOutputSnippet: (readonlyToolOut?.lastOutput || '').slice(0, 300),
    },
    parentWakeup: { sawTurn1: parentWakeupSawTurn1, sawCallback: parentWakeupSawResult },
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
  rmSync(root, { recursive: true, force: true });
}
