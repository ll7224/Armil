import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { createCockpitDelegationCoordinator } from '../src/task-center/delegation-runtime.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';
import {
  evaluateStreamStall,
  extractReconnectPrompt,
  formatStreamStallError,
  hasActiveToolExecution,
  isDelegationRoundEffectsClear,
  isMeaningfulStreamEvent,
  resolveStreamStallTimeoutMs,
} from '../src/task-center/session-stream-stall.ts';
import { classifySessionFault } from '../src/task-center/session.ts';
import { inspector } from '../desktop/src/ui/collaboration-inspector.ts';
import { stopLocalSessions } from './helpers/session-processes.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(check, timeout = 20_000, label = 'condition') {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) {
      const desc = typeof label === 'function' ? label() : label;
      throw new Error(`Timed out waiting for ${desc}`);
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}

function makeGitRepo(root, name = 'repo') {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  return repo;
}

/**
 * 假 Codex app-server：通过计数文件控制行为
 * - mode=stall-then-succeed: 第 1 次启动执行 1 个只读 command + 上报 tokenUsage + reasoning 后永久挂起（但仍对 turn/steer 回 turnId），第 2 次启动直接完成；
 * - mode=main-stall-then-succeed: 第 1 次启动只输出 reasoning（零副作用）后挂起，第 2 次启动直接完成；
 * - mode=long-tool: 启动后发 commandExecution(inProgress)，等待 toolWaitMs 再完成，用于验证工具执行期间不误杀。
 */
