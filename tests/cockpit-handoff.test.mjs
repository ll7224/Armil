import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { AttachmentStore, publicAttachment } from '../src/task-center/attachments.ts';
import { CockpitSchema, SessionHandoffResponseSchema } from '../src/task-center/api-contract.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(check) {
  const end = Date.now() + 25_000;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('Timed out waiting for session handoff'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
async function harness(t, goal = '准备完成后交给其他 Agent', options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-handoff-')); const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Handoff probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 3 }], agents: options.agents ?? [
    { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'], permissionMode: 'default' },
    { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'], permissionMode: 'auto' },
    { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'], permissionMode: 'bypassPermissions' },
  ] }, root);
  const { db } = openDatabase(join(root, 'core.db')); const store = new TaskStore(db);
  const attachments = new AttachmentStore(config.dataDir);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')], agyCommand: [process.execPath, resolve('tests/fixtures/agy-acp.cjs')],
    env: { HOME: join(root, 'home'), CODEX_HOME: join(root, 'home', '.codex'), CLAUDE_CONFIG_DIR: join(root, 'claude-home'), COCKPIT_FIXTURE_DELAY_MS: '20' } });
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'handoff-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 3 });
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, controls: scheduler, liveInput: local, attachments,
    cockpit: { executor: local, projectId: 'p', agents: config.agents }, engineOf: id => config.agents.find(agent => agent.id === id)?.engine });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const initialAttachments = options.attachments ? options.attachments(attachments) : [];
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '转交来源', goal, model: 'sonnet', requestedAgents: { develop: 'claude' },
    ...(initialAttachments.length ? { attachments: initialAttachments } : {}) });
  const stageId = store.listStageTasks(item.id)[0].id;
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage).catch(() => {});
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  const stage = () => store.getStageTask(stageId); const session = () => local.session(stage());
  const handoff = (body, attempt = stage().attempts) => request(`/stages/${stageId}/handoff?attempt=${attempt}`, body);
  scheduler.start();
  return { root, source, config, db, store, attachments, local, scheduler, item, stageId, stage, session, request, handoff };
}

test('handoff starts a different agent from the full frozen tree, includes context, and leaves the source intact', async t => {
  const h = await harness(t); await until(() => h.session().canAccept);
  const original = h.session(); const worktree = original.worktree;
  writeFileSync(join(worktree, 'README.md'), 'staged\n'); git(worktree, 'add', 'README.md');
  writeFileSync(join(worktree, 'README.md'), 'working\n'); writeFileSync(join(worktree, 'untracked.txt'), 'uncommitted result\n');
  await h.local.sendInput(h.stage(), '已检查，可以转交', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().canAccept);
  const before = { status: git(worktree, 'status', '--porcelain=v1'), staged: git(worktree, 'show', ':README.md'), head: git(worktree, 'rev-parse', 'HEAD'), branch: git(worktree, 'branch', '--show-current') };
  const counts = h.store.cockpitTodayInterventionCounts('p');
  const reply = await h.handoff({ requestId: randomUUID(), agentId: 'codex', round: 2, note: '请独立复核并补测试。' });
  assert.equal(reply.status, 201, JSON.stringify(reply.body)); SessionHandoffResponseSchema.parse(reply.body);
  const target = reply.body.workItem;
  assert.equal(target.requestedAgents.develop, 'codex');
  assert.equal(target.model, undefined, 'handoff does not inherit source agent model');
  assert.equal(target.permissionMode, 'auto', 'target uses its own unified permission mode');
  assert.equal(target.sessionSource.workItemId, h.item.id);
  assert.equal(target.sessionSource.round, 2);
  assert.match(target.goal, /请独立复核并补测试/); assert.match(target.goal, /已检查，可以转交/);
  assert.match(target.goal, /untracked\.txt/); assert.match(target.goal, /uncommitted result/);
  const targetStage = () => h.store.listStageTasks(target.id)[0];
  await until(() => h.local.session(targetStage()).canAccept);
  const transferred = h.local.session(targetStage());
  assert.notEqual(transferred.worktree, worktree);
  assert.equal(transferred.branch, undefined, 'Detached HEAD worktree does not create a local branch');
  assert.equal(git(transferred.worktree, 'branch', '--show-current'), '');
  assert.notEqual(transferred.sessionId, original.sessionId);
  assert.equal(readFileSync(join(transferred.worktree, 'README.md'), 'utf8'), 'working\n');
  assert.equal(readFileSync(join(transferred.worktree, 'untracked.txt'), 'utf8'), 'uncommitted result\n');
  assert.equal(git(transferred.worktree, 'rev-parse', 'HEAD'), target.sessionSource.commit);
  assert.equal(git(transferred.worktree, 'status', '--porcelain=v1'), '');
  assert.match(transferred.rounds[0].inputs[0].text, /已检查，可以转交/);
  const targetInbox = new AttemptInbox(join(h.config.dataDir, 'control', `${targetStage().id}-a1`));
  const delivered = targetInbox.entries().find(entry => entry.kind === 'prompt');
  assert.match(delivered.line, /uncommitted result/); assert.match(delivered.line, /已检查，可以转交/);
  assert.ok(targetInbox.acked() >= delivered.seq, 'the context is in the actual delivered protocol line, not only its display label');
  assert.deepEqual({ status: git(worktree, 'status', '--porcelain=v1'), staged: git(worktree, 'show', ':README.md'), head: git(worktree, 'rev-parse', 'HEAD'), branch: git(worktree, 'branch', '--show-current') }, before);
  assert.equal(h.session().sessionId, original.sessionId); assert.equal(h.stage().status, 'claimed');
  const after = h.store.cockpitTodayInterventionCounts('p');
  assert.deepEqual([after.called, after.proactive, after.handoff], [counts.called, counts.proactive, counts.handoff + 1]);
  CockpitSchema.parse((await h.request('/cockpit')).body);
  assert.equal(h.store.listInterventions({ workItemId: h.item.id }).filter(item => item.category === 'handoff').length, 1);
  const agyReply = await h.handoff({ requestId: randomUUID(), agentId: 'agy', round: 2 });
  assert.equal(agyReply.status, 201, JSON.stringify(agyReply.body));
  const agyStage = () => h.store.listStageTasks(agyReply.body.workItem.id)[0];
  await until(() => h.local.session(agyStage()).canAccept);
  const agyView = h.local.session(agyStage());
  assert.equal(agyView.permissionMode, 'bypassPermissions');
  assert.equal(readFileSync(join(agyView.worktree, 'untracked.txt'), 'utf8'), 'uncommitted result\n');
  assert.notEqual(agyView.worktree, transferred.worktree);
  const agyInbox = new AttemptInbox(join(h.config.dataDir, 'control', `${agyStage().id}-a1`));
  const agyPrompt = agyInbox.entries().find(entry => entry.kind === 'prompt');
  assert.match(agyPrompt.line, /uncommitted result/); assert.ok(agyInbox.acked() >= agyPrompt.seq);
  assert.equal(h.store.cockpitTodayInterventionCounts('p').handoff, counts.handoff + 2);
});

