#!/usr/bin/env node
// P2 / CK-06: native app-server + exec resume, isolated HOME, localhost-only fake model.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const portCheck = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP:9001', '-sTCP:LISTEN'], { stdio: 'ignore' });
if (portCheck.status !== 1) throw new Error('无法确认 9001 空闲；未启动探针');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-codex-')));
const home = join(root, 'home');
const codexHome = join(home, '.codex');
const worktree = join(root, 'worktree');
const outside = join(root, 'outside-worktree');
const requestLog = join(root, 'requests.jsonl');
const children = new Set();
const clients = [];
const fakeFile = join(root, 'fake-model.cjs');
const codexBin = process.env.CODEX_BIN || 'codex';
let version = 'not-started';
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
const requests = () => existsSync(requestLog) ? readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const hasMarker = (request, marker) => JSON.stringify(request?.body ?? {}).includes(marker);
const alive = child => child.exitCode === null && child.signalCode === null;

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

class Client {
  nextId = 1;
  pending = new Map();
  turns = new Map();
  commands = [];
  approvals = [];
  decision = 'decline';
  stderr = '';
  notifications = new Map();
  errors = [];
  messages = [];
  entries = [];

  constructor() {
    clients.push(this);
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
        this.messages.push(message);
        if (message.method) this.notifications.set(message.method, (this.notifications.get(message.method) ?? 0) + 1);
        if (message.method === 'error') this.errors.push({ ...message.params?.error, willRetry: message.params?.willRetry });
        if (message.method && message.id !== undefined) {
          if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
            this.approvals.push({ method: message.method, decision: this.decision });
            this.send({ id: message.id, result: { decision: this.decision } });
          } else this.send({ id: message.id, error: { code: -32601, message: 'Local probe does not implement this callback' } });
        } else if (message.method === 'turn/completed') {
          this.turns.set(message.params.turn.id, message.params.turn);
        } else if ((message.method === 'item/started' || message.method === 'item/completed') && message.params?.item?.type === 'commandExecution') {
          this.commands.push({ method: message.method, turnId: message.params.turnId, status: message.params.item.status });
        } else if (!message.method && message.id !== undefined) {
          const item = this.pending.get(message.id);
          if (!item) continue;
          clearTimeout(item.timer); this.pending.delete(message.id);
          if (message.error) item.reject(Object.assign(new Error(String(message.error.message ?? 'RPC failed')), { rpcCode: message.error.code }));
          else item.resolve(message.result);
        }
      }
    });
    this.child.once('exit', () => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('app-server exited')); }
      this.pending.clear();
    });
  }

  send(message) { this.child.stdin.write(`${JSON.stringify(message)}\n`); }
  rpc(method, params) {
    const id = this.nextId++;
    this.entries.push({ seq: id, at: new Date().toISOString(), method, line: JSON.stringify({ id, method, params }), text: Array.isArray(params.input) ? params.input.map(block => block.text ?? '').join('\n') : undefined });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, 20_000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  async initialize() {
    await this.rpc('initialize', { clientInfo: { name: 'cockpit-p2-probe', title: 'Local probe', version: '1' } });
    this.send({ method: 'initialized' });
  }
  async turn(threadId, text, approvalPolicy = 'on-request') {
    const result = await this.rpc('turn/start', { threadId, input: [{ type: 'text', text }], approvalPolicy });
    const turn = await until(() => this.turns.get(result.turn.id), 'turn/completed');
    assert.equal(turn.status, 'completed', `native turn failed: ${JSON.stringify(turn.error)}`);
    return turn;
  }
}

function rolloutInventory(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? rolloutInventory(join(directory, entry.name)) : entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl') ? [join(directory, entry.name)] : []);
}

