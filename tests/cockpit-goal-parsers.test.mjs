import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import {
  CodexDriver,
  codexGoalClearLine,
  codexGoalGetLine,
  codexGoalSetLine,
  codexHandshake,
  readCodexState,
  saveCodexPrompt,
} from '../src/task-center/codex-live.ts';
import { createCodexReplayParser, parseCodexRolloutRounds, parseCodexSessionRounds } from '../src/task-center/codex-session.ts';
import {
  parseClaudeGoalPausedNotification,
  parseClaudeGoalStdout,
  parseClaudeStopHookFeedback,
  parseSessionRounds,
} from '../src/task-center/session.ts';
import {
  AGY_GOAL_CANCEL_PROMPT,
  AGY_GOAL_CANCELLED_MARKER,
  AGY_GOAL_COMPLETE_MARKER,
  agyPromptLine,
  detectAgyGoalMarker,
  parseAgyGoalPrompt,
  parseAgySessionRounds,
  parseAgyTranscriptRounds,
  stripAgyGoalMarkers,
} from '../src/task-center/agy-live.ts';

const THREAD = '01a1de63-8f1a-7801-abbb-ea17df7f1ff4';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-goal-parsers-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readSentRpc(dir, seq) {
  const entry = JSON.parse(readFileSync(join(dir, 'inbox', `${seq}.json`), 'utf8'));
  return { entry, rpc: JSON.parse(entry.line) };
}

test('CodexDriver: pure-text goalAction sends thread/goal/set(active, origin=user) directly without duplicate turn/start', () => withTempDir(dir => {
  const inbox = new AttemptInbox(dir);
  codexHandshake(inbox, { cwd: dir, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  saveCodexPrompt(dir, '排查整个项目的性能问题', '排查整个项目的性能问题', [], [], 'admin', undefined, {
    kind: 'set',
    objective: '排查整个项目的性能问题',
    tokenBudget: 250000,
  });
  const driver = new CodexDriver(inbox, dir);

  const threadStart = inbox.entries().find(e => e.method === 'thread/start');
  assert.ok(threadStart, 'thread/start queued');

  driver.line(JSON.stringify({ id: threadStart.seq, result: { thread: { id: THREAD } } }));
  const goalSet = inbox.entries().find(e => e.method === 'thread/goal/set');
  assert.ok(goalSet, 'thread/goal/set queued after thread/start');
  assert.equal(goalSet.kind, 'prompt');
  assert.equal(inbox.entries().some(e => e.method === 'turn/start'), false, 'must NOT send duplicate turn/start');

  const { rpc } = readSentRpc(dir, goalSet.seq);
  assert.equal(rpc.params.threadId, THREAD);
  assert.equal(rpc.params.objective, '排查整个项目的性能问题');
  assert.equal(rpc.params.status, 'active');
  assert.equal(rpc.params.tokenBudget, 250000);
  assert.equal(rpc.params.origin, 'user');

  // goal/set response updates codex.json state
  driver.line(JSON.stringify({
    id: goalSet.seq,
    result: {
      goal: {
        objective: '排查整个项目的性能问题',
        status: 'active',
        tokenBudget: 250000,
        tokensUsed: 1200,
        timeUsedSeconds: 4,
      },
    },
  }));
  const snap = readCodexState(dir);
  assert.equal(snap.goal?.status, 'active');
  assert.equal(snap.goal?.objective, '排查整个项目的性能问题');
  assert.equal(snap.goal?.tokenBudget, 250000);
  assert.equal(snap.goal?.tokensUsed, 1200);
  assert.equal(snap.goal?.capabilities.canPauseResume, true);
}));

test('CodexDriver: withInitialPrompt sends turn/start first then thread/goal/set, and defers close while goal active', () => withTempDir(dir => {
  const inbox = new AttemptInbox(dir);
  codexHandshake(inbox, { cwd: dir, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  saveCodexPrompt(dir, '结合附件完成优化', '结合附件完成优化', [], [], 'admin', undefined, {
    kind: 'set',
    objective: '结合附件完成优化',
    withInitialPrompt: true,
  });
  const driver = new CodexDriver(inbox, dir);

  const threadStart = inbox.entries().find(e => e.method === 'thread/start');
  driver.line(JSON.stringify({ id: threadStart.seq, result: { thread: { id: THREAD } } }));

  const turnStart = inbox.entries().find(e => e.method === 'turn/start');
  assert.ok(turnStart, 'turn/start queued first when withInitialPrompt is true');
  assert.equal(inbox.entries().some(e => e.method === 'thread/goal/set'), false, 'goal/set deferred until turn/start reply');

  driver.line(JSON.stringify({ id: turnStart.seq, result: { turn: { id: 't1', status: 'inProgress' } } }));
  const goalSet = inbox.entries().find(e => e.method === 'thread/goal/set');
  assert.ok(goalSet, 'thread/goal/set queued right after turn/start reply');

  driver.line(JSON.stringify({
    method: 'thread/goal/updated',
    params: { threadId: THREAD, turnId: 't1', goal: { objective: '结合附件完成优化', status: 'active', tokensUsed: 500 } },
  }));
  // Turn 1 completes while goal is active -> driver.line returns false (do NOT close stdin)
  const canCloseWhileActive = driver.line(JSON.stringify({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: 't1', status: 'completed' } } }));
  assert.equal(canCloseWhileActive, false, 'must NOT allow closing stdin while goal is active');

  // Goal completes -> subsequent turn completion returns true
  driver.line(JSON.stringify({
    method: 'thread/goal/updated',
    params: { threadId: THREAD, turnId: 't2', goal: { objective: '结合附件完成优化', status: 'complete', tokensUsed: 2000 } },
  }));
  const canCloseAfterComplete = driver.line(JSON.stringify({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: 't2', status: 'completed' } } }));
  assert.equal(canCloseAfterComplete, true, 'allows closing stdin once goal is complete');
}));