test('the same handoff request is idempotent across retries, including after its source has progressed', async t => {
  const h = await harness(t); await until(() => h.session().canAccept);
  const body = { requestId: randomUUID(), agentId: 'codex', round: 1, note: '独立复核' };
  const replies = await Promise.all([h.handoff(body), h.handoff(body)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 201]);
  assert.equal(replies[0].body.workItem.id, replies[1].body.workItem.id);
  assert.equal(h.store.listWorkItems().length, 2);
  await h.local.sendInput(h.stage(), '又补充了一轮', 'admin'); await until(() => h.session().rounds.length === 2 && h.session().canAccept);
  const retry = await h.handoff(body);
  assert.equal(retry.status, 200); assert.equal(retry.body.workItem.id, replies[0].body.workItem.id);
  assert.equal((await h.handoff({ ...body, note: '改变了本轮要求' })).status, 409);
  assert.equal(h.store.cockpitTodayInterventionCounts('p').handoff, 1);
});

test('handoff rejects running, stale, missing-snapshot and same-agent requests before creating a target', async t => {
  const h = await harness(t, '长任务：尚未结束');
  await until(() => h.session().rounds[0]?.steps.length);
  const body = { requestId: randomUUID(), agentId: 'codex', round: 1 };
  assert.equal((await h.handoff(body)).status, 409);
  await h.local.interrupt(h.stage(), 'admin'); await until(() => h.session().state === 'interrupted');
  assert.equal((await h.handoff({ ...body, agentId: 'claude' })).status, 400);
  assert.equal((await h.handoff({ ...body, round: 2 })).status, 409);
  assert.equal((await h.handoff(body, 99)).status, 409);
  rmSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'round-snapshots.json'));
  assert.equal((await h.handoff(body)).status, 409);
  assert.equal(h.store.listWorkItems().length, 1);
  assert.equal(h.store.cockpitTodayInterventionCounts('p').handoff, 0);
});