function writeFakeCodexScript(root, { counterFile, mode, toolWaitMs = 900 }) {
  const script = join(root, `fake-codex-${mode}.mjs`);
  const source = `#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const counterFile = ${JSON.stringify(counterFile)};
const mode = ${JSON.stringify(mode)};
const toolWaitMs = ${JSON.stringify(toolWaitMs)};

if (process.argv.includes('--version') || process.argv.includes('-V')) {
  process.stdout.write('codex-cli 0.179.0\\n');
  process.exit(0);
}

let launchNo = 0;
let threadId = '';
let turnId = '';
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = createInterface({ input: process.stdin });

rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    launchNo = 1;
    try { launchNo = Number(readFileSync(counterFile, 'utf8').trim()) + 1; } catch {}
    writeFileSync(counterFile, String(launchNo));
    threadId = '01a29413-9532-7892-af79-' + String(launchNo).padStart(12, '0');
    turnId = 'turn-' + launchNo;
    emit({ id: msg.id, result: { userAgent: 'agent-os-core/0.179.0' } });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    const tid = msg.params?.threadId || threadId;
    emit({ id: msg.id, result: { thread: { id: tid, cwd: msg.params?.cwd || process.cwd(), model: 'codex-2/gpt-6.3-astra', reasoningEffort: 'max', turns: [] }, model: 'codex-2/gpt-6.3-astra', reasoningEffort: 'max' } });
    emit({ method: 'thread/started', params: { thread: { id: tid } }, emittedAtMs: Date.now() });
    return;
  }
  if (msg.method === 'turn/steer') {
    // 复现真实故障：卡死在流中的 Codex 仍立即对 turn/steer 返回 turnId，但不推进流
    emit({ id: msg.id, result: { turnId } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    emit({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'turn/start') {
    emit({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    emit({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } }, emittedAtMs: Date.now() });
    if (mode === 'stall-then-succeed' && launchNo === 1) {
      emit({ method: 'item/started', params: { threadId, turnId, item: { id: 'cmd-1', type: 'commandExecution', command: '/bin/zsh -c "git status"', status: 'inProgress' } }, emittedAtMs: Date.now() });
      emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'cmd-1', type: 'commandExecution', command: '/bin/zsh -c "git status"', status: 'completed', exitCode: 0, aggregatedOutput: 'clean' } }, emittedAtMs: Date.now() });
      emit({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { inputTokens: 398464, outputTokens: 5771, totalTokens: 404235 } } }, emittedAtMs: Date.now() });
      emit({ method: 'item/started', params: { threadId, turnId, item: { id: 'rs-1', type: 'reasoning', summary: [], content: [] } }, emittedAtMs: Date.now() });
      emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'rs-1', type: 'reasoning', summary: ['**Testing shell tail extraction**'], content: [] } }, emittedAtMs: Date.now() });
      // 此后永久静默，模拟上游 custom_tool_call 流挂起
      return;
    }
    if (mode === 'main-stall-then-succeed' && launchNo === 1) {
      emit({ method: 'item/started', params: { threadId, turnId, item: { id: 'rs-1', type: 'reasoning', summary: [], content: [] } }, emittedAtMs: Date.now() });
      emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'rs-1', type: 'reasoning', summary: ['thinking'], content: [] } }, emittedAtMs: Date.now() });
      // 零副作用静默挂起
      return;
    }
    if (mode === 'always-stall') {
      emit({ method: 'item/started', params: { threadId, turnId, item: { id: 'rs-' + launchNo, type: 'reasoning', summary: [], content: [] } }, emittedAtMs: Date.now() });
      emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'rs-' + launchNo, type: 'reasoning', summary: ['thinking'], content: [] } }, emittedAtMs: Date.now() });
      return;
    }
    if (mode === 'long-tool') {
      emit({ method: 'item/started', params: { threadId, turnId, item: { id: 'cmd-long', type: 'commandExecution', command: '/bin/zsh -c "pnpm test"', status: 'inProgress' } }, emittedAtMs: Date.now() });
      setTimeout(() => {
        emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'cmd-long', type: 'commandExecution', command: '/bin/zsh -c "pnpm test"', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' } }, emittedAtMs: Date.now() });
        emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'ans-long', type: 'agentMessage', text: '长命令执行完成\\n状态：完成' } }, emittedAtMs: Date.now() });
        emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', durationMs: toolWaitMs } }, emittedAtMs: Date.now() });
      }, toolWaitMs);
      return;
    }
    // 正常完成（含第 2 次重连成功）
    emit({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { inputTokens: 12000, outputTokens: 320, totalTokens: 12320 } } }, emittedAtMs: Date.now() });
    emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'ans-' + launchNo, type: 'agentMessage', text: '重连后复核通过（Approve）\\n状态：完成' } }, emittedAtMs: Date.now() });
    emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', durationMs: 420 } }, emittedAtMs: Date.now() });
  }
});
`;
  writeFileSync(script, source, { mode: 0o755 });
  chmodSync(script, 0o755);
  return script;
}

