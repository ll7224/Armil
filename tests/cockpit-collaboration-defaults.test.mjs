import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import {
  sanitizeCollaborationDefaultPolicy,
  toCollaborationDefaultInput,
} from '../src/task-center/collaboration-defaults.ts';
import {
  buildOpenApiDocument,
  CollaborationDefaultResponseSchema,
  CollaborationDefaultUpdateSchema,
  CockpitSchema,
} from '../src/task-center/api-contract.ts';

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('sanitizeCollaborationDefaultPolicy strips single-turn review and runtime fields while keeping persistent preferences', () => {
  const sanitized = sanitizeCollaborationDefaultPolicy({
    version: 3,
    revision: 9,
    enabled: true,
    processEnabled: true,
    strategy: 'verify',
    strategyScope: 'turn',
    reviewers: [{ agentId: 'local-codex', model: 'gpt-6.3-astra', effort: 'max' }],
    returnAfterTurn: { enabled: true, strategy: 'auto' },
    turnBinding: { attempt: 1, roundNumber: 2, consumedAt: '2026-12-16T00:00:00.000Z' },
    strategyActivatedAt: '2026-12-16T00:00:00.000Z',
    preferredRoutes: {
      'local-claude': 'local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api',
      'local-codex': 'local-codex|codex|gpt-6.3-astra|max|acc-x|native',
    },
    allowedRoutes: {
      'local-claude': ['local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api'],
    },
    excludedAgentIds: ['local-other'],
    confirmation: 'model',
    confirmModels: ['gpt-6.3-astra'],
    relayLimit: 2,
    maxRecoveries: 3,
    maxDelegationsPerChain: 10,
    maxParallelReadonly: 2,
    longRunRemindMinutes: 15,
  });

  assert.equal(sanitized.version, 3);
  assert.equal(sanitized.enabled, true);
  assert.equal(sanitized.processEnabled, true);
  assert.equal(sanitized.strategy, 'auto', 'single-turn verify must not leak into default');
  assert.equal(sanitized.strategyScope, undefined);
  assert.equal(sanitized.reviewers, undefined);
  assert.equal(sanitized.turnBinding, undefined);
  assert.equal(sanitized.returnAfterTurn, undefined);
  assert.equal(sanitized.strategyActivatedAt, undefined);
  assert.deepEqual(sanitized.preferredRoutes, {
    'local-claude': 'local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api',
    'local-codex': 'local-codex|codex|gpt-6.3-astra|max|acc-x|native',
  });
  assert.deepEqual(sanitized.allowedRoutes, {
    'local-claude': ['local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api'],
  });
  assert.deepEqual(sanitized.excludedAgentIds, ['local-other']);
  assert.equal(sanitized.confirmation, 'model');
  assert.deepEqual(sanitized.confirmModels, ['gpt-6.3-astra']);
  assert.equal(sanitized.relayLimit, 2);
  assert.equal(sanitized.maxRecoveries, 3);
  assert.equal(sanitized.maxDelegationsPerChain, 10);
  assert.equal(sanitized.maxParallelReadonly, 2);
  assert.equal(sanitized.longRunRemindMinutes, 15);

  // Session-scoped persistent review IS preserved
  const persistentReview = sanitizeCollaborationDefaultPolicy({
    version: 3,
    enabled: true,
    processEnabled: false,
    strategy: 'verify',
    strategyScope: 'session',
    reviewers: [{ agentId: 'local-codex', model: 'gpt-6.3-astra', effort: 'max' }],
  });
  assert.equal(persistentReview.enabled, true);
  assert.equal(persistentReview.processEnabled, false);
  assert.equal(persistentReview.strategy, 'verify');
  assert.equal(persistentReview.strategyScope, 'session');
  assert.equal(persistentReview.reviewers?.length, 1);

  // P1-1: omitting version still enforces V3 semantics (allowedAgentIds: [] & excludedAgentIds & confirmation preserved, omitted strategyScope defaults to turn)
  const noVersion = sanitizeCollaborationDefaultPolicy({
    enabled: true,
    strategy: 'verify',
    allowedAgentIds: [],
    excludedAgentIds: ['peer'],
    confirmation: 'always',
  });
  assert.equal(noVersion.version, 3);
  assert.deepEqual(noVersion.allowedAgentIds, []);
  assert.deepEqual(noVersion.excludedAgentIds, ['peer']);
  assert.equal(noVersion.confirmation, 'always');
  assert.equal(noVersion.strategy, 'auto', 'omitted strategyScope must default to turn and not persist as session');

  // P1-3: temporary turn review on top of persistent session review preserves returnAfterTurn / baseline
  const withReturnAfterTurn = sanitizeCollaborationDefaultPolicy({
    version: 3,
    enabled: true,
    processEnabled: true,
    strategy: 'dual_review',
    strategyScope: 'turn',
    reviewers: [{ agentId: 'local-claude' }, { agentId: 'local-codex' }],
    returnAfterTurn: {
      enabled: true,
      strategy: 'verify',
      strategyScope: 'session',
      reviewers: [{ agentId: 'local-codex', model: 'gpt-6.3-astra', effort: 'max' }],
    },
  });
  assert.equal(withReturnAfterTurn.strategy, 'verify');
  assert.equal(withReturnAfterTurn.strategyScope, 'session');
  assert.equal(withReturnAfterTurn.reviewers?.[0]?.agentId, 'local-codex');

  // R2-P1-4: nested returnAfterTurn with turn scope or omitted scope must NOT escalate to session
  const nestedTurn = sanitizeCollaborationDefaultPolicy({
    version: 3,
    enabled: true,
    processEnabled: true,
    strategy: 'verify',
    strategyScope: 'turn',
    returnAfterTurn: {
      enabled: true,
      strategy: 'dual_review',
      strategyScope: 'turn',
      reviewers: [{ agentId: 'local-claude' }, { agentId: 'local-codex' }],
    },
  });
  assert.equal(nestedTurn.strategy, 'auto', 'nested turn returnAfterTurn must not escalate to session');
  const nestedOmittedScope = sanitizeCollaborationDefaultPolicy({
    version: 3,
    enabled: true,
    processEnabled: true,
    strategy: 'verify',
    strategyScope: 'turn',
    returnAfterTurn: {
      enabled: true,
      strategy: 'dual_review',
      reviewers: [{ agentId: 'local-claude' }, { agentId: 'local-codex' }],
    },
  });
  assert.equal(nestedOmittedScope.strategy, 'auto', 'nested omitted strategyScope in returnAfterTurn must not escalate to session');

  // Input conversion strictly matches CollaborationDefaultUpdateSchema
  const input = toCollaborationDefaultInput(sanitized);
  assert.equal(CollaborationDefaultUpdateSchema.safeParse(input).success, true);
});

