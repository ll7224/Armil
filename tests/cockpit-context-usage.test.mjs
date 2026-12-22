import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';

import { createClaudeReplayParser, parseClaudeProjectContextUsage, parseSessionRounds } from '../src/task-center/session.ts';
import { AgyDriver, createAgyReplayParser, parseAgySessionRounds, parseAgyTranscriptContextUsage } from '../src/task-center/agy-live.ts';
import { parseCodexRolloutContextUsage, parseCodexSessionRounds } from '../src/task-center/codex-session.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { SessionSchema } from '../src/task-center/api-contract.ts';
import { formatContextTokens, formatSessionContextUsage } from '../desktop/src/cockpit.ts';
import { promptCacheFields } from '../src/task-center/session.ts';

/** 只比较上下文占用本身；缓存细分由下面的专门用例核对 */
const CACHE_KEYS = new Set(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheHitRate']);
const core = usage => usage && Object.fromEntries(Object.entries(usage).filter(([key]) => !CACHE_KEYS.has(key)));

test('Claude parser extracts latest top-level assistant context usage, ignores subagent usage, and adopts modelUsage contextWindow', () => {
  const entries = [{ seq: 1, kind: 'prompt', text: '分析代码', at: '2026-11-25T09:00:00.000Z', delivered: true }];
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-6' }),
    JSON.stringify({ type: 'user', message: { content: '分析代码' } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm1',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 12000, cache_read_input_tokens: 30000, output_tokens: 400 },
        content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }],
      },
    }),
    // Subagent message with huge isolated usage must be ignored
    JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: 't1',
      message: {
        id: 'm-sub',
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 180000, output_tokens: 500 },
        content: [{ type: 'text', text: 'subagent' }],
      },
    }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm2',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 200, cache_creation_input_tokens: 1500, cache_read_input_tokens: 45000, output_tokens: 300 },
        content: [{ type: 'text', text: '好了\n状态：完成' }],
      },
    }),
    JSON.stringify({
      type: 'result',
      result: '好了\n状态：完成',
      duration_ms: 1200,
      // Cumulative usage across 2 calls is much larger than actual single-call context size
      usage: { input_tokens: 1200, cache_creation_input_tokens: 13500, cache_read_input_tokens: 75000, output_tokens: 700 },
      modelUsage: {
        'claude-haiku-4-5': { contextWindow: 200000 },
        'claude-opus-4-6': { contextWindow: 1000000 },
      },
    }),
  ];

  const full = parseSessionRounds(lines.join('\n'), entries, 1);
  assert.deepEqual(core(full.contextUsage), {
    usedTokens: 47000,
    contextWindowTokens: 1000000,
    source: 'claude',
  });

  // Incremental parser + clone preserves exact same contextUsage
  const inc = createClaudeReplayParser();
  inc.feedLines(lines.slice(0, 3), entries, 1);
  assert.deepEqual(core(inc.contextUsage), { usedTokens: 43400, source: 'claude' });
  const cloned = inc.clone();
  cloned.feedLines(lines.slice(3), entries, 1);
  assert.deepEqual(core(cloned.contextUsage), {
    usedTokens: 47000,
    contextWindowTokens: 1000000,
    source: 'claude',
  });
});

test('Claude parser handles compact_boundary, /clear command, result fallback, and terminal project JSONL', () => {
  const entries = [
    { seq: 1, kind: 'prompt', text: 'hi', at: '2026-11-25T09:00:00.000Z', delivered: true },
    { seq: 2, kind: 'command', commandName: 'clear', text: '/clear', at: '2026-11-25T09:01:00.000Z', delivered: true },
  ];
  const lines = [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify({
      type: 'result',
      result: 'ok\n状态：完成',
      usage: { input_tokens: 5000, cache_read_input_tokens: 15000, output_tokens: 200 },
      modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200000 } },
    }),
  ];
  const p = createClaudeReplayParser();
  p.feedLines(lines, entries, 2);
  assert.deepEqual(core(p.contextUsage), { usedTokens: 20200, contextWindowTokens: 200000, source: 'claude' });

  p.feedLines([
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 180000, post_tokens: 24000 } }),
  ], entries, 2);
  assert.deepEqual(core(p.contextUsage), { usedTokens: 24000, contextWindowTokens: 200000, source: 'claude' });

  p.feedLines([
    JSON.stringify({ type: 'user', message: { content: '/clear' } }),
    JSON.stringify({ type: 'result', result: '', is_error: false }),
  ], entries, 2);
  assert.deepEqual(core(p.contextUsage), { usedTokens: 0, contextWindowTokens: 200000, source: 'claude' });

  const projectLog = [
    JSON.stringify({ type: 'assistant', sessionId: 's1', timestamp: '2026-11-25T09:05:00.000Z', message: { model: 'claude-opus-4-6[1m]', usage: { input_tokens: 100, cache_read_input_tokens: 9900, output_tokens: 200 } } }),
    JSON.stringify({ type: 'assistant', sessionId: 's1', isSidechain: true, timestamp: '2026-11-25T09:06:00.000Z', message: { usage: { input_tokens: 999999 } } }),
  ].join('\n');
  assert.deepEqual(core(parseClaudeProjectContextUsage(projectLog, 's1', '2026-11-25T09:00:00.000Z')), {
    usedTokens: 10200,
    contextWindowTokens: 1000000,
    source: 'claude',
    updatedAt: '2026-11-25T09:05:00.000Z',
  });
});