test('stream-stall pure rules: turn/steer ack ignored, active tool exempted, readonly L1 effects clear, network fault classified', () => {
  const entries = [
    { seq: 4, method: 'turn/start', kind: 'prompt', text: '开始', at: '2026-12-20T15:30:40Z', line: JSON.stringify({ id: 4, method: 'turn/start', params: { input: [{ type: 'text', text: '开始' }] } }) },
    { seq: 5, method: 'turn/steer', text: '怎么不执行了', at: '2026-12-20T15:56:10Z', line: JSON.stringify({ id: 5, method: 'turn/steer', params: { input: [{ type: 'text', text: '怎么不执行了' }] } }) },
  ];
  assert.equal(isMeaningfulStreamEvent('codex', 'codex-rpc', { id: 5, result: { turnId: 't1' } }, { entries }), false, 'turn/steer ack must not reset silence clock');
  assert.equal(isMeaningfulStreamEvent('codex', 'codex-rpc', { method: 'account/rateLimits/updated', params: {} }, { entries }), false);
  assert.equal(isMeaningfulStreamEvent('codex', 'codex-rpc', { method: 'item/completed', params: { item: { type: 'reasoning' } } }, { entries }), true);
  assert.equal(isMeaningfulStreamEvent('codex', 'codex-rpc', { method: 'item/completed', params: {} }, { isForeignCodexEvent: true, entries }), false);

  assert.equal(hasActiveToolExecution({ steps: [{ kind: 'reasoning', name: '思考', status: 'running' }] }), false);
  assert.equal(hasActiveToolExecution({ steps: [{ kind: 'command', name: 'pnpm test', status: 'running' }] }), true);
  assert.equal(hasActiveToolExecution({ steps: [{ kind: 'command', name: 'git status', status: 'ok' }] }), false);

  const nowMs = 1_000_000;
  assert.equal(evaluateStreamStall({ state: 'running', lastRound: { state: 'running', steps: [{ kind: 'command', name: 'git status', status: 'ok' }] }, hasPendingApproval: false, lastProgressAtMs: nowMs - 400_000, nowMs, timeoutMs: 360_000 }).stalled, true);
  assert.equal(evaluateStreamStall({ state: 'running', lastRound: { state: 'running', steps: [{ kind: 'command', name: 'pnpm test', status: 'running' }] }, hasPendingApproval: false, lastProgressAtMs: nowMs - 400_000, nowMs, timeoutMs: 360_000 }).reason, 'active_tool');
  assert.equal(evaluateStreamStall({ state: 'running', lastRound: { state: 'running', steps: [] }, hasPendingApproval: true, lastProgressAtMs: nowMs - 400_000, nowMs, timeoutMs: 360_000 }).reason, 'pending_approval');
  assert.equal(evaluateStreamStall({ state: 'running', lastRound: { state: 'running', steps: [] }, hasPendingApproval: false, lastProgressAtMs: nowMs - 400_000, nowMs, timeoutMs: 0 }).reason, 'disabled');

  assert.equal(resolveStreamStallTimeoutMs(undefined, '120000'), 120_000);
  assert.equal(resolveStreamStallTimeoutMs(180_000, ''), 180_000);

  // Codex L1 readonly sandbox with read-only commandExecution steps & clean diff is safe to retry
  const readonlyCodex = { isDelegationChild: true, delegationMode: 'readonly', engine: 'codex' };
  const cmdRound = { steps: [{ kind: 'command', name: 'git diff', status: 'ok' }, { kind: 'reasoning', name: '思考', status: 'ok' }] };
  assert.equal(isDelegationRoundEffectsClear(readonlyCodex, cmdRound, 0), true);
  assert.equal(isDelegationRoundEffectsClear({ isDelegationChild: true, delegationMode: 'write', engine: 'codex' }, cmdRound, 0), false);
  assert.equal(isDelegationRoundEffectsClear(readonlyCodex, { steps: [{ kind: 'edit', name: 'apply_patch', status: 'ok' }] }, 0), false);
  assert.equal(isDelegationRoundEffectsClear(readonlyCodex, { ...cmdRound, diff: { files: 1 } }, 0), false);

  // Expanded network fault classification covers unexpected EOF, WebSocket drops, and our stall message
  assert.equal(classifySessionFault('codex 2: connection lost mid-reply (unexpected EOF)')?.kind, 'network');
  assert.equal(classifySessionFault('WebSocket closed unexpectedly')?.kind, 'network');
  assert.equal(classifySessionFault(formatStreamStallError(360_000, { isDelegationChild: true }))?.kind, 'network');

  const extracted = extractReconnectPrompt(entries[0]);
  assert.deepEqual(extracted, { text: '开始' });
});

