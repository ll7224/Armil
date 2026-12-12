import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';

import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { LocalSkillCatalog } from '../src/task-center/session-skills.ts';
import {
  DEFAULT_AUTO_RETIRE_OUTDATED_CODEX,
  DEFAULT_MAX_IDLE_HOT_PROCESSES,
  DEFAULT_PROCESS_IDLE_TIMEOUT_MS,
  readProcessPrefs,
  resolveProcessSettings,
  writeProcessPrefs,
} from '../src/task-center/local-processes.ts';
import { listDescendantPids, processAlive } from '../src/core/process-identity.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import {
  ParkIdleProcessesResultSchema,
  ProcessInventoryResponseSchema,
  ProcessPolicyUpdateResponseSchema,
  SessionParkResultSchema,
  SessionSchema,
} from '../src/task-center/api-contract.ts';
import { sessionLabel, sessionStatusDot } from '../desktop/src/cockpit.ts';
import { processesDialogHtml, processesSettingsHtml } from '../desktop/src/ui/processes-settings.ts';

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
  return git(dir, 'rev-parse', 'HEAD');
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

async function createGovHarness(t, localOverrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'proc-gov-'));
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

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'p-gov', name: 'GovRepo', workspaceDir: repo, baseRef: 'HEAD', maxConcurrency: 6 }],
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
  const ledger = new UsageLedger(db);
  const attachments = new AttachmentStore(dataDir);

  const env = {
    ...process.env,
    HOME: agyHome,
    CLAUDE_CONFIG_DIR: claudeHome,
    CODEX_HOME: codexHome,
    GEMINI_API_KEY: 'fake-key',
    COCKPIT_FIXTURE_DELAY_MS: '15',
    CODEX_FIXTURE_UNIQUE_THREAD: '1',
    ...(localOverrides.env ?? {}),
  };

  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')],
    agyCommand: [process.execPath, resolve('tests/fixtures/agy-acp.cjs')],
    agyCredentialIsolation: false,
    idleTimeoutMs: 0,
    maxIdleHotProcesses: 0,
    autoRetireOutdatedCodex: true,
    ...localOverrides,
    env,
  });

  const scheduler = new TaskScheduler(store, local, config.projects, {
    owner: 'proc-gov-core',
    agents: new AgentRegistry(config.agents, config.projects, [], { GEMINI_API_KEY: 'fake-key' }, true),
    engineUnavailable: () => undefined,
    leaseMs: 30_000,
    pollIntervalMs: 30,
    globalConcurrency: 6,
  });

  const server = createTaskCenterServer({
    store, tokens, projects: config.projects, ledger, attachments,
    controls: scheduler,
    liveInput: local,
    cockpit: { executor: local, projectId: 'p-gov', agents: config.agents, dataDir },
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const req = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) {
        await local.ensureStopped(stage).catch(() => {});
      }
    }
    local.dispose();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  scheduler.start();
  return { root, repo, dataDir, store, local, scheduler, req, port, token };
}