test('CodexDriver: thread/resume queues thread/goal/get and applies thread/goal/cleared', () => withTempDir(dir => {
  const inbox = new AttemptInbox(dir);
  codexHandshake(inbox, { cwd: dir, sandbox: 'workspace-write', approvalPolicy: 'on-request', resume: THREAD });
  const driver = new CodexDriver(inbox, dir, { syncGoalOnResume: true });

  const resumeReq = inbox.entries().find(e => e.method === 'thread/resume');
  assert.ok(resumeReq);
  driver.line(JSON.stringify({ id: resumeReq.seq, result: { thread: { id: THREAD } } }));

  const goalGet = inbox.entries().find(e => e.method === 'thread/goal/get');
  assert.ok(goalGet, 'thread/goal/get queued automatically after thread/resume');

  driver.line(JSON.stringify({
    id: goalGet.seq,
    result: { goal: { objective: '恢复后的目标', status: 'budgetLimited', tokenBudget: 1000, tokensUsed: 1100 } },
  }));
  assert.equal(readCodexState(dir).goal?.status, 'budgetLimited');
  assert.equal(readCodexState(dir).goal?.tokenBudget, 1000);

  driver.line(JSON.stringify({ method: 'thread/goal/cleared', params: { threadId: THREAD } }));
  assert.equal(readCodexState(dir).goal, undefined);

  // Verify RPC payload builders include origin: 'user'
  assert.equal(JSON.parse(codexGoalSetLine(9, THREAD, { objective: 'x', status: 'paused' })).params.origin, 'user');
  assert.equal(JSON.parse(codexGoalClearLine(10, THREAD)).params.origin, 'user');
  assert.equal(JSON.parse(codexGoalGetLine(11, THREAD)).method, 'thread/goal/get');
}));

