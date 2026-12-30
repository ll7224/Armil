import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSessionItemSchema } from '../src/task-center/api-contract.ts';
import {
  CODEX_EXTERNAL_LOCK_REASON,
  codexThreadLockPath,
  findExternalCodexLockHolderPids,
  parseLsofLockHolderPids,
  resolveCodexExternalRolloutWindow,
} from '../src/task-center/codex-external.ts';
import { parseCodexRollout, selectCodexRolloutRounds } from '../src/task-center/codex-session.ts';
import { SseParser } from '../desktop/src/sse.ts';

const jsonl = rows => `${rows.map(r => JSON.stringify(r)).join('\n')}\n`;

async function until(check, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * Spawns a detached-style helper holding an open read-write FD (`r+`) on the Codex
 * thread-writer-locks file with a non-`resume` argv (matching Codex Desktop `app-server`).
 */
async function holdLockFd(lockPath) {
  mkdirSync(join(lockPath, '..'), { recursive: true });
  const script = [
    'const fs = require("node:fs");',
    'const fd = fs.openSync(process.argv[1], "a+");',
    'process.stdout.write("LOCKED\\n");',
    'const keep = setInterval(() => {}, 60000);',
    'process.stdin.on("data", () => {});',
    'process.stdin.on("end", () => { clearInterval(keep); try { fs.closeSync(fd); } catch {} process.exit(0); });',
    'process.on("SIGTERM", () => { clearInterval(keep); try { fs.closeSync(fd); } catch {} process.exit(0); });',
  ].join(' ');
  const child = spawn(process.execPath, ['-e', script, lockPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let ready = false;
  let stderr = '';
  child.stdout.on('data', chunk => {
    if (String(chunk).includes('LOCKED')) ready = true;
  });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exited = new Promise(resolve => child.once('exit', resolve));
  await until(() => ready || child.exitCode !== null, 3000, `lock holder startup (${stderr})`);
  assert.equal(ready, true, `lock holder failed to start: ${stderr}`);
  return {
    pid: child.pid,
    async release() {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        }, 500);
        await exited;
        clearTimeout(timer);
      }
    },
  };
}

async function readSseUntil(reader, parser, decoder, predicate, timeoutMs = 4000) {
  const frames = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise(resolve => setTimeout(() => resolve({ timeout: true }), remaining)),
    ]);
    if (result.timeout || result.done) break;
    for (const frame of parser.push(decoder.decode(result.value, { stream: true }))) {
      frames.push({ ...frame, json: JSON.parse(frame.data) });
    }
    if (predicate(frames)) break;
  }
  return frames;
}