let fake;
try {
  for (const directory of [codexHome, worktree, outside]) mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', '-q', worktree], { stdio: 'ignore' });
  copyFileSync(resolve('scripts/probes/pc07/fake-model.js'), fakeFile);
  version = execFileSync(codexBin, ['--version'], { encoding: 'utf8' }).trim();
  fake = spawn(process.execPath, [fakeFile], { env: { PATH: process.env.PATH, LOG: requestLog, DELAY_MS: '1000', ESCALATE_DIR: outside }, stdio: 'ignore' });
  children.add(fake);
  await delay(150);
  assert.ok(alive(fake), 'the owned fake-model must be running before launching Codex');
  const first = new Client();
  await first.initialize();
  const started = await first.rpc('thread/start', { cwd: worktree, approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  assert.equal(started.modelProvider, 'cockpit_probe');
  assert.equal(started.model, 'gpt-test');
  const threadId = started.thread.id;
  assert.ok(threadId);
  await first.turn(threadId, 'P2-COCKPIT-FIRST-CODEWORD');
  assert.ok(requests().some(request => hasMarker(request, 'P2-COCKPIT-FIRST-CODEWORD')));

  first.decision = 'accept';
  const beforeAllow = first.approvals.length;
  await first.turn(threadId, 'RUN-TOOL WRITE-A P2-ALLOW-ONCE', 'on-request');
  assert.ok(existsSync(join(outside, 'approved-a.txt')), 'allowed command must actually write its temporary target');
  assert.ok(first.approvals.length > beforeAllow, 'on-request must request approval');
  const beforeNever = first.approvals.length;
  await first.turn(threadId, 'RUN-TOOL WRITE-B P2-NEVER', 'never');
  assert.equal(first.approvals.length, beforeNever, 'never must not ask the host');
  assert.equal(existsSync(join(outside, 'denied-b.txt')), false, 'never must not execute the escalation');
  const neverApprovalCount = first.approvals.length - beforeNever;
  first.decision = 'decline';
  const beforeReturnToAsk = first.approvals.length;
  await first.turn(threadId, 'RUN-TOOL WRITE-B P2-ASK-AGAIN', 'on-request');
  assert.ok(first.approvals.length > beforeReturnToAsk, 'switching back must ask again');
  assert.equal(existsSync(join(outside, 'denied-b.txt')), false, 'the new one-shot decline must not execute');

  // Exercise controls while the model response is delayed. A second macOS
  // sandbox cannot be applied inside this probe's outer localhost-only profile.
  const steering = await first.rpc('turn/start', { threadId, input: [{ type: 'text', text: 'P2-STEER-FIRST' }], approvalPolicy: 'on-request' });
  await until(() => requests().some(request => hasMarker(request, 'P2-STEER-FIRST')), 'model request ready for steer');
  const steer = await first.rpc('turn/steer', { threadId, expectedTurnId: steering.turn.id, input: [{ type: 'text', text: 'P2-STEER-MESSAGE' }] });
  assert.equal(steer.turnId, steering.turn.id);
  await until(() => first.turns.get(steering.turn.id), 'steered turn completion');
  assert.ok(requests().some(request => hasMarker(request, 'P2-STEER-MESSAGE')), 'the actual model request must include the steered input');
  const cancelling = await first.rpc('turn/start', { threadId, input: [{ type: 'text', text: 'P2-CANCEL-THIS-TURN' }], approvalPolicy: 'on-request' });
  await until(() => requests().some(request => hasMarker(request, 'P2-CANCEL-THIS-TURN')), 'model request ready for interrupt');
  await first.rpc('turn/interrupt', { threadId, turnId: cancelling.turn.id });
  const cancelled = await until(() => first.turns.get(cancelling.turn.id), 'interrupted turn completion');
  assert.equal(cancelled.status, 'interrupted');
  assert.ok(alive(first.child));
  await first.turn(threadId, 'P2-AFTER-CANCEL');

  const second = new Client();
  await second.initialize();
  let conflict;
  try { await second.rpc('thread/resume', { threadId, cwd: worktree, approvalPolicy: 'on-request', sandbox: 'workspace-write' }); }
  catch (error) { conflict = { code: error.rpcCode, activeWriter: /active writer|already.*loaded|conflict|locked|in use/i.test(error.message), reason: error.message.slice(0, 300).replaceAll(root, '<probe>') }; }
  await stop(second.child);
  assert.ok(conflict?.activeWriter, 'a second app-server must reject the same live thread writer');
  await stop(first.child);

  const cli = launch(['--disable', 'plugins', 'exec', 'resume', ...provider, '--json', threadId, 'P2-CLI-CONTINUATION']);
  cli.stdin.end();
  let cliOutput = '';
  cli.stdout.setEncoding('utf8'); cli.stderr.resume();
  cli.stdout.on('data', chunk => { cliOutput += chunk; });
  await until(() => !alive(cli), 'codex exec resume exit', 30_000);
  assert.equal(cli.exitCode, 0, 'isolated terminal continuation must exit successfully');
  const cliRequest = requests().find(request => hasMarker(request, 'P2-CLI-CONTINUATION'));
  assert.ok(hasMarker(cliRequest, 'P2-COCKPIT-FIRST-CODEWORD'), 'CLI must receive the app-server history');
  assert.ok(cliOutput.split('\n').some(line => { try { return JSON.parse(line).type === 'turn.completed'; } catch { return false; } }));

  const resumed = new Client();
  await resumed.initialize();
  const loaded = await resumed.rpc('thread/resume', { threadId, cwd: worktree, approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  assert.equal(loaded.thread.id, threadId);
  await resumed.turn(threadId, 'P2-RETURN-TO-COCKPIT');
  const returnRequest = requests().find(request => hasMarker(request, 'P2-RETURN-TO-COCKPIT'));
  assert.ok(hasMarker(returnRequest, 'P2-CLI-CONTINUATION'), 'app-server must receive the CLI continuation');
  await stop(resumed.child);

  const files = rolloutInventory(join(codexHome, 'sessions'));
  assert.ok(files.length, 'the isolated CODEX_HOME must contain a rollout');
  const records = files.flatMap(file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)));
  const summary = records.reduce((types, record) => {
    const key = `${record.type}:${record.payload?.type ?? '-'}`;
    types[key] = (types[key] ?? 0) + 1;
    return types;
  }, {});
  const shapes = new Map();
  for (const record of records) {
    const item = record.type === 'response_item' ? record.payload : record.type === 'event_msg' && record.payload?.type === 'item_completed' ? record.payload.item : undefined;
    if (!item || typeof item !== 'object') continue;
    const key = `${record.type}:${item.type}`;
    if (!shapes.has(key)) shapes.set(key, { type: key, keys: Object.keys(item).sort(), role: item.role, argumentType: typeof item.arguments,
      outputType: typeof item.output, contentTypes: Array.isArray(item.content) ? item.content.map(block => block.type) : undefined });
  }
  let parser;
  if (process.argv.includes('--check-parser')) {
    const { parseCodexRolloutRounds, parseCodexSessionRounds } = await import('../../../dist/task-center/codex-session.js');
    const rolloutLog = files.map(file => readFileSync(file, 'utf8')).join('\n');
    const live = parseCodexSessionRounds(first.messages.map(message => JSON.stringify(message)).join('\n'), first.entries, first.nextId, rolloutLog);
    const saved = parseCodexRolloutRounds(rolloutLog);
    assert.equal(live.rounds.length, 7);
    assert.equal(live.pendingInputs.length, 0);
    assert.equal(live.rounds[4].inputs.length, 2);
    assert.equal(live.rounds[5].state, 'interrupted');
    assert.equal(saved.length, 9);
    assert.equal(saved[0].inputs[0].text, 'P2-COCKPIT-FIRST-CODEWORD');
    assert.equal(saved.at(-1).inputs[0].text, 'P2-RETURN-TO-COCKPIT');
    assert.equal(saved[4].inputs.length, 2);
    assert.equal(saved[5].state, 'interrupted');
    assert.ok(live.rounds[1].steps.some(step => step.kind === 'command' && step.input?.command && typeof step.output === 'string'));
    assert.equal(live.rounds[1].steps.filter(step => step.kind !== 'text').length, 1, 'live and persisted representations must retain one tool call');
    assert.ok(saved[1].steps.some(step => step.input?.cmd && typeof step.output === 'string'));
    assert.ok(live.rounds[2].steps.some(step => /approval policy is Never/.test(step.output ?? '')), 'policy-refused calls missing from notifications must be restored from the rollout');
    assert.ok(live.rounds[2].steps.every(step => !/approval policy is Never/.test(step.output ?? '') || step.status !== 'ok'), 'a text tool error must not be guessed successful');
    assert.ok(saved.every(round => !round.steps.some(step => step.text === round.conclusion)));
    parser = { liveRounds: live.rounds.length, rolloutRounds: saved.length, steerInputs: 2, interruptedRound: true, fullToolValues: true, policyRefusalsRestored: true, duplicateRepresentationsExcluded: true };
  }
  console.log(JSON.stringify({ result: 'codex-local-session-probe-complete', version,
    permissions: { onRequestApproval: first.approvals.length > beforeAllow, allowedFileCreated: true, neverApprovalCount, returnToOnRequestApproval: first.approvals.length > beforeReturnToAsk, declinedFileAbsent: true },
    writerLock: conflict, continuation: { appServerToCli: true, cliToAppServer: true, sameThreadId: true },
    rollout: { files: files.length, recordTypes: summary, shapes: [...shapes.values()], allTimestampsValid: records.every(record => typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp))) },
    ...(parser ? { parser } : {}),
    desktopVisibility: 'requires-user-confirmation', requestCount: requests().length }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ result: 'inconclusive', version, error: error instanceof Error ? error.message : String(error), requests: requests().length,
    toolResults: requests().flatMap(request => Array.isArray(request.body?.input) ? request.body.input.filter(item => item.type === 'function_call_output') : []).slice(-3)
      .map(item => String(item.output ?? '').replaceAll(root, '<probe>').slice(0, 800)),
    clients: clients.map(client => ({ alive: alive(client.child), notifications: Object.fromEntries(client.notifications), errors: client.errors,
      stderr: client.stderr.replaceAll(root, '<probe>') })) }, null, 2));
  process.exitCode = 1;
} finally {
  for (const child of children) await stop(child);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