test('CodexAppServerReplayParser: separates autonomous continuation turns as goalContinuation rounds in order and tracks goal state', () => {
  const entries = [
    {
      seq: 4,
      at: '2026-12-03T10:00:00.000Z',
      actor: 'admin',
      kind: 'prompt',
      method: 'thread/goal/set',
      text: '排查整个项目的性能问题',
      line: codexGoalSetLine(4, THREAD, { objective: '排查整个项目的性能问题', status: 'active', tokenBudget: 50000 }),
    },
  ];
  const lines = [
    JSON.stringify({ id: 4, result: { goal: { objective: '排查整个项目的性能问题', status: 'active', tokenBudget: 50000, tokensUsed: 0 } } }),
    JSON.stringify({ method: 'turn/started', params: { threadId: THREAD, turn: { id: 't1', status: 'inProgress' } } }),
    JSON.stringify({ method: 'item/completed', params: { threadId: THREAD, turnId: 't1', item: { type: 'agentMessage', id: 'm1', text: '第 1 轮分析完成。' } } }),
    JSON.stringify({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: 't1', status: 'completed' } } }),
    // Autonomous continuation Turn #2 (no turn/start entry!)
    JSON.stringify({ method: 'turn/started', params: { threadId: THREAD, turn: { id: 't2', status: 'inProgress' } } }),
    JSON.stringify({ method: 'item/completed', params: { threadId: THREAD, turnId: 't2', item: { type: 'agentMessage', id: 'm2', text: '第 2 轮修复完成。\n\n状态：完成' } } }),
    JSON.stringify({ method: 'thread/goal/updated', params: { threadId: THREAD, turnId: 't2', goal: { objective: '排查整个项目的性能问题', status: 'complete', tokenBudget: 50000, tokensUsed: 12000, timeUsedSeconds: 45 } } }),
    JSON.stringify({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: 't2', status: 'completed' } } }),
  ];

  const parsed = parseCodexSessionRounds(lines.join('\n'), entries, 4);
  assert.equal(parsed.rounds.length, 2);
  assert.equal(parsed.rounds[0].number, 1);
  assert.equal(parsed.rounds[0].inputs[0].text, '排查整个项目的性能问题');
  assert.equal(parsed.rounds[0].goalContinuation, undefined);
  assert.equal(parsed.rounds[0].conclusion, '第 1 轮分析完成。');

  assert.equal(parsed.rounds[1].number, 2);
  assert.equal(parsed.rounds[1].inputs.length, 0);
  assert.equal(parsed.rounds[1].goalContinuation, true);
  assert.equal(parsed.rounds[1].goalContinuationIndex, 1);
  assert.equal(parsed.rounds[1].conclusion, '第 2 轮修复完成。');
  assert.equal(parsed.rounds[1].state, 'review');

  assert.equal(parsed.goal?.status, 'complete');
  assert.equal(parsed.goal?.tokensUsed, 12000);
  assert.equal(parsed.goal?.iterations, 2);
});

test('Codex parseCodexRolloutRounds: turns <codex_internal_context source="goal"> into goalContinuation rounds instead of user messages', () => {
  const rollout = [
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:00.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '优化启动耗时' }] },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:05.000Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '先检查依赖加载。' }] },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:10.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<codex_internal_context source="user_goal">Keep working on goal.</codex_internal_context>' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:20.000Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成优化。\n状态：完成' }] },
    }),
  ].join('\n');

  const rounds = parseCodexRolloutRounds(rollout);
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0].inputs[0].text, '优化启动耗时');
  assert.equal(rounds[0].goalContinuation, undefined);
  assert.equal(rounds[1].inputs.length, 0);
  assert.equal(rounds[1].goalContinuation, true);
  assert.equal(rounds[1].goalContinuationIndex, 1);
  assert.equal(rounds[1].conclusion, '已完成优化。');
});