test('codex-external helpers: lsof parsing, own-PID filtering, rollout window & turnId dedup', () => {
  const parsed = parseLsofLockHolderPids([
    'p101', 'f10', 'ar',
    'p202', 'f11', 'au',
    'p303', 'f12', 'aw',
    'p404', 'f13', 'a ',
    'p202', 'f14', 'au',
  ].join('\n'));
  assert.deepEqual([...parsed], [202, 303, 404], 'only non-read-only FD holders are returned and deduplicated');

  const external = findExternalCodexLockHolderPids(
    [process.pid, 99999999, 1001, 1002],
    {
      relayPid: 1001,
      cliPid: 1002,
      isOwned: () => false,
      isAlive: pid => pid !== 99999999,
    },
  );
  assert.deepEqual(external, [], 'self, owned relay/cli, and dead PIDs are excluded');

  const externalHit = findExternalCodexLockHolderPids(
    [4134, 1001],
    {
      relayPid: 1001,
      isOwned: pid => pid === 1001,
      isAlive: () => true,
    },
  );
  assert.deepEqual(externalHit, [4134]);

  assert.equal(resolveCodexExternalRolloutWindow({ attemptEnded: false, ownedThread: true }), undefined);
  assert.equal(resolveCodexExternalRolloutWindow({ attemptEnded: true, ownedThread: false }), undefined);
  assert.deepEqual(
    resolveCodexExternalRolloutWindow({
      attemptEnded: true,
      ownedThread: true,
      lastTurnEndedAt: '2026-12-30T10:01:00.000Z',
      acceptedAt: '2026-12-30T10:05:00.000Z',
    }),
    { after: '2026-12-30T10:01:00.000Z', before: '2026-12-30T10:05:00.000Z', explicitEscape: false },
  );
  assert.deepEqual(
    resolveCodexExternalRolloutWindow({
      attemptEnded: true,
      ownedThread: true,
      lastTurnEndedAt: '2026-12-30T10:01:00.000Z',
      parkedAt: '2026-12-30T10:02:00.000Z',
      nextBoundaryAt: '2026-12-30T10:05:00.000Z',
    }),
    { after: '2026-12-30T10:01:00.000Z', before: '2026-12-30T10:05:00.000Z', explicitEscape: false },
  );
  assert.deepEqual(
    resolveCodexExternalRolloutWindow({
      handedOffAt: '2026-12-30T10:03:00.000Z',
      attemptEnded: true,
      ownedThread: true,
    }),
    { after: '2026-12-30T10:03:00.000Z', before: undefined, explicitEscape: true },
  );

  // selectCodexRolloutRounds deduplicates Armil-owned turnIds even if timestamps overlap the window
  const rolloutText = jsonl([
    { timestamp: '2026-12-30T10:01:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-armil-1' } },
    { timestamp: '2026-12-30T10:01:00.100Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Armil 首轮' }] } } },
    { timestamp: '2026-12-30T10:01:01.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Armil 首轮回复\n状态：完成' } },
    { timestamp: '2026-12-30T10:01:05.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ext-2' } },
    { timestamp: '2026-12-30T10:01:05.100Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Codex Desktop 续聊' }] } } },
    { timestamp: '2026-12-30T10:01:06.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '外部 Codex 回复' } },
    { timestamp: '2026-12-30T10:01:07.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ext-3' } },
    { timestamp: '2026-12-30T10:01:07.500Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '目标续跑补充' } },
    { timestamp: '2026-12-30T10:01:09.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ext-4' } },
    { timestamp: '2026-12-30T10:01:09.100Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '外部二次追问' }] } } },
    { timestamp: '2026-12-30T10:01:10.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '外部二次回复' } },
  ]);
  const parsedRollout = parseCodexRollout(rolloutText);
  const selected = selectCodexRolloutRounds(parsedRollout, {
    after: '2026-12-30T10:01:00.000Z',
    excludeTurnIds: new Set(['turn-armil-1']),
  });
  assert.equal(selected.length, 2, 'Armil turnId excluded; external user turns preserved');
  assert.equal(selected[0].source, 'terminal');
  assert.equal(selected[0].inputs[0].text, 'Codex Desktop 续聊');
  assert.equal(selected[0].conclusion, '外部 Codex 回复');
  assert.equal(selected[1].source, 'terminal');
  assert.equal(selected[1].inputs[0].text, '外部二次追问');
  assert.equal(selected[1].conclusion, '外部二次回复');
});

