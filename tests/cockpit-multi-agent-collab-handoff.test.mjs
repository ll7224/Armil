import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';
import { AccountAuthManager } from '../src/task-center/account-auth.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { createTaskCenterHandler } from '../src/task-center/http.ts';
import { FileBoxHostWatcher } from '../src/task-center/delegation-ipc.ts';
import { ensureCollabMcpScript } from '../src/task-center/collab-mcp-server.ts';
import { computeHandoffPreflight } from '../src/task-center/handoff-preflight.ts';
import { AcpRegistrySyncService } from '../src/task-center/engines/index.ts';
import { createCockpitDelegationCoordinator } from '../src/task-center/delegation-runtime.ts';
import { stopLocalSessions } from './helpers/session-processes.mjs';

const GENERIC_ACP_FIXTURE = resolve('tests/fixtures/generic-acp.cjs');
const PI_RPC_FIXTURE = resolve('tests/fixtures/pi-rpc.cjs');

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(check, label = 'condition', ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const val = await check();
    if (val) return val;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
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

test('MA-03: stdio MCP collab server speaks MCP JSON-RPC over File-Box IPC and blocks child sessions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ma03-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const collabDir = join(root, 'collab');
  const script = ensureCollabMcpScript(root);
  const received = [];
  const watcher = new FileBoxHostWatcher({
    dir: collabDir,
    expectedNonce: 'nonce-123',
    expectedStageId: 'stage-parent',
    pollMs: 15,
    handler: req => {
      received.push(req);
      if (req.action === 'agents') return { ok: true, data: { agents: [{ id: 'local-omp', engine: 'omp' }] } };
      if (req.action === 'delegate') return { ok: true, data: { delegationId: 'del-99', status: 'queued' } };
      if (req.action === 'status') return { ok: true, data: { delegations: [{ id: 'del-99', status: 'completed' }] } };
      if (req.action === 'receipt') return { ok: true, data: { revision: 5 } };
      return { ok: false, error: 'unknown' };
    },
  });
  watcher.start();
  t.after(() => watcher.stop());

  const runRpc = async (env, messages) => {
    const child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: child.stdout });
    const responses = new Map();
    rl.on('line', line => {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch {}
    });
    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    await until(() => responses.size >= messages.length, 'MCP responses', 5_000);
    child.kill('SIGTERM');
    return responses;
  };

  const okRes = await runRpc(
    { ...process.env, YANSHI_COLLAB_DIR: collabDir, YANSHI_COLLAB_NONCE: 'nonce-123', YANSHI_COLLAB_STAGE_ID: 'stage-parent' },
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'collab_agents', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'collab_delegate', arguments: { to: 'local-omp', title: '复核', task: '检查边界' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'collab_continue', arguments: { delegationId: 'del-99', task: '再核对一次' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'collab_status', arguments: { delegationId: 'del-99' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'collab_receipt', arguments: {
        delegationId: 'del-99', revision: 4, runNo: 1, attemptNo: 2,
        findings: [{ decision: 'rejected', reason: '已有空值断言', evidence: 'test.ts:27' }],
      } } },
    ],
  );
  assert.equal(okRes.get(1).result.serverInfo.name, 'armil-collab');
  const lifecycleTools = ['collab_plan', 'collab_plan_step', 'collab_deliver'];
  assert.deepEqual(okRes.get(2).result.tools.map(t => t.name), [
    'collab_agents', 'collab_delegate', 'collab_continue', 'collab_status', 'collab_decide', 'collab_receipt', ...lifecycleTools,
  ]);
  assert.equal(JSON.parse(okRes.get(3).result.content[0].text).data.agents[0].id, 'local-omp');
  assert.equal(JSON.parse(okRes.get(4).result.content[0].text).data.delegationId, 'del-99');
  assert.equal(received[2].params.continueDelegationId, 'del-99');
  assert.equal(JSON.parse(okRes.get(6).result.content[0].text).data.delegations[0].status, 'completed');
  assert.equal(JSON.parse(okRes.get(7).result.content[0].text).data.revision, 5);
  assert.equal(received.find(r => r.action === 'receipt').params.findings[0].evidence, 'test.ts:27');

  // Without env vars (child session mechanical guard) -> returns isError COLLAB_DISABLED
  const cleanEnv = { ...process.env };
  delete cleanEnv.YANSHI_COLLAB_DIR;
  delete cleanEnv.YANSHI_COLLAB_NONCE;
  delete cleanEnv.YANSHI_COLLAB_STAGE_ID;
  const blocked = await runRpc(cleanEnv, ['collab_agents', ...lifecycleTools].map((name, i) => ({
    jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: {} },
  })));
  for (const { result } of blocked.values()) {
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).code, 'COLLAB_DISABLED');
  }
});