test('Codex parser extracts thread/tokenUsage/updated and rollout token_count context usage', () => {
  const entries = [{ seq: 1, method: 'turn/start', text: '修 bug', at: '2026-11-25T09:00:00.000Z', delivered: true }];
  const appServerLog = [
    JSON.stringify({ id: 1, result: { turn: { id: 't1' } } }),
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 't1' } } }),
    JSON.stringify({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'th1',
        turnId: 't1',
        tokenUsage: {
          last: { inputTokens: 200500, cachedInputTokens: 180000, outputTokens: 2500, reasoningOutputTokens: 400, totalTokens: 203000 },
          total: { inputTokens: 600000, cachedInputTokens: 500000, outputTokens: 9000, reasoningOutputTokens: 1000, totalTokens: 609000 },
          modelContextWindow: 950000,
        },
      },
    }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }),
  ].join('\n');

  const parsed = parseCodexSessionRounds(appServerLog, entries, 1);
  assert.deepEqual(core(parsed.contextUsage), {
    usedTokens: 203000,
    contextWindowTokens: 950000,
    source: 'codex',
  });

  const rolloutLog = [
    JSON.stringify({
      timestamp: '2026-11-25T09:10:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 45000, cached_input_tokens: 40000, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 45500 },
          model_context_window: 258400,
        },
      },
    }),
  ].join('\n');

  const fallback = parseCodexSessionRounds('', entries, 1, rolloutLog);
  assert.deepEqual(core(fallback.contextUsage), {
    usedTokens: 45500,
    contextWindowTokens: 258400,
    source: 'codex',
    updatedAt: '2026-11-25T09:10:00.000Z',
  });

  assert.equal(parseCodexRolloutContextUsage(rolloutLog, '2026-11-25T09:20:00.000Z'), undefined);
});

test('agy parser, driver, and transcript parser extract ACP usage_update and PLANNER_RESPONSE tokens', () => {
  const entries = [
    {
      seq: 3,
      kind: 'prompt',
      method: 'session/prompt',
      text: '实现功能',
      at: '2026-11-25T09:00:00.000Z',
      delivered: true,
      line: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: '实现功能' }] } }),
    },
  ];
  const acpLines = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成\n状态：完成' } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 128000, size: 1000000 } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }),
  ];

  const replayed = parseAgySessionRounds(acpLines.join('\n'), entries, 3);
  assert.equal(replayed.rounds.length, 1);
  assert.equal(replayed.rounds[0].state, 'review');
  assert.deepEqual(core(replayed.contextUsage), {
    usedTokens: 128000,
    contextWindowTokens: 1000000,
    source: 'acp',
  });

  // Incremental replay + clone
  const inc = createAgyReplayParser();
  inc.feedLines(acpLines.slice(0, 2), entries, 3);
  const copy = inc.clone();
  copy.feedLines(acpLines.slice(2), entries, 3);
  assert.deepEqual(core(copy.contextUsage), { usedTokens: 128000, contextWindowTokens: 1000000, source: 'acp' });

  // AgyDriver persists usage_update in agy.json
  const dir = mkdtempSync(join(tmpdir(), 'agy-usage-driver-'));
  try {
    const inbox = new AttemptInbox(dir);
    const driver = new AgyDriver(inbox, dir, { cwd: dir, permissionMode: 'auto' });
    driver.line(acpLines[1]);
    const snap = driver.snapshot();
    assert.equal(snap.contextUsage?.usedTokens, 128000);
    assert.equal(snap.contextUsage?.contextWindowTokens, 1000000);
    assert.equal(snap.contextUsage?.source, 'acp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // agy transcript fallback
  const transcript = [
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-25T09:10:29Z', input_tokens: 17393, cache_read_tokens: 0, output_tokens: 542 }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-25T09:10:40Z', input_tokens: 3174, cache_read_tokens: 15250, output_tokens: 331 }),
  ].join('\n');
  assert.deepEqual(core(parseAgyTranscriptContextUsage(transcript)), {
    usedTokens: 18755,
    source: 'acp',
    updatedAt: '2026-11-25T09:10:40Z',
  });
});

