import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';
import { AccountAuthManager } from '../src/task-center/account-auth.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { createTaskCenterHandler } from '../src/task-center/http.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import {
  PiRpcDriver,
  createPiRpcReplayParser,
  piApprovalLine,
  piPermissionRequest,
  piPromptLine,
  probePiRpcHandshake,
  splitPiModelSpec,
} from '../src/task-center/engines/index.ts';
import {
  UniversalAcpDriver,
  createAcpReplayParser,
  agyPromptLine,
} from '../src/task-center/agy-live.ts';

const GENERIC_ACP_FIXTURE = resolve('tests/fixtures/generic-acp.cjs');
const PI_RPC_FIXTURE = resolve('tests/fixtures/pi-rpc.cjs');

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(check, label = 'condition', ms = 15_000, onTimeout) {
  const end = Date.now() + ms;
  for (;;) {
    const val = await check();
    if (val) return val;
    if (Date.now() > end) {
      const extra = onTimeout ? `\n${onTimeout()}` : '';
      throw new Error(`Timed out waiting for ${label}${extra}`);
    }
    await new Promise(r => setTimeout(r, 25));
  }
}

function invokeHandler(handler, method, url, { token, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const req = Readable.from(payload.length ? [payload] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      writeHead(code, headers) {
        this.statusCode = code;
        if (headers) for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
        return this;
      },
      write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolvePromise({ status: this.statusCode, json, text });
      },
      on() { return this; },
      once() { return this; },
      emit() { return false; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test('MA-02 unit: PiRpcDriver state machine, replay parser, and approval wire format', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ma02-pi-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);

  const driver = new PiRpcDriver(inbox, dir, {
    engine: 'omp',
    cwd: dir,
    permissionMode: 'auto',
    requestedModel: 'deepseek/deepseek-reasoner',
    requestedEffort: 'high',
    promptText: '修复登录校验',
    promptLabel: '修复登录校验',
  });
  driver.start();
  const entries1 = inbox.entries();
  assert.equal(entries1.length, 1);
  assert.equal(entries1[0].method, 'get_state');

  driver.line(JSON.stringify({
    type: 'response',
    id: `pi-${entries1[0].seq}`,
    command: 'get_state',
    success: true,
    data: {
      sessionId: 'pi-s1',
      sessionFile: join(dir, 'pi-s1.jsonl'),
      model: { id: 'claude-sonnet-4-5', provider: 'anthropic', contextWindow: 200000 },
      thinkingLevel: 'medium',
    },
  }));
  const entries2 = inbox.entries();
  assert.equal(entries2[1].method, 'get_available_models');

  driver.line(JSON.stringify({
    type: 'response',
    id: `pi-${entries2[1].seq}`,
    command: 'get_available_models',
    success: true,
    data: {
      models: [
        { id: 'claude-sonnet-4-5', provider: 'anthropic', reasoning: true, contextWindow: 200000 },
        { id: 'deepseek-reasoner', provider: 'deepseek', reasoning: true, contextWindow: 128000 },
      ],
    },
  }));
  const entries3 = inbox.entries();
  assert.equal(entries3[2].method, 'set_model');
  assert.deepEqual(splitPiModelSpec('deepseek/deepseek-reasoner', driver.snapshot().modelOptions), {
    provider: 'deepseek',
    modelId: 'deepseek-reasoner',
  });

  driver.line(JSON.stringify({
    type: 'response',
    id: `pi-${entries3[2].seq}`,
    command: 'set_model',
    success: true,
    data: { provider: 'deepseek', modelId: 'deepseek-reasoner', contextWindow: 128000 },
  }));
  const entries4 = inbox.entries();
  assert.equal(entries4[3].method, 'set_thinking_level');

  driver.line(JSON.stringify({
    type: 'response',
    id: `pi-${entries4[3].seq}`,
    command: 'set_thinking_level',
    success: true,
    data: { thinkingLevel: 'high' },
  }));
  const snap = driver.snapshot();
  assert.equal(snap.ready, true);
  assert.equal(snap.model, 'deepseek/deepseek-reasoner');
  assert.equal(snap.effort, 'high');
  const promptEntry = inbox.entries().find(e => e.method === 'prompt');
  assert.ok(promptEntry, 'driver queues initial prompt after handshake');

  // Permission request & response
  const req = piPermissionRequest(JSON.stringify({
    type: 'extension_ui_request',
    id: 'ui-42',
    method: 'confirm',
    title: '执行命令',
    message: '允许运行 pnpm test？',
    toolCall: { name: 'bash', input: { command: 'pnpm test' } },
  }));
  assert.equal(req?.id, 'ui-42');
  assert.equal(req?.tool, 'bash');
  const allowPayload = JSON.parse(piApprovalLine(req, true, ''));
  assert.deepEqual(allowPayload, { type: 'extension_ui_response', id: 'ui-42', confirmed: true });
  const denyPayload = JSON.parse(piApprovalLine(req, false, 'no'));
  assert.deepEqual(denyPayload, { type: 'extension_ui_response', id: 'ui-42', confirmed: false, cancelled: true });

  // Replay parser streaming + tool + usage + snapshotKey
  const parser = createPiRpcReplayParser();
  const logLines = [
    JSON.stringify({ type: 'agent_start' }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '先检查测试' } }),
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'pnpm test' } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: { content: [{ type: 'text', text: 'all green' }] }, isError: false }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已修复完成。\n状态：完成' } }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1000, output: 200, totalTokens: 1200 } } }),
    JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop' }] }),
  ];
  parser.feedLines(logLines, inbox.entries(), promptEntry.seq);
  assert.equal(parser.stableRounds.length, 1);
  assert.equal(parser.stableRounds[0].state, 'review');
  assert.equal(parser.stableRounds[0].conclusion, '已修复完成。');
  assert.equal(parser.stableRounds[0].steps[0].kind, 'reasoning');
  assert.equal(parser.stableRounds[0].steps[1].kind, 'command');
  assert.equal(parser.stableRounds[0].steps[1].output, 'all green');
  assert.deepEqual(parser.stableSnapshotKeys, [`pi:${promptEntry.seq}`]);
  assert.equal(parser.contextUsage?.usedTokens, 1200);
  assert.equal(parser.contextUsage?.source, 'pi-rpc');
});