test('a large diff uses its file summary while the new worktree retains all bytes', async t => {
  const h = await harness(t); await until(() => h.session().canAccept);
  const contents = 'large result\n'.repeat(10_000);
  writeFileSync(join(h.session().worktree, 'large.txt'), contents);
  await h.local.sendInput(h.stage(), '大改动已完成', 'admin'); await until(() => h.session().rounds.length === 2 && h.session().canAccept);
  const reply = await h.handoff({ requestId: randomUUID(), agentId: 'codex', round: 2 });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  assert.match(reply.body.workItem.goal, /diff 过大，未内嵌/); assert.match(reply.body.workItem.goal, /large\.txt/);
  assert.ok(reply.body.workItem.goal.length < contents.length);
  const targetStage = () => h.store.listStageTasks(reply.body.workItem.id)[0];
  await until(() => h.local.session(targetStage()).canAccept);
  assert.equal(readFileSync(join(h.local.session(targetStage()).worktree, 'large.txt'), 'utf8'), contents);
});

test('failed intervention persistence rolls back target creation and the same request can reuse its prepared Git snapshot', async t => {
  const h = await harness(t); await until(() => h.session().canAccept);
  const body = { requestId: randomUUID(), agentId: 'codex', round: 1 };
  h.db.exec("CREATE TRIGGER reject_handoff BEFORE INSERT ON interventions WHEN NEW.category='handoff' BEGIN SELECT RAISE(ABORT, 'handoff fixture failure'); END");
  assert.equal((await h.handoff(body)).status, 409);
  assert.equal(h.store.listWorkItems().length, 1); assert.equal(h.store.cockpitTodayInterventionCounts('p').handoff, 0);
  h.db.exec('DROP TRIGGER reject_handoff');
  assert.equal((await h.handoff({ ...body, note: 'changed after preparation' })).status, 409, 'a prepared request cannot change its note after rollback');
  assert.equal((await h.handoff({ ...body, agentId: 'agy' })).status, 409, 'a prepared request cannot switch target agents after rollback');
  const reply = await h.handoff(body);
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  assert.equal(h.store.listWorkItems().length, 2); assert.equal(h.store.cockpitTodayInterventionCounts('p').handoff, 1);
});

test('an ended question can be handed off with its waiting state while its source stays unanswered', async t => {
  const h = await harness(t, '提问：需要先回答'); await until(() => h.session().state === 'question');
  const result = await h.handoff({ requestId: randomUUID(), agentId: 'codex', round: 1 });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.match(result.body.workItem.goal, /源轮次状态：等待用户回答/);
  assert.match(result.body.workItem.goal, /需要用户补充的信息请明确问出/);
  assert.equal(h.session().state, 'question');
  assert.equal(h.store.cockpitTodayInterventionCounts('p').called, 0);
});