test('MA-03 & MA-05 unit/HTTP: handoff-preflight, collaboration-presets CRUD, ACP Registry sync & mobile 403', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ma03-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });

  // Preflight pure checks
  const preflight = computeHandoffPreflight({
    sourceEngine: 'claude-code',
    targetEngine: 'dsh',
    mode: 'inplace',
    hasImages: true,
    hasActiveGoal: true,
    hasNativeTargetSession: false,
  });
  assert.ok(preflight.degradations.some(d => d.code === 'images_path_fallback'));
  assert.ok(preflight.degradations.some(d => d.code === 'goal_mode_not_continued'));
  assert.ok(preflight.noticeText?.includes('本地路径引用'));

  const { db } = openDatabase(join(dataDir, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const ch = tokens.createPairingChallenge({ endpointHint: 'https://mac.ts.net' });
  const mobileToken = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone', platform: 'ios', appVersion: '1.0.0' }).token;

  const engineAccounts = new EngineAccountRegistry({ db, dataDir, store });
  const cliScanner = new CliScanner({ env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root }, catalog: engineAccounts.catalog });
  const authManager = new AccountAuthManager({ dataDir, registry: engineAccounts });
  t.after(() => authManager.stop());
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });
  const modelCatalog = new LocalModelCatalog(dataDir, { env: { HOME: root } });
  t.after(() => modelCatalog.stop());

  // Mock remote ACP Registry fetch
  let syncCalls = 0;
  const registrySync = new AcpRegistrySyncService({
    dataDir,
    fetchFn: async () => {
      syncCalls += 1;
      return new Response(JSON.stringify({
        agents: [
          {
            id: 'community-bot',
            name: 'Community Bot ACP',
            description: 'Remote synced test agent',
            vendor: 'Community',
            version: '1.4.0',
            homepage: 'https://example.com/community-bot',
            distribution: { npx: { package: '@community/bot-acp', args: ['--stdio'] } },
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const executor = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt'), engineAccounts, accountPool, modelCatalog });
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [],
    cockpit: {
      executor,
      dataDir,
      agents: [],
      engineAccounts,
      cliScanner,
      authManager,
      accountPool,
      modelCatalog,
      registrySync,
    },
  });

  // Health advertises dynamicEngines + mcpCollaboration
  const health = await invokeHandler(handler, 'GET', '/api/v1/health');
  assert.equal(health.json.capabilities.dynamicEngines, true);
  assert.equal(health.json.capabilities.mcpCollaboration, true);

  // Catalog includes fallback registry before sync, then remote registry after POST sync
  const catBefore = await invokeHandler(handler, 'GET', '/api/v1/cockpit/catalog', { token: adminToken });
  assert.equal(catBefore.status, 200);
  assert.equal(catBefore.json.registry.source, 'fallback');
  assert.ok(catBefore.json.registry.items.length >= 3);

  const mobileSync = await invokeHandler(handler, 'POST', '/api/v1/cockpit/catalog/registry/sync', { token: mobileToken });
  assert.equal(mobileSync.status, 403);
  assert.equal(mobileSync.json.code, 'DESKTOP_ONLY');

  const synced = await invokeHandler(handler, 'POST', '/api/v1/cockpit/catalog/registry/sync', { token: adminToken });
  assert.equal(synced.status, 200);
  assert.equal(syncCalls, 1);
  assert.equal(synced.json.source, 'remote');
  assert.equal(synced.json.items[0].id, 'community-bot');
  assert.equal(synced.json.items[0].installCommand, 'npx -y @community/bot-acp --stdio');

  // Collaboration presets: seeded builtins + CRUD + mobile read-only isolation
  const presetsMobileGet = await invokeHandler(handler, 'GET', '/api/v1/cockpit/collaboration-presets', { token: mobileToken });
  assert.equal(presetsMobileGet.status, 200);
  assert.ok(presetsMobileGet.json.presets.length >= 3);
  const cnFast = presetsMobileGet.json.presets.find(p => p.id === 'builtin-cn-fast');
  assert.ok(cnFast, 'builtin-cn-fast seeded');
  assert.deepEqual(cnFast.slots.map(s => s.engine).sort(), ['codebuddy', 'dsh']);

  const presetsMobilePost = await invokeHandler(handler, 'POST', '/api/v1/cockpit/collaboration-presets', {
    token: mobileToken,
    body: { name: 'blocked', slots: [{ role: 'rev', engine: 'dsh' }] },
  });
  assert.equal(presetsMobilePost.status, 403);
  assert.equal(presetsMobilePost.json.code, 'DESKTOP_ONLY');

  const badPresetId = await invokeHandler(handler, 'POST', '/api/v1/cockpit/collaboration-presets', {
    token: adminToken,
    body: { id: '../bad id!', name: '非法 ID', slots: [{ role: 'rev', engine: 'dsh' }] },
  });
  assert.equal(badPresetId.status, 400);

  const created = await invokeHandler(handler, 'POST', '/api/v1/cockpit/collaboration-presets', {
    token: adminToken,
    body: {
      name: 'DSH + OMP 极客组合',
      primaryEngine: 'dsh',
      strategy: 'dual_review',
      defaultScope: 'session',
      slots: [{ role: '代码复核', engine: 'omp', mode: 'readonly' }],
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.preset.defaultScope, 'session');
  const presetId = created.json.preset.id;

  const updated = await invokeHandler(handler, 'PATCH', `/api/v1/cockpit/collaboration-presets/${presetId}`, {
    token: adminToken,
    body: { name: 'DSH + OMP 深度组合', defaultScope: 'turn' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.preset.name, 'DSH + OMP 深度组合');
  assert.equal(updated.json.preset.defaultScope, 'turn');

  const missingPatch = await invokeHandler(handler, 'PATCH', '/api/v1/cockpit/collaboration-presets/not-found-id', {
    token: adminToken,
    body: { name: 'nope' },
  });
  assert.equal(missingPatch.status, 404);
  const missingDel = await invokeHandler(handler, 'DELETE', '/api/v1/cockpit/collaboration-presets/not-found-id', { token: adminToken });
  assert.equal(missingDel.status, 404);

  // Builtin preset cannot be deleted; custom preset can
  const delBuiltin = await invokeHandler(handler, 'DELETE', '/api/v1/cockpit/collaboration-presets/builtin-dual-sota', { token: adminToken });
  assert.equal(delBuiltin.status, 400);

  const delCustom = await invokeHandler(handler, 'DELETE', `/api/v1/cockpit/collaboration-presets/${presetId}`, { token: adminToken });
  assert.equal(delCustom.status, 200);
  assert.equal(delCustom.json.deleted, true);
});

test('MA-03 E2E: ACP master auto-mounts MCP to delegate to Pi child, L2 redlines block through bypassPermissions, and DSH<->OMP heterogeneous handoff works', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ma03-e2e-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  mkdirSync(repo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@armil.local');
  git(repo, 'config', 'user.name', 'Armil Test');
  writeFileSync(join(repo, 'README.md'), '# ma03\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const { db } = openDatabase(join(dataDir, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const project = { id: 'p-ma03', name: 'MA03 Repo', workspaceDir: repo, maxConcurrency: 4 };
  const engineAccounts = new EngineAccountRegistry({ db, dataDir, store });
  engineAccounts.ensurePresetEngine('dsh', { enabled: true });
  engineAccounts.ensurePresetEngine('omp', { enabled: true });
  engineAccounts.createCustomEngine({
    engine: 'custom:no-resume',
    displayName: 'Custom No-Resume ACP',
    protocol: 'acp',
    command: [process.execPath, GENERIC_ACP_FIXTURE],
    defaultModel: 'deepseek-v3',
    enabled: true,
  });
  const agentList = [
    { id: 'local-dsh', role: 'DeepSeek DSH', capabilities: ['develop'], engine: 'dsh', provider: 'openai', model: 'default', projects: ['p-ma03'], permissionMode: 'bypassPermissions', maxConcurrency: 4 },
    { id: 'local-omp', role: 'OMP (oh-my-pi)', capabilities: ['develop'], engine: 'omp', provider: 'anthropic', model: 'default', projects: ['p-ma03'], permissionMode: 'bypassPermissions', maxConcurrency: 4 },
    { id: 'local-custom-no-resume', role: 'Custom No-Resume ACP', capabilities: ['develop'], engine: 'custom:no-resume', provider: 'openai', model: 'deepseek-v3', projects: ['p-ma03'], permissionMode: 'auto', maxConcurrency: 4 },
  ];
  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir: join(root, 'worktrees'),
    engineAccounts,
    engineCommands: {
      dsh: [process.execPath, GENERIC_ACP_FIXTURE],
      omp: [process.execPath, PI_RPC_FIXTURE],
      'custom:no-resume': [process.execPath, GENERIC_ACP_FIXTURE],
    },
    env: { HOME: join(root, 'home'), ACP_REJECT_V2: '1', ACP_USE_LEGACY_MODELS: '1', ACP_HONOR_BYPASS: '1' },
  });
  const agents = new AgentRegistry(agentList, [project], [], {}, true);
  const scheduler = new TaskScheduler(store, local, [project], { owner: 'ma03-e2e', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 4 });
  const coordinator = createCockpitDelegationCoordinator({
    store,
    executor: local,
    agents: agentList,
    resolveAgentProjectIds: () => [project.id],
    dataDir,
    controlWorkItem: (wiId, action, input, actor) => scheduler.controlWorkItem(wiId, action, input, actor),
  });
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [project],
    controls: scheduler,
    liveInput: local,
    cockpit: {
      executor: local,
      dataDir,
      projectId: project.id,
      agents: agentList,
      engineAccounts,
      delegationCoordinator: coordinator,
    },
  });
  t.after(async () => {
    coordinator.stop();
    await scheduler.stop();
    // listWorkItems() 默认不列委派子任务，原来的逐个停止漏掉了 Pi 子会话的 relay
    const { leftovers, stopErrors } = await stopLocalSessions({ root, store, executor: local });
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    assert.deepEqual(leftovers, [], `测试结束后不应残留本机会话进程${stopErrors.length ? `（停止失败：${stopErrors.join('；')}）` : ''}`);
  });
  scheduler.start();

  // 1) Parent session on DSH (ACP) with collaboration enabled -> auto-mounts MCP -> calls collab_delegate to OMP child!
  const parentItem = store.createWorkItem({
    projectId: project.id,
    template: 'session',
    title: 'ACP MCP 协作主会话',
    goal: '请通过 MCP_DELEGATE_CHILD 委派只读复核',
    requestedAgents: { develop: 'local-dsh' },
    workspaceMode: 'worktree',
    permissionMode: 'bypassPermissions',
    collaboration: { enabled: true, strategy: 'auto' },
  });
  const parentStageId = store.listStageTasks(parentItem.id)[0].id;

  const delRecord = await until(() => store.listDelegationsForParent(parentItem.id)[0], 'MCP delegation created in store');
  assert.equal(delRecord.targetAgentId, 'local-omp');
  assert.equal(delRecord.mode, 'readonly');

  // Wait for OMP child delegation to complete automatically
  await until(() => {
    const d = store.getDelegation(delRecord.id);
    return d?.status === 'completed';
  }, 'OMP child delegation completed');

  // 2) L2 Safety Redline penetration on ACP child (REDLINE_RM) & Pi child (REDLINE_ENV) EVEN under bypassPermissions!
  const acpChildItem = store.createWorkItem({
    projectId: project.id,
    template: 'session',
    title: 'ACP 红线测试子会话',
    goal: '执行 REDLINE_RM',
    requestedAgents: { develop: 'local-dsh' },
    workspaceMode: 'worktree',
    permissionMode: 'bypassPermissions',
    parentWorkItemId: parentItem.id,
  });
  const acpChildStageId = store.listStageTasks(acpChildItem.id)[0].id;
  const acpRedlineApproval = await until(() => {
    const v = local.session(store.getStageTask(acpChildStageId));
    return v.approvals.find(a => a.status === 'pending' && a.safetyHits?.length);
  }, 'ACP L2 redline approval card bubbled through bypassPermissions');
  assert.ok(acpRedlineApproval.safetyHits.some(h => h.code === 'destructive_fs'));
  // Even with ACP_HONOR_BYPASS=1, wire mode was downgraded from bypassPermissions -> default so redline was never bypassed
  const acpChildWt = local.sessionWorktree(store.getStageTask(acpChildStageId));
  assert.equal(existsSync(join(acpChildWt, 'redline-bypassed.txt')), false, 'ACP delegation child must not receive native bypassPermissions');
  await local.decide(store.getStageTask(acpChildStageId), acpRedlineApproval.id, false, 'admin');

  // 2b) Pi interactive input prompt must NOT be auto-answered with empty string under bypassPermissions
  const piInputItem = store.createWorkItem({
    projectId: project.id,
    template: 'session',
    title: 'Pi 向人提问不自动空答测试',
    goal: '请触发 ASK_INPUT',
    requestedAgents: { develop: 'local-omp' },
    workspaceMode: 'worktree',
    permissionMode: 'bypassPermissions',
  });
  const piInputStageId = store.listStageTasks(piInputItem.id)[0].id;
  const piInputQuestion = await until(() => {
    const v = local.session(store.getStageTask(piInputStageId));
    return v.approvals.find(a => a.status === 'pending' && a.questions?.length);
  }, 'Pi input prompt stays pending as user question under bypassPermissions');
  assert.equal(piInputQuestion.questions[0].header, '请输入部署环境');
  await local.decide(store.getStageTask(piInputStageId), piInputQuestion.id, true, 'admin', '', { value: ['staging'] });
  const piInputDone = await until(() => {
    const v = local.session(store.getStageTask(piInputStageId));
    return v.state === 'review' && v.rounds.some(r => r.conclusion?.includes('收到用户输入：staging')) ? v : null;
  }, 'Pi received submitted user input answer');
  assert.ok(piInputDone);

  const piChildItem = store.createWorkItem({
    projectId: project.id,
    template: 'session',
    title: 'Pi 红线测试子会话',
    goal: '执行 REDLINE_ENV',
    requestedAgents: { develop: 'local-omp' },
    workspaceMode: 'worktree',
    permissionMode: 'bypassPermissions',
    parentWorkItemId: parentItem.id,
  });
  const piChildStageId = store.listStageTasks(piChildItem.id)[0].id;
  const piRedlineApproval = await until(() => {
    const v = local.session(store.getStageTask(piChildStageId));
    return v.approvals.find(a => a.status === 'pending' && a.safetyHits?.length);
  }, 'Pi L2 redline approval card bubbled through bypassPermissions');
  assert.ok(piRedlineApproval.safetyHits.some(h => h.code === 'sensitive_credentials'));
  await local.decide(store.getStageTask(piChildStageId), piRedlineApproval.id, false, 'admin');

  // 3) Heterogeneous In-Place Switch (DSH -> OMP) with preflight endpoint + shared worktree continuity
  const handoffItem = store.createWorkItem({
    projectId: project.id,
    template: 'session',
    title: '异构交接 DSH <-> OMP',
    goal: '请执行 EDIT_FILE 创建初始文件',
    requestedAgents: { develop: 'local-dsh' },
    workspaceMode: 'worktree',
  });
  const handoffStageId = store.listStageTasks(handoffItem.id)[0].id;
  await until(() => {
    const v = local.session(store.getStageTask(handoffStageId));
    return v.rounds.length >= 1 && v.state === 'review' && v.changes?.files >= 1;
  }, 'DSH initial round settled');

  const preflightRes = await invokeHandler(
    handler,
    'GET',
    `/api/v1/stages/${handoffStageId}/handoff-preflight?agentId=local-omp&mode=inplace`,
    { token: adminToken },
  );
  assert.equal(preflightRes.status, 200);
  assert.equal(preflightRes.json.targetEngine, 'omp');

  const swRes = await invokeHandler(
    handler,
    'POST',
    `/api/v1/stages/${handoffStageId}/switch?attempt=1`,
    {
      token: adminToken,
      body: { requestId: randomUUID(), agentId: 'local-omp', note: '请继续执行 EDIT_FILE 接力' },
    },
  );
  assert.equal(swRes.status, 202, JSON.stringify(swRes.json));

  const switchedView = await until(() => {
    const st = store.getStageTask(handoffStageId);
    const v = local.session(st);
    return st.attempts >= 2 && v.rounds.length >= 2 && v.state === 'review' ? v : null;
  }, 'OMP completed in-place switch round 2');
  assert.equal(switchedView.model.source, 'pi-rpc');
  const diffFiles = local.diff(store.getStageTask(handoffStageId)).current.files.map(f => f.path);
  assert.ok(diffFiles.includes('acp-output.txt') && diffFiles.includes('pi-output.txt'), 'both DSH and OMP edits coexist in same worktree');

  // 3b) In-place switch to custom-acp engine with nativeResume:'none' (must succeed 202, not 409, and keep target model!)
  const customPreflight = await invokeHandler(
    handler,
    'GET',
    `/api/v1/stages/${handoffStageId}/handoff-preflight?agentId=local-custom-no-resume&mode=inplace`,
    { token: adminToken },
  );
  assert.equal(customPreflight.status, 200);
  assert.equal(customPreflight.json.forceFreshBriefing, true);

  const customSwRes = await invokeHandler(
    handler,
    'POST',
    `/api/v1/stages/${handoffStageId}/switch?attempt=2`,
    {
      token: adminToken,
      body: { requestId: randomUUID(), agentId: 'local-custom-no-resume', note: '切到 custom:no-resume 继续' },
    },
  );
  assert.equal(customSwRes.status, 202, `custom-acp switch must not 409: ${JSON.stringify(customSwRes.json)}`);
  const customSwitchedView = await until(() => {
    const st = store.getStageTask(handoffStageId);
    const v = local.session(st);
    return st.attempts >= 3 && v.rounds.length >= 3 && v.state === 'review' ? v : null;
  }, 'custom:no-resume completed in-place switch round 3');
  assert.equal(customSwitchedView.model.requested, 'deepseek-v3', 'target model must come from target agent, not source engine');

  // 4) Heterogeneous Fork Handoff (custom:no-resume -> DSH) creates new independent worktree with degradations metadata
  const forkRes = await invokeHandler(
    handler,
    'POST',
    `/api/v1/stages/${handoffStageId}/handoff?attempt=3`,
    {
      token: adminToken,
      body: { requestId: randomUUID(), agentId: 'local-dsh', round: 3, note: '另开 Worktree 独立复核' },
    },
  );
  assert.equal(forkRes.status, 201, JSON.stringify(forkRes.json));
  assert.equal(forkRes.json.workItem.requestedAgents.develop, 'local-dsh');
});