test('ClaudeReplayParser: parses /goal local stdout, Stop hook feedback as goal_check step, notification pause, and clear', () => {
  assert.deepEqual(parseClaudeStopHookFeedback('Stop hook feedback:\n[全部测试通过]: 仍有 2 个用例失败'), {
    condition: '全部测试通过',
    reason: '仍有 2 个用例失败',
  });
  assert.deepEqual(parseClaudeGoalStdout('<local-command-stdout>Goal set: 全部测试通过</local-command-stdout>'), {
    kind: 'set',
    condition: '全部测试通过',
  });
  assert.deepEqual(parseClaudeGoalStdout('<local-command-stdout>Goal cleared</local-command-stdout>'), {
    kind: 'cleared',
  });
  assert.equal(parseClaudeGoalPausedNotification('Goal paused · rate limit 429')?.status, 'usageLimited');
  assert.equal(parseClaudeGoalPausedNotification('Goal paused · evaluator error')?.status, 'paused');

  const entries = [
    { seq: 1, at: '2026-12-03T10:00:00.000Z', actor: 'admin', kind: 'prompt', text: '/goal 全部测试通过' },
  ];
  const lines = [
    JSON.stringify({
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: '<local-command-stdout>Goal set: 全部测试通过</local-command-stdout>' }] },
    }),
    JSON.stringify({
      type: 'assistant',
      message: { model: 'claude-sonnet', content: [{ type: 'text', text: '开始运行测试。' }] },
    }),
    JSON.stringify({
      type: 'user',
      message: { content: 'Stop hook feedback:\n[全部测试通过]: 仍有 1 个用例失败' },
    }),
    JSON.stringify({
      type: 'assistant',
      message: { model: 'claude-sonnet', content: [{ type: 'text', text: '修复完成，全部通过。\n\n状态：完成' }] },
    }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
  ];

  const parsed = parseSessionRounds(lines.join('\n'), entries, 1);
  assert.equal(parsed.rounds.length, 1);
  const goalCheckSteps = parsed.rounds[0].steps.filter(s => s.kind === 'goal_check');
  assert.equal(goalCheckSteps.length, 1);
  assert.equal(goalCheckSteps[0].text, '仍有 1 个用例失败');
  assert.equal(parsed.rounds[0].steps.some(s => (s.text ?? '').includes('Goal set:')), false, 'synthetic Goal set stdout must not leak as prose step');
  assert.equal(parsed.goal?.status, 'complete');
  assert.equal(parsed.goal?.objective, '全部测试通过');
  assert.equal(parsed.goal?.iterations, 1);

  // Notification pause on 429
  const pausedLines = [
    lines[0],
    lines[1],
    JSON.stringify({ type: 'system', subtype: 'notification', message: 'Goal paused · HTTP 429 rate_limit_error' }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
  ];
  const paused = parseSessionRounds(pausedLines.join('\n'), entries, 1);
  assert.equal(paused.goal?.status, 'usageLimited');

  // Clear goal via synthetic command
  const clearedLines = [
    ...lines,
    JSON.stringify({
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: '<local-command-stdout>Goal cleared</local-command-stdout>' }] },
    }),
  ];
  const cleared = parseSessionRounds(clearedLines.join('\n'), entries, 1);
  assert.equal(cleared.goal, undefined);
});

