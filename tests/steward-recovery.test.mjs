import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { HostIdentityService } from '../src/task-center/host-identity.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { StewardAttentionService } from '../src/task-center/steward/attention.ts';
import { approvalDedupKey } from '../src/task-center/steward/attention-key.ts';

test('ST-11 事件游标大脉冲分批追平、pruneEvents 缺口恢复、备份回滚倒退与零自激循环（B3 / B4）', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-rec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const hostIdentity = new HostIdentityService({ db });
  hostIdentity.ensure();

  const projects = [{ id: 'proj-b', name: '项目乙', workspaceDir: dir }];
  const prefs = new StewardPreferences(store, () => projects, d => d);
  prefs.patch({ version: prefs.read().version, enabled: true, projectIds: ['proj-b'], manageProjectIds: ['proj-b'] });

  const wi = store.createWorkItem({ projectId: 'proj-b', title: '乙审批会话', goal: '修审批', template: 'session' });
  const stage = store.listStageTasks(wi.id)[0];
  db.prepare("UPDATE stage_tasks SET status='claimed', attempts=1 WHERE id=?").run(stage.id);

  let approvalId = 'app-burst-1';
  const fakeExecutor = {
    sessionSnapshotForRuntime: () => ({
      state: 'running',
      approvals: [{ id: approvalId, tool: 'Bash', detail: 'pnpm test', status: 'pending' }],
      rounds: [{ number: 1, inputs: [], conclusion: '' }],
    }),
  };

  let nowMs = Date.parse('2026-12-30T11:00:00.000Z');
  let monoNs = 10_000_000_000n;
  const attention = new StewardAttentionService({
    store,
    preferences: prefs,
    projects: () => projects,
    executor: fakeExecutor,
    hostId: () => hostIdentity.getHostId(),
    now: () => nowMs,
    hrtimeNs: () => monoNs,
  });
  t.after(() => attention.dispose());

  // 启动首次对账
  const s0 = attention.reconcile({ reason: 'startup' });
  assert.equal(s0.urgentItems.length, 1);
  assert.equal(s0.urgentItems[0].dedupKey, approvalDedupKey(wi.id, 1, 'app-burst-1'));
  assert.equal(s0.metrics.modelCalls, 0);

  // 1) 注入超过单批 500 条的大脉冲（1,150 条事件），单次 reconcile 必须循环分批完整追平
  const insertEv = db.prepare('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)');
  store.runInTransaction(() => {
    for (let i = 0; i < 1150; i += 1) {
      insertEv.run('stage_task.updated', JSON.stringify({ stageTask: { id: stage.id, workItemId: wi.id } }), new Date(nowMs).toISOString());
    }
  });
  const latestAfterBurst = store.latestEventSeq();
  const s1 = attention.reconcile({ reason: 'event' });
  assert.equal(s1.lastEventSeq, latestAfterBurst);
  assert.ok(s1.metrics.batchesDrained >= 3, `应分多批排空，实际 ${s1.metrics.batchesDrained}`);
  assert.equal(s1.metrics.modelCalls, 0, '无新模型请求，绝不调用模型');

  // 2) B4 零自激：无业务变化再次对账，或只注入 steward.changed 事件，绝不追加新的 steward.changed
  const beforeSeq = store.latestEventSeq();
  const sNoop = attention.reconcile({ reason: 'event' });
  assert.equal(store.latestEventSeq(), beforeSeq, '无变化对账不得写入 steward.changed');
  assert.equal(sNoop.metrics.modelCalls, 0);

  store.recordStewardChanged('messages');
  const seqAfterMsg = store.latestEventSeq();
  const sStewardOnly = attention.reconcile({ reason: 'event' });
  assert.equal(sStewardOnly.lastEventSeq, seqAfterMsg);
  assert.equal(store.latestEventSeq(), seqAfterMsg, '消费 steward.* 后不得触发新的 steward.changed 自激');

  // 3) B3 pruneEvents 缺口自愈：把游标倒退并裁剪旧事件，触发 gapRecoveries 并从权威快照捕获新审批
  db.prepare('UPDATE steward_attention_cursor SET last_event_seq = 1 WHERE id = 1').run();
  store.pruneEvents(20);
  approvalId = 'app-after-gap';
  const sGap = attention.reconcile({ reason: 'event' });
  assert.equal(sGap.metrics.gapRecoveries, 1);
  assert.equal(sGap.lastEventSeq, store.latestEventSeq());
  assert.equal(sGap.urgentItems[0].dedupKey, approvalDedupKey(wi.id, 1, 'app-after-gap'));

  // 3b) P2-4：pruneEvents(0) 清空整张 events 表时（oldestSeq === undefined）也能触发缺口自愈
  db.prepare('UPDATE steward_attention_cursor SET last_event_seq = 1 WHERE id = 1').run();
  store.pruneEvents(0);
  const sPruneAll = attention.reconcile({ reason: 'event' });
  assert.equal(sPruneAll.metrics.gapRecoveries, 2);
  assert.equal(sPruneAll.lastEventSeq, store.latestEventSeq());

  // 4) B3 备份回滚游标超前自愈：把游标设为远大于 latestEventSeq，自动重置并追平
  db.prepare('UPDATE steward_attention_cursor SET last_event_seq = ? WHERE id = 1').run(store.latestEventSeq() + 9999);
  const sAhead = attention.reconcile({ reason: 'event' });
  assert.equal(sAhead.metrics.aheadRecoveries, 1);
  assert.equal(sAhead.lastEventSeq, store.latestEventSeq());

  // 5) 进程重启恢复幂等：用同一 DB 重建服务，游标与已见记录持久化，不丢失也不重复
  attention.dispose();
  const attention2 = new StewardAttentionService({
    store,
    preferences: prefs,
    projects: () => projects,
    executor: fakeExecutor,
    hostId: () => hostIdentity.getHostId(),
    now: () => nowMs,
    hrtimeNs: () => monoNs,
  });
  t.after(() => attention2.dispose());
  const sRestart = attention2.reconcile({ reason: 'startup' });
  assert.equal(sRestart.lastEventSeq, store.latestEventSeq());
  assert.equal(attention2.hasSeen(approvalDedupKey(wi.id, 1, 'app-after-gap'), 'steward'), true);
  assert.equal(sRestart.metrics.modelCalls, 0);
});

