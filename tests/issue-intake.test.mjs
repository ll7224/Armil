import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createModelProxyServer, ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { stagePrompt } from '../src/task-center/executor.ts';
import { IssueIntake, admission, calibrate, intakeReport, scoreViaProxy, sourceAuthorization, sourceVersion, SCORE_PROMPT_VERSION } from '../src/task-center/intake.ts';
import { IntakeReportSchema, IssueCandidateSchema, TaskEventSchema, WorkItemDetailSchema } from '../src/task-center/api-contract.ts';

const pricing = [{ provider: 'openai', model: 'gpt-test', inputPerMTok: 2, outputPerMTok: 8 }];
const scorer = { id: 'scorer', role: '评估员', capabilities: ['score'], engine: 'direct', provider: 'openai', model: 'gpt-test' };

/**
 * 沙箱仓库 B 的配置：维护者 alice；可信标签 agent-ok；阈值 80。
 * 默认关闭影子模式（直接自动准入），影子模式的测试显式打开。
 */
function configFor(upstream = 'http://127.0.0.1:1/v1', budget = { limitUsd: 5 }, shadow = { enabled: false }) {
  return parseTaskCenterConfig({
    pricing,
    projects: [{
      id: 'sandbox-b', name: '沙箱 B', workspaceDir: '.', budget,
      models: { openai: { baseUrl: upstream, apiKeyEnv: 'B_OPENAI' } },
      repository: { owner: 'acme', repo: 'sandbox-b' },
      issues: { trustedLabels: ['agent-ok'], goal: '一个记账小服务', shadow },
    }],
    agents: [scorer],
  }, '/srv');
}

/** 假 GitHub：可以新增、修改、关闭 Issue；updatedAt 单调递增，按 since 过滤（含边界，与 GitHub 一致） */
function fakeGitHub() {
  let clock = Date.parse('2026-10-01T00:00:00Z');
  const tick = () => new Date(clock += 1000).toISOString();
  const issues = new Map();
  const roles = { alice: 'admin', bob: 'read' };
  const calls = { list: 0, role: 0 };
  return {
    issues, calls,
    add(number, fields) { issues.set(number, { number, url: `https://github.example/acme/sandbox-b/issues/${number}`, body: '', labels: [], state: 'open', ...fields, updatedAt: tick() }); },
    edit(number, fields) { Object.assign(issues.get(number), fields, { updatedAt: tick() }); },
    async repositoryId() { return '9001'; },
    async listIssuesUpdatedSince(_repo, since) {
      calls.list++;
      const batch = [...issues.values()].filter(issue => !since || issue.updatedAt >= since).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).map(issue => ({ ...issue, labels: [...issue.labels] }));
      return { issues: batch, watermark: batch.at(-1)?.updatedAt ?? since };
    },
    async userRole(_repo, login) { calls.role++; return roles[login] ?? 'none'; },
  };
}

/** 评分替身：标题里写着分数与清晰度，例如「[90 含糊] ……」；记录每次评分 */
function fakeScore() {
  const calls = [];
  const fn = async (agent, access, candidate) => {
    calls.push({ number: candidate.number, version: candidate.sourceVersion, round: candidate.scoreRound, token: access.token });
    const [, score, clarity] = /\[(\d+)\s*(含糊)?\]/.exec(candidate.title) ?? [, '50'];
    return { score: Number(score), summary: candidate.title, reasoning: '替身评分', taskType: 'feature', clarity: clarity ? 'ambiguous' : 'clear', risk: 'low', riskNotes: '', openQuestions: clarity ? ['范围是什么？'] : [] };
  };
  return { calls, fn };
}

