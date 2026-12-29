import test from 'node:test';
import assert from 'node:assert/strict';
import { COLLAB_MCP_TOOLS } from '../src/task-center/collab-mcp-server.js';
import { normalizeCollaborationPolicy } from '../src/task-center/delegation.js';
import {
  BUILTIN_SEED_RULES, DEFAULT_ROUTER_WEIGHTS, buildTurnRoutingStamp, classifyTaskKind,
  extractTurnRoutingFeatures, filterCollabToolsForTier, matchBrainRules, rankRoutesWithBrainStats,
  routeCollaborationTurn,
} from '../src/task-center/collab-router.js';
import {
  attributeCollaborationEpisode, buildRouteStatKey, detectNaturalLanguageCorrection,
  detectSoftAuthVerificationBlock, updateRouteStatEwma,
} from '../src/task-center/collab-telemetry.js';
import { evaluateCanaryHealth, evaluateRouterMutationOffline } from '../src/task-center/collab-replay.js';

const ops = '提交推送pr, 合并pr, 重新部署';
const standard = normalizeCollaborationPolicy({ enabled: true, version: 3, strategy: 'auto', lifecycleMode: 'standard' });
const full = normalizeCollaborationPolicy({ ...standard, lifecycleMode: 'full_cycle', lifecycleScope: 'session' });
const turn = (text, overrides = {}) => routeCollaborationTurn({ text, policy: standard, ...overrides });
const nowMs = Date.parse('2026-12-26T00:00:00.000Z');
const statInput = { scope: 'project', projectId: 'p', taskKind: 'feature', engine: 'codex', model: 'a', accountId: 'acct', nowMs };
const rule = (id, overrides = {}) => ({
  id, scope: 'global', source: 'dream', status: 'active', taskKinds: ['feature'],
  actionKind: 'prompt_hint', actionPayload: {}, summary: id, confidence: 0.8, ...overrides,
});
const bounds = (id, actionKind, tier, extra = {}) => rule(id, { actionKind, actionPayload: { tier }, ...extra });

test('中英文运维命令必须逐段明确，不能吞掉前置或后置研发需求', () => {
  for (const text of [ops, 'git push', 'git push origin main', 'merge PR', 'MERGE PR #42', '重启核心', '发版',
    '请提交代码并推送，然后合并 PR，重新部署到生产环境。', '提交、推送并创建 PR', '打包、部署',
    '重启核心并检查健康状态', '打包发版', '把现有修改提交并发 PR', '创建 PR 后重新部署',
    'git push origin feature/foo', 'Please push the changes, merge the PR and redeploy.',
    'commit and push, merge PR #17, then redeploy', 'pnpm app:deploy', 'pnpm release patch --push',
    'git add . && git commit -m "fix login" && git push', 'gh pr merge 17 --squash', 'build and deploy']) {
    assert.deepEqual(classifyTaskKind(text), {
      taskKind: 'ops_git_deploy', isExplicitOpsCommand: true, isPureQuestion: false, isMicroEdit: false,
    }, text);
  }
  for (const [text, expected] of [
    ['重构数据库迁移逻辑并提交 PR', 'refactor'], ['新增查询接口，提交推送 PR', 'feature'],
    ['重启核心后修复登录故障', 'debug'], ['git push fails, please investigate', 'debug'],
    ['git push after fixing the build', 'debug'], ['git push origin main followed by implementing caching', 'feature'],
    ['Implement caching and merge PR', 'feature'], ['git push && refactor the executor', 'refactor'],
    ['add a login form and deploy', 'feature'], ['build a feature and push', 'feature'],
    ['能帮我修复这个 bug 并部署吗？', 'debug'], ['为什么会崩溃？请修复后发版', 'debug'],
    ['请改一个按钮颜色，顺便修复登录超时', 'debug'], ['为什么要这样做？给我把代码重构了', 'refactor'],
    ['修改按钮文案并新增缓存', 'feature'],
    ['修改部署逻辑并发布', 'feature'], ['继续上面的事情', 'unknown'],
  ]) {
    const result = classifyTaskKind(text);
    assert.equal(result.isExplicitOpsCommand, false, text);
    assert.equal(result.taskKind, expected, text);
    assert.notEqual(turn(text).tier, 'L0', text);
  }
});