test('E2E: stalled Codex readonly delegation ignores turn/steer ack, preserves partial tokens, disconnects and auto-retries to completion', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-stall-dlg-'));
  const repo = makeGitRepo(root);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const counterFile = join(root, 'codex-launch-count.txt');
  const fakeCodex = writeFakeCodexScript(root, { counterFile, mode: 'stall-then-succeed' });
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'demo', name: 'Demo', workspaceDir: repo, maxConcurrency: 4 }],
    agents: [{
      id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'codex-2/gpt-6.3-astra',
      capabilities: ['develop'], projects: ['demo'], permissionMode: 'bypassPermissions',
    }],
  }, root);
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const registry = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    codexCommand: [process.execPath, fakeCodex],
    env: { HOME: home, CODEX_HOME: codexHome },
    streamStallTimeoutMs: 1200,
    idleTimeoutMs: 0,
  });
  let scheduler;
  const coordinator = createCockpitDelegationCoordinator({
    store,
    executor,
    agents: config.agents,
    resolveAgentProjectIds: () => ['demo'],
    dataDir,
    nudgeScheduler: () => scheduler?.nudge?.(),
  });
  scheduler = new TaskScheduler(store, executor, config.projects, {
    owner: 'stall-dlg-core', agents: registry, leaseMs: 30_000, pollIntervalMs: 30, globalConcurrency: 4,
  });

  t.after(async () => {
    coordinator.stop();
    await scheduler.stop();
    const { leftovers, stopErrors } = await stopLocalSessions({ root, store, executor });
    db.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(stopErrors, [], `stopErrors: ${stopErrors.join('; ')}`);
    assert.deepEqual(leftovers, [], `leftover processes: ${leftovers.join('; ')}`);
  });

  // 构造已就绪的父会话（无需真拉起父 CLI，直接挂共享工作区）
  const parent = store.createWorkItem({
    projectId: 'demo', template: 'session', title: '父会话', goal: '主任务',
    requestedAgents: { develop: 'local-codex' }, permissionMode: 'bypassPermissions',
  });
  const parentStage = store.listStageTasks(parent.id)[0];
  store.updateWorkItemCollaboration(parent.id, {
    version: 3, enabled: true, processEnabled: true, strategy: 'verify',
    allowedAgentIds: ['local-codex'], maxRecoveries: 2, relayLimit: 4,
  });
  // 写入父会话的 local.json 以提供 workspaceContextForWorkItem
  const parentCtrl = join(dataDir, 'control', `${parentStage.id}-a1`);
  mkdirSync(join(parentCtrl, 'receipts'), { recursive: true });
  writeFileSync(join(parentCtrl, 'receipts', 'state.json'), JSON.stringify({ neverSpawned: true, exitedAt: new Date().toISOString() }));
  const baseCommit = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(parentCtrl, 'local.json'), JSON.stringify({
    engine: 'codex', protocol: 'codex-rpc', workspaceMode: 'local', isGitRepo: true,
    projectWorkspaceDir: repo, worktree: repo, base: baseCommit,
    permissionMode: 'bypassPermissions', startedAt: new Date().toISOString(), controlDir: parentCtrl,
  }));
  // 模拟已由当前核心接管的父会话。只改 attempts 仍会留下 ready 阶段，
  // 父子两个 CLI 将争抢 fake Codex 的首次启动，导致子任务跳过静默分支。
  assert.equal(store.claimStage(parentStage.id, 'stall-dlg-core', 30_000, 'local-codex')?.attempts, 1);

  // 发起 v3 只读子委派（通过父会话的 File-Box IPC，与真实驾驶舱完全同链路）
  const { collabDir, nonce } = coordinator.attachParentSession(parent.id, parentStage.id, 1);
  coordinator.bindCollaborationTurn(parent.id, 1, 1);
  coordinator.beginUserChain(parent.id, '主任务');
  const ipc = { dir: collabDir, nonce, stageId: parentStage.id, timeoutMs: 5_000, pollMs: 10 };
  const res = await sendFileBoxRequest(ipc, 'delegate', {
    to: 'local-codex',
    mode: 'readonly',
    title: '复检终态一致性',
    task: '只读核验仓库终态并给出结论',
    expected: '核验后给出 Approve 或 Request Changes',
  });
  assert.equal(res.ok, true, `delegate IPC failed: ${JSON.stringify(res)}`);
  const dlg = store.getDelegation(res.data.delegationId);
  assert.ok(dlg, 'delegation must be created');

  scheduler.start();

  // 等待第 1 次尝试启动并把实时 tokenUsage 同步进 execution_json（模拟真实挂起前的 398k / 5.7k）
  const running = await until(() => {
    const cur = store.getDelegation(dlg.id);
    return cur?.execution?.inputTokens === 398464 ? cur : undefined;
  }, 10_000, () => {
    const cur = store.getDelegation(dlg.id);
    const st = cur ? store.getStageTask(cur.childStageId) : undefined;
    return `attempt 1 live token usage sync (dlg=${cur?.status}, stage=${st?.status}, att=${st?.attempts}, err=${st?.error}, exec=${JSON.stringify(cur?.execution)})`;
  });
  assert.equal(running.execution.outputTokens, 5771);

  // 在流静默期间发一条 turn/steer 催促消息，验证它不会阻止 watchdog 触发
  const firstChildStage = store.getStageTask(running.childStageId);
  await executor.sendInput(firstChildStage, '怎么不执行了', 'admin');

  // Watchdog 应自动断开僵死的第 1 次尝试，经 DelegationCoordinator 自动重连发起第 2 次尝试并最终完成
  const completed = await until(() => {
    const cur = store.getDelegation(dlg.id);
    return cur?.status === 'completed' ? cur : undefined;
  }, 15_000, () => {
    const cur = store.getDelegation(dlg.id);
    const st = cur ? store.getStageTask(cur.childStageId) : undefined;
    return `delegation auto-retry completion (dlg=${cur?.status}, hold=${cur?.task?.hold}, fault=${cur?.faultKind}, err=${cur?.error}, attNo=${cur?.task?.attemptNo}, stage=${st?.status}/${st?.error})`;
  });

  assert.equal(completed.task.attemptNo, 2, 'must have auto-retried as attempt 2');
  assert.equal(completed.task.recoveries, 1, 'must count 1 automatic recovery');
  assert.match(completed.conclusion ?? '', /Approve/);
  assert.equal(Number(readFileSync(counterFile, 'utf8').trim()), 2, 'must have spawned 2 separate Codex processes');

  const history = store.delegationHistory(dlg.id);
  assert.ok(history.length >= 1, 'attempt 1 must be archived in delegation history');
  const firstAttempt = history.find(a => a.task.attemptNo === 1);
  assert.ok(firstAttempt, 'attempt 1 record must exist');
  assert.equal(firstAttempt.faultKind, 'network');
  assert.equal(firstAttempt.execution?.inputTokens, 398464, 'attempt 1 partial inputTokens must be preserved');
  assert.equal(firstAttempt.execution?.outputTokens, 5771, 'attempt 1 partial outputTokens must be preserved');
});