test('SessionSchema and desktop context usage formatters match expected output', () => {
  const parsed = SessionSchema.parse({
    stageId: 's1',
    attempt: 1,
    state: 'review',
    permissionMode: 'auto',
    canAccept: true,
    pendingInputs: [],
    approvals: [],
    rounds: [],
    contextUsage: { usedTokens: 203000, contextWindowTokens: 950000, source: 'codex' },
  });
  assert.equal(parsed.contextUsage?.usedTokens, 203000);
  assert.equal(parsed.contextUsage?.contextWindowTokens, 950000);

  assert.equal(formatContextTokens(512), '512');
  assert.equal(formatContextTokens(18400), '18.4k');
  assert.equal(formatContextTokens(203000), '203k');
  assert.equal(formatContextTokens(950000), '950k');
  assert.equal(formatContextTokens(1000000), '1M');

  const display = formatSessionContextUsage({ usedTokens: 203000, contextWindowTokens: 950000, source: 'codex' });
  assert.equal(display.usedPercent, 21);
  assert.equal(display.remainingPercent, 79);
  assert.equal(display.mainLine, '21% 已用（剩余 79%）');
  assert.equal(display.subLine, '已用 203k tokens，共 950k');
  assert.equal(display.high, false);

  const high = formatSessionContextUsage({ usedTokens: 180000, contextWindowTokens: 200000, source: 'claude' });
  assert.equal(high.usedPercent, 90);
  assert.equal(high.high, true);

  const noWin = formatSessionContextUsage({ usedTokens: 18400, source: 'claude' });
  assert.equal(noWin.hasWindow, false);
  assert.equal(noWin.mainLine, '已用 18.4k tokens');
  assert.equal(noWin.subLine, '暂未上报窗口上限');
});

test('cockpit DOM: removes dropdown chevron icons and renders interactive context progress window', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://cockpit-ctx.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });

  const at = '2026-11-25T09:00:00.000Z';
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      { id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'bypassPermissions', defaultModel: 'gemini-4-neon', models: [{ value: 'default', label: '跟随 CLI 默认', source: 'default' }, { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' }] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-live', projectId: 'p', title: '上下文展示', goal: '测试', template: 'session', status: 'running', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-live', workItemId: 'w-live', stageKey: 'session', agentId: 'agy', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-live', attempt: 1, state: 'review', permissionMode: 'bypassPermissions',
          model: { requested: 'gemini-4-neon', value: 'gemini-4-neon', source: 'acp', switchable: true, options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' }] },
          contextUsage: { usedTokens: 203000, contextWindowTokens: 950000, source: 'acp' },
          canAccept: true, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '测试', at, delivered: true }], steps: [], state: 'review', conclusion: '完成' }],
        },
      },
      {
        workItem: { id: 'w-ended-no-ctx', projectId: 'p', title: '旧归档会话', goal: '旧', template: 'session', status: 'done', archivedAt: at, requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-ended', workItemId: 'w-ended-no-ctx', stageKey: 'session', agentId: 'agy', status: 'completed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-ended', attempt: 1, state: 'accepted', permissionMode: 'auto',
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [
            { number: 1, inputs: [{ seq: 1, text: '旧', at, delivered: true }], steps: [{ id: 's1', kind: 'read', name: 'Read', status: 'ok', input: { file_path: 'README.md' } }], state: 'review', conclusion: 'ok' },
            { number: 2, inputs: [{ seq: 2, text: '纯问答', at, delivered: true }], steps: [], state: 'review', conclusion: 'ok2' },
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
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-ctx.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 80, minRetryMs: 20, maxRetryMs: 80 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session-new]'));
  assert.equal(document.querySelectorAll('.cockpit-select-chevron').length, 0, 'new-session composer has no dropdown chevron icons');

  document.querySelector('button[data-session="w-live"]').click();
  await until(() => document.querySelector('[data-session-context-meter]'));
  assert.equal(document.querySelectorAll('.cockpit-select-chevron').length, 0, 'session composer has no dropdown chevron icons');

  const meter = document.querySelector('[data-session-context-meter]');
  const btn = meter.querySelector('[data-context-toggle]');
  const tip = meter.querySelector('[data-context-tooltip]');
  assert.ok(btn.querySelector('.cockpit-context-ring .cockpit-context-arc'));
  assert.match(btn.getAttribute('aria-label'), /21%/);
  assert.match(tip.textContent, /上下文窗口：/);
  assert.match(tip.textContent, /21% 已用（剩余 79%）/);
  assert.match(tip.textContent, /已用 203k tokens，共 950k/);

  // Click pins tooltip open; Escape closes it
  btn.click();
  assert.equal(document.querySelector('[data-session-context-meter]').classList.contains('is-open'), true);
  assert.equal(document.querySelector('[data-context-toggle]').getAttribute('aria-expanded'), 'true');
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.querySelector('[data-session-context-meter]').classList.contains('is-open'), false);

  // Archived session without contextUsage hides the context meter container
  const archiveToggle = document.querySelector('.cockpit-archive summary');
  if (archiveToggle) archiveToggle.click();
  await until(() => document.querySelector('button[data-session="w-ended-no-ctx"]'));
  document.querySelector('button[data-session="w-ended-no-ctx"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-ended-no-ctx');
  assert.equal(document.querySelector('[data-session-context]').hidden, true);
  // Settled round without durationMs must not show a growing Date.now()-start elapsed duration
  const settledSummary = document.querySelector('[data-turn="1"] > summary').textContent;
  assert.equal(settledSummary, '执行过程');
  // Settled round with neither steps nor durationMs omits empty process disclosure
  assert.equal(document.querySelector('[data-turn="2"]'), null);
});

