import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { processAlive, processStartedAt } from '../src/task-center/process-identity.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { CockpitSchema } from '../src/task-center/api-contract.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(fn) {
  // Several cockpit integration files can run in parallel under node:test; process startup
  // may be slower than the standalone probe while the relay remains healthy.
  const end = Date.now() + 30_000;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for cockpit recovery state');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function harness(t, { goal = '长任务：恢复后继续', exitAfterFirstTurn = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-recovery-'));
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Cockpit probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  const claudeHome = join(root, 'claude-home');
  const argsFile = join(root, 'cli-args.jsonl');
  const projects = [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 1, limits: { silentTimeoutMs: 60_000, maxDurationMs: 120_000 } }];
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects,
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'], maxConcurrency: 1 }] }, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const env = { CLAUDE_CONFIG_DIR: claudeHome, COCKPIT_ARGS_FILE: argsFile, ...(exitAfterFirstTurn ? { COCKPIT_EXIT_AFTER_FIRST_TURN: '1' } : {}) };
  let local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'),
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env });
  const workItem = store.createWorkItem({ projectId: 'p', template: 'session', title: '恢复会话', goal, requestedAgents: { develop: 'claude' } });
  const stageId = store.listStageTasks(workItem.id)[0].id;
  let scheduler;
  const start = owner => {
    scheduler = new TaskScheduler(store, local, config.projects, { owner, agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
    scheduler.start();
    return scheduler;
  };
  t.after(async () => {
    await scheduler?.stop();
    const stage = store.getStageTask(stageId);
    if (stage) await local.ensureStopped(stage).catch(() => {});
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, source, config, claudeHome, argsFile, db, store, agents, stageId, start,
    get local() { return local; }, get scheduler() { return scheduler; }, set local(value) { local = value; } };
}

test('a core restart reattaches the same live relay and continues its input sequence', async t => {
  const h = harness(t);
  h.start('core-1');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds[0]?.steps[0]);
  const original = h.store.getStageTask(h.stageId);
  const firstView = h.local.session(original);
  const firstRecord = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'local.json'), 'utf8'));
  const firstReceipt = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json'), 'utf8'));

  await h.scheduler.stop();
  assert.equal(h.store.getStageTask(h.stageId).status, 'claimed', 'shutdown leaves the claim for the next core');
  assert.ok(processAlive(firstRecord.relayPid));
  assert.ok(processAlive(firstReceipt.pid), 'the CLI survives core shutdown');

  h.local = new LocalStageExecutor({ dataDir: h.config.dataDir, worktreeDir: join(h.root, 'worktrees'),
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { CLAUDE_CONFIG_DIR: h.claudeHome, COCKPIT_ARGS_FILE: h.argsFile } });
  h.start('core-2');
  await until(() => h.store.getStageTask(h.stageId).owner === 'core-2');
  const reattached = h.store.getStageTask(h.stageId);
  assert.equal(reattached.attempts, 1, 'reattachment does not create a new attempt');
  assert.equal(reattached.status, 'claimed');
  assert.equal(h.local.session(reattached).worktree, firstView.worktree);
  const seq = await h.local.sendInput(reattached, '核心重启后送达的要求', 'admin');
  assert.equal(seq, 2);
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds[0]?.inputs.length === 2);
  const continued = h.local.session(h.store.getStageTask(h.stageId));
  assert.deepEqual(continued.rounds[0].inputs.map(input => input.seq), [1, 2]);
  assert.equal(continued.rounds[0].inputs[1].text, '核心重启后送达的要求');
  assert.equal(JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'ack.json'), 'utf8')).seq, 2);
  const launches = readFileSync(h.argsFile, 'utf8').trim().split('\n');
  assert.equal(launches.length, 1, 'core reattachment does not launch a duplicate CLI');
});