test('E2E: main session auto-reconnects once on zero-side-effect stream stall', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-stall-main-'));
  const repo = makeGitRepo(root);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const counterFile1 = join(root, 'main-stall-count.txt');
  const fakeStall = writeFakeCodexScript(root, { counterFile: counterFile1, mode: 'main-stall-then-succeed' });
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'demo', name: 'Demo', workspaceDir: repo, maxConcurrency: 2 }],
    agents: [{
      id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'codex-2/gpt-6.3-astra',
      capabilities: ['develop'], projects: ['demo'], permissionMode: 'bypassPermissions',
    }],
  }, root);
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const registry = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    codexCommand: [process.execPath, fakeStall],
    env: { HOME: home, CODEX_HOME: codexHome },
    streamStallTimeoutMs: 650,
    idleTimeoutMs: 0,
  });
  const scheduler = new TaskScheduler(store, executor, config.projects, {
    owner: 'stall-main-core', agents: registry, leaseMs: 30_000, pollIntervalMs: 30, globalConcurrency: 2,
  });

  t.after(async () => {
    await scheduler.stop();
    const { leftovers, stopErrors } = await stopLocalSessions({ root, store, executor });
    db.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(stopErrors, [], `stopErrors: ${stopErrors.join('; ')}`);
    assert.deepEqual(leftovers, [], `leftover processes: ${leftovers.join('; ')}`);
  });

  scheduler.start();

  const item = store.createWorkItem({
    projectId: 'demo', template: 'session', title: '主会话静默重连', goal: '请检查仓库状态',
    requestedAgents: { develop: 'local-codex' }, permissionMode: 'bypassPermissions', workspaceMode: 'local',
  });
  const stageId = store.listStageTasks(item.id)[0].id;

  // Attempt 1 零副作用静默 -> 自动断开并重启 Attempt 2 -> 正常落定 review
  const settled = await until(() => {
    const st = store.getStageTask(stageId);
    if (!st || st.attempts < 2) return undefined;
    const view = executor.session(st);
    return view.state === 'review' ? { st, view } : undefined;
  }, 10_000, () => {
    const st = store.getStageTask(stageId);
    const view = st?.attempts ? executor.session(st) : undefined;
    let cnt = '0';
    try { cnt = readFileSync(counterFile1, 'utf8').trim(); } catch {}
    return `main session auto-reconnect to review (status=${st?.status}, att=${st?.attempts}, err=${st?.error}, attn=${st?.attentionReason}, viewState=${view?.state}, launches=${cnt})`;
  });

  assert.equal(settled.st.attempts, 2);
  assert.equal(Number(readFileSync(counterFile1, 'utf8').trim()), 2);
  assert.match(settled.view.rounds.at(-1)?.conclusion ?? '', /Approve/);
});