test('MA-02 unit: UniversalAcpDriver v2->v1 fallback, legacy session/set_model, and reasoning chunks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ma02-acp-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);

  const driver = new UniversalAcpDriver(inbox, dir, {
    engine: 'dsh',
    protocolVersion: 'auto',
    cwd: dir,
    permissionMode: 'auto',
    requestedModel: 'deepseek-v3',
    promptText: '检查模块边界',
    promptLabel: '检查模块边界',
  });
  driver.start();
  const initV2 = inbox.entries()[0];
  assert.equal(JSON.parse(initV2.line).params.protocolVersion, 2);

  // Server rejects v2 -> driver automatically retries v1
  driver.line(JSON.stringify({ jsonrpc: '2.0', id: initV2.seq, error: { code: -32602, message: 'unsupported v2' } }));
  assert.equal(driver.fatal(), undefined, 'v2 rejection triggers v1 fallback instead of failing');
  const initV1 = inbox.entries()[1];
  assert.equal(JSON.parse(initV1.line).params.protocolVersion, 1);

  driver.line(JSON.stringify({ jsonrpc: '2.0', id: initV1.seq, result: { protocolVersion: 1 } }));
  const sessNew = inbox.entries()[2];
  assert.equal(sessNew.method, 'session/new');

  // Legacy ACP models shape (without configOptions)
  driver.line(JSON.stringify({
    jsonrpc: '2.0',
    id: sessNew.seq,
    result: {
      sessionId: 'dsh-1',
      models: {
        currentModelId: 'deepseek-r1',
        availableModels: [{ modelId: 'deepseek-r1', name: 'R1' }, { modelId: 'deepseek-v3', name: 'V3' }],
      },
    },
  }));
  // set_mode fails gracefully on non-agy ACP without killing session
  const setMode = inbox.entries()[3];
  assert.equal(setMode.method, 'session/set_mode');
  driver.line(JSON.stringify({ jsonrpc: '2.0', id: setMode.seq, error: { code: -32601, message: 'not implemented' } }));
  assert.equal(driver.fatal(), undefined);

  const setModel = inbox.entries()[4];
  assert.equal(setModel.method, 'session/set_model');
  assert.equal(JSON.parse(setModel.line).params.modelId, 'deepseek-v3');
  driver.line(JSON.stringify({ jsonrpc: '2.0', id: setModel.seq, result: { modelId: 'deepseek-v3' } }));
  assert.equal(driver.snapshot().ready, true);
  assert.equal(driver.snapshot().model, 'deepseek-v3');

  // Generic ACP replay handles agent_thought_chunk and does not treat HTML goal comments as agy goal mode
  const parser = createAcpReplayParser('dsh');
  const pSeq = inbox.entries().find(e => e.method === 'session/prompt').seq;
  parser.feedLines([
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '逐步分析' } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成分析。\n状态：完成' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: pSeq, result: { stopReason: 'end_turn' } }),
  ], inbox.entries(), pSeq);
  assert.equal(parser.stableRounds.length, 1);
  assert.equal(parser.stableRounds[0].steps[0].kind, 'reasoning');
  assert.equal(parser.stableRounds[0].steps[0].text, '逐步分析');
  assert.equal(parser.stableRounds[0].conclusion, '完成分析。');
  assert.equal(parser.goalState, undefined);
});