test('SQLite v70 collaboration_defaults persists global & project overrides with cascade fallback', t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-collab-def-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  assert.ok(LATEST_SCHEMA_VERSION >= 70);
  const store = new TaskStore(db);

  assert.equal(store.getCollaborationDefault('proj-a'), undefined);

  const savedGlobal = store.saveCollaborationDefault({
    version: 3,
    enabled: true,
    processEnabled: true,
    preferredRoutes: {
      'local-claude': 'local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api',
    },
    relayLimit: 3,
  });
  assert.equal(savedGlobal.processEnabled, true);
  assert.equal(savedGlobal.relayLimit, 3);

  // Both proj-a and proj-b resolve the global default
  const forA = store.getCollaborationDefault('proj-a');
  const forB = store.getCollaborationDefault('proj-b');
  assert.equal(forA?.scope, 'global');
  assert.equal(forB?.scope, 'global');
  assert.deepEqual(forA?.policy.preferredRoutes, savedGlobal.preferredRoutes);
  assert.deepEqual(forB?.policy.preferredRoutes, savedGlobal.preferredRoutes);

  // Optional project override takes precedence for proj-b only, and appends audit event with actor (P2-4)
  store.saveCollaborationDefault(
    { version: 3, enabled: false, processEnabled: false, preferredRoutes: {} },
    { scope: 'project', projectId: 'proj-b', actor: 'mobile:dev_1' },
  );
  assert.equal(store.getCollaborationDefault('proj-a')?.scope, 'global');
  assert.equal(store.getCollaborationDefault('proj-a')?.policy.processEnabled, true);
  assert.equal(store.getCollaborationDefault('proj-b')?.scope, 'project');
  assert.equal(store.getCollaborationDefault('proj-b')?.policy.processEnabled, false);
  const projectMap = store.listProjectCollaborationDefaults(['proj-a', 'proj-b']);
  assert.equal(projectMap['proj-a'], undefined);
  assert.equal(projectMap['proj-b']?.processEnabled, false);
  const auditEvents = store.listEventsAfter(0).filter(e => e.type === 'collaboration_defaults.updated');
  assert.equal(auditEvents.length, 2);
  assert.equal(auditEvents[1].payload.scope, 'project');
  assert.equal(auditEvents[1].payload.projectId, 'proj-b');
  assert.equal(auditEvents[1].payload.actor, 'mobile:dev_1');
  assert.equal('policy' in auditEvents[1].payload, false, 'SSE audit event must stay lightweight and never leak removed project policy payload');

  // P1-4: createSessionHandoff reads latest source collaboration atomically inside transaction
  const srcItem = store.createWorkItem({
    projectId: 'proj-a',
    template: 'session',
    title: '源会话',
    goal: '验证转交事务内读取最新授权',
    requestedAgents: { develop: 'local-claude' },
    collaboration: { version: 3, enabled: true, processEnabled: true, allowedAgentIds: ['local-codex'] },
  });
  const srcStage = store.listStageTasks(srcItem.id)[0];
  // Mutate collaboration right before createSessionHandoff (controlVersion unchanged)
  store.patchWorkItemCollaboration(srcItem.id, { version: 3, revision: 1, processEnabled: false, allowedAgentIds: [] }, 'admin');
  const handoffRes = store.createSessionHandoff(
    {
      projectId: 'proj-a',
      template: 'session',
      title: '接自源会话',
      goal: '继续',
      requestedAgents: { develop: 'local-codex' },
      workspaceMode: 'worktree',
    },
    {
      requestId: 'req-p1-4',
      workItemId: srcItem.id,
      stageId: srcStage.id,
      attempt: srcStage.attempts,
      round: 1,
      controlVersion: srcItem.controlVersion,
      agentId: 'local-claude',
      tree: 'tree-1',
      commit: 'commit-1',
      instruction: '',
    },
    'auto',
    'admin',
    { inheritCollaboration: true },
  );
  assert.equal(handoffRes.created, true);
  assert.equal(handoffRes.workItem.collaboration?.processEnabled, false);
  assert.deepEqual(handoffRes.workItem.collaboration?.allowedAgentIds, []);
});

