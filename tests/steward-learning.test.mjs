import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';
import { StewardLearningService } from '../src/task-center/steward/learning.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { stewardFixture } from './helpers/steward.mjs';

test('ST-13 历史学习：先提议后否决再仅对项目乙生效、跨项目隔离、与 Dream 独立、不可当派发授权', async t => {
  const f = stewardFixture(t);
  const base = await f.listen();

  // 启用管家并授权甲(armil)与乙(relay)可读
  const s1 = await f.request('/steward/settings', { version: 1, enabled: true, projectIds: ['armil', 'relay'] });
  assert.equal(s1.status, 200);

  // 健康检查暴露能力位（本机管理员可见，手机令牌不可见）
  const health = await fetch(`${base}/api/v1/health`).then(r => r.json());
  assert.equal(health.capabilities.stewardLearning, true);

  // 启用历史学习（独立配置，不影响 Dream Mode）
  const initState = (await f.request('/steward/learning')).body;
  assert.equal(initState.dreamIndependent, true);
  assert.equal(initState.config.enabled, false);
  const patchedCfg = await f.request('/steward/learning/config', {
    version: initState.config.version,
    enabled: true,
    projectIds: ['armil', 'relay'],
    dailyItemBudget: 20,
    dailyCharBudget: 20000,
  });
  assert.equal(patchedCfg.status, 200);
  assert.equal(patchedCfg.body.enabled, true);

  // 确认协作大脑 Dream 默认并未被顺带开启
  const brainRow = f.db.prepare('SELECT dream_enabled FROM collab_brain_settings WHERE id = 1').get();
  assert.ok(!brainRow || Number(brainRow.dream_enabled) === 0);

  // 剧本：「先提议、后否决、后来只对项目乙生效」
  const proposed = await f.post('/steward/learning/ingest', {
    projectId: 'relay',
    sourceKind: 'session',
    sourceId: 'sess-hist-1',
    sourceVersion: 'v1',
    sourceLabel: '早期讨论第 1 轮',
    sourceExcerpt: '有人提议：所有重启后的审批一律自动忽略。',
    topicKey: 'approval-restart-policy',
    status: 'proposed',
    title: '重启后忽略审批提议',
    summary: '早期提议：重启后直接丢弃所有旧审批。',
  });
  assert.equal(proposed.status, 201);
  const propId = proposed.body.item.id;

  // 否决该提议
  const rejected = await f.request(`/steward/learning/items/${encodeURIComponent(propId)}`, { action: 'reject' });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'rejected');

  // 后来只对项目乙(relay)生效的最终决定
  const confirmed = await f.post('/steward/learning/ingest', {
    projectId: 'relay',
    sourceKind: 'feedback',
    sourceId: 'fb-relay-2',
    sourceVersion: 'v2',
    sourceLabel: '项目乙审批复盘',
    sourceExcerpt: '项目乙明确拍板：答过的审批不再重复问，未答的必须保留。',
    topicKey: 'approval-restart-policy',
    status: 'confirmed',
    title: '项目乙审批去重决定',
    summary: '项目乙重启后答过的审批不再重复弹出，未答的审批必须保留等待处理。',
  });
  assert.equal(confirmed.status, 201);

  // 在项目乙召回：指回有效依据，排除已否决提议，带来源版本与原文片段，且绝不可作派发授权
  const recallB1 = await f.post('/steward/learning/recall', {
    projectId: 'relay',
    query: '重启后 审批 重复 怎么处理',
    includeRawExcerpt: true,
  });
  assert.equal(recallB1.status, 200);
  assert.equal(recallB1.body.canAuthorizeDispatch, false);
  assert.equal(recallB1.body.cacheHit, false);
  assert.equal(recallB1.body.effective.length, 1);
  assert.equal(recallB1.body.effective[0].title, '项目乙审批去重决定');
  assert.equal(recallB1.body.citations[0].sourceVersion, 'v2');
  assert.match(recallB1.body.citations[0].excerpt, /答过的审批不再重复问/);
  assert.ok(recallB1.body.rejectedOrSupersededCount >= 1);

  // 二次相同召回命中派生缓存
  const recallB2 = await f.post('/steward/learning/recall', {
    projectId: 'relay',
    query: '重启后 审批 重复 怎么处理',
    includeRawExcerpt: true,
  });
  assert.equal(recallB2.body.cacheHit, true);

  // 在项目甲召回：绝不把项目乙的决定给项目甲！
  const recallA = await f.post('/steward/learning/recall', {
    projectId: 'armil',
    query: '重启后 审批 重复 怎么处理',
  });
  assert.equal(recallA.status, 200);
  assert.equal(recallA.body.effective.length, 0);

  // 纠正后缓存立即可见且不再返回旧摘要
  const corrected = await f.request(`/steward/learning/items/${encodeURIComponent(confirmed.body.item.id)}`, {
    action: 'correct',
    summary: '项目乙最新约定：已答审批永久静默，未答审批按优先级保留。',
  });
  assert.equal(corrected.status, 200);
  const recallB3 = await f.post('/steward/learning/recall', {
    projectId: 'relay',
    query: '重启后 审批',
  });
  assert.equal(recallB3.body.cacheHit, false);
  assert.match(recallB3.body.effective[0].summary, /已答审批永久静默/);

  // 遗忘条目并验证防复活：重复导入相同内容被墓碑拦截
  const forgot = await f.request(`/steward/learning/items/${encodeURIComponent(confirmed.body.item.id)}`, undefined, f.admin, 'DELETE');
  assert.equal(forgot.status, 200);
  assert.equal(forgot.body.deleted, true);
  assert.equal(forgot.body.tombstoned, true);

  const recallAfterForget = await f.post('/steward/learning/recall', {
    projectId: 'relay',
    query: '重启后 审批',
  });
  assert.equal(recallAfterForget.body.cacheHit, false);
  assert.equal(recallAfterForget.body.effective.length, 0);

  const resurrect = await f.post('/steward/learning/ingest', {
    projectId: 'relay',
    sourceKind: 'feedback',
    sourceId: 'fb-relay-2',
    sourceVersion: 'v2',
    sourceLabel: '项目乙审批复盘',
    topicKey: 'approval-restart-policy',
    status: 'confirmed',
    title: '项目乙审批去重决定',
    summary: '项目乙最新约定：已答审批永久静默，未答审批按优先级保留。',
  });
  assert.equal(resurrect.body.outcome, 'skipped_tombstoned');

  // 按来源批量遗忘 + 墓碑防复活
  const docIngest = await f.post('/steward/learning/ingest', {
    projectId: 'relay',
    sourceKind: 'doc',
    sourceId: 'docs/arch.md',
    sourceVersion: 'sha-1',
    sourceLabel: '架构文档',
    topicKey: 'db-boundary',
    status: 'confirmed',
    title: '数据库约束',
    summary: 'SQLite 迁移严格只追加。',
  });
  assert.equal(docIngest.status, 201);
  const forgetSrc = await f.post('/steward/learning/forget-source', {
    projectId: 'relay',
    sourceKind: 'doc',
    sourceId: 'docs/arch.md',
  });
  assert.equal(forgetSrc.status, 200);
  assert.equal(forgetSrc.body.deletedCount, 1);
  assert.equal(forgetSrc.body.tombstonedSource, true);

  const docResurrect = await f.post('/steward/learning/ingest', {
    projectId: 'relay',
    sourceKind: 'doc',
    sourceId: 'docs/arch.md',
    sourceVersion: 'sha-2',
    sourceLabel: '架构文档',
    topicKey: 'db-boundary',
    status: 'confirmed',
    title: '数据库约束新版',
    summary: '同一被遗忘来源再次导入也必须被拦截。',
  });
  assert.equal(docResurrect.body.outcome, 'skipped_tombstoned');

  // 取消项目乙读取授权后，项目乙学习索引、来源与游标同步清空
  const curSettings = (await f.request('/steward/settings')).body;
  await f.request('/steward/settings', { version: curSettings.version, enabled: true, projectIds: ['armil'] });
  const afterRevoke = (await f.request('/steward/learning')).body;
  assert.equal(afterRevoke.items.filter(i => i.projectId === 'relay').length, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS c FROM steward_learning_sources WHERE project_id = 'relay'").get().c, 0);

  // 已配对手机设备访问历史学习接口必须返回 403
  const challenge = f.tokens.createPairingChallenge({ scope: 'mobile' });
  const mobile = f.tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios' });
  const mobileRes = await fetch(`${base}/api/v1/steward/learning`, {
    headers: { authorization: `Bearer ${mobile.token}` },
  });
  assert.equal(mobileRes.status, 403);
});