test('parked Codex session detects external writer lock (non-resume argv), syncs external rollout turns without handedOffAt, and recovers cleanly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-external-takeover-'));
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init');
  git(source, 'config', 'user.email', 'probe@example.invalid');
  git(source, 'config', 'user.name', 'Codex probe');
  writeFileSync(join(source, 'README.md'), 'original\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'fixture');

  const home = join(root, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 1 }],
    agents: [{ id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'] }],
  }, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const local = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir: join(root, 'worktrees'),
    codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')],
    env: { HOME: home, CODEX_HOME: codexHome },
    resumeViewCacheTtlMs: 30,
  });
  const item = store.createWorkItem({
    projectId: 'p',
    template: 'session',
    title: '外部 Codex 接管',
    goal: '第一轮由驾驶舱发起',
    requestedAgents: { develop: 'codex' },
  });
  const stageId = store.listStageTasks(item.id)[0].id;
  const scheduler = new TaskScheduler(store, local, config.projects, {
    owner: 'codex-ext-core',
    agents,
    leaseMs: 30_000,
    pollIntervalMs: 20,
    globalConcurrency: 1,
  });
  const stage = () => store.getStageTask(stageId);
  let holder;
  t.after(async () => {
    await holder?.release().catch(() => {});
    await scheduler.stop();
    await local.ensureStopped(stage()).catch(() => {});
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  // 1. Complete Turn 1 in Armil, then idle-park (no explicit escape / handedOffAt!)
  scheduler.start();
  await until(() => local.session(stage()).state === 'review', 8000, 'round 1 review');
  const beforePark = local.session(stage());
  assert.ok(beforePark.sessionId, 'Codex threadId should be captured');
  await local.parkSession(stage(), { reason: 'idle' });
  await until(() => stage().status === 'needs_attention', 5000, 'stage parked');
  const parkedView = local.session(stage());
  assert.equal(parkedView.handoff, undefined, 'parked session must not have explicit handoff');
  assert.ok(parkedView.hibernated, 'parked session should show hibernated');

  // 2. Stale 0-byte lock file with no open FD must NOT trigger false-positive elsewhere
  const lockPath = codexThreadLockPath(codexHome, beforePark.sessionId);
  mkdirSync(join(lockPath, '..'), { recursive: true });
  writeFileSync(lockPath, '');
  assert.equal(await local.refreshExternalCodexLock(stage()), false);
  const staleView = local.session(stage());
  assert.notEqual(staleView.state, 'elsewhere', 'stale closed lock file must not trigger elsewhere');
  assert.equal((await local.resumeState(stage())).available, true);

  // 3. External process acquires an open writable FD on thread-writer-locks/<id>.lock (no `resume` in argv)
  holder = await holdLockFd(lockPath);
  assert.equal(await local.refreshExternalCodexLock(stage()), true, 'external writer lock must be detected');

  const extView = local.session(stage());
  assert.equal(extView.state, 'elsewhere');
  assert.equal(extView.handoff?.source, 'external');
  assert.equal(extView.hibernated, undefined);
  assert.equal(extView.canAccept, false);
  assert.equal(extView.model?.switchable, false);
  assert.equal(extView.resume?.available, false);
  assert.equal(extView.resume?.reason, CODEX_EXTERNAL_LOCK_REASON);

  const sidebarCached = local.sessionSidebarSummary(stage());
  assert.equal(sidebarCached.state, 'elsewhere');
  assert.equal(sidebarCached.handoff?.source, 'external');

  // Cold sidebar path (fresh executor with empty sessionCache) also projects external takeover as elsewhere
  const coldLocal = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir: join(root, 'worktrees'),
    env: { HOME: home, CODEX_HOME: codexHome },
    resumeViewCacheTtlMs: 30,
  });
  assert.equal(await coldLocal.refreshExternalCodexLock(stage()), true);
  const sidebarCold = coldLocal.sessionSidebarSummary(stage());
  assert.equal(sidebarCold.state, 'elsewhere');
  assert.equal(sidebarCold.handoff?.source, 'external');

  const inventory = local.inventoryProcesses(store, config.projects);
  assert.equal(inventory.summary.elsewhere, 1);
  assert.equal(inventory.items[0].state, 'elsewhere');

  assert.equal(local.hasExternalProcessForStage(stage()), true);
  const readmeView = local.file(stage(), 'README.md');
  assert.equal(readmeView.writable, false);
  assert.equal(readmeView.readOnlyReason, 'elsewhere');
  assert.throws(
    () => local.queueWakeupInput(stage(), '不应强行唤醒', 'admin', 'codex'),
    /外部 Codex/,
    'wakeup input must be rejected while external Codex holds the lock',
  );

  // 4. External Codex writes Turn 2 to rollout-*.jsonl while parked (NO handedOffAt!)
  const codexStatePath = join(config.dataDir, 'control', `${stageId}-a1`, 'codex.json');
  const rolloutPath = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(codexStatePath, 'utf8'))).sessionPath;
  assert.ok(rolloutPath, 'rollout sessionPath must be recorded in codex.json');
  await new Promise(resolve => setTimeout(resolve, 20));
  const extStart = new Date().toISOString();
  const extEnd = new Date(Date.now() + 10).toISOString();
  appendFileSync(rolloutPath, jsonl([
    { timestamp: extStart, type: 'event_msg', payload: { type: 'task_started', turn_id: 'ext-turn-2' } },
    { timestamp: extStart, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '在本地 Codex 里追加的问题' }] } } },
    { timestamp: extEnd, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '在本地 Codex 里给出的回答\n状态：完成' } },
  ]));
  await new Promise(resolve => setTimeout(resolve, 30));

  const syncedWhileHeld = local.session(stage());
  assert.equal(syncedWhileHeld.state, 'elsewhere');
  assert.equal(syncedWhileHeld.rounds.length, 2, 'external rollout turn must sync even without handedOffAt');
  assert.deepEqual(syncedWhileHeld.rounds.map(r => r.source ?? 'cockpit'), ['cockpit', 'terminal']);
  assert.equal(syncedWhileHeld.rounds[1].inputs[0].text, '在本地 Codex 里追加的问题');
  assert.equal(syncedWhileHeld.rounds[1].conclusion, '在本地 Codex 里给出的回答');

  // 5. External Codex closes (leaving 0-byte .lock file behind) -> state recovers & external turn stays synced
  await holder.release();
  holder = undefined;
  assert.equal(await local.refreshExternalCodexLock(stage()), false);
  const afterRelease = local.session(stage());
  assert.notEqual(afterRelease.state, 'elsewhere');
  assert.equal(afterRelease.handoff, undefined);
  assert.equal(afterRelease.resume?.available, true);
  assert.equal(afterRelease.rounds.length, 2, 'external rollout turn stays visible after external writer exits');

  // 5b. The log is compressed by retention and later cores read the attempt from the replay segment cache.
  // The cached segment must still know which turns are Armil's own, or they show up again as external ones.
  const log = stageLogPath(config.dataDir, stageId, 1);
  const rawLog = readFileSync(log);
  writeFileSync(`${log}.gz`, gzipSync(rawLog));
  rmSync(log);
  const replayCacheDir = join(root, 'segments');
  const archivedCore = () => new LocalStageExecutor({
    dataDir: config.dataDir, replayCacheDir, worktreeDir: join(root, 'worktrees'), env: { HOME: home, CODEX_HOME: codexHome },
  });
  // Without lastTurnEndedAt the window opens at an earlier boundary and covers Armil's own turn, so only turn ids tell them apart.
  const recordPath = join(config.dataDir, 'control', `${stageId}-a1`, 'local.json');
  const savedRecord = readFileSync(recordPath, 'utf8');
  const { lastTurnEndedAt: _ended, ...interrupted } = JSON.parse(savedRecord);
  writeFileSync(recordPath, JSON.stringify(interrupted));
  const receiptPath = join(config.dataDir, 'control', `${stageId}-a1`, 'receipts', 'state.json');
  const savedReceipt = readFileSync(receiptPath, 'utf8');
  const { exitedAt: _exited, ...receipt } = JSON.parse(savedReceipt);
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, exitedAt: interrupted.startedAt }));
  const texts = view => view.rounds.map(r => r.inputs[0]?.text);
  const parsed = archivedCore();
  assert.deepEqual(texts(parsed.session(stage())), ['第一轮由驾驶舱发起', '在本地 Codex 里追加的问题']);
  await parsed.replaySegments.drain();
  assert.equal(readdirSync(replayCacheDir).length, 1, 'the archived attempt is stored as a segment');
  assert.deepEqual(texts(archivedCore().session(stage())), ['第一轮由驾驶舱发起', '在本地 Codex 里追加的问题'],
    'a core reading the segment must not repeat its own turn as an external one');
  writeFileSync(recordPath, savedRecord);
  writeFileSync(receiptPath, savedReceipt);
  writeFileSync(log, rawLog);
  rmSync(`${log}.gz`);

  // 6. Armil resumes the thread and completes Turn 3 -> [Armil 1, External 2, Armil 3] with zero duplicates
  await scheduler.controlWorkItem(item.id, 'resume', { stageId, attempt: 1 }, 'admin');
  await until(() => stage().attempts === 2 && stage().status === 'claimed', 8000, 'attempt 2 claimed');
  await until(async () => (await local.liveState(stage())).available, 8000, 'attempt 2 live');
  await local.sendInput(stage(), '回到驾驶舱继续第三轮', 'admin');
  await until(() => local.session(stage()).rounds.length === 3 && local.session(stage()).state === 'review', 8000, 'round 3 review');

  const finalSession = local.session(stage());
  assert.deepEqual(finalSession.rounds.map(r => r.source ?? 'cockpit'), ['cockpit', 'terminal', 'cockpit']);
  assert.equal(finalSession.rounds[0].inputs[0].text, '第一轮由驾驶舱发起');
  assert.equal(finalSession.rounds[1].inputs[0].text, '在本地 Codex 里追加的问题');
  assert.equal(finalSession.rounds[1].conclusion, '在本地 Codex 里给出的回答');
  assert.equal(finalSession.rounds[2].inputs[0].text, '回到驾驶舱继续第三轮');
});