test('MA-02 probe & HTTP: probe-custom validates both ACP (v2->v1) and Pi-RPC live handshakes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ma02-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const piProbe = await probePiRpcHandshake({
    command: [process.execPath, PI_RPC_FIXTURE],
    cwd: root,
    timeoutMs: 4_000,
  });
  assert.equal(piProbe.ok, true, piProbe.message);
  assert.equal(piProbe.protocol, 'pi-rpc');
  assert.equal(piProbe.modelCount, 3);
  assert.equal(piProbe.agentName, 'mock-omp-rpc');

  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const ledger = new UsageLedger(db);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir: root, store });
  const cliScanner = new CliScanner({ env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root }, timeoutMs: 4_000, catalog: engineAccounts.catalog });
  const authManager = new AccountAuthManager({ dataDir: root, registry: engineAccounts, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root } });
  t.after(() => authManager.stop());
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });
  const modelCatalog = new LocalModelCatalog(root, { env: { HOME: root } });
  t.after(() => modelCatalog.stop());
  const executor = new LocalStageExecutor({ dataDir: root, worktreeDir: join(root, 'wt'), engineAccounts, accountPool, modelCatalog });
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [],
    ledger,
    cockpit: {
      executor,
      dataDir: root,
      agents: [],
      engineAccounts,
      cliScanner,
      authManager,
      accountPool,
      modelCatalog,
    },
  });

  const acpRes = await invokeHandler(handler, 'POST', '/api/v1/cockpit/engines/probe-custom', {
    token: adminToken,
    body: {
      protocol: 'acp',
      command: [process.execPath, GENERIC_ACP_FIXTURE],
      env: { ACP_REJECT_V2: '1' },
      handshakeProbe: true,
    },
  });
  assert.equal(acpRes.status, 200);
  assert.equal(acpRes.json.ok, true, JSON.stringify(acpRes.json));
  assert.equal(acpRes.json.handshake.protocol, 'acp');
  assert.equal(acpRes.json.handshake.protocolVersion, 'v1');
  assert.equal(acpRes.json.handshake.agentName, 'mock-dsh-acp');

  const piRes = await invokeHandler(handler, 'POST', '/api/v1/cockpit/engines/probe-custom', {
    token: adminToken,
    body: {
      protocol: 'pi-rpc',
      command: [process.execPath, PI_RPC_FIXTURE],
      handshakeProbe: true,
    },
  });
  assert.equal(piRes.status, 200);
  assert.equal(piRes.json.ok, true, JSON.stringify(piRes.json));
  assert.equal(piRes.json.handshake.protocol, 'pi-rpc');
  assert.equal(piRes.json.handshake.modelCount, 3);
});