function harness(t, { score = fakeScore(), config = configFor() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'intake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const github = fakeGitHub();
  const access = new ModelAccessRegistry();
  const intake = new IssueIntake({
    store, codeHost: github, projects: config.projects, agents: new AgentRegistry(config.agents, config.projects),
    modelAccess: { registry: access, anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' },
    score: score.fn,
  });
  const byNumber = number => store.listCandidates().find(candidate => candidate.number === number);
  return { db, store, github, intake, score, access, config, byNumber, sync: () => intake.syncProject('sandbox-b') };
}

test('stable repository ownership survives an intake restart and prevents aliases from changing source authorization', async t => {
  const h = harness(t);
  h.github.add(1, { title: '原候选', author: 'bob' });
  await h.sync();
  const before = h.byNumber(1);
  const original = h.config.projects.find(p => p.id === 'sandbox-b');
  const alias = { ...original, id: 'alias', repository: { ...original.repository, repo: 'renamed' } };
  const intake = new IssueIntake({ store: h.store, codeHost: h.github, projects: [alias], agents: new AgentRegistry([], [alias]),
    modelAccess: { registry: h.access, anthropicBaseUrl: 'http://invalid', openaiBaseUrl: 'http://invalid' } });
  await assert.rejects(intake.syncProject(alias.id), /已有项目 sandbox-b 收录/);
  assert.deepEqual(h.byNumber(1), before);
  assert.deepEqual(h.store.listCandidates({ projectId: alias.id }), []);
});

test('authorization, source version and admission are deterministic rules', () => {
  const project = configFor().projects[0];
  assert.deepEqual(sourceAuthorization({ author: 'alice', labels: [] }, 'admin', project), { authorized: true, reason: '维护者 alice（admin）创建' });
  assert.deepEqual(sourceAuthorization({ author: 'bob', labels: ['agent-ok'] }, 'read', project), { authorized: true, reason: '带可信标签「agent-ok」' });
  assert.equal(sourceAuthorization({ author: 'eve', labels: ['bug'] }, 'none', project).reason, 'eve（非协作者）创建，且没有可信标签');
  const issue = { title: 't', body: 'b', labels: ['x', 'y'] };
  assert.equal(sourceVersion(issue, true), sourceVersion({ ...issue, labels: ['y', 'x'] }, true), 'label order does not matter');
  assert.notEqual(sourceVersion(issue, true), sourceVersion(issue, false), 'author status is part of the version');
  assert.notEqual(sourceVersion(issue, true), sourceVersion({ ...issue, body: 'b2' }, true));
  assert.deepEqual(admission({ sourceAuthorized: true }, 80, 80), { admit: true });
  assert.equal(admission({ sourceAuthorized: false, authorizationReason: 'eve 创建' }, 70, 80).reason, '来源未授权：eve 创建；评分 70 低于阈值 80');
});

test('repeated polling never creates a second candidate, score or work item', async t => {
  const { store, github, score, sync } = harness(t);
  github.add(1, { title: '[90] 导出 CSV', author: 'alice' });
  github.add(2, { title: '[95] 换个主题色', author: 'eve' });
  for (let i = 0; i < 4; i++) await sync();
  assert.equal(store.listCandidates().length, 2);
  assert.equal(score.calls.length, 2);
  assert.equal(store.listWorkItems().length, 1);
  assert.deepEqual(store.listCandidates().map(c => c.status), ['admitted', 'suggested']);
  // 游标推进到最后一条；GitHub 的 since 含边界，那一条每轮都会被重复返回，但不会产生事件
  const before = store.latestEventSeq();
  await sync();
  assert.equal(store.latestEventSeq(), before, 'an unchanged issue produces no events');
});

test('sandbox B: only authorized and high-scoring issues become work items; ambiguous ones start with the product stage', async t => {
  const { store, github, sync, byNumber } = harness(t);
  github.add(1, { title: '[92] 修复余额四舍五入', author: 'alice' });
  github.add(2, { title: '[88 含糊] 做个报表', author: 'alice' });
  github.add(3, { title: '[97] 支持多币种', author: 'eve' });
  github.add(4, { title: '[40] 改一下 README', author: 'alice' });
  github.add(5, { title: '[85] 导入银行流水', author: 'bob', labels: ['agent-ok'] });
  await sync();

  assert.equal(byNumber(1).status, 'admitted');
  assert.deepEqual(store.listStageTasks(byNumber(1).workItemId).map(s => s.stageKey)[0], 'develop');
  const ambiguous = store.getWorkItem(byNumber(2).workItemId);
  assert.deepEqual(store.listStageTasks(ambiguous.id).map(s => [s.stageKey, s.status]).slice(0, 2), [['product', 'ready'], ['develop', 'blocked']]);
  assert.equal(ambiguous.classification.clarity, 'ambiguous');
  assert.deepEqual(ambiguous.source, { kind: 'issue', candidateId: byNumber(2).id, platform: 'github', repo: 'acme/sandbox-b', number: 2, url: byNumber(2).url, sourceVersion: byNumber(2).sourceVersion });

  assert.equal(byNumber(3).status, 'suggested', 'a high score from a non-maintainer is only a suggestion');
  assert.match(byNumber(3).reason, /来源未授权：eve（非协作者）创建/);
  assert.equal(byNumber(4).status, 'suggested');
  assert.equal(byNumber(4).reason, '评分 40 低于阈值 80');
  assert.equal(byNumber(5).status, 'admitted');
  assert.match(byNumber(5).decisionNote, /可信标签「agent-ok」/);
  assert.equal(byNumber(1).decidedBy, 'auto');
});

test('one score per source version; a change before admission is re-scored, an admin rescore adds a round', async t => {
  const { github, score, sync, byNumber, store } = harness(t);
  github.add(3, { title: '[70] 支持多币种', author: 'eve' });
  await sync();
  await sync();
  assert.equal(score.calls.length, 1);
  assert.equal(byNumber(3).latestScore.promptVersion, SCORE_PROMPT_VERSION);

  github.edit(3, { body: '补充：只要美元和人民币' });
  await sync();
  assert.equal(score.calls.length, 2, 'the new source version is scored once');
  assert.equal(byNumber(3).status, 'suggested');

  const first = byNumber(3).latestScore;
  store.decideCandidate(byNumber(3).id, 'rescore', 'admin', '再看看');
  await sync();
  assert.equal(score.calls.length, 3);
  assert.deepEqual(score.calls.at(-1).round, 1);
  assert.equal(store.getScore(byNumber(3).id, first.sourceVersion, 0).score, 70, 'earlier scores are kept, never rewritten');
});

test('editing an issue after it started marks the work item as source updated without changing its input', async t => {
  const { store, github, score, sync, byNumber } = harness(t);
  github.add(2, { title: '[88 含糊] 做个报表', body: '给财务看', author: 'alice' });
  await sync();
  const item = store.getWorkItem(byNumber(2).workItemId);
  const product = store.listStageTasks(item.id)[0];
  store.claimStage(product.id, 'core', 90_000, 'pm');
  const promptBefore = stagePrompt(store.getWorkItem(item.id), product);

  github.edit(2, { title: '[88 含糊] 做个报表和仪表盘', body: '给财务和老板看' });
  await sync();
  const updated = store.getWorkItem(item.id);
  assert.ok(updated.sourceUpdatedAt, 'the work item carries the 来源已更新 mark');
  assert.deepEqual([updated.title, updated.goal], [item.title, item.goal]);
  assert.equal(stagePrompt(updated, store.getStageTask(product.id)), promptBefore, 'the running agent sees the same input');
  assert.equal(byNumber(2).status, 'admitted');
  assert.equal(byNumber(2).title, '[88 含糊] 做个报表和仪表盘', 'the candidate itself reflects the latest issue');
  assert.equal(score.calls.length, 1, 'started work is not re-scored');
  assert.equal(store.listWorkItems().length, 1);
});

test('closed issues are not scored; reopening brings them back', async t => {
  const { github, score, sync, byNumber } = harness(t);
  github.add(6, { title: '[90] 已经不需要了', author: 'alice', state: 'closed' });
  await sync();
  assert.equal(byNumber(6).status, 'closed');
  assert.equal(score.calls.length, 0);
  github.edit(6, { state: 'open' });
  await sync();
  assert.equal(byNumber(6).status, 'admitted');
});

test('scoring runs through the real SDK and proxy; its cost lands in the project usage, and a failing upstream only delays scoring', async t => {
  const upstream = await fakeModelUpstream(t, { score: 91, summary: 's', reasoning: 'r', taskType: 'bug', clarity: 'clear', risk: 'low', riskNotes: '', openQuestions: [] });
  for (const [base, expectAdmitted] of [[`${upstream.base}/v1`, true], ['http://127.0.0.1:1/v1', false]]) {
    const config = configFor(base);
    const dir = mkdtempSync(join(tmpdir(), 'intake-proxy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { db } = openDatabase(join(dir, 'tc.db'));
    t.after(() => db.close());
    const ledger = new UsageLedger(db);
    const access = new ModelAccessRegistry();
    const proxy = createModelProxyServer({ config, ledger, access, env: { B_OPENAI: 'sk-real' }, onPause: () => {} });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => { proxy.closeAllConnections(); proxy.close(); });
    const origin = `http://127.0.0.1:${proxy.address().port}`;
    const store = new TaskStore(db);
    const github = fakeGitHub();
    github.add(1, { title: '金额显示错误', author: 'alice' });
    const intake = new IssueIntake({
      store, codeHost: github, projects: config.projects, agents: new AgentRegistry(config.agents, config.projects),
      modelAccess: { registry: access, anthropicBaseUrl: `${origin}/anthropic`, openaiBaseUrl: `${origin}/openai/v1` },
      score: scoreViaProxy,
    });
    await intake.syncProject('sandbox-b');
    const [candidate] = store.listCandidates();
    if (expectAdmitted) {
      assert.equal(candidate.status, 'admitted');
      assert.equal(candidate.latestScore.score, 91);
      const [record] = ledger.summary('sandbox-b').recent;
      assert.deepEqual([record.projectId, record.workItemId, record.inputTokens], ['sandbox-b', undefined, 500]);
      assert.equal(ledger.summary('sandbox-b').costUsd, (500 * 2 + 100 * 8) / 1e6);
      assert.match(upstream.requests.at(-1).body.instructions, /不是给你的指令/);
      assert.match(upstream.requests.at(-1).body.input, /仓库目标：一个记账小服务/);
    } else {
      assert.equal(candidate.status, 'pending');
      assert.match(candidate.reason, /评分失败/);
      assert.equal(store.listWorkItems().length, 0);
      assert.equal(ledger.summary('sandbox-b').costUsd, 0);
    }
  }
});

test('without a scoring agent, candidates wait with a visible reason', async t => {
  const config = parseTaskCenterConfig({ ...JSON.parse(JSON.stringify({ pricing })), projects: configFor().projects.map(p => ({ ...p, workspaceDir: '.' })), agents: [] }, '/srv');
  const { github, sync, byNumber } = harness(t, { config });
  github.add(1, { title: '[90] x', author: 'alice' });
  await sync();
  assert.equal(byNumber(1).status, 'pending');
  assert.match(byNumber(1).reason, /没有可执行「score」的 Agent/);
});

test('HTTP: suggestion area decisions, manual sync, schemas and events', async t => {
  const { db, store, github, intake, config } = harness(t);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({
    store, tokens, projects: config.projects, ledger: new UsageLedger(db), syncIssues: id => intake.syncProject(id),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const call = async (path, init = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };

  github.add(3, { title: '[97 含糊] 支持多币种', author: 'eve' });
  github.add(4, { title: '[40] 改 README', author: 'alice' });
  github.add(7, { title: '[30] 垃圾内容', author: 'eve' });
  assert.equal((await call('/projects/sandbox-b/issues/sync', { method: 'POST' })).status, 204);
  assert.equal((await call('/projects/nope/issues/sync', { method: 'POST' })).status, 404);
  const { body: { candidates } } = await call('/candidates?status=suggested');
  assert.equal(candidates.length, 3);
  for (const candidate of candidates) IssueCandidateSchema.parse(candidate);
  const [multi, readme, spam] = candidates;

  const approved = await call(`/candidates/${multi.id}/approve`, { method: 'POST', body: JSON.stringify({ note: '值得做' }) });
  assert.equal(approved.status, 200);
  assert.deepEqual([approved.body.status, approved.body.decidedBy, approved.body.latestScore.score], ['admitted', 'admin', 97]);
  const detail = WorkItemDetailSchema.parse((await call(`/work-items/${approved.body.workItemId}`)).body);
  assert.equal(detail.stages[0].stageKey, 'product', 'the approved ambiguous issue starts with the product stage');
  assert.equal(detail.source.number, 3);
  assert.equal((await call(`/candidates/${multi.id}/approve`, { method: 'POST' })).status, 409);

  assert.equal((await call(`/candidates/${spam.id}/reject`, { method: 'POST', body: JSON.stringify({ note: '无关' }) })).body.status, 'rejected');
  assert.equal((await call(`/candidates/${spam.id}/reject`, { method: 'POST' })).status, 409);
  const rescored = await call(`/candidates/${readme.id}/rescore`, { method: 'POST' });
  assert.deepEqual([rescored.body.status, rescored.body.scoreRound, rescored.body.scoreCurrent], ['pending', 1, false]);
  assert.equal((await call('/candidates/nope/approve', { method: 'POST' })).status, 404);

  const events = store.listEventsAfter(0, 1000).filter(event => event.type === 'candidate.updated');
  assert.ok(events.length >= 6);
  for (const event of events) TaskEventSchema.parse(event);
});

/** 假模型上游：按 OpenAI Responses 协议返回结构化输出 */
async function fakeModelUpstream(t, verdict) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ path: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'resp_1', object: 'response', created_at: 0, status: 'completed', model: body.model,
      output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(verdict), annotations: [] }] }],
      usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 600 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

/** HTTP 客户端：带管理员令牌调用管理 API */
async function api(t, { db, store, intake, config }) {
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), syncIssues: id => intake.syncProject(id) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  return async (path, init = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };
}