test('E2E: main session stops after 1 auto-reconnect when stream stalls consecutively (no infinite loop)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-stall-cap-'));
  const repo = makeGitRepo(root);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const counterFile = join(root, 'always-stall-count.txt');
  const fakeAlways = writeFakeCodexScript(root, { counterFile, mode: 'always-stall' });
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'demo', name: 'Demo', workspaceDir: repo, maxConcurrency: 2 }],
    agents: [{
      id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'codex-2/gpt-6.3-astra',
      capabilities: ['develop'], projects: ['demo'], permissionMode: 'bypassPermissions',
    }],
  }, root);
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const registry = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    codexCommand: [process.execPath, fakeAlways],
    env: { HOME: home, CODEX_HOME: codexHome },
    streamStallTimeoutMs: 550,
    idleTimeoutMs: 0,
  });
  const scheduler = new TaskScheduler(store, executor, config.projects, {
    owner: 'stall-cap-core', agents: registry, leaseMs: 30_000, pollIntervalMs: 30, globalConcurrency: 2,
  });

  t.after(async () => {
    await scheduler.stop();
    const { leftovers, stopErrors } = await stopLocalSessions({ root, store, executor });
    db.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(stopErrors, [], `stopErrors: ${stopErrors.join('; ')}`);
    assert.deepEqual(leftovers, [], `leftover processes: ${leftovers.join('; ')}`);
  });

  scheduler.start();
  const item = store.createWorkItem({
    projectId: 'demo', template: 'session', title: '连续静默熔断', goal: '连续断连测试',
    requestedAgents: { develop: 'local-codex' }, permissionMode: 'bypassPermissions', workspaceMode: 'local',
  });
  const stageId = store.listStageTasks(item.id)[0].id;
  const halted = await until(() => {
    const st = store.getStageTask(stageId);
    return st?.status === 'needs_attention' ? st : undefined;
  }, 10_000, 'main session halt after 1 reconnect');

  assert.equal(halted.attempts, 2, 'must stop at attempt 2 after 1 auto-reconnect');
  assert.equal(Number(readFileSync(counterFile, 'utf8').trim()), 2);
  assert.match(halted.attentionReason ?? '', /上游响应流连续.*已自动断开连接/);
});