test('ST-13 增量扫描断点续扫（模拟中途断电）与消耗预算控制', async t => {
  const f = stewardFixture(t);
  const relayDir = f.registry.getById('relay').workspaceDir;
  mkdirSync(join(relayDir, 'docs'), { recursive: true });
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(relayDir, 'docs', `note-${i}.md`), `# 设计约束 ${i}\n必须保持项目乙接口向后兼容并保留审计日志 ${i}。\n`);
  }

  const preferences = new StewardPreferences(f.store, () => f.registry.activeCockpitProjects(), canonicalizeDirectory);
  preferences.patch({ version: 1, enabled: true, projectIds: ['relay'] });
  const learning = new StewardLearningService({
    store: f.store,
    preferences,
    hostId: () => 'host-test-1',
    projects: () => f.registry.activeCockpitProjects(),
    canonicalDir: canonicalizeDirectory,
  });
  t.after(() => learning.dispose());

  const st0 = learning.getState();
  learning.patchConfig({
    version: st0.config.version,
    enabled: true,
    projectIds: ['relay'],
    dailyItemBudget: 10,
    dailyCharBudget: 50000,
  });

  // 第一次扫描在第 2 条提交后模拟断电崩溃
  let committed = 0;
  assert.throws(() => {
    learning.scanIncremental(
      { projectId: 'relay', sources: ['doc'] },
      {
        onItemCommitted: () => {
          committed += 1;
          if (committed === 2) throw new Error('SIMULATED_POWER_LOSS');
        },
      },
    );
  }, /SIMULATED_POWER_LOSS/);

  const midState = learning.getState({ projectId: 'relay' });
  assert.equal(midState.items.length, 2);
  const docCursor1 = midState.cursors.find(c => c.sourceKind === 'doc');
  assert.ok(docCursor1 && docCursor1.itemsProcessed === 2);

  // 恢复后继续扫描：从上次游标处继续处理余下 3 篇，不重读已处理的 2 篇
  const resumed = learning.scanIncremental({ projectId: 'relay', sources: ['doc'] });
  assert.equal(resumed.added, 3);
  assert.equal(resumed.items.length, 3);
  const finalState = learning.getState({ projectId: 'relay' });
  assert.equal(finalState.items.length, 5);
  assert.equal(finalState.todayUsage.itemsScanned, 5);

  // 再次无变化扫描：零新增、零重读
  const noopScan = learning.scanIncremental({ projectId: 'relay', sources: ['doc'] });
  assert.equal(noopScan.added, 0);
  assert.equal(noopScan.updated, 0);
  assert.equal(noopScan.items.length, 0);
});
