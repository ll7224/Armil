import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';

import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { SessionSchema } from '../src/task-center/api-contract.ts';
import { createClaudeReplayParser, parseClaudeProjectRounds, parseSessionRounds, selectSingleRequestMetric } from '../src/task-center/session.ts';
import { parseCodexRolloutRounds, parseCodexSessionRounds } from '../src/task-center/codex-session.ts';
import { parseAgySessionRounds, parseAgyTranscriptRounds, parseAgyTranscriptTurnMetrics } from '../src/task-center/agy-live.ts';
import { formatTokenSpeed, latestSessionTokenSpeed, roundTokenSpeed } from '../desktop/src/cockpit.ts';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function until(predicate, timeoutMs = 10_000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('default local config enables unified process governance defaults across engines', () => {
  const cfg = parseTaskCenterConfig({
    executor: 'local',
    projects: [{ id: 'p', name: 'P', workspaceDir: '/tmp', baseRef: 'HEAD' }],
    agents: [{ id: 'agy', role: 'agy', engine: 'agy', provider: 'google', model: 'default', capabilities: ['develop'], maxConcurrency: 2 }],
  }, '/tmp');
  assert.equal(cfg.local.idleTimeoutMs, 30 * 60_000);
  assert.equal(cfg.local.agyIdleTimeoutMs, undefined);
  assert.equal(cfg.local.maxIdleHotProcesses, 3);
  assert.equal(cfg.local.autoRetireOutdatedCodex, true);
});

test('Claude, Codex, and agy parsers extract outputTokens and model outputDurationMs accurately', () => {
  // 1) Claude stream-json: deduplicates repeated message IDs, adopts result.usage.output_tokens + duration_api_ms
  const claudeEntries = [{ seq: 1, kind: 'prompt', text: '分析', at: '2026-11-30T10:00:00.000Z', delivered: true }];
  const claudeLines = [
    JSON.stringify({ type: 'user', message: { content: '分析' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 120 }, content: [{ type: 'text', text: '先读文件' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 180 }, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm2', usage: { input_tokens: 200, output_tokens: 320 }, content: [{ type: 'text', text: '结论\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', result: '结论\n状态：完成', duration_ms: 15000, duration_api_ms: 6250, usage: { input_tokens: 300, output_tokens: 500 } }),
  ];
  const claudeInc = createClaudeReplayParser();
  claudeInc.feedLines(claudeLines.slice(0, 3), claudeEntries, 1);
  assert.equal(claudeInc.tailRounds(claudeEntries, 1)[0].outputTokens, 180, 'live running Claude round exposes deduplicated outputTokens');
  const claudeClone = claudeInc.clone();
  claudeClone.feedLines(claudeLines.slice(3), claudeEntries, 1);
  const claudeDone = claudeClone.stableRounds[0];
  assert.equal(claudeDone.outputTokens, 500);
  assert.equal(claudeDone.durationMs, 15000);
  assert.equal(claudeDone.outputDurationMs, 6250);

  const claudeFull = parseSessionRounds(claudeLines.join('\n'), claudeEntries, 1);
  assert.equal(claudeFull.rounds[0].outputTokens, 500);
  assert.equal(claudeFull.rounds[0].outputDurationMs, 6250);

  const claudeProject = parseClaudeProjectRounds([
    JSON.stringify({ type: 'user', sessionId: 's1', timestamp: '2026-11-30T10:00:00.000Z', message: { content: '你好' } }),
    JSON.stringify({ type: 'assistant', sessionId: 's1', timestamp: '2026-11-30T10:00:05.000Z', message: { id: 'p1', usage: { output_tokens: 250 }, content: [{ type: 'text', text: '好了\n状态：完成' }] } }),
  ].join('\n'), 's1');
  assert.equal(claudeProject[0].outputTokens, 250);
  assert.equal(claudeProject[0].durationMs, 5000);

  // 2) Codex app-server: handles resumed thread totals (subtracting prior baseline) and multi-step turns
  const codexEntries = [
    { seq: 1, method: 'turn/start', text: '第一轮', at: '2026-11-30T10:00:00.000Z', delivered: true },
    { seq: 2, method: 'turn/start', text: '第二轮', at: '2026-11-30T10:01:00.000Z', delivered: true },
  ];
  const codexLog = [
    JSON.stringify({ id: 1, result: { turn: { id: 't1' } } }),
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 't1' } } }),
    JSON.stringify({ method: 'thread/tokenUsage/updated', params: { turnId: 't1', tokenUsage: { last: { outputTokens: 400 }, total: { outputTokens: 6400 } } } }),
    JSON.stringify({ method: 'thread/tokenUsage/updated', params: { turnId: 't1', tokenUsage: { last: { outputTokens: 300 }, total: { outputTokens: 6700 } } } }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed', durationMs: 7000 } } }),
    JSON.stringify({ id: 2, result: { turn: { id: 't2' } } }),
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 't2' } } }),
    JSON.stringify({ method: 'thread/tokenUsage/updated', params: { turnId: 't2', tokenUsage: { last: { outputTokens: 250 }, total: { outputTokens: 6950 } } } }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't2', status: 'completed', durationMs: 5000 } } }),
  ].join('\n');
  const codexParsed = parseCodexSessionRounds(codexLog, codexEntries, 2);
  assert.equal(codexParsed.rounds[0].outputTokens, 700, 'turn 1 subtracts resumed thread baseline (6400 - 400 = 6000)');
  assert.equal(codexParsed.rounds[0].durationMs, 7000);
  assert.equal(codexParsed.rounds[1].outputTokens, 250, 'turn 2 subtracts turn 1 final total (6700)');
  assert.equal(codexParsed.rounds[1].durationMs, 5000);

  // 3) agy ACP result.usage + transcript_full.jsonl multi-step metrics excluding tool waits
  const agyEntries = [{
    seq: 3, kind: 'prompt', method: 'session/prompt', text: '实现', at: '2026-11-30T10:00:00.000Z', delivered: true,
    line: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's-agy', prompt: [{ type: 'text', text: '实现' }] } }),
  }];
  const agyParsed = parseAgySessionRounds([
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-agy', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '搞定\n状态：完成' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn', durationMs: 4000, usage: { inputTokens: 1000, outputTokens: 320 } } }),
  ].join('\n'), agyEntries, 3);
  assert.equal(agyParsed.rounds[0].outputTokens, 320);
  assert.equal(agyParsed.rounds[0].durationMs, 4000);

  const agyTranscript = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-30T10:00:00Z', content: '<USER_REQUEST>跑测试</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:00:00Z', output_tokens: 600, tool_calls: [{ id: 'c1', name: 'run_command' }] }),
    // Model spent 10s (10:00:00 -> 10:00:10), then tool ran for 30s (10:00:10 -> 10:00:40)
    JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-11-30T10:00:10Z', content: 'tests pass' }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:00:40Z', output_tokens: 400, content: '全部通过\n状态：完成' }),
  ].join('\n');
  const metrics = parseAgyTranscriptTurnMetrics(agyTranscript);
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].outputTokens, 1000);
  assert.equal(metrics[0].completedPlannerMs, 10_000, 'excludes 30s tool execution wait');
  assert.equal(metrics[0].lastOpenPlannerStartMs, Date.parse('2026-11-30T10:00:40Z'));
  assert.equal(metrics[0].plannerCount, 2);

  const agyTermRounds = parseAgyTranscriptRounds(agyTranscript);
  assert.equal(agyTermRounds[0].outputTokens, 1000);
  assert.equal(agyTermRounds[0].outputDurationMs, 10_000);

  // 4) API contract + desktop pure formatters
  const validated = SessionSchema.parse({
    stageId: 's1', attempt: 1, state: 'review', permissionMode: 'auto', canAccept: true, pendingInputs: [], approvals: [],
    rounds: [{ number: 1, inputs: [], steps: [], state: 'review', durationMs: 15000, outputTokens: 500, outputDurationMs: 6250 }],
  });
  assert.equal(validated.rounds[0].outputTokens, 500);
  assert.equal(validated.rounds[0].outputDurationMs, 6250);

  assert.equal(formatTokenSpeed(142.6), '143 tok/s');
  assert.equal(formatTokenSpeed(68.54), '68.5 tok/s');
  assert.equal(formatTokenSpeed(42.0), '42 tok/s');
  assert.equal(formatTokenSpeed(8.42), '8.4 tok/s');
  assert.equal(formatTokenSpeed(0), '');

  const settledSpeed = roundTokenSpeed({ state: 'review', inputs: [], durationMs: 15000, outputTokens: 500, outputDurationMs: 6250 });
  assert.equal(settledSpeed?.label, '80 tok/s');
  assert.match(settledSpeed?.tooltip ?? '', /输出 500 tokens/);
  assert.match(settledSpeed?.tooltip ?? '', /模型耗时 6\.3s/);
  assert.match(settledSpeed?.tooltip ?? '', /总耗时 15s/);

  const liveSpeed = roundTokenSpeed({
    state: 'running',
    inputs: [{ seq: 1, text: 'hi', at: '2026-11-30T10:00:00.000Z', delivered: true }],
    outputTokens: 300,
  }, Date.parse('2026-11-30T10:00:06.000Z'));
  assert.equal(liveSpeed?.label, '50 tok/s');
  assert.equal(liveSpeed?.live, true);

  const latest = latestSessionTokenSpeed([
    { number: 1, inputs: [], steps: [], state: 'review', durationMs: 5000, outputTokens: 200 },
    { number: 2, inputs: [], steps: [], state: 'running' },
  ]);
  assert.equal(latest?.label, '40 tok/s', 'falls back to most recent round with token speed data');
});