test('E2E: stream-stall watchdog never kills a session running a long local command', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-stall-tool-'));
  const repo = makeGitRepo(root);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const counterFile = join(root, 'long-tool-count.txt');
  const fakeLong = writeFakeCodexScript(root, { counterFile, mode: 'long-tool', toolWaitMs: 1100 });
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'demo', name: 'Demo', workspaceDir: repo, maxConcurrency: 2 }],
    agents: [{
      id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'codex-2/gpt-6.3-astra',
      capabilities: ['develop'], projects: ['demo'], permissionMode: 'bypassPermissions',
    }],
  }, root);
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const registry = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    codexCommand: [process.execPath, fakeLong],
    env: { HOME: home, CODEX_HOME: codexHome },
    streamStallTimeoutMs: 500,
    idleTimeoutMs: 0,
  });
  const scheduler = new TaskScheduler(store, executor, config.projects, {
    owner: 'stall-long-core', agents: registry, leaseMs: 30_000, pollIntervalMs: 30, globalConcurrency: 2,
  });

  t.after(async () => {
    await scheduler.stop();
    const { leftovers, stopErrors } = await stopLocalSessions({ root, store, executor });
    db.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(stopErrors, [], `stopErrors: ${stopErrors.join('; ')}`);
    assert.deepEqual(leftovers, [], `leftover processes: ${leftovers.join('; ')}`);
  });

  scheduler.start();
  const item = store.createWorkItem({
    projectId: 'demo', template: 'session', title: '长命令豁免', goal: '跑测试',
    requestedAgents: { develop: 'local-codex' }, permissionMode: 'bypassPermissions', workspaceMode: 'local',
  });
  const stageId = store.listStageTasks(item.id)[0].id;
  const done = await until(() => {
    const st = store.getStageTask(stageId);
    if (!st || st.attempts < 1) return undefined;
    const view = executor.session(st);
    return view.state === 'review' ? { st, view } : undefined;
  }, 15_000, 'long-running local command completion without false stall kill');
  assert.equal(done.st.attempts, 1, 'must complete on attempt 1 without false stall kill');
  assert.equal(Number(readFileSync(counterFile, 'utf8').trim()), 1);
  assert.match(done.view.rounds.at(-1)?.conclusion ?? '', /长命令执行完成/);
});

