#!/usr/bin/env node
// NX-03 复审 #6：Codex 让命令在一轮结束后继续在后台跑时，驾驶舱空闲休眠（关闭 stdin 让 app-server 退出）会不会把它带走。
// 隔离 HOME / CODEX_HOME、macOS sandbox、localhost-only 假模型（scripts/probes/pc07/fake-model.js）；不调用真实模型。
// 假模型让 Codex 用 exec_command 跑一条比让出时间长的命令（sleep 31.4159，独特时长便于找进程），之后回一句话结束这一轮。
// 核实：① 一轮结束时命令进程是否还活着；② 这条命令在 app-server 通知里的样子（item 的 status / processId 等）；
// ③ 关闭 stdin、app-server 退出后，命令进程是否随之结束。
// 用法：node scripts/probes/cockpit/codex-background.mjs（CODEX_BIN 可指定 codex 可执行文件）
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const portCheck = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP:9001', '-sTCP:LISTEN'], { stdio: 'ignore' });
if (portCheck.status !== 1) throw new Error('无法确认 9001 空闲；未启动探针');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-codex-bg-')));
const home = join(root, 'home');
const codexHome = join(home, '.codex');
const worktree = join(root, 'worktree');
const requestLog = join(root, 'requests.jsonl');
const fakeFile = join(root, 'fake-model.cjs');
const codexBin = process.env.CODEX_BIN || 'codex';
const MARK = '31.4159';
const children = new Set();
const provider = [
  '-c', 'model_provider="cockpit_probe"', '-c', 'model="gpt-test"',
  '-c', 'model_providers.cockpit_probe.name="Local fake model"',
  '-c', 'model_providers.cockpit_probe.base_url="http://127.0.0.1:9001/v1"',
  '-c', 'model_providers.cockpit_probe.env_key="OPENAI_API_KEY"',
  '-c', 'model_providers.cockpit_probe.wire_api="responses"',
  '-c', 'features.respect_system_proxy=false', '-c', 'features.system_proxy_fallback=false',
  '-c', 'features.unbounded_connection_retries=false',
  '-c', 'model_providers.cockpit_probe.request_max_retries=0', '-c', 'model_providers.cockpit_probe.stream_max_retries=0',
  '-c', 'otel.metrics_exporter="none"',
];
const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TMPDIR: root, OPENAI_API_KEY: 'local-probe-only', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}") (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/ptmx$")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:9001"))`;
const alive = child => child.exitCode === null && child.signalCode === null;
const sleepers = () => execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(line => line.includes(`sleep ${MARK}`) && !line.includes('grep')).map(line => Number(line.trim().split(/\s+/)[0]));

async function until(predicate, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`等待超时：${description}`);
}

let version = 'not-started';
const messages = [];
try {
  for (const directory of [codexHome, worktree]) mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', '-q', worktree], { stdio: 'ignore' });
  copyFileSync(resolve('scripts/probes/pc07/fake-model.js'), fakeFile);
  version = execFileSync(codexBin, ['--version'], { encoding: 'utf8' }).trim();
  const fake = spawn(process.execPath, [fakeFile], { env: { PATH: process.env.PATH, LOG: requestLog, TOOL_CMD: `sleep ${MARK}; echo bg-done` }, stdio: 'ignore' });
  children.add(fake);
  await delay(150);
  assert.ok(alive(fake), 'fake model must be running');

  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, codexBin, '--disable', 'plugins', 'app-server', ...provider], { cwd: worktree, env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  let buffer = '';
  const pending = new Map();
  const turns = new Map();
  child.stdout.setEncoding('utf8');
  child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      messages.push({ at: Date.now(), message });
      if (message.method && message.id !== undefined) child.stdin.write(`${JSON.stringify({ id: message.id, error: { code: -32601, message: 'probe' } })}\n`);
      else if (message.method === 'turn/completed') turns.set(message.params.turn.id, message.params.turn);
      else if (!message.method && message.id !== undefined) pending.get(message.id)?.(message);
    }
  });
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolvePromise, reject) => {
    const id = nextId++;
    pending.set(id, message => (message.error ? reject(new Error(String(message.error.message))) : resolvePromise(message.result)));
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  await rpc('initialize', { clientInfo: { name: 'cockpit-bg-probe', title: 'Local probe', version: '1' } });
  child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
  const started = await rpc('thread/start', { cwd: worktree, approvalPolicy: 'never', sandbox: 'danger-full-access' });
  const turn = await rpc('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'RUN-TOOL 后台跑一个长命令' }], approvalPolicy: 'never' });
  const completed = await until(() => turns.get(turn.turn.id), 'turn/completed', 60_000);
  const turnEndedAt = Date.now();
  const aliveAtTurnEnd = sleepers();
  const commandEvents = messages.filter(({ message }) => message.params?.item?.type === 'commandExecution' || /commandExecution|process|terminal/i.test(message.method ?? ''))
    .map(({ at, message }) => ({ dtMs: at - turnEndedAt, method: message.method, status: message.params?.item?.status, processId: message.params?.item?.processId ?? message.params?.processId,
      keys: message.params?.item ? Object.keys(message.params.item).sort() : undefined, output: String(message.params?.item?.aggregatedOutput ?? message.params?.delta ?? '').slice(0, 160) }));
  // ③ 关闭 stdin，相当于驾驶舱空闲休眠
  child.stdin.end();
  await until(() => !alive(child), 'app-server exit', 10_000);
  await delay(500);
  const aliveAfterExit = sleepers();
  console.log(JSON.stringify({ result: 'codex-background-probe-complete', version, turnStatus: completed.status,
    processAliveWhenTurnEnded: aliveAtTurnEnd.length > 0, processAliveAfterAppServerExit: aliveAfterExit.length > 0, commandEvents }, null, 2));
  for (const pid of aliveAfterExit) { try { process.kill(pid, 'SIGKILL'); } catch {} }
} catch (error) {
  console.error(JSON.stringify({ result: 'inconclusive', version, error: error instanceof Error ? error.message : String(error),
    lastMessages: messages.slice(-8).map(({ message }) => message.method ?? `response ${message.id}`) }, null, 2));
  process.exitCode = 1;
} finally {
  for (const pid of sleepers()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  for (const child of children) if (alive(child)) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