test('纯问答和局部微调直通；高风险、跨模块与返工不能被微调先验压低', () => {
  for (const text of ['当前进度如何？', '为什么 git push 失败？', '怎么实现鉴权？', '解释一下数据库迁移', 'How do I deploy?', 'What changed?',
    '这个功能是怎么实现的？', '部署完成了吗', '还有哪些风险', '请问如何修复故障？', 'please explain the login bug']) {
    assert.equal(classifyTaskKind(text).isPureQuestion, true, text);
    assert.equal(turn(text, { policy: full }).tier, 'L0', text);
  }
  for (const text of ['把按钮文案改成确认', '修复一个错别字', '调整一下样式', '新增一行注释', 'Fix a typo', 'change button color']) {
    const decision = turn(text, { changedFiles: ['src/ui.ts'] });
    assert.equal(decision.features.isMicroEdit, true, text);
    assert.equal(decision.tier, 'L0', text);
  }
  assert.equal(turn('微调文案', { changedFiles: ['src/a.ts', 'src/b.ts'] }).features.isMicroEdit, false);
  assert.equal(turn('修改一行注释', { changedFiles: ['src/db.ts'] }).tier, 'L2');
  assert.equal(turn('修正按钮文案', { reworkCount: 2 }).tier, 'L2');
  assert.equal(turn('修改文案', { policy: full }).tier, 'L3');
  assert.equal(turn('修改文案', { changedFiles: ['ui/a.ts', 'server/b.ts'] }).tier, 'L2');
});

test('特征只记录类别和数量；单模块、跨模块、高风险、架构拆分分级', () => {
  const files = ['src/db.ts', 'migrations/001.sql', 'core/auth.ts', 'core/permission.ts',
    'core/delegation-safety.ts', 'core/lock.ts', 'core/local-executor.ts', 'core/state-machine.ts'];
  const features = extractTurnRoutingFeatures({ text: '实现新功能', changedFiles: [...files, { path: './src/db.ts' }],
    explicitNamedAgent: true, hasActiveUnfinishedLifecycle: true });
  assert.equal(features.changedFilesCount, files.length);
  assert.equal(features.moduleCount, 3);
  assert.equal(features.explicitNamedAgent && features.hasActiveUnfinishedLifecycle, true);
  assert.deepEqual(features.touchedHighRiskAreas, ['db_migration', 'auth_security', 'concurrency', 'executor', 'state_machine']);
  assert.doesNotMatch(JSON.stringify(features), /001.sql|实现新功能/);
  for (const path of files) assert.equal(turn('增加校验', { changedFiles: [path] }).tier, 'L2', path);
  for (const path of ['src/clock.ts', 'src/author.ts', 'pnpm-lock.yaml', 'package-lock.json']) {
    assert.equal(turn('增加校验', { changedFiles: [path] }).tier, 'L1', path);
  }
  assert.equal(turn('修改列表分页').tier, 'L1');
  assert.equal(turn('排查列表滚动失败', { reworkCount: 1 }).tier, 'L1');
  assert.equal(turn('排查列表滚动失败', { reworkCount: 2 }).tier, 'L2');
  for (const text of ['实现跨模块缓存', '修复并发竞态', '重构数据库迁移逻辑并提交 PR', '调整鉴权流程']) {
    assert.equal(turn(text).tier, 'L2', text);
  }
  for (const text of ['重新设计整个系统架构', '跨子系统重构并拆解多个子任务', '将系统拆分为三个子系统', 'large-scale architecture redesign']) {
    assert.equal(turn(text).tier, 'L3', text);
  }
  assert.equal(turn('增加校验', { changedFiles: ['lib/a.ts'], weights: { highRiskPathPatterns: ['lib/**'] } }).tier, 'L2');
  assert.equal(turn('修改鉴权', { adaptiveRoutingEnabled: false }).tier, 'L1');
  assert.equal(turn(ops, { policy: full, adaptiveRoutingEnabled: false }).tier, 'L3');
});