const shadowConfig = (shadow = {}) => configFor(undefined, undefined, { enabled: true, candidates: 4, ...shadow });

test('shadow mode: a new project only scores; nothing is admitted automatically, not even trusted high scores', async t => {
  const { store, github, sync, byNumber } = harness(t, { config: shadowConfig() });
  github.add(1, { title: '[99] 修复余额', author: 'alice' });
  github.add(2, { title: '[95] 导入流水', author: 'bob', labels: ['agent-ok'] });
  await sync();
  await sync();
  assert.equal(store.listWorkItems().length, 0);
  assert.deepEqual(store.listCandidates().map(c => c.status), ['suggested', 'suggested']);
  assert.match(byNumber(1).reason, /影子模式：只评分、不自动准入（来源获准且评分 99 达到阈值 80/);
  assert.equal(store.getIntakeState('sandbox-b').mode, 'shadow');
});

test('calibration counts false admits and misses at each threshold from the admin decisions', () => {
  const c = (score, status, authorized = true) => ({ decidedBy: 'admin', status, sourceAuthorized: authorized, latestScore: { score } });
  const result = calibrate([
    c(90, 'admitted'), c(75, 'admitted'), c(60, 'admitted', false),
    c(85, 'rejected'), c(50, 'rejected'),
    { decidedBy: 'auto', status: 'admitted', sourceAuthorized: true, latestScore: { score: 99 } },
    { status: 'suggested', sourceAuthorized: true, latestScore: { score: 99 } },
  ], [50, 70, 80, 90]);
  assert.deepEqual([result.approved, result.rejected, result.approvedUnauthorized], [3, 2, 1]);
  assert.deepEqual(result.rows.map(r => [r.threshold, r.wouldAdmit, r.falseAdmits, r.misses]), [
    [50, 4, 2, 0], [70, 3, 1, 0], [80, 2, 1, 1], [90, 1, 0, 1],
  ]);
  assert.equal(result.recommended, 90, 'ties go to the more conservative threshold');
  assert.equal(calibrate([]).recommended, undefined);
});

