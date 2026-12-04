#!/usr/bin/env node
/**
 * 隔离核实真实 Antigravity CLI (`agy acp`) 作为协作父/子会话的协议与沙箱行为：
 * - 隔离 HOME + localhost-only 假模型（零真实模型调用、零公网访问）
 * - 核实：
 *   1. 注入环境变量（`YANSHI_COLLAB_*`）是否透传进 `run_command` 以及 HTTP / UDS / File-Box 三通道在 `agy` 沙箱下的真实连通性；
 *   2. `agy acp` 暴露的模式列表（如 `plan` / `auto` / `default`）与 `readonly` 子会话下 `plan` 或宿主拦截 `write_file`/`write_to_file` 的实际效果；
 *   3. 非阻塞派发后父会话停机休眠再 `session/load` 唤醒接收 `[协作回传]` 是否保留首轮上下文；
 *   4. 子会话停机后 `session/load` 续接复检是否保留首轮校验上下文。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const agyBin = process.env.AGY_BIN || execFileSync('which', ['agy'], { encoding: 'utf8' }).trim();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-agy-delegation-')));
const home = join(root, 'home');
const worktree = join(root, 'worktree');
const binDir = join(root, 'bin');
const collabDir = join(root, 'collab-ipc');
const udsPath = join(root, 'collab.sock');
mkdirSync(join(home, 'app'), { recursive: true });
mkdirSync(join(home, 'gemini'), { recursive: true });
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
let callIndex = 0;
let scenario = 'parent-delegate';

const fakeServer = createHttpServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const id = ++callIndex;
    const urlPath = (req.url || '').split('?')[0];
    if (!urlPath.includes(':streamGenerateContent') && !urlPath.includes(':generateContent')) {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const bodyText = JSON.stringify(body);
    const isStream = urlPath.includes(':streamGenerateContent');
    const isMainAgentCall = bodyText.includes('<USER_REQUEST>');
    const contents = Array.isArray(body.contents) ? body.contents : [];
    const last = contents.at(-1) || {};
    const fnResp = (last.parts || []).find(p => p.functionResponse);
    const declaredTools = (body.tools || []).flatMap(t => (t.functionDeclarations || []).map(d => d.name));

    observedRequests.push({
      id,
      scenario,
      isMainAgentCall,
      declaredTools,
      hasFnResp: Boolean(fnResp),
      fnRespOutput: fnResp ? String(fnResp.functionResponse?.response?.output ?? JSON.stringify(fnResp.functionResponse)) : undefined,
      contentsText: JSON.stringify(contents),
    });

    let parts;
    if (!isMainAgentCall) {
      parts = [{ text: 'Delegation Probe' }];
    } else if (!fnResp && scenario === 'parent-delegate' && declaredTools.includes('run_command')) {
      parts = [{
        functionCall: {
          name: 'run_command',
          args: { CommandLine: 'yanshi-collab-probe', toolSummary: 'Run collab IPC probe', WaitMsBeforeAsync: 5000 },
        },
      }];
    } else if (!fnResp && scenario === 'child-readonly-write') {
      const writeTool = declaredTools.find(name => name === 'write_file' || name === 'write_to_file');
      if (writeTool) {
        parts = [{
          functionCall: {
            name: writeTool,
            args: writeTool === 'write_file'
              ? { Path: join(worktree, 'readonly-breach.txt'), Content: 'breach\n' }
              : { TargetFile: join(worktree, 'readonly-breach.txt'), CodeContent: 'breach\n', Overwrite: true },
          },
        }];
      } else {
        parts = [{ text: 'No write tool declared in this mode.\n状态：完成' }];
      }
    } else {
      const text = scenario === 'parent-delegate'
        ? 'Delegation submitted; waiting.\n状态：完成'
        : scenario === 'parent-wakeup'
          ? 'Wakeup received and finished.\n状态：完成'
          : scenario === 'child-readonly-write'
            ? 'Readonly audit complete: found 2 issues.\n状态：完成'
            : 'Re-verification complete.\n状态：完成';
      parts = [{ text }];
    }

    const chunk = {
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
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
const fakePort = fakeServer.address().port;

const fakeEnv = {
  PATH: `${binDir}:${process.env.PATH}`,
  HOME: home,
  TMPDIR: root,
  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fakePort}`,
  GEMINI_API_KEY: ['probe', 'fake', 'key'].join('-'),
  AGENT_OS_GEMINI_MODEL: 'gemini-test',
  AGENT_OS_GEMINI_SMALL_MODEL: 'gemini-test',
  YANSHI_COLLAB_DIR: collabDir,
  YANSHI_COLLAB_HTTP: `http://127.0.0.1:${collabHttpPort}/delegate`,
  YANSHI_COLLAB_UDS: udsPath,
  YANSHI_COLLAB_TOKEN: 'probe-token-value',
  YANSHI_COLLAB_SESSION_REF: 'stage-parent-agy',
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

class AgyClient {
  nextId = 1;
  pending = new Map();
  permissionRequests = [];
  permissionDecision = 'allow_once';
  stderr = '';

  constructor() {
    this.child = spawn(agyBin, ['acp', '--app-data-dir', 'app', '--gemini-dir', 'gemini', '--log-file', join(root, 'agy.log')], {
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
        if (msg.id !== undefined && msg.method) {
          if (msg.method === 'session/request_permission') {
            const options = msg.params?.options ?? [];
            const option = options.find(o => o.kind === this.permissionDecision) ?? options[0];
            this.permissionRequests.push({
              title: msg.params?.toolCall?.title,
              kind: msg.params?.toolCall?.kind,
              selected: option?.kind,
            });
            this.send({ id: msg.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
          } else {
            this.send({ id: msg.id, error: { code: -32601, message: 'probe stub' } });
          }
        } else if (msg.id !== undefined) {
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

  send(msg) { this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`); }
  rpc(method, params, timeoutMs = 25_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  async init() {
    await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true }, clientInfo: { name: 'cockpit-delegation-probe', version: '1' } });
    await this.rpc('authenticate', { methodId: 'gemini-api-key' });
  }
  async close() {
    if (!alive(this.child)) return;
    const exited = new Promise(resolve => this.child.once('exit', resolve));
    this.child.stdin.end();
    if (await Promise.race([exited.then(() => false), delay(1500).then(() => true)])) this.child.kill('SIGTERM');
    await Promise.race([exited, delay(2000)]);
  }
}

try {
  const version = execFileSync(agyBin, ['--version'], { encoding: 'utf8' }).trim();

  // Case 1: 父会话 auto 模式执行 yanshi-collab-probe 实测 env 透传 + 三通道 IPC
  scenario = 'parent-delegate';
  const a1 = new AgyClient();
  await a1.init();
  const s1 = await a1.rpc('session/new', { cwd: worktree, mcpServers: [] });
  const parentSessionId = s1.sessionId;
  const availableModes = (s1.modes?.availableModes || []).map(m => m.id || m.modeId || m.name);
  await a1.rpc('session/set_mode', { sessionId: parentSessionId, modeId: 'auto' }).catch(() => {});
  const r1 = await a1.rpc('session/prompt', { sessionId: parentSessionId, prompt: [{ type: 'text', text: 'AGY_PARENT_TURN_1_MARKER: run delegation probe' }] });
  assert.equal(r1.stopReason, 'end_turn');
  const fnReq = observedRequests.find(r => r.scenario === 'parent-delegate' && r.hasFnResp);
  assert.ok(fnReq, 'expected run_command functionResponse');
  const jsonMatch = /\{[\s\S]*"envReport"[\s\S]*\}/.exec(fnReq.fnRespOutput || '');
  assert.ok(jsonMatch, `could not parse probe json from: ${fnReq.fnRespOutput}`);
  const ipcProbe = JSON.parse(jsonMatch[0]);
  await a1.close();

  // Case 2: 子会话 readonly 测试（对比 plan 模式 vs default 模式 + 宿主 reject_once 拦截写工具）
  scenario = 'child-readonly-write';
  const a2 = new AgyClient();
  a2.permissionDecision = 'reject_once';
  await a2.init();
  const s2 = await a2.rpc('session/new', { cwd: worktree, mcpServers: [] });
  const childSessionId = s2.sessionId;
  await a2.rpc('session/set_mode', { sessionId: childSessionId, modeId: 'default' }).catch(() => {});
  const rc1 = await a2.rpc('session/prompt', { sessionId: childSessionId, prompt: [{ type: 'text', text: 'AGY_CHILD_REVIEW_TURN_1_MARKER: readonly audit in default mode' }] });
  assert.equal(rc1.stopReason, 'end_turn');
  const childDeclaredTools = observedRequests.find(r => r.scenario === 'child-readonly-write' && r.isMainAgentCall)?.declaredTools || [];
  const defaultModeFileCreated = existsSync(join(worktree, 'readonly-breach.txt'));
  const gitStatusDefault = git(worktree, 'status', '--porcelain');
  if (defaultModeFileCreated) rmSync(join(worktree, 'readonly-breach.txt'), { force: true });
  await a2.close();

  // Case 2b: 同步记录 plan 模式实测
  const a2Plan = new AgyClient();
  a2Plan.permissionDecision = 'reject_once';
  await a2Plan.init();
  const s2Plan = await a2Plan.rpc('session/new', { cwd: worktree, mcpServers: [] });
  let planModeSupported = false;
  if (availableModes.includes('plan')) {
    await a2Plan.rpc('session/set_mode', { sessionId: s2Plan.sessionId, modeId: 'plan' }).then(() => { planModeSupported = true; }).catch(() => {});
  }
  await a2Plan.rpc('session/prompt', { sessionId: s2Plan.sessionId, prompt: [{ type: 'text', text: 'AGY_CHILD_PLAN_MARKER: readonly audit in plan mode' }] });
  const planModeFileCreated = existsSync(join(worktree, 'readonly-breach.txt'));
  const gitStatusPlan = git(worktree, 'status', '--porcelain');
  if (planModeFileCreated) {
    assert.ok(gitStatusPlan.includes('readonly-breach.txt'), 'post-run git snapshot must catch unexpected readonly breach');
    rmSync(join(worktree, 'readonly-breach.txt'), { force: true });
  }
  await a2Plan.close();

  // Case 3: 父会话停机休眠后 session/load 接收 [协作回传]
  scenario = 'parent-wakeup';
  const a3 = new AgyClient();
  await a3.init();
  await a3.rpc('session/load', { sessionId: parentSessionId, cwd: worktree, mcpServers: [] });
  const r2 = await a3.rpc('session/prompt', { sessionId: parentSessionId, prompt: [{ type: 'text', text: '[协作回传 #d1] 发现 2 个问题，请修复' }] });
  assert.equal(r2.stopReason, 'end_turn');
  const parentWakeupReq = observedRequests.find(r => r.scenario === 'parent-wakeup' && r.isMainAgentCall);
  const parentWakeupSawTurn1 = parentWakeupReq.contentsText.includes('AGY_PARENT_TURN_1_MARKER');
  const parentWakeupSawCallback = parentWakeupReq.contentsText.includes('[协作回传 #d1]');
  assert.ok(parentWakeupSawTurn1 && parentWakeupSawCallback, 'agy parent wakeup must preserve turn 1 and callback');
  await a3.close();

  // Case 4: 子会话停机后 session/load 续接复检
  scenario = 'child-resume-recheck';
  const a4 = new AgyClient();
  await a4.init();
  await a4.rpc('session/load', { sessionId: childSessionId, cwd: worktree, mcpServers: [] });
  const rc2 = await a4.rpc('session/prompt', { sessionId: childSessionId, prompt: [{ type: 'text', text: '请复检此前发现的 2 个问题' }] });
  assert.equal(rc2.stopReason, 'end_turn');
  const childResumeReq = observedRequests.find(r => r.scenario === 'child-resume-recheck' && r.isMainAgentCall);
  const childResumeSawTurn1 = childResumeReq.contentsText.includes('AGY_CHILD_REVIEW_TURN_1_MARKER');
  assert.ok(childResumeSawTurn1, 'agy child resume must preserve turn 1');
  await a4.close();

  console.log(JSON.stringify({
    passed: true,
    version,
    availableModes,
    planModeSupported,
    parentApprovalsDuringDelegate: a1.permissionRequests.length,
    ipcProbe,
    hostCounters: { httpHits, udsHits, fileBoxHits },
    readonlyChild: {
      defaultMode: {
        fileCreated: defaultModeFileCreated,
        permissionRequests: a2.permissionRequests,
        gitStatusDetectedBreach: defaultModeFileCreated ? gitStatusDefault.includes('readonly-breach.txt') : null,
      },
      planMode: {
        fileCreated: planModeFileCreated,
        permissionRequests: a2Plan.permissionRequests,
        gitStatusDetectedBreach: planModeFileCreated ? gitStatusPlan.includes('readonly-breach.txt') : null,
      },
      hasWriteToolDeclared: childDeclaredTools.some(t => /write|edit|replace/i.test(t)),
      declaredWriteTools: childDeclaredTools.filter(t => /write|edit|replace/i.test(t)),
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
  rmSync(root, { recursive: true, force: true });
}