test('MA-02 E2E (UniversalAcpDriver on dsh): streaming, approval, live set_model, cancel & Git Worktree Diff', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ma02-e2e-acp-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@armil.local');
  git(repo, 'config', 'user.name', 'Armil Test');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const project = { id: 'p-acp', name: 'ACP Repo', workspaceDir: repo, maxConcurrency: 2 };
  const agent = {
    id: 'local-dsh',
    role: 'DeepSeek DSH',
    capabilities: ['develop'],
    engine: 'dsh',
    provider: 'openai',
    model: 'default',
    projects: ['p-acp'],
    permissionMode: 'auto',
    maxConcurrency: 2,
  };
  const local = new LocalStageExecutor({
    dataDir: join(root, 'data'),
    worktreeDir: join(root, 'worktrees'),
    engineCommands: { dsh: [process.execPath, GENERIC_ACP_FIXTURE] },
    env: {
      HOME: join(root, 'home'),
      ACP_REJECT_V2: '1',
      ACP_USE_LEGACY_MODELS: '1',
      ACP_REJECT_SET_MODE: '1',
    },
  });
  const agents = new AgentRegistry([agent], [project], [], {}, true);
  const scheduler = new TaskScheduler(store, local, [project], { owner: 'ma02-acp', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 2 });
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) for (const st of store.listStageTasks(wi.id)) await local.ensureStopped(st).catch(() => {});
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  scheduler.start();

  // Round 1: EDIT_FILE -> streaming reasoning + tool + real Worktree Diff
  const item = store.createWorkItem({
    projectId: 'p-acp',
    template: 'session',
    title: 'DSH ACP E2E',
    goal: '请执行 EDIT_FILE 并验证改动',
    requestedAgents: { develop: 'local-dsh' },
    workspaceMode: 'worktree',
  });
  const stageId = store.listStageTasks(item.id)[0].id;
  const stage = () => store.getStageTask(stageId);

  const view1 = await until(() => {
    const v = local.session(stage());
    return v.rounds.length >= 1 && v.state === 'review' && v.changes?.files >= 1 ? v : null;
  }, 'ACP round 1 settled with diff', 15_000, () => JSON.stringify({ stage: stage(), session: local.session(stage()) }));
  assert.equal(view1.model.value, 'deepseek-r1');
  assert.equal(view1.model.source, 'acp');
  assert.equal(view1.model.switchable, true);
  assert.equal(view1.contextUsage?.usedTokens, 4200);
  assert.ok(view1.rounds[0].steps.some(s => s.kind === 'reasoning'));
  const diff1 = local.diff(stage());
  assert.ok(diff1.current.files.some(f => f.path === 'acp-output.txt'), 'round 1 Worktree Diff captures acp-output.txt');

  // Live model switch via session/set_model -> round 2 reflects new model in file
  const switched = await local.setModel(stage(), 'deepseek-v3', 'admin');
  assert.equal(switched.to, 'deepseek-v3');
  await until(() => local.session(stage()).model?.value === 'deepseek-v3', 'ACP model switched to deepseek-v3');

  // Round 2: NEED_APPROVAL + EDIT_FILE -> host approval card + decide(allow: true)
  await local.sendInput(stage(), '请执行 NEED_APPROVAL EDIT_FILE', 'admin');
  const approval = await until(() => local.session(stage()).approvals.find(a => a.status === 'pending'), 'ACP pending approval');
  assert.equal(approval.tool, 'run_shell');
  await local.decide(stage(), approval.id, true, 'admin');
  await until(() => {
    const v = local.session(stage());
    return v.rounds.length >= 2 && v.state === 'review';
  }, 'ACP round 2 settled after approval');
  assert.ok(local.diff(stage()).current.files.some(f => f.path === 'acp-approved.txt'), 'approved file captured in Worktree Diff');

  // Round 3: WAIT_CANCEL -> interrupt() cancels turn cleanly
  await local.sendInput(stage(), '开始 WAIT_CANCEL 长任务', 'admin');
  await until(() => {
    const v = local.session(stage());
    return v.rounds.length >= 3 && v.rounds[2].state === 'running';
  }, 'ACP round 3 running');
  await local.interrupt(stage(), 'admin');
  const view3 = await until(() => {
    const v = local.session(stage());
    return v.rounds[2]?.state === 'interrupted' ? v : null;
  }, 'ACP round 3 interrupted');
  assert.equal(view3.rounds[2].state, 'interrupted');
});