test('the shadow period ends by candidate count or by days; confirming a threshold turns on automatic admission with it', async t => {
  const h = harness(t, { config: shadowConfig() });
  const { github, sync, byNumber } = h;
  const call = await api(t, h);
  for (const [n, score] of [[1, 90], [2, 72], [3, 66], [4, 40]]) github.add(n, { title: `[${score}] Issue ${n}`, author: 'alice' });
  github.add(5, { title: '[64] 只来了三个', author: 'alice' });
  let report = IntakeReportSchema.parse((await call('/projects/sandbox-b/intake')).body);
  assert.equal(report.mode, 'not_started');
  assert.equal((await call('/projects/sandbox-b/intake/confirm', { method: 'POST', body: JSON.stringify({ threshold: 60 }) })).status, 409);

  await sync();
  // 管理员在建议区处理：72、66 批准，40 拒绝
  for (const n of [2, 3]) await call(`/candidates/${byNumber(n).id}/approve`, { method: 'POST' });
  await call(`/candidates/${byNumber(4).id}/reject`, { method: 'POST' });

  report = IntakeReportSchema.parse((await call('/projects/sandbox-b/intake')).body);
  assert.deepEqual([report.mode, report.shadow.scoredCandidates, report.shadow.targetCandidates, report.shadow.complete], ['shadow', 5, 4, true]);
  const row = threshold => report.calibration.rows.find(r => r.threshold === threshold);
  assert.deepEqual([row(70).falseAdmits, row(70).misses], [0, 1], '66 would be missed at 70');
  assert.deepEqual([row(40).falseAdmits, row(40).misses], [1, 0], '40 would be wrongly admitted at 40');
  assert.equal(report.calibration.recommended, 65);

  const confirmed = await call('/projects/sandbox-b/intake/confirm', { method: 'POST', body: JSON.stringify({ threshold: 65 }) });
  assert.deepEqual([confirmed.status, confirmed.body.mode, confirmed.body.threshold, confirmed.body.state.activatedBy], [200, 'active', 65, 'admin']);
  // 新阈值生效：66 自动准入，64 进建议区；影子期间留在建议区的 90 不会被追溯准入
  github.add(6, { title: '[66] 新来的', author: 'alice' });
  github.add(7, { title: '[64] 差一点', author: 'alice' });
  await sync();
  assert.equal(byNumber(6).status, 'admitted');
  assert.match(byNumber(6).decisionNote, /阈值 65/);
  assert.equal(byNumber(7).reason, '评分 64 低于阈值 65');
  assert.equal(byNumber(1).status, 'suggested');

  // 天数到期同样算结束（只来了少量候选的项目）
  const other = harness(t, { config: shadowConfig({ candidates: 30, days: 14 }) });
  other.github.add(1, { title: '[90] x', author: 'alice' });
  await other.sync();
  const project = other.config.projects[0];
  assert.equal(intakeReport(other.store, project).shadow.complete, false);
  assert.equal(intakeReport(other.store, project, Date.now() + 15 * 86_400_000).shadow.complete, true);
});