test('AgyReplayParser: tracks /goal, strips split GOAL_COMPLETE marker before sessionConclusion, flags cancel, and clears via goal-cancel command', () => {
  assert.equal(parseAgyGoalPrompt('/goal 修复全部 lint 错误'), '修复全部 lint 错误');
  assert.equal(parseAgyGoalPrompt('/goal clear'), undefined);
  assert.equal(stripAgyGoalMarkers(`完成修复。\n\n状态：完成\n${AGY_GOAL_COMPLETE_MARKER}`), '完成修复。\n\n状态：完成');
  assert.equal(detectAgyGoalMarker(`foo ${AGY_GOAL_COMPLETE_MARKER} bar ${AGY_GOAL_CANCELLED_MARKER}`), 'cancelled');

  // Case 1: /goal completes with split marker chunks
  const entries1 = [
    {
      seq: 5,
      at: '2026-12-03T10:00:00.000Z',
      actor: 'admin',
      kind: 'prompt',
      method: 'session/prompt',
      text: '/goal 修复全部 lint 错误',
      line: agyPromptLine(5, 'sess-1', '/goal 修复全部 lint 错误'),
    },
  ];
  const log1 = [
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '所有 lint 已修复。\n状态：完成\n<!-- GOAL_' } } } }),
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'COMPLETE -->' } } } }),
    JSON.stringify({ id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');

  const res1 = parseAgySessionRounds(log1, entries1, 5);
  assert.equal(res1.rounds.length, 1);
  assert.equal(res1.rounds[0].state, 'review');
  assert.equal(res1.rounds[0].conclusion, '所有 lint 已修复。');
  assert.equal((res1.rounds[0].conclusion ?? '').includes('GOAL_COMPLETE'), false);
  assert.equal(res1.goal?.status, 'complete');
  assert.equal(res1.goal?.objective, '修复全部 lint 错误');

  // Case 1b: active /goal hitting NOT_FOUND (code 404) — even split across chunks — pauses cleanly instead of false complete or usageLimited
  const log404 = [
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ NOT_' } } } }),
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FOUND (code 404): billing profile not found.\n' } } } }),
    JSON.stringify({ id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const res404 = parseAgySessionRounds(log404, entries1, 5);
  assert.equal(res404.goal?.status, 'paused');
  assert.equal(res404.goal?.needsCancelMarker, true);
  assert.match(res404.goal?.statusDetail ?? '', /404/);
  assert.equal(res404.rounds[0].error?.kind, 'network');

  // Case 1c: active /goal quoting a 404 in a code block and finishing with 状态：完成 must complete cleanly
  const logQuotedGoalDone = [
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '排查到日志：\n```\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n```\n已修复。\n\n状态：完成' } } } }),
    JSON.stringify({ id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const resQuotedGoalDone = parseAgySessionRounds(logQuotedGoalDone, entries1, 5);
  assert.equal(resQuotedGoalDone.rounds[0].state, 'review');
  assert.equal(resQuotedGoalDone.rounds[0].error, undefined);
  assert.equal(resQuotedGoalDone.goal?.status, 'complete');

  // Case 1c2: retry warning quoted inside a closed code fence followed by real trailing 404 -> goal and round MUST agree
  const logFencedRetryThenReal404 = [
    JSON.stringify({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '日志示例：\n```text\n⚠ API error (attempt 1): 503 Service Unavailable\n```\n继续排查中\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
          },
        },
      },
    }),
    JSON.stringify({ id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const resFencedRetry404 = parseAgySessionRounds(logFencedRetryThenReal404, entries1, 5);
  assert.equal(resFencedRetry404.goal?.status, 'paused');
  assert.equal(resFencedRetry404.rounds[0].error?.kind, 'network');
  assert.match(resFencedRetry404.rounds[0].error?.summary ?? '', /404/);

  // Case 1d: active /goal hitting quota/auth warning still reports usageLimited
  const logQuota = [
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Individual quota reached. Resets in 2h.\n' } } } }),
    JSON.stringify({ id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const resQuota = parseAgySessionRounds(logQuota, entries1, 5);
  assert.equal(resQuota.goal?.status, 'usageLimited');
  assert.equal(resQuota.goal?.needsCancelMarker, true);
  assert.equal(resQuota.rounds[0].error?.kind, 'quota');

  // Case 2: cancelled mid-turn sets needsCancelMarker=true, then goal-cancel command clears cleanly without adding a user round
  const entries2 = [
    ...entries1,
    {
      seq: 6,
      at: '2026-12-03T10:01:00.000Z',
      actor: 'admin',
      kind: 'command',
      commandName: 'goal-cancel',
      method: 'session/prompt',
      text: AGY_GOAL_CANCEL_PROMPT,
      line: agyPromptLine(6, 'sess-1', AGY_GOAL_CANCEL_PROMPT),
    },
  ];
  const cancelPart = [
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在排查中…' } } } }),
    JSON.stringify({ id: 5, result: { stopReason: 'cancelled' } }),
  ].join('\n');
  const interrupted = parseAgySessionRounds(cancelPart, [entries1[0]], 5);
  assert.equal(interrupted.goal?.status, 'paused');
  assert.equal(interrupted.goal?.needsCancelMarker, true);

  const fullLog2 = [
    cancelPart,
    JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: AGY_GOAL_CANCELLED_MARKER } } } }),
    JSON.stringify({ id: 6, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const cleared = parseAgySessionRounds(fullLog2, entries2, 6);
  assert.equal(cleared.rounds.length, 1, 'goal-cancel command must not create an extra conversation round');
  assert.equal(cleared.goal, undefined);

  // Transcript helper also strips markers
  const transcript = [
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-03T10:00:00.000Z', step_index: 1, content: '<USER_REQUEST>/goal test</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-03T10:00:05.000Z', step_index: 2, content: `已完成。\n状态：完成\n${AGY_GOAL_COMPLETE_MARKER}` }),
  ].join('\n');
  const tRounds = parseAgyTranscriptRounds(transcript);
  assert.equal(tRounds.length, 1);
  assert.equal(tRounds[0].state, 'review');
  assert.equal(tRounds[0].conclusion, '已完成。');
});

test('CodexAppServerReplayParser: full replay preserves autonomous continuation turns after later goal pause/clear and never resurrects cleared goal', () => {
  const entries = [
    {
      seq: 2,
      at: '2026-12-03T10:00:00.000Z',
      actor: 'admin',
      kind: 'prompt',
      method: 'thread/goal/set',
      text: '修复全部测试',
      line: codexGoalSetLine(2, THREAD, { objective: '修复全部测试', status: 'active' }),
    },
    {
      seq: 3,
      at: '2026-12-03T10:02:00.000Z',
      actor: 'admin',
      kind: 'protocol',
      method: 'thread/goal/clear',
      text: '/goal clear',
      line: codexGoalClearLine(3, THREAD),
    },
  ];
  const log = [
    JSON.stringify({ id: 2, result: { goal: { objective: '修复全部测试', status: 'active', createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z' } } }),
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 't-1' } } }),
    JSON.stringify({ method: 'item/agentMessage/delta', params: { turnId: 't-1', itemId: 'm1', delta: '第 1 轮工作完成' } }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't-1', status: 'completed' } } }),
    JSON.stringify({ method: 'thread/goal/updated', params: { turnId: 't-1', goal: { objective: '修复全部测试', status: 'active', createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:30.000Z' } } }),
    // Autonomous continuation turn 2 (no user prompt; thread/goal/updated only arrives after turn/completed)
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 't-2' } } }),
    JSON.stringify({ method: 'item/agentMessage/delta', params: { turnId: 't-2', itemId: 'm2', delta: '第 2 轮自主续跑完成' } }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't-2', status: 'completed' } } }),
    // Later user clears goal (no thread/goal/cleared notification emitted after response)
    JSON.stringify({ id: 3, result: {} }),
  ].join('\n');

  const parsed = parseCodexSessionRounds(log, entries, 3);
  assert.equal(parsed.rounds.length, 2, 'autonomous continuation turn MUST NOT be dropped when a later clear response exists');
  assert.equal(parsed.rounds[1].goalContinuation, true);
  assert.equal(parsed.rounds[1].goalContinuationIndex, 1);
  assert.equal(parsed.rounds[1].conclusion, '第 2 轮自主续跑完成');
  assert.equal(parsed.goal, undefined, 'cleared goal MUST NOT be resurrected by earlier thread/goal/updated notifications');

  // Incremental feedLines: out-of-order turn/started before mid-session protocol thread/goal/set response triggers needsFullReparse
  const incParser = createCodexReplayParser();
  const midEntries = [
    {
      seq: 5,
      at: '2026-12-03T10:05:00.000Z',
      actor: 'admin',
      kind: 'protocol',
      method: 'thread/goal/set',
      text: '/goal 中途开启',
      line: codexGoalSetLine(5, THREAD, { objective: '中途开启', status: 'active' }),
    },
  ];
  // First chunk arrives before midEntries contains seq 5
  incParser.feedLines([
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 't-mid' } } }),
  ], [], 0);
  incParser.feedLines([
    JSON.stringify({ id: 5, result: { goal: { objective: '中途开启', status: 'active', createdAt: '2026-12-03T10:05:00.000Z', updatedAt: '2026-12-03T10:05:01.000Z' } } }),
  ], midEntries, 5);
  assert.equal(incParser.needsFullReparse(midEntries), true);
});