test('MA-02 E2E (PiRpcDriver on omp): streaming, approval, live model+effort switch, abort, diff & park/wakeup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ma02-e2e-pi-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@armil.local');
  git(repo, 'config', 'user.name', 'Armil Test');
  writeFileSync(join(repo, 'README.md'), '# pi demo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const project = { id: 'p-pi', name: 'Pi Repo', workspaceDir: repo, maxConcurrency: 2 };
  const agent = {
    id: 'local-omp',
    role: 'OMP (oh-my-pi)',
    capabilities: ['develop'],
    engine: 'omp',
    provider: 'anthropic',
    model: 'default',
    projects: ['p-pi'],
    permissionMode: 'auto',
    maxConcurrency: 2,
  };
  const local = new LocalStageExecutor({
    dataDir: join(root, 'data'),
    worktreeDir: join(root, 'worktrees'),
    engineCommands: { omp: [process.execPath, PI_RPC_FIXTURE] },
    env: { HOME: join(root, 'home') },
  });
  const agents = new AgentRegistry([agent], [project], [], {}, true);
  const scheduler = new TaskScheduler(store, local, [project], { owner: 'ma02-pi', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 2 });
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) for (const st of store.listStageTasks(wi.id)) await local.ensureStopped(st).catch(() => {});
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  scheduler.start();

  // Round 1: EDIT_FILE -> streaming thinking + tool + Worktree Diff
  const item = store.createWorkItem({
    projectId: 'p-pi',
    template: 'session',
    title: 'OMP Pi-RPC E2E',
    goal: '请执行 EDIT_FILE 并输出结果',
    requestedAgents: { develop: 'local-omp' },
    workspaceMode: 'worktree',
  });
  const stageId = store.listStageTasks(item.id)[0].id;
  const stage = () => store.getStageTask(stageId);

  const view1 = await until(() => {
    const v = local.session(stage());
    return v.rounds.length >= 1 && v.state === 'review' && v.changes?.files >= 1 ? v : null;
  }, 'Pi round 1 settled with diff');
  assert.equal(view1.model.value, 'anthropic/claude-sonnet-4-5');
  assert.equal(view1.model.source, 'pi-rpc');
  assert.equal(view1.model.switchable, true);
  assert.equal(view1.effort.value, 'medium');
  assert.equal(view1.effort.switchable, true);
  assert.equal(view1.contextUsage?.usedTokens, 3720);
  assert.equal(view1.contextUsage?.source, 'pi-rpc');
  assert.ok(view1.rounds[0].steps.some(s => s.kind === 'reasoning'));
  assert.ok(local.diff(stage()).current.files.some(f => f.path === 'pi-output.txt'), 'round 1 Worktree Diff captures pi-output.txt');

  // Live model switch + thinking level switch -> verified on round 2 file output
  await local.setModel(stage(), 'deepseek/deepseek-reasoner', 'admin');
  await until(() => local.session(stage()).model?.value === 'deepseek/deepseek-reasoner', 'Pi model switched');
  await local.setEffort(stage(), 'xhigh', 'admin');
  await until(() => local.session(stage()).effort?.value === 'xhigh', 'Pi thinking level switched');

  // Round 2: NEED_APPROVAL + EDIT_FILE -> extension_ui_request confirm -> decide(allow: true)
  await local.sendInput(stage(), '请执行 NEED_APPROVAL EDIT_FILE', 'admin');
  const approval = await until(() => local.session(stage()).approvals.find(a => a.status === 'pending'), 'Pi pending approval');
  assert.equal(approval.tool, 'bash');
  await local.decide(stage(), approval.id, true, 'admin');
  await until(() => {
    const v = local.session(stage());
    return v.rounds.length >= 2 && v.state === 'review';
  }, 'Pi round 2 settled after approval');
  assert.ok(local.diff(stage()).current.files.some(f => f.path === 'pi-approved.txt'), 'Pi approved file captured in Worktree Diff');

  // Round 3: WAIT_CANCEL -> abort cancels cleanly
  await local.sendInput(stage(), '执行 WAIT_CANCEL', 'admin');
  await until(() => local.session(stage()).rounds.length >= 3 && local.session(stage()).rounds[2].state === 'running', 'Pi round 3 running');
  await local.interrupt(stage(), 'admin');
  await until(() => local.session(stage()).rounds[2]?.state === 'interrupted', 'Pi round 3 aborted');

  // Park & verify parked state + native resume availability via sessionFile -> real wakeup via switch_session!
  const parkResult = await local.parkSession(stage(), 'manual', '测试休眠');
  assert.equal(parkResult.parked, true, JSON.stringify(parkResult));
  await until(() => stage().status === 'needs_attention' && local.isParked(stage()), 'Pi session parked');
  assert.equal(local.canWakeResume(stage()), true, 'parked Pi session supports native switch_session wakeup');

  local.queueWakeupInput(stage(), '休眠唤醒后执行 EDIT_FILE', 'admin');
  await scheduler.controlWorkItem(item.id, 'resume', { stageId, attempt: stage().attempts }, 'admin');
  const afterWake = await until(() => {
    const st = stage();
    const v = local.session(st);
    return st.attempts >= 2 && v.rounds.length >= 4 && v.state === 'review' ? v : null;
  }, 'Pi round 4 settled after native switch_session wakeup');
  assert.equal(afterWake.rounds.length, 4);
  assert.match(afterWake.rounds[3].conclusion ?? '', /deepseek\/deepseek-reasoner/);
});