test('真实回归：standard 和 full_cycle 均走 L0，覆盖历史指令并裁掉方案、委派工具', () => {
  for (const policy of [standard, full, normalizeCollaborationPolicy({ ...standard, lifecycleMode: 'full_cycle' })]) {
    for (const lifecycle of [undefined, null, { phase: 'delivered' }, { phase: 'analyze' }]) {
      const result = turn(ops, { policy, lifecycle, changedFiles: ['src/db.ts', 'core/auth.ts'], reworkCount: 3 });
      assert.equal(result.tier, 'L0');
      assert.equal(result.fastPathExempt, true);
      assert.equal(result.exposeLifecycleTools, false);
      assert.equal(result.exposeDelegateTools, false);
      assert.deepEqual(filterCollabToolsForTier(COLLAB_MCP_TOOLS, result.tier).map(t => t.name), ['collab_agents', 'collab_status', 'collab_decide']);
      const stamp = buildTurnRoutingStamp(result);
      assert.match(stamp, /L0.*禁止委派.*禁止提交.*方案/);
      assert.match(stamp, /安全红线.*不得自动推送/);
      assert.match(stamp, /Git、PR/);
    }
  }
  for (const lifecycle of [{ phase: 'analyze', plan: { approvalStatus: 'pending_user' } },
    { phase: 'analyze', plan: { subtasks: [{ status: 'in_progress' }] } },
    { phase: 'awaiting_plan_approval' }, { phase: 'execute' }, { phase: 'verify' }]) {
    const result = turn(ops, { policy: full, lifecycle });
    assert.equal(result.tier, 'L3');
    assert.equal(result.fastPathExempt, false);
    assert.equal(result.exposeLifecycleTools, true);
  }
});

test('显式点名、单轮锁和手工策略下限不受 tier_cap 影响', () => {
  const rules = [bounds('cap', 'tier_cap', 'L0', { status: 'pinned', taskKinds: ['*'] })];
  assert.equal(turn('新增功能', { rules }).tier, 'L0');
  const named = turn(ops, { explicitNamedAgent: true, rules });
  assert.equal(named.tier, 'L1');
  assert.equal(named.exposeDelegateTools, true);
  assert.equal(named.fastPathExempt, false);
  assert.equal(turn('修改鉴权', { explicitNamedAgent: true, rules }).tier, 'L2');
  for (const strategy of ['verify', 'dual_review']) {
    const policy = { ...standard, strategy, strategyScope: 'turn' };
    assert.equal(turn('更新文案', { policy, rules }).tier, 'L2');
    assert.equal(turn('git push', { policy, rules }).tier, 'L2');
    assert.equal(turn('大型架构重构', { policy, rules }).tier, 'L3');
  }
  assert.equal(turn('新增功能', { policy: { ...full, lifecycleScope: 'turn' }, rules }).tier, 'L3');
  for (const tier of ['L1', 'L2']) {
    const names = filterCollabToolsForTier(COLLAB_MCP_TOOLS, tier).map(t => t.name);
    assert.deepEqual(names, ['collab_agents', 'collab_delegate', 'collab_continue', 'collab_status', 'collab_decide', 'collab_receipt']);
    assert.deepEqual(filterCollabToolsForTier(COLLAB_MCP_TOOLS, 'L0', { explicitNamedAgent: true }).map(t => t.name), names);
  }
  assert.deepEqual(filterCollabToolsForTier(COLLAB_MCP_TOOLS, 'L3'), COLLAB_MCP_TOOLS);
  assert.deepEqual(filterCollabToolsForTier(['collab_plan', 'local_tool'], 'L0'), ['local_tool']);
});