test('cancelDelegation captures and preserves partial token usage instead of showing unknown', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-cancel-usage-'));
  const { db } = openDatabase(join(root, 'task-center.db'));
  const store = new TaskStore(db);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  const parent = store.createWorkItem({ projectId: 'demo', template: 'session', title: 'p', goal: 'g' });
  const parentStage = store.listStageTasks(parent.id)[0];
  store.updateWorkItemCollaboration(parent.id, { version: 3, enabled: true, processEnabled: true, allowedAgentIds: ['local-codex'] });

  const route = {
    id: 'local-codex|codex|gpt-6.3-astra|max|host|relay',
    agentId: 'local-codex', name: 'Codex', engine: 'codex', tier: 1,
    model: 'gpt-6.3-astra', effort: 'max', accountId: 'host', accountLabel: '本机默认',
    channel: 'relay', routeLabel: 'ChatGPT Plus',
  };
  const coordinator = new DelegationCoordinator(store, {
    listAgents: () => [{ id: 'local-codex', name: 'Codex', engine: 'codex', model: 'gpt-6.3-astra', permissionMode: 'bypassPermissions', projectIds: ['demo'], ready: true }],
    listRoutes: () => [route],
    getParentContext: () => ({ parentStageId: parentStage.id, parentAttempt: 1, parentRoundNumber: 1, parentAgentId: 'local-agy', parentAgentLabel: 'Antigravity', parentPermissionMode: 'bypassPermissions', worktree: root, isRunningTurn: true }),
    captureWorktreeTree: () => 'tree-1',
    diffWorktreeFiles: () => [],
    startChildSession: () => {},
    continueChildSession: () => {},
    stopChildSession: () => {},
    wakeParentSession: () => {},
    listChildPendingApprovals: () => [],
    captureChildExecution: () => ({ stageAttempt: 1, inputSeq: 4, requestedModel: 'gpt-6.3-astra', requestedEffort: 'max', inputTokens: 398464, outputTokens: 5771, durationMs: 1_664_000 }),
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  }, root);

  const { collabDir, nonce } = coordinator.attachParentSession(parent.id, parentStage.id, 1);
  coordinator.bindCollaborationTurn(parent.id, 1, 1);
  coordinator.beginUserChain(parent.id, 'g');
  const ipc = { dir: collabDir, nonce, stageId: parentStage.id, timeoutMs: 5_000, pollMs: 10 };
  const res = await sendFileBoxRequest(ipc, 'delegate', { to: 'local-codex', mode: 'readonly', title: '复核', task: '复核' });
  assert.equal(res.ok, true);
  const d = store.getDelegation(res.data.delegationId);
  assert.ok(d);
  t.after(() => coordinator.stop());
  store.claimStage(d.childStageId, 'fake', 30_000, 'local-codex');
  coordinator.onChildExecution(d.childStageId, { stageAttempt: 1, inputSeq: 4, requestedModel: 'gpt-6.3-astra', requestedEffort: 'max' });
  const cancelled = await coordinator.cancelDelegation(d.id, '用户取消子任务');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.execution?.inputTokens, 398464);
  assert.equal(cancelled.execution?.outputTokens, 5771);
  assert.equal(cancelled.execution?.durationMs, 1_664_000);
});

test('desktop collaboration-inspector surfaces upstream stream silence and qualifies queued turn/steer inputs', () => {
  const silentAt = new Date(Date.now() - 180_000).toISOString();
  const route = {
    id: 'r1', agentId: 'local-codex', name: 'Codex', engine: 'codex', tier: 1,
    model: 'codex-2/gpt-6.3-astra', effort: 'max', accountLabel: '本机默认', channel: 'relay', routeLabel: 'ChatGPT Plus',
  };
  const delegation = {
    id: 'd_1', parentWorkItemId: 'p1', parentStageId: 'ps1', parentAttempt: 1, parentRoundNumber: 1,
    chainId: 'c1', chainSeq: 1, depth: 1, childWorkItemId: 'cw1', childStageId: 'cs1',
    targetAgentId: 'local-codex', targetEngine: 'codex', mode: 'readonly', title: '复核',
    instruction: '核验', status: 'running', deliveredToParent: false, createdAt: silentAt, startedAt: silentAt,
    task: {
      revision: 1, runNo: 1, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'review',
      intent: '核验', expected: '给出结论', locks: {}, route, minProtection: 1, startedCount: 1,
      supplements: [{ id: 'sup-1', text: '继续执行', at: silentAt }],
    },
  };
  const tab = {
    id: 'dlg:d_1', kind: 'delegation', delegationId: 'd_1', page: 'history', delegation,
    item: {
      session: {
        state: 'running', lastActivityAt: silentAt, approvals: [],
        rounds: [{ number: 1, state: 'running', steps: [{ kind: 'reasoning', name: '思考', status: 'ok' }], inputs: [{ seq: 6, text: '继续执行', delivered: true, clientMessageId: 'sup-1' }] }],
      },
    },
  };
  const rendered = inspector(tab, { policy: { enabled: true, strategy: 'verify', maxRecoveries: 2 }, routes: [route] }, false, '', '<form/>');
  assert.match(rendered.headHtml, /data-cv-silence-hint/);
  assert.match(rendered.headHtml, /无上游新输出/);
  assert.match(rendered.headHtml, /自动断开重连重试/);
  assert.match(rendered.footerHtml, /已入队当前轮次（上游流静默中，待重连后生效）/);
});
