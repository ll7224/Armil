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
async function harness(t) {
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
    env: { HOME: join(root, 'home'), CODEX_HOME: join(root, 'home', '.codex'), CLAUDE_CONFIG_DIR: join(root, 'claude-home'), COCKPIT_FIXTURE_DELAY_MS: '20' } });
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'switch-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 3 });
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), controls: scheduler, liveInput: local, attachments,
    cockpit: { executor: local, projectId: 'p', agents: config.agents }, engineOf: id => config.agents.find(agent => agent.id === id)?.engine });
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
  return { root, config, store, local, item, stageId, stage, session, request, switchTo, settled, promptOf };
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