test('规则按 pinned、项目、全局、置信度排序，匹配路径边界并限制召回预算', () => {
  const project = { scope: 'project', projectId: 'p' };
  const rules = Object.freeze([
    rule('global'), rule('weak', { confidence: 0.549 }), rule('deleted', { status: 'deleted' }),
    rule('old', { status: 'deprecated' }), rule('elsewhere', { ...project, projectId: 'q' }),
    rule('wrong-kind', { taskKinds: ['debug'] }), rule('wrong-dir', { pathPatterns: ['src/ab'] }),
    rule('one-level', { pathPatterns: ['src/*.ts'] }), rule('priority', { status: 'pinned', confidence: 0.55 }),
    rule('higher', { confidence: 0.99 }), rule('prefix', { ...project, pathPatterns: ['src/abc/'], confidence: 0.6 }),
    rule('glob', { ...project, pathPatterns: ['src/**/file*.ts'] }), rule('extra', { taskKinds: ['*'], confidence: 0.6 }),
  ]);
  const input = { taskKind: 'feature', projectId: 'p', changedFiles: ['.\\src\\abc\\file1.ts'] };
  assert.deepEqual(matchBrainRules(rules, input).map(r => r.id), ['priority', 'glob', 'prefix', 'higher', 'global']);
  // 用户 pinned 规则（priority）免疫可学习阈值 ruleConfidenceFloor 压制；非 pinned 低于 0.95 的均被过滤
  assert.deepEqual(matchBrainRules(rules, { ...input, projectId: undefined, weights: { ruleConfidenceFloor: 0.95 } })
    .map(r => r.id), ['priority', 'higher']);
  assert.equal(matchBrainRules([rule('glob', { pathPatterns: ['src/**/file*.ts'] })],
    { ...input, changedFiles: ['src/file.ts'] }).length, 1);
  const long = Array.from({ length: 7 }, (_, i) => rule('long' + i, { summary: '评'.repeat(400) }));
  assert.equal(matchBrainRules(long, input).length, 3);
  assert.equal(matchBrainRules(long, { ...input, weights: { maxRuleChars: 800 } }).length, 2);
  assert.equal(matchBrainRules(rules, { ...input, weights: { maxRules: 1 } }).length, 1);
  assert.equal(DEFAULT_ROUTER_WEIGHTS.maxRules, 5);
  assert.ok(BUILTIN_SEED_RULES.every(r => r.source === 'seed'));
  assert.ok(Object.isFrozen(BUILTIN_SEED_RULES) && BUILTIN_SEED_RULES.every(r => Object.isFrozen(r.actionPayload)));
});

test('规则冲突按优先级收紧区间，路由建议只重排，提示章只注入命中的建议', () => {
  const rules = [
    bounds('floor', 'tier_floor', 'L2', { scope: 'project', projectId: 'p' }),
    bounds('cap', 'tier_cap', 'L0'),
    rule('prefer', { actionKind: 'prefer_route', actionPayload: { engine: 'codex', model: 'a' } }),
    rule('avoid', { actionKind: 'avoid_route', actionPayload: { routeId: 'r2' } }),
    rule('hint', { actionPayload: { hint: '重点检查恢复路径' } }),
  ];
  const result = turn('实现缓存', { projectId: 'p', rules });
  assert.equal(result.tier, 'L2');
  assert.deepEqual(result.appliedRuleIds, ['floor', 'prefer', 'avoid', 'hint']);
  assert.deepEqual(result.preferredRoutes, [{ engine: 'codex', model: 'a' }]);
  assert.deepEqual(result.avoidedRoutes, ['r2']);
  assert.match(buildTurnRoutingStamp(result), /重点检查恢复路径/);
  assert.doesNotMatch(buildTurnRoutingStamp(result), /cap/);
  const pinned = [{ ...rules[1], status: 'pinned' }, rules[0]];
  assert.equal(turn('实现缓存', { projectId: 'p', rules: pinned }).tier, 'L0');
  const candidates = [{ id: 'r2', engine: 'claude', model: 'b' }, { id: 'r1', engine: 'codex', model: 'a' }];
  assert.deepEqual(rankRoutesWithBrainStats(candidates, [], result).map(r => r.id), ['r1', 'r2']);
  const conflict = turn('实现缓存', { rules: [
    rules[3], rule('pin', { actionKind: 'prefer_route', actionPayload: { routeId: 'r2' }, status: 'pinned' }),
  ] });
  assert.deepEqual(conflict.appliedRuleIds, ['pin']);
  assert.deepEqual(conflict.avoidedRoutes, []);
  assert.deepEqual(conflict.preferredRoutes, ['r2']);
});