test('HTTP /api/v1/collaboration/defaults persists global defaults, exposes in /api/v1/cockpit, and auto-inherits on new sessions across projects', async t => {
  const doc = buildOpenApiDocument('1.0.0');
  assert.ok(doc.paths['/api/v1/collaboration/defaults']?.get);
  assert.ok(doc.paths['/api/v1/collaboration/defaults']?.get?.responses?.[404], 'GET /collaboration/defaults OpenAPI must declare 404');
  assert.ok(doc.paths['/api/v1/collaboration/defaults']?.put);

  const dir = mkdtempSync(join(tmpdir(), 'armil-collab-def-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoA = join(dir, 'repo-a');
  const repoB = join(dir, 'repo-b');
  makeRepo(repoA);
  makeRepo(repoB);

  const cfg = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(dir, 'data'),
    projects: [
      { id: 'proj-a', name: 'Proj A', workspaceDir: repoA, maxConcurrency: 2 },
      { id: 'proj-b', name: 'Proj B', workspaceDir: repoB, maxConcurrency: 2 },
    ],
    agents: [
      { id: 'local-claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'default', capabilities: ['develop'], projects: ['proj-a', 'proj-b'] },
      { id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'default', capabilities: ['develop'], projects: ['proj-a', 'proj-b'] },
    ],
  }, dir);

  const { db } = openDatabase(join(cfg.dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const attachments = new AttachmentStore(cfg.dataDir);
  const ledger = new UsageLedger(db);
  const executor = new LocalStageExecutor({
    dataDir: cfg.dataDir,
    worktreeDir: join(dir, 'worktrees'),
    command: ['node', '-e', 'process.exit(0)'],
  });
  const registry = new AgentRegistry(cfg.agents, cfg.projects, [], {}, true);
  const scheduler = new TaskScheduler(store, executor, cfg.projects, {
    owner: 'defaults-test',
    agents: registry,
    leaseMs: 30_000,
    pollIntervalMs: 60_000,
    globalConcurrency: 2,
  });

  const server = createTaskCenterServer({
    store,
    tokens,
    attachments,
    ledger,
    projects: cfg.projects,
    controls: scheduler,
    liveInput: executor,
    cockpit: {
      agents: cfg.agents,
      executor,
      projectId: 'proj-a',
      projectIds: ['proj-a', 'proj-b'],
    },
    engineOf: id => cfg.agents.find(a => a.id === id)?.engine,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // 1) Health advertises collaborationDefaults capability
  const health = await (await fetch(`${base}/api/v1/health`)).json();
  assert.equal(health.capabilities.collaborationV3, true);
  assert.equal(health.capabilities.collaborationDefaults, true);

  // 2) Initial GET returns none
  const emptyRes = await (await fetch(`${base}/api/v1/collaboration/defaults`, { headers })).json();
  assert.equal(CollaborationDefaultResponseSchema.safeParse(emptyRes).success, true);
  assert.equal(emptyRes.policy, null);
  assert.equal(emptyRes.scope, 'none');

  // 3) PUT global default (with single-turn verify to prove sanitization)
  const putRes = await fetch(`${base}/api/v1/collaboration/defaults`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      version: 3,
      enabled: true,
      processEnabled: true,
      strategy: 'verify',
      strategyScope: 'turn',
      reviewers: [{ agentId: 'local-codex' }],
      preferredRoutes: {
        'local-claude': 'local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api',
      },
      relayLimit: 2,
      maxDelegationsPerChain: 8,
    }),
  });
  assert.equal(putRes.status, 200);
  const savedBody = await putRes.json();
  assert.equal(savedBody.scope, 'global');
  assert.equal(savedBody.policy.processEnabled, true);
  assert.equal(savedBody.policy.strategy, 'auto');
  assert.equal(savedBody.policy.preferredRoutes['local-claude'], 'local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api');

  // 4) /api/v1/cockpit exposes collaborationDefault
  const cockpitRes = await (await fetch(`${base}/api/v1/cockpit`, { headers })).json();
  assert.equal(CockpitSchema.safeParse(cockpitRes).success, true);
  assert.equal(cockpitRes.collaborationDefault?.processEnabled, true);
  assert.equal(
    cockpitRes.collaborationDefault?.preferredRoutes?.['local-claude'],
    'local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api',
  );

  // 5) Creating a new session in proj-b WITHOUT explicit collaboration auto-inherits global default
  const createB = await fetch(`${base}/api/v1/work-items`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: 'proj-b',
      template: 'session',
      title: '跨项目继承默认协作',
      goal: '测试新会话自动跟随全局默认',
      agents: { develop: 'local-claude' },
      workspaceMode: 'local',
    }),
  });
  assert.equal(createB.status, 201);
  const createdB = await createB.json();
  assert.equal(createdB.collaboration?.version, 3);
  assert.equal(createdB.collaboration?.processEnabled, true);
  assert.equal(createdB.collaboration?.maxDelegationsPerChain, 8);
  assert.equal(
    createdB.collaboration?.preferredRoutes?.['local-claude'],
    'local-claude|claude-code|vm2api/claude-opus-5-5[1m]|max|acc-c|relay:vm2api',
  );

  // 6) Explicit collaboration: { enabled: false, version: 3, processEnabled: false } overrides default
  const createOverride = await fetch(`${base}/api/v1/work-items`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: 'proj-b',
      template: 'session',
      title: '单会话显式关闭协作',
      goal: '测试显式关闭优先级高于默认',
      agents: { develop: 'local-claude' },
      workspaceMode: 'local',
      collaboration: { enabled: false, version: 3, processEnabled: false, strategy: 'auto' },
    }),
  });
  assert.equal(createOverride.status, 201);
  const overridden = await createOverride.json();
  assert.equal(overridden.collaboration?.enabled, false);
  assert.equal(overridden.collaboration?.processEnabled, false);

  // 7) Mobile device token is allowed to GET and PUT /api/v1/collaboration/defaults (not 403 DESKTOP_ONLY)
  const challenge = tokens.createPairingChallenge();
  const devIssued = tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios', appVersion: '1.0.0' });
  const devHeaders = { authorization: `Bearer ${devIssued.token}`, 'content-type': 'application/json' };
  const devGet = await fetch(`${base}/api/v1/collaboration/defaults`, { headers: devHeaders });
  assert.equal(devGet.status, 200);
  const devPut = await fetch(`${base}/api/v1/collaboration/defaults`, {
    method: 'PUT',
    headers: devHeaders,
    body: JSON.stringify({ version: 3, enabled: true, processEnabled: true, relayLimit: 4 }),
  });
  assert.equal(devPut.status, 200);
  const devPutBody = await devPut.json();
  assert.equal(devPutBody.policy.relayLimit, 4);

  // 8) P1-1 HTTP: PUT without version keeps allowedAgentIds: [], excludedAgentIds, confirmation
  const noVerPut = await fetch(`${base}/api/v1/collaboration/defaults`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      enabled: true,
      allowedAgentIds: [],
      excludedAgentIds: ['peer'],
      confirmation: 'always',
    }),
  });
  assert.equal(noVerPut.status, 200);
  const noVerBody = await noVerPut.json();
  assert.equal(noVerBody.policy.version, 3);
  assert.deepEqual(noVerBody.policy.allowedAgentIds, []);
  assert.deepEqual(noVerBody.policy.excludedAgentIds, ['peer']);
  assert.equal(noVerBody.policy.confirmation, 'always');

  // 9) P2-3: GET with unknown projectId returns 404
  const unknownGet = await fetch(`${base}/api/v1/collaboration/defaults?projectId=removed-proj`, { headers });
  assert.equal(unknownGet.status, 404);

  // 10) P1-2: Project override is exposed in /api/v1/cockpit collaborationProjectDefaults and wins on new session
  const projOverridePut = await fetch(`${base}/api/v1/collaboration/defaults`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ scope: 'project', projectId: 'proj-b', version: 3, enabled: false, processEnabled: false }),
  });
  assert.equal(projOverridePut.status, 200);
  const cockpitAfterProj = await (await fetch(`${base}/api/v1/cockpit`, { headers })).json();
  assert.equal(CockpitSchema.safeParse(cockpitAfterProj).success, true);
  assert.equal(cockpitAfterProj.collaborationProjectDefaults?.['proj-b']?.processEnabled, false);
  const createBInherited = await fetch(`${base}/api/v1/work-items`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: 'proj-b',
      template: 'session',
      title: '项目B继承项目级关闭',
      goal: '测试项目级覆盖优先于全局默认',
      agents: { develop: 'local-claude' },
      workspaceMode: 'local',
    }),
  });
  assert.equal(createBInherited.status, 201);
  const createdBProj = await createBInherited.json();
  assert.equal(createdBProj.collaboration?.processEnabled, false);

  // 11) R3-P2-1: nested turn/omitted returnAfterTurn in POST /work-items or PATCH must NOT escalate to persistent session on handoff
  for (const nestedScope of ['turn', undefined]) {
    const createNested = await fetch(`${base}/api/v1/work-items`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: 'proj-a',
        template: 'session',
        title: `嵌套临时复核-${nestedScope ?? 'omitted'}`,
        goal: '验证 POST 与 handoff 不会把嵌套临时复核升级为持续复核',
        agents: { develop: 'local-claude' },
        workspaceMode: 'local',
        collaboration: {
          version: 3,
          enabled: true,
          processEnabled: true,
          strategy: 'verify',
          strategyScope: 'turn',
          reviewers: [{ agentId: 'local-codex' }],
          returnAfterTurn: {
            enabled: true,
            strategy: 'dual_review',
            ...(nestedScope ? { strategyScope: nestedScope } : {}),
            reviewers: [{ agentId: 'local-codex' }, { agentId: 'local-claude' }],
          },
        },
      }),
    });
    assert.equal(createNested.status, 201);
    const createdNested = await createNested.json();
    assert.equal(createdNested.collaboration?.returnAfterTurn?.strategy, 'auto');
    assert.equal(createdNested.collaboration?.returnAfterTurn?.strategyScope, undefined);
    const stages = store.listStageTasks(createdNested.id);
    const handoff = store.createSessionHandoff(
      {
        projectId: 'proj-a',
        template: 'session',
        title: '嵌套复核转交目标',
        goal: '验证转交继承',
        requestedAgents: { develop: 'local-codex' },
      },
      {
        requestId: `req-nested-${nestedScope ?? 'omitted'}`,
        workItemId: createdNested.id,
        stageId: stages[0].id,
        attempt: stages[0].attempts,
        round: 1,
        agentId: 'local-claude',
        controlVersion: createdNested.controlVersion,
        instruction: '',
      },
      'default',
      'desktop',
      { inheritCollaboration: true },
    );
    assert.equal(handoff.workItem.collaboration?.strategy, 'auto', `handoff must not escalate nested ${nestedScope ?? 'omitted'} returnAfterTurn`);
    assert.equal(handoff.workItem.collaboration?.strategyScope, undefined);

    // Also verify PATCH /stages/:id/collaboration and PUT /collaboration/defaults reject nested turn/omitted escalation
    const patchRes = await fetch(`${base}/api/v1/stages/${stages[0].id}/collaboration`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        version: 3,
        revision: createdNested.collaboration?.revision ?? 1,
        strategy: 'verify',
        strategyScope: 'turn',
        reviewers: [{ agentId: 'local-codex' }],
        returnAfterTurn: {
          enabled: true,
          strategy: 'dual_review',
          ...(nestedScope ? { strategyScope: nestedScope } : {}),
          reviewers: [{ agentId: 'local-codex' }, { agentId: 'local-claude' }],
        },
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.collaboration?.policy?.returnAfterTurn?.strategy, 'auto', `PATCH must not escalate nested ${nestedScope ?? 'omitted'} returnAfterTurn`);
    assert.equal(patched.collaboration?.policy?.returnAfterTurn?.strategyScope, undefined);

    const nestedPut = await fetch(`${base}/api/v1/collaboration/defaults`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        version: 3,
        enabled: true,
        processEnabled: true,
        strategy: 'verify',
        strategyScope: 'turn',
        reviewers: [{ agentId: 'local-codex' }],
        returnAfterTurn: {
          enabled: true,
          strategy: 'dual_review',
          ...(nestedScope ? { strategyScope: nestedScope } : {}),
          reviewers: [{ agentId: 'local-codex' }, { agentId: 'local-claude' }],
        },
      }),
    });
    assert.equal(nestedPut.status, 200);
    const nestedPutBody = await nestedPut.json();
    assert.equal(nestedPutBody.policy.strategy, 'auto', `PUT default must not escalate nested ${nestedScope ?? 'omitted'} returnAfterTurn`);
  }
});