test('CodexDriver: thread/resume skips redundant thread/goal/get when wakeup goalAction exists and ignores stale goal/get seq', () => withTempDir(dir => {
  const inbox = new AttemptInbox(dir);
  codexHandshake(inbox, { cwd: dir, sandbox: 'workspace-write', approvalPolicy: 'on-request', resume: THREAD });
  saveCodexPrompt(dir, '/goal clear', '/goal clear', [], [], 'admin', undefined, { kind: 'clear' });
  const driver = new CodexDriver(inbox, dir, { syncGoalOnResume: true });
  const resumeSeq = inbox.entries().find(e => e.method === 'thread/resume').seq;
  driver.line(JSON.stringify({ id: resumeSeq, result: { thread: { id: THREAD } } }));
  const methods = inbox.entries().map(e => e.method);
  assert.equal(methods.includes('thread/goal/get'), false, 'MUST skip redundant thread/goal/get when prompt.goalAction is queued');
  assert.equal(methods.includes('thread/goal/clear'), true);

  // Also test monotonic goalSettledSeq protection against stale out-of-order thread/goal/get
  const dir2 = mkdtempSync(join(tmpdir(), 'cockpit-goal-seq-'));
  try {
    const inbox2 = new AttemptInbox(dir2);
    codexHandshake(inbox2, { cwd: dir2, sandbox: 'workspace-write', approvalPolicy: 'on-request', resume: THREAD });
    const driver2 = new CodexDriver(inbox2, dir2, { syncGoalOnResume: true });
    const resumeSeq2 = inbox2.entries().find(e => e.method === 'thread/resume').seq;
    driver2.line(JSON.stringify({ id: resumeSeq2, result: { thread: { id: THREAD } } }));
    const getSeq = inbox2.entries().find(e => e.method === 'thread/goal/get').seq;
    const clearSeq = inbox2.send(seq => codexGoalClearLine(seq, THREAD), { actor: 'admin', kind: 'protocol', method: 'thread/goal/clear' });
    // Newer clear settles first
    driver2.line(JSON.stringify({ id: clearSeq, result: {} }));
    assert.equal(readCodexState(dir2).goal, undefined);
    // Older thread/goal/get arrives late with stale active goal -> MUST be ignored
    driver2.line(JSON.stringify({ id: getSeq, result: { goal: { objective: '陈旧目标', status: 'active' } } }));
    assert.equal(readCodexState(dir2).goal, undefined);
    assert.equal(readCodexState(dir2).goalSettledSeq, clearSeq);
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
}));

test('Claude parser handles bracketed/multiline goals, user-type local-command-stdout, and auto-dismisses complete goal on next normal prompt', () => {
  const fb = parseClaudeStopHookFeedback('Stop hook feedback:\n[修复 [P1] 与 arr[0] 越界]: 仍有 1 个断言失败');
  assert.deepEqual(fb, { condition: '修复 [P1] 与 arr[0] 越界', reason: '仍有 1 个断言失败' });

  const multiActive = parseClaudeGoalStdout('<local-command-stdout>Goal active: 第一行目标\n第二行补充 (paused: rate limit)</local-command-stdout>');
  assert.deepEqual(multiActive, { kind: 'active', condition: '第一行目标\n第二行补充', detail: 'paused: rate limit' });

  const entries = [
    { seq: 1, at: '2026-12-03T10:00:00.000Z', actor: 'admin', kind: 'prompt', text: '/goal 修复 [P1]' },
    { seq: 2, at: '2026-12-03T10:02:00.000Z', actor: 'admin', kind: 'prompt', text: '再帮我改下 README' },
  ];
  const log = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Goal set: 修复 [P1]</local-command-stdout>' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '/goal 修复 [P1]' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: '全部修好\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
    // Next normal prompt auto-dismisses completed goal
    JSON.stringify({ type: 'user', message: { role: 'user', content: '再帮我改下 README' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'a2', content: [{ type: 'text', text: '已更新 README\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
  ].join('\n');
  const parsed = parseSessionRounds(log, entries, 2);
  assert.equal(parsed.rounds.length, 2);
  assert.equal(parsed.goal, undefined);
});

test('agy marker detection and stripping ignore markdown fenced code blocks and inline backticks', () => {
  const proseWithCode = [
    '文档说明：请不要手动输出 `<!-- GOAL_COMPLETE -->` 标记。',
    '```html',
    '<!-- GOAL_COMPLETE -->',
    '<!-- GOAL_CANCELLED -->',
    '```',
    '当前仍在继续排查。',
  ].join('\n');
  assert.equal(detectAgyGoalMarker(proseWithCode), undefined);
  assert.equal(stripAgyGoalMarkers(proseWithCode), proseWithCode);

  const withRealMarker = `${proseWithCode}\n<!-- GOAL_COMPLETE -->`;
  assert.equal(detectAgyGoalMarker(withRealMarker), 'complete');
  assert.equal(stripAgyGoalMarkers(withRealMarker), proseWithCode);
});