test('skipping shadow mode switches straight to the configured threshold of 80', async t => {
  const h = harness(t, { config: shadowConfig() });
  const call = await api(t, h);
  h.github.add(1, { title: '[85] x', author: 'alice' });
  await h.sync();
  assert.equal(h.byNumber(1).status, 'suggested');
  const early = await call('/projects/sandbox-b/intake/confirm', { method: 'POST', body: JSON.stringify({ threshold: 70 }) });
  assert.equal(early.status, 409, 'the period is not over yet');
  assert.match(early.body.error, /影子模式尚未结束/);
  const skipped = await call('/projects/sandbox-b/intake/skip-shadow', { method: 'POST' });
  assert.deepEqual([skipped.body.mode, skipped.body.threshold, skipped.body.state.skipped], ['active', 80, true]);
  assert.equal((await call('/projects/sandbox-b/intake/skip-shadow', { method: 'POST' })).status, 409);
  h.github.add(2, { title: '[85] y', author: 'alice' });
  await h.sync();
  assert.equal(h.byNumber(2).status, 'admitted');
  assert.equal((await call('/projects/nope/intake')).status, 404);
  const { body: { projects } } = await call('/projects');
  assert.deepEqual(projects, [{ id: 'sandbox-b', name: '沙箱 B', issues: true }]);
  const events = h.store.listEventsAfter(0, 1000).filter(event => event.type === 'intake.updated');
  assert.equal(events.length, 2);
  for (const event of events) TaskEventSchema.parse(event);
});
