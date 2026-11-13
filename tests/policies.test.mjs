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
import { LOW_RISK_LINES, PolicyEngine } from '../src/task-center/policies.ts';
import { PoliciesSchema, PolicyActionSchema, TaskEventSchema } from '../src/task-center/api-contract.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';

const projects = ['a', 'b'].map(id => ({ id, name: `项目${id}`, workspaceDir: process.cwd(), maxConcurrency: 1, models: {} }));

/**
 * 审批规则的测试环境：时钟可拨；grace 为登记到执行的间隔（缺省 0，立即到期）。
 * control 记下受阻重试的调用，再交给存储层执行。
 */
function harness(t, { grace = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'policies-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = Date.parse('2026-11-13T10:00:00.000Z');
  const store = new TaskStore(db, () => clock);
  const controls = [];
  const engine = new PolicyEngine({ db, store, projects, graceMs: grace, now: () => clock,
    control: async (id, action, input, actor) => { controls.push({ id, action, input, actor }); store.controlWorkItem(id, action, input, actor); } });
  return { db, store, engine, controls, advance: ms => { clock += ms; } };
}

/** 一个停在合并门禁的开发任务；evidence 覆盖默认的低风险证据 */
function mergeGate(store, { project = 'a', lines = 37, evidence = {}, version = 'sha1' } = {}) {
  const item = store.createWorkItem({ projectId: project, template: 'development', title: `合并 ${lines} 行`, goal: 'g' });
  const stage = store.listStageTasks(item.id).find(s => s.stageKey === 'merge');
  const { gate } = store.openGate({ projectId: project, workItemId: item.id, stageId: stage.id, gate: 'merge', subject: { prNumber: 1, headSha: version }, objectVersion: version,
    evidence: { ci: { state: 'success' }, test: { status: 'completed' }, diff: { headSha: version, files: 2, lines, binary: false }, ...evidence } });
  return { item, stage, gate };
}

/** 认领并让阶段转为待人处理 */
function blocked(store, reason, template = 'standalone-test') {
  const item = store.createWorkItem({ projectId: 'a', template, title: '受阻', goal: 'g' });
  const stage = store.listStageTasks(item.id)[0];
  store.claimStage(stage.id, 'core', 60_000, 'tester');
  store.markNeedsAttention(stage.id, 'core', reason);
  return { item, stage: store.getStageTask(stage.id) };
}

test('rules are off by default, can be switched per project, and locked categories cannot be opened', t => {
  const { engine } = harness(t);
  assert.ok(engine.policies().every(p => !p.enabled));
  assert.equal(engine.policies().length, projects.length * 4);
  engine.setPolicy('a', 'merge-low-risk', true, 'admin');
  assert.equal(engine.enabled('a', 'merge-low-risk'), true);
  assert.equal(engine.enabled('b', 'merge-low-risk'), false, 'per project');
  assert.throws(() => engine.setPolicy('a', 'release', true, 'admin'), error => error.status === 400 && /锁定/.test(error.message));
  assert.throws(() => engine.setPolicy('a', 'delivery', true, 'admin'), error => error.status === 400);
  assert.throws(() => engine.setPolicy('zzz', 'merge-low-risk', true, 'admin'), error => error.status === 404);
});

test('low-risk merges are scheduled with their conditions, can be revoked in the grace period, and executed by policy afterwards', async t => {
  const h = harness(t, { grace: 5 * 60_000 });
  const small = mergeGate(h.store);
  mergeGate(h.store, { lines: LOW_RISK_LINES + 1 });
  mergeGate(h.store, { evidence: { ci: { state: 'failure' } } });
  mergeGate(h.store, { evidence: { mergeError: '冲突' } });
  mergeGate(h.store, { evidence: { diff: undefined } });
  const withFinding = mergeGate(h.store);
  h.store.openEscalation({ projectId: 'a', workItemId: withFinding.item.id, stageId: withFinding.stage.id, attempt: 1, kind: 'delivery', subject: '.github/workflows/ci.yml', detail: '改了 CI' });
  h.engine.discover();
  assert.deepEqual(h.engine.actions(), [], 'nothing happens while the rule is off');
  h.engine.setPolicy('a', 'merge-low-risk', true, 'admin');
  await h.engine.idle();
  const [scheduled, ...others] = h.engine.actions();
  assert.equal(others.length, 0, 'only the small, green, clean merge qualifies');
  assert.doesNotThrow(() => PolicyActionSchema.parse(scheduled));
  assert.deepEqual([scheduled.status, scheduled.targetId, scheduled.rule], ['scheduled', small.gate.id, 'merge-low-risk']);
  assert.ok(scheduled.conditions.includes('改动 37 行（2 个文件），不超过 200 行'));
  assert.equal(h.store.getGate(small.gate.id).status, 'pending', 'not executed inside the grace period');
  // 撤销：留给你，之后不再登记
  assert.equal(h.engine.revoke(scheduled.id, 'admin').status, 'revoked');
  h.advance(10 * 60_000);
  h.engine.wake(); await h.engine.idle();
  assert.equal(h.store.getGate(small.gate.id).status, 'pending');
  assert.equal(h.engine.actions().length, 1, 'the same object version is never scheduled twice');
  // 另一个满足条件的：到期后由规则批准
  const next = mergeGate(h.store, { version: 'sha2' });
  h.engine.wake(); await h.engine.idle();
  h.advance(5 * 60_000);
  h.engine.wake(); await h.engine.idle();
  const gate = h.store.getGate(next.gate.id);
  assert.deepEqual([gate.status, gate.decidedBy], ['approved', 'policy:merge-low-risk']);
  assert.match(gate.decisionNote, /按审批规则代办：CI 通过/);
  assert.equal(h.engine.actions({ workItemId: next.item.id })[0].status, 'done');
  assert.throws(() => h.engine.revoke(h.engine.actions({ workItemId: next.item.id })[0].id, 'admin'), /已经执行，不能撤销/);
  for (const event of h.store.listEventsAfter(0)) TaskEventSchema.parse(event);
  assert.ok(h.store.listWorkItemEvents(next.item.id).some(event => event.type === 'policy_action.updated'), 'the task history carries its policy actions');
});

test('a scheduled action re-checks its object before executing: changed versions and turned-off rules are skipped', async t => {
  const h = harness(t, { grace: 60_000 });
  h.engine.setPolicy('a', 'merge-low-risk', true, 'admin');
  const first = mergeGate(h.store);
  h.engine.wake(); await h.engine.idle();
  // 你在执行前自己拒绝了：到期时核对发现已经处理过
  h.store.decideGate(first.gate.id, 'rejected', 'admin', '先不合');
  h.advance(2 * 60_000);
  h.engine.wake(); await h.engine.idle();
  const second = mergeGate(h.store, { version: 'sha9' });
  h.engine.wake(); await h.engine.idle();
  h.engine.setPolicy('a', 'merge-low-risk', false, 'admin');
  h.advance(2 * 60_000);
  h.engine.wake(); await h.engine.idle();
  const byGate = new Map(h.engine.actions().map(a => [a.targetId, a]));
  assert.deepEqual([byGate.get(first.gate.id).status, byGate.get(first.gate.id).reason], ['skipped', '已由其他决定处理']);
  assert.deepEqual([byGate.get(second.gate.id).status, byGate.get(second.gate.id).reason], ['revoked', '规则已关闭']);
  assert.equal(h.store.getGate(second.gate.id).status, 'pending');
});

test('network access to a host you approved before in the same project is approved by policy; new hosts wait for you', async t => {
  const h = harness(t);
  const before = blocked(h.store, '等待越界请求');
  const { escalation: earlier } = h.store.openEscalation({ projectId: 'a', workItemId: before.item.id, stageId: before.stage.id, attempt: 1, kind: 'network', subject: 'registry.npmjs.org', detail: '装依赖' });
  h.store.decideEscalation(earlier.id, 'approved', '可以', 'admin');
  h.engine.setPolicy('a', 'escalation-known-host', true, 'admin');
  const later = blocked(h.store, '等待越界请求');
  const { escalation: known } = h.store.openEscalation({ projectId: 'a', workItemId: later.item.id, stageId: later.stage.id, attempt: 1, kind: 'network', subject: 'REGISTRY.npmjs.org', detail: '装依赖' });
  const { escalation: fresh } = h.store.openEscalation({ projectId: 'a', workItemId: later.item.id, stageId: later.stage.id, attempt: 1, kind: 'network', subject: 'evil.example.com', detail: '?' });
  h.engine.wake(); await h.engine.idle();
  assert.deepEqual([h.store.getEscalation(known.id).status, h.store.getEscalation(known.id).decidedBy], ['approved', 'policy:escalation-known-host']);
  assert.equal(h.store.getEscalation(fresh.id).status, 'pending');
});

test('a retryable blocked stage is retried once by policy; reasons that need a person are left alone', async t => {
  const h = harness(t);
  h.engine.setPolicy('a', 'blocked-retry', true, 'admin');
  const limited = blocked(h.store, '上游 429：模型限流，重试后仍失败');
  const other = blocked(h.store, '测试结论不可信：测试阶段改过代码');
  h.engine.wake(); await h.engine.idle();
  assert.deepEqual(h.controls.map(c => [c.id, c.action, c.actor]), [[limited.item.id, 'retry', 'policy:blocked-retry']]);
  assert.match(h.controls[0].input.note, /受阻原因可以重试：上游 429/);
  assert.equal(h.store.getStageTask(limited.stage.id).status, 'ready');
  assert.equal(h.store.getStageTask(other.stage.id).status, 'needs_attention');
  // 同一阶段又受阻：不再代办第二次
  h.store.claimStage(limited.stage.id, 'core', 60_000, 'tester');
  h.store.markNeedsAttention(limited.stage.id, 'core', '上游 429：模型限流');
  h.engine.wake(); await h.engine.idle();
  assert.equal(h.controls.length, 1);
});

test('总管 drafts clarification answers only from sources; a round it cannot fully answer stays with you', async t => {
  const h = harness(t);
  const model = async request => {
    const input = JSON.parse(request.messages[0].text);
    await assert.rejects(request.execute('publish', { projectId: 'a', title: 'x', goal: 'y' }), /只能读取/);
    if (input.questions.length === 2) return '答 1：只要 CSV\n出处 1：任务背景写明只导出 CSV\n答 2：不知道\n出处 2：';
    return '答 1：按 UTF-8\n出处 1：第 1 轮澄清第 1 题的回答';
  };
  const agents = new AgentRegistry([{ id: 'coordinator', role: '总管', capabilities: ['coordinate'], engine: 'direct', provider: 'anthropic', model: 'm', connectionId: 'connection', maxConcurrency: 1, skills: [] }],
    projects, [{ id: 'connection', provider: 'anthropic', apiKeyEnv: 'TEST_KEY', headers: {} }], { TEST_KEY: 'test-only' });
  const service = new CoordinationService({ db: h.db, store: h.store, agents, projects, policies: h.engine, model,
    modelAccess: { registry: new ModelAccessRegistry(), anthropicBaseUrl: 'http://invalid', openaiBaseUrl: 'http://invalid/v1' } });
  t.after(() => service.stop());
  service.main();
  h.engine.setPolicy('a', 'clarification', true, 'admin');
  const clarify = questions => {
    const item = h.store.createWorkItem({ projectId: 'a', template: 'product-analysis', title: '导出', goal: 'g', background: '只导出 CSV' });
    const stage = h.store.listStageTasks(item.id)[0];
    h.store.claimStage(stage.id, 'core', 60_000, 'pm');
    return h.store.submitClarification({ projectId: 'a', workItemId: item.id, stageId: stage.id, attempt: 1, questions });
  };
  const hard = clarify(['导出哪些格式？', '要不要加密？']);
  const easy = clarify(['用什么编码？']);
  service.start();
  service.nudge();
  await new Promise(resolve => setTimeout(resolve, 20));
  await service.idle();
  h.engine.wake(); await h.engine.idle();
  const byArtifact = new Map(h.engine.actions().map(a => [a.targetId, a]));
  assert.deepEqual([byArtifact.get(hard.id).status, byArtifact.get(hard.id).reason], ['skipped', '总管在资料里找不到第 2 题的答案，这一轮留给你']);
  const answered = byArtifact.get(easy.id);
  assert.equal(answered.status, 'done');
  assert.deepEqual(answered.evidence.answers, [{ answer: '按 UTF-8', source: '第 1 轮澄清第 1 题的回答' }]);
  const artifact = h.store.listArtifacts({ kind: 'clarification' }).find(a => a.id === easy.id);
  assert.deepEqual(artifact.answers, ['按 UTF-8']);
  assert.equal(h.store.listArtifacts({ kind: 'clarification' }).find(a => a.id === hard.id).status, 'pending', 'the hard round still waits for you');
});

test('HTTP: read the rule table, switch a rule, revoke a scheduled action', async t => {
  const h = harness(t, { grace: 60_000 });
  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects, ledger: new UsageLedger(h.db), policies: h.engine });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/policies${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const read = await call('GET', '');
  assert.doesNotThrow(() => PoliciesSchema.parse(read.body));
  assert.ok(read.body.catalog.some(entry => entry.category === '发布' && entry.locked));
  assert.equal((await call('PUT', '', { projectId: 'a', rule: 'release', enabled: true })).status, 400);
  assert.equal((await call('PUT', '', { projectId: 'a', rule: 'merge-low-risk', enabled: true })).status, 200);
  mergeGate(h.store);
  h.engine.wake(); await h.engine.idle();
  const [action] = (await call('GET', '')).body.actions;
  assert.equal((await call('POST', `/actions/${action.id}/revoke`)).body.status, 'revoked');
  assert.equal((await call('POST', '/actions/none/revoke')).status, 404);
});
