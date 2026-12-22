import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { agyPromptLine, parseAgySessionRounds } from '../src/task-center/agy-live.ts';
import { RetentionService } from '../src/task-center/retention.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { buildParentCallbackMessage } from '../src/task-center/delegation-briefing.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { readWorktreeFile, readWorktreeTree } from '../src/task-center/session-files.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { scanClaudeDiskSkills } from '../src/task-center/session-skills.ts';

const require = createRequire(import.meta.url);
const snapshots = require(resolve('scripts/cockpit/local-snapshots.cjs'));

function tmpDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('P2-3: AttemptInbox inboxDirSig & ackFileSig change on write/ack and stay stable otherwise', t => {
  const dir = tmpDir('p2-inbox-sig-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  const sig0 = inbox.inboxDirSig();
  const ack0 = inbox.ackFileSig();
  assert.equal(inbox.inboxDirSig(), sig0);
  assert.equal(inbox.ackFileSig(), ack0);

  inbox.send(JSON.stringify({ type: 'user', text: 'hello' }));
  const sig1 = inbox.inboxDirSig();
  assert.notEqual(sig1, sig0);

  mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1 }));
  const ack1 = inbox.ackFileSig();
  assert.notEqual(ack1, ack0);
});

test('P2-4a: LocalStageExecutor reads request-metrics.jsonl incrementally and indexes lookups in O(1)', t => {
  const root = tmpDir('p2-relay-metrics-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stageId = 'stg-metrics';
  const controlDir = join(dataDir, 'control', `${stageId}-a1`);
  mkdirSync(join(controlDir, 'receipts'), { recursive: true });
  const metricsPath = join(controlDir, 'receipts', 'request-metrics.jsonl');
  const line1 = JSON.stringify({ engine: 'claude-code', roundIndex: 1, outputTokens: 120, durationMs: 1500 }) + '\n';
  writeFileSync(metricsPath, line1);

  const executor = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt') });
  const idx1 = executor.readRelayRequestMetrics(controlDir);
  assert.equal(idx1.entries.length, 1);
  assert.equal(idx1.byteOffset, Buffer.byteLength(line1));
  assert.deepEqual(idx1.claudeByRound.get(1), [{ outputTokens: 120, durationMs: 1500 }]);

  // Append a second line; cached index should incrementally advance byteOffset in place
  const line2 = JSON.stringify({ engine: 'claude-code', roundIndex: 2, outputTokens: 250, durationMs: 2200 }) + '\n';
  writeFileSync(metricsPath, line1 + line2);
  const idx2 = executor.readRelayRequestMetrics(controlDir);
  assert.equal(idx2, idx1, 'incremental append updates existing indexed cache entry in place');
  assert.equal(idx2.entries.length, 2);
  assert.equal(idx2.byteOffset, Buffer.byteLength(line1 + line2));
  assert.deepEqual(idx2.claudeByRound.get(2), [{ outputTokens: 250, durationMs: 2200 }]);
});

test('P2-4b: AgyReplayParser incremental prompt cursor handles multi-round stream accurately', () => {
  const entries = [
    { seq: 1, kind: 'prompt', method: 'session/prompt', text: 'first prompt', line: agyPromptLine(1, 's1', 'first prompt'), at: '2026-12-07T00:00:00.000Z', logOffset: 0 },
    { seq: 2, kind: 'prompt', method: 'session/prompt', text: 'second prompt', line: agyPromptLine(2, 's1', 'second prompt'), at: '2026-12-07T00:01:00.000Z', logOffset: 200 },
  ];
  const line1 = JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer one\n状态：等待确认' } } } });
  const line2 = JSON.stringify({ id: 1, result: { stopReason: 'end_turn' } });
  const pad = ' '.repeat(Math.max(0, 210 - Buffer.byteLength(line1) - Buffer.byteLength(line2) - 2));
  const line3 = JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer two' } } } });
  const line4 = JSON.stringify({ id: 2, result: { stopReason: 'end_turn' } });

  const snap = parseAgySessionRounds([line1, line2, pad, line3, line4].join('\n'), entries, 2);
  assert.equal(snap.rounds.length, 2);
  assert.match(snap.rounds[0].conclusion ?? '', /answer one/);
  assert.match(snap.rounds[1].conclusion ?? '', /answer two/);
});

test('P2-5a: local-snapshots.cjs keeps cumulative totalFiles only on the latest round', t => {
  const root = tmpDir('p2-snapshots-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const control = join(root, 'control');
  mkdirSync(repo, { recursive: true });
  mkdirSync(control, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  snapshots.initialize(control, repo, git(repo, 'rev-parse', 'HEAD'));
  writeFileSync(join(repo, 'f1.txt'), 'one\n');
  snapshots.recordRound(control, repo, 'r:1', 10);
  writeFileSync(join(repo, 'f2.txt'), 'two\n');
  snapshots.recordRound(control, repo, 'r:2', 20);
  writeFileSync(join(repo, 'f3.txt'), 'three\n');
  snapshots.recordRound(control, repo, 'r:3', 30);

  const ledger = snapshots.readLedger(control);
  assert.equal(ledger.rounds.length, 3);
  assert.equal(ledger.rounds[0].totalFiles, undefined, 'round 1 must not retain duplicated totalFiles');
  assert.equal(ledger.rounds[1].totalFiles, undefined, 'round 2 must not retain duplicated totalFiles');
  assert.deepEqual(ledger.rounds[0].files.map(f => f.path), ['f1.txt']);
  assert.deepEqual(ledger.rounds[1].files.map(f => f.path), ['f2.txt']);
  assert.deepEqual(ledger.rounds[2].files.map(f => f.path), ['f3.txt']);
  assert.deepEqual(ledger.rounds[2].totalFiles.map(f => f.path).sort(), ['f1.txt', 'f2.txt', 'f3.txt']);
});

test('P2-5b: RetentionService streams log gzip asynchronously and atomically preserves mtime', async t => {
  const root = tmpDir('p2-retention-gzip-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const { db } = openDatabase(join(dataDir, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);

  const logDir = join(dataDir, 'logs', 'stg-old');
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, 'attempt-1.log');
  const payload = 'hello-retention-line\n'.repeat(2000);
  writeFileSync(logFile, payload);
  const oldTime = new Date(Date.now() - 30 * 60_000);
  utimesSync(logFile, oldTime, oldTime);

  const retention = new RetentionService({
    store,
    workspaces: {
      worktreeDir: () => join(root, 'missing-wt'),
      worktreesSize: async () => 0,
      removeWorkItemWorktrees: async () => false,
      diffSummary: async () => undefined,
    },
    codeHost: 'disabled',
    projects: [],
    retention: { sweepIntervalMs: 3600_000, worktreeDays: 7, branchDays: 7, logDays: 30, snapshotKeep: 3 },
    dataDir,
  });

  const report = await retention.sweep();
  assert.equal(report.compressedLogs, 1);
  assert.equal(existsSync(logFile), false, 'original .log should be removed after atomic gzip');
  assert.equal(existsSync(`${logFile}.gz`), true, '.log.gz should exist');
  const inflated = gunzipSync(readFileSync(`${logFile}.gz`)).toString('utf8');
  assert.equal(inflated, payload);
});

test('P2-6: sessionChain does not silently truncate sessions with > 100 resumed attempts', t => {
  const root = tmpDir('p2-chain-depth-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stageId = 'stg-long';
  for (let a = 1; a <= 110; a++) {
    const dir = join(dataDir, 'control', `${stageId}-a${a}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'local.json'), JSON.stringify({
      engine: 'claude-code',
      controlDir: dir,
      worktree: root,
      startedAt: '2026-12-07T00:00:00.000Z',
      ...(a > 1 ? { resumedFrom: a - 1 } : {}),
    }));
  }
  const executor = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt') });
  const chain = executor.sessionChain({ id: stageId, workItemId: 'wi-long', attempts: 110 });
  assert.equal(chain.length, 110);
  assert.equal(chain[0].attempt, 1, 'attempt 1 must still be preserved beyond 100 attempts');
  assert.equal(chain[109].attempt, 110);
});

test('P2-8 & P2-14: readonly verification distinguishes unverifiable, breach, shared_dirty, clean; clearActiveChain frees memory', async t => {
  const root = tmpDir('p2-readonly-verif-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const parent = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 'parent',
    goal: 'test',
    requestedAgents: { develop: 'claude' },
    collaboration: { enabled: true, maxDelegationsPerChain: 6 },
  });
  const [parentStage] = store.listStageTasks(parent.id);

  let afterTreeValue = 'tree_base';
  let strictDiffResult = [];
  let parentRunning = false;
  const runtime = {
    listAgents: () => [{ id: 'codex', role: 'Codex', engine: 'codex', ready: true }],
    getParentContext: () => ({
      parentWorkItemId: parent.id,
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'claude',
      parentAgentLabel: 'Claude',
      parentPermissionMode: 'auto',
      worktree: root,
      isRunningTurn: parentRunning,
    }),
    captureWorktreeTree: () => afterTreeValue,
    diffWorktreeFiles: () => strictDiffResult ?? [],
    diffWorktreeFilesStrict: () => strictDiffResult,
    startChildSession: async () => {},
    continueChildSession: async () => {},
    stopChildSession: async () => {},
    wakeParentSession: async () => {},
    notifyParentChanged: () => {},
  };
  const coord = new DelegationCoordinator(store, runtime);

  // P2-14: beginUserChain + clearActiveChain
  const chainId = coord.beginUserChain(parent.id);
  assert.ok(chainId);
  coord.clearActiveChain(parent.id);
  assert.equal(coord.activeChains.has(parent.id), false);

  // 1) unverifiable when diffWorktreeFilesStrict returns undefined (git diff failure)
  afterTreeValue = 'tree_base';
  const r1 = await coord.handleIpcRequest(parent.id, {
    requestId: 'req-1', stageId: parentStage.id, nonce: 'n', action: 'delegate',
    params: { to: 'codex', title: 'check1', task: 'inspect', mode: 'readonly' },
  });
  assert.equal(r1.ok, true);
  afterTreeValue = 'tree_err';
  strictDiffResult = undefined;
  await coord.onChildRoundSettled(store.getDelegation(r1.data.delegationId).childStageId, { sessionState: 'review', conclusion: 'done' });
  const d1 = store.getDelegation(r1.data.delegationId);
  assert.equal(d1.readonlyVerification, 'unverifiable');
  const cb1 = buildParentCallbackMessage([{ delegation: d1, targetLabel: 'Codex' }]);
  assert.match(cb1, /只读核验未完成/);

  // 2) genuine breach when sole readonly child modifies file with parent idle
  afterTreeValue = 'tree_base';
  const r2 = await coord.handleIpcRequest(parent.id, {
    requestId: 'req-2', stageId: parentStage.id, nonce: 'n', action: 'delegate',
    params: { to: 'codex', title: 'check2', task: 'inspect', mode: 'readonly' },
  });
  afterTreeValue = 'tree_dirty';
  strictDiffResult = [{ status: 'M', path: 'src/a.ts', additions: 1, deletions: 0 }];
  parentRunning = false;
  await coord.onChildRoundSettled(store.getDelegation(r2.data.delegationId).childStageId, { sessionState: 'review', conclusion: 'done' });
  const d2 = store.getDelegation(r2.data.delegationId);
  assert.equal(d2.readonlyVerification, 'breach');
  assert.deepEqual(d2.readonlyBreachFiles, ['src/a.ts']);

  // 3) shared_dirty when parent turn is concurrently running
  afterTreeValue = 'tree_base';
  const r3 = await coord.handleIpcRequest(parent.id, {
    requestId: 'req-3', stageId: parentStage.id, nonce: 'n', action: 'delegate',
    params: { to: 'codex', title: 'check3', task: 'inspect', mode: 'readonly' },
  });
  afterTreeValue = 'tree_shared';
  strictDiffResult = [{ status: 'M', path: 'src/b.ts', additions: 1, deletions: 0 }];
  parentRunning = true;
  await coord.onChildRoundSettled(store.getDelegation(r3.data.delegationId).childStageId, { sessionState: 'review', conclusion: 'done' });
  const d3 = store.getDelegation(r3.data.delegationId);
  assert.equal(d3.readonlyVerification, 'shared_dirty');
  assert.deepEqual(d3.readonlyBreachFiles, ['src/b.ts']);
  const cb3 = buildParentCallbackMessage([{ delegation: d3, targetLabel: 'Codex' }]);
  assert.match(cb3, /未必全部来自该只读子任务/);
});

test('P2-9: TaskScheduler enforces maxDelegationConcurrency without deadlocking parent', async t => {
  const root = tmpDir('p2-sched-cap-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);

  const parent = store.createWorkItem({ projectId: 'p1', template: 'session', title: 'parent', goal: 'g' });
  const child1 = store.createWorkItem({ projectId: 'p1', template: 'session', title: 'c1', goal: 'g', parentWorkItemId: parent.id });
  const child2 = store.createWorkItem({ projectId: 'p1', template: 'session', title: 'c2', goal: 'g', parentWorkItemId: parent.id });
  const child3 = store.createWorkItem({ projectId: 'p1', template: 'session', title: 'c3', goal: 'g', parentWorkItemId: parent.id });

  const started = [];
  const resolvers = new Map();
  const fakeExecutor = {
    run(execution) {
      started.push(execution.stage.workItemId);
      return new Promise(resolve => {
        resolvers.set(execution.stage.workItemId, () => resolve({ status: 'completed', summary: 'ok', outputs: {} }));
      });
    },
    inspectInterrupted: async () => ({ action: 'requeue', reason: 'test' }),
  };
  const project = { id: 'p1', name: 'P1', workspaceDir: root, maxConcurrency: 1 };
  const agents = new AgentRegistry([{ id: 'claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'default', permissionMode: 'auto', skills: [], capabilities: ['develop'], projects: ['p1'], maxConcurrency: 1 }], [project], [], {}, true);
  const scheduler = new TaskScheduler(store, fakeExecutor, [project], {
    owner: 'test-core',
    agents,
    leaseMs: 10_000,
    pollIntervalMs: 50,
    globalConcurrency: 1,
    maxDelegationConcurrency: 2,
  });
  t.after(async () => {
    for (const fn of resolvers.values()) fn();
    await scheduler.stop();
  });

  await scheduler.tick();
  assert.equal(started.includes(parent.id), true, 'parent acquires normal slot');
  const runningChildren = [child1.id, child2.id, child3.id].filter(id => started.includes(id));
  assert.equal(runningChildren.length, 2, 'at most maxDelegationConcurrency (2) children start concurrently');
  const waitingChildId = [child1.id, child2.id, child3.id].find(id => !started.includes(id));
  const waitingStage = store.listStageTasks(waitingChildId)[0];
  assert.match(waitingStage.waitingReason ?? '', /等待协作子任务并发额度空闲/);

  // Complete one running child -> 3rd child can now start
  resolvers.get(runningChildren[0])();
  await new Promise(r => setTimeout(r, 30));
  await scheduler.tick();
  assert.equal(started.includes(waitingChildId), true, '3rd child starts once a delegation slot frees');
});

test('P2-10: session-files enforces early scan cap on flat directories and recursive tree', t => {
  const dir = tmpDir('p2-files-cap-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < 40; i++) {
    writeFileSync(join(dir, `file-${String(i).padStart(3, '0')}.txt`), `body-${i}`);
  }
  const dirRes = readWorktreeFile(dir, '.', { scanLimit: 10 });
  assert.equal(dirRes.kind, 'directory');
  assert.equal(dirRes.truncated, true);
  assert.equal(dirRes.entries.length, 10);

  const treeRes = readWorktreeTree(dir, { maxEntries: 10, isGitRepo: false });
  assert.equal(treeRes.truncated, true);
  assert.ok(treeRes.entries.length <= 10);
});

test('P2-11a: scanClaudeDiskSkills discovers frontmatter from multi-MB SKILL.md via bounded prefix read', t => {
  const root = tmpDir('p2-skills-bounded-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skillDir = join(root, '.claude', 'skills', 'huge-skill');
  mkdirSync(skillDir, { recursive: true });
  const bigBody = 'x'.repeat(2 * 1024 * 1024);
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: huge-skill\ndescription: Fast prefix discovery\n---\n\n${bigBody}`);

  const res = scanClaudeDiskSkills({
    env: { HOME: join(root, 'empty-home') },
    project: { id: 'p1', name: 'P1', workspaceDir: root },
  });
  const found = res.skills.find(s => s.name === 'huge-skill');
  assert.ok(found, 'should discover huge-skill');
  assert.equal(found.description, 'Fast prefix discovery');
});

test('P2-11b: AttachmentStore throttles prune() across rapid uploads and prunes when interval elapses', t => {
  const root = tmpDir('p2-attachments-prune-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = 1_000_000;
  const store = new AttachmentStore(root, () => clock);

  const first = store.save('a.txt', 'text/plain', Buffer.from('alpha'));
  const firstDir = join(root, 'attachments', 'blobs', first.id);
  assert.equal(existsSync(firstDir), true);

  // Create a synthetic expired blob directory right after first save (within 5m throttle window)
  const fakeOldDir = join(root, 'attachments', 'blobs', '0'.repeat(64));
  mkdirSync(fakeOldDir, { recursive: true });
  const ancient = new Date(clock - 40 * 86_400_000);
  utimesSync(fakeOldDir, ancient, ancient);

  clock += 10_000; // only 10s later -> prune throttled
  store.save('b.txt', 'text/plain', Buffer.from('beta'));
  assert.equal(existsSync(fakeOldDir), true, 'prune should be throttled within 5 minutes');

  clock += 6 * 60_000; // > 5m later -> prune runs
  store.save('c.txt', 'text/plain', Buffer.from('gamma'));
  assert.equal(existsSync(fakeOldDir), false, 'expired blob pruned once throttle interval elapses');
});

test('P2-13 backend: Goal state does not inherit across an engine switch, but does inherit on same-engine resume', t => {
  const root = tmpDir('p2-goal-engine-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stageId = 'stg-goal-switch';
  const a1Dir = join(dataDir, 'control', `${stageId}-a1`);
  const a2Dir = join(dataDir, 'control', `${stageId}-a2`);
  const a3Dir = join(dataDir, 'control', `${stageId}-a3`);
  mkdirSync(a1Dir, { recursive: true });
  mkdirSync(a2Dir, { recursive: true });
  mkdirSync(a3Dir, { recursive: true });

  const codexGoal = {
    objective: 'Ship feature X',
    status: 'active',
    startedAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:01:00.000Z',
    capabilities: { canPauseResume: true, canEditBudget: true, stateSync: 'native' },
  };
  writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
    engine: 'codex',
    controlDir: a1Dir,
    worktree: root,
    startedAt: '2026-12-07T00:00:00.000Z',
    goal: codexGoal,
  }));
  // Same-engine resume (a2 = codex)
  writeFileSync(join(a2Dir, 'local.json'), JSON.stringify({
    engine: 'codex',
    controlDir: a2Dir,
    worktree: root,
    startedAt: '2026-12-07T00:02:00.000Z',
    resumedFrom: 1,
  }));
  // Engine switch (a3 = claude-code)
  writeFileSync(join(a3Dir, 'local.json'), JSON.stringify({
    engine: 'claude-code',
    controlDir: a3Dir,
    worktree: root,
    startedAt: '2026-12-07T00:03:00.000Z',
    resumedFrom: 2,
  }));

  const executor = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt') });
  const sameEngineView = executor.session({ id: stageId, workItemId: 'wi-1', attempts: 2, status: 'claimed' });
  assert.equal(sameEngineView.goal?.objective, 'Ship feature X', 'same-engine resume keeps active goal');

  const switchedView = executor.session({ id: stageId, workItemId: 'wi-1', attempts: 3, status: 'claimed' });
  assert.equal(switchedView.goal, undefined, 'cross-engine switch must NOT inherit previous engine goal');
});