test('EWMA 仅按同一键更新；健康成功解除冷却；显式取消不污染可靠性', () => {
  assert.equal(buildRouteStatKey('project', 'p', 'feature', 'codex', 'a', 'acct'), 'project|p|feature|codex|a|acct');
  assert.equal(buildRouteStatKey('global', undefined, undefined, 'codex', 'a'), 'global||*|codex|a|');
  assert.notEqual(buildRouteStatKey('global', '', '*', 'a|b', 'c'), buildRouteStatKey('global', '', '*', 'a', 'b|c'));
  const prev = Object.freeze(updateRouteStatEwma({ ...statInput, success: true, hit: true, latencyMs: 1000 }));
  const next = updateRouteStatEwma({ ...statInput, previous: prev, hit: false, success: false, latencyMs: 2000 });
  assert.equal(next.sampleCount, 2);
  assert.equal(next.ewmaHitRate, prev.ewmaHitRate * 0.75);
  assert.equal(next.ewmaReliability, 0.75);
  assert.equal(next.ewmaLatencyMs, 1250);
  assert.equal(updateRouteStatEwma({ ...statInput, previous: next, accountId: 'different', success: true }).sampleCount, 1);
  assert.deepEqual(updateRouteStatEwma({ ...statInput, previous: next, userCancelled: true, success: false }), next);
  let previous;
  for (const [i, minutes] of [15, 45, 120, 120].entries()) {
    previous = updateRouteStatEwma({ ...statInput, previous, authBlocked: true });
    assert.equal(previous.authBlockStreak, i + 1);
    assert.equal(Date.parse(previous.cooldownUntil) - nowMs, minutes * 60_000);
  }
  const recovered = updateRouteStatEwma({ ...statInput, previous, success: true });
  assert.equal(recovered.authBlockStreak, 0);
  assert.equal(recovered.cooldownUntil, undefined);
  const quota = updateRouteStatEwma({ ...statInput, previous: recovered, quotaBlocked: true });
  assert.equal(Date.parse(quota.cooldownUntil) - nowMs, 10 * 60_000);
});

test('画像按项目和账号隔离，冷却优先于偏好，过期后恢复；不删除或改写授权候选', () => {
  const routes = Object.freeze(['low', 'high', 'cold', 'other'].map(id => Object.freeze({
    id, agentId: 'c', engine: 'codex', model: 'a', accountId: id,
  })));
  const stat = updateRouteStatEwma({ ...statInput, success: true, hit: true });
  const stats = [
    { ...stat, accountId: 'low', ewmaHitRate: 0.2, ewmaReliability: 0.5, sampleCount: 5 },
    { ...stat, accountId: 'high', ewmaHitRate: 0.9, sampleCount: 20 },
    updateRouteStatEwma({ ...statInput, accountId: 'cold', model: 'b', authBlocked: true }),
    updateRouteStatEwma({ ...statInput, accountId: 'other', projectId: 'q', authBlocked: true }),
  ];
  const opts = { projectId: 'p', taskKind: 'feature', preferredRoutes: ['cold'], nowMs };
  const sorted = rankRoutesWithBrainStats(routes, stats, opts);
  assert.deepEqual(sorted.map(r => r.id), ['high', 'other', 'low', 'cold']);
  // 样本不足最小门槛（默认 3）时不因单次样本改写用户上游首选排序
  const lowSampleStats = [{ ...stat, accountId: 'low', ewmaHitRate: 0.2, ewmaReliability: 0.5, sampleCount: 1 }];
  assert.deepEqual(rankRoutesWithBrainStats(routes, lowSampleStats, { projectId: 'p', taskKind: 'feature', nowMs }).map(r => r.id),
    ['low', 'high', 'cold', 'other']);
  assert.equal(sorted[0], routes[1]);
  assert.equal(rankRoutesWithBrainStats(routes, stats, { ...opts, nowMs: nowMs + 15 * 60_000 })[0], routes[2]);
  assert.deepEqual(rankRoutesWithBrainStats(routes, [], opts).map(r => r.id), ['cold', 'low', 'high', 'other']);
  assert.equal(turn('新增输入框', { projectId: 'p', routeStats: stats, nowMs }).tier, 'L2');
  assert.equal(turn('新增输入框', { projectId: 'q', routeStats: stats, nowMs }).tier, 'L1');
});