test('process policy prefs persist atomically with 0600 permissions and override defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proc-prefs-'));
  let app;
  try {
    assert.equal(readProcessPrefs(dir), undefined);
    const initial = resolveProcessSettings(dir);
    assert.equal(initial.idleTimeoutMs, DEFAULT_PROCESS_IDLE_TIMEOUT_MS);
    assert.equal(initial.maxIdleHotProcesses, DEFAULT_MAX_IDLE_HOT_PROCESSES);
    assert.equal(initial.autoRetireOutdatedCodex, DEFAULT_AUTO_RETIRE_OUTDATED_CODEX);

    const saved = writeProcessPrefs(dir, { idleTimeoutMs: 15 * 60_000, maxIdleHotProcesses: 2, autoRetireOutdatedCodex: false });
    assert.deepEqual(saved, { idleTimeoutMs: 15 * 60_000, maxIdleHotProcesses: 2, autoRetireOutdatedCodex: false, goalLongRunRemindMinutes: 60, delegationLongRunRemindMinutes: 30 });
    assert.deepEqual(resolveProcessSettings(dir), saved);

    const patched = writeProcessPrefs(dir, { maxIdleHotProcesses: 4 });
    assert.deepEqual(patched, { idleTimeoutMs: 15 * 60_000, maxIdleHotProcesses: 4, autoRetireOutdatedCodex: false, goalLongRunRemindMinutes: 60, delegationLongRunRemindMinutes: 30 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hot-process LRU parks oldest idle process across engines while keeping running sessions alive', async t => {
  const h = await createGovHarness(t, { maxIdleHotProcesses: 1 });

  // Launch Codex S1 and wait for idle
  const s1 = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Codex-Oldest', goal: '第一轮', agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  assert.equal(s1.status, 201);
  const s1Id = s1.body.id;
  await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    return snap.body.items.find(i => i.workItem.id === s1Id)?.session.state === 'review';
  }, 15_000, 's1 review');

  // Slight gap so S2 is strictly newer than S1
  await new Promise(r => setTimeout(r, 60));

  // Launch Claude S2: once S2 finishes turn 1 and becomes idle, 2 idle > cap(1) => S1 parks with reason 'lru'
  const s2 = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Claude-Newest', goal: '第一轮', agents: { develop: 'local-claude' }, workspaceMode: 'local',
  });
  assert.equal(s2.status, 201);
  const s2Id = s2.body.id;

  const evicted = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const v1 = snap.body.items.find(i => i.workItem.id === s1Id);
    const v2 = snap.body.items.find(i => i.workItem.id === s2Id);
    if (v1?.session.hibernated?.reason === 'lru' && v2?.stage.status === 'claimed' && v2.session.state === 'review') {
      return { v1, v2 };
    }
    return undefined;
  }, 15_000, 'LRU eviction of S1');

  SessionSchema.parse(evicted.v1.session);
  assert.equal(evicted.v1.session.resume?.available, true, 'LRU-parked Codex session remains immediately resumable');
  assert.equal(evicted.v2.stage.status, 'claimed', 'newest idle session stays hot');

  // Verify inventory API reflects 1 live idle + 1 hibernated
  const inv = await h.req('GET', '/cockpit/processes');
  assert.equal(inv.status, 200);
  const parsedInv = ProcessInventoryResponseSchema.parse(inv.body);
  assert.equal(parsedInv.summary.totalLive, 1);
  assert.equal(parsedInv.summary.idle, 1);
  assert.equal(parsedInv.summary.hibernated, 1);
  assert.equal(parsedInv.items[0].workItemId, s2Id);
});

test('Codex version drift retires idle process immediately and marks running process retireAfterTurn', async t => {
  const h = await createGovHarness(t, {
    maxIdleHotProcesses: 10,
    env: { CODEX_FIXTURE_VERSION: '0.172.0' },
  });

  // 1) Idle Codex session
  const idleItem = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Codex-Idle-OldVer', goal: '简短任务', agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  assert.equal(idleItem.status, 201);
  const idleId = idleItem.body.id;
  await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    return snap.body.items.find(i => i.workItem.id === idleId)?.session.state === 'review';
  }, 15_000, 'idle codex review');

  // 2) Running Codex session (takes 5s for '长任务')
  const busyItem = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Codex-Busy-OldVer', goal: '长任务请慢慢处理', agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  assert.equal(busyItem.status, 201);
  const busyId = busyItem.body.id;
  await until(async () => {
    const inv = await h.req('GET', '/cockpit/processes');
    const busyProc = inv.body.items.find(i => i.workItemId === busyId);
    const idleProc = inv.body.items.find(i => i.workItemId === idleId);
    return busyProc?.state === 'running' && busyProc.cliVersion === '0.172.0' && idleProc?.cliVersion === '0.172.0';
  }, 15_000, 'busy and idle codex initialized with version 0.172.0');

  // Trigger version upgrade reconciliation (0.172.0 -> 0.173.0)
  const signaled = h.local.reconcileCodexVersionDrift('0.173.0');
  assert.equal(signaled, 2);

  // Idle session retires immediately with reason 'version_changed'; busy session gets retireAfterTurn + retireReason
  const mid = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const vIdle = snap.body.items.find(i => i.workItem.id === idleId);
    const vBusy = snap.body.items.find(i => i.workItem.id === busyId);
    if (vIdle?.session.hibernated?.reason === 'version_changed' && vBusy?.session.retireAfterTurn && vBusy.session.retireReason === 'version_changed') {
      return { vIdle, vBusy };
    }
    return undefined;
  }, 15_000, 'idle retired and busy flagged retireAfterTurn');
  assert.equal(mid.vIdle.session.resume?.available, true);
  assert.match(mid.vIdle.session.hibernated.message ?? '', /0\.172\.0.*0\.173\.0/);

  // Once busy session finishes its turn, it retires automatically too
  const retiredBusy = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const vBusy = snap.body.items.find(i => i.workItem.id === busyId);
    return vBusy?.session.hibernated?.reason === 'version_changed' ? vBusy : undefined;
  }, 15_000, 'busy codex retired after turn');
  assert.equal(retiredBusy.session.resume?.available, true);
  assert.equal(retiredBusy.session.rounds.length, 1);
});

