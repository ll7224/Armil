#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Never connect the probe to somebody else's service on the fixture port.
const portCheck = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP:9001', '-sTCP:LISTEN'], { stdio: 'ignore' });
if (portCheck.status !== 1) throw new Error('无法确认 9001 空闲；未启动探针，请先检查本地端口');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-agy-load-')));
const worktree = join(root, 'worktree');
const wrongWorktree = join(root, 'other-worktree');
const requestLog = join(root, 'requests.jsonl');
const fakeModelCopy = join(root, 'fake-model.cjs');
copyFileSync(resolve('scripts/probes/pc07/fake-model.js'), fakeModelCopy);
for (const path of [join(root, 'home'), worktree, wrongWorktree]) mkdirSync(path, { recursive: true });
// Top-level `agy` only honors GEMINI_API_KEY when this provider is selected.
// Keep the setting inside the temporary HOME so the probe never reads or
// changes the user's real Antigravity configuration.
const cliSettingsDir = join(root, 'home', '.gemini', 'antigravity-cli');
mkdirSync(cliSettingsDir, { recursive: true });
writeFileSync(join(cliSettingsDir, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));

const fake = spawn(process.execPath, [fakeModelCopy], { env: { PATH: process.env.PATH, LOG: requestLog,
  GEMINI_SKIP_RESTART_NOTICE: '1',
  GEMINI_TOOL_OVERRIDES: JSON.stringify({ 'P1-LOAD-FIRST-CODEWORD': 'write_file', 'P1-LOAD-WRONG-CWD-CODEWORD': 'run_command', 'P1-LOAD-PROCESS-CWD-CODEWORD': 'run_command' }),
  GEMINI_TOOL_ARGS: JSON.stringify({
    write_file: { Path: join(worktree, 'p1-transcript-tool.txt'), Content: 'fake transcript tool side effect\n' },
    run_command: { CommandLine: 'pwd -P > cwd-probe.txt', toolSummary: 'Record the restored session working directory', WaitMsBeforeAsync: 1000 },
  }),
}, stdio: 'ignore' });
let acp;
let stdoutBuffer = '';
let nextId = 1;
const pending = new Map();
const updates = [];