test('a core restart does not turn approvals already auto-allowed under bypassPermissions back into pending cards', async t => {
  const h = harness(t, { goal: '审批通过测试：重启后不重复' });
  h.start('core-1');
  const first = await until(() => h.local.session(h.store.getStageTask(h.stageId)).approvals.find(approval => approval.status === 'pending'));
  await h.local.setPermissionMode(h.store.getStageTask(h.stageId), 'bypassPermissions', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds[0]?.state === 'review');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '审批通过测试：第二轮自动放行', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds[1]?.state === 'review');
  const controlDir = join(h.config.dataDir, 'control', `${h.stageId}-a1`);
  const before = h.local.session(h.store.getStageTask(h.stageId)).approvals;
  assert.deepEqual(before.map(approval => [approval.id, approval.status]), [[first.id, 'allowed']], 'auto-allowed requests never become cards');

  await h.scheduler.stop();
  h.local = new LocalStageExecutor({ dataDir: h.config.dataDir, worktreeDir: join(h.root, 'worktrees'),
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { CLAUDE_CONFIG_DIR: h.claudeHome, COCKPIT_ARGS_FILE: h.argsFile } });
  h.start('core-2');
  await until(() => h.store.getStageTask(h.stageId).owner === 'core-2');
  // 第三轮的自动允许发生在重放之后，等到它即说明新核心已重读完前两轮的审批请求
  await h.local.sendInput(h.store.getStageTask(h.stageId), '审批通过测试：第三轮自动放行', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds[2]?.state === 'review');
  const after = h.local.session(h.store.getStageTask(h.stageId)).approvals;
  assert.deepEqual(after.map(approval => [approval.id, approval.status]), [[first.id, 'allowed']], 'replay after a core restart re-lists no approvals');
  const autoAnswers = readdirSync(join(controlDir, 'inbox'))
    .map(name => { try { return JSON.parse(readFileSync(join(controlDir, 'inbox', name), 'utf8')); } catch { return undefined; } })
    .filter(entry => entry?.kind === 'approval_auto').map(entry => entry.requestId).sort();
  assert.deepEqual(autoAnswers, ['approval-2', 'approval-3'], 'each request is auto-allowed exactly once');
});

test('approvals already answered by an automatic allow are not pending even if a request file was recorded', () => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-approval-auto-'));
  try {
    const inbox = new AttemptInbox(root);
    inbox.send('{}', { actor: 'core', kind: 'approval_auto', requestId: '7', allow: true, text: '全量放开自动允许' });
    // 旧版本核心重启重放时会写下这样的请求文件
    inbox.recordRequest({ id: '7', tool: 'Bash', input: { command: 'ls' } });
    const [request] = inbox.approvals();
    assert.equal(request.status, 'allowed');
    assert.equal(request.by, 'core');
    assert.throws(() => inbox.answer('7', true, 'admin', ''), /已经允许过了/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an exited CLI becomes resumable and resumes the saved Claude session in its original worktree', async t => {
  const h = harness(t, { goal: '完成后让 CLI 退出，测试原会话续接', exitAfterFirstTurn: true });
  h.start('core-1');
  await until(() => h.store.getStageTask(h.stageId).status === 'needs_attention');
  const interrupted = h.store.getStageTask(h.stageId);
  const before = h.local.session(interrupted);
  assert.equal(before.state, 'interrupted');
  await until(async () => (await h.local.resumeState(interrupted)).available);
  const readyToResume = h.local.session(h.store.getStageTask(h.stageId));
  assert.deepEqual(readyToResume.resume, { available: true });
  CockpitSchema.parse({ available: true, project: { id: 'p', name: 'P' }, agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{ workItem: h.store.getWorkItem(interrupted.workItemId), stage: interrupted, session: readyToResume }] });
  const args = readFileSync(h.argsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(args[0].includes('--session-id'));
  const sessionId = args[0][args[0].indexOf('--session-id') + 1];
  const worktree = before.worktree;
  const branch = before.branch;

  await h.scheduler.controlWorkItem(interrupted.workItemId, 'resume', { stageId: interrupted.id, attempt: interrupted.attempts }, 'admin');
  await until(() => h.store.getStageTask(h.stageId).attempts === 2 && h.store.getStageTask(h.stageId).status === 'claimed');
  const resumedStage = h.store.getStageTask(h.stageId);
  const resumedView = h.local.session(resumedStage);
  assert.equal(resumedStage.resumedFrom, 1);
  assert.equal(resumedView.worktree, worktree);
  assert.equal(resumedView.branch, branch);
  assert.equal(resumedView.rounds.length, 1, 'the previous attempt remains in the conversation');

  await h.local.sendInput(resumedStage, '从保存的上下文继续', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  const finalView = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(finalView.rounds.length, 2);
  assert.equal(finalView.rounds[1].inputs[0].text, '从保存的上下文继续');
  const launches = readFileSync(h.argsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(launches.length, 2);
  assert.equal(launches[1][launches[1].indexOf('--resume') + 1], sessionId);
  assert.ok(existsSync(join(h.claudeHome, 'projects', '-cockpit-fixture', `${sessionId}.jsonl`)));
  h.local.accept(h.store.getStageTask(h.stageId));
  await until(() => h.store.getWorkItem(interrupted.workItemId).status === 'completed');
});

test('startup orphan reconciliation stops only relays that no longer own a claimed session', async t => {
  const h = harness(t);
  h.start('core-1');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds[0]?.steps[0]);
  await h.scheduler.stop();
  const stage = h.store.getStageTask(h.stageId);
  assert.ok(processAlive(JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'local.json'), 'utf8')).relayPid));
  h.store.markNeedsAttention(stage, 'core-1', '测试将其变为非活动会话');
  const cleaned = await h.local.reconcileOrphans(h.store);
  assert.equal(cleaned, 1);
  const receiptPath = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json');
  await until(() => JSON.parse(readFileSync(receiptPath, 'utf8')).exitedAt);
  const events = readFileSync(join(h.config.dataDir, 'local-orphans.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.at(-1).outcome, 'stopped');
});

test('a recycled PID with a different start identity is not treated as the recorded relay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-pid-reuse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const stageId = 'stage-pid-reuse';
  const controlDir = join(dataDir, 'control', `${stageId}-a1`);
  mkdirSync(controlDir, { recursive: true }); mkdirSync(worktreeDir, { recursive: true });
  const startedAt = processStartedAt(process.pid);
  assert.ok(startedAt, 'the host exposes process start identity');
  writeFileSync(join(controlDir, 'local.json'), JSON.stringify({ sessionId: 'not-resumable', worktree: worktreeDir, branch: 'branch', base: 'base',
    startedAt: new Date().toISOString(), controlDir, relayPid: process.pid, relayIdentity: `${startedAt}:different` }));
  const local = new LocalStageExecutor({ dataDir, worktreeDir });
  const record = JSON.parse(readFileSync(join(controlDir, 'local.json'), 'utf8'));
  assert.deepEqual(local.processStates(record, controlDir), { relay: 'dead', cli: 'unknown' });
  assert.ok(processAlive(process.pid), 'identity mismatch never signals the unrelated current process');
});