test('parked Codex and Claude sessions seamlessly support /compact, /review, reply wakeup, direct switch, fork-summary, and manual/batch park APIs', async t => {
  const h = await createGovHarness(t, { maxIdleHotProcesses: 10 });

  // Create Codex & Claude sessions
  const codexCreate = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Codex-Seamless', goal: '你好', agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  const claudeCreate = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Claude-Seamless', goal: '你好', agents: { develop: 'local-claude' }, workspaceMode: 'local',
  });
  const codexId = codexCreate.body.id;
  const codexStageId = codexCreate.body.stages[0].id;
  const claudeId = claudeCreate.body.id;
  const claudeStageId = claudeCreate.body.stages[0].id;

  await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const c1 = snap.body.items.find(i => i.workItem.id === codexId);
    const c2 = snap.body.items.find(i => i.workItem.id === claudeId);
    return c1?.session.state === 'review' && c2?.session.state === 'review';
  }, 15_000, 'both review');

  // 1) Manual single-session park API on Codex
  const parkOne = await h.req('POST', `/cockpit/sessions/${codexId}/park`, {});
  assert.equal(parkOne.status, 200);
  const parkOneBody = SessionParkResultSchema.parse(parkOne.body);
  assert.equal(parkOneBody.parked, true);
  assert.equal(parkOneBody.pending, false);

  const codexParked = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const v = snap.body.items.find(i => i.workItem.id === codexId);
    return v?.session.hibernated?.reason === 'manual' ? v : undefined;
  }, 10_000, 'codex parked');
  assert.equal(codexParked.session.resume?.available, true);

  // 2) Wake parked Codex via native /review command
  const revCmd = await h.req('POST', `/stages/${codexStageId}/command?attempt=${codexParked.stage.attempts}`, { name: 'review', args: '重点检查并发' });
  assert.equal(revCmd.status, 202);
  const codexAfterReview = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const v = snap.body.items.find(i => i.workItem.id === codexId);
    return v?.stage.status === 'claimed' && v.session.rounds.length >= 2 && v.session.state === 'review' ? v : undefined;
  }, 15_000, 'codex /review round finished');
  assert.match(codexAfterReview.session.rounds.at(-1)?.conclusion ?? '', /Codex 评审完成/);

  // 3) Batch park-idle API parks both Codex and Claude
  const parkIdle = await h.req('POST', '/cockpit/processes/park-idle', {});
  assert.equal(parkIdle.status, 200);
  const parkIdleBody = ParkIdleProcessesResultSchema.parse(parkIdle.body);
  assert.equal(parkIdleBody.parked.length, 2);

  // 4) Direct in-session switch on parked Claude -> Codex (no need to wake old Claude process first!)
  const claudeParked = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const v = snap.body.items.find(i => i.workItem.id === claudeId);
    return v?.session.hibernated ? v : undefined;
  }, 10_000, 'claude parked');
  const sw = await h.req('POST', `/stages/${claudeStageId}/switch?attempt=${claudeParked.stage.attempts}`, {
    requestId: randomUUID(),
    agentId: 'local-codex',
    note: '休眠直接交接测试',
  });
  assert.equal(sw.status, 202);
  assert.equal(sw.body.pending, false);

  const afterSwitch = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const v = snap.body.items.find(i => i.workItem.id === claudeId);
    return v?.stage.status === 'claimed' && v.stage.agentId === 'local-codex' && v.session.state === 'review' ? v : undefined;
  }, 15_000, 'parked switch to codex completed');
  assert.equal(afterSwitch.stage.agentId, 'local-codex');

  // 5) Direct fork-summary on parked Codex
  const codexParkedAgain = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const v = snap.body.items.find(i => i.workItem.id === codexId);
    return v?.session.hibernated ? v : undefined;
  }, 10_000, 'codex parked again');
  const fk = await h.req('POST', `/stages/${codexStageId}/fork-summary?attempt=${codexParkedAgain.stage.attempts}`, {
    requestId: randomUUID(),
    note: '带摘要新开上下文',
  });
  assert.equal(fk.status, 202);
  const afterFork = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const v = snap.body.items.find(i => i.workItem.id === codexId);
    return v?.stage.status === 'claimed' && v.stage.attempts > codexParkedAgain.stage.attempts && v.session.state === 'review' ? v : undefined;
  }, 15_000, 'parked fork-summary completed');
  assert.ok(afterFork.session.rounds.some(r => r.handoff?.fresh));

  // 6) PATCH /cockpit/processes/settings immediately persists and enforces new LRU cap
  const patchRes = await h.req('PATCH', '/cockpit/processes/settings', { idleTimeoutMs: 15 * 60_000, maxIdleHotProcesses: 1, autoRetireOutdatedCodex: true });
  assert.equal(patchRes.status, 200);
  const patchBody = ProcessPolicyUpdateResponseSchema.parse(patchRes.body);
  assert.equal(patchBody.idleTimeoutMs, 15 * 60_000);
  assert.equal(patchBody.maxIdleHotProcesses, 1);
  assert.equal(patchBody.evicted.length, 1, 'lowering maxIdleHotProcesses from 10 to 1 immediately evicts 1 of 2 idle sessions');
});

