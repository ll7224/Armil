import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { FeishuInbound, messageText, parsePublish } from '../src/task-center/feishu-inbound.ts';
import { buildTimeline } from '../desktop/src/timeline.ts';

const CHAT = 'oc_g';
const ME = { openId: 'ou_me', name: '阎浮' };
const PROJECTS = [{ id: 'sandbox-a', name: '沙箱仓库 A' }, { id: 'sandbox-b', name: '沙箱仓库 B' }];

test('message text: placeholders and @ elements are dropped; rich text keeps its title, text and link text', () => {
  assert.equal(messageText('text', JSON.stringify({ text: '@_user_1 项目：sandbox-a\n加导出' })), '项目：sandbox-a\n加导出');
  const post = { zh_cn: { title: '加导出', content: [[{ tag: 'at', user_id: 'ou_bot', user_name: '偃师os' }, { tag: 'text', text: ' 项目：沙箱仓库 A' }], [{ tag: 'text', text: '参考 ' }, { tag: 'a', text: '文档', href: 'https://x' }], [{ tag: 'img', image_key: 'k' }]] } };
  assert.equal(messageText('post', JSON.stringify(post)), '加导出\n项目：沙箱仓库 A\n参考 文档');
  assert.equal(messageText('image', JSON.stringify({ image_key: 'k' })), '');
  assert.equal(messageText('text', 'not json'), '');
});

test('publish parsing: project by id or name (case-insensitive), single-project default, clear errors otherwise', () => {
  assert.deepEqual(parsePublish('项目：SANDBOX-A\n加导出\n用户要导出数据', PROJECTS), { projectId: 'sandbox-a', title: '加导出', goal: '加导出\n用户要导出数据' });
  assert.deepEqual(parsePublish('加导出\n项目: 沙箱仓库 B', PROJECTS), { projectId: 'sandbox-b', title: '加导出', goal: '加导出' });
  assert.deepEqual(parsePublish('加导出', [PROJECTS[0]]), { projectId: 'sandbox-a', title: '加导出', goal: '加导出' });
  assert.match(parsePublish('加导出', PROJECTS).error, /请写明项目.*沙箱仓库 A（sandbox-a）、沙箱仓库 B（sandbox-b）/);
  assert.match(parsePublish('项目：不存在\n加导出', PROJECTS).error, /找不到项目「不存在」/);
  assert.match(parsePublish('项目：sandbox-a', PROJECTS).error, /发布任务的格式/);
  assert.equal(parsePublish(`项目：sandbox-a\n${'长'.repeat(300)}`, PROJECTS).title.length, 200);
});

function setup(t, botOpenId = 'ou_bot') {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db, () => Date.parse('2026-10-31T08:00:00Z'));
  const replies = [];
  const logs = [];
  const options = { store, operators: [ME], chatIds: new Set([CHAT]), cardTtlMs: 86_400_000, botOpenId,
    projects: PROJECTS, openBaseUrl: 'http://127.0.0.1:7420/', reply: async (messageId, text) => { replies.push({ messageId, text }); }, log: line => logs.push(line) };
  const inbound = new FeishuInbound(options);
  return { store, inbound, replies, logs, options };
}

/** 一条群里 @ 机器人的文字消息 */
const message = ({ eventId = 'ev', messageId = 'om_1', sender = ME.openId, text }) => ({
  event_id: eventId, sender: { sender_type: 'user', sender_id: { open_id: sender } },
  message: { message_id: messageId, chat_id: CHAT, chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: `@_user_1 ${text}` }), mentions: [{ id: { open_id: 'ou_bot' } }] },
});