test('短认证拦截归为 auth；正文提及、正常工具步骤、长时审查均不得误报', () => {
  for (const text of ['Verification Required', '⚠ Verification Required', '⚠️ Verification Required',
    'Sign in required', 'Verify you are human', 'CAPTCHA', '请先完成账号验证', 'Account suspended',
    'Verification Required. Please sign in to continue.']) {
    const result = detectSoftAuthVerificationBlock(text, { durationMs: 2000 });
    assert.equal(result.matched, true, text);
    assert.equal(result.code, 'auth_verification_required');
    assert.ok(result.reason);
  }
  for (const text of [undefined, '', '验证已通过', '测试覆盖了 Verification Required 和 CAPTCHA。',
    'Verification Required: add an error handling test.', '审查通过。'.repeat(100) + 'Verification Required']) {
    assert.deepEqual(detectSoftAuthVerificationBlock(text), { matched: false });
  }
  for (const opts of [{ hasToolSteps: true }, { toolStepCount: 1 }, { steps: [{ kind: 'read' }] }, { durationMs: 90_000 }]) {
    assert.equal(detectSoftAuthVerificationBlock('Verification Required', opts).matched, false);
  }
});

test('自然纠偏区分协作频率与引擎偏好，摘录先脱敏再截断', () => {
  for (const text of ['这种简单命令别找其他 agent', '太慢了直接做', '下次不要再委派了', '不用再拉 Agent', '不需要协作', "Don't delegate this"]) {
    assert.equal(detectNaturalLanguageCorrection(text)?.kind, 'less_collab', text);
  }
  for (const text of ['以后改数据库记得叫 Codex 查一下', '以后需要独立复核', '下次记得补派校验', '下次多找个 Agent']) {
    assert.equal(detectNaturalLanguageCorrection(text)?.kind, 'more_collab', text);
  }
  for (const text of ['优先用 Claude', '不要再用 Codex 复核', 'avoid Antigravity']) {
    assert.equal(detectNaturalLanguageCorrection(text)?.kind, 'route_preference', text);
  }
  for (const text of ['请查看当前版本', '请实现自主协作 v5', '请检查一下接口', '是否需要独立复核？']) {
    assert.equal(detectNaturalLanguageCorrection(text), undefined, text);
  }
  const { excerpt } = detectNaturalLanguageCorrection('太慢了直接做 token=dummyValue /Users/test/project a@example.test https://example.test/key ' + '好'.repeat(300));
  assert.doesNotMatch(excerpt, /dummyValue|Users|example\.test/);
  assert.ok(excerpt.length <= 180 && excerpt.includes('太慢了'));
  assert.equal(detectNaturalLanguageCorrection('这是一段日志。' + '文本'.repeat(150) + '。别再委派了！').excerpt, '别再委派了');
});

test('双边奖励：有采纳的 TP、无发现但有价值的 TN、取消与采纳并存的 mixed', () => {
  const high = { routedTier: 'L2', delegationsCount: 1, readonlyReview: true, totalDelegationMs: 500_000 };
  const tp = attributeCollaborationEpisode({ ...high, adoptedFindingsCount: 2 });
  assert.equal(tp.label, 'tp');
  assert.ok(tp.reward >= 1 && tp.reward <= 1.5);
  for (const routedTier of ['L2', 'L3']) {
    const tn = attributeCollaborationEpisode({ ...high, routedTier });
    assert.equal(tn.label, 'tn');
    assert.equal(tn.reward, 0.2);
  }
  assert.equal(attributeCollaborationEpisode({ ...high, readonlyReview: false }).label, 'neutral');
  assert.equal(attributeCollaborationEpisode({ ...high, rejectedFindingsCount: 1 }).label, 'neutral');
  assert.equal(attributeCollaborationEpisode({ ...high, adoptedFindingsCount: 1, cancelledOrWaivedCount: 1 }).label, 'mixed');
  assert.equal(attributeCollaborationEpisode({ ...high, adoptedFindingsCount: 1, correction: 'less_collab' }).label, 'mixed');
  assert.equal(attributeCollaborationEpisode({ routedTier: 'L0' }).label, 'neutral');
});

