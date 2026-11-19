import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { corePublicUrl, parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { FeishuChannel, feishuCard } from '../src/task-center/channel.ts';
import { channelRouteFromConfig, Notifier, taskLink } from '../src/task-center/notifier.ts';

const projects = [{ id: 'demo', name: '演示项目', workspaceDir: process.cwd() }];

/** 数据库文件 + 可调的时钟；同一文件可重复打开，模拟核心重启 */
function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'notifier-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tc.db');
  const clock = { now: Date.parse('2026-10-23T08:00:00Z') };
  const open = () => {
    const { db } = openDatabase(file);
    t.after(() => { try { db.close(); } catch { /* 已关闭 */ } });
    return { db, store: new TaskStore(db, () => clock.now) };
  };
  return { open, clock };
}

/** 假通道：记录收到的通知；failures 次数内抛错 */
function fakeChannel(failures = 0) {
  const sent = [];
  let remaining = failures;
  return {
    sent,
    channel: {
      id: 'fake',
      async notify(event, target) {
        if (remaining > 0) { remaining--; throw new Error('网络中断'); }
        sent.push({ event, target });
      },
    },
  };
}

function notifier(store, channel, clock, options = {}) {
  return new Notifier({
    store, projects, now: () => clock.now, retryBaseMs: 1_000,
    route: { channel, kinds: options.kinds ?? ['decision', 'failed', 'budget', 'released'], targetFor: () => ({ idType: 'chat_id', id: 'oc_test' }) },
    ...options,
  });
}

/** 被认领中的单阶段工作项 */
function claimedStage(store, title = '修复登录') {
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title, goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  return { item, stage: store.claimStage(stage.id, 'core', 90_000, 'coder') };
}

test('阶段转待人处理时推送「需要处理」通知，附桌面深链接与项目名', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const fake = fakeChannel();
  const n = notifier(store, fake.channel, clock);
  n.start();
  t.after(() => n.stop());

  const { item, stage } = claimedStage(store);
  store.markNeedsAttention(stage.id, 'core', '达到单次执行时长上限');
  await n.kick();

  assert.equal(fake.sent.length, 1);
  const [{ event, target }] = fake.sent;
  assert.equal(event.kind, 'decision');
  assert.equal(event.title, '需要处理：修复登录');
  assert.match(event.body, /达到单次执行时长上限/);
  assert.equal(event.link, `agent-os://task/${item.id}`);
  assert.equal(event.projectName, '演示项目');
  assert.deepEqual(target, { idType: 'chat_id', id: 'oc_test' });
  assert.equal(store.getNotification(`attention:${stage.id}:${stage.attempts}`).status, 'sent');
});

test('越界请求只通知一次：随后的阶段暂停已被覆盖', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const fake = fakeChannel();
  const n = notifier(store, fake.channel, clock);
  n.start();
  t.after(() => n.stop());

  const { item, stage } = claimedStage(store);
  store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: stage.attempts, kind: 'network', subject: '访问 registry.example.com' });
  store.markNeedsAttention(stage.id, 'core', '等待批准越界请求');
  await n.kick();

  assert.deepEqual(fake.sent.map(s => s.event.title), ['越界请求待处理：修复登录']);
  assert.match(fake.sent[0].event.body, /registry\.example\.com/);
});

test('执行失败推送 failed 通知；未订阅的种类不登记', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const fake = fakeChannel();
  const n = notifier(store, fake.channel, clock, { kinds: ['failed'] });
  n.start();
  t.after(() => n.stop());

  const first = claimedStage(store, '甲');
  store.markNeedsAttention(first.stage.id, 'core', '卡住了');
  const second = claimedStage(store, '乙');
  store.failStage(second.stage.id, 'core', '测试未通过');
  await n.kick();

  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0].event.kind, 'failed');
  assert.equal(fake.sent[0].event.title, '执行失败：乙');
  assert.match(fake.sent[0].event.body, /测试未通过/);
  assert.equal(store.listNotifications().length, 1);
});