test('a whitelisted operator publishes a task: it enters classification, records the publisher and replies with a link', async t => {
  const h = setup(t);
  assert.ok(LATEST_SCHEMA_VERSION >= 30);
  await h.inbound.handleMessage(message({ text: '项目：sandbox-a\n给沙箱仓库加一个导出功能\n用户希望能把数据导出来用' }));
  const [item] = h.store.listWorkItems();
  assert.deepEqual([item.projectId, item.template, item.title, item.goal, item.publishedBy],
    ['sandbox-a', 'triage', '给沙箱仓库加一个导出功能', '给沙箱仓库加一个导出功能\n用户希望能把数据导出来用', 'feishu:阎浮']);
  assert.deepEqual(h.store.listStageTasks(item.id).map(stage => stage.stageKey), ['classify'], 'goes through normal classification');
  assert.deepEqual(h.replies, [{ messageId: 'om_1', text: `已创建任务「给沙箱仓库加一个导出功能」（沙箱仓库 A），先由分类员判断类型。在偃师中查看：http://127.0.0.1:7420/open/task/${item.id}` }]);
  assert.match(h.logs.join('\n'), /阎浮 在飞书发布了任务/);

  // 同一条消息重投（event_id 不同）：不重复创建，也不重复回复
  await h.inbound.handleMessage(message({ eventId: 'ev-again', text: '项目：sandbox-a\n给沙箱仓库加一个导出功能' }));
  assert.equal(h.store.listWorkItems().length, 1);
  assert.equal(h.replies.length, 1);
});

test('refusals and format errors never create a task; each message gets one reply', async t => {
  const h = setup(t);
  await h.inbound.handleMessage(message({ messageId: 'om_a', sender: 'ou_stranger', text: '项目：sandbox-a\n删库' }));
  await h.inbound.handleMessage(message({ messageId: 'om_b', text: '加导出' }));
  await h.inbound.handleMessage(message({ messageId: 'om_b', eventId: 'ev2', text: '加导出' }));
  await h.inbound.handleMessage(message({ messageId: 'om_c', text: '项目：sandbox-z\n加导出' }));
  assert.equal(h.store.listWorkItems().length, 0);
  assert.deepEqual(h.replies.map(reply => reply.messageId), ['om_a', 'om_b', 'om_c'], 'one reply per message, including the re-delivered om_b');
  assert.equal(h.replies[0].text, '无权限，请在偃师中处理。');
  assert.match(h.replies[1].text, /^请写明项目。发布任务的格式/);
  assert.match(h.replies[2].text, /^找不到项目「sandbox-z」/);
});

test('the store creates the task and records the message in one transaction', t => {
  const h = setup(t);
  const input = { projectId: 'sandbox-a', title: 't', goal: 'g', publishedBy: 'feishu:阎浮' };
  const first = h.store.publishFromInbound('message:om_x', ME.openId, input, item => JSON.stringify({ id: item.id }));
  assert.ok(first);
  assert.equal(h.store.publishFromInbound('message:om_x', ME.openId, input, () => '{}'), undefined);
  assert.equal(h.store.listWorkItems().length, 1);
  assert.deepEqual(JSON.parse(h.store.inboundEventResponse('message:om_x')), { id: first.id });
});

test('while the bot identity is unavailable no group mention publishes; later only the bot mention does', async t => {
  const h = setup(t, null);
  const event = message({ text: '项目：sandbox-a\n例行检查' });
  const colleague = { ...event, message: { ...event.message, message_id: 'om_colleague', mentions: [{ id: { open_id: 'ou_colleague' } }] } };
  await h.inbound.handleMessage(colleague);
  await h.inbound.handleMessage(event);
  assert.equal(h.store.listWorkItems().length, 0);
  h.options.botOpenId = 'ou_bot';
  await h.inbound.handleMessage(colleague);
  await h.inbound.handleMessage(event);
  assert.equal(h.store.listWorkItems().length, 1);
  assert.equal(h.replies[0].messageId, event.message.message_id);
});

test('desktop timeline names the Feishu publisher; desktop-published tasks stay 「手动发布」', () => {
  const event = (publishedBy) => ({ seq: 1, createdAt: '2026-10-31T08:00:00.000Z', type: 'work_item.created',
    payload: { workItem: { id: 'w', projectId: 'p', template: 'triage', title: 't', goal: 'g', status: 'pending', createdAt: 'x', updatedAt: 'x', ...(publishedBy ? { publishedBy } : {}) }, stages: [] } });
  assert.match(buildTimeline([event('feishu:阎浮')])[0].text, /任务创建（阎浮在飞书发布）/);
  assert.match(buildTimeline([event()])[0].text, /任务创建（手动发布）/);
});