test('FP 罚过度协作，FN 同样罚偷懒漏协', () => {
  for (const input of [
    { routedTier: 'L0', delegationsCount: 1 }, { routedTier: 'L1', taskKind: 'micro_edit', delegationsCount: 1 },
    { routedTier: 'L1', delegationsCount: 1, totalDelegationMs: 180_000 },
    { routedTier: 'L3', taskKind: 'ops_git_deploy', delegationsCount: 2, totalDelegationMs: 240_000 },
    { routedTier: 'L3', cancelledOrWaivedCount: 1 },
    { routedTier: 'L2', correction: detectNaturalLanguageCorrection('太慢了直接做') },
  ]) {
    const result = attributeCollaborationEpisode(input);
    assert.equal(result.label, 'fp');
    assert.ok(result.reward >= -1.5 && result.reward <= -0.8);
  }
  for (const signal of [{ manualDispatchCount: 1 }, { delegationsCount: 1, manualDispatchCount: 1 },
    { reworkRounds: 2 }, { correction: 'more_collab' }]) {
    const result = attributeCollaborationEpisode({ routedTier: 'L1', delegationsCount: 0, ...signal });
    assert.equal(result.label, 'fn');
    assert.ok(result.reward >= -1.3 && result.reward <= -0.9);
  }
});

const sample = (outcomeLabel, n, extra = {}) => ({
  text: '新增列表分页', outcomeLabel, changedFiles: Array.from({ length: n }, (_, i) => 'ui/file' + i + '.ts'), ...extra,
});
const copies = (n, value) => Array.from({ length: n }, () => Object.freeze(value));

test('仅凭已落库的脱敏特征也能回放，无需保存原始对话或文件名', () => {
  const samples = [sample('tp', 7), sample('fp', 5)];
  const saved = samples.map(s => ({ features: Object.freeze(extractTurnRoutingFeatures(s)), outcomeLabel: s.outcomeLabel }));
  const config = { candidateWeights: { l2FileThreshold: 6 }, minLabeledSamples: 2 };
  const fromText = evaluateRouterMutationOffline({ ...config, samples });
  assert.equal(fromText.passed, true);
  assert.deepEqual(evaluateRouterMutationOffline({ ...config, samples: saved }), fromText);
  const withOverride = evaluateRouterMutationOffline({ ...config, samples: saved.map(s => ({ ...s, policy: full })) });
  assert.equal(withOverride.candidate.fpRate, 1);
  assert.equal(withOverride.passed, false);
});

test('离线评分必须真正回放：减少 FP 但损伤 TP 的退化变异必拒，保住 TP 方能通过', () => {
  const samples = Object.freeze([...copies(15, sample('tp', 7)), ...copies(15, sample('fp', 5))]);
  const bad = evaluateRouterMutationOffline({ samples, candidateWeights: { l2FileThreshold: 8 } });
  assert.equal(bad.fpRelativeReduction, 1);
  assert.equal(bad.baseline.tpRecall, 1);
  assert.equal(bad.candidate.tpRecall, 0);
  assert.equal(bad.passed, false);
  assert.match(bad.reasons.join(' '), /TP/);
  const good = evaluateRouterMutationOffline({ samples, candidateWeights: { l2FileThreshold: 6 } });
  assert.equal(good.tpRecallDelta, 0);
  assert.equal(good.fpRelativeReduction, 1);
  assert.ok(good.utilityDelta > 0);
  assert.equal(good.passed, true);
  assert.equal(evaluateRouterMutationOffline({ samples, candidateWeights: {} }).passed, false);
  const tooFew = evaluateRouterMutationOffline({ samples: [sample('tp', 7), sample('fp', 5),
    ...copies(40, sample('neutral', 7)), sample('mixed', 3), sample('tn', 6)], candidateWeights: { l2FileThreshold: 6 } });
  assert.equal(tooFew.labeledSamples, 2);
  assert.equal(tooFew.passed, false);
  assert.equal(evaluateRouterMutationOffline({ samples: copies(30, sample('fp', 5)), candidateWeights: { l2FileThreshold: 6 } }).passed, false);
});