test('MA-02 E2E (custom:* engines): EngineAccountRegistry custom ACP & Pi-RPC synthesize agents and execute real sessions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ma02-e2e-custom-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  mkdirSync(repo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@armil.local');
  git(repo, 'config', 'user.name', 'Armil Test');
  writeFileSync(join(repo, 'README.md'), '# custom demo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const { db } = openDatabase(join(dataDir, 'core.db'));
  const store = new TaskStore(db);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir, store });

  const customAcp = engineAccounts.createCustomEngine({
    engine: 'custom:team-acp',
    displayName: 'Team ACP Bot',
    protocol: 'acp',
    command: [process.execPath, GENERIC_ACP_FIXTURE],
    env: { ACP_REJECT_V2: '1' },
    enabled: true,
  });
  const customPi = engineAccounts.createCustomEngine({
    engine: 'custom:team-pi',
    displayName: 'Team Pi Bot',
    protocol: 'pi-rpc',
    command: [process.execPath, PI_RPC_FIXTURE],
    enabled: true,
  });

  const project = { id: 'p-custom', name: 'Custom Repo', workspaceDir: repo, maxConcurrency: 2 };
  const synthesized = engineAccounts.synthesizedAgents([project]);
  const acpAgent = synthesized.find(a => a.engine === customAcp.engine);
  const piAgent = synthesized.find(a => a.engine === customPi.engine);
  assert.ok(acpAgent, 'custom ACP engine synthesizes cockpit agent');
  assert.ok(piAgent, 'custom Pi-RPC engine synthesizes cockpit agent');

  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir: join(root, 'worktrees'),
    engineAccounts,
    env: { HOME: join(root, 'home') },
  });
  const agents = new AgentRegistry(synthesized, [project], [], {}, true);
  const scheduler = new TaskScheduler(store, local, [project], { owner: 'ma02-custom', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 2 });
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) for (const st of store.listStageTasks(wi.id)) await local.ensureStopped(st).catch(() => {});
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  scheduler.start();

  // Execute custom ACP engine session
  const wiAcp = store.createWorkItem({
    projectId: 'p-custom',
    template: 'session',
    title: 'Custom ACP Run',
    goal: '请执行 EDIT_FILE 验证自定义 ACP',
    requestedAgents: { develop: acpAgent.id },
    workspaceMode: 'worktree',
  });
  const stAcpId = store.listStageTasks(wiAcp.id)[0].id;
  const acpView = await until(() => {
    const v = local.session(store.getStageTask(stAcpId));
    return v.rounds.length >= 1 && v.state === 'review' && v.changes?.files >= 1 ? v : null;
  }, 'custom ACP round 1 settled');
  assert.equal(acpView.model.source, 'acp');
  assert.equal(acpView.effort.value, 'high');
  assert.ok(local.diff(store.getStageTask(stAcpId)).current.files.some(f => f.path === 'acp-output.txt'));

  // Execute custom Pi-RPC engine session
  const wiPi = store.createWorkItem({
    projectId: 'p-custom',
    template: 'session',
    title: 'Custom Pi Run',
    goal: '请执行 EDIT_FILE 验证自定义 Pi-RPC',
    requestedAgents: { develop: piAgent.id },
    workspaceMode: 'worktree',
  });
  const stPiId = store.listStageTasks(wiPi.id)[0].id;
  const piView = await until(() => {
    const v = local.session(store.getStageTask(stPiId));
    return v.rounds.length >= 1 && v.state === 'review' && v.changes?.files >= 1 ? v : null;
  }, 'custom Pi-RPC round 1 settled');
  assert.equal(piView.model.source, 'pi-rpc');
  assert.ok(local.diff(store.getStageTask(stPiId)).current.files.some(f => f.path === 'pi-output.txt'));
});
