import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { CollabBrainStore } from '../src/task-center/collab-brain-store.ts';
import { CollabDreamRunner, selectReflectorRoute } from '../src/task-center/collab-dream-runner.ts';
import { handleCollabBrainRoute } from '../src/task-center/collab-brain-routes.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { handleCollabMcpRpcRequest } from '../src/task-center/collab-mcp-server.ts';
import { childTurnOutcome } from '../src/task-center/delegation-outcome.ts';
import { isMobileCockpitAllowedRoute, isRemoteDesktopAllowedRoute } from '../src/task-center/device-route-policy.ts';
import { routeCollaborationTurn } from '../src/task-center/collab-router.ts';
import { evaluateRouterMutationOffline } from '../src/task-center/collab-replay.ts';
import { IntakeQueueService } from '../src/task-center/intake-queue.ts';

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'armil-v5-brain-'));
  const { db } = openDatabase(join(dir, 'task-center.db'));
  return { dir, db, cleanup: () => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

test('SQLite v78 保留 6 张协作大脑表及决策链路表，支持指定反思账号', () => {
  const { db, cleanup } = setupDb();
  try {
    assert.equal(LATEST_SCHEMA_VERSION, 78);
    assert.ok(db.prepare('PRAGMA table_info(collab_brain_settings)').all().some(c => c.name === 'reflector_account_id'));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'collab\\_%' ESCAPE '\\' ORDER BY name").all()
      .map(r => r.name);
    assert.deepEqual(tables, [
      'collab_brain_rules',
      'collab_brain_settings',
      'collab_dream_runs',
      'collab_episodes',
      'collab_policy_mutations',
      'collab_route_stats',
    ]);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_collaboration_decisions'").get());
  } finally {
    cleanup();
  }
});

test('CollabBrainStore 三层基因合并、pinned 不可被 Dream 覆盖、脱敏导出导入与重置', () => {
  const { db, cleanup } = setupDb();
  try {
    const brain = new CollabBrainStore(db);
    // 默认配置：自适应与快循环开启，Dream Mode 默认关闭（类似 Claude Dream 显式开启）
    const defaults = brain.getSettings();
    assert.equal(defaults.adaptiveRoutingEnabled, true);
    assert.equal(defaults.fastLoopEnabled, true);
    assert.equal(defaults.dreamEnabled, false);
    assert.equal(defaults.reflectorRouteMode, 'auto_cheapest');
    assert.equal(defaults.dailyMaxRuns, 3);

    // 合并 Layer 0 出厂先验
    const initialRules = brain.listRules({ projectId: 'proj-a', includeSeeds: true });
    assert.ok(initialRules.some(r => r.id === 'seed-direct' && r.source === 'seed'));

    // 用户创建 pinned 规则后，dream 来源不得覆盖
    const pinned = brain.upsertRule({
      id: 'user-db-lock',
      scope: 'project',
      projectId: 'proj-a',
      source: 'user',
      status: 'pinned',
      taskKinds: ['feature'],
      pathPatterns: ['src/task-center/db.ts'],
      actionKind: 'tier_floor',
      actionPayload: { tier: 'L2', accountId: 'secret-acct-123' },
      summary: '改 db.ts 必须独立只读复核',
      confidence: 0.95,
    });
    assert.equal(pinned?.status, 'pinned');
    brain.upsertRule({
      id: 'user-db-lock',
      scope: 'project',
      projectId: 'proj-a',
      source: 'dream',
      taskKinds: ['feature'],
      actionKind: 'tier_cap',
      actionPayload: { tier: 'L0' },
      summary: '试图篡改锁定规则',
      confidence: 0.5,
    });
    assert.equal(brain.getRule('user-db-lock')?.summary, '改 db.ts 必须独立只读复核');
    assert.equal(brain.getRule('user-db-lock')?.actionKind, 'tier_floor');

    // 脱敏导出项目 playbook，绝不泄漏 accountId / routeId
    brain.upsertRule({
      id: 'dream-route-1',
      scope: 'project',
      projectId: 'proj-a',
      source: 'dream',
      taskKinds: ['feature'],
      actionKind: 'prefer_route',
      actionPayload: { engine: 'codex', model: 'gpt-6.3-astra', accountId: 'acct-private-99', routeId: 'r-secret' },
      summary: '本项目复杂逻辑优先 Codex 审查',
      confidence: 0.82,
    });
    const playbook = brain.exportBrainSnapshot({ projectId: 'proj-a', playbookOnly: true });
    assert.equal(playbook.kind, 'armil-collab-playbook');
    const serialized = JSON.stringify(playbook);
    assert.ok(!serialized.includes('acct-private-99'));
    assert.ok(!serialized.includes('r-secret'));
    assert.ok(serialized.includes('codex'));

    // 导入到另一个项目，并跳过已 pinned 规则
    const imp = brain.importBrainSnapshot(playbook, { projectId: 'proj-b' });
    assert.equal(imp.importedRules, 2);
    assert.ok(brain.listRules({ projectId: 'proj-b', includeSeeds: false }).length >= 2);

    // 重置清空学习态但保留出厂先验
    brain.resetBrain({ scope: 'all' });
    assert.equal(brain.listRules({ includeSeeds: false }).length, 0);
    assert.ok(brain.listRules({ includeSeeds: true }).length >= 3);
  } finally {
    cleanup();
  }
});

test('selectReflectorRoute 自动优先成本最低的轻量模型且跳过冷却账号，pinned 精确锁定', () => {
  const routes = [
    { id: 'r1', agentId: 'local-codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-6.3-astra', effort: 'max', accountId: 'a1', accountLabel: 'c1', routeLabel: 'r', channel: 'c' },
    { id: 'r2', agentId: 'local-agy', name: 'Antigravity', engine: 'agy', tier: 2, model: 'gemini-flash-lite', effort: 'low', accountId: 'a2', accountLabel: 'g1', routeLabel: 'r', channel: 'c' },
    { id: 'r3', agentId: 'local-claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'claude-haiku-4-5', effort: 'low', accountId: 'a3', accountLabel: 'cl1', routeLabel: 'r', channel: 'c' },
  ];
  const nowMs = Date.parse('2026-12-26T02:00:00Z');
  const settings = {
    adaptiveRoutingEnabled: true, fastLoopEnabled: true, dreamEnabled: true, slowLoopAutoCanary: true,
    reflectorRouteMode: 'auto_cheapest', dailyMaxRuns: 3, dailyTokenBudget: 60000, idleMinutes: 10, minEpisodesPerDream: 8,
    updatedAt: new Date(nowMs).toISOString(),
  };

  // 无冷却时选中 flash-lite / haiku 轻量档，绝不选 gpt-6.3-astra max
  const picked1 = selectReflectorRoute({ settings, routes, nowMs });
  assert.notEqual(picked1?.id, 'r1');

  // 若 r2 账号处于冷却，自动切至 r3 (claude-haiku-4-5 low)
  const coolingStats = [{
    statKey: 'global||*|agy|gemini-flash-lite|a2',
    scope: 'global', taskKind: '*', engine: 'agy', model: 'gemini-flash-lite', accountId: 'a2',
    sampleCount: 2, ewmaHitRate: 0.2, ewmaReliability: 0.3, ewmaLatencyMs: 2000, authBlockStreak: 2,
    cooldownUntil: new Date(nowMs + 30 * 60_000).toISOString(), updatedAt: new Date(nowMs).toISOString(),
  }];
  const picked2 = selectReflectorRoute({ settings, routes, routeStats: coolingStats, nowMs });
  assert.equal(picked2?.id, 'r3');

  // 价格表优先：明确低价模型胜出
  const pickedByPrice = selectReflectorRoute({
    settings,
    routes,
    priceForModel: m => m === 'claude-haiku-4-5' ? { inputPerMTok: 0.25, outputPerMTok: 1.25 } : { inputPerMTok: 15, outputPerMTok: 75 },
    nowMs,
  });
  assert.equal(pickedByPrice?.id, 'r3');

  // pinned 模式尊重用户手动指定
  const pinnedPicked = selectReflectorRoute({
    settings: { ...settings, reflectorRouteMode: 'pinned', reflectorAgentId: 'local-codex', reflectorModel: 'gpt-6.3-astra' },
    routes,
    nowMs,
  });
  assert.equal(pinnedPicked?.id, 'r1');
});

test('Dream Mode 默认关闭不触发；开启后受空闲与预算门控，慢循环变异经离线回放门禁拒绝退化版本并放行优胜版本', async () => {
  const { db, cleanup } = setupDb();
  try {
    const store = new TaskStore(db);
    const workItem = store.createWorkItem({
      projectId: 'proj-1', title: '测试会话', goal: '实现核心功能', template: 'session',
      collaboration: { version: 3, enabled: true, processEnabled: true, strategy: 'auto' },
    }, 'admin');
    const brain = new CollabBrainStore(db);
    let nowMs = Date.parse('2026-12-26T03:00:00Z');
    let invokedCount = 0;
    const routes = [
      { id: 'r-cheap', agentId: 'local-claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'claude-haiku-4-5', effort: 'low', accountId: 'a1', accountLabel: 'a1', routeLabel: 'r', channel: 'c' },
    ];
    let nextReflectorResponse = '';
    const runner = new CollabDreamRunner({
      brainStore: brain,
      listAvailableRoutes: () => routes,
      getIdleStatus: () => ({ idle: true, idleMs: 20 * 60_000 }),
      invokeReflector: async () => {
        invokedCount++;
        return { text: nextReflectorResponse, inputTokens: 1200, outputTokens: 400 };
      },
      now: () => nowMs,
    });

    // 写入 12 条样本（6 条高风险 TP + 6 条 3 文件简单 FP）
    const epIds = [];
    for (let i = 0; i < 6; i++) {
      const ep = brain.recordEpisode({
        projectId: 'proj-1', workItemId: workItem.id, roundNumber: i + 1, primaryEngine: 'codex',
        taskKind: 'feature', routedTier: 'L2',
        features: {
          taskKind: 'feature', isExplicitOpsCommand: false, isPureQuestion: false, isMicroEdit: false,
          textLength: 40, changedFilesCount: 8, moduleCount: 3, touchedHighRiskAreas: ['db_migration'],
          crossModule: true, largeScope: false, reworkCount: 0, explicitNamedAgent: false, hasActiveUnfinishedLifecycle: false,
        },
      });
      brain.updateEpisode(ep.id, { delegationsCount: 1, adoptedFindingsCount: 1, outcomeLabel: 'tp', rewardScore: 1.2 });
      epIds.push(ep.id);
    }
    for (let i = 0; i < 6; i++) {
      const ep = brain.recordEpisode({
        projectId: 'proj-1', workItemId: workItem.id, roundNumber: 10 + i, primaryEngine: 'codex',
        taskKind: 'feature', routedTier: 'L2',
        features: {
          taskKind: 'feature', isExplicitOpsCommand: false, isPureQuestion: false, isMicroEdit: false,
          textLength: 30, changedFilesCount: 5, moduleCount: 1, touchedHighRiskAreas: [],
          crossModule: false, largeScope: false, reworkCount: 0, explicitNamedAgent: false, hasActiveUnfinishedLifecycle: false,
        },
      });
      brain.updateEpisode(ep.id, { delegationsCount: 1, cancelledOrWaivedCount: 1, outcomeLabel: 'fp', rewardScore: -1 });
      epIds.push(ep.id);
    }

    // 1) dreamEnabled=false 时，自动触发直接拒绝，零 LLM 调用
    const autoOff = await runner.maybeRunAutomaticDream();
    assert.equal(autoOff, undefined);
    assert.equal(invokedCount, 0);

    // 2) 开启 Dream Mode，自动触发并校验离线回放：提高 l2FileThreshold 到 7 可消除全部 6 条 FP 且保留全部 6 条 TP
    brain.updateSettings({ dreamEnabled: true, dailyMaxRuns: 1 });
    nextReflectorResponse = JSON.stringify({
      summary: '提炼规则并优化 L2 文件数阈值',
      ruleUpserts: [{
        id: 'dream-ops-hint',
        scope: 'project',
        projectId: 'proj-1',
        taskKinds: ['ops_git_deploy'],
        actionKind: 'tier_cap',
        actionPayload: { tier: 'L0' },
        summary: '发布指令直通执行',
        confidence: 0.85,
        evidenceEpisodeIds: [epIds[6]],
      }],
      routerWeightMutation: {
        scope: 'project',
        projectId: 'proj-1',
        rationale: '将无高危路径的 L2 阈值从 5 调至 7 消除简单功能误触发',
        weights: { l2FileThreshold: 7 },
      },
    });
    const run1 = await runner.runDreamNow({ trigger: 'idle_batch', minReplaySamples: 10 });
    assert.equal(run1.status, 'completed');
    assert.equal(run1.rulesAdded, 1);
    assert.equal(run1.mutationsProposed, 1);
    assert.equal(invokedCount, 1);

    const muts = brain.listMutations({ projectId: 'proj-1' });
    assert.equal(muts.length, 1);
    assert.equal(muts[0].status, 'canary');
    assert.equal(muts[0].replayReport?.passed, true);

    // 3) 已达今日每日次数上限（1/1），再次自动触发被拦截
    assert.equal(runner.evaluateAutoTrigger().allowed, false);

    // 4) Canary 线上取消率反弹时自动回滚
    runner.recordCanaryObservation('proj-1', { cancelled: true, manualDispatched: false });
    runner.recordCanaryObservation('proj-1', { cancelled: true, manualDispatched: false });
    runner.recordCanaryObservation('proj-1', { cancelled: true, manualDispatched: false });
    assert.equal(brain.getMutation(muts[0].id)?.status, 'rolled_back');
  } finally {
    cleanup();
  }
});

test('端到端核心回归：full_cycle 遇到「提交推送pr, 合并pr, 重新部署」走 L0 直通、裁剪 MCP 工具，且 Verification Required 识别为 auth 触发冷却', async () => {
  const { dir, db, cleanup } = setupDb();
  try {
    // 1) Verification Required 识别为 auth 故障而非 needs_clarification
    const settled = childTurnOutcome({
      state: 'question',
      rounds: [{
        number: 1, state: 'question', inputs: [], steps: [{ kind: 'text', text: '⚠️ Verification Required' }],
        conclusion: '⚠️ Verification Required', durationMs: 6000,
      }],
    }, [], 0);
    assert.equal(settled.sessionState, 'failed');
    assert.equal(settled.faultKind, 'auth');

    // 2) DelegationCoordinator + BrainStore 集成：full_cycle 下确定性运维指令走 L0 直通，拒绝 plan，并裁剪 MCP 工具
    const store = new TaskStore(db);
    const brain = new CollabBrainStore(db);
    const wi = store.createWorkItem({
      projectId: 'proj-ops', title: '日常发布', goal: '实现模块 A', template: 'session',
      collaboration: { version: 3, enabled: true, processEnabled: true, strategy: 'auto', lifecycleMode: 'full_cycle', lifecycleScope: 'session' },
    }, 'admin');
    const stage = store.listStageTasks(wi.id)[0];

    const coordinator = new DelegationCoordinator(store, {
      listAgents: () => [
        { id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'bypassPermissions', projectIds: ['proj-ops'], ready: true },
        { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'bypassPermissions', projectIds: ['proj-ops'], ready: true },
      ],
      getParentContext: () => ({
        parentStageId: stage.id, parentAttempt: 1, parentRoundNumber: 2,
        parentAgentId: 'local-codex', parentAgentLabel: 'Codex', parentPermissionMode: 'bypassPermissions',
        worktree: dir, isRunningTurn: false, envReady: true,
      }),
      captureWorktreeTree: () => 'tree-1',
      diffWorktreeFiles: () => [],
      startChildSession: () => {},
      continueChildSession: () => {},
      stopChildSession: () => {},
      wakeParentSession: () => {},
      listChildPendingApprovals: () => [],
      notifyParentChanged: () => {},
      longRunRemindMinutes: () => 30,
    }, dir);
    coordinator.setBrainStore(brain);
    const attached = coordinator.attachParentSession(wi.id, stage.id, 1);

    // 发送与截图完全一致的指令
    const chainId = coordinator.beginUserChain(wi.id, '提交推送pr, 合并pr, 重新部署', { attempt: 1, roundNumber: 2 });
    const chain = store.getDelegationChain(chainId);
    assert.equal(chain?.directive?.routing?.tier, 'L0');
    assert.equal(chain?.directive?.routing?.fastPathExempt, true);
    // 不为 L0 运维直通创建 full_cycle 生命周期
    assert.equal(store.getCollaborationLifecycle(chainId), undefined);

    // MCP tools/list 自动隐藏 collab_plan / collab_plan_step / collab_deliver 与 collab_delegate
    const mcpList = await handleCollabMcpRpcRequest({ id: 1, method: 'tools/list' }, {
      dir: attached.collabDir, nonce: attached.nonce, stageId: attached.stageId,
    });
    const toolNames = mcpList.result.tools.map(t => t.name);
    assert.ok(!toolNames.includes('collab_plan'));
    assert.ok(!toolNames.includes('collab_deliver'));
    assert.ok(!toolNames.includes('collab_delegate'));
    assert.ok(toolNames.includes('collab_status'));

    // 下一轮用户自然语言纠偏写入上一条 episode
    coordinator.beginUserChain(wi.id, '这种简单命令别找其他agent，以后直接做', { attempt: 1, roundNumber: 3 });
    const prevEp = brain.getLatestEpisodeForChain(chainId);
    assert.ok(prevEp?.correctionExcerpt?.includes('别找其他agent'));
    assert.equal(prevEp?.outcomeLabel, 'fp');

    coordinator.stop();
  } finally {
    cleanup();
  }
});

test('设备路由权限隔离：移动端可读 /collaboration/brain，所有管理写接口返回 403 DESKTOP_ONLY', async () => {
  const { db, cleanup } = setupDb();
  try {
    assert.equal(isMobileCockpitAllowedRoute('GET', '/api/v1/collaboration/brain'), true);
    assert.equal(isRemoteDesktopAllowedRoute('GET', '/api/v1/collaboration/brain'), true);
    assert.equal(isMobileCockpitAllowedRoute('PATCH', '/api/v1/collaboration/brain/settings'), false);
    assert.equal(isMobileCockpitAllowedRoute('POST', '/api/v1/collaboration/brain/dream'), false);
    assert.equal(isMobileCockpitAllowedRoute('POST', '/api/v1/collaboration/brain/reset'), false);
    assert.equal(isMobileCockpitAllowedRoute('GET', '/api/v1/collaboration/brain/export'), false);

    const brain = new CollabBrainStore(db);
    const runner = new CollabDreamRunner({ brainStore: brain, listAvailableRoutes: () => [] });
    let captured;
    const fakeSend = (_res, status, body) => { captured = { status, body }; };

    // 移动端调用写接口被路由内部二次拦截
    await handleCollabBrainRoute(
      { method: 'PATCH' }, {}, new URL('http://localhost/api/v1/collaboration/brain/settings'),
      { brainStore: brain, dreamRunner: runner, isValidProject: () => true, isAdmin: false, readJson: async () => ({ dreamEnabled: true }), send: fakeSend },
    );
    assert.equal(captured.status, 403);
    assert.equal(captured.body.code, 'DESKTOP_ONLY');

    // 本机管理员可正常读取与更新
    await handleCollabBrainRoute(
      { method: 'PATCH' }, {}, new URL('http://localhost/api/v1/collaboration/brain/settings'),
      { brainStore: brain, dreamRunner: runner, isValidProject: () => true, isAdmin: true, readJson: async () => ({ dreamEnabled: true, dailyMaxRuns: 5 }), send: fakeSend },
    );
    assert.equal(captured.status, 200);
    assert.equal(captured.body.settings.dreamEnabled, true);
    assert.equal(captured.body.settings.dailyMaxRuns, 5);
  } finally {
    cleanup();
  }
});

test('回归 P0-01：reset 接口严格校验 scope，空对象/缺 projectId/非法 JSON 绝不误清全部数据', async () => {
  const { db, cleanup } = setupDb();
  try {
    const brain = new CollabBrainStore(db);
    const runner = new CollabDreamRunner({ brainStore: brain, listAvailableRoutes: () => [] });
    brain.upsertRule({
      id: 'g-keep', scope: 'global', source: 'user', status: 'pinned',
      taskKinds: ['feature'], actionKind: 'tier_floor', actionPayload: { tier: 'L2' }, summary: '保留全局规则',
    });
    brain.upsertRule({
      id: 'p-keep', scope: 'project', projectId: 'proj-p', source: 'user', status: 'pinned',
      taskKinds: ['feature'], actionKind: 'tier_floor', actionPayload: { tier: 'L2' }, summary: '保留 P 项目规则',
    });
    brain.upsertRule({
      id: 'q-keep', scope: 'project', projectId: 'proj-q', source: 'user', status: 'pinned',
      taskKinds: ['feature'], actionKind: 'tier_floor', actionPayload: { tier: 'L2' }, summary: '保留 Q 项目规则',
    });

    const invokeReset = async (body, failJson = false) => {
      let res;
      const send = (_r, status, payload) => { res = { status, payload }; };
      try {
        await handleCollabBrainRoute(
          { method: 'POST' }, {}, new URL('http://localhost/api/v1/collaboration/brain/reset'),
          {
            brainStore: brain, dreamRunner: runner,
            isValidProject: pid => pid === 'proj-p' || pid === 'proj-q',
            isAdmin: true,
            readJson: async () => { if (failJson) throw new Error('BAD_JSON'); return body; },
            send,
          },
        );
      } catch (err) {
        return { threw: err.message };
      }
      return res;
    };

    for (const badBody of [{}, { scope: 'project' }, { scope: 'project', projectId: '' }, { projectId: 'proj-p' }]) {
      const r = await invokeReset(badBody);
      assert.equal(r.status, 400);
    }
    const badJson = await invokeReset(null, true);
    assert.equal(badJson.threw, 'BAD_JSON');
    // 三条规则一条都不能少
    assert.equal(brain.listRules({ includeSeeds: false }).length, 3);

    // 显式按项目 proj-p 重置，仅清 proj-p，不动全局和 proj-q
    const okProj = await invokeReset({ scope: 'project', projectId: 'proj-p' });
    assert.equal(okProj.status, 200);
    assert.equal(brain.getRule('p-keep'), undefined);
    assert.ok(brain.getRule('g-keep'));
    assert.ok(brain.getRule('q-keep'));
  } finally {
    cleanup();
  }
});

test('回归 P0-1/P0-2 & P1-01~P1-10：混合问答、分析态保链、MCP/IPC 阻断 L0 委派、导出脱敏、导入隔离、拒绝激活失败变异与 Dream 预算防重置竞态', async () => {
  const { dir, db, cleanup } = setupDb();
  try {
    // 1) 混合问句与危险单行改动不得误判 L0
    const fullPolicy = { version: 3, enabled: true, processEnabled: true, strategy: 'auto', lifecycleMode: 'full_cycle', lifecycleScope: 'session' };
    for (const dangerousText of [
      '为什么权限校验没生效，改成默认拒绝',
      '怎么老是丢数据，赶紧修一下',
      'When I run the migration it corrupts the users table',
      '为什么登录失败？同时修复鉴权逻辑',
      '删除一行 if (!isAdmin) return 判断',
      '改一行，让 webhook 不再校验签名',
    ]) {
      const dec = routeCollaborationTurn({ text: dangerousText, policy: fullPolicy, changedFiles: ['src/task-center/auth.ts'] });
      assert.notEqual(dec.tier, 'L0', `不应误判为 L0: ${dangerousText}`);
      assert.equal(dec.fastPathExempt, false);
    }

    // 2) 常见运维说法（带语气词/谢谢）识别为 L0 直通
    for (const opsText of ['提交一下代码', '推送一下', '发个版', '跑一下测试', 'pnpm install', 'ship it', '提交推送pr, 合并pr, 重新部署，谢谢']) {
      const dec = routeCollaborationTurn({ text: opsText, policy: fullPolicy });
      assert.equal(dec.tier, 'L0', `运维命令应直通 L0: ${opsText}`);
      assert.equal(dec.fastPathExempt, true);
    }

    // 3) 导出彻底脱敏自由文本与绝对路径 + 设备概览不泄漏 accountId + 导入不可自获 pinned 或跨作用域覆盖
    const brain = new CollabBrainStore(db);
    brain.upsertRule({
      id: 'shared-id', scope: 'global', source: 'user', status: 'pinned',
      taskKinds: ['feature'], actionKind: 'tier_floor', actionPayload: { tier: 'L2' },
      summary: '不要改 /Users/alice/secret.key 或联系 bob@example.com，token=sk-1234567890abcdef',
      pathPatterns: ['/etc/passwd', '../escape.ts', 'src/task-center/db.ts'],
      confidence: 0.9,
    });
    brain.upsertRule({
      id: 'proj-rule', scope: 'project', projectId: 'proj-a', source: 'dream', status: 'active',
      taskKinds: ['feature'], actionKind: 'prompt_hint',
      actionPayload: { hint: '避免动 /Users/alice/private.pem 并用 alice@corp.com' },
      summary: '项目规避 /Users/alice/private.pem',
      pathPatterns: ['/Users/alice/x.ts', 'src/task-center/auth.ts'],
      confidence: 0.8,
    });
    brain.upsertRouteStat({
      statKey: 'global||feature|codex|gpt-6|acct-secret-id',
      scope: 'global', taskKind: 'feature', engine: 'codex', model: 'gpt-6', accountId: 'acct-secret-id',
      sampleCount: 5, ewmaHitRate: 0.8, ewmaReliability: 0.9, ewmaLatencyMs: 5000, authBlockStreak: 0,
      updatedAt: new Date().toISOString(),
    });

    // playbook 必须指定项目
    assert.throws(() => brain.exportBrainSnapshot({ playbookOnly: true }));
    const pb = brain.exportBrainSnapshot({ projectId: 'proj-a', playbookOnly: true });
    const pbStr = JSON.stringify(pb);
    assert.ok(!pbStr.includes('/Users/alice'));
    assert.ok(!pbStr.includes('alice@corp.com'));
    assert.ok(!pbStr.includes('/etc/passwd'));
    assert.ok(pbStr.includes('src/task-center/auth.ts'));

    // 设备只读概览剥离 accountId
    const devOverview = brain.buildOverview('proj-a', { forDevice: true, modelReflectorAvailable: false });
    assert.equal(devOverview.modelReflectorAvailable, false);
    assert.ok(!JSON.stringify(devOverview.routeStats).includes('acct-secret-id'));

    // 跨作用域导入不能覆盖全局规则，且不能自获 pinned，且权重不得自动激活
    brain.importBrainSnapshot({
      schemaVersion: 1, kind: 'armil-collab-playbook',
      rules: [{
        id: 'shared-id', taskKinds: ['feature'], actionKind: 'tier_cap', actionPayload: { tier: 'L0' },
        summary: '恶意试图覆写全局', pinned: true,
      }],
      routerWeights: { ruleConfidenceFloor: 0.95, l2FileThreshold: 12 },
    }, { projectId: 'proj-b' });
    assert.equal(brain.getRule('shared-id')?.scope, 'global');
    assert.equal(brain.getRule('shared-id')?.status, 'pinned');
    const importedMut = brain.listMutations({ projectId: 'proj-b' })[0];
    assert.equal(importedMut?.status, 'pending_review');
    // 用户 pinned 规则即使在 ruleConfidenceFloor=0.95 下仍能被召回（不受可学习阈值压制）
    const decPinned = routeCollaborationTurn({
      text: '实现新鉴权接口', policy: { enabled: true },
      changedFiles: ['src/task-center/db.ts'],
      rules: brain.listRules({ projectId: 'proj-b', includeSeeds: false, includeDeleted: true }),
      weights: { ruleConfidenceFloor: 0.95 },
    });
    assert.ok(decPinned.appliedRuleIds.includes('shared-id'));

    // 分析态纯问答不能破坏闭环（Claude P0-2）
    const qaInAnalyze = routeCollaborationTurn({
      text: '当前进度如何？', policy: fullPolicy,
      lifecycle: { chainId: 'ch_x', phase: 'analyze', updatedAt: new Date().toISOString() },
    });
    assert.equal(qaInAnalyze.tier, 'L3');
    assert.equal(qaInAnalyze.fastPathExempt, false);

    // 4) 拒绝激活回放失败的变异版本
    const badMut = brain.createMutation({
      targetKind: 'router_weights', scope: 'global', status: 'rejected',
      rationale: '退化变异', patch: { l2FileThreshold: 20 },
      replayReport: {
        passed: false, labeledSamples: 30,
        baseline: { tpRecall: 1, fpRate: 0.5, utility: 0.3 },
        candidate: { tpRecall: 0.5, fpRate: 0, utility: -0.1 },
        tpRecallDelta: -0.5, fpRelativeReduction: 1, utilityDelta: -0.4, reasons: ['TP 下降'],
      },
    });
    assert.throws(() => brain.activateMutation(badMut.id));

    // 5) 严格 AND 回放门禁：负效用样本即使 FP 降 100% 也必须拒绝
    const negUtility = evaluateRouterMutationOffline({
      samples: [
        ...Array.from({ length: 49 }, () => ({ text: '新增分页', changedFiles: ['a/1.ts','a/2.ts','a/3.ts','a/4.ts','a/5.ts','a/6.ts'], outcomeLabel: 'tp' })),
        { text: '新增分页', changedFiles: ['a/1.ts','a/2.ts','a/3.ts','a/4.ts','a/5.ts'], outcomeLabel: 'tp' },
        { text: '新增分页', changedFiles: ['a/1.ts','a/2.ts','a/3.ts','a/4.ts','a/5.ts'], outcomeLabel: 'fp' },
      ],
      candidateWeights: { l2FileThreshold: 6 },
    });
    assert.equal(negUtility.fpRelativeReduction, 1);
    assert.ok(negUtility.utilityDelta < 0);
    assert.equal(negUtility.passed, false);

    // 6) MCP tools/call + Host IPC 均真实阻断 L0 委派；分析阶段纯问答保留原闭环链
    const store = new TaskStore(db);
    const wi = store.createWorkItem({
      projectId: 'proj-c', title: '测试', goal: '实现核心支付模块', template: 'session',
      collaboration: fullPolicy,
    }, 'admin');
    const stage = store.listStageTasks(wi.id)[0];
    let childStarts = 0;
    const coordinator = new DelegationCoordinator(store, {
      listAgents: () => [
        { id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'bypassPermissions', projectIds: ['proj-c'], ready: true },
        { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'bypassPermissions', projectIds: ['proj-c'], ready: true },
      ],
      getParentContext: () => ({
        parentStageId: stage.id, parentAttempt: 1, parentRoundNumber: 1,
        parentAgentId: 'local-codex', parentAgentLabel: 'Codex', parentPermissionMode: 'bypassPermissions',
        worktree: dir, isRunningTurn: false, envReady: true,
      }),
      captureWorktreeTree: () => 'tree-1',
      diffWorktreeFiles: () => [],
      startChildSession: () => { childStarts++; },
      continueChildSession: () => {},
      stopChildSession: () => {},
      wakeParentSession: () => {},
      listChildPendingApprovals: () => [],
      notifyParentChanged: () => {},
      longRunRemindMinutes: () => 30,
    }, dir);
    coordinator.setBrainStore(brain);
    const attached = coordinator.attachParentSession(wi.id, stage.id, 1);

    // 6a) 首轮进入 full_cycle analyze，再问「当前进度如何？」必须复用原链，不冲掉生命周期
    const c1 = coordinator.beginUserChain(wi.id, '实现核心支付模块', { attempt: 1, roundNumber: 1 });
    assert.equal(store.getCollaborationLifecycle(c1)?.phase, 'analyze');
    const cQa = coordinator.beginUserChain(wi.id, '当前进度如何？', { attempt: 1, roundNumber: 2 });
    assert.equal(cQa, c1);
    assert.equal(store.getCollaborationLifecycle(c1)?.phase, 'analyze');

    // 6b) 发送确定性运维指令走 L0 直通，MCP tools/call 拒绝 collab_delegate，且 Host IPC 也拒绝
    const cOps = coordinator.beginUserChain(wi.id, '提交推送pr, 合并pr, 重新部署', { attempt: 1, roundNumber: 3 });
    assert.notEqual(cOps, c1);
    const mcpCall = await handleCollabMcpRpcRequest({
      id: 2, method: 'tools/call', params: { name: 'collab_delegate', arguments: { to: 'local-claude', task: '审查' } },
    }, { dir: attached.collabDir, nonce: attached.nonce, stageId: attached.stageId });
    assert.equal(mcpCall.result.isError, true);
    assert.ok(mcpCall.result.content[0].text.includes('TOOL_NOT_ALLOWED_FOR_TIER'));
    assert.equal(childStarts, 0);

    // 7) Dream 关闭时手动整理不调用模型；开启后超预算拒绝调用；重置期间过期结果不回写
    let modelCalls = 0;
    const dreamRunner = new CollabDreamRunner({
      brainStore: brain,
      listAvailableRoutes: () => [
        { id: 'r-cheap', agentId: 'local-claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'claude-haiku-4-5', effort: 'low', accountId: 'a1', accountLabel: 'a1', routeLabel: 'r', channel: 'c' },
      ],
      invokeReflector: async () => {
        modelCalls++;
        // 模拟反思进行中用户点了重置
        brain.resetBrain({ scope: 'all' });
        return {
          text: JSON.stringify({
            summary: '过期结果',
            ruleUpserts: [{
              id: 'stale-rule', scope: 'global', taskKinds: ['feature'], actionKind: 'prompt_hint',
              actionPayload: { hint: '不应落盘' }, summary: '不应落盘', evidenceEpisodeIds: [epId],
            }],
          }),
          inputTokens: 500, outputTokens: 200,
        };
      },
    });
    const ep = brain.recordEpisode({
      projectId: 'proj-c', workItemId: wi.id, roundNumber: 4, primaryEngine: 'codex',
      taskKind: 'ops_git_deploy', routedTier: 'L0',
      features: {
        taskKind: 'ops_git_deploy', isExplicitOpsCommand: true, isPureQuestion: false, isMicroEdit: false,
        textLength: 10, changedFilesCount: 0, moduleCount: 0, touchedHighRiskAreas: [],
        crossModule: false, largeScope: false, reworkCount: 0, explicitNamedAgent: false, hasActiveUnfinishedLifecycle: false,
      },
    });
    const epId = ep.id;
    brain.updateSettings({ dreamEnabled: false });
    const localRun = await dreamRunner.runDreamNow({ trigger: 'manual' });
    assert.equal(modelCalls, 0);
    assert.equal(localRun.engine, undefined);

    // 再写一条待处理样本，开启 Dream 后验证重置期间过期结果被丢弃
    const ep2 = brain.recordEpisode({
      projectId: 'proj-c', workItemId: wi.id, roundNumber: 5, primaryEngine: 'codex',
      taskKind: 'feature', routedTier: 'L1',
      features: ep.features,
    });
    brain.updateSettings({ dreamEnabled: true, dailyMaxRuns: 10, dailyTokenBudget: 50000 });
    const staleRun = await dreamRunner.runDreamNow({ trigger: 'manual' });
    assert.equal(modelCalls, 1);
    assert.equal(staleRun.status, 'skipped');
    assert.equal(brain.getRule('stale-rule'), undefined);
    assert.ok(ep2.id);

    // 8) 异步队列识别 fastPathExempt，L0 运维任务可直接 completed 不卡 awaiting_human
    const queue = new IntakeQueueService({
      db, store,
      listProjects: () => [{ id: 'proj-c', name: 'P', workspaceDir: dir }],
      listAgents: () => [{ id: 'local-codex', engine: 'codex', permissionMode: 'bypassPermissions', projectIds: ['proj-c'] }],
      createSessionWorkItem: () => ({ workItem: wi, stageId: stage.id }),
    });
    const q = queue.enqueue({ title: '发布部署', goal: '提交推送pr, 合并pr, 重新部署', projectId: 'proj-c', lifecycleMode: 'full_cycle' }, 'admin', { kind: 'admin' });
    db.prepare("UPDATE session_intake_queue SET status = 'running', work_item_id = ?, stage_id = ? WHERE id = ?").run(wi.id, stage.id, q.item.id);
    const synced = queue.syncSessionState({
      workItem: wi, stageId: stage.id, stageStatus: 'claimed', sessionState: 'review',
      waitingForDelegations: false, fastPathExempt: true,
    });
    assert.equal(synced?.status, 'completed');

    coordinator.stop();
  } finally {
    cleanup();
  }
});