class ProbeInconclusive extends Error {
  constructor(message, evidence) {
    super(message);
    this.name = 'ProbeInconclusive';
    this.evidence = evidence;
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function requests() {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}
function homeInventory() {
  const base = join(root, 'home');
  const visit = (directory, prefix = '') => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name);
    return entry.isDirectory() ? visit(full, relative) : [{ path: relative, size: statSync(full).size }];
  });
  return visit(base).sort((a, b) => a.path.localeCompare(b.path));
}
function transcriptSummary(sessionId) {
  const path = join(root, 'home', '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (!existsSync(path)) return { found: false };
  const records = readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  return { found: true, recordCount: records.length, records: records.map(record => ({ keys: Object.keys(record).sort(), type: record.type,
    source: record.source, status: record.status, stepIndex: record.step_index, createdAt: record.created_at,
    role: record.message?.role ?? record.role, contentType: typeof record.content,
    contentLength: typeof record.content === 'string' ? record.content.length : undefined,
    contentTypes: Array.isArray(record.message?.content) ? record.message.content.map(block => block.type) : undefined,
    toolCalls: Array.isArray(record.tool_calls) ? record.tool_calls.map(call => ({ keys: Object.keys(call).sort(), name: call.name ?? call.tool_name,
      argsType: typeof (call.args ?? call.arguments ?? call.input), argsKeys: Object.keys(call.args ?? call.arguments ?? call.input ?? {}).sort() })) : undefined })) };
}
async function checkTranscriptParser(sessionId, cwdResults) {
  // Build first, then opt into checking the production parser against the native
  // transcript from this isolated run. No user conversation content is read.
  const { parseAgyTranscriptRounds, agyTranscriptLastStep } = await import('../../../dist/task-center/agy-live.js');
  const path = join(root, 'home', '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const transcript = readFileSync(path, 'utf8');
  const rounds = parseAgyTranscriptRounds(transcript);
  const completedCwdProbes = cwdResults.filter(result => !result.rejected);
  assert.equal(rounds.length, 3 + completedCwdProbes.length);
  assert.equal(rounds[0].inputs[0].text, 'RUN-TOOL P1-LOAD-FIRST-CODEWORD');
  const tool = rounds[0].steps.find(step => step.name === 'write_file');
  assert.equal(tool?.input?.Content, 'fake transcript tool side effect\n');
  assert.equal(tool?.status, 'ok');
  assert.match(tool?.output ?? '', /Created file\./);
  for (const [index, result] of completedCwdProbes.entries()) {
    const round = rounds[2 + index];
    assert.equal(round.inputs[0].text, `RUN-TOOL ${result.marker}`);
    const command = round.steps.find(step => step.name === 'run_command');
    assert.equal(command?.input?.CommandLine, 'pwd -P > cwd-probe.txt');
    assert.equal(command?.status, 'ok');
    assert.ok(command.output?.length, 'the native command result is preserved');
  }
  assert.ok(rounds.every(round => round.source === 'terminal' && /^ACK-\d+$/.test(round.conclusion)));
  assert.ok(rounds.every(round => !round.steps.some(step => step.text === round.conclusion)));
  return { rounds: rounds.length, lastStep: agyTranscriptLastStep(transcript), toolInputOutputPreserved: true, cwdCommandsPreserved: completedCwdProbes.length, separateConclusions: true };
}
async function waitFor(predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    if (fake.exitCode !== null) throw new Error('fake-model 意外退出');
    if (acp?.exitCode !== null && acp?.exitCode !== undefined) throw new Error(`agy ACP 意外退出：${acp.exitCode}`);
    await delay(40);
  }
  throw new Error(`等待超时：${description}`);
}
async function waitForFake() {
  await waitFor(() => {
    const listener = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP:9001', '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    if (listener.status === 1) return false;
    if (listener.status !== 0) throw new Error('无法核实 9001 监听进程；未启动 agy');
    const pids = listener.stdout.trim().split(/\s+/);
    if (pids.length !== 1 || Number(pids[0]) !== fake.pid) throw new Error('9001 不是本次 fake-model 持有；未启动 agy');
    return true;
  }, '本次 fake-model 独占监听 9001', 5000);
}
function send(message) { acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
function rpc(method, params, timeoutMs = 15_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
    pending.set(id, { method, resolve, reject, timer });
    send({ id, method, params });
  });
}
function onLine(line) {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && message.method) {
    if (message.method === 'session/request_permission') {
      const option = message.params?.options?.find(value => value.kind === 'allow_once');
      acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id,
        result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } })}\n`);
    } else acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'session client does not implement callbacks' } })}\n`);
    return;
  }
  if (message.id !== undefined) {
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer); pending.delete(message.id);
    if (message.error) item.reject(Object.assign(new Error(`${item.method}: ${message.error.message ?? 'RPC error'}`), { rpcCode: message.error.code }));
    else item.resolve(message.result);
    return;
  }
  if (message.method === 'session/update') updates.push(message.params?.update ?? {});
}
function launchAcp(cwd = worktree) {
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
  // Keep ACP and print mode on the same isolated defaults. The top-level print
  // command does not expose ACP's --app-data-dir/--gemini-dir flags, so using
  // custom ACP-only directories would make the conversation comparison false.
  acp = spawn('/usr/bin/sandbox-exec', ['-p', profile, process.env.AGY_BIN || 'agy', 'acp',
    '--log-file', join(root, 'agy.log')],
  { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  acp.stdout.setEncoding('utf8');
  acp.stdout.on('data', chunk => {
    stdoutBuffer += chunk;
    let newline;
    while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, newline); stdoutBuffer = stdoutBuffer.slice(newline + 1); onLine(line);
    }
  });
  acp.stderr.setEncoding('utf8');
  acp.stderr.resume();
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timedOut = await Promise.race([exited.then(() => false), delay(1000).then(() => true)]);
  if (timedOut && child.exitCode === null) child.kill('SIGKILL');
  await Promise.race([exited, delay(1000)]);
}
async function withAcp(work, cwd = worktree) {
  launchAcp(cwd);
  try {
    await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
    await rpc('authenticate', { methodId: 'gemini-api-key' });
    return await work();
  } finally {
    for (const item of pending.values()) clearTimeout(item.timer);
    pending.clear();
    await stop(acp);
    acp = undefined; stdoutBuffer = '';
  }
}
function markerInRequest(marker, request) { return JSON.stringify(request?.body ?? {}).includes(marker); }
async function probeLoadCwd(sessionId, processCwd, loadCwd, marker) {
  const directoryName = directory => directory === worktree ? 'original-worktree' : 'other-worktree';
  // Both candidates belong to this probe. Clear the previous observation so a
  // second process cannot appear to have executed a command it never ran.
  for (const directory of [worktree, wrongWorktree]) rmSync(join(directory, 'cwd-probe.txt'), { force: true });
  return withAcp(async () => {
    let loaded;
    try { loaded = await rpc('session/load', { sessionId, cwd: loadCwd, mcpServers: [] }); }
    catch (error) {
      if (Number.isInteger(error?.rpcCode)) return { rejected: true, marker, rpcCode: error.rpcCode, error: error.message };
      throw error;
    }
    const before = requests().length;
    const prompt = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: `RUN-TOOL ${marker}` }] }, 20_000);
    const roundRequests = requests().slice(before);
    const latest = roundRequests.find(request => markerInRequest(marker, request));
    const commandResultReturned = roundRequests.some(request => request.body?.contents?.at(-1)?.parts?.some(part => part.functionResponse?.name === 'run_command'));
    const toolLocations = [worktree, wrongWorktree].filter(directory => existsSync(join(directory, 'cwd-probe.txt')))
      .map(directory => ({ directory: directoryName(directory), matchesPwd: readFileSync(join(directory, 'cwd-probe.txt'), 'utf8').trim() === directory }));
    const evidence = { rejected: false, marker, loaded: Boolean(loaded), processCwd: directoryName(processCwd), loadCwd: directoryName(loadCwd),
      promptStopReason: prompt?.stopReason ?? 'resolved', priorContextIncluded: markerInRequest('P1-LOAD-FIRST-CODEWORD', latest), commandResultReturned, toolLocations,
      restartNoticeObserved: roundRequests.some(request => JSON.stringify(request.body?.contents ?? []).includes('[Notice] All your subagents and background tasks have been stopped due to server restart.')) };
    if (!latest || !evidence.priorContextIncluded || prompt?.stopReason !== 'end_turn' || !commandResultReturned || toolLocations.length !== 1 || !toolLocations[0].matchesPwd)
      throw new ProbeInconclusive('不同 cwd 的 session/load 未取得唯一且已完成的命令副作用', { cwd: evidence });
    return { ...evidence, toolWorkingDirectory: toolLocations[0].directory };
  }, processCwd);
}
async function runCliConversation(sessionId) {
  const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:9001"))`;
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: root, GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9001', GEMINI_API_KEY: 'fake-local-probe-key', AGENT_OS_GEMINI_MODEL: 'gemini-test', AGENT_OS_GEMINI_SMALL_MODEL: 'gemini-test' };
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, process.env.AGY_BIN || 'agy', '--conversation', sessionId, '-p', 'P1-CONVERSATION-CLI', '--output-format', 'stream-json', '--log-file', join(root, 'agy-cli.log')], { cwd: worktree, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let authRequired = false; let terminationRequested = false;
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => {
    if (!/authentication required|waiting for authentication|authentication failed/i.test(String(chunk)) || terminationRequested) return;
    authRequired = true;
    terminationRequested = true;
    child.kill('SIGTERM');
  });
  let timer;
  const exit = await Promise.race([
    new Promise(resolve => {
      child.once('error', error => resolve({ code: null, signal: null, timedOut: false, spawnError: error.message }));
      child.once('exit', (code, signal) => resolve({ code, signal, timedOut: false }));
    }),
    new Promise(resolve => { timer = setTimeout(() => resolve(null), 25_000); }),
  ]);
  clearTimeout(timer);
  if (exit) return { ...exit, authRequired, stdout: out };
  await stop(child);
  return { code: null, signal: null, timedOut: true, authRequired, stdout: out };
}

