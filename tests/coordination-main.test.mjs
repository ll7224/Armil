import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { CoordinationService } from '../src/task-center/coordination.ts';
import { CoordinationIndexSchema, CoordinationProposalSchema, CoordinationSnapshotSchema } from '../src/task-center/api-contract.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';

/**
 * 总管（大厅 L3）的测试环境：协调 Agent 获准 a、b 两个项目；model 收到每次回复请求，可以调用工具。
 * @param scopeProjects 协调 Agent 获准的项目
 */
function fixture(t, model = async () => '好的', scopeProjects = ['a', 'b']) {
  const dir = mkdtempSync(join(tmpdir(), 'coordination-main-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  const store = new TaskStore(db);
  const projects = ['a', 'b', 'c'].map(id => ({ id, name: `项目${id}`, workspaceDir: dir, maxConcurrency: 1, models: {} }));
  const registry = projectsFor => new AgentRegistry([{ id: 'coordinator', role: '总管', capabilities: ['coordinate'], engine: 'direct', provider: 'anthropic', model: 'm',
    connectionId: 'connection', maxConcurrency: 1, skills: [], projects: projectsFor }], projects, [{ id: 'connection', provider: 'anthropic', apiKeyEnv: 'TEST_KEY', headers: {} }], { TEST_KEY: 'test-only' });
  const deps = { db, store, agents: registry(scopeProjects), projects, modelAccess: { registry: new ModelAccessRegistry(), anthropicBaseUrl: 'http://invalid', openaiBaseUrl: 'http://invalid/v1' }, model };
  const service = new CoordinationService(deps);
  t.after(async () => { await service.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, store, deps, service, registry, projects };
}

const say = (h, id, body, extra = {}) => h.service.post(id, { body, clientKey: body, ...extra });

test('the 总管 conversation is created once, covers every authorized project and makes older conversations read-only', async t => {
  const h = fixture(t);
  const old = h.service.create({ title: '旧对话', agentId: 'coordinator', projectIds: ['a'] });
  const failed = say(h, old.id, '旧消息', { intent: 'discuss' });
  h.db.prepare("UPDATE coordination_messages SET status = 'failed' WHERE id = ?").run(failed.id);
  const main = h.service.main();
  assert.equal(main.title, '总管');
  assert.deepEqual(main.projectIds, ['a', 'b']);
  assert.equal(h.service.main().id, main.id, 'idempotent');
  assert.throws(() => say(h, old.id, '还能说吗'), /历史对话，只能查看/);
  assert.throws(() => h.service.retry(old.id, failed.id), /历史对话/);
  assert.equal(h.service.history(old.id).main, false);
  assert.equal(h.service.history(main.id).main, true);
  // 配置变化（协调 Agent 多了一个项目）：同一条对话，范围更新
  const wider = new CoordinationService({ ...h.deps, agents: h.registry(['a', 'b', 'c']) });
  const updated = wider.main();
  assert.equal(updated.id, main.id);
  assert.deepEqual(updated.projectIds, ['a', 'b', 'c']);
});

test('write actions become proposal cards; confirming executes once, declining voids', async t => {
  const calls = [];
  const h = fixture(t, async request => {
    calls.push(request);
    const names = request.tools.map(tool => tool.name);
    assert.ok(names.includes('publish') && names.includes('instruct') && names.includes('relate'), 'write tools are offered without a delegate switch');
    const body = JSON.parse(request.messages[0].text).currentMessage;
    if (body.includes('建一个')) {
      const out = JSON.parse(await request.execute('publish', { projectId: 'a', title: '修复登录', goal: '修复登录失败' }));
      assert.equal(out.status, 'proposed');
      return '我提议在项目a 发布「修复登录」，请在卡片上确认。';
    }
    return '目前没有进行中的任务。';
  });
  const main = h.service.main();
  h.service.start();
  say(h, main.id, '现在进度怎样？');
  say(h, main.id, '帮我建一个修复登录的任务');
  say(h, main.id, '再建一个也行');
  await h.service.idle();
  assert.equal(h.store.listWorkItems('a').length, 0, 'nothing is published before confirmation');
  const history = h.service.history(main.id);
  assert.doesNotThrow(() => CoordinationSnapshotSchema.parse(history));
  assert.equal(history.proposals.length, 2, 'only the messages that asked for work have cards');
  const [first, second] = history.proposals;
  assert.match(first.summary, /在 项目a 发布任务「修复登录」/);
  assert.equal(first.status, 'proposed');
  const confirmed = h.service.confirm(first.id, 'admin');
  assert.doesNotThrow(() => CoordinationProposalSchema.parse(confirmed));
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(h.store.listWorkItems('a').length, 1);
  assert.equal(confirmed.result.workItemId, h.store.listWorkItems('a')[0].id);
  assert.deepEqual(h.service.confirm(first.id, 'admin').result, confirmed.result, 'confirming again returns the same result');
  assert.equal(h.store.listWorkItems('a').length, 1, 'and executes nothing new');
  assert.equal(h.service.history(main.id).workItems.length, 1, 'the confirmed task is linked to the conversation');
  assert.throws(() => h.service.decline(first.id, 'admin'), /已经执行，不能作废/);
  assert.equal(h.service.decline(second.id, 'admin').status, 'declined');
  assert.throws(() => h.service.confirm(second.id, 'admin'), /已作废/);
  assert.equal(h.store.listWorkItems('a').length, 1);
});

test('a confirmation that no longer applies marks the card failed and changes nothing', async t => {
  let item;
  const h = fixture(t, async request => {
    await request.execute('instruct', { workItemId: item.id, expectedControlVersion: 1, body: '不要改数据库结构', mode: 'constraint' });
    return '我提议给这个任务追加要求。';
  });
  item = h.store.createWorkItem({ projectId: 'a', template: 'development', title: '加缓存', goal: 'g' });
  const main = h.service.main();
  h.service.start();
  say(h, main.id, '告诉它不要改数据库结构');
  await h.service.idle();
  const [card] = h.service.history(main.id).proposals;
  assert.match(card.summary, /给「加缓存」追加执行要求：不要改数据库结构/);
  // 提议之后别处已经纠正过一次，控制版本变了
  h.store.receiveInstruction(item.id, { clientKey: 'elsewhere', expectedControlVersion: 1, body: '换个做法', mode: 'constraint' }, 'admin');
  assert.throws(() => h.service.confirm(card.id, 'admin'), error => error.status === 409);
  const after = h.service.history(main.id).proposals[0];
  assert.equal(after.status, 'failed');
  assert.ok(after.error);
  assert.equal(h.store.listInstructions(item.id).length, 1, 'only the other instruction exists');
});

test('a message scope narrows what 总管 reads and may propose', async t => {
  const seen = [];
  const h = fixture(t, async request => {
    const input = JSON.parse(request.messages[0].text);
    seen.push({ scope: input.scope, projects: input.state.map(project => project.id) });
    await assert.rejects(request.execute('publish', { projectId: 'a', title: 'x', goal: 'y' }), /授权项目/);
    return '只看了项目b';
  });
  h.store.createWorkItem({ projectId: 'a', template: 'development', title: '项目a 的任务', goal: 'g' });
  const main = h.service.main();
  assert.throws(() => say(h, main.id, '越界', { scope: 'c' }), /范围不在/);
  h.service.start();
  const message = say(h, main.id, '项目b 怎么样', { scope: 'b' });
  assert.equal(message.scope, 'b');
  await h.service.idle();
  assert.deepEqual(seen, [{ scope: 'b', projects: ['b'] }]);
  assert.throws(() => say(h, main.id, '项目b 怎么样', { scope: 'a' }), /不同内容/, 'the same send key with another scope is a conflict');
});

test('HTTP: POST /coordination/main, the index names it, proposals are confirmed or declined over the API', async t => {
  const h = fixture(t, async request => {
    await request.execute('publish', { projectId: 'b', title: '补文档', goal: '补 README' });
    return '我提议补文档。';
  });
  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: h.projects, ledger: new UsageLedger(h.db), coordination: h.service });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/coordination${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const main = await call('POST', '/main');
  assert.equal(main.status, 200);
  const index = await call('GET', '/conversations');
  assert.doesNotThrow(() => CoordinationIndexSchema.parse(index.body));
  assert.equal(index.body.mainId, main.body.id);
  h.service.start();
  assert.equal((await call('POST', `/conversations/${main.body.id}/messages`, { body: '补一下文档', clientKey: 'k1', scope: 'b' })).status, 202);
  await h.service.idle();
  const [card] = (await call('GET', `/conversations/${main.body.id}/messages`)).body.proposals;
  assert.equal((await call('POST', `/proposals/${card.id}/confirm`)).body.status, 'confirmed');
  assert.equal(h.store.listWorkItems('b').length, 1);
  assert.equal((await call('POST', `/proposals/${card.id}/decline`)).status, 409);
  assert.equal((await call('POST', '/proposals/none/confirm')).status, 404);
});