test('unarchived interrupted Claude session wakes transparently on /input while archived session rejects with 409', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-wake-claude-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const claudeHome = join(root, 'claude-home');
  mkdirSync(repo, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'p', name: 'Test', workspaceDir: repo, baseRef: 'HEAD', maxConcurrency: 4 }],
    agents: [{
      id: 'claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic',
      model: 'default', capabilities: ['develop'], maxConcurrency: 4, projects: ['p'],
    }],
  }, root);
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const fixture = resolve('tests/fixtures/cockpit-cli.cjs');
  const local = new LocalStageExecutor({
    dataDir: config.dataDir, worktreeDir,
    command: [process.execPath, fixture],
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, COCKPIT_EXIT_AFTER_FIRST_TURN: '1', COCKPIT_FIXTURE_DELAY_MS: '60' },
  });
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const scheduler = new TaskScheduler(store, local, config.projects, {
    owner: 'test-core', agents, leaseMs: 30_000, pollIntervalMs: 30, globalConcurrency: 4,
  });
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({
    store, tokens, projects: config.projects, ledger: new UsageLedger(db),
    controls: scheduler, liveInput: local,
    cockpit: { executor: local, projectId: 'p', agents: config.agents },
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = server.address().port;
  const api = async (path, init = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) {
      for (const st of store.listStageTasks(wi.id)) await local.ensureStopped(st).catch(() => {});
    }
    server.closeAllConnections();
    await new Promise(resolveClose => server.close(() => resolveClose()));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  scheduler.start();
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '中断自动续接', goal: '第一轮', requestedAgents: { develop: 'claude' } });
  const stageId = store.listStageTasks(item.id)[0].id;

  // Attempt 1 exits right after round 1 -> interrupted (NOT hibernated!), but resume.available = true
  await until(() => {
    const st = store.getStageTask(stageId);
    const s = local.session(st);
    return st.status === 'needs_attention' && s.state === 'interrupted' && s.resume?.available === true;
  }, 10_000, 'interrupted resumable session');

  assert.equal(local.isParked(store.getStageTask(stageId)), false, 'not parked/hibernated');
  assert.equal(local.canWakeResume(store.getStageTask(stageId)), true, 'eligible for transparent wake-on-reply');

  // Sending directly to /input wakes attempt 2 and delivers the second message seamlessly!
  const wakeRes = await api(`/api/v1/stages/${stageId}/input`, { method: 'POST', body: JSON.stringify({ body: '中断后直接续接第二轮' }) });
  assert.equal(wakeRes.status, 202);

  await until(() => {
    const st = store.getStageTask(stageId);
    const s = local.session(st);
    return st.attempts === 2 && s.rounds.length >= 2 && s.rounds[1].state === 'review';
  }, 10_000, 'round 2 completed after transparent resume');
  const afterWake = local.session(store.getStageTask(stageId));
  assert.equal(afterWake.rounds[1].inputs[0].text, '中断后直接续接第二轮');

  // Explicitly archiving locks the session so /input returns 409
  const archRes = await api(`/api/v1/cockpit/sessions/${item.id}/archive`, { method: 'POST', body: JSON.stringify({ archived: true }) });
  assert.equal(archRes.status, 200);
  const blockedRes = await api(`/api/v1/stages/${stageId}/input`, { method: 'POST', body: JSON.stringify({ body: '归档后不能发' }) });
  assert.equal(blockedRes.status, 409);
});