test('agent-os-relay writes exitedAt and error receipt and exits non-zero immediately when CLI binary fails to spawn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-enoent-'));
  try {
    const relay = join(dir, 'relay.cjs');
    copyFileSync(resolve('scripts/cockpit/agent-os-relay'), relay);
    let exitStatus = 0;
    try {
      execFileSync(process.execPath, [relay, dir, '--local', '--', '__nonexistent_cli_binary_xyz__'], {
        stdio: 'pipe',
        timeout: 5_000,
      });
    } catch (error) {
      exitStatus = error.status;
    }
    assert.equal(exitStatus, 1, 'relay must exit with code 1 when CLI fails to spawn');
    const state = JSON.parse(readFileSync(join(dir, 'receipts', 'state.json'), 'utf8'));
    assert.equal(state.neverSpawned, true);
    assert.equal(state.exitCode, 1);
    assert.ok(typeof state.exitedAt === 'string' && state.exitedAt.length > 0);
    assert.match(state.error, /ENOENT|EPERM/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prompt cache fields normalize Anthropic / agy (input excludes cache) and OpenAI / Codex (input includes cache)', () => {
  assert.deepEqual(promptCacheFields('exclusive', { input: 1000, cacheRead: 30000, cacheWrite: 12000, output: 400 }),
    { inputTokens: 43000, outputTokens: 400, cacheReadTokens: 30000, cacheWriteTokens: 12000, cacheHitRate: 0.6977 });
  assert.deepEqual(promptCacheFields('inclusive', { input: 200500, cacheRead: 180000, output: 2500 }),
    { inputTokens: 200500, outputTokens: 2500, cacheReadTokens: 180000, cacheHitRate: 0.8978 });
  assert.deepEqual(promptCacheFields('inclusive', { output: 10 }), {}, '没有输入细分时不猜');
  assert.deepEqual(promptCacheFields('exclusive', { input: 0, cacheRead: 0 }), { inputTokens: 0, cacheReadTokens: 0 });
});

test('context usage keeps the last request cache breakdown when a later snapshot only reports size', () => {
  const entries = [{ seq: 1, kind: 'prompt', text: '分析代码', at: '2026-11-25T09:00:00.000Z', delivered: true }];
  const parsed = parseSessionRounds([
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-6' }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 500, cache_creation_input_tokens: 1500, cache_read_input_tokens: 8000, output_tokens: 100 }, content: [{ type: 'text', text: '好' }] } }),
    JSON.stringify({ type: 'result', result: '好\n状态：完成', is_error: false, modelUsage: { 'claude-opus-4-6': { contextWindow: 200000 } } }),
  ].join('\n'), entries, 1);
  assert.equal(parsed.contextUsage.cacheHitRate, 0.8);
  assert.equal(parsed.contextUsage.inputTokens, 10000);
  assert.equal(parsed.contextUsage.contextWindowTokens, 200000);
  assert.ok(SessionSchema.shape.contextUsage.safeParse(parsed.contextUsage).success);
});
