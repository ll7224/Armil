#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const fakeModel = resolve('scripts/probes/pc07/fake-model.js');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-agy-fake-')));
const requestLog = join(root, 'requests.jsonl');
const worktree = join(root, 'worktree');
for (const dir of ['home', 'home/app', 'home/gemini', 'worktree']) mkdirSync(join(root, dir), { recursive: true });
const fakeModelCopy = join(root, 'fake-model.cjs');
copyFileSync(fakeModel, fakeModelCopy);

const fake = spawn(process.execPath, [fakeModelCopy], { env: { PATH: process.env.PATH, LOG: requestLog, DELAY_MS: '0' }, stdio: 'ignore' });
let acp;
const pending = new Map();
const permissionRequests = [];
const updates = [];
let stdoutBuffer = '';
let nextId = 1;
let stderr = '';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitForFake() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (fake.exitCode !== null) throw new Error('本地假模型未能监听 127.0.0.1:9001；确认该端口空闲后重跑');
    const connected = await new Promise(resolve => {
      const socket = createConnection({ host: '127.0.0.1', port: 9001 });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (connected) return;
    await delay(50);
  }
  throw new Error('本地假模型启动超时');
}
function rpc(method, params, timeoutMs = 20_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
function send(message) { acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
function onLine(line) {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && message.method) {
    if (message.method === 'session/request_permission') {
      const options = message.params?.options ?? [];
      const option = options.find(value => value.kind === 'allow_once') ?? options[0];
      permissionRequests.push({ tool: message.params?.toolCall?.title ?? message.params?.toolCall?.kind ?? 'unknown', option: option?.kind });
      send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
    } else send({ id: message.id, error: { code: -32601, message: 'unsupported by smoke client' } });
    return;
  }
  if (message.id !== undefined) {
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer); pending.delete(message.id);
    if (message.error) item.reject(new Error(`${item.method}: ${message.error.message ?? 'RPC error'}`));
    else item.resolve(message.result);
    return;
  }
  if (message.method === 'session/update') updates.push(message.params?.update?.sessionUpdate ?? 'unknown');
}
function launchAcp() {
  const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:9001"))`;
  const env = {
    PATH: process.env.PATH,
    HOME: join(root, 'home'),
    TMPDIR: root,
    GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9001',
    GEMINI_API_KEY: 'fake-probe-key',
    AGENT_OS_GEMINI_MODEL: 'gemini-test',
    AGENT_OS_GEMINI_SMALL_MODEL: 'gemini-test',
  };
  acp = spawn('/usr/bin/sandbox-exec', ['-p', profile, process.env.AGY_BIN || 'agy', 'acp',
    '--app-data-dir', 'app', '--gemini-dir', 'gemini', '--log-file', join(root, 'agy.log')],
  { cwd: worktree, env, stdio: ['pipe', 'pipe', 'pipe'] });
  acp.stdout.setEncoding('utf8');
  acp.stdout.on('data', chunk => {
    stdoutBuffer += chunk;
    let newline;
    while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, newline); stdoutBuffer = stdoutBuffer.slice(newline + 1);
      onLine(line);
    }
  });
  acp.stderr.setEncoding('utf8');
  acp.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
}

try {
  await waitForFake();
  launchAcp();
  await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
  await rpc('authenticate', { methodId: 'gemini-api-key' });
  const session = await rpc('session/new', { cwd: worktree, mcpServers: [] });
  if (typeof session?.sessionId !== 'string') throw new Error('session/new 未返回 sessionId');
  const modeChange = await rpc('session/set_mode', { sessionId: session.sessionId, modeId: 'accept-edits' });
  const defaultModeChange = await rpc('session/set_mode', { sessionId: session.sessionId, modeId: 'default' });
  await delay(50);
  if (!updates.includes('current_mode_update')) throw new Error('session/set_mode 未产生 current_mode_update');
  if (!modeChange || !defaultModeChange) throw new Error('session/set_mode 未返回成功结果');
  const prompt = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Reply with P1-FAKE-OK.' }] });
  const requests = existsSync(requestLog) ? readFileSync(requestLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  if (!requests.some(request => request.url.toLowerCase().includes('streamgeneratecontent') && JSON.stringify(request.body).includes('P1-FAKE-OK'))) {
    throw new Error('agy 没有向本地 fake-model 发出 Gemini 请求；沙箱已禁止公网连接，未回退真实模型');
  }
  console.log(JSON.stringify({
    result: 'fake-model-connected',
    sessionId: session.sessionId,
    sessionModes: session.modes ?? [],
    modeChange,
    promptResult: prompt?.stopReason ?? 'resolved',
    fakeModelRequests: requests.map(request => ({ url: request.url, model: request.body?.model ?? request.body?.modelVersion,
      containsProbePrompt: JSON.stringify(request.body).includes('P1-FAKE-OK'),
      toolNames: (request.body?.tools ?? []).flatMap(tool => tool.functionDeclarations?.map(declaration => declaration.name) ?? []).slice(0, 20) })),
    permissionRequests,
    updates,
    modeChanges: [modeChange, defaultModeChange],
  }, null, 2));
} catch (error) {
  let requests = [];
  try { requests = readFileSync(requestLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch {}
  console.error(JSON.stringify({ result: 'inconclusive', error: (error).message, sandbox: 'only localhost:9001 is allowed',
    requests: requests.map(request => ({ url: request.url, model: request.body?.model ?? request.body?.modelVersion,
      containsProbePrompt: JSON.stringify(request.body).includes('P1-FAKE-OK'),
      toolNames: Array.isArray(request.body?.tools) ? request.body.tools.flatMap(tool => Object.keys(tool ?? {})).slice(0, 10) : [] })), stderr }, null, 2));
  process.exitCode = 1;
} finally {
  const stop = async child => {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timedOut = await Promise.race([exited.then(() => false), delay(1000).then(() => true)]);
    if (timedOut && child.exitCode === null) child.kill('SIGKILL');
    await Promise.race([exited, delay(1000)]);
  };
  await stop(acp);
  await stop(fake);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
