import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { channelRouteFromConfig, Notifier } from '../src/task-center/notifier.ts';
import { clarificationCard, answerFieldName } from '../src/task-center/channel.ts';
import { FeishuInbound } from '../src/task-center/feishu-inbound.ts';

const CHAT = 'oc_notify';
const ME = { openId: 'ou_admin', name: '小林' };
const DAY = 24 * 3_600_000;

/** 数据库 + 时钟 + 一轮待作答的澄清 + 已发出的待澄清通知 */
function setup(t, { questions = ['目标用户是谁？', '需要支持移动端吗？'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-inbound-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const clock = { now: Date.parse('2026-10-31T08:00:00Z') };
  const store = new TaskStore(db, () => clock.now);
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: '收集需求', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'core', 90_000, 'pm');
  const clarification = store.submitClarification({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, questions });
  const key = `clarification:${clarification.id}`;
  store.enqueueNotification({ key, kind: 'decision', projectId: 'demo', workItemId: item.id, title: '待澄清：收集需求', body: 'b' });
  store.recordNotificationAttempt(key, { ok: true, messageId: 'om_card' });
  const logs = [];
  const replies = [];
  const inbound = new FeishuInbound({
    store, operators: [ME], chatIds: new Set([CHAT]), cardTtlMs: 7 * DAY, botOpenId: 'ou_bot', now: () => clock.now,
    log: line => logs.push(line), reply: async (messageId, text) => { replies.push({ messageId, text }); },
  });
  return { store, clock, item, stage, clarification, key, inbound, logs, replies };
}

/** 一次卡片回调（SDK 合并 header 与 event 后的形状） */
const cardAction = (h, { eventId = 'ev_1', operator = ME.openId, chat = CHAT, value, form } = {}) => h.inbound.handleCardAction({
  event_id: eventId,
  operator: { open_id: operator },
  context: { open_chat_id: chat, open_message_id: 'om_card' },
  action: {
    value: value ?? { action: 'answer_clarification', artifactId: h.clarification.id, version: h.clarification.version, notificationKey: h.key },
    form_value: form ?? Object.fromEntries(h.clarification.questions.map((_, i) => [answerFieldName(i), ` 回答 ${i + 1} `])),
  },
});

test('migration v27 adds the inbound event table, notification message id and clarification answerer', t => {
  const h = setup(t);
  assert.ok(LATEST_SCHEMA_VERSION >= 27);
  assert.equal(h.store.getNotification(h.key).channelMessageId, 'om_card');
  h.store.recordInboundEvent({ eventId: 'e', kind: 'card', openId: 'ou_x', response: '{"a":1}' });
  h.store.recordInboundEvent({ eventId: 'e', kind: 'card', openId: 'ou_x', response: '{"a":2}' });
  assert.equal(h.store.inboundEventResponse('e'), '{"a":1}', 'the first recorded response wins');
});

test('a whitelisted operator in the notification group answers a clarification from the card form', t => {
  const h = setup(t);
  const response = cardAction(h);
  assert.equal(response.toast.type, 'success');
  const answered = h.store.getArtifact(h.clarification.id);
  assert.equal(answered.status, 'answered');
  assert.deepEqual(answered.answers, ['回答 1', '回答 2'], 'answers come from the form and are trimmed');
  assert.equal(answered.answeredBy, 'feishu:小林');
  // 卡片换成结果状态：没有按钮与表单，写明谁回答的
  const card = JSON.stringify(response.card.data);
  assert.match(card, /小林（飞书）/);
  assert.doesNotMatch(card, /form_submit|"tag":"form"/);
  assert.match(h.logs.join('\n'), /小林 在飞书回答了澄清/);
});

test('the same Feishu event is processed once and later deliveries get the first response', t => {
  const h = setup(t);
  const first = cardAction(h);
  const again = cardAction(h, { form: { [answerFieldName(0)]: '另一个回答', [answerFieldName(1)]: 'x' } });
  assert.deepEqual(again, first);
  assert.deepEqual(h.store.getArtifact(h.clarification.id).answers, ['回答 1', '回答 2']);
  // 新的点击（新 event_id）看到的是「已回答」，不会改写
  const later = cardAction(h, { eventId: 'ev_2' });
  assert.equal(later.toast.type, 'warning');
  assert.match(JSON.stringify(later.card.data), /澄清已回答/);
});

test('operators outside the whitelist or outside the notification group are refused without touching the clarification', t => {
  const h = setup(t);
  for (const [eventId, overrides] of [['a', { operator: 'ou_stranger' }], ['b', { chat: 'oc_other' }], ['c', { operator: '' }]]) {
    const response = cardAction(h, { eventId, ...overrides });
    assert.deepEqual(response, { toast: { type: 'error', content: '无权限，请在偃师中处理' } }, eventId);
  }
  assert.equal(h.store.getArtifact(h.clarification.id).status, 'pending');
  assert.equal(h.store.listEventsAfter(0).filter(event => event.type === 'artifact.updated' && event.payload.artifact.status === 'answered').length, 0, 'no business event is written');
  assert.match(h.logs.join('\n'), /open_id=ou_stranger.*不在白名单.*第 1 次/);
  assert.match(h.logs.join('\n'), /open_id=ou_admin.*不是通知群/);
});

test('cards expire after the TTL measured from the core send time, not from anything in the callback', t => {
  const h = setup(t);
  h.clock.now += 7 * DAY + 1;
  const response = cardAction(h);
  assert.equal(response.toast.type, 'warning');
  assert.match(JSON.stringify(response.card.data), /卡片已过期/);
  assert.equal(h.store.getArtifact(h.clarification.id).status, 'pending');
});

test('stale versions, superseded rounds and malformed values are rejected; desktop and Feishu races keep the first answer', t => {
  const h = setup(t);
  // 卡片版本与当前不一致
  const stale = cardAction(h, { eventId: 'v', value: { action: 'answer_clarification', artifactId: h.clarification.id, version: h.clarification.version + 1, notificationKey: h.key } });
  assert.match(JSON.stringify(stale.card.data), /澄清已失效/);
  // 按钮值不完整、通知键与澄清对不上
  assert.equal(cardAction(h, { eventId: 'm1', value: { action: 'answer_clarification', artifactId: h.clarification.id } }).toast.type, 'error');
  assert.equal(cardAction(h, { eventId: 'm2', value: { action: 'answer_clarification', artifactId: h.clarification.id, version: 1, notificationKey: 'gate:x' } }).toast.type, 'error');
  // 少答一个问题
  const missing = cardAction(h, { eventId: 'e', form: { [answerFieldName(0)]: '只答了第一个' } });
  assert.deepEqual(missing.toast, { type: 'error', content: '每个问题都需要回答' });
  assert.equal(h.store.getArtifact(h.clarification.id).status, 'pending');

  // 桌面端先回答，飞书后提交：飞书看到已回答，不覆盖
  h.store.answerClarification(h.clarification.id, ['桌面 1', '桌面 2'], 'admin');
  const late = cardAction(h, { eventId: 'late' });
  assert.equal(late.toast.content, '这轮澄清已经回答过');
  assert.match(JSON.stringify(late.card.data), /管理员（偃师）/);
  assert.deepEqual(h.store.getArtifact(h.clarification.id).answers, ['桌面 1', '桌面 2']);
});

test('a superseded clarification cannot be answered from its old card', t => {
  const h = setup(t);
  h.store.submitClarification({ projectId: 'demo', workItemId: h.item.id, stageId: h.stage.id, attempt: 1, questions: ['新问题'] });
  assert.equal(h.store.getArtifact(h.clarification.id).status, 'superseded');
  const response = cardAction(h);
  assert.match(JSON.stringify(response.card.data), /澄清已失效/);
});

test('@ messages: an empty message from a whitelisted user gets the publishing format; others are refused and their open_id is logged', async t => {
  const h = setup(t);
  const message = (eventId, sender, extra = {}) => ({ event_id: eventId, sender: { sender_type: 'user', sender_id: { open_id: sender } },
    message: { message_id: `om_${eventId}`, chat_id: CHAT, chat_type: 'group', mentions: [{ id: { open_id: 'ou_bot' } }], ...extra } });
  await h.inbound.handleMessage(message('m1', ME.openId));
  await h.inbound.handleMessage(message('m2', 'ou_new_person'));
  await h.inbound.handleMessage(message('m2', 'ou_new_person'));
  await h.inbound.handleMessage(message('m3', ME.openId, { mentions: [{ id: { open_id: 'ou_someone_else' } }] }));
  await h.inbound.handleMessage(message('m4', ME.openId, { chat_type: 'p2p' }));
  assert.deepEqual(h.replies, [
    { messageId: 'om_m1', text: '发布任务的格式：@机器人 后第一行写「项目：<项目名称或 ID>」，下一行写标题，后面写目标和背景。可选项目：' },
    { messageId: 'om_m2', text: '无权限，请在偃师中处理。' },
  ], 'one reply per message; messages that do not @ the bot and private chats are ignored');
  assert.match(h.logs.join('\n'), /open_id=ou_new_person/);
});

test('notifier attaches the answer form only when inbound is enabled with operators; card value carries only ids and version', async t => {
  for (const inbound of [false, true]) {
    const h = setup(t);
    // 把已发出的待澄清通知重新置为到期待发送，再走一遍通知器的发送流程
    h.store.recordNotificationAttempt(h.key, { ok: false, error: '重发', retryAt: new Date(h.clock.now - 1).toISOString() });
    const sent = [];
    const channel = { id: 'fake', async notify(event) { sent.push(event); return 'om_new'; } };
    const notifier = new Notifier({ store: h.store, projects: [{ id: 'demo', name: '演示' }], now: () => h.clock.now,
      route: { channel, kinds: ['decision'], targetFor: () => ({ idType: 'chat_id', id: CHAT }), inbound } });
    await notifier.kick();
    const event = sent.find(e => e.title === '待澄清：收集需求');
    assert.ok(event, `inbound=${inbound}: the clarification notification is sent`);
    if (inbound) assert.deepEqual(event.clarification, { artifactId: h.clarification.id, version: h.clarification.version, questions: h.clarification.questions, notificationKey: h.key });
    else assert.equal(event.clarification, undefined);
    assert.equal(h.store.getNotification(h.key).channelMessageId, 'om_new', 'the message id returned by the channel is recorded');
  }

  const card = clarificationCard({ kind: 'decision', title: '待澄清', body: '', projectName: '演示', workItemId: 'w1',
    clarification: { artifactId: 'a1', version: 3, questions: ['q1', 'q2'], notificationKey: 'clarification:a1' } }, 'http://127.0.0.1:7420');
  const text = JSON.stringify(card);
  assert.equal(card.schema, '2.0');
  assert.match(text, /"name":"answer_0".*"name":"answer_1"/);
  assert.match(text, /"value":\{"action":"answer_clarification","artifactId":"a1","version":3,"notificationKey":"clarification:a1"\}/);
  assert.match(text, /\/open\/task\//);
});

test('config: inbound is opt-in; forms are attached only when enabled with operators; open_id format is checked', () => {
  const base = { projects: [{ id: 'demo', name: 'd', workspaceDir: '.' }] };
  const feishu = inbound => ({ ...base, channels: { feishu: { receiveId: CHAT, ...(inbound ? { inbound } : {}) } } });
  const env = { TASK_CENTER_FEISHU_APP_ID: 'cli_x', TASK_CENTER_FEISHU_APP_SECRET: 's' };
  const route = inbound => channelRouteFromConfig(parseTaskCenterConfig(feishu(inbound), '/'), env).route;
  assert.deepEqual(parseTaskCenterConfig(feishu(), '/').channels.feishu.inbound, { enabled: false, operators: [], cardTtlDays: 7 });
  assert.equal(route(undefined).inbound, false);
  assert.equal(route({ enabled: true }).inbound, false, 'listening with an empty whitelist never attaches forms');
  assert.equal(route({ operators: [ME] }).inbound, false, 'a whitelist alone does not open inbound');
  assert.equal(route({ enabled: true, operators: [ME] }).inbound, true);
  assert.throws(() => parseTaskCenterConfig(feishu({ operators: [{ openId: 'admin', name: 'x' }] }), '/'), /open_id/);
});
