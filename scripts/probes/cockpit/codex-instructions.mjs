#!/usr/bin/env node
// NX-03：SESSION_STATUS_PROMPT 能否从「每轮拼在用户消息末尾」下沉为 Codex 线程级 developerInstructions。
// 隔离 HOME / CODEX_HOME、macOS sandbox、localhost-only 假模型（scripts/probes/pc07/fake-model.js）；不调用真实模型。
// 核实：① thread/start 的 developerInstructions 是否进了模型请求、在什么位置、是否混进用户消息；
// ② 换一个 app-server 进程 thread/resume 不带它时，后续轮次是否仍带着（持久在线程里）；
// ③ resume 时再带一次是否重复注入；④ 终端 `codex exec resume` 接着同一线程时是否仍带着；
// ⑤ rollout 里它记成什么角色（终端 / 桌面看历史时会不会显示成用户输入）；
// ⑥ 升级前开的旧线程（开线程时没带）在 resume 时补带，之后的轮次是否生效；
// ⑦ thread/compact/start 压缩之后的轮次是否仍带着。
// 用法：node scripts/probes/cockpit/codex-instructions.mjs（CODEX_BIN 可指定 codex 可执行文件）
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const portCheck = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP:9001', '-sTCP:LISTEN'], { stdio: 'ignore' });
if (portCheck.status !== 1) throw new Error('无法确认 9001 空闲；未启动探针');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-codex-instr-')));
const home = join(root, 'home');
const codexHome = join(home, '.codex');
const worktree = join(root, 'worktree');
const requestLog = join(root, 'requests.jsonl');
const fakeFile = join(root, 'fake-model.cjs');
const codexBin = process.env.CODEX_BIN || 'codex';
const children = new Set();
/** 与 src/task-center/session.ts 的 SESSION_STATUS_PROMPT 相同，另加一个便于定位的标记 */
const MARKER = 'AOS-INSTR-MARKER-7f3c';
const INSTRUCTIONS = `${MARKER} 停下来时最后一行写 \`状态：完成\` 或 \`状态：等你回答\`。`;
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
const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath "${root}")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:9001"))`;
const alive = child => child.exitCode === null && child.signalCode === null;
const requests = () => existsSync(requestLog) ? readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

async function until(predicate, description, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`等待超时：${description}`);
}

function launch(args) {
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, codexBin, ...args], { cwd: worktree, env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  child.once('error', () => {});
  return child;
}

async function stop(child) {
  if (!child || !alive(child)) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  if (await Promise.race([exited.then(() => false), delay(1500).then(() => true)])) child.kill('SIGKILL');
  await exited;
}

/** 最小 app-server 客户端：只做本探针需要的 initialize / thread / turn */
class Client {
  nextId = 1;
  pending = new Map();
  turns = new Map();
  stderr = '';

  constructor() {
    this.child = launch(['--disable', 'plugins', 'app-server', ...provider]);
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4000); });
    this.child.stdout.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.method && message.id !== undefined) this.send({ id: message.id, error: { code: -32601, message: 'probe does not answer callbacks' } });
        else if (message.method === 'turn/completed') this.turns.set(message.params.turn.id, message.params.turn);
        else if (!message.method && message.id !== undefined) {
          const item = this.pending.get(message.id);
          if (!item) continue;
          clearTimeout(item.timer); this.pending.delete(message.id);
          if (message.error) item.reject(new Error(String(message.error.message ?? 'RPC failed')));
          else item.resolve(message.result);
        }
      }
    });
  }

  send(message) { this.child.stdin.write(`${JSON.stringify(message)}\n`); }
  rpc(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, 20_000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  async initialize() {
    await this.rpc('initialize', { clientInfo: { name: 'cockpit-nx03-probe', title: 'Local probe', version: '1' } });
    this.send({ method: 'initialized' });
  }
  async turn(threadId, text) {
    const result = await this.rpc('turn/start', { threadId, input: [{ type: 'text', text }], approvalPolicy: 'never' });
    const turn = await until(() => this.turns.get(result.turn.id), 'turn/completed');
    assert.equal(turn.status, 'completed', `turn failed: ${JSON.stringify(turn.error)}`);
  }
}

/** 一次模型请求里标记出现在哪：instructions 字段、各角色消息；以及出现了几次 */
function placement(request) {
  const body = request?.body ?? {};
  const where = {};
  const count = value => JSON.stringify(value ?? '').split(MARKER).length - 1;
  if (count(body.instructions)) where.instructions = count(body.instructions);
  for (const item of Array.isArray(body.input) ? body.input : []) {
    const n = count(item);
    if (!n) continue;
    const key = `${item.type ?? 'item'}:${item.role ?? '-'}`;
    where[key] = (where[key] ?? 0) + n;
  }
  return where;
}
const requestWith = codeword => requests().find(request => JSON.stringify(request.body ?? {}).includes(codeword));
const userCarriesMarker = where => Object.keys(where).some(key => key.endsWith(':user'));

function rolloutRecords() {
  const walk = dir => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.startsWith('rollout-') ? [join(dir, entry.name)] : []);
  return walk(join(codexHome, 'sessions')).flatMap(file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)));
}

