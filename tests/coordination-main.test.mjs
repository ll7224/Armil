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

test('repeating a proposal is idempotent and changing it cannot reuse a visible confirmation', async t => {
  let shown;
  const h = fixture(t, async request => {
    const action = { projectId: 'a', title: '原提议', goal: '先修错误提示' };
    shown = JSON.parse(await request.execute('publish', action));
    const same = JSON.parse(await request.execute('publish', action));
    assert.equal(same.proposalId, shown.proposalId);
    await assert.rejects(async () => {
      const reply = JSON.parse(await request.execute('publish', { ...action, title: '不同提议' }));
      if (reply.error) throw new Error(reply.error);
    }, /已有待确认提议/);
    return '等待确认';
  });
  const main = h.service.main();
  h.service.start();
  const message = say(h, main.id, '修复错误提示');
  await h.service.idle();
  assert.equal(h.service.history(main.id).messages.find(row => row.id === message.id).status, 'replied');
  h.service.confirm(shown.proposalId, 'admin');
  assert.deepEqual(h.store.listWorkItems('a').map(item => item.title), ['原提议']);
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

/** 给任务开一道合并门禁；green 时 CI 与测试都通过 */
function mergeGate(store, title, green = true) {
  const item = store.createWorkItem({ projectId: 'a', template: 'development', title, goal: 'g' });
  const stage = store.listStageTasks(item.id).find(s => s.stageKey === 'merge');
  return store.openGate({ projectId: 'a', workItemId: item.id, stageId: stage.id, gate: 'merge', subject: { prNumber: 1, headSha: `sha-${title}` }, objectVersion: `v-${title}`,
    evidence: green ? { ci: { state: 'success' }, test: { status: 'completed' } } : { ci: { state: 'failure' }, test: null } }).gate;
}

test('总管 writes one read-only piece of advice per group of waiting decisions and marks it stale when the group changes', async t => {
  const requests = [];
  let gates = [];
  const h = fixture(t, async request => {
    requests.push(request);
    const input = JSON.parse(request.messages[0].text);
    await assert.rejects(request.execute('publish', { projectId: 'a', title: 'x', goal: 'y' }), /只能读取/);
    if (input.group === 'merge-ready') return `都只改 README，可以按顺序合并\n- ${input.items.length} 个 PR 的 CI 与测试都通过\n顺序：${gates[1].id}, ${gates[0].id}, 不存在的`;
    return `需要逐个看\n- CI 没通过`;
  });
  h.service.main();
  h.service.start();
  gates = [mergeGate(h.store, 'README 一'), mergeGate(h.store, 'README 二')];
  mergeGate(h.store, '红的', false);
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.service.idle();
  const advice = h.service.advice();
  assert.deepEqual(advice.map(a => [a.group, a.status, a.fresh, a.objects.length]), [['merge', 'done', true, 1], ['merge-ready', 'done', true, 2]]);
  const ready = advice.find(a => a.group === 'merge-ready');
  assert.equal(ready.text, '都只改 README，可以按顺序合并');
  assert.deepEqual(ready.basis, ['2 个 PR 的 CI 与测试都通过']);
  assert.deepEqual(ready.order, [gates[1].id, gates[0].id], 'unknown ids are dropped from the order');
  assert.equal(JSON.parse(requests.find(r => JSON.parse(r.messages[0].text).group === 'merge-ready').messages[0].text).items[0].ci, 'success');
  assert.deepEqual(requests[0].tools.map(tool => tool.name).sort(), ['read_state', 'read_task'], 'only read tools');
  // 组里多了一个：先显示过期，之后重写
  h.service.pause('admin');
  mergeGate(h.store, 'README 三');
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.service.idle();
  const stale = h.service.advice().find(a => a.group === 'merge-ready');
  assert.deepEqual([stale.fresh, stale.status, stale.text, stale.objects.length], [false, 'queued', '都只改 README，可以按顺序合并', 3], 'paused: the old advice stays, marked stale');
  h.service.resume();
  await h.service.idle();
  assert.equal(h.service.advice().find(a => a.group === 'merge-ready').fresh, true);
  // 决定之后组空了，建议随之消失
  for (const gate of h.store.listGates({ status: 'pending' })) h.store.decideGate(gate.id, 'rejected', 'admin', '不合了');
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.service.idle();
  assert.deepEqual(h.service.advice(), []);
});

test('advice without a 总管 conversation is not written, and a failed advice can be retried', async t => {
  let fail = true;
  const h = fixture(t, async () => { if (fail) throw new Error('上游 503'); return '可以合并\n- 都通过'; });
  h.service.start();
  mergeGate(h.store, 'A');
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.service.idle();
  assert.deepEqual(h.service.advice(), [], 'no main conversation, no advice');
  h.service.main();
  mergeGate(h.store, 'B');
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.service.idle();
  const failed = h.service.advice()[0];
  assert.deepEqual([failed.status, failed.error, failed.fresh], ['failed', '上游 503', false]);
  fail = false;
  h.service.retryAdvice('merge-ready');
  await h.service.idle();
  assert.deepEqual([h.service.advice()[0].status, h.service.advice()[0].text], ['done', '可以合并']);
  assert.throws(() => h.service.retryAdvice('merge-ready'), /不能重试/);
});

test('plan advice names the plans that can be approved directly, and only ids it was given', async t => {
  const h = fixture(t, async request => {
    const input = JSON.parse(request.messages[0].text);
    const plan = input.items.find(i => i.projectPlanId);
    return `第 2 版范围清楚，可以批准\n- 每个任务都有验收标准\n建议批准：${plan.projectPlanId}, 编造的`;
  });
  h.service.main();
  h.service.start();
  // 经协调动作的路径登记一份待审项目方案
  const m = say(h, h.service.main().id, '提交方案');
  h.store.executeCoordinationAction(m.id, 'admin', { kind: 'plan', input: JSON.stringify({ kind: 'plan', projectId: 'a', expectedVersion: 0, plan: { content: '## 问题\n慢\n## 范围\n导出\n## 方案\n加缓存\n## 验收条件\n变快', tasks: [{ key: 'a', title: 'A', goal: 'g', acceptance: 'ok', template: 'development', dependsOn: [] }] } }) });
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.service.idle();
  const advice = h.service.advice().find(a => a.group === 'plan');
  assert.deepEqual([advice.text, advice.approve, advice.order], ['第 2 版范围清楚，可以批准', [h.store.listProjectPlans('a')[0].id], undefined]);
});

test('总管 can hand a project question to the product manager and read the project conversation back', async t => {
  const posted = [];
  let h;
  h = fixture(t, async request => {
    const names = request.tools.map(tool => tool.name);
    assert.ok(names.includes('consult_product') && names.includes('read_project_discussion'));
    await assert.rejects(request.execute('consult_product', { projectId: 'c', question: 'x' }), /范围/);
    const out = JSON.parse(await request.execute('consult_product', { projectId: 'a', question: '下一步做什么？' }));
    assert.match(out.note, /等你处理/);
    const history = JSON.parse(await request.execute('read_project_discussion', { projectId: 'a' }));
    assert.ok(Array.isArray(history));
    return '已经交给项目a 的产品经理。';
  });
  h.deps.discussion = { postProject: (projectId, body) => { posted.push([projectId, body]); return { id: 'm1' }; } };
  const main = h.service.main();
  h.service.start();
  say(h, main.id, '项目a 下一步做什么？');
  await h.service.idle();
  assert.deepEqual(posted, [['a', '总管转来的问题：下一步做什么？']]);
});