test('SSE session stream pushes live external Codex takeover and rollout turns for a parked session', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-ext-sse-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'repo');
  const codexHome = join(root, '.codex');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(join(codexHome, 'sessions', '2026', '12', '30'), { recursive: true });

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir: join(root, 'worktrees'),
    env: { CODEX_HOME: codexHome },
    resumeViewCacheTtlMs: 40,
  });

  const project = { id: 'p1', name: 'Demo', workspaceDir, maxConcurrency: 2 };
  const agent = { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p1'] };
  const item = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 'SSE 外部同步验证',
    goal: '首轮提示',
    requestedAgents: { develop: 'codex' },
  });
  const stage = store.listStageTasks(item.id)[0];
  const claimed = store.claimStage(stage.id, 'owner', 30_000, 'codex');
  assert.ok(claimed);

  const threadId = 'th-ext-sse-1';
  const t1Start = '2026-12-30T10:00:00.000Z';
  const t1End = '2026-12-30T10:00:05.000Z';
  const rolloutPath = join(codexHome, 'sessions', '2026', '12', '30', `rollout-2026-12-30-${threadId}.jsonl`);
  writeFileSync(rolloutPath, jsonl([
    { timestamp: t1Start, type: 'session_meta', payload: { id: threadId, cwd: workspaceDir } },
    { timestamp: t1Start, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: t1Start, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '首轮提示' }] } } },
    { timestamp: t1End, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '首轮完成\n状态：完成' } },
  ]));

  const dir = join(dataDir, 'control', `${claimed.id}-a${claimed.attempts}`);
  const logPath = stageLogPath(dataDir, claimed.id, claimed.attempts);
  mkdirSync(join(dataDir, 'logs', claimed.id), { recursive: true });
  const inbox = new AttemptInbox(dir);
  writeFileSync(join(dir, 'local.json'), JSON.stringify({
    engine: 'codex',
    protocol: 'codex-rpc',
    controlDir: dir,
    sessionId: threadId,
    worktree: workspaceDir,
    isGitRepo: false,
    workspaceMode: 'local',
    permissionMode: 'auto',
    startedAt: t1Start,
    lastTurnEndedAt: t1End,
    parkedAt: '2026-12-30T10:00:10.000Z',
    parkedReason: 'idle',
    agentId: 'codex',
  }));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify({
    threadId,
    sessionPath: rolloutPath,
    acquiredAt: t1Start,
    settledStartSeq: 0,
  }));
  writeFileSync(join(dir, 'receipts', 'state.json'), JSON.stringify({ exitedAt: '2026-12-30T10:00:10.000Z', exitCode: 0 }));
  const seq1 = inbox.send(id => JSON.stringify({ id, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: '首轮提示' }] } }), {
    text: '首轮提示', kind: 'prompt', method: 'turn/start',
  });
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq1 }));
  writeFileSync(logPath, jsonl([
    { id: seq1, result: { turn: { id: 'turn-1' } } },
    { method: 'turn/started', params: { turn: { id: 'turn-1' } } },
    { method: 'item/completed', params: { turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', text: '首轮完成\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed', durationMs: 120 } } },
  ]));
  store.markNeedsAttention(claimed.id, 'owner', '空闲休眠');

  const server = createTaskCenterServer({
    store,
    tokens,
    projects: [project],
    cockpit: { projectId: 'p1', projectIds: ['p1'], agents: [agent], executor: local },
    heartbeatMs: 60_000,
    tokenCheckMs: 50,
    sessionStreamThrottleMs: 15,
    externalSessionPollMs: 60,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const abort = new AbortController();
  let holder;
  t.after(async () => {
    abort.abort();
    await holder?.release().catch(() => {});
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Open SSE stream on parked session
  const streamRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${claimed.id}/stream`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal: abort.signal,
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.getReader();
  const parser = new SseParser();
  const decoder = new TextDecoder();

  const initialFrames = await readSseUntil(reader, parser, decoder, frames => frames.some(f => f.event === 'session.snapshot'));
  const initialItem = CockpitSessionItemSchema.parse(initialFrames[0].json.item);
  assert.notEqual(initialItem.session.state, 'elsewhere');
  assert.equal(initialItem.session.rounds.length, 1);

  // 2. External Codex acquires lock AND appends a turn -> SSE pushes snapshot automatically without manual notify!
  const lockPath = codexThreadLockPath(codexHome, threadId);
  holder = await holdLockFd(lockPath);
  appendFileSync(rolloutPath, jsonl([
    { timestamp: '2026-12-30T10:01:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ext-sse' } },
    { timestamp: '2026-12-30T10:01:00.500Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '外部实时追问' }] } } },
    { timestamp: '2026-12-30T10:01:02.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '外部实时回答' } },
  ]));

  const takeoverFrames = await readSseUntil(
    reader,
    parser,
    decoder,
    frames => frames.some(f => f.event === 'session.snapshot'
      && f.json.item.session.state === 'elsewhere'
      && f.json.item.session.rounds.length === 2),
    4000,
  );
  const takeoverSnap = takeoverFrames.findLast(f => f.event === 'session.snapshot'
    && f.json.item.session.state === 'elsewhere'
    && f.json.item.session.rounds.length === 2);
  assert.ok(takeoverSnap, `expected live SSE takeover + rollout snapshot, got: ${JSON.stringify(takeoverFrames.map(f => ({ event: f.event, state: f.json.item?.session?.state, rounds: f.json.item?.session?.rounds?.length })))}`);
  const validatedTakeover = CockpitSessionItemSchema.parse(takeoverSnap.json.item);
  assert.equal(validatedTakeover.session.handoff?.source, 'external');
  assert.equal(validatedTakeover.session.resume?.available, false);
  assert.equal(validatedTakeover.session.rounds[1].source, 'terminal');
  assert.equal(validatedTakeover.session.rounds[1].inputs[0].text, '外部实时追问');
  assert.equal(validatedTakeover.session.rounds[1].conclusion, '外部实时回答');

  // Direct GET /api/v1/cockpit/sessions/:id also reflects external takeover and synced rounds
  const singleRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${claimed.id}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(singleRes.status, 200);
  const singleItem = CockpitSessionItemSchema.parse(await singleRes.json());
  assert.equal(singleItem.session.state, 'elsewhere');
  assert.equal(singleItem.session.handoff?.source, 'external');
  assert.equal(singleItem.session.rounds.length, 2);

  // 3. External Codex releases lock -> SSE automatically clears elsewhere state while keeping synced turn
  await holder.release();
  holder = undefined;
  const releasedFrames = await readSseUntil(
    reader,
    parser,
    decoder,
    frames => frames.some(f => f.event === 'session.snapshot'
      && f.json.item.session.state !== 'elsewhere'
      && f.json.item.session.resume?.available === true),
    4000,
  );
  const releasedSnap = releasedFrames.findLast(f => f.event === 'session.snapshot' && f.json.item.session.state !== 'elsewhere');
  assert.ok(releasedSnap, `expected SSE release snapshot, got: ${JSON.stringify(releasedFrames.map(f => ({ event: f.event, state: f.json.item?.session?.state, resume: f.json.item?.session?.resume })))}`);
  assert.equal(releasedSnap.json.item.session.handoff, undefined);
  assert.equal(releasedSnap.json.item.session.rounds.length, 2);
});
