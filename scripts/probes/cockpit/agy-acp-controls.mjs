#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-agy-controls-')));
const worktree = join(root, 'worktree');
const fakeModel = resolve('scripts/probes/pc07/fake-model.js');
const fakeModelCopy = join(root, 'fake-model.cjs');
const requestLog = join(root, 'requests.jsonl');
mkdirSync(join(root, 'home'), { recursive: true });
mkdirSync(worktree, { recursive: true });
copyFileSync(fakeModel, fakeModelCopy);

const fake = spawn(process.execPath, [fakeModelCopy], {
  env: {
    PATH: process.env.PATH,
    LOG: requestLog,
    DELAY_MS: '2200',
    GEMINI_TOOL: 'run_command',
    TOOL_CMD: 'printf allowed > permission-result.txt',
    GEMINI_TOOL_OVERRIDES: JSON.stringify({ 'P1-RUNTIME-MODE-ALLOW': 'write_file' }),
    GEMINI_TOOL_ARGS: JSON.stringify({ write_file: { Path: join(worktree, 'runtime-mode-result.txt'), Content: 'accepted by mode\n' } }),
  },
  stdio: 'ignore',
});
let acp;
let stdoutBuffer = '';
let stderr = '';
let nextId = 1;
const pending = new Map();
const updates = [];
const permissionRequests = [];
let permissionDecision = 'allow_once';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function readRequests() {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}
async function waitFor(predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    if (fake.exitCode !== null) throw new Error('本地 fake-model 意外退出');
    if (acp?.exitCode !== null && acp?.exitCode !== undefined) throw new Error(`agy ACP 意外退出：${acp.exitCode}`);
    await delay(40);
  }
  throw new Error(`等待超时：${description}`);
}
async function waitForFake() {
  await waitFor(() => {
    const socket = createConnection({ host: '127.0.0.1', port: 9001 });
    return new Promise(resolve => {
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
  }, '本地 fake-model 监听 127.0.0.1:9001', 5000);
}
function send(message) {
  acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}
function rpc(method, params, timeoutMs = 12_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时`));
    }, timeoutMs);
    pending.set(id, { method, resolve, reject, timer });
    send({ id, method, params });
  });
}
function onLine(line) {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && message.method) {
    if (message.method === 'session/request_permission') {
      const options = message.params?.options ?? [];
      const option = options.find(value => value.kind === permissionDecision) ?? options[0];
      permissionRequests.push({
        tool: message.params?.toolCall?.title ?? message.params?.toolCall?.kind ?? 'unknown',
        options: options.map(value => value.kind),
        selected: option?.kind,
      });
      send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
    } else {
      send({ id: message.id, error: { code: -32601, message: 'unsupported by P1 control probe' } });
    }
    return;
  }
  if (message.id !== undefined) {
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(message.id);
    if (message.error) item.reject(new Error(`${item.method}: ${message.error.message ?? 'RPC error'}`));
    else item.resolve(message.result);
    return;
  }
  if (message.method === 'session/update') updates.push(message.params?.update ?? {});
}
function launchAcp() {
  const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow pseudo-tty) (allow file-read*) (allow file-write* (subpath "${root}")) (allow file-write* (subpath "/dev")) (allow file-read* file-write* file-ioctl process-exec* (subpath "/dev/ptmx")) (allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty"))) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:9001"))`;
  const env = {
    PATH: process.env.PATH,
    HOME: join(root, 'home'),
    TMPDIR: root,
    GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9001',
    GEMINI_API_KEY: 'fake-local-probe-key',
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
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      onLine(line);
    }
  });
  acp.stderr.setEncoding('utf8');
  acp.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timedOut = await Promise.race([exited.then(() => false), delay(1000).then(() => true)]);
  if (timedOut && child.exitCode === null) child.kill('SIGKILL');
  await Promise.race([exited, delay(1000)]);
}
function latestRequestsContain(marker, fromIndex) {
  return readRequests().slice(fromIndex).some(request => JSON.stringify(request.body).includes(marker));
}