test('an accepted session completes when its zero-exit receipt arrives during process inspection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-final-receipt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = { id: 'receipt-race', workItemId: 'w', attempts: 1, status: 'claimed' };
  const dataDir = join(root, 'data');
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'claude-code', sessionId: 'receipt-session', controlDir: dir,
    worktree: join(root, 'not-needed-for-replay'), branch: 'fixture', base: 'fixture', startedAt: new Date().toISOString(), acceptedAt: new Date().toISOString() }));
  const log = stageLogPath(dataDir, stage.id, 1);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  writeFileSync(log, `${JSON.stringify({ type: 'result', subtype: 'success', result: '已完成\n状态：完成', is_error: false })}\n`);
  const receipt = join(dir, 'receipts', 'state.json');
  writeFileSync(receipt, '{}');
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  local.processStates = () => {
    // Exactly the real race: the prior read saw no exit, then PID inspection
    // observes dead processes after the relay has already written exit code 0.
    writeFileSync(receipt, JSON.stringify({ exitedAt: new Date().toISOString(), exitCode: 0 }));
    return { relay: 'dead', cli: 'dead' };
  };
  assert.deepEqual(await local.follow({ stage, signal: new AbortController().signal }), { output: '已完成' });
});

test('an accepted session waits for a delayed zero-exit receipt after a dead relay is observed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-delayed-receipt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = { id: 'delayed-receipt-race', workItemId: 'w', attempts: 1, status: 'claimed' };
  const dataDir = join(root, 'data');
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'claude-code', sessionId: 'receipt-session', controlDir: dir,
    worktree: join(root, 'not-needed-for-replay'), branch: 'fixture', base: 'fixture', startedAt: new Date().toISOString(), acceptedAt: new Date().toISOString() }));
  const log = stageLogPath(dataDir, stage.id, 1);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  writeFileSync(log, `${JSON.stringify({ type: 'result', subtype: 'success', result: '已完成\n状态：完成', is_error: false })}\n`);
  const receipt = join(dir, 'receipts', 'state.json');
  writeFileSync(receipt, '{}');
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  local.processStates = () => {
    setTimeout(() => writeFileSync(receipt, JSON.stringify({ exitedAt: new Date().toISOString(), exitCode: 0 })), 30).unref();
    return { relay: 'dead', cli: 'unknown' };
  };
  assert.deepEqual(await local.follow({ stage, signal: new AbortController().signal }), { output: '已完成' });
});

