#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-agy-stream-')));
const home = join(root, 'home');
const worktree = join(root, 'worktree');
const requestLog = join(root, 'requests.jsonl');
const permissionFile = join(worktree, 'stream-permission-result.txt');
const fakeModelCopy = join(root, 'fake-model.cjs');
const agyBin = process.env.AGY_BIN || 'agy';
for (const path of [home, worktree, join(home, '.gemini', 'antigravity-cli')]) mkdirSync(path, { recursive: true });
copyFileSync(resolve('scripts/probes/pc07/fake-model.js'), fakeModelCopy);
writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));

const fake = spawn(process.execPath, [fakeModelCopy], {
  env: {
    PATH: process.env.PATH,
    LOG: requestLog,
    DELAY_MS: '1800',
    GEMINI_TOOL: 'run_command',
    GEMINI_TOOL_OVERRIDES: JSON.stringify({ 'P1-STREAM-TOOL-APPROVAL': 'run_command' }),
    GEMINI_TOOL_ARGS: JSON.stringify({ run_command: {
      CommandLine: `printf isolated > '${permissionFile}'`,
      toolSummary: 'Write a marker into the temporary probe directory',
      WaitMsBeforeAsync: 0,
    } }),
  },
  stdio: 'ignore',
});
let cli;
let cliError = '';
let cliExited = false;
let stdoutBuffer = '';
const events = [];

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function requests() {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}
function hasMarker(request, marker) { return JSON.stringify(request?.body ?? {}).includes(marker); }
function onStdout(chunk) {
  stdoutBuffer += chunk;
  let newline;
  while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
    const line = stdoutBuffer.slice(0, newline);
    stdoutBuffer = stdoutBuffer.slice(newline + 1);
    try { events.push(JSON.parse(line)); } catch {}
  }
}
async function waitFor(predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    if (cliError) throw new Error(`agy 无法启动：${cliError}`);
    if (fake.exitCode !== null) throw new Error('fake-model 意外退出');
    if (cli?.exitCode !== null && cli?.exitCode !== undefined) throw new Error(`agy 意外退出：${cli.exitCode}`);
    await delay(30);
  }
  throw new Error(`等待超时：${description}`);
}
async function waitForFake() {
  await waitFor(() => new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port: 9001 });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  }), 'fake-model 监听 127.0.0.1:9001', 5000);
}
function stop(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 1000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}
function userPrompt(content) {
  return `${JSON.stringify({ event: 'user', message: { content } })}\n`;
}