try {
  await waitForFake();
  launchAcp();
  const initialize = await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
  await rpc('authenticate', { methodId: 'gemini-api-key' });
  const session = await rpc('session/new', { cwd: worktree, mcpServers: [] });
  if (typeof session?.sessionId !== 'string') throw new Error('session/new 未返回 sessionId');
  const permissionMode = await rpc('session/set_mode', { sessionId: session.sessionId, modeId: 'default' });

  const beforeAppend = readRequests().length;
  const firstPrompt = rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'P1-APPEND-FIRST' }] });
  await waitFor(() => latestRequestsContain('P1-APPEND-FIRST', beforeAppend), '第一条提示到达 fake-model');
  const requestsDuringFirstPrompt = readRequests().slice(beforeAppend);
  const secondPrompt = rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'P1-APPEND-SECOND' }] });
  const appendResults = await Promise.allSettled([firstPrompt, secondPrompt]);

  const beforeCancel = readRequests().length;
  const cancelTarget = rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'P1-CANCEL-TARGET' }] }, 7000);
  await waitFor(() => latestRequestsContain('P1-CANCEL-TARGET', beforeCancel), '待取消提示到达 fake-model');
  await delay(150);
  send({ method: 'session/cancel', params: { sessionId: session.sessionId } });
  const cancelPromptResult = await Promise.race([
    cancelTarget.then(value => ({ status: 'resolved', value }), error => ({ status: 'rejected', error: error.message })),
    delay(8000).then(() => ({ status: 'still-pending' })),
  ]);
  const aliveAfterCancel = acp.exitCode === null;

  const beforeFollowup = readRequests().length;
  const followup = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'P1-AFTER-CANCEL' }] }, 15_000);
  await waitFor(() => latestRequestsContain('P1-AFTER-CANCEL', beforeFollowup), '取消后的提示到达 fake-model');
  const afterCancelAlive = acp.exitCode === null;

  const permissionFile = join(worktree, 'permission-result.txt');
  const runtimeFile = join(worktree, 'runtime-mode-result.txt');
  // Change the mode while a turn is still in flight, then verify that the
  // next command uses the new mode without another permission callback.
  const beforeRuntimeModeRequests = permissionRequests.length;
  permissionDecision = 'allow_once';
  const beforeRuntimeBase = readRequests().length;
  const runtimeModePrompt = rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'P1-RUNTIME-MODE-BASE' }] }, 15_000);
  let runtimeModePromptFinished = false;
  runtimeModePrompt.then(() => { runtimeModePromptFinished = true; }, () => { runtimeModePromptFinished = true; });
  await waitFor(() => latestRequestsContain('P1-RUNTIME-MODE-BASE', beforeRuntimeBase), '运行中模式切换的基准提示到达 fake-model');
  const modeUpdatesBeforeAcceptEdits = updates.filter(update => update.sessionUpdate === 'current_mode_update').length;
  const runtimeModeChange = await rpc('session/set_mode', { sessionId: session.sessionId, modeId: 'accept-edits' });
  const modeChangedDuringPrompt = !runtimeModePromptFinished;
  await waitFor(() => updates.filter(update => update.sessionUpdate === 'current_mode_update').length > modeUpdatesBeforeAcceptEdits, '运行中模式切换事件');
  const runtimeModePromptResult = await runtimeModePrompt;
  const beforeRuntimeTool = readRequests().length;
  const runtimeTool = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'RUN-TOOL P1-RUNTIME-MODE-ALLOW' }] }, 20_000);
  await waitFor(() => latestRequestsContain('P1-RUNTIME-MODE-ALLOW', beforeRuntimeTool), '运行中切换后的工具提示到达 fake-model');
  const runtimeToolCreatedFile = existsSync(runtimeFile);
  const runtimePermissionRequests = permissionRequests.length - beforeRuntimeModeRequests;
  rmSync(runtimeFile, { force: true });
  rmSync(permissionFile, { force: true });
  const modeUpdatesBeforeDefault = updates.filter(update => update.sessionUpdate === 'current_mode_update').length;
  const restoreDefaultMode = await rpc('session/set_mode', { sessionId: session.sessionId, modeId: 'default' });
  await waitFor(() => updates.filter(update => update.sessionUpdate === 'current_mode_update').length > modeUpdatesBeforeDefault, '恢复 default 模式事件');

  const beforeAllow = readRequests().length;
  permissionDecision = 'allow_once';
  const allowResult = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'RUN-TOOL P1-PERMISSION-ALLOW' }] }, 20_000);
  await waitFor(() => latestRequestsContain('P1-PERMISSION-ALLOW', beforeAllow), '允许测试提示到达 fake-model');
  const allowCreatedFile = existsSync(permissionFile);
  rmSync(permissionFile, { force: true });

  const beforeDeny = readRequests().length;
  permissionDecision = 'reject_once';
  const denyResult = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'RUN-TOOL P1-PERMISSION-DENY' }] }, 20_000);
  await waitFor(() => latestRequestsContain('P1-PERMISSION-DENY', beforeDeny), '拒绝测试提示到达 fake-model');
  const denyPreventedFile = !existsSync(permissionFile);

  const requestMarkers = readRequests().map(request => ({
    url: request.url,
    tools: (request.body?.tools ?? []).flatMap(tool => tool.functionDeclarations?.map(declaration => declaration.name) ?? []),
    runCommandSchema: (request.body?.tools ?? []).flatMap(tool => tool.functionDeclarations ?? []).find(declaration => declaration.name === 'run_command')?.parameters,
    lastContentHasRunTool: JSON.stringify(request.body?.contents?.at(-1) ?? {}).includes('RUN-TOOL'),
    lastContentHasPermissionMarker: JSON.stringify(request.body?.contents?.at(-1) ?? {}).includes('P1-PERMISSION'),
    lastContentParts: (request.body?.contents?.at(-1)?.parts ?? []).map(part => ({
      hasText: typeof part.text === 'string',
      functionCall: part.functionCall?.name,
      functionResponse: part.functionResponse?.name,
      functionResponseText: part.functionResponse ? JSON.stringify(part.functionResponse.response ?? {}).slice(0, 300) : undefined,
    })),
    appendFirst: JSON.stringify(request.body).includes('P1-APPEND-FIRST'),
    appendSecond: JSON.stringify(request.body).includes('P1-APPEND-SECOND'),
    cancelTarget: JSON.stringify(request.body).includes('P1-CANCEL-TARGET'),
    afterCancel: JSON.stringify(request.body).includes('P1-AFTER-CANCEL'),
    permissionAllow: JSON.stringify(request.body).includes('P1-PERMISSION-ALLOW'),
    permissionDeny: JSON.stringify(request.body).includes('P1-PERMISSION-DENY'),
  }));
  const cancelledUpdate = updates.some(update => update.sessionUpdate === 'turn_cancelled');
  console.log(JSON.stringify({
    result: 'control-probe-complete',
    version: 'agy 1.5.12 (verify with agy --version)',
    authMethods: initialize?.authMethods ?? [],
    sessionId: session.sessionId,
    permissionMode,
    concurrentPromptResults: appendResults.map(result => result.status === 'fulfilled'
      ? { status: result.status, stopReason: result.value?.stopReason ?? 'resolved' }
      : { status: result.status, error: result.reason instanceof Error ? result.reason.message : String(result.reason) }),
    cancelNotificationSent: true,
    cancelPromptResult,
    cancelUpdateObserved: cancelledUpdate,
    processAliveAfterCancel: aliveAfterCancel,
    followupStopReason: followup?.stopReason ?? 'resolved',
    processAliveAfterFollowup: afterCancelAlive,
    runtimeMode: {
      change: runtimeModeChange,
      changedDuringPrompt: modeChangedDuringPrompt,
      basePromptStopReason: runtimeModePromptResult?.stopReason ?? 'resolved',
      toolStopReason: runtimeTool?.stopReason ?? 'resolved',
      toolCreatedFile: runtimeToolCreatedFile,
      permissionRequestsAfterChange: runtimePermissionRequests,
      restoredDefault: restoreDefaultMode,
      updatesObserved: true,
    },
    permissionAllow: { stopReason: allowResult?.stopReason ?? 'resolved', commandCreatedFile: allowCreatedFile },
    permissionDeny: { stopReason: denyResult?.stopReason ?? 'resolved', commandDidNotCreateFile: denyPreventedFile },
    requestMarkers,
    permissionRequests,
    updates: updates.map(update => update.sessionUpdate ?? 'unknown'),
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ result: 'inconclusive', error: error instanceof Error ? error.message : String(error),
    sandbox: 'only localhost:9001 is allowed', requests: readRequests().map(request => request.url), stderr }, null, 2));
  process.exitCode = 1;
} finally {
  for (const item of pending.values()) clearTimeout(item.timer);
  await stop(acp);
  await stop(fake);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
