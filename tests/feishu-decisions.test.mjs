import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { decisionCard, feishuDecisions, NOTE_FIELD } from '../src/task-center/channel.ts';
import { Notifier, notificationFor } from '../src/task-center/notifier.ts';
import { FeishuInbound } from '../src/task-center/feishu-inbound.ts';

const CHAT = 'oc_g';
const ME = { openId: 'ou_me', name: '阎浮' };

const planInput = () => ({ content: '## 问题\n需求\n## 范围\n两个任务\n## 方案\n实现\n## 验收条件\n通过', tasks: [
  { key: 'a', title: '前置', goal: '前置目标', acceptance: '前置验收', template: 'standalone-test', dependsOn: [] },
  { key: 'b', title: '后置', goal: '后置目标', acceptance: '后置验收', template: 'standalone-test', dependsOn: ['a'] },
] });

/** 数据库 + 一个工作项（方案、合并、发布门禁与越界请求各一个）+ 一版项目方案，通知都已发出 */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-decisions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const clock = { now: Date.parse('2026-10-31T08:00:00Z') };
  const store = new TaskStore(db, () => clock.now);
  // 每个门禁各在自己的工作项与阶段上：同一阶段开新门禁会作废旧的，真实流程中它们也不在同一阶段
  const fresh = title => {
    const item = store.createWorkItem({ projectId: 'demo', template: 'development', title, goal: 'g' });
    const [stage] = store.listStageTasks(item.id);
    return { item, base: { projectId: 'demo', workItemId: item.id, stageId: stage.id } };
  };
  const { item, base } = fresh('导出');
  const { gate: plan } = store.submitPlan({ ...base, attempt: 1, content: '## 问题\n导出\n## 范围\n小\n## 方案\nGET /export\n## 验收条件\n测试通过' });
  const { gate: merge } = store.openGate({ ...fresh('合并').base, gate: 'merge', subject: { prNumber: 7, prUrl: 'https://github.com/o/r/pull/7', headSha: 'abc' }, objectVersion: 'head-abc', evidence: {} });
  const { gate: release } = store.openGate({ ...fresh('发布').base, gate: 'release', subject: { mergedSha: 'm1', environment: 'prod' }, objectVersion: 'rel-1', evidence: {} });
  const { escalation } = store.openEscalation({ ...fresh('越界').base, attempt: 1, kind: 'network', subject: 'example.com', detail: '读取示例' });
  const message = store.postProjectDiscussion('demo', '安排一下');
  store.recordProjectDiscussionReply(message.id, { agentId: 'pm', body: '请审核', plan: planInput() });
  const projectPlan = store.listProjectPlans('demo')[0];
  const keys = { plan: `gate:${plan.id}`, merge: `gate:${merge.id}`, release: `gate:${release.id}`, escalation: `escalation:${escalation.id}`, project: `project_plan:${projectPlan.id}` };
  for (const key of Object.values(keys)) {
    store.enqueueNotification({ key, kind: 'decision', projectId: 'demo', title: 't', body: 'b' });
    store.recordNotificationAttempt(key, { ok: true, messageId: `om_${key}` });
  }
  const logs = [];
  const inbound = new FeishuInbound({ store, operators: [ME], chatIds: new Set([CHAT]), cardTtlMs: 7 * 86_400_000, now: () => clock.now, log: line => logs.push(line) });
  return { store, clock, item, plan, merge, release, escalation, projectPlan, keys, inbound, logs };
}

/** 点击一个决定按钮 */
let seq = 0;
const decide = (h, { object, id, version, decision, note = '', key, eventId = `ev_${++seq}` }) => h.inbound.handleCardAction({
  event_id: eventId, operator: { open_id: ME.openId }, context: { open_chat_id: CHAT },
  action: { value: { action: 'decide', object, id, ...(version !== undefined ? { version } : {}), decision, notificationKey: key ?? `${object}:${id}` }, form_value: { [NOTE_FIELD]: note } },
});
const gateArgs = gate => ({ object: 'gate', id: gate.id, version: gate.objectVersion });

test('policy: plans can be approved in Feishu; merge, release and escalation approvals stay on the desktop', () => {
  assert.deepEqual(feishuDecisions('gate', 'plan'), { allowed: ['approve', 'request_changes', 'reject'], desktopOnly: [] });
  assert.deepEqual(feishuDecisions('project_plan'), { allowed: ['approve', 'request_changes', 'reject'], desktopOnly: [] });
  assert.deepEqual(feishuDecisions('gate', 'merge'), { allowed: ['request_changes', 'reject', 'stop'], desktopOnly: ['approve'] });
  assert.deepEqual(feishuDecisions('gate', 'release'), { allowed: ['reject', 'stop'], desktopOnly: ['approve'] });
  assert.deepEqual(feishuDecisions('escalation'), { allowed: ['reject'], desktopOnly: ['approve'] });
  assert.ok(LATEST_SCHEMA_VERSION >= 29);
});