test('an accepted session completes when CLI reports unknown mid-exit while relay is flushing receipt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-mid-exit-unknown-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = { id: 'mid-exit-race', workItemId: 'w', attempts: 1, status: 'claimed' };
  const dataDir = join(root, 'data');
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'agy', sessionId: 'receipt-session', controlDir: dir,
    worktree: join(root, 'not-needed-for-replay'), branch: 'fixture', base: 'fixture', startedAt: new Date().toISOString(), acceptedAt: new Date().toISOString() }));
  const log = stageLogPath(dataDir, stage.id, 1);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  writeFileSync(log, `${JSON.stringify({ id: 1, result: { stopReason: 'end_turn' } })}\n`);
  const receipt = join(dir, 'receipts', 'state.json');
  writeFileSync(receipt, '{}');
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  local.processStates = () => {
    setTimeout(() => writeFileSync(receipt, JSON.stringify({ exitedAt: new Date().toISOString(), exitCode: 0 })), 30).unref();
    return { relay: 'alive', cli: 'unknown' };
  };
  assert.deepEqual(await local.follow({ stage, signal: new AbortController().signal }), { output: '' });
});

test('a new core completes an accepted session that exits while the previous core is stopped', async t => {
  const h = harness(t, { goal: '验收后核心停机，下一核心回填完成' });
  h.start('core-1');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).canAccept);
  const stage = h.store.getStageTask(h.stageId);
  const conclusion = h.local.session(stage).rounds.at(-1).conclusion;
  h.local.accept(stage);
  // Stop synchronously after accept, before the follower can settle the result.
  await h.scheduler.stop();
  assert.equal(h.store.getStageTask(h.stageId).status, 'claimed');
  const receiptPath = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json');
  await until(() => JSON.parse(readFileSync(receiptPath, 'utf8')).exitedAt);
  assert.equal(JSON.parse(readFileSync(receiptPath, 'utf8')).exitCode, 0);
  const recordPath = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'local.json');
  await until(() => {
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    const processes = h.local.processStates(record, record.controlDir);
    return processes.relay === 'dead' && processes.cli === 'dead';
  });
  h.local = new LocalStageExecutor({ dataDir: h.config.dataDir, worktreeDir: join(h.root, 'worktrees'),
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { CLAUDE_CONFIG_DIR: h.claudeHome } });
  h.start('core-2');
  await until(() => h.store.getStageTask(h.stageId).status !== 'claimed');
  const recovered = h.store.getStageTask(h.stageId);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.result, conclusion);
  assert.equal(recovered.attempts, 1);
  assert.equal(h.store.getWorkItem(stage.workItemId).status, 'completed');
  assert.equal(readFileSync(h.argsFile, 'utf8').trim().split('\n').length, 1, 'completion does not restart the CLI');
});

test('startup recovery rereads the acceptance receipt after stopping a surviving relay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-startup-receipt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stage = { id: 'startup-receipt', workItemId: 'w', attempts: 1, status: 'claimed' };
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  const file = join(dir, 'local.json');
  writeFileSync(file, JSON.stringify({ engine: 'claude-code', controlDir: dir, acceptedAt: new Date().toISOString() }));
  const log = stageLogPath(dataDir, stage.id, 1);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  writeFileSync(log, `${JSON.stringify({ type: 'result', subtype: 'success', result: '完成结论\n状态：完成', is_error: false })}\n`);
  const receipt = join(dir, 'receipts', 'state.json');
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  local.processStates = () => ({ relay: 'alive', cli: 'dead' });
  local.stopRecord = async () => { writeFileSync(receipt, JSON.stringify({ exitedAt: new Date().toISOString(), exitCode: 0 })); };
  assert.deepEqual(await local.inspectInterrupted(stage, {}), { kind: 'completed', output: '完成结论' });
  writeFileSync(receipt, JSON.stringify({ exitedAt: new Date().toISOString(), exitCode: 1 }));
  local.processStates = () => ({ relay: 'dead', cli: 'dead' });
  assert.equal((await local.inspectInterrupted(stage, {})).kind, 'unknown', 'nonzero exit is not accepted as completed');
  writeFileSync(receipt, JSON.stringify({ exitedAt: new Date().toISOString(), exitCode: 0 }));
  writeFileSync(file, JSON.stringify({ engine: 'claude-code', controlDir: dir }));
  assert.equal((await local.inspectInterrupted(stage, {})).kind, 'unknown', 'zero exit alone does not imply human acceptance');
});