test('回放门槛：恰好损失 2 个百分点且 FP 降低 15% 可过；补救 FN 也可独立提高效用', () => {
  const samples = [...copies(49, sample('tp', 6)), sample('tp', 5), ...copies(17, sample('fp', 6)), ...copies(3, sample('fp', 5))];
  const report = evaluateRouterMutationOffline({ samples, candidateWeights: { l2FileThreshold: 6 } });
  assert.equal(report.candidate.tpRecall, 0.98);
  assert.equal(report.candidate.fpRate, 0.85);
  assert.ok(report.utilityDelta < 0.05);
  assert.equal(report.passed, true);
  const utilityOnly = evaluateRouterMutationOffline({
    samples: [sample('tp', 8), sample('fn', 4)], minLabeledSamples: 2, candidateWeights: { l2FileThreshold: 4 },
  });
  assert.equal(utilityOnly.fpRelativeReduction, 0);
  assert.equal(utilityOnly.passed, true);
  const fixed = evaluateRouterMutationOffline({
    samples: [sample('tp', 5), sample('fp', 5)], minLabeledSamples: 2,
    candidateWeights: { l2FileThreshold: 6 }, rules: [bounds('keep', 'tier_floor', 'L2')],
  });
  assert.equal(fixed.candidate.tpRecall, 1);
  assert.equal(fixed.candidate.fpRate, 1);
  assert.equal(fixed.passed, false);
});

test('FP 门槛按相对降幅：从 20% 降至 17% 即达标，基线非默认时保留未变更权重', () => {
  const samples = [sample('tp', 8), ...copies(80, sample('fp', 5)), ...copies(3, sample('fp', 6)), ...copies(17, sample('fp', 7))];
  const input = { samples, baselineWeights: { l2FileThreshold: 6 } };
  const result = evaluateRouterMutationOffline({ ...input, candidateWeights: { l2FileThreshold: 7 } });
  assert.equal(result.baseline.fpRate, 0.2);
  assert.equal(result.candidate.fpRate, 0.17);
  assert.ok(result.utilityDelta < 0.05);
  assert.equal(result.passed, true);
  const noOp = evaluateRouterMutationOffline({ ...input, candidateWeights: { reworkThreshold: 3 } });
  assert.deepEqual(noOp.baseline, noOp.candidate);
  assert.equal(noOp.passed, false);
});

test('Canary: 满 3 条才检查反弹，严格超过 +0.15 即回滚；满额同时异常时回滚优先', () => {
  const base = { canarySamples: 2, canaryBudget: 10, baselineCancelRate: 0.25, canaryCancelRate: 0.8,
    baselineManualDispatchRate: 0.1, canaryManualDispatchRate: 0.1 };
  const early = evaluateCanaryHealth(base);
  assert.equal(early.shouldRollback || early.shouldPromote, false);
  assert.equal(evaluateCanaryHealth({ ...base, canaryBudget: 2 }).shouldPromote, false);
  assert.equal(evaluateCanaryHealth({ ...base, canarySamples: 3 }).shouldRollback, true);
  const rollback = evaluateCanaryHealth({ ...base, canarySamples: 10, canaryCancelRate: 0, canaryManualDispatchRate: 0.26 });
  assert.equal(rollback.shouldRollback, true);
  assert.equal(rollback.shouldPromote, false);
  const healthy = evaluateCanaryHealth({ ...base, canarySamples: 10, canaryCancelRate: 0.4, canaryManualDispatchRate: 0.25 });
  assert.equal(healthy.shouldRollback, false);
  assert.equal(healthy.shouldPromote, true);
});