test('plan gate: approve, request changes (note required) and reject from Feishu are recorded as the Feishu operator', t => {
  let h = setup(t);
  const approved = decide(h, { ...gateArgs(h.plan), decision: 'approve' });
  assert.equal(approved.toast.content, '已批准');
  assert.deepEqual([h.store.getGate(h.plan.id).status, h.store.getGate(h.plan.id).decidedBy], ['approved', 'feishu:阎浮']);
  assert.match(JSON.stringify(approved.card.data), /阎浮（飞书）.*批准：方案审核（导出）/);

  h = setup(t);
  assert.deepEqual(decide(h, { ...gateArgs(h.plan), decision: 'request_changes' }).toast, { type: 'error', content: '要求修改时请填写说明，会交给 Agent' });
  assert.equal(h.store.getGate(h.plan.id).status, 'pending');
  decide(h, { ...gateArgs(h.plan), decision: 'request_changes', note: ' 先补鉴权 ' });
  assert.deepEqual([h.store.getGate(h.plan.id).status, h.store.getGate(h.plan.id).decisionNote], ['changes_requested', '先补鉴权']);

  h = setup(t);
  decide(h, { ...gateArgs(h.plan), decision: 'reject', note: '不做了' });
  assert.equal(h.store.getGate(h.plan.id).status, 'rejected');
});

test('merge and release gates: forged approvals are refused; only tightening decisions run', t => {
  const h = setup(t);
  assert.deepEqual(decide(h, { ...gateArgs(h.merge), decision: 'approve' }).toast, { type: 'error', content: '「批准」请在偃师中操作' });
  assert.deepEqual(decide(h, { ...gateArgs(h.release), decision: 'approve' }).toast, { type: 'error', content: '「批准」请在偃师中操作' });
  assert.deepEqual(decide(h, { ...gateArgs(h.release), decision: 'request_changes', note: 'x' }).toast, { type: 'error', content: '「要求修改」请在偃师中操作' });
  assert.equal(h.store.getGate(h.merge.id).status, 'pending');
  assert.equal(h.store.getGate(h.release.id).status, 'pending');

  decide(h, { ...gateArgs(h.merge), decision: 'request_changes', note: '补测试' });
  assert.deepEqual([h.store.getGate(h.merge.id).status, h.store.getGate(h.merge.id).decidedBy], ['changes_requested', 'feishu:阎浮']);
  decide(h, { ...gateArgs(h.release), decision: 'stop' });
  assert.equal(h.store.getGate(h.release.id).status, 'stopped');
});

test('escalations can only be rejected in Feishu; the decider is recorded', t => {
  const h = setup(t);
  const args = { object: 'escalation', id: h.escalation.id };
  assert.deepEqual(decide(h, { ...args, decision: 'approve' }).toast, { type: 'error', content: '「批准」请在偃师中操作' });
  assert.equal(h.store.getEscalation(h.escalation.id).status, 'pending');
  assert.equal(h.store.listNetworkGrants?.(h.item.id)?.length ?? 0, 0);
  const response = decide(h, { ...args, decision: 'reject', note: '不允许访问' });
  assert.equal(response.toast.content, '已拒绝');
  const decided = h.store.getEscalation(h.escalation.id);
  assert.deepEqual([decided.status, decided.decidedBy, decided.decisionNote], ['rejected', 'feishu:阎浮', '不允许访问']);
});

test('project plans: approving in Feishu creates the task DAG once; stale versions and second decisions are refused', t => {
  let h = setup(t);
  const args = { object: 'project_plan', id: h.projectPlan.id, version: String(h.projectPlan.version) };
  assert.equal(decide(h, { ...args, version: '9', decision: 'approve' }).toast.type, 'warning');
  const response = decide(h, { ...args, decision: 'approve' });
  assert.match(JSON.stringify(response.card.data), /第 1 版项目方案，已创建 2 个任务/);
  const plan = h.store.getProjectPlan(h.projectPlan.id);
  assert.deepEqual([plan.status, plan.decidedBy, Object.keys(plan.workItems).length], ['approved', 'feishu:阎浮', 2]);
  const before = h.store.listWorkItems().length;
  const again = decide(h, { ...args, decision: 'approve' });
  assert.equal(again.toast.type, 'warning');
  assert.match(JSON.stringify(again.card.data), /阎浮（飞书）已于 .* 批准/);
  assert.equal(h.store.listWorkItems().length, before, 'no duplicate work items');

  h = setup(t);
  decide(h, { object: 'project_plan', id: h.projectPlan.id, version: '1', decision: 'request_changes', note: '拆细一点' });
  assert.deepEqual([h.store.getProjectPlan(h.projectPlan.id).status, h.store.getProjectPlan(h.projectPlan.id).decisionNote], ['changes_requested', '拆细一点']);
});