test('cockpit DOM: removes static footer notices, shows tok/s per round and in composer, and keeps resumable interrupted composer usable', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://cockpit-speed.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });

  const at = '2026-11-30T10:00:00.000Z';
  const requests = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'bypassPermissions', defaultModel: 'gpt-5.4' },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-speed', projectId: 'p', title: '速度与干净底部', goal: '测试', template: 'session', status: 'running', requestedAgents: { develop: 'codex' }, createdAt: at, updatedAt: at },
        stage: { id: 's-speed', workItemId: 'w-speed', stageKey: 'session', agentId: 'codex', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-speed', attempt: 1, state: 'review', permissionMode: 'bypassPermissions',
          model: { requested: 'default', value: 'gpt-5.4', source: 'codex', switchable: true, appliesNextTurn: true },
          canAccept: true, approvals: [], pendingInputs: [],
          rounds: [
            { number: 1, inputs: [{ seq: 1, text: '生成代码', at, delivered: true }], steps: [], state: 'review', conclusion: '已完成', durationMs: 12000, outputTokens: 822, outputDurationMs: 12000 },
          ],
        },
      },
      {
        workItem: { id: 'w-int-resume', projectId: 'p', title: '空闲中断但可续接', goal: '排查', template: 'session', status: 'needs_attention', requestedAgents: { develop: 'codex' }, createdAt: at, updatedAt: at },
        stage: { id: 's-int-resume', workItemId: 'w-int-resume', stageKey: 'session', agentId: 'codex', status: 'needs_attention', attempts: 1, attentionReason: '本机会话进程已中断', updatedAt: at },
        session: {
          stageId: 's-int-resume', attempt: 1, state: 'interrupted', permissionMode: 'auto',
          canAccept: false, approvals: [], pendingInputs: [],
          resume: { available: true },
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '排查', at, delivered: true }], steps: [], state: 'review', conclusion: '初步结论', durationMs: 5000, outputTokens: 250 }],
        },
      },
      {
        workItem: { id: 'w-archived', projectId: 'p', title: '用户主动归档', goal: '结束', template: 'session', status: 'needs_attention', archivedAt: at, requestedAgents: { develop: 'codex' }, createdAt: at, updatedAt: at },
        stage: { id: 's-archived', workItemId: 'w-archived', stageKey: 'session', agentId: 'codex', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-archived', attempt: 1, state: 'interrupted', permissionMode: 'auto',
          canAccept: false, approvals: [], pendingInputs: [],
          resume: { available: true },
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '结束', at, delivered: true }], steps: [], state: 'review', conclusion: '已结束', durationMs: 4000 }],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'codex', skills: [], commands: [], catalogVersion: '1' });
    if (path.endsWith('/input')) { requests.push({ path, input: JSON.parse(options.body) }); return Response.json({ seq: 0 }, { status: 202 }); }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-speed.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 80, minRetryMs: 20, maxRetryMs: 80 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  await app.start();
  await until(() => document.querySelector('[data-session-new]'));
  // New session: no local isolation note
  assert.equal(document.querySelector('.cockpit-local-note'), null);
  assert.doesNotMatch(document.body.textContent, /本机执行没有容器隔离/);

  // Existing active Codex bypass session: no static footer notes, shows tok/s in round and composer
  document.querySelector('button[data-session="w-speed"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-speed');
  assert.equal(document.querySelector('.session-bypass-note'), null);
  assert.doesNotMatch(document.querySelector('[data-session-compose-hints]').textContent, /全量放开|Codex 权限|当前 gpt-5\.4/);
  assert.equal(document.querySelector('.session-compose-foot').hidden, true, 'empty compose foot stays cleanly hidden');
  const roundSpeed = document.querySelector('[data-turn="1"] [data-round-speed]');
  assert.ok(roundSpeed);
  assert.match(roundSpeed.textContent, /68\.5 tok\/s/);
  const composerSpeed = document.querySelector('[data-session-speed]');
  assert.equal(composerSpeed.hidden, false);
  assert.equal(composerSpeed.textContent, '68.5 tok/s');

  // Unarchived interrupted resumable session: composer stays enabled and submits directly to /input
  document.querySelector('button[data-session="w-int-resume"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-int-resume');
  const input = document.querySelector('[name="input"]');
  assert.equal(input.disabled, false, 'resumable interrupted session keeps composer usable');
  input.value = '直接发消息继续';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const primary = document.querySelector('[data-session-primary]');
  assert.equal(primary.disabled, false);
  document.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => requests.some(r => r.path === '/api/v1/stages/s-int-resume/input'));
  assert.equal(requests[0].input.body, '直接发消息继续');

  // User-archived session: composer IS disabled (only archiving locks it)
  const drawer = document.querySelector('[data-ended-drawer] summary');
  if (drawer) drawer.click();
  await until(() => document.querySelector('button[data-session="w-archived"]'));
  document.querySelector('button[data-session="w-archived"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-archived');
  assert.equal(document.querySelector('[name="input"]').disabled, true, 'archived session disables composer');
  assert.equal(document.querySelector('[data-session-speed]').hidden, true, 'hides speed readout when no outputTokens');
});