function parseNdjson(output) {
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

try {
  await waitForFake();
  const first = await withAcp(async () => {
    const session = await rpc('session/new', { cwd: worktree, mcpServers: [] });
    const before = requests().length;
    const prompt = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'RUN-TOOL P1-LOAD-FIRST-CODEWORD' }] });
    await waitFor(() => requests().slice(before).some(request => markerInRequest('P1-LOAD-FIRST-CODEWORD', request)), '第一轮请求到达 fake-model');
    return { sessionId: session.sessionId, promptStopReason: prompt?.stopReason ?? 'resolved' };
  });
  const second = await withAcp(async () => {
    const loaded = await rpc('session/load', { sessionId: first.sessionId, cwd: worktree, mcpServers: [] });
    const before = requests().length;
    const prompt = await rpc('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'P1-LOAD-SECOND-CODEWORD' }] });
    await waitFor(() => requests().slice(before).some(request => markerInRequest('P1-LOAD-SECOND-CODEWORD', request)), '恢复后的请求到达 fake-model');
    const latest = requests().slice(before).find(request => markerInRequest('P1-LOAD-SECOND-CODEWORD', request));
    return { loaded: Boolean(loaded), promptStopReason: prompt?.stopReason ?? 'resolved', priorContextIncluded: markerInRequest('P1-LOAD-FIRST-CODEWORD', latest) };
  });
  const wrongCwd = await probeLoadCwd(first.sessionId, worktree, wrongWorktree, 'P1-LOAD-WRONG-CWD-CODEWORD');
  const differentProcessCwd = await probeLoadCwd(first.sessionId, wrongWorktree, worktree, 'P1-LOAD-PROCESS-CWD-CODEWORD');
  const cli = await runCliConversation(first.sessionId);
  const cliOutputRecords = parseNdjson(cli.stdout);
  const cliResult = cliOutputRecords.find(record => record.event === 'result')?.result;
  const cliRequest = requests().find(request => markerInRequest('P1-CONVERSATION-CLI', request));
  const cliHistoryIncluded = cliRequest
    ? markerInRequest('P1-LOAD-FIRST-CODEWORD', cliRequest)
      && markerInRequest('P1-LOAD-SECOND-CODEWORD', cliRequest)
    : false;
  const cliEvidence = {
    code: cli.code,
    signal: cli.signal,
    timedOut: cli.timedOut,
    authRequired: cli.authRequired,
    streamJsonRecords: cliOutputRecords.length,
    responseStatus: cliResult?.status ?? null,
    numTurns: cliResult?.num_turns ?? null,
    requestReachedFakeModel: Boolean(cliRequest),
    historyIncluded: cliHistoryIncluded,
  };
  if (!second.priorContextIncluded) throw new ProbeInconclusive('session/load 返回成功，但恢复后的模型请求没有包含首轮上下文', { first, second, wrongCwd, cli: cliEvidence });
  if (cli.authRequired) throw new ProbeInconclusive('agy --conversation 进入认证流程；隔离假模型环境无法完成 CLI 对比', { first, second, wrongCwd, cli: cliEvidence });
  if (cli.timedOut || cli.code !== 0 || cli.signal) {
    throw new ProbeInconclusive(`agy --conversation 未正常退出：${JSON.stringify({ code: cli.code, signal: cli.signal, timedOut: cli.timedOut })}`, { first, second, wrongCwd, cli: cliEvidence });
  }
  if (cli.spawnError) throw new ProbeInconclusive(`agy --conversation 无法启动：${cli.spawnError}`, { first, second, wrongCwd, cli: cliEvidence });
  if (!cliRequest) throw new ProbeInconclusive('agy --conversation 没有向本地 fake-model 发出请求', { first, second, wrongCwd, cli: cliEvidence });
  if (!cliOutputRecords.length) throw new ProbeInconclusive('agy --conversation 没有输出可解析的 stream-json 记录', { first, second, wrongCwd, cli: cliEvidence });
  if (cliResult?.status !== 'SUCCESS') throw new ProbeInconclusive(`agy --conversation 的 stream-json 结果不是 SUCCESS：${cliResult?.status ?? 'missing'}`, { first, second, wrongCwd, cli: cliEvidence });
  const parser = process.argv.includes('--check-parser') ? await checkTranscriptParser(first.sessionId, [wrongCwd, differentProcessCwd]) : undefined;
  console.log(JSON.stringify({ result: 'session-load-probe-complete', version: 'agy 1.5.12', sessionId: first.sessionId,
    first, second, wrongCwd, differentProcessCwd, cli: cliEvidence,
    homeInventory: homeInventory().map(file => ({ ...file, sessionIdInName: file.path.includes(first.sessionId) })),
    transcriptSummary: transcriptSummary(first.sessionId), ...(parser ? { parser } : {}),
    updates: updates.map(update => update.sessionUpdate ?? 'unknown'), requestCount: requests().length }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ result: 'inconclusive', error: error instanceof Error ? error.message : String(error), ...(error instanceof ProbeInconclusive ? error.evidence : {}), requests: requests().map(request => request.url) }, null, 2));
  process.exitCode = 1;
} finally {
  await stop(acp); await stop(fake); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