test('handoff carries multi-round dialogue with speaker roles, failed-round user input, and attachments', async t => {
  let docMeta;
  const h = await harness(t, '第1轮最初需求', {
    agents: [
      { id: 'claude', role: 'Claude 架构师', prompt: '先给方案再改代码。', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'], permissionMode: 'default' },
      { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'], permissionMode: 'auto' },
    ],
    attachments: store => { docMeta = store.save('design.md', 'text/markdown', Buffer.from('# 设计\n')); return [docMeta]; },
  });
  await until(() => h.session().canAccept);
  await h.local.sendInput(h.stage(), '第2轮讨论：先确认边界和分支', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().canAccept);
  const screenshot = h.attachments.save('截图-174921.png', 'image/png', PNG);
  await h.local.sendInput(h.stage(), '长任务：第3轮新需求，切回1.0.0并按截图做思考强度', 'admin', [screenshot]);
  await until(() => h.session().rounds.length === 3 && h.session().rounds[2]?.steps.length);
  await h.local.interrupt(h.stage(), 'admin');
  await until(() => h.session().state === 'interrupted');

  const reply = await h.handoff({ requestId: randomUUID(), agentId: 'codex', round: 3 });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const target = reply.body.workItem;
  assert.match(target.goal, /源执行角色：Claude 架构师（claude-code）/);
  assert.match(target.goal, /## 源角色设定[\s\S]*先给方案再改代码。/);
  assert.match(target.goal, /## 最近对话记录/);
  assert.match(target.goal, /### 第 1 轮（你 → Claude 架构师/);
  assert.match(target.goal, /### 第 2 轮（你 → Claude 架构师[\s\S]*第2轮讨论：先确认边界和分支/);
  assert.match(target.goal, /### 第 3 轮（你 → Claude 架构师 · 这一轮已中断）[\s\S]*长任务：第3轮新需求，切回1\.0\.0并按截图做思考强度/);
  assert.match(target.goal, /\[附件：design\.md（text\/markdown/);
  assert.match(target.goal, /\[附件：截图-174921\.png（image\/png/);
  assert.deepEqual(target.attachments.map(item => item.name), ['design.md', '截图-174921.png']);

  const targetStage = () => h.store.listStageTasks(target.id)[0];
  await until(() => h.local.session(targetStage()).canAccept);
  const targetInbox = new AttemptInbox(join(h.config.dataDir, 'control', `${targetStage().id}-a1`));
  const delivered = targetInbox.entries().find(entry => entry.kind === 'prompt');
  const payload = JSON.parse(delivered.line);
  assert.equal(payload.params.input[1].type, 'localImage');
  assert.ok(payload.params.input[1].path.endsWith(`${screenshot.id.slice(0, 8)}-截图-174921.png`));
  assert.match(payload.params.input[0].text, /第2轮讨论：先确认边界和分支/);
  assert.match(payload.params.input[0].text, /长任务：第3轮新需求，切回1\.0\.0并按截图做思考强度/);
  assert.match(payload.params.input[0].text, /附件（已保存在本机/);
  assert.deepEqual(h.local.session(targetStage()).rounds[0].inputs[0].attachments.map(item => item.name), ['design.md', '截图-174921.png']);
});

test('interrupted handoff also carries unconsumed pending inputs and their attachments', async t => {
  const h = await harness(t, '第1轮已完成');
  await until(() => h.session().canAccept && h.session().handoffReady.available);
  await h.scheduler.stop();
  await h.local.ensureStopped(h.stage());
  h.db.prepare("UPDATE stage_tasks SET status = 'needs_attention' WHERE id = ?").run(h.stageId);
  const queued = h.attachments.save('queued.png', 'image/png', PNG);
  const inbox = new AttemptInbox(join(h.config.dataDir, 'control', `${h.stageId}-a1`));
  inbox.send(claudeUserLine('中断前刚发出的请求'), { text: '中断前刚发出的请求', actor: 'admin', attachments: [publicAttachment(queued)] });
  assert.deepEqual(h.session().handoffReady, { available: true, round: 1 });

  const reply = await h.handoff({ requestId: randomUUID(), agentId: 'codex', round: 1 });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  assert.match(reply.body.workItem.goal, /未送达的用户输入[\s\S]*中断前刚发出的请求/);
  assert.match(reply.body.workItem.goal, /\[附件：queued\.png（image\/png/);
  assert.deepEqual(reply.body.workItem.attachments.map(item => item.name), ['queued.png']);
});

test('handoff supports explicit target model and effort with validation and idempotency checks', async t => {
  const h = await harness(t);
  await until(() => h.session().canAccept);
  assert.equal((await h.handoff({ requestId: randomUUID(), agentId: 'codex', round: 1, model: 'bad model' })).status, 400);
  assert.equal((await h.handoff({ requestId: randomUUID(), agentId: 'codex', round: 1, effort: 'invalid!' })).status, 400);

  const reqId = randomUUID();
  const body = { requestId: reqId, agentId: 'codex', round: 1, model: 'gpt-5.4', effort: 'xhigh', note: '独立核对并验证边界' };
  const created = await h.handoff(body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  SessionHandoffResponseSchema.parse(created.body);
  assert.equal(created.body.workItem.model, 'gpt-5.4');
  assert.equal(created.body.workItem.effort, 'xhigh');

  // 相同 requestId + 相同模型/强度（含空白与大小写差异）重试返回 200 幂等结果
  const retrySame = await h.handoff({ ...body, model: ' gpt-5.4 ', effort: ' XHIGH ' });
  assert.equal(retrySame.status, 200);
  assert.equal(retrySame.body.workItem.id, created.body.workItem.id);

  // 相同 requestId 但改了模型或强度返回 409
  assert.equal((await h.handoff({ ...body, model: 'o3' })).status, 409);
  assert.equal((await h.handoff({ ...body, effort: 'high' })).status, 409);
  assert.equal((await h.handoff({ ...body, model: 'default' })).status, 409);

  // 显式 default 同样走幂等校验，且与缺省 model 区分
  const defId = randomUUID();
  const defCreated = await h.handoff({ requestId: defId, agentId: 'codex', round: 1, model: ' default ' });
  assert.equal(defCreated.status, 201, JSON.stringify(defCreated.body));
  assert.equal(defCreated.body.workItem.model, 'default');
  assert.equal((await h.handoff({ requestId: defId, agentId: 'codex', round: 1, model: 'default' })).status, 200);
  assert.equal((await h.handoff({ requestId: defId, agentId: 'codex', round: 1 })).status, 409);

  const targetStage = () => h.store.listStageTasks(created.body.workItem.id)[0];
  await until(() => h.local.session(targetStage()).canAccept);
  const transferred = h.local.session(targetStage());
  assert.equal(transferred.model?.requested, 'gpt-5.4');
  assert.equal(transferred.effort?.requested, 'xhigh');
});
