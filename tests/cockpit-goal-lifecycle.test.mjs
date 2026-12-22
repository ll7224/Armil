import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { LATEST_SCHEMA_VERSION, openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { readCodexState } from '../src/task-center/codex-live.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
}

async function until(fn, timeoutMs = 15_000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writeFakeClis(root) {
  const codexScript = join(root, 'fake-codex-goal.cjs');
  writeFileSync(codexScript, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const threadId = '019a0000-0000-7000-8000-' + String(process.pid).padStart(12, '0');
const codexHome = process.env.CODEX_HOME || process.cwd();
const sessionDir = path.join(codexHome, 'sessions', '2026', '12', '03');
fs.mkdirSync(sessionDir, { recursive: true });
const rolloutPath = path.join(sessionDir, 'rollout-' + threadId + '.jsonl');
fs.writeFileSync(rolloutPath, '');

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let goal = null;
let turnCounter = 0;
let activeTimer = null;

let activeTurnId = null;

function runGoalTurn() {
  if (!goal || goal.status !== 'active') return;
  const turnId = 't-' + (++turnCounter);
  activeTurnId = turnId;
  emit({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
  const holdMs = Number(process.env.FAKE_CODEX_TURN_MS || 80);
  activeTimer = setTimeout(() => {
    activeTimer = null;
    activeTurnId = null;
    if (goal && goal.objective.includes('TRIGGER_429')) {
      emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'HTTP 429 rate_limit_exceeded' } } } });
      return;
    }
    emit({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'm-' + turnCounter, text: '第 ' + turnCounter + ' 轮推进完成。\\n\\n状态：完成' } } });
    if (goal && goal.status === 'active') {
      goal = { ...goal, tokensUsed: (goal.tokensUsed || 0) + 500, timeUsedSeconds: turnCounter * 5, updatedAt: new Date().toISOString() };
      if (goal.tokenBudget && goal.tokensUsed >= goal.tokenBudget) {
        goal.status = 'budgetLimited';
      } else if (goal.objective.includes('AUTO_TWO_TURNS') && turnCounter >= 2) {
        goal.status = 'complete';
      }
      emit({ method: 'thread/goal/updated', params: { threadId, turnId, goal } });
    }
    emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    if (goal && goal.status === 'active' && !goal.objective.includes('SINGLE_TURN_HOLD')) {
      setTimeout(runGoalTurn, 60);
    }
  }, holdMs);
}

rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    emit({ id: msg.id, result: { userAgent: 'codex-cli/0.171.0-test' } });
  } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    emit({ id: msg.id, result: { thread: { id: threadId, path: rolloutPath } } });
  } else if (msg.method === 'thread/goal/get') {
    emit({ id: msg.id, result: { goal } });
  } else if (msg.method === 'thread/goal/set') {
    const p = msg.params || {};
    goal = {
      objective: p.objective || (goal && goal.objective) || '默认目标',
      status: p.status || 'active',
      tokenBudget: p.tokenBudget !== undefined ? p.tokenBudget : (goal ? goal.tokenBudget : null),
      tokensUsed: goal ? (goal.tokensUsed || 0) : 0,
      timeUsedSeconds: goal ? (goal.timeUsedSeconds || 0) : 0,
      createdAt: (goal && goal.createdAt) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    emit({ id: msg.id, result: { goal } });
    emit({ method: 'thread/goal/updated', params: { threadId, goal } });
    if (goal.status === 'active' && !activeTimer) {
      setTimeout(runGoalTurn, 30);
    }
  } else if (msg.method === 'thread/goal/clear') {
    goal = null;
    emit({ id: msg.id, result: {} });
    emit({ method: 'thread/goal/cleared', params: { threadId } });
  } else if (msg.method === 'turn/interrupt') {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
      const tid = activeTurnId || (msg.params && msg.params.turnId) || ('t-' + turnCounter);
      activeTurnId = null;
      emit({ id: msg.id, result: {} });
      emit({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'interrupted' } } });
    } else {
      emit({ id: msg.id, result: {} });
    }
  } else if (msg.method === 'turn/steer') {
    if (!activeTurnId || activeTurnId !== (msg.params && msg.params.expectedTurnId)) {
      emit({ id: msg.id, error: { code: -32600, message: 'Turn is not active' } });
    } else {
      emit({ id: msg.id, result: { turnId: activeTurnId } });
    }
  } else if (msg.method === 'turn/start') {
    const turnId = 't-' + (++turnCounter);
    emit({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    emit({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
    setTimeout(() => {
      emit({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'm-' + turnCounter, text: '普通轮完成。\\n\\n状态：完成' } } });
      emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      // 模拟真实 Codex 0.177.3：如果 goal 仍为 active，普通轮结束后会立刻重启目标自主续跑
      if (goal && goal.status === 'active') {
        setTimeout(runGoalTurn, 40);
      }
    }, 30);
  }
});
`);

  const claudeScript = join(root, 'fake-claude-goal.cjs');
  writeFileSync(claudeScript, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let sid = 'claude-sess-' + process.pid;
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--session-id' || process.argv[i] === '--resume') sid = process.argv[i + 1];
}
const cfgDir = process.env.CLAUDE_CONFIG_DIR || process.cwd();
const projDir = path.join(cfgDir, 'projects', 'fake');
fs.mkdirSync(projDir, { recursive: true });
fs.writeFileSync(path.join(projDir, sid + '.jsonl'), '');

emit({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet', slash_commands: ['goal', 'compact'] });

let goalCond = null;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    emit({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== 'user') return;
  const content = msg.message && msg.message.content;
  const text = Array.isArray(content) ? content.map(c => c.text || '').join('\\n') : String(content || '');
  const trimmed = text.trim();
  emit({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] } });
  if (trimmed === '/goal clear') {
    goalCond = null;
    emit({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: '<local-command-stdout>Goal cleared</local-command-stdout>' }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, result: '' });
    return;
  }
  if (trimmed.startsWith('/goal ')) {
    goalCond = trimmed.slice(6).trim();
    emit({ type: 'control_request', request_id: 'hc-' + Date.now(), request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { prompt: text } } });
    emit({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: '<local-command-stdout>Goal set: ' + goalCond + '</local-command-stdout>' }] } });
    const delayMs = goalCond.includes('SLOW_GOAL') ? 450 : 40;
    setTimeout(() => {
      emit({ type: 'assistant', message: { model: 'claude-sonnet', content: [{ type: 'text', text: '正在执行目标：' + goalCond }] } });
      emit({ type: 'user', message: { content: 'Stop hook feedback:\\n[' + goalCond + ']: 还差最后一项校验' } });
      setTimeout(() => {
        emit({ type: 'assistant', message: { model: 'claude-sonnet', content: [{ type: 'text', text: '目标全部验证通过。\\n\\n状态：完成' }] } });
        emit({ type: 'result', subtype: 'success', is_error: false, result: '目标全部验证通过。\\n\\n状态：完成' });
      }, delayMs);
    }, 30);
    return;
  }
  setTimeout(() => {
    emit({ type: 'assistant', message: { model: 'claude-sonnet', content: [{ type: 'text', text: '收到普通消息。\\n\\n状态：完成' }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, result: '收到普通消息。\\n\\n状态：完成' });
  }, 20);
});
`);

  const agyScript = join(root, 'fake-agy-goal.cjs');
  writeFileSync(agyScript, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const sessionId = 'agy-sess-' + process.pid;
let activeTimer = null;
let activePromptId = null;

rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === 'session/new' || msg.method === 'session/load') {
    emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal', description: 'Goal mode' }] } } });
  } else if (msg.method === 'session/set_mode') {
    emit({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/cancel') {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
      const pid = activePromptId;
      activePromptId = null;
      emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'turn_cancelled' } } });
      if (pid !== null) emit({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
  } else if (msg.method === 'session/prompt') {
    const blocks = (msg.params && msg.params.prompt) || [];
    const text = blocks.map(b => b.text || '').join('\\n');
    if (text.includes('<!-- GOAL_CANCELLED -->')) {
      emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<!-- GOAL_CANCELLED -->' } } } });
      emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('HOLD_AGY_GOAL')) {
      activePromptId = msg.id;
      emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '开始持续推进 agy 目标…' } } } });
      activeTimer = setTimeout(() => {
        activeTimer = null;
        activePromptId = null;
        emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n完成。\\n状态：完成\\n<!-- GOAL_COMPLETE -->' } } } });
        emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 15_000);
      return;
    }
    setTimeout(() => {
      const marker = text.trim().startsWith('/goal ') ? '\\n<!-- GOAL_COMPLETE -->' : '';
      emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy 目标已完成。\\n状态：完成' + marker } } } });
      emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, 30);
  }
});
`);

  return { codexScript, claudeScript, agyScript };
}

async function createGoalHarness(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'goal-life-'));
  const repo = join(root, 'repo');
  makeRepo(repo);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const claudeHome = join(root, 'claude-home');
  const codexHome = join(root, 'codex-home');
  const agyHome = join(root, 'agy-home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(agyHome, { recursive: true });

  const { codexScript, claudeScript, agyScript } = writeFakeClis(root);
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'p-goal', name: 'GoalRepo', workspaceDir: repo, baseRef: 'HEAD', maxConcurrency: 6 }],
    agents: [
      { id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'default', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 6 },
      { id: 'local-claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'default', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 6 },
      { id: 'local-agy', role: 'agy', engine: 'agy', provider: 'google', model: 'default', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 6 },
    ],
  }, root);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const attachments = new AttachmentStore(dataDir);

  let engineAccounts;
  let accountPool;
  if (opts.withAccountPool) {
    engineAccounts = new EngineAccountRegistry({ db, dataDir, staticAgents: config.agents });
    engineAccounts.updateEngine('codex', { rotationEnabled: true, acknowledgeTos: true });
    engineAccounts.createAccount({ engine: 'codex', label: 'Codex A', kind: 'oauth', accountKey: 'sub:a', status: 'ready' });
    engineAccounts.createAccount({ engine: 'codex', label: 'Codex B', kind: 'oauth', accountKey: 'sub:b', status: 'ready' });
    accountPool = new AccountPoolSelector({ registry: engineAccounts });
  }

  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: [process.execPath, claudeScript],
    codexCommand: [process.execPath, codexScript],
    agyCommand: [process.execPath, agyScript],
    agyCredentialIsolation: false,
    idleTimeoutMs: opts.idleTimeoutMs ?? 30 * 60_000,
    goalLongRunRemindMinutes: opts.goalLongRunRemindMinutes ?? 60,
    ...(engineAccounts ? { engineAccounts } : {}),
    ...(accountPool ? { accountPool } : {}),
    env: {
      ...process.env,
      HOME: agyHome,
      CLAUDE_CONFIG_DIR: claudeHome,
      CODEX_HOME: codexHome,
      GEMINI_API_KEY: 'fake-key',
      ...(opts.env ?? {}),
    },
  });

  const registry = new AgentRegistry(config.agents, config.projects, [], { GEMINI_API_KEY: 'fake-key' }, true);
  const scheduler = new TaskScheduler(store, local, config.projects, {
    owner: 'goal-test-core',
    agents: registry,
    engineUnavailable: () => undefined,
    leaseMs: 60_000,
    pollIntervalMs: 30,
    globalConcurrency: 6,
  });
  scheduler.start();

  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    attachments,
    controls: scheduler,
    liveInput: local,
    cockpit: {
      executor: local,
      projectId: 'p-goal',
      projectIds: ['p-goal'],
      agents: config.agents,
      dataDir,
      ...(engineAccounts ? { engineAccounts } : {}),
      ...(accountPool ? { accountPool } : {}),
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) {
        await local.ensureStopped(stage).catch(() => {});
      }
    }
    local.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const req = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    return { status: res.status, body: json };
  };

  return { root, dataDir, store, local, scheduler, req, port, token, engineAccounts };
}

test('SQLite v60 persists work_items.goalMode and Codex goalMode launches autonomous continuation rounds + pause/resume/clear/handoff/accept', async t => {
  assert.ok(LATEST_SCHEMA_VERSION >= 60);
  const h = await createGoalHarness(t);

  // 1. Create Codex session with goalMode enabled & budget
  const created = await h.req('POST', '/work-items', {
    projectId: 'p-goal',
    template: 'session',
    title: 'Codex 目标自驱',
    goal: 'AUTO_TWO_TURNS 优化性能',
    agents: { develop: 'local-codex' },
    workspaceMode: 'local',
    goalMode: { enabled: true, objective: 'AUTO_TWO_TURNS 优化性能', tokenBudget: 5000 },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.goalMode, { enabled: true, objective: 'AUTO_TWO_TURNS 优化性能', tokenBudget: 5000 });
  const stageId = created.body.stages[0].id;

  // Wait for both autonomous turns to finish and merge into a single goal round
  const completedSnap = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    if (res.body?.session?.goal?.status === 'complete' && res.body.session.rounds.length >= 1 && res.body.session.state === 'review') return res.body;
    return null;
  }, 15_000, 'codex 2-turn goal complete');

  assert.equal(completedSnap.session.rounds.length, 1);
  assert.equal(completedSnap.session.rounds[0].goalContinuation, undefined);
  assert.equal(completedSnap.session.rounds[0].steps.some(s => s.kind === 'goal_check'), true);
  assert.equal(completedSnap.session.rounds[0].conclusion, '第 2 轮推进完成。');
  assert.equal(completedSnap.session.goal.tokensUsed, 1000);
  assert.equal(completedSnap.session.goal.tokenBudget, 5000);

  // 2. Set a new budget-limited goal, verify idle park exemption while active and switch block
  const setRes = await h.req('POST', `/stages/${stageId}/goal?attempt=1`, {
    objective: 'SINGLE_TURN_HOLD 持续排查',
    tokenBudget: 10000,
  });
  assert.equal(setRes.status, 202);
  assert.equal(setRes.body.goal.status, 'active');

  // While active, process inventory MUST mark canPark: false with 目标模式执行中, and switch/accept must be rejected
  const inv = h.local.inventoryProcesses(h.store, [{ id: 'p-goal', name: 'GoalRepo', workspaceDir: join(h.root, 'repo'), baseRef: 'HEAD', maxConcurrency: 6 }]);
  const procItem = inv.items.find(i => i.stageId === stageId);
  assert.equal(procItem?.canPark, false);
  assert.equal(procItem?.parkBlockReason, '目标模式执行中');

  const stageObj = h.store.getStageTask(stageId);
  assert.throws(() => h.local.requestSwitch(stageObj, {
    requestId: randomUUID(), requestedAt: new Date().toISOString(), agentId: 'local-claude', actor: 'admin',
  }), /活跃目标模式/);

  // 3. Pause goal -> allowed to switch/handoff & accept; handoff briefing includes 原会话目标（未自动延续）
  const pauseRes = await h.req('POST', `/stages/${stageId}/goal/pause?attempt=1`);
  assert.equal(pauseRes.status, 202);
  const afterPause = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.goal?.status === 'paused' && res.body?.session?.state === 'review' ? res.body : null;
  }, 10_000, 'codex goal paused and idle');
  assert.equal(afterPause.session.canAccept, true);

  // Resume goal then clear goal
  const resumeRes = await h.req('POST', `/stages/${stageId}/goal/resume?attempt=1`, { tokenBudget: 20000 });
  assert.equal(resumeRes.status, 202);
  const clearRes = await h.req('DELETE', `/stages/${stageId}/goal?attempt=1`);
  assert.equal(clearRes.status, 202);
  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return !res.body?.session?.goal;
  }, 10_000, 'codex goal cleared');

  // Accept session succeeds cleanly
  const acceptRes = await h.req('POST', `/stages/${stageId}/accept?attempt=1`);
  assert.equal(acceptRes.status, 202);
});

test('Claude mid-turn clearGoal queues pending clear and fires /goal clear once current turn finishes', async t => {
  const h = await createGoalHarness(t);
  const created = await h.req('POST', '/work-items', {
    projectId: 'p-goal',
    template: 'session',
    title: 'Claude 温柔解除',
    goal: 'SLOW_GOAL 全部单测通过',
    agents: { develop: 'local-claude' },
    workspaceMode: 'local',
    goalMode: { enabled: true, objective: 'SLOW_GOAL 全部单测通过' },
  });
  assert.equal(created.status, 201);
  const stageId = created.body.stages[0].id;

  // Wait until Claude is running and goal is active
  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.state === 'running' && res.body?.session?.goal?.status === 'active';
  }, 10_000, 'claude running with active goal');

  // Clear mid-turn -> returns pending: true (cancelling) instead of killing current turn
  const del = await h.req('DELETE', `/stages/${stageId}/goal?attempt=1`);
  assert.equal(del.status, 202);
  assert.equal(del.body.pending, true);
  assert.equal(del.body.goal.status, 'cancelling');
  assert.equal(del.body.goal.pendingAction, 'clear');

  // Once current turn finishes, follow() automatically sends /goal clear and clears session.goal
  let lastClaudeSnap;
  const finalSnap = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    lastClaudeSnap = res.body;
    return res.body?.session?.state === 'review' && !res.body?.session?.goal ? res.body : null;
  }, 6_000, 'claude goal cleared after turn completes').catch(err => {
    throw new Error(`${err.message}; stage=${JSON.stringify({ status: lastClaudeSnap?.stage?.status, attn: lastClaudeSnap?.stage?.attentionReason, err: lastClaudeSnap?.stage?.error })} sess=${JSON.stringify({ state: lastClaudeSnap?.session?.state, goal: lastClaudeSnap?.session?.goal, rounds: lastClaudeSnap?.session?.rounds })}`);
  });

  assert.equal(finalSnap.session.rounds.length, 1);
  assert.equal(finalSnap.session.rounds[0].steps.some(s => s.kind === 'goal_check'), true);
});

test('agy mid-turn clearGoal requires confirmation then sends session/cancel + GOAL_CANCELLED prompt cleanly', async t => {
  const h = await createGoalHarness(t);
  const created = await h.req('POST', '/work-items', {
    projectId: 'p-goal',
    template: 'session',
    title: 'agy 二步解除',
    goal: 'HOLD_AGY_GOAL 持续重构',
    agents: { develop: 'local-agy' },
    workspaceMode: 'local',
    goalMode: { enabled: true, objective: 'HOLD_AGY_GOAL 持续重构' },
  });
  assert.equal(created.status, 201);
  const stageId = created.body.stages[0].id;

  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return Boolean(res.body?.session?.sessionId)
      && res.body?.session?.rounds?.length >= 1
      && res.body?.session?.state === 'running'
      && res.body?.session?.goal?.status === 'active';
  }, 10_000, 'agy running with active goal');

  // Step 1: without confirmInterrupt -> 200 requiresConfirmation: true
  const firstDel = await h.req('DELETE', `/stages/${stageId}/goal?attempt=1`);
  assert.equal(firstDel.status, 200);
  assert.equal(firstDel.body.ok, false);
  assert.equal(firstDel.body.requiresConfirmation, true);

  // Step 2: with confirmInterrupt=true -> interrupts turn and sends GOAL_CANCELLED command automatically
  const secondDel = await h.req('DELETE', `/stages/${stageId}/goal?attempt=1&confirmInterrupt=true`);
  assert.equal(secondDel.status, 202);
  assert.equal(secondDel.body.ok, true);
  assert.equal(secondDel.body.pending, true);

  const settled = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return !res.body?.session?.goal && res.body?.session?.state === 'interrupted' ? res.body : null;
  }, 10_000, 'agy goal fully cleared after cancel marker');
  assert.equal(settled.session.rounds.length, 1, 'goal-cancel command must not pollute dialog rounds');
});

test('active goal blocks automatic account-pool rotation on 429 and conservatively pauses as usageLimited', async t => {
  const h = await createGoalHarness(t, { withAccountPool: true });
  const created = await h.req('POST', '/work-items', {
    projectId: 'p-goal',
    template: 'session',
    title: '限流不切号',
    goal: 'TRIGGER_429 触发限流',
    agents: { develop: 'local-codex' },
    workspaceMode: 'local',
    goalMode: { enabled: true, objective: 'TRIGGER_429 触发限流' },
  });
  assert.equal(created.status, 201);
  const stageId = created.body.stages[0].id;

  let last429;
  const snap = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    last429 = res.body;
    return res.body?.session?.goal?.status === 'usageLimited' ? res.body : null;
  }, 4_000, 'codex goal paused as usageLimited').catch(err => {
    const rec = existsSync(join(h.dataDir, 'control', `${stageId}-a1`, 'local.json'))
      ? readFileSync(join(h.dataDir, 'control', `${stageId}-a1`, 'local.json'), 'utf8')
      : '(no local.json)';
    throw new Error(`${err.message}; localJson=${rec}; accounts=${JSON.stringify(h.engineAccounts.listAccounts('codex'))}; sess=${JSON.stringify({ state: last429?.session?.state, goal: last429?.session?.goal, rounds: last429?.session?.rounds })}`);
  });

  assert.equal(snap.session.rotationNotice, undefined, 'must NOT trigger automatic cross-account rotation');
  assert.equal(existsSync(join(h.dataDir, 'control', `${stageId}-a1`, 'retire-request.json')), false, 'must NOT write retire-request.json');
  assert.match(snap.session.goal.statusDetail ?? '', /未自动跨号轮换/);
});

test('parked Codex clearGoal wakeup settles to idle (never stuck in running) and completed goal auto-dismisses on next normal input', async t => {
  const h = await createGoalHarness(t);
  const created = await h.req('POST', '/work-items', {
    projectId: 'p-goal',
    template: 'session',
    title: '休眠解除与完成态收起',
    goal: 'AUTO_TWO_TURNS 验证自动收起',
    agents: { develop: 'local-codex' },
    workspaceMode: 'local',
    goalMode: { enabled: true, objective: 'AUTO_TWO_TURNS 验证自动收起' },
  });
  assert.equal(created.status, 201);
  const workItemId = created.body.id;
  const stageId = created.body.stages[0].id;

  // Wait for goal to reach complete
  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.goal?.status === 'complete' && res.body?.session?.state === 'review';
  }, 15_000, 'codex goal completed');

  // Sending next normal prompt MUST auto-dismiss completed goal (and clear it on Codex) without goal records displacing the latest round
  const nextInputRes = await h.req('POST', `/stages/${stageId}/input`, { body: '顺便再整理一下注释' });
  assert.equal(nextInputRes.status, 202);
  const afterNormal = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.rounds?.length >= 2 && res.body?.session?.state === 'review' ? res.body : null;
  }, 10_000, 'normal round settled after completed goal');
  assert.equal(afterNormal.session.goal, undefined, 'completed goal MUST auto-dismiss when user sends next normal prompt');
  assert.equal(afterNormal.session.rounds.at(-1).inputs[0]?.text, '顺便再整理一下注释');
  assert.equal(afterNormal.session.rounds.at(-1).conclusion, '普通轮完成。');

  // Now set a paused goal, park the session, then wake via DELETE /goal and verify it settles cleanly (NOT stuck in running)
  const setRes = await h.req('POST', `/stages/${stageId}/goal?attempt=1`, { objective: 'SINGLE_TURN_HOLD 休眠后解除' });
  assert.equal(setRes.status, 202);
  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.rounds?.length >= 3 && res.body?.session?.state === 'review';
  }, 10_000, 'hold goal round settled');

  const pauseRes = await h.req('POST', `/stages/${stageId}/goal/pause?attempt=1`);
  assert.equal(pauseRes.status, 202);
  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.goal?.status === 'paused';
  }, 5_000, 'goal paused');

  const parkRes = await h.req('POST', `/cockpit/sessions/${workItemId}/park`, { deferIfBusy: false });
  assert.equal(parkRes.status, 200);
  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return Boolean(res.body?.session?.hibernated);
  }, 10_000, 'session parked');

  const delParked = await h.req('DELETE', `/stages/${stageId}/goal?attempt=1`);
  assert.equal(delParked.status, 202);

  const wokenSettled = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    const s = res.body?.session;
    return res.body?.stage?.attempts >= 2 && s && !s.goal && s.state !== 'running' && s.pendingInputs.length === 0 ? res.body : null;
  }, 15_000, 'parked Codex clearGoal settled cleanly without sticking in running');
  assert.equal(wokenSettled.session.goal, undefined);
  assert.equal(wokenSettled.session.pendingInputs.length, 0);
  assert.notEqual(wokenSettled.session.state, 'running');
});

test('interrupting an active Codex goal clears goal so subsequent normal conversation never triggers autonomous continuations', async t => {
  const h = await createGoalHarness(t, { env: { FAKE_CODEX_TURN_MS: '30000' } });
  const created = await h.req('POST', '/work-items', {
    projectId: 'p-goal',
    template: 'session',
    title: 'Codex 打断同步清除目标',
    goal: '持续排查问题直到完成',
    agents: { develop: 'local-codex' },
    workspaceMode: 'local',
    goalMode: { enabled: true, objective: '持续排查问题直到完成' },
  });
  assert.equal(created.status, 201);
  const stageId = created.body.stages[0].id;

  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.rounds?.length >= 1
      && res.body?.session?.rounds?.[0]?.state === 'running'
      && res.body?.session?.goal?.status === 'active'
      // goal/set 的合成运行态早于真实的 turn/started，只有后者才有可打断的 turnId。
      && readCodexState(join(h.dataDir, 'control', `${stageId}-a1`)).turnId;
  }, 10_000, 'codex goal running');

  const intr = await h.req('POST', `/stages/${stageId}/interrupt?attempt=1`);
  assert.equal(intr.status, 202);

  await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.state === 'interrupted' && !res.body?.session?.goal;
  }, 10_000, 'codex goal cleared on interrupt');

  const nextInput = await h.req('POST', `/stages/${stageId}/input`, { body: '改做普通对话' });
  assert.equal(nextInput.status, 202);

  const settled = await until(async () => {
    const res = await h.req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.rounds?.length >= 2 && res.body?.session?.state === 'review' ? res.body : null;
  }, 10_000, 'normal turn settled after interrupt');

  // Wait briefly to confirm no stray autonomous continuation spawns after normal turn
  await new Promise(r => setTimeout(r, 250));
  const afterWait = await h.req('GET', `/cockpit/sessions/${stageId}`);
  assert.equal(afterWait.body.session.rounds.length, 2, 'no goal continuation rounds after interrupted goal + normal input');
  assert.equal(afterWait.body.session.rounds[1].inputs[0]?.text, '改做普通对话');
  assert.equal(afterWait.body.session.rounds[1].conclusion, '普通轮完成。');
  assert.equal(afterWait.body.session.goal, undefined);
});