test('ST-11 休眠漂移、模型失败、额度耗尽诚实降级与专注乐观锁 / 主机隔离（H2）', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steward-deg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const hostIdentity = new HostIdentityService({ db });
  hostIdentity.ensure();

  const projects = [{ id: 'proj-b', name: '项目乙', workspaceDir: dir }];
  const prefs = new StewardPreferences(store, () => projects, d => d);
  prefs.patch({ version: prefs.read().version, enabled: true, projectIds: ['proj-b'], manageProjectIds: ['proj-b'] });

  let nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  let monoNs = 5_000_000_000n;
  let quotaAlert = false;

  const attention = new StewardAttentionService({
    store,
    preferences: prefs,
    projects: () => projects,
    executor: { sessionSnapshotForRuntime: () => ({ state: 'running', approvals: [], rounds: [] }) },
    hostId: () => hostIdentity.getHostId(),
    engineStatuses: () => quotaAlert
      ? [{ engine: 'claude-code', quota: { spendControlReached: true }, lastRuntimeAlert: { code: 'quota_exceeded', summary: 'Claude 今日额度已用尽' } }]
      : [{ engine: 'claude-code' }],
    now: () => nowMs,
    hrtimeNs: () => monoNs,
    sleepThresholdMs: 30_000,
  });
  t.after(() => attention.dispose());

  // 初始正常
  const okSnap = attention.reconcile({ reason: 'startup' });
  assert.equal(okSnap.healthStatus, 'ok');
  assert.ok(okSnap.lastCheckedAt);

  // 1) 模拟系统休眠：墙钟跳进 120s，但单调时钟仅进 1s -> 识别 sleep_recovered 且提供重新核对接手路径
  nowMs += 120_000;
  monoNs += 1_000_000_000n;
  const sleepSnap = attention.reconcile({ reason: 'event' });
  assert.equal(sleepSnap.healthStatus, 'sleep_recovered');
  assert.equal(sleepSnap.metrics.sleepRecoveries, 1);
  assert.equal(sleepSnap.takeoverPath.action, 'reconcile');
  assert.ok(sleepSnap.healthDetail.includes('休眠'));

  // 手动重新核对后恢复为 ok
  const clearedSnap = attention.reconcile({ reason: 'manual', force: true });
  assert.equal(clearedSnap.healthStatus, 'ok');

  // 2) 模拟已配置直连路线时最近一次模型外发失败 -> 诚实报告 model_failed 与接手路径；移除路线后自动解除
  db.prepare(`INSERT OR REPLACE INTO steward_route (id, account_id, model, daily_limit, binding, consent)
    VALUES (1, 'acc-1', 'claude-sonnet-4-6', 20, 'bind-1', 'consent-1')`).run();
  db.prepare(`INSERT INTO steward_messages (client_id, original, project_id, scope, mode, draft, state, day, created_at)
    VALUES ('m-fail-1', '请建议', 'proj-b', '[]', 'model', '{"kind":"discussion","inference":"","shared":[],"parts":[]}', 'unavailable', '2026-12-30', ?)`).run(new Date(nowMs).toISOString());
  const failSnap = attention.reconcile({ reason: 'manual', force: true });
  assert.equal(failSnap.healthStatus, 'model_failed');
  assert.equal(failSnap.takeoverPath.action, 'local_only');
  assert.ok(failSnap.lastCheckedAt);

  // 移除直连路线后不再误报残留的 model_failed
  db.exec('DELETE FROM steward_route');
  assert.equal(attention.reconcile({ reason: 'manual', force: true }).healthStatus, 'ok');
  db.prepare(`INSERT OR REPLACE INTO steward_route (id, account_id, model, daily_limit, binding, consent)
    VALUES (1, 'acc-1', 'claude-sonnet-4-6', 20, 'bind-1', 'consent-1')`).run();

  // 3) 模拟已配置路线对应的引擎额度耗尽 -> 诚实报告 quota_exhausted（高于 model_failed）
  quotaAlert = true;
  const quotaSnap = attention.reconcile({ reason: 'manual', force: true });
  assert.equal(quotaSnap.healthStatus, 'quota_exhausted');
  assert.ok(quotaSnap.healthDetail.includes('额度'));

  // 4) 专注窗口校验 hostId 与乐观锁 version（409 拒绝错主机或旧版本）
  assert.throws(
    () => attention.patchFocus({ hostId: 'wrong-host', version: quotaSnap.version, focusUntil: new Date(nowMs + 60_000).toISOString() }),
    /主机身份已切换/,
  );
  assert.throws(
    () => attention.patchFocus({ hostId: hostIdentity.getHostId(), version: quotaSnap.version + 99, focusUntil: new Date(nowMs + 60_000).toISOString() }),
    /已被其他操作更新/,
  );
  const f1 = attention.patchFocus({
    hostId: hostIdentity.getHostId(),
    version: quotaSnap.version,
    focusUntil: new Date(nowMs + 60_000).toISOString(),
    focusReason: '写文档中',
  });
  assert.equal(f1.focus.active, true);
  assert.equal(f1.version, quotaSnap.version + 1);
});