try {
  await waitForFake();
  const sandbox = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow pseudo-tty) (allow file-read*) (allow file-write* (subpath "${root}")) (allow file-write* (subpath "/dev")) (allow file-read* file-write* file-ioctl process-exec* (subpath "/dev/ptmx")) (allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty"))) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:9001"))`;
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: root,
    GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9001',
    GEMINI_API_KEY: 'fake-local-probe-key',
    AGENT_OS_GEMINI_MODEL: 'gemini-test',
    AGENT_OS_GEMINI_SMALL_MODEL: 'gemini-test',
  };
  cli = spawn('/usr/bin/sandbox-exec', ['-p', sandbox, agyBin,
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'default', '--print-timeout', '20s', '--log-file', join(root, 'agy.log')],
  { cwd: worktree, env, stdio: ['pipe', 'pipe', 'pipe'] });
  cli.once('error', error => { cliError = error.message; });
  cli.stdin.on('error', error => { if (error.code !== 'EPIPE') cliError = error.message; });
  cli.once('exit', () => { cliExited = true; });
  cli.stdout.setEncoding('utf8');
  cli.stdout.on('data', onStdout);
  cli.stderr.resume();

  cli.stdin.write(userPrompt('P1-STREAM-FIRST-CODEWORD'));
  await waitFor(() => requests().some(request => hasMarker(request, 'P1-STREAM-FIRST-CODEWORD')), '第一行输入到达 fake-model');
  cli.stdin.write(userPrompt('P1-STREAM-SECOND-CODEWORD'));
  await waitFor(() => events.filter(event => event.event === 'result').length >= 2, '两轮都返回 result 事件', 25_000);
  const beforeTool = requests().length;
  const priorResultCount = events.filter(event => event.event === 'result').length;
  const toolEventStart = events.length;
  cli.stdin.write(userPrompt('RUN-TOOL P1-STREAM-TOOL-APPROVAL'));
  await waitFor(() => requests().slice(beforeTool).some(request => hasMarker(request, 'P1-STREAM-TOOL-APPROVAL')), '工具探针提示到达 fake-model');
  const toolDeadline = Date.now() + 12_000;
  while (Date.now() < toolDeadline && cli.exitCode === null
    && events.filter(event => event.event === 'result').length <= priorResultCount) await delay(40);
  const toolEvents = events.slice(toolEventStart).map(event => ({
    event: typeof event.event === 'string' ? event.event : 'unknown',
    keys: Object.keys(event).sort(),
    subtype: event.subtype,
    status: event.status ?? event.result?.status,
    toolName: event.tool_name ?? event.toolName ?? event.name,
    requestId: event.request_id,
    stepUpdate: event.step_update && {
      state: event.step_update.state,
      stepType: event.step_update.step_type,
      toolName: event.step_update.tool_name,
      toolInfo: event.step_update.tool_info,
    },
  }));
  const toolFileCreated = existsSync(permissionFile);
  const processAliveAfterTool = cli.exitCode === null;
  const beforeCancel = requests().length;
  const priorCancelResults = events.filter(event => event.event === 'result').length;
  cli.stdin.write(userPrompt('P1-STREAM-CANCEL-TARGET'));
  await waitFor(() => requests().slice(beforeCancel).some(request => hasMarker(request, 'P1-STREAM-CANCEL-TARGET')), '取消探针提示到达 fake-model');
  const cancelEventStart = events.length;
  cli.kill('SIGINT');
  const cancelOutcome = await Promise.race([
    waitFor(() => events.filter(event => event.event === 'result').length > priorCancelResults, '取消后 result 事件', 5000)
      .then(() => ({ kind: 'result', result: events.filter(event => event.event === 'result').at(-1)?.result }))
      .catch(error => ({ kind: 'no-result', error: error.message })),
    new Promise(resolve => cli.once('exit', (code, signal) => resolve({ kind: 'exit', code, signal }))),
    delay(5000).then(() => ({ kind: 'timeout' })),
  ]);
  if (cancelOutcome.kind === 'result') {
    await Promise.race([
      new Promise(resolve => cli.once('exit', (code, signal) => resolve({ code, signal }))),
      delay(500),
    ]);
  }
  const processAliveAfterCancel = !cliExited && cli.exitCode === null;
  let followupAfterCancel;
  if (processAliveAfterCancel) {
    try {
      const beforeFollowup = requests().length;
      const priorFollowupResults = events.filter(event => event.event === 'result').length;
      cli.stdin.write(userPrompt('P1-STREAM-AFTER-CANCEL'));
      await waitFor(() => requests().slice(beforeFollowup).some(request => hasMarker(request, 'P1-STREAM-AFTER-CANCEL')), '取消后续接提示到达 fake-model');
      await waitFor(() => events.filter(event => event.event === 'result').length > priorFollowupResults, '取消后续接返回 result', 15_000);
      followupAfterCancel = { accepted: true, processAlive: !cliExited && cli.exitCode === null };
    } catch (error) {
      followupAfterCancel = { accepted: false, processAlive: !cliExited && cli.exitCode === null, error: error.message };
    }
  } else followupAfterCancel = { accepted: false, processAlive: false };
  const cancelEvents = events.slice(cancelEventStart).map(event => ({
    event: typeof event.event === 'string' ? event.event : 'unknown',
    keys: Object.keys(event).sort(),
    status: event.result?.status,
  }));
  if (!cliExited && cli.exitCode === null) cli.stdin.end();
  if (!cliExited && cli.exitCode === null) await waitFor(() => cli.exitCode !== null, 'agy 正常退出', 5000);

  const modelRequests = requests();
  const firstRequest = modelRequests.find(request => hasMarker(request, 'P1-STREAM-FIRST-CODEWORD'));
  const secondRequest = modelRequests.find(request => hasMarker(request, 'P1-STREAM-SECOND-CODEWORD'));
  const results = events.filter(event => event.event === 'result').map(event => event.result ?? {});
  const version = spawnSync(agyBin, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? 'unknown';
  console.log(JSON.stringify({
    result: 'stream-json-probe-complete',
    version,
    processExitCode: cli.exitCode,
    requestCount: modelRequests.length,
    firstPromptReachedFakeModel: Boolean(firstRequest),
    secondPromptReachedFakeModel: Boolean(secondRequest),
    secondPromptWasSeparateRequest: Boolean(firstRequest && secondRequest && firstRequest.id !== secondRequest.id),
    firstRequestAlsoHadSecondPrompt: hasMarker(firstRequest, 'P1-STREAM-SECOND-CODEWORD'),
    secondRequestHadFirstPromptContext: hasMarker(secondRequest, 'P1-STREAM-FIRST-CODEWORD'),
    resultEvents: results.map(result => ({ status: result.status, numTurns: result.num_turns })),
    toolApproval: {
      requestReachedFakeModel: modelRequests.slice(beforeTool).some(request => hasMarker(request, 'P1-STREAM-TOOL-APPROVAL')),
      outputEvents: toolEvents,
      commandCreatedFile: toolFileCreated,
      processAliveAfterTool,
    },
    cancel: {
      requestReachedFakeModel: modelRequests.slice(beforeCancel).some(request => hasMarker(request, 'P1-STREAM-CANCEL-TARGET')),
      signalSent: true,
      outcome: cancelOutcome,
      events: cancelEvents,
      processAliveAfterCancel,
      followupAfterCancel,
    },
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ result: 'inconclusive', error: error instanceof Error ? error.message : String(error),
    processExitCode: cli?.exitCode ?? null, eventNames: events.map(event => event.event ?? 'invalid'), requestCount: requests().length }, null, 2));
  process.exitCode = 1;
} finally {
  await stop(cli);
  await stop(fake);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