test('single-request tok/s selection filters micro tool calls and extracts per-request speed across all 3 engines', () => {
  // 1) selectSingleRequestMetric skips < 50 tokens or < 300ms, falls back when all are short
  assert.deepEqual(selectSingleRequestMetric([
    { outputTokens: 800, durationMs: 10_000 },
    { outputTokens: 24, durationMs: 1200 },
  ]), { outputTokens: 800, durationMs: 10_000 }, 'skips <50 token micro tool call and keeps last valid request');

  assert.deepEqual(selectSingleRequestMetric([
    { outputTokens: 800, durationMs: 10_000 },
    { outputTokens: 360, durationMs: 4000 },
  ]), { outputTokens: 360, durationMs: 4000 }, 'picks latest valid request');

  assert.deepEqual(selectSingleRequestMetric([
    { outputTokens: 30, durationMs: 600 },
  ]), { outputTokens: 30, durationMs: 600 }, 'falls back to short request when no request meets 50-token threshold');

  // 2) roundTokenSpeed prioritizes single-request speed over diluted whole-round average
  const reqSpeed = roundTokenSpeed({
    state: 'review',
    inputs: [],
    durationMs: 60_000,
    outputTokens: 1200,
    outputDurationMs: 30_000,
    lastRequestOutputTokens: 450,
    lastRequestDurationMs: 5000,
  });
  assert.equal(reqSpeed?.label, '90 tok/s');
  assert.match(reqSpeed?.tooltip ?? '', /单次请求：输出 450 tokens · 耗时 5\.0s/);
  assert.match(reqSpeed?.tooltip ?? '', /本轮累计输出 1\.2k tokens/);

  // 3) Claude project JSONL extracts per-request speed excluding tool wait
  const claudeMulti = parseClaudeProjectRounds([
    JSON.stringify({ type: 'user', sessionId: 's2', timestamp: '2026-11-30T10:00:00.000Z', message: { content: '排查' } }),
    JSON.stringify({ type: 'assistant', sessionId: 's2', timestamp: '2026-11-30T10:00:04.000Z', message: { id: 'm1', usage: { output_tokens: 200 }, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
    // Tool runs 30 seconds (10:00:04 -> 10:00:34)
    JSON.stringify({ type: 'user', sessionId: 's2', timestamp: '2026-11-30T10:00:34.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    // Second LLM request takes 5s for 400 tokens -> 80 tok/s
    JSON.stringify({ type: 'assistant', sessionId: 's2', timestamp: '2026-11-30T10:00:39.000Z', message: { id: 'm2', usage: { output_tokens: 400 }, content: [{ type: 'text', text: '完成\n状态：完成' }] } }),
  ].join('\n'), 's2');
  assert.equal(claudeMulti[0].lastRequestOutputTokens, 400);
  assert.equal(claudeMulti[0].lastRequestDurationMs, 5000);

  // 4) Codex rollout extracts single-request speed excluding 40s tool execution
  const codexRollout = parseCodexRolloutRounds([
    JSON.stringify({ timestamp: '2026-11-30T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
    JSON.stringify({ timestamp: '2026-11-30T10:00:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: '跑测试' } }),
    JSON.stringify({ timestamp: '2026-11-30T10:00:05.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last: { output_tokens: 300 }, total: { output_tokens: 300 } } } }),
    JSON.stringify({ timestamp: '2026-11-30T10:00:05.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' } }),
    // 40s tool execution
    JSON.stringify({ timestamp: '2026-11-30T10:00:45.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' } }),
    // Next request: 600 tokens in 6s -> 100 tok/s
    JSON.stringify({ timestamp: '2026-11-30T10:00:51.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last: { output_tokens: 600 }, total: { output_tokens: 900 } } } }),
    JSON.stringify({ timestamp: '2026-11-30T10:00:51.000Z', type: 'event_msg', payload: { type: 'task_complete', status: 'completed', last_agent_message: '完成\n状态：完成' } }),
  ].join('\n'));
  assert.equal(codexRollout[0].lastRequestOutputTokens, 600);
  assert.equal(codexRollout[0].lastRequestDurationMs, 6000);

  // 5) agy transcript captures individual PLANNER_RESPONSE requests and skips short tail tool call
  const agyLog = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-30T10:00:00Z', content: '<USER_REQUEST>检查</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:00:00Z', output_tokens: 900, tool_calls: [{ id: 'c1', name: 'read_file' }] }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-11-30T10:00:10Z', content: 'file content' }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:00:35Z', output_tokens: 30, tool_calls: [{ id: 'c2', name: 'read_file' }] }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', created_at: '2026-11-30T10:00:37Z', content: 'ok' }),
  ].join('\n');
  const agyTurns = parseAgyTranscriptTurnMetrics(agyLog);
  assert.equal(agyTurns[0].requests.length, 2);
  assert.equal(agyTurns[0].requests[0].outputTokens, 900);
  assert.equal(agyTurns[0].requests[0].endMs - agyTurns[0].requests[0].startMs, 10_000);
  const agyRounds = parseAgyTranscriptRounds(agyLog);
  assert.equal(agyRounds[0].lastRequestOutputTokens, 900, 'skips 30-token micro call and keeps 900-token request');
  assert.equal(agyRounds[0].lastRequestDurationMs, 10_000);
});

test('cockpit DOM: Codex-style header, resizable sidebar, hover-only context ring, and bottom new-session composer', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://cockpit-ui-polish.invalid/' });
  const originals = new Map(['window', 'document', 'localStorage', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
  });

  const at = '2026-12-02T01:30:00.000Z';
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师', isGitRepo: true, currentBranch: 'release/1.0', branches: ['main', 'release/1.0'] },
    agents: [
      { id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'bypassPermissions', defaultModel: 'gemini-4-neon' },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-polish-1', projectId: 'p', title: '优化驾驶舱顶部标题与底栏排版', goal: '优化UI', template: 'session', status: 'running', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-polish-1', workItemId: 'w-polish-1', stageKey: 'session', agentId: 'agy', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-polish-1', attempt: 1, state: 'review', permissionMode: 'bypassPermissions',
          sessionId: 'agy-sid-1', worktree: '/tmp/wt-polish', branch: 'feat/ui-polish',
          workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted', branch: 'feat/ui-polish', changeStatus: { kind: 'unmerged', dirtyFiles: 0, unmergedCommits: 1 } },
          model: { requested: 'default', value: 'Gemini 4 Neon', source: 'acp', switchable: true },
          contextUsage: { usedTokens: 60_000, contextWindowTokens: 1_000_000, source: 'acp' },
          changes: { additions: 120, deletions: 35, files: 4 },
          canAccept: true, approvals: [], pendingInputs: [],
          rounds: [
            { number: 1, inputs: [{ seq: 1, text: '改造 UI', at, delivered: true }], steps: [], state: 'review', conclusion: '已完成', durationMs: 25_000, outputTokens: 1200, lastRequestOutputTokens: 800, lastRequestDurationMs: 8000 },
          ],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'agy', skills: [], commands: [], catalogVersion: '1' });
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-ui-polish.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 80, minRetryMs: 20, maxRetryMs: 80 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  await app.start();
  await until(() => document.querySelector('[data-session-new]'));

  // 1) New session has bottom-anchored compose wrapper & stage
  assert.ok(document.querySelector('.cockpit-new .cockpit-new-stage'));
  assert.ok(document.querySelector('.cockpit-new .cockpit-new-compose-wrap [data-session-new]'));

  // 2) Resizable left sidebar: keyboard arrow adjust + persist + double-click reset
  const bodyEl = document.querySelector('[data-cockpit-body]');
  const navHandle = document.querySelector('[data-nav-resize]');
  assert.ok(navHandle);
  assert.equal(bodyEl.style.getPropertyValue('--nav-w'), '300px');
  navHandle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.equal(bodyEl.style.getPropertyValue('--nav-w'), '316px');
  assert.equal(dom.window.localStorage.getItem('yanshi.cockpit.navWidthPx.v1'), '316');
  navHandle.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
  assert.equal(bodyEl.style.getPropertyValue('--nav-w'), '300px');

  // 3) Select session: Codex-style single-line title without #ID, compact icon buttons, ··· popover
  document.querySelector('button[data-session="w-polish-1"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-polish-1');
  const titleEl = document.querySelector('.session-head-title');
  assert.equal(titleEl.textContent, '优化驾驶舱顶部标题与底栏排版');
  assert.ok(document.querySelector('[data-session-more-toggle]'));
  assert.ok(document.querySelector('[data-session-overview-toggle]'));
  assert.ok(document.querySelector('[data-session-overview-popover] [data-session-diff-open]'));
  assert.ok(document.querySelector('[data-wb-open-root].session-head-icon-btn'));
  assert.ok(document.querySelector('[data-session-accept].session-head-icon-btn'));

  // Overview popover opens on click, shows workspace diff & subtasks, and closes on Escape
  const overviewPopover = () => document.querySelector('[data-session-overview-popover]');
  assert.equal(overviewPopover().hidden, true);
  document.querySelector('[data-session-overview-toggle]').click();
  assert.equal(overviewPopover().hidden, false);
  assert.match(overviewPopover().textContent, /工作区改动/);
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(overviewPopover().hidden, true);

  // ··· menu opens on click, displays session meta & actions, and closes on Escape
  const moreMenu = () => document.querySelector('[data-session-more-menu]');
  assert.equal(moreMenu().hidden, true);
  document.querySelector('[data-session-more-toggle]').click();
  assert.equal(moreMenu().hidden, false);
  assert.match(moreMenu().textContent, /feat\/ui-polish/);
  assert.match(moreMenu().textContent, /应用回本地/);
  assert.match(moreMenu().textContent, /创建分支/);
  assert.match(moreMenu().textContent, /在别处打开/);
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(moreMenu().hidden, true);

  // 4) Context meter: ring only, no inline percentage number, tooltip remains populated
  assert.equal(document.querySelector('.cockpit-context-pct'), null);
  assert.ok(document.querySelector('.cockpit-context-ring'));
  assert.match(document.querySelector('[data-context-tooltip]').textContent, /6% 已用/);

  // 5) Composer speed shows single-request tok/s (800 / 8s = 100 tok/s, not 1200 / 25s = 48 tok/s)
  assert.equal(document.querySelector('[data-session-speed]').textContent, '100 tok/s');
});
