import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { SessionSchema, SessionSwitchResultSchema } from '../src/task-center/api-contract.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { AgyDriver } from '../src/task-center/agy-live.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(check, label = 'in-place switch') {
  const end = Date.now() + 25_000;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`); await new Promise(resolve => setTimeout(resolve, 20)); }
}

/** 在会话 worktree 里造一次停在冲突上的 rebase：分支与项目主线改同一行（#2BC685 里 agy 留下的就是这种状态） */
function startConflictingRebase(source, worktree) {
  writeFileSync(join(worktree, 'README.md'), 'branch side\n'); git(worktree, 'commit', '-am', 'branch side');
  writeFileSync(join(source, 'README.md'), 'main side\n'); git(source, 'commit', '-am', 'main side');
  const rebase = spawnSync('git', ['-C', worktree, 'rebase', git(source, 'rev-parse', 'HEAD')], { encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } });
  assert.notEqual(rebase.status, 0, 'the rebase stops on a conflict');
  assert.equal(git(worktree, 'branch', '--show-current'), '', 'HEAD is detached during the rebase');
}

/** 真实的调度器 + 本机执行器 + HTTP，三家 CLI 都是仓库里的假夹具 */
async function harness(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-switch-')); const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Switch probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 3 }], agents: [
    { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'], permissionMode: 'default' },
    { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'], permissionMode: 'bypassPermissions' },
    { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'], permissionMode: 'auto' },
  ] }, root);
  const { db } = openDatabase(join(root, 'core.db')); const store = new TaskStore(db);
  const attachments = new AttachmentStore(config.dataDir);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')], agyCommand: [process.execPath, resolve('tests/fixtures/agy-acp.cjs')],
    ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
    env: { HOME: join(root, 'home'), CODEX_HOME: join(root, 'home', '.codex'), CLAUDE_CONFIG_DIR: join(root, 'claude-home'), COCKPIT_FIXTURE_DELAY_MS: '20' } });
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'switch-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 3 });
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), controls: scheduler, liveInput: local, attachments,
    cockpit: { executor: local, projectId: 'p', agents: config.agents, ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}) }, engineOf: id => config.agents.find(agent => agent.id === id)?.engine });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '本会话交接', goal: '先做第一步，之后换人接着做', requestedAgents: { develop: 'claude' } });
  const stageId = store.listStageTasks(item.id)[0].id;
  t.after(async () => {
    await scheduler.stop();
    for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage).catch(() => {});
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const request = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  const stage = () => store.getStageTask(stageId); const session = () => local.session(stage());
  const switchTo = (body, attempt = stage().attempts) => request(`/stages/${stageId}/switch?attempt=${attempt}`, { requestId: randomUUID(), ...body });
  /** 等到第 attempt 次尝试由 agentId 跑完一轮 */
  const settled = (attempt, agentId) => until(() => stage().attempts === attempt && stage().status === 'claimed' && session().canAccept
    && (!agentId || session().rounds.at(-1)?.agent?.id === agentId), `attempt ${attempt}`);
  const promptOf = attempt => new AttemptInbox(join(config.dataDir, 'control', `${stageId}-a${attempt}`)).entries().find(entry => entry.kind === 'prompt');
  scheduler.start();
  return { root, config, store, attachments, local, item, stageId, stage, session, request, switchTo, settled, promptOf };
}

test('in-place switch hands the same worktree to another agent and hands back into the original native session', async t => {
  const h = await harness(t);
  await h.settled(1);
  const first = h.session();
  writeFileSync(join(first.worktree, 'notes.txt'), 'claude 留下的未提交改动\n');
  const handoffs = h.store.cockpitTodayInterventionCounts('p').handoff;

  const reply = await h.switchTo({ agentId: 'codex', note: '请补上测试' });
  assert.equal(reply.status, 202, JSON.stringify(reply.body)); SessionSwitchResultSchema.parse(reply.body);
  assert.equal(reply.body.pending, false, 'an idle session switches right away');
  await h.settled(2, 'codex');
  const second = h.session(); SessionSchema.parse(second);
  assert.equal(second.worktree, first.worktree, 'the same worktree, no snapshot copy');
  assert.equal(second.branch, first.branch);
  assert.equal(readFileSync(join(second.worktree, 'notes.txt'), 'utf8'), 'claude 留下的未提交改动\n');
  assert.equal(second.permissionMode, 'default', 'the session keeps its current permission mode (5A)');
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(h.store.getWorkItem(h.item.id).requestedAgents.develop, 'codex');
  assert.equal(h.stage().agentId, 'codex');
  assert.deepEqual(second.rounds.map(round => round.agent?.id), ['claude', 'codex']);
  assert.equal(second.rounds[0].handoff, undefined);
  assert.deepEqual(second.rounds[1].handoff && { ...second.rounds[1].handoff, at: 'x' },
    { fromAgentId: 'claude', toAgentId: 'codex', fromAttempt: 1, note: '请补上测试', at: 'x' });
  assert.equal(second.rounds[1].inputs[0].text, '请补上测试');
  const codexPrompt = h.promptOf(2);
  assert.match(codexPrompt.line, /本会话交接/); assert.match(codexPrompt.line, /请补上测试/);
  assert.match(codexPrompt.line, /notes\.txt/, 'the briefing lists uncommitted changes in the shared worktree');
  assert.match(codexPrompt.line, new RegExp(first.worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const switched = h.store.listInterventions({ workItemId: h.item.id }).filter(item => item.subtype === 'inplace_handoff');
  assert.equal(switched.length, 1); assert.equal(switched[0].agentId, 'claude'); assert.equal(switched[0].category, 'handoff');
  assert.equal(h.store.cockpitTodayInterventionCounts('p').handoff, handoffs + 1);

  const back = await h.switchTo({ agentId: 'claude' });
  assert.equal(back.status, 202, JSON.stringify(back.body));
  await h.settled(3, 'claude');
  const third = h.session();
  assert.equal(third.sessionId, first.sessionId, 'handing back resumes the agent\'s own native session (2A)');
  assert.equal(third.worktree, first.worktree);
  assert.deepEqual(third.rounds.map(round => round.agent?.id), ['claude', 'codex', 'claude']);
  assert.equal(third.rounds[2].handoff.resumedNative, true);
  const claudePrompt = h.promptOf(3);
  assert.match(claudePrompt.line, /你离开期间的对话/);
  assert.match(claudePrompt.line, /第 2 轮/); assert.doesNotMatch(claudePrompt.line, /### 第 1 轮/, 'only the rounds it missed');
  assert.equal(h.store.cockpitTodayInterventionCounts('p').handoff, handoffs + 2);
});

test('switch requests are validated and idempotent per request id', async t => {
  const h = await harness(t);
  await h.settled(1);
  assert.equal((await h.switchTo({ agentId: 'claude' })).status, 409, 'cannot hand the session to its current agent');
  assert.equal((await h.switchTo({ agentId: 'nobody' })).status, 409);
  assert.equal((await h.switchTo({ agentId: 'codex' }, 99)).status, 409, 'stale attempt');
  const requestId = randomUUID();
  // 一轮还在跑时登记：等这一轮结束才交接，同一 requestId 重复提交返回同一登记
  await h.local.sendInput(h.stage(), '再多做一步', 'admin');
  const queued = await h.request(`/stages/${h.stageId}/switch?attempt=1`, { requestId, agentId: 'agy' });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const again = await h.request(`/stages/${h.stageId}/switch?attempt=1`, { requestId, agentId: 'agy' });
  assert.equal(again.status, 202);
  const other = await h.request(`/stages/${h.stageId}/switch?attempt=1`, { requestId: randomUUID(), agentId: 'codex' });
  if (h.stage().attempts === 1) assert.equal(other.status, 409, 'a second switch is rejected while one is pending');
  await h.settled(2, 'agy');
  const view = h.session();
  assert.equal(view.rounds.at(-1).agent.id, 'agy');
  assert.equal(view.permissionMode, 'default', 'agy keeps the session permission mode instead of its own default');
  assert.equal(view.rounds.filter(round => round.agent?.id === 'claude').length, 2, 'the running round finished before the switch');
  assert.equal(h.store.listInterventions({ workItemId: h.item.id }).filter(item => item.subtype === 'inplace_handoff').length, 1);
});

test('a queued switch shows up in the session view and can be cancelled before the round ends', async t => {
  const h = await harness(t);
  await h.settled(1);
  await h.local.sendInput(h.stage(), '慢慢做这一步', 'admin');
  let sessionChangeCount = 0;
  const unsub = h.local.subscribeSession(h.stageId, () => { sessionChangeCount += 1; });
  t.after(unsub);
  const requestId = randomUUID();
  const countBeforeQueue = sessionChangeCount;
  const queued = await h.request(`/stages/${h.stageId}/switch?attempt=1`, { requestId, agentId: 'codex', note: '换 Codex 来' });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  assert.ok(sessionChangeCount > countBeforeQueue, 'requestSwitch notifies session SSE subscribers immediately');
  if (queued.body.pending) {
    const view = h.session(); SessionSchema.parse(view);
    assert.deepEqual({ ...view.pendingSwitch, requestedAt: 'x' }, { requestId, agentId: 'codex', fromAgentId: 'claude', note: '换 Codex 来', requestedAt: 'x' });
    const summary = h.local.sessionSidebarSummary(h.stage(), 'default', 'default', 'default');
    assert.equal(summary.pendingSwitch?.requestId, requestId, 'sessionSidebarSummary reflects pendingSwitch without stale cache');
  }
  const countBeforeCancel = sessionChangeCount;
  const cancelled = await h.request(`/stages/${h.stageId}/switch?attempt=1&requestId=${requestId}`, undefined, 'DELETE');
  // 假 CLI 很快：这一轮可能在取消前就结束并已交接，那时取消被拒（409），否则必须成功
  if (cancelled.status === 409) { assert.match(cancelled.body.error, /已经在交接|执行尝试已变化/); return; }
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.ok(sessionChangeCount > countBeforeCancel, 'cancelSwitch notifies session SSE subscribers immediately');
  assert.equal(h.session().pendingSwitch, undefined);
  await until(() => h.session().rounds.length === 2 && h.session().canAccept, 'second claude round');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(h.stage().attempts, 1, 'a cancelled switch never happens');
  assert.equal(h.store.getWorkItem(h.item.id).requestedAgents.develop, 'claude');
  assert.equal((await h.request(`/stages/${h.stageId}/switch?attempt=1`, undefined, 'DELETE')).body.cancelled, false);
});

test('a switch is refused up front while the worktree is in the middle of a rebase, and goes through once it is aborted', async t => {
  const h = await harness(t);
  await h.settled(1);
  const { worktree } = h.session();
  startConflictingRebase(join(h.root, 'source'), worktree);
  const refused = await h.switchTo({ agentId: 'codex', note: '把 rebase 做完' });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.error, /没做完的 git rebase.*git rebase --continue.*git rebase --abort.*再交接/);
  assert.equal(h.stage().attempts, 1, 'the current agent keeps the session');
  assert.equal(h.stage().status, 'claimed');
  assert.equal(h.session().pendingSwitch, undefined);
  git(worktree, 'rebase', '--abort');
  assert.equal((await h.switchTo({ agentId: 'codex' })).status, 202);
  await h.settled(2, 'codex');
  assert.equal(h.session().worktree, worktree, 'the switch keeps the same worktree');
});

test('a queued switch waits with the reason shown when the round leaves an unfinished rebase, then switches once it is resolved', async t => {
  const h = await harness(t);
  await h.settled(1);
  const { worktree } = h.session();
  await h.local.sendInput(h.stage(), '慢任务：合入主线', 'admin');
  const requestId = randomUUID();
  const queued = await h.request(`/stages/${h.stageId}/switch?attempt=1`, { requestId, agentId: 'codex', note: '接着做' });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  assert.equal(queued.body.pending, true, 'the slow round is still running');
  // 这一轮里 Agent 开始了 rebase 并停在冲突上
  startConflictingRebase(join(h.root, 'source'), worktree);
  const blocked = await until(() => h.session().pendingSwitch?.blocked, 'switch held back by the rebase');
  assert.match(blocked, /没做完的 git rebase.*再交接/);
  const view = h.session(); SessionSchema.parse(view);
  assert.equal(view.pendingSwitch.requestId, requestId);
  assert.equal(view.rounds.length, 2);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(h.stage().attempts, 1, 'the old agent is not stopped while the worktree cannot be handed over');
  assert.equal(h.stage().status, 'claimed');
  git(worktree, 'rebase', '--abort');
  await h.settled(2, 'codex');
  const switched = h.session();
  assert.deepEqual(switched.rounds.map(round => round.agent?.id), ['claude', 'claude', 'codex']);
  assert.equal(switched.rounds[2].handoff?.note, '接着做');
  assert.equal(h.promptOf(2).line.includes('blocked'), false, 'the hold-back reason is not part of the handoff');
});

test('a switch target that fails before writing its record keeps the conversation visible and can be resumed into the same switch', async t => {
  const h = await harness(t);
  await h.settled(1);
  const first = h.session();
  assert.equal((await h.switchTo({ agentId: 'codex' })).status, 202);
  await h.settled(2, 'codex');
  // Claude 的原会话被登记为开在终端里：交回 Claude 时，目标尝试在写下 local.json 之前就被拒绝
  const sessions = join(h.root, 'claude-home', 'sessions'); mkdirSync(sessions, { recursive: true });
  const marker = join(sessions, `${process.pid}.json`);
  writeFileSync(marker, JSON.stringify({ pid: process.pid, sessionId: first.sessionId, cwd: first.worktree }));
  assert.equal((await h.switchTo({ agentId: 'claude', note: '交回来' })).status, 202);
  await until(() => h.stage().attempts === 3 && h.stage().status !== 'claimed', 'switch target failed');
  assert.equal(existsSync(join(h.config.dataDir, 'control', `${h.stageId}-a3`, 'local.json')), false, 'the target never wrote its record');
  const failed = h.session(); SessionSchema.parse(failed);
  assert.equal(failed.worktree, first.worktree, 'not "正在创建 worktree…"');
  assert.equal(failed.branch, first.branch);
  assert.deepEqual(failed.rounds.map(round => round.agent?.id), ['claude', 'codex'], 'earlier rounds stay visible');
  const held = await h.local.resumeState(h.stage());
  assert.equal(held.available, false);
  assert.match(held.reason, /终端或其他进程/, 'resume checks the switch target, not "没有本机会话记录"');
  unlinkSync(marker);
  assert.deepEqual(await h.local.resumeState(h.stage()), { available: true });
  const resumed = await h.request(`/work-items/${h.item.id}/resume`, { stageId: h.stageId, attempt: 3 });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await h.settled(4, 'claude');
  const back = h.session();
  assert.equal(back.sessionId, first.sessionId, 'resuming redoes the switch into Claude\'s own session');
  assert.deepEqual(back.rounds.map(round => round.agent?.id), ['claude', 'codex', 'claude']);
  assert.equal(back.rounds[2].handoff?.fromAttempt, 2, 'the failed attempt 3 is skipped in the chain');
  assert.equal(back.rounds[2].handoff?.note, '交回来');
});

test('a core restart between stopping the old agent and the scheduler switching still completes the switch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-switch-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stage = { id: 'switch-stage', workItemId: 'w', attempts: 1, status: 'claimed', agentId: 'claude', updatedAt: '2026-11-26T00:00:00Z' };
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dataDir, 'logs', stage.id, 'attempt-1.log'), '');
  new AttemptInbox(dir);
  const exited = spawnSync(process.execPath, ['-e', '']).pid;
  // 跟随循环已确认进程退出并写下 switchedAt，核心随即停机，调度器没来得及换人
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'claude-code', agentId: 'claude', controlDir: dir, sessionId: 'fixture', worktree: root, branch: 'b', base: 'b',
    startedAt: stage.updatedAt, switchedAt: '2026-11-26T00:01:00Z', relayPid: exited, relayIdentity: 'gone', cliPid: exited, cliIdentity: 'gone' }));
  const request = { requestId: randomUUID(), agentId: 'codex', fromAgentId: 'claude', actor: 'admin', note: '接着做', requestedAt: '2026-11-26T00:00:30Z' };
  writeFileSync(join(dir, 'switch-request.json'), JSON.stringify(request));
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  assert.deepEqual(await local.inspectInterrupted(stage, {}), { kind: 'reattach' });
  const result = await local.reattach({ stage, signal: new AbortController().signal, workItem: { id: 'w', template: 'session' }, agent: { id: 'claude', engine: 'claude-code' } });
  assert.deepEqual(result.switchTo, request);
  assert.equal(result.needsAttention, undefined);
});

test('in-place switch supports choosing target model and effort on fresh start and native resume, and exposes nativeAgents', async t => {
  const h = await harness(t);
  await h.settled(1);
  const first = h.session();
  assert.equal(first.nativeAgents?.claude?.attempt, 1);
  assert.equal(first.nativeAgents?.claude?.lastRound, 1);

  // 非法模型格式 / 思考强度在进入执行前拦截
  assert.equal((await h.switchTo({ agentId: 'codex', model: 'bad model with spaces' })).status, 400);
  assert.equal((await h.switchTo({ agentId: 'codex', effort: 'bad effort!' })).status, 400);

  // Claude → Codex 指定具体模型与思考强度
  const toCodex = await h.switchTo({ agentId: 'codex', model: 'gpt-5.4', effort: 'xhigh', note: '用强模型审查' });
  assert.equal(toCodex.status, 202, JSON.stringify(toCodex.body));
  await h.settled(2, 'codex');
  const second = h.session();
  SessionSchema.parse(second);
  assert.equal(second.model?.requested, 'gpt-5.4');
  assert.equal(second.effort?.requested, 'xhigh');
  assert.equal(second.rounds[1].handoff?.model, 'gpt-5.4');
  assert.equal(second.rounds[1].handoff?.effort, 'xhigh');
  assert.equal(second.nativeAgents?.codex?.model, 'gpt-5.4');
  assert.equal(second.nativeAgents?.codex?.effort, 'xhigh');
  assert.equal(second.nativeAgents?.claude?.attempt, 1);

  // 交回 Claude（接回原会话）并覆写模型与思考强度
  const backClaude = await h.switchTo({ agentId: 'claude', model: 'claude-opus-4-6', effort: 'max', note: '接回并用 Opus' });
  assert.equal(backClaude.status, 202, JSON.stringify(backClaude.body));
  await h.settled(3, 'claude');
  const third = h.session();
  SessionSchema.parse(third);
  assert.equal(third.sessionId, first.sessionId, 'still resumes Claude native session');
  assert.equal(third.model?.requested, 'claude-opus-4-6');
  assert.equal(third.effort?.requested, 'max');
  assert.equal(third.rounds[2].handoff?.resumedNative, true);
  assert.equal(third.rounds[2].handoff?.model, 'claude-opus-4-6');
  assert.equal(third.rounds[2].handoff?.effort, 'max');

  // 再交回 Codex 换模型但不传 effort：不应把上次 gpt-5.4 的 xhigh 强行带给新模型
  const backCodexNewModel = await h.switchTo({ agentId: 'codex', model: 'o3' });
  assert.equal(backCodexNewModel.status, 202, JSON.stringify(backCodexNewModel.body));
  await h.settled(4, 'codex');
  const fourth = h.session();
  assert.equal(fourth.model?.requested, 'o3');
  assert.equal(fourth.effort?.requested, 'default', 'changing target model without explicit effort resets effort to default');
});

test('queued switch exposes model and effort in pendingSwitch and rejects mismatched payload (model or attachments) on same requestId', async t => {
  const h = await harness(t);
  await h.settled(1);
  const att1 = h.attachments.save('a.txt', 'text/plain', Buffer.from('a'));
  const att2 = h.attachments.save('b.txt', 'text/plain', Buffer.from('b'));
  await h.local.sendInput(h.stage(), '慢任务：等待排队交接', 'admin');
  const requestId = randomUUID();
  const queued = await h.request(`/stages/${h.stageId}/switch?attempt=1`, {
    requestId, agentId: 'codex', model: ' gpt-5.4 ', effort: ' HIGH ', note: '随后切强模型', attachments: [att1.id],
  });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  assert.equal(queued.body.pending, true, 'slow round must deterministically queue the switch');
  const view = h.session();
  SessionSchema.parse(view);
  assert.equal(view.pendingSwitch?.model, 'gpt-5.4');
  assert.equal(view.pendingSwitch?.effort, 'high');
  // 相同 requestId + 规范化后等价参数（含空白与大小写）幂等通过
  const same = await h.request(`/stages/${h.stageId}/switch?attempt=1`, {
    requestId, agentId: 'codex', model: 'gpt-5.4', effort: 'high', note: '随后切强模型', attachments: [att1.id],
  });
  assert.equal(same.status, 202);
  // 同 requestId 改模型或改附件均应 409 拒绝
  const modelConflict = await h.request(`/stages/${h.stageId}/switch?attempt=1`, {
    requestId, agentId: 'codex', model: 'o3', effort: 'high', note: '随后切强模型', attachments: [att1.id],
  });
  assert.equal(modelConflict.status, 409, 'reusing requestId with different target model must fail');
  const attConflict = await h.request(`/stages/${h.stageId}/switch?attempt=1`, {
    requestId, agentId: 'codex', model: 'gpt-5.4', effort: 'high', note: '随后切强模型', attachments: [att2.id],
  });
  assert.equal(attConflict.status, 409, 'reusing requestId with different attachments must fail');
  await h.settled(2, 'codex');
  assert.equal(h.session().model?.requested, 'gpt-5.4');
  assert.equal(h.session().effort?.requested, 'high');
});

test('agy driver explicitly resets model and effort to defaults before wakeup prompt on native session load', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-reset-probe-'));
  try {
    const inbox = new AttemptInbox(dir);
    const driver = new AgyDriver(inbox, dir, {
      cwd: dir,
      permissionMode: 'default',
      resumeSessionId: 'old-agy-session',
      resetModelToDefault: true,
      defaultModelHint: 'gemini-default',
      resetEffortToDefault: true,
      defaultEffortHint: 'medium',
      wakeupPromptText: '接手继续做',
      wakeupPromptLabel: '接手继续做',
    });
    driver.start();
    const initEntry = inbox.entries().find(e => e.method === 'initialize');
    driver.line(JSON.stringify({ jsonrpc: '2.0', id: initEntry.seq, result: { protocolVersion: 1, authMethods: [] } }));
    const loadEntry = inbox.entries().find(e => e.method === 'session/load');
    assert.ok(loadEntry, 'should queue session/load');
    driver.line(JSON.stringify({
      jsonrpc: '2.0',
      id: loadEntry.seq,
      result: {
        sessionId: 'old-agy-session',
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'old-model', options: [{ value: 'gemini-default', name: 'Default' }, { value: 'old-model', name: 'Old' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
        ],
      },
    }));
    const modelSet = inbox.entries().find(e => e.method === 'session/set_config_option' && e.text === 'gemini-default');
    assert.ok(modelSet, 'must send session/set_config_option to reset model back to default before prompt');
    assert.equal(inbox.entries().some(e => e.method === 'session/prompt'), false, 'prompt waits for model reset');
    driver.line(JSON.stringify({
      jsonrpc: '2.0',
      id: modelSet.seq,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'gemini-default', options: [{ value: 'gemini-default', name: 'Default' }, { value: 'old-model', name: 'Old' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
        ],
      },
    }));
    const effortSet = inbox.entries().find(e => e.method === 'session/set_config_option' && e.text === 'medium');
    assert.ok(effortSet, 'must send session/set_config_option to reset effort back to default before prompt');
    assert.equal(inbox.entries().some(e => e.method === 'session/prompt'), false, 'prompt waits for effort reset');
    driver.line(JSON.stringify({
      jsonrpc: '2.0',
      id: effortSet.seq,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'gemini-default', options: [{ value: 'gemini-default', name: 'Default' }, { value: 'old-model', name: 'Old' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
        ],
      },
    }));
    const promptEntry = inbox.entries().find(e => e.method === 'session/prompt');
    assert.ok(promptEntry, 'wakeup prompt is sent after both model and effort default resets settle');
    assert.equal(driver.snapshot().model, 'gemini-default');
    assert.equal(driver.snapshot().effort, 'medium');
    assert.equal(driver.snapshot().initialModel, 'gemini-default', 'session/load must never pollute initialModel with old-model');
    assert.equal(driver.snapshot().initialEffort, 'medium', 'session/load must never pollute initialEffort with xhigh');

    // 第二次连续原生接回（模拟离开期间又切成 other-model/xhigh），沿用持久化的 defaultModelHint/defaultEffortHint 仍能准确恢复到 gemini-default/medium
    const dir2 = mkdtempSync(join(tmpdir(), 'agy-reset-probe-2-'));
    try {
      const inbox2 = new AttemptInbox(dir2);
      const prevSnap = driver.snapshot();
      const driver2 = new AgyDriver(inbox2, dir2, {
        cwd: dir2,
        permissionMode: 'default',
        resumeSessionId: 'old-agy-session',
        resetModelToDefault: true,
        defaultModelHint: prevSnap.defaultModelHint ?? prevSnap.initialModel,
        resetEffortToDefault: true,
        defaultEffortHint: prevSnap.defaultEffortHint ?? prevSnap.initialEffort,
        wakeupPromptText: '第二次接回继续做',
        wakeupPromptLabel: '第二次接回继续做',
      });
      driver2.start();
      const init2 = inbox2.entries().find(e => e.method === 'initialize');
      driver2.line(JSON.stringify({ jsonrpc: '2.0', id: init2.seq, result: { protocolVersion: 1, authMethods: [] } }));
      const load2 = inbox2.entries().find(e => e.method === 'session/load');
      driver2.line(JSON.stringify({
        jsonrpc: '2.0',
        id: load2.seq,
        result: {
          sessionId: 'old-agy-session',
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'other-model', options: [{ value: 'gemini-default', name: 'Default' }, { value: 'other-model', name: 'Other' }] },
            { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
          ],
        },
      }));
      const modelSet2 = inbox2.entries().find(e => e.method === 'session/set_config_option' && e.text === 'gemini-default');
      assert.ok(modelSet2, 'second consecutive native resume must still reset to gemini-default');
      driver2.line(JSON.stringify({
        jsonrpc: '2.0',
        id: modelSet2.seq,
        result: {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gemini-default', options: [{ value: 'gemini-default', name: 'Default' }, { value: 'other-model', name: 'Other' }] },
            { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
          ],
        },
      }));
      const effortSet2 = inbox2.entries().find(e => e.method === 'session/set_config_option' && e.text === 'medium');
      assert.ok(effortSet2, 'second consecutive native resume must still reset effort to medium');
      driver2.line(JSON.stringify({
        jsonrpc: '2.0',
        id: effortSet2.seq,
        result: {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gemini-default', options: [{ value: 'gemini-default', name: 'Default' }, { value: 'other-model', name: 'Other' }] },
            { id: 'thought_level', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
          ],
        },
      }));
      assert.ok(inbox2.entries().some(e => e.method === 'session/prompt'), 'second resume sends prompt after resets');
      assert.equal(driver2.snapshot().model, 'gemini-default');
      assert.equal(driver2.snapshot().effort, 'medium');
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }

    // 跨模型恢复回归：原模型 A 默认 high，接回时切到模型 B（默认 medium、且支持 high），
    // 无论 effort 缺省还是显式 default，都必须保持/采用 B 的默认 medium，绝不把旧模型 A 的 high 覆盖给 B
    for (const explicitDefault of [false, true]) {
      const dir3 = mkdtempSync(join(tmpdir(), 'agy-cross-model-effort-'));
      try {
        const inbox3 = new AttemptInbox(dir3);
        const driver3 = new AgyDriver(inbox3, dir3, {
          cwd: dir3,
          permissionMode: 'default',
          resumeSessionId: 'old-agy-session',
          requestedModel: 'model-b',
          ...(explicitDefault ? { requestedEffort: 'default' } : {}),
          resetEffortToDefault: true,
          defaultModelHint: 'model-a',
          wakeupPromptText: '换模型 B 继续',
          wakeupPromptLabel: '换模型 B 继续',
        });
        driver3.start();
        const init3 = inbox3.entries().find(e => e.method === 'initialize');
        driver3.line(JSON.stringify({ jsonrpc: '2.0', id: init3.seq, result: { protocolVersion: 1, authMethods: [] } }));
        const load3 = inbox3.entries().find(e => e.method === 'session/load');
        driver3.line(JSON.stringify({
          jsonrpc: '2.0',
          id: load3.seq,
          result: {
            sessionId: 'old-agy-session',
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'model-a', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] },
              { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
            ],
          },
        }));
        const modelSet3 = inbox3.entries().find(e => e.method === 'session/set_config_option' && e.text === 'model-b');
        assert.ok(modelSet3, 'must switch to model-b first');
        // 切到 model-b 后 ACP 回包已公布 B 的默认档位 medium（同时仍支持 high）
        driver3.line(JSON.stringify({
          jsonrpc: '2.0',
          id: modelSet3.seq,
          result: {
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'model-b', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] },
              { id: 'thought_level', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
            ],
          },
        }));
        const effortSets3 = inbox3.entries().filter(e => e.method === 'session/set_config_option' && e.text !== 'model-b');
        assert.equal(effortSets3.length, 0, 'must not override model-b default medium with stale model-a high');
        assert.ok(inbox3.entries().some(e => e.method === 'session/prompt'), 'prompt is sent immediately with model-b default medium');
        assert.equal(driver3.snapshot().model, 'model-b');
        assert.equal(driver3.snapshot().effort, 'medium');
      } finally {
        rmSync(dir3, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit default reset restores true CLI default on codex (even after explicit start override), dynamically updates effort on subsequent /model, and drops missing nativeAgents', async t => {
  const fakeCatalog = {
    catalogForAgent: ({ engine }) => engine === 'codex' ? {
      defaultModel: 'default',
      resolvedDefaultModel: 'gpt-5.3-codex',
      allowCustom: true,
      options: [
        { value: 'default', label: '跟随 CLI 默认', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', source: 'cli', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { value: 'gpt-5.4', label: 'GPT-5.4', source: 'cli', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { value: 'o3', label: 'o3', source: 'cli', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
    } : undefined,
    knownAgyModelValues: () => [],
    engineStatus: () => undefined,
    recordRuntimeOptions: () => {},
    recordModelEfforts: () => {},
    recordRuntimeHealthy: () => {},
    recordRuntimeAlert: () => {},
    recordCodexRateLimits: () => {},
    scheduleAgyQuotaRefresh: () => {},
  };
  const h = await harness(t, { modelCatalog: fakeCatalog });
  // 写入独立的 Codex CLI 默认配置（A = gpt-5.3-codex），首次交接故意显式指定 B = gpt-5.4
  const codexHome = join(h.root, 'home', '.codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-5.3-codex"\n');

  await h.settled(1);
  const claudeFirst = h.session();
  assert.equal(claudeFirst.nativeAgents?.claude?.engine, 'claude-code');

  // Claude → agy 指定 gemini-4-neon
  assert.equal((await h.switchTo({ agentId: 'agy', model: 'gemini-4-neon' })).status, 202);
  await h.settled(2, 'agy');
  assert.equal(h.session().model?.value, 'gemini-4-neon');

  // agy → Codex 首次启动显式指定 B = gpt-5.4 + xhigh（区别于 config.toml 默认 A = gpt-5.3-codex）
  assert.equal((await h.switchTo({ agentId: 'codex', model: 'gpt-5.4', effort: 'xhigh' })).status, 202);
  await h.settled(3, 'codex');
  assert.equal(h.session().model?.value, 'gpt-5.4');

  // Codex → agy 接回原会话并显式恢复默认模型
  assert.equal((await h.switchTo({ agentId: 'agy', model: 'default' })).status, 202);
  await h.settled(4, 'agy');
  const agyReset = h.session();
  assert.equal(agyReset.model?.requested, 'default');
  assert.equal(agyReset.model?.value, 'gemini-acp-fixture', 'agy native resume must reset model back to its initial default');
  const agyResetState = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a4`, 'agy.json'), 'utf8'));
  assert.equal(agyResetState.resetModelToDefault, true);
  assert.equal(agyResetState.defaultModelHint, 'gemini-acp-fixture');

  // agy → Codex 接回原会话并显式恢复默认：必须按 config.toml / catalog 恢复到 A = gpt-5.3-codex，绝不把首次显式指定的 gpt-5.4 当成默认！
  assert.equal((await h.switchTo({ agentId: 'codex', model: 'default', effort: 'default' })).status, 202);
  await h.settled(5, 'codex');
  const codexReset = h.session();
  assert.equal(codexReset.model?.requested, 'default');
  assert.equal(codexReset.effort?.requested, 'default');
  assert.equal(codexReset.model?.value, 'gpt-5.3-codex', 'codex native resume with model=default must restore CLI default A, not prior explicit override B');
  const codexAttempt5Entries = new AttemptInbox(join(h.config.dataDir, 'control', `${h.stageId}-a5`)).entries();
  const resumeEntry = codexAttempt5Entries.find(e => e.method === 'thread/resume');
  assert.equal(JSON.parse(resumeEntry.line).params.model, 'gpt-5.3-codex', 'thread/resume must explicitly send CLI default model');
  const firstTurnStart = codexAttempt5Entries.find(e => e.method === 'turn/start');
  assert.ok(firstTurnStart, 'turn/start must be sent');
  assert.equal(JSON.parse(firstTurnStart.line).params.effort, 'high', 'turn/start resets effort to effective default model effort');

  // 恢复默认后再通过 /model 改模为 o3（o3 默认强度为 medium），普通输入走 codexSendText：应携带新模型 o3 及动态解析的 medium，绝不残留 gpt-5.3-codex 的 high
  const changeModelRes = await h.request(`/stages/${h.stageId}/model?attempt=5`, { model: 'o3' });
  assert.equal(changeModelRes.status, 202, JSON.stringify(changeModelRes.body));
  await h.local.sendInput(h.stage(), '用 o3 再核对一遍', 'admin');
  await until(() => h.session().rounds.length === 6 && h.session().canAccept, 'round 6 with o3');
  const laterTurnStart = new AttemptInbox(join(h.config.dataDir, 'control', `${h.stageId}-a5`)).entries().filter(e => e.method === 'turn/start').at(-1);
  const laterParams = JSON.parse(laterTurnStart.line).params;
  assert.equal(laterParams.model, 'o3');
  assert.equal(laterParams.effort, 'medium', 'codexSendText must dynamically resolve o3 default effort (medium), not stale high');
  assert.equal(h.session().model?.value, 'o3');

  // fork-summary 支持同时指定新模型与推理强度
  const forked = await h.request(`/stages/${h.stageId}/fork-summary?attempt=5`, {
    requestId: randomUUID(), model: 'o3', effort: 'high', note: '换清爽上下文用 o3',
  });
  assert.equal(forked.status, 202, JSON.stringify(forked.body));
  await h.settled(6, 'codex');
  assert.equal(h.session().model?.requested, 'o3');
  assert.equal(h.session().effort?.requested, 'high');

  // 删除 Claude 原生会话文件后，nativeAgents 不再误报 Claude 可接回
  const claudeFile = join(h.root, 'claude-home', 'projects', '-cockpit-fixture', `${claudeFirst.sessionId}.jsonl`);
  assert.equal(existsSync(claudeFile), true);
  unlinkSync(claudeFile);
  h.local.sessionCache.clear();
  const afterDelete = h.session();
  assert.equal(afterDelete.nativeAgents?.claude, undefined, 'nativeAgents must drop agents whose native session file is missing');
});