test('desktop-first decisions, superseded gates, expiry and mismatched notification keys all leave state untouched', t => {
  const h = setup(t);
  // 桌面端先批准：飞书看到「已处理」与决定人
  h.store.decideGate(h.plan.id, 'approved', 'admin');
  const late = decide(h, { ...gateArgs(h.plan), decision: 'reject' });
  assert.equal(late.toast.type, 'warning');
  assert.match(JSON.stringify(late.card.data), /管理员（偃师）已于 .* 批准/);
  assert.equal(h.store.getGate(h.plan.id).status, 'approved');

  // 对象版本与卡片不一致
  assert.match(JSON.stringify(decide(h, { ...gateArgs(h.merge), version: 'head-old', decision: 'reject' }).card.data), /合并审批已失效/);
  // 通知键与对象对不上
  assert.equal(decide(h, { ...gateArgs(h.merge), decision: 'reject', key: h.keys.release }).toast.content, '无法识别的操作，请在偃师中处理');
  // 过期
  h.clock.now += 8 * 86_400_000;
  assert.equal(decide(h, { ...gateArgs(h.merge), decision: 'reject' }).toast.content, '卡片已过期，请在偃师中处理');
  assert.equal(h.store.getGate(h.merge.id).status, 'pending');
});

test('notifier: decision cards are attached only with inbound enabled, carry the allowed buttons, and gate text no longer says desktop-only', async t => {
  const h = setup(t);
  const gateEvent = h.store.listEventsAfter(0).find(e => e.type === 'gate.updated' && e.payload.gate.id === h.merge.id);
  assert.doesNotMatch(notificationFor(gateEvent, h.store).body, /只能在桌面端/);
  const planEvent = h.store.listEventsAfter(0).find(e => e.type === 'project_plan.updated');
  const planNotice = notificationFor(planEvent, h.store);
  assert.deepEqual([planNotice.key, planNotice.title], [h.keys.project, '待审核项目方案：第 1 版']);
  assert.match(planNotice.body, /拆成 2 个任务：\n- 前置\n- 后置/);

  for (const inbound of [false, true]) {
    for (const key of Object.values(h.keys)) h.store.recordNotificationAttempt(key, { ok: false, error: '重发', retryAt: new Date(h.clock.now - 1).toISOString() });
    const sent = new Map();
    const channel = { id: 'fake', async notify(event) { sent.set(event.decision?.notificationKey ?? event.title, event); return 'om'; } };
    await new Notifier({ store: h.store, projects: [{ id: 'demo', name: '演示' }], now: () => h.clock.now, route: { channel, kinds: ['decision'], targetFor: () => ({ idType: 'chat_id', id: CHAT }), inbound } }).kick();
    if (!inbound) { assert.ok([...sent.values()].every(event => !event.decision)); continue; }
    assert.deepEqual(sent.get(h.keys.merge).decision.allowed, ['request_changes', 'reject', 'stop']);
    assert.deepEqual(sent.get(h.keys.release).decision.allowed, ['reject', 'stop']);
    assert.deepEqual(sent.get(h.keys.escalation).decision.allowed, ['reject']);
    assert.equal(sent.get(h.keys.plan).decision.version, h.plan.objectVersion);
    assert.match(sent.get(h.keys.plan).decision.detail, /方案摘要[\s\S]*GET \/export/);
    assert.match(sent.get(h.keys.project).decision.detail, /任务拆分[\s\S]*后置.*（前置：a）/);
  }
});

test('decision card: one submit button per allowed decision, confirmations on irreversible ones, desktop-only hint and a note box', () => {
  const card = decisionCard({ kind: 'decision', title: '待合并审批：导出', body: 'PR #7 等你决定。', projectName: '演示', workItemId: 'w1',
    decision: { object: 'gate', id: 'g1', version: 'head-abc', ...feishuDecisions('gate', 'merge'), notificationKey: 'gate:g1' } }, 'http://127.0.0.1:7420');
  const form = card.body.elements.find(e => e.tag === 'form');
  const buttons = form.elements.filter(e => e.tag === 'button');
  assert.deepEqual(buttons.map(b => [b.text.content, b.action_type, Boolean(b.confirm)]), [['要求修改', 'form_submit', false], ['拒绝', 'form_submit', true], ['停止任务', 'form_submit', true]]);
  assert.deepEqual(buttons[0].value, { action: 'decide', object: 'gate', id: 'g1', version: 'head-abc', decision: 'request_changes', notificationKey: 'gate:g1' });
  assert.equal(form.elements[0].name, NOTE_FIELD);
  assert.match(JSON.stringify(card), /批准请在偃师中操作/);
  assert.doesNotMatch(JSON.stringify(card), /"decision":"approve"/);
});