test('发送失败按指数退避重试，达到上限记为 failed', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const fake = fakeChannel(10);
  const n = notifier(store, fake.channel, clock, { maxAttempts: 3 });
  n.start();
  t.after(() => n.stop());

  const { stage } = claimedStage(store);
  store.markNeedsAttention(stage.id, 'core', '卡住了');
  await n.kick();
  const key = `attention:${stage.id}:${stage.attempts}`;
  let record = store.getNotification(key);
  assert.equal(record.status, 'pending');
  assert.equal(record.attempts, 1);
  assert.equal(record.nextAttemptAt, new Date(clock.now + 1_000).toISOString());

  // 未到重试时间不发送
  await n.kick();
  assert.equal(store.getNotification(key).attempts, 1);

  clock.now += 1_000;
  await n.kick();
  record = store.getNotification(key);
  assert.equal(record.attempts, 2);
  assert.equal(record.nextAttemptAt, new Date(clock.now + 2_000).toISOString());

  clock.now += 2_000;
  await n.kick();
  record = store.getNotification(key);
  assert.equal(record.status, 'failed');
  assert.equal(record.attempts, 3);
  assert.equal(record.lastError, '网络中断');
  assert.equal(fake.sent.length, 0);
});

test('重启后从断点继续：不重发已处理的事件，停机期间的事件补发，已处理掉的事项不再通知', async t => {
  const { open, clock } = database(t);
  let { db, store } = open();
  const fake = fakeChannel();
  let n = notifier(store, fake.channel, clock);
  n.start();
  const first = claimedStage(store, '甲');
  store.markNeedsAttention(first.stage.id, 'core', '卡住了');
  await n.kick();
  assert.equal(fake.sent.length, 1);
  n.stop();

  // 停机期间：一个新的待处理事项，以及一个开了又被批准的越界请求
  const second = claimedStage(store, '乙');
  store.markNeedsAttention(second.stage.id, 'core', '也卡住了');
  const third = claimedStage(store, '丙');
  const { escalation } = store.openEscalation({ projectId: 'demo', workItemId: third.item.id, stageId: third.stage.id, attempt: third.stage.attempts, kind: 'network', subject: 'x.test' });
  store.decideEscalation(escalation.id, 'approved');
  db.close();

  ({ db, store } = open());
  n = notifier(store, fake.channel, clock);
  n.start();
  t.after(() => n.stop());
  await n.kick();
  assert.deepEqual(fake.sent.map(s => s.event.title), ['需要处理：甲', '需要处理：乙']);
});

test('首次启用不补发启用前的历史事件', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const old = claimedStage(store, '旧的');
  store.markNeedsAttention(old.stage.id, 'core', '启用前');
  const fake = fakeChannel();
  const n = notifier(store, fake.channel, clock);
  n.start();
  t.after(() => n.stop());
  await n.kick();
  assert.equal(fake.sent.length, 0);
});

test('Feishu gets the same message idempotency key after a lost response', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const uuids = [];
  const delivered = new Set();
  const channel = new FeishuChannel({ appId: 'fixture', appSecret: 'fixture', baseUrl: 'https://feishu.invalid', fetchImpl: async (url, init) => {
    if (url.endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: 'fixture', expire: 7200 });
    const { uuid } = JSON.parse(init.body);
    assert.ok(uuid && uuid.length <= 50);
    uuids.push(uuid);
    delivered.add(uuid);
    if (uuids.length === 1) throw new Error('响应丢失');
    return Response.json({ code: 0, data: { message_id: 'om_already_received' } });
  } });
  const n = notifier(store, channel, clock);
  n.start();
  t.after(() => n.stop());
  const { stage } = claimedStage(store);
  store.markNeedsAttention(stage.id, 'core', '需要管理员');
  await n.kick();
  clock.now += 1_000;
  await n.kick();
  assert.equal(uuids.length, 2);
  assert.equal(delivered.size, 1);
  assert.equal(store.getNotification(`attention:${stage.id}:${stage.attempts}`).status, 'sent');
});