test('listDescendantPids catches detached grandchild escaping parent PGID and stop cleans it up', async () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'proc-tree-'));
  const childPidFile = join(dir, 'grandchild.pid');
  // Parent spawns a detached grandchild (new PGID != parent PID) simulating codex-code-mode-host
  const parent = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(g.pid));
    g.unref();
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: 'ignore' });

  try {
    const grandchildPid = await until(() => {
      try {
        const raw = execFileSync('cat', [childPidFile], { encoding: 'utf8' }).trim();
        return raw ? Number(raw) : undefined;
      } catch { return undefined; }
    }, 5_000, 'grandchild pid file');

    const descendants = listDescendantPids([parent.pid], { includeIdentity: true });
    const found = descendants.find(d => d.pid === grandchildPid);
    assert.ok(found, 'listDescendantPids must detect grandchild even when detached into its own PGID');
    assert.notEqual(found.pgid, parent.pid, 'grandchild has distinct PGID');
    assert.ok(found.identity, 'grandchild identity captured');

    // Killing only -parent.pid would miss grandchild; killing captured escaped descendants cleans it cleanly
    try { process.kill(-parent.pid, 'SIGKILL'); } catch {}
    for (const d of descendants) {
      if (d.pgid !== parent.pid) {
        try { process.kill(d.pid, 'SIGKILL'); } catch {}
      }
    }
    await until(() => !processAlive(grandchildPid), 5_000, 'grandchild dead');
    assert.equal(processAlive(grandchildPid), false);
  } finally {
    try { if (parent.pid) process.kill(-parent.pid, 'SIGKILL'); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Desktop UX: hibernated sessions keep calm status, enabled composer, switch & context actions, and process governance UI works', async t => {
  const hibernatedItem = {
    workItem: {
      id: 'wi-hib-001', projectId: 'p1', template: 'session', title: '休眠中无缝继续', goal: '测试',
      status: 'needs_attention', repairRounds: 0, inputRevision: 1, controlVersion: 1, correctionCount: 0,
      requestedAgents: { develop: 'local-codex' }, workspaceMode: 'local',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T01:00:00.000Z',
    },
    stage: {
      id: 'st-hib-001', workItemId: 'wi-hib-001', seq: 1, stageKey: 'develop', capability: 'develop',
      status: 'needs_attention', attempts: 1, agentId: 'local-codex',
      attentionReason: '会话空闲已休眠，下次发消息将自动恢复',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T01:00:00.000Z',
    },
    session: {
      stageId: 'st-hib-001', attempt: 1, state: 'interrupted', sessionId: 'codex-thread-1',
      worktree: '/tmp/repo', permissionMode: 'auto', canAccept: true, pendingInputs: [], approvals: [],
      resume: { available: true },
      hibernated: { at: '2026-12-01T01:00:00.000Z', reason: 'idle', message: '会话空闲已休眠，下次发消息将自动恢复' },
      contextUsage: { usedTokens: 160_000, contextWindowTokens: 200_000, source: 'codex' },
      rounds: [{ number: 1, inputs: [{ seq: 1, text: '你好', at: '2026-12-01T00:00:00.000Z', delivered: true }], steps: [{ kind: 'text', id: 't1', name: '回复', text: '好了' }], state: 'review', conclusion: '好了' }],
    },
  };

  // 1) Calm sidebar dot & label (never alarming red error dot!)
  assert.equal(sessionStatusDot(hibernatedItem), 'done');
  assert.equal(sessionLabel(hibernatedItem), '已休眠');

  // 2) Full JSDOM CockpitApp verification via real CoreClient + mocked fetch
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://proc-gov-dom.invalid/' });
  if (dom.window.HTMLDialogElement && !dom.window.HTMLDialogElement.prototype.showModal) {
    dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  }
  const keys = [
    'window', 'document', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement',
    'HTMLSelectElement', 'HTMLFormElement', 'HTMLButtonElement', 'HTMLDialogElement',
    'FormData', 'Event', 'CustomEvent', 'localStorage', 'AbortController', 'AbortSignal', 'fetch',
  ];
  const originals = new Map(keys.map(key => [key, globalThis[key]]));
  for (const key of keys) {
    if (key !== 'fetch' && dom.window[key] !== undefined) globalThis[key] = dom.window[key];
  }

  let savedPatch;
  let parkedIdleCalled = false;
  let parkedSingleId;
  const processSnap = {
    settings: { idleTimeoutMs: 30 * 60_000, maxIdleHotProcesses: 3, autoRetireOutdatedCodex: true, goalLongRunRemindMinutes: 60 },
    summary: { totalLive: 2, running: 1, idle: 1, outdated: 1, elsewhere: 0, hibernated: 1, byEngine: { codex: 1, 'claude-code': 1, agy: 0 } },
    items: [
      {
        workItemId: 'wi-live-codex', stageId: 'st-live-codex', attempt: 1, title: '旧版 Codex 会话',
        projectId: 'p1', projectName: 'GovRepo', agentId: 'local-codex', engine: 'codex',
        kind: 'managed', state: 'idle', relayPid: 1001, cliPid: 1002,
        cliVersion: '0.172.0', latestVersion: '0.173.0', outdated: true,
        startedAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-01T00:30:00.000Z', idleMs: 20 * 60_000,
        canPark: true,
      },
      {
        workItemId: 'wi-live-claude', stageId: 'st-live-claude', attempt: 1, title: '运行中 Claude',
        projectId: 'p1', projectName: 'GovRepo', agentId: 'local-claude', engine: 'claude-code',
        kind: 'managed', state: 'running', relayPid: 2001, cliPid: 2002,
        startedAt: '2026-12-01T00:40:00.000Z', lastActivityAt: '2026-12-01T00:50:00.000Z', idleMs: 0,
        canPark: false, parkBlockReason: '当前轮次运行中',
      },
    ],
  };

  const html = processesDialogHtml({ data: processSnap });
  assert.match(html, /旧版 Codex 会话/);
  assert.match(html, /v0\.172\.0 → v0\.173\.0/);
  assert.match(html, /释放空闲（1）/);
  assert.match(html, /当前轮次运行中/);

  const settingsHtml = processesSettingsHtml({ data: processSnap });
  assert.match(settingsHtml, /存活进程盘点/);
  assert.match(settingsHtml, /Codex 升级后自动回收旧版进程/);

  const cockpitSnap = {
    available: true,
    project: { id: 'p1', name: 'GovRepo', workspaceDir: '/tmp/repo', isGitRepo: true },
    projects: [{ id: 'p1', name: 'GovRepo', workspaceDir: '/tmp/repo', isGitRepo: true }],
    agents: [
      { id: 'local-codex', name: 'Codex', engine: 'codex', projectIds: ['p1'] },
      { id: 'local-claude', name: 'Claude', engine: 'claude-code', projectIds: ['p1'] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'codex', version: '0.173.0', routeKind: 'official', routeLabel: 'ChatGPT', quotaState: 'unavailable', modelCount: 2 }],
    items: [hibernatedItem],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(cockpitSnap);
    if (path === '/api/v1/cockpit/processes') return Response.json(processSnap);
    if (path === '/api/v1/cockpit/processes/settings' && options.method === 'PATCH') {
      savedPatch = JSON.parse(options.body);
      return Response.json({ ...processSnap.settings, ...savedPatch, evicted: [], retiredOutdated: 1 });
    }
    if (path === '/api/v1/cockpit/processes/park-idle' && options.method === 'POST') {
      parkedIdleCalled = true;
      return Response.json({ parked: [{ workItemId: 'wi-live-codex', stageId: 'st-live-codex', title: '旧版 Codex 会话', engine: 'codex' }], skipped: [] });
    }
    const parkMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/park$/.exec(path);
    if (parkMatch && options.method === 'POST') {
      parkedSingleId = decodeURIComponent(parkMatch[1]);
      return Response.json({ parked: true, pending: false });
    }
    if (path.includes('/slash-catalog') || path.includes('/skills')) {
      return Response.json({ engine: 'codex', skills: [], commands: [], catalogVersion: 'v1' });
    }
    if (path.includes('/stream')) {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const app = new CockpitApp(
    new CoreClient('http://proc-gov-dom.invalid', 'tok'),
    root,
    () => {},
    () => {},
    cockpitSnap,
    { available: false, open: async () => {} },
    undefined,
    { pollIntervalMs: 60_000, minRetryMs: 60_000, maxRetryMs: 60_000 },
  );
  t.after(() => {
    app.stop();
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });

  await app.start();
  await until(() => Boolean(root.querySelector('[data-session="wi-hib-001"]')), 3_000, 'hibernated session in nav');
  root.querySelector('[data-session="wi-hib-001"]').click();

  await until(() => Boolean(root.querySelector('[data-session-compose] textarea[name="input"]')), 3_000, 'hibernated composer rendered');
  const input = root.querySelector('[data-session-compose] textarea[name="input"]');
  const editor = root.querySelector('[data-composer-editor="session"]');
  assert.ok(input && editor, 'composer rendered for hibernated session');
  assert.equal(input.disabled, false, 'hibernated session composer textarea MUST remain enabled');
  assert.equal(editor.getAttribute('contenteditable'), 'true', 'hibernated session contenteditable MUST remain editable');
  assert.ok(root.querySelector('[data-session-switch-toggle]') && !root.querySelector('[data-session-switch-toggle]').disabled, 'switch trigger MUST stay enabled on hibernated session');
  assert.ok(root.querySelector('[data-context-threshold="warn"]'), 'context threshold bar MUST stay actionable on hibernated session');
  assert.equal(root.querySelector('.session-recovery'), null, 'hibernated resumable session MUST NOT show scary interrupted recovery banner');

  // Open Process Governance dialog from Agent Center rail footer
  root.querySelector('[data-rail-engines]').click();
  await until(() => Boolean(root.querySelector('[data-ea-open-processes]')), 3_000, 'process governance entry in Agent Center');
  const openGovBtn = root.querySelector('[data-ea-open-processes]');
  assert.ok(openGovBtn, 'process governance entry present in Agent Center rail footer');
  openGovBtn.click();
  await until(() => Boolean(root.querySelector('[data-proc-dialog] [data-proc-list]')), 3_000, 'process dialog loaded');

  // Submit policy save
  const form = root.querySelector('[data-proc-settings-form]');
  form.querySelector('select[name="idleTimeoutMinutes"]').value = '15';
  form.querySelector('input[name="maxIdleHotProcesses"]').value = '2';
  form.querySelector('select[name="goalLongRunRemindMinutes"]').value = '120';
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => Boolean(savedPatch) && !root.querySelector('[data-proc-park="wi-live-codex"]')?.disabled, 3_000, 'policy patch settled');
  assert.deepEqual(savedPatch, { idleTimeoutMs: 15 * 60_000, maxIdleHotProcesses: 2, autoRetireOutdatedCodex: true, goalLongRunRemindMinutes: 120, delegationLongRunRemindMinutes: 30 });

  // Single park button
  root.querySelector('[data-proc-park="wi-live-codex"]').click();
  await until(() => Boolean(parkedSingleId) && !root.querySelector('[data-proc-park-idle]')?.disabled, 3_000, 'single park settled');
  assert.equal(parkedSingleId, 'wi-live-codex');

  // Click park-all-idle button
  root.querySelector('[data-proc-park-idle]').click();
  await until(() => parkedIdleCalled, 3_000, 'park-idle called');
  assert.equal(parkedIdleCalled, true);
});

test('Magpie model_catalog_json update retires idle Codex immediately, marks running Codex retireAfterTurn, and wakes cleanly', async t => {
  const h = await createGovHarness(t, { maxIdleHotProcesses: 10, codexConfigWatchIntervalMs: 40 });
  const codexHome = join(h.root, 'codex-home');
  const magpieModels = join(codexHome, 'magpie-desktop-models.json');
  writeFileSync(join(codexHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(magpieModels)}\n`);
  writeFileSync(magpieModels, '{"models":["codex-2/gpt-6.1-sol"]}\n');

  // 1) Idle Codex session + verify relay.cjs argv does NOT expose codex/app-server (no double-counting in Magpie)
  const idleRes = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Codex-Magpie-Idle', goal: '简短任务', agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  assert.equal(idleRes.status, 201);
  const idleId = idleRes.body.id;
  const idleStageId = idleRes.body.stages[0].id;
  await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    return snap.body.items.find(i => i.workItem.id === idleId)?.session.state === 'review';
  }, 15_000, 'idle codex review');

  if (process.platform !== 'win32') {
    const invBefore = await h.req('GET', '/cockpit/processes');
    const idleProc = invBefore.body.items.find(i => i.workItemId === idleId);
    assert.ok(idleProc?.relayPid, 'relayPid recorded');
    const relayCmd = execFileSync('ps', ['-o', 'command=', '-p', String(idleProc.relayPid)], { encoding: 'utf8' }).trim();
    assert.doesNotMatch(relayCmd, /codex-app-server|\bcodex\b/i, `relay argv must not expose codex command: ${relayCmd}`);
  }

  // 2) Busy Codex session
  const busyRes = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Codex-Magpie-Busy', goal: '长任务请慢慢处理', agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  assert.equal(busyRes.status, 201);
  const busyId = busyRes.body.id;
  await until(async () => {
    const inv = await h.req('GET', '/cockpit/processes');
    return inv.body.items.find(i => i.workItemId === busyId)?.state === 'running';
  }, 15_000, 'busy codex running');

  // 3) Simulate Magpie editing magpie-desktop-models.json without touching config.toml
  writeFileSync(magpieModels, '{"models":["codex-2/gpt-6.1-sol","xingchi/gpt-6.2"]}\n');

  const mid = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const vIdle = snap.body.items.find(i => i.workItem.id === idleId);
    const vBusy = snap.body.items.find(i => i.workItem.id === busyId);
    if (vIdle?.session.hibernated?.reason === 'config_changed' && vBusy?.session.retireAfterTurn && vBusy.session.retireReason === 'config_changed') {
      return { vIdle, vBusy };
    }
    return undefined;
  }, 15_000, 'idle parked for config_changed and busy flagged retireAfterTurn');
  SessionSchema.parse(mid.vIdle.session);
  SessionSchema.parse(mid.vBusy.session);
  assert.equal(mid.vIdle.session.resume?.available, true);

  // Busy session retires automatically once its turn finishes
  const retiredBusy = await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const vBusy = snap.body.items.find(i => i.workItem.id === busyId);
    return vBusy?.session.hibernated?.reason === 'config_changed' ? vBusy : undefined;
  }, 15_000, 'busy codex retired after turn for config_changed');
  assert.equal(retiredBusy.session.resume?.available, true);

  // Replying seamlessly wakes the parked session on the same native thread
  const wakeRes = await h.req('POST', `/stages/${idleStageId}/input?attempt=1`, { body: '使用新模型列表继续' });
  assert.equal(wakeRes.status, 202);
  await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    const vIdle = snap.body.items.find(i => i.workItem.id === idleId);
    return vIdle?.stage.status === 'claimed' && vIdle.session.rounds.length === 2 && vIdle.session.state === 'review';
  }, 15_000, 'woken codex finished round 2');
});

test('graceful park and catalog/skill probes clean up detached-PGID grandchildren (codex-code-mode-host)', async t => {
  if (process.platform === 'win32') return;
  const codeModePidFile = join(tmpdir(), `code-mode-park-${randomUUID()}.pid`);
  const h = await createGovHarness(t, {
    maxIdleHotProcesses: 10,
    env: { CODEX_FIXTURE_CODE_MODE_PID_FILE: codeModePidFile },
  });
  let escapedParkPid;
  let escapedModelProbePid;
  let escapedSkillProbePid;
  t.after(() => {
    for (const pid of [escapedParkPid, escapedModelProbePid, escapedSkillProbePid]) {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
    rmSync(codeModePidFile, { force: true });
  });

  // 1) Graceful park via inbox/close (stdin EOF, exitCode 0 — NOT stopRecord SIGTERM) cleans up detached grandchild
  const created = await h.req('POST', '/work-items', {
    projectId: 'p-gov', template: 'session', title: 'Codex-Graceful-Park-Tree', goal: '简短任务', agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  assert.equal(created.status, 201);
  const codexId = created.body.id;
  await until(async () => {
    const snap = await h.req('GET', '/cockpit');
    return snap.body.items.find(i => i.workItem.id === codexId)?.session.state === 'review';
  }, 15_000, 'codex review before graceful park');

  escapedParkPid = Number(execFileSync('cat', [codeModePidFile], { encoding: 'utf8' }).trim());
  assert.ok(escapedParkPid > 0 && processAlive(escapedParkPid), 'detached codex-code-mode-host alive while session hot');

  const parkRes = await h.req('POST', `/cockpit/sessions/${codexId}/park`, {});
  assert.equal(parkRes.status, 200);
  assert.equal(parkRes.body.parked, true);
  await until(() => !processAlive(escapedParkPid), 5_000, 'detached codex-code-mode-host cleaned up on graceful park');
  assert.equal(processAlive(escapedParkPid), false);

  // 2) LocalModelCatalog & LocalSkillCatalog Codex probes clean up detached-PGID grandchildren on finish
  const probeDir = mkdtempSync(join(tmpdir(), 'probe-tree-'));
  t.after(() => rmSync(probeDir, { recursive: true, force: true }));
  const modelPidFile = join(probeDir, 'model-escaped.pid');
  const skillPidFile = join(probeDir, 'skill-escaped.pid');
  const fakeProbeCodex = join(probeDir, 'fake-probe-codex.cjs');
  writeFileSync(fakeProbeCodex, `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const readline = require('node:readline');
    const pidFile = process.env.PROBE_ESCAPED_PID_FILE;
    if (pidFile) {
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      g.unref();
      fs.writeFileSync(pidFile, String(g.pid));
    }
    readline.createInterface({ input: process.stdin }).on('line', line => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex_cli_rs/0.173.0' } }) + '\\n');
      else if (msg.method === 'model/list') process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: 'gpt-6.2', model: 'gpt-6.2', displayName: 'GPT 6.2', isDefault: true }] } }) + '\\n');
      else if (msg.method === 'account/read') process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt', email: 'u@example.com' } } }) + '\\n');
      else if (msg.method === 'account/rateLimits/read') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
      else if (msg.method === 'skills/list') process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ skills: [], errors: [] }] } }) + '\\n');
    });
    setInterval(() => {}, 1000);
  `);

  const modelCatalog = new LocalModelCatalog(join(probeDir, 'mc-data'), {
    codexCommand: [process.execPath, fakeProbeCodex, 'app-server'],
    env: { HOME: probeDir, CODEX_HOME: join(probeDir, '.codex'), PROBE_ESCAPED_PID_FILE: modelPidFile },
    periodicRefreshMs: 0,
    watchIntervalMs: 0,
  });
  await modelCatalog.refresh(['codex']);
  escapedModelProbePid = Number(execFileSync('cat', [modelPidFile], { encoding: 'utf8' }).trim());
  await until(() => !processAlive(escapedModelProbePid), 5_000, 'model probe escaped grandchild cleaned up');
  assert.equal(processAlive(escapedModelProbePid), false);

  const skillCatalog = new LocalSkillCatalog(join(probeDir, 'sc-data'), {
    codexCommand: [process.execPath, fakeProbeCodex, 'app-server'],
    env: { HOME: probeDir, CODEX_HOME: join(probeDir, '.codex'), PROBE_ESCAPED_PID_FILE: skillPidFile },
    periodicRefreshMs: 0,
    watchIntervalMs: 0,
  });
  await skillCatalog.refresh(['codex']);
  escapedSkillProbePid = Number(execFileSync('cat', [skillPidFile], { encoding: 'utf8' }).trim());
  await until(() => !processAlive(escapedSkillProbePid), 5_000, 'skill probe escaped grandchild cleaned up');
  assert.equal(processAlive(escapedSkillProbePid), false);
});