let version = 'not-started';
try {
  for (const directory of [codexHome, worktree]) mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', '-q', worktree], { stdio: 'ignore' });
  copyFileSync(resolve('scripts/probes/pc07/fake-model.js'), fakeFile);
  version = execFileSync(codexBin, ['--version'], { encoding: 'utf8' }).trim();
  const fake = spawn(process.execPath, [fakeFile], { env: { PATH: process.env.PATH, LOG: requestLog }, stdio: 'ignore' });
  children.add(fake);
  await delay(150);
  assert.ok(alive(fake), 'fake model must be running');

  // ① 开线程时带 developerInstructions
  const first = new Client();
  await first.initialize();
  const started = await first.rpc('thread/start', { cwd: worktree, approvalPolicy: 'never', sandbox: 'workspace-write', developerInstructions: INSTRUCTIONS });
  const threadId = started.thread.id;
  await first.turn(threadId, 'NX03-TURN-1');
  await first.turn(threadId, 'NX03-TURN-2');
  const onStart = [placement(requestWith('NX03-TURN-1')), placement(requestWith('NX03-TURN-2'))];
  // ⑦ 压缩：压缩本身是一轮（turn/started → turn/completed）
  const turnsBeforeCompact = first.turns.size;
  await first.rpc('thread/compact/start', { threadId });
  await until(() => first.turns.size > turnsBeforeCompact, 'compaction turn completed', 30_000);
  await first.turn(threadId, 'NX03-AFTER-COMPACT');
  const onCompact = placement(requestWith('NX03-AFTER-COMPACT'));
  await stop(first.child);

  // ② 换进程 thread/resume，不带 developerInstructions
  const second = new Client();
  await second.initialize();
  await second.rpc('thread/resume', { threadId, cwd: worktree, approvalPolicy: 'never', sandbox: 'workspace-write' });
  await second.turn(threadId, 'NX03-RESUME-PLAIN');
  const onPlainResume = placement(requestWith('NX03-RESUME-PLAIN'));
  await stop(second.child);

  // ③ 再换进程 thread/resume，带同样的 developerInstructions
  const third = new Client();
  await third.initialize();
  await third.rpc('thread/resume', { threadId, cwd: worktree, approvalPolicy: 'never', sandbox: 'workspace-write', developerInstructions: INSTRUCTIONS });
  await third.turn(threadId, 'NX03-RESUME-AGAIN');
  const onRepeatResume = placement(requestWith('NX03-RESUME-AGAIN'));
  await stop(third.child);

  // ④ 终端接着同一线程
  const cli = launch(['--disable', 'plugins', 'exec', 'resume', ...provider, '--json', threadId, 'NX03-TERMINAL']);
  cli.stdin.end(); cli.stdout.resume(); cli.stderr.resume();
  await until(() => !alive(cli), 'codex exec resume exit', 30_000);
  assert.equal(cli.exitCode, 0, 'terminal continuation must succeed');
  const onTerminal = placement(requestWith('NX03-TERMINAL'));

  // ⑥ 旧线程：开线程时不带，resume 时补带
  const legacy = new Client();
  await legacy.initialize();
  const legacyThread = (await legacy.rpc('thread/start', { cwd: worktree, approvalPolicy: 'never', sandbox: 'workspace-write' })).thread.id;
  await legacy.turn(legacyThread, 'NX03-LEGACY-BEFORE');
  await stop(legacy.child);
  const upgraded = new Client();
  await upgraded.initialize();
  await upgraded.rpc('thread/resume', { threadId: legacyThread, cwd: worktree, approvalPolicy: 'never', sandbox: 'workspace-write', developerInstructions: INSTRUCTIONS });
  await upgraded.turn(legacyThread, 'NX03-LEGACY-AFTER');
  await stop(upgraded.child);
  const onLegacyUpgrade = { before: placement(requestWith('NX03-LEGACY-BEFORE')), after: placement(requestWith('NX03-LEGACY-AFTER')) };

  // ⑤ rollout 里的记录
  const rolloutRoles = {};
  for (const record of rolloutRecords()) {
    if (!JSON.stringify(record).includes(MARKER)) continue;
    const key = `${record.type}:${record.payload?.type ?? '-'}:${record.payload?.role ?? '-'}`;
    rolloutRoles[key] = (rolloutRoles[key] ?? 0) + 1;
  }

  const verdict = {
    reachesModel: onStart.every(where => Object.keys(where).length > 0),
    neverInUserMessage: ![...onStart, onPlainResume, onRepeatResume, onTerminal].some(userCarriesMarker),
    persistsAcrossPlainResume: Object.keys(onPlainResume).length > 0,
    duplicatedOnRepeatResume: Object.values(onRepeatResume).reduce((a, b) => a + b, 0) > Object.values(onPlainResume).reduce((a, b) => a + b, 0),
    persistsInTerminalResume: Object.keys(onTerminal).length > 0,
    rolloutUserRecords: Object.keys(rolloutRoles).filter(key => key.endsWith(':user')),
    persistsAfterCompact: Object.keys(onCompact).length > 0,
    legacyThreadPicksUpOnResume: Object.keys(onLegacyUpgrade.after).length > 0 && !Object.keys(onLegacyUpgrade.before).length,
  };
  console.log(JSON.stringify({ result: 'codex-instructions-probe-complete', version, placement: { onStart, onCompact, onPlainResume, onRepeatResume, onTerminal, onLegacyUpgrade }, rolloutRoles, verdict }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ result: 'inconclusive', version, error: error instanceof Error ? error.message : String(error), requests: requests().length }, null, 2));
  process.exitCode = 1;
} finally {
  for (const child of children) await stop(child);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