test('执行用量异常：每次尝试只通知一次，执行不中止，深链接指向任务', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const fake = fakeChannel();
  const n = notifier(store, fake.channel, clock);
  n.start();
  t.after(() => n.stop());

  const { item, stage } = claimedStage(store);
  const alert = { projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, costUsd: 6.2, tokens: 1_200_000, unpricedCalls: 0, reason: '本次执行按官方价折算费用 $6.20，超过提醒阈值 $5' };
  assert.equal(store.recordUsageAlert(alert), true);
  assert.equal(store.recordUsageAlert(alert), false, 'the same attempt alerts only once');
  await n.kick();

  assert.deepEqual(fake.sent.map(s => [s.event.kind, s.event.title]), [['budget', '执行用量异常：修复登录']]);
  assert.match(fake.sent[0].event.body, /超过提醒阈值 \$5.*执行未中止/);
  assert.equal(fake.sent[0].event.link, taskLink(item.id));
  assert.equal(store.getStageTask(stage.id).status, 'claimed', 'the alert never changes the stage');
});
test('飞书通道：获取并缓存 tenant_access_token，以交互式卡片发送；接口报错时抛出', async () => {
  const calls = [];
  let messageCode = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.endsWith('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-123', expire: 7200 }));
    return new Response(JSON.stringify({ code: messageCode, msg: messageCode ? 'bot not in chat' : 'ok' }));
  };
  const channel = new FeishuChannel({ appId: 'cli_a', appSecret: 's', baseUrl: 'https://open.feishu.cn/', fetchImpl });
  const event = { kind: 'decision', title: '待合并审批：修复登录', body: 'PR #3 等你决定', link: 'agent-os://task/abc', projectName: '演示项目' };
  await channel.notify(event, { idType: 'chat_id', id: 'oc_1' });
  await channel.notify(event, { idType: 'chat_id', id: 'oc_1' });

  assert.equal(calls.filter(c => c.url.endsWith('/tenant_access_token/internal')).length, 1);
  const message = calls[1];
  assert.equal(message.url, 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id');
  assert.equal(message.headers.authorization, 'Bearer t-123');
  assert.equal(message.body.receive_id, 'oc_1');
  assert.equal(message.body.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(message.body.content), feishuCard(event));
  assert.match(message.body.content, /agent-os:\/\/task\/abc/);

  messageCode = 230002;
  await assert.rejects(channel.notify(event, { idType: 'chat_id', id: 'oc_1' }), /飞书发送消息失败（230002）：bot not in chat/);
});

test('通道配置：未配置或缺凭证时不可用；项目专属接收方优先', () => {
  const base = { dataDir: '/tmp/tc', projects: [...projects, { id: 'other', name: 'other', workspaceDir: process.cwd(), notifications: { feishuReceiveId: 'oc_other' } }] };
  assert.match(channelRouteFromConfig(parseTaskCenterConfig(base, process.cwd()), {}).unavailable, /未配置通信通道/);

  const config = parseTaskCenterConfig({ ...base, channels: { feishu: { receiveId: 'oc_all', events: ['decision'] } } }, process.cwd());
  assert.match(channelRouteFromConfig(config, {}).unavailable, /TASK_CENTER_FEISHU_APP_ID/);

  const { route } = channelRouteFromConfig(config, { TASK_CENTER_FEISHU_APP_ID: 'a', TASK_CENTER_FEISHU_APP_SECRET: 'b' });
  assert.equal(route.channel.id, 'feishu');
  assert.deepEqual(route.kinds, ['decision']);
  assert.deepEqual(route.targetFor('demo'), { idType: 'chat_id', id: 'oc_all' });
  assert.deepEqual(route.targetFor('other'), { idType: 'chat_id', id: 'oc_other' });
});

test('门禁审批待定时通知一次；发布阶段核验完成推送 released', async t => {
  const { open, clock } = database(t);
  const { store } = open();
  const fake = fakeChannel();
  const n = notifier(store, fake.channel, clock);
  n.start();
  t.after(() => n.stop());

  const item = store.createWorkItem({ projectId: 'demo', template: 'development', title: '上线新功能', goal: 'g' });
  // 依次完成各阶段，直到发布阶段被认领
  let stage;
  for (;;) {
    stage = store.claimStage(store.listStageTasks(item.id).find(s => s.status === 'ready').id, 'core', 90_000, 'coder');
    if (stage.stageKey === 'release') break;
    store.completeStage(stage.id, 'core', 'ok');
  }
  const subject = { mergedSha: 'abcdef1234567890', environment: 'production', workflow: 'release.yml', workflowSha: 'w', inputs: {} };
  const { gate } = store.openGate({ projectId: 'demo', workItemId: item.id, stageId: stage.id, gate: 'release', subject, objectVersion: 'v1', evidence: {} });
  store.openGate({ projectId: 'demo', workItemId: item.id, stageId: stage.id, gate: 'release', subject, objectVersion: 'v1', evidence: {} });
  await n.kick();
  store.decideGate(gate.id, 'approved', 'admin');
  store.recordOperation({ key: `release:${item.id}`, workItemId: item.id, kind: 'release', status: 'done',
    result: { conclusion: 'success', deploymentId: 12, verifiedAt: '2026-11-19T10:00:00Z' } });
  store.completeStage(stage.id, 'core', '发布流水线运行成功，已核验');
  await n.kick();

  assert.deepEqual(fake.sent.map(s => [s.event.kind, s.event.title]), [
    ['decision', '待发布审批：上线新功能'],
    ['released', '发布完成：上线新功能'],
  ]);
  assert.match(fake.sent[0].event.body, /环境 production，合并提交 abcdef12/);
});

test('飞书卡片按钮指向核心跳转页（飞书不处理 agent-os:// 链接），卡片底部仍保留深链接原文', () => {
  const id = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  const event = { kind: 'decision', title: '待合并审批：x', body: 'b', link: taskLink(id), workItemId: id, projectName: 'P' };
  const card = JSON.stringify(feishuCard(event, 'http://127.0.0.1:7420/'));
  assert.match(card, new RegExp(`"url":"http://127.0.0.1:7420/open/task/${id}","pc_url":"http://127.0.0.1:7420/open/task/${id}"`));
  assert.match(card, new RegExp(`"content":"agent-os://task/${id}"`), 'the raw deep link stays in the note for copying');
  // 没有核心地址时退回直接用深链接；与任务无关的通知没有按钮
  assert.match(JSON.stringify(feishuCard(event)), new RegExp(`"url":"agent-os://task/${id}"`));
  assert.ok(!JSON.stringify(feishuCard({ kind: 'budget', title: '预算耗尽', body: 'b', projectName: 'P' }, 'http://127.0.0.1:7420')).includes('button'));
});

test('核心对浏览器的地址：publicUrl 优先，否则按监听配置推出', () => {
  assert.equal(corePublicUrl({ host: '127.0.0.1', port: 7420 }), 'http://127.0.0.1:7420');
  assert.equal(corePublicUrl({ host: '0.0.0.0', port: 7420 }), 'http://127.0.0.1:7420');
  assert.equal(corePublicUrl({ host: '::1', port: 7420, tls: { certPath: 'c', keyPath: 'k' } }), 'https://[::1]:7420');
  assert.equal(corePublicUrl({ host: '127.0.0.1', port: 7420, publicUrl: 'https://core.example.ts.net/' }), 'https://core.example.ts.net');
});

test('通知发出时按钮带上由监听配置推出的跳转页地址', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 't', expire: 7200 }));
    sent.push(JSON.parse(JSON.parse(init.body).content));
    return new Response(JSON.stringify({ code: 0 }));
  };
  const config = parseTaskCenterConfig({
    dataDir: '/tmp/tc', listen: { host: '127.0.0.1', port: 7999 }, projects,
    channels: { feishu: { receiveId: 'oc_x' } },
  }, process.cwd());
  const { route } = channelRouteFromConfig(config, { TASK_CENTER_FEISHU_APP_ID: 'a', TASK_CENTER_FEISHU_APP_SECRET: 'b' }, fetchImpl);
  await route.channel.notify({ kind: 'decision', title: 't', body: 'b', link: taskLink('abc'), workItemId: 'abc', projectName: 'P' }, route.targetFor('demo'));
  assert.match(JSON.stringify(sent[0]), /"pc_url":"http:\/\/127.0.0.1:7999\/open\/task\/abc"/);
});

test('跳转页不需要令牌，把浏览器转交给 agent-os://；不合法的 id 一律 404', async t => {
  const { open } = database(t);
  const { db, store } = open();
  const server = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects, ledger: new UsageLedger(db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const id = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  const res = await fetch(`${base}/open/task/${id}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, new RegExp(`location.href = "agent-os://task/${id}"`));
  assert.match(html, new RegExp(`href="agent-os://task/${id}"`));

  for (const bad of ['a%3Cscript%3E', 'x%22onload%3D1', 'a%2Fb', '%20']) {
    assert.equal((await fetch(`${base}/open/task/${bad}`)).status, 404, bad);
  }
  // 其余接口仍要求令牌
  assert.equal((await fetch(`${base}/api/v1/snapshot`)).status, 401);
});
