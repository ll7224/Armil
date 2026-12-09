import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { SessionSchema } from '../src/task-center/api-contract.ts';
import {
  agyTranscriptPath,
  createAgyReplayParser,
  isAgyTranscriptTurnIdle,
  parseAgySessionRounds,
  settleAgyIdleWakeupRound,
} from '../src/task-center/agy-live.ts';
import { parseCodexSessionRounds } from '../src/task-center/codex-session.ts';
import { runningSilenceMs, RUNNING_SILENCE_HINT_MS } from '../desktop/src/cockpit.ts';
import { CockpitNotificationTracker, cockpitNotificationCandidate } from '../desktop/src/notifications.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(fn, timeout = 20_000, label = 'condition') {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

test('agy post-end_turn wakeup settles on status line even when background run_command never sends tool_call_update', () => {
  const prompt1Line = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: '跑回归' }] },
  });
  const prompt1 = { seq: 1, at: '2026-11-27T11:08:00Z', kind: 'prompt', method: 'session/prompt', text: '跑回归', line: prompt1Line, logOffset: 0 };
  const log = [
    // Initial turn launches background command bg-1 and pauses waiting on it.
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'bg-1', kind: 'execute', title: 'tsx --test suite-1', rawInput: { CommandLine: 'tsx --test suite-1', WaitMsBeforeAsync: 10000 }, status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已启动第一批测试，等待结束。' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }),
    // Post-end_turn reactive wakeup launches bg-2 (also backgrounded with no completed tool_call_update) and finishes with 状态：完成.
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'bg-2', kind: 'execute', title: 'tsx --test suite-2', rawInput: { CommandLine: 'tsx --test suite-2', WaitMsBeforeAsync: 10000 }, status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '全部 120 条测试已通过。\n\n状态：完成' } } } }),
  ].join('\n') + '\n';

  const parsed = parseAgySessionRounds(log, [prompt1], 1);
  assert.equal(parsed.rounds.length, 1);
  assert.equal(parsed.rounds[0].state, 'review', 'wakeup round must settle immediately when final reply ends with 状态：完成');
  assert.equal(parsed.rounds[0].conclusion, '全部 120 条测试已通过。');
  assert.equal(parsed.rounds[0].steps.some(step => step.status === 'running'), false, 'stale background commands must not stay running after wakeup settles');

  // If a late tool_call_update arrives afterwards, it still updates the step cleanly.
  const withLateUpdate = `${log}${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'bg-2', status: 'completed', rawOutput: { output: 'all pass', exit_code: 0 } } } })}\n`;
  const parsedLate = parseAgySessionRounds(withLateUpdate, [prompt1], 1);
  assert.equal(parsedLate.rounds[0].state, 'review');
  const bg2 = parsedLate.rounds[0].steps.find(step => step.id === 'bg-2');
  assert.equal(bg2?.status, 'ok');
  assert.match(bg2?.output ?? '', /all pass/);

  // A second consecutive wakeup reply after an earlier 状态：完成 must start a separate text step and strip the old status line (P3 #11).
  const withSecondWakeup = `${log}${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二批回归也全部通过。\n状态：完成' } } } })}\n`;
  const parsedSecond = parseAgySessionRounds(withSecondWakeup, [prompt1], 1);
  assert.equal(parsedSecond.rounds[0].state, 'review');
  assert.equal(parsedSecond.rounds[0].conclusion, '第二批回归也全部通过。');
  const priorTexts = parsedSecond.rounds[0].steps.filter(s => s.kind === 'text').map(s => s.text);
  assert.ok(priorTexts.every(text => !text.includes('状态：完成')), 'intermediate wakeup status line must be stripped instead of glued mid-text');

  // turn_cancelled during an open wakeup must mark running non-daemon steps failed so isAgySafeToPark is not blocked (P2 #6).
  const cancelledWakeupLog = `${log.split('\n').slice(0, -2).join('\n')}\n${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'turn_cancelled' } } })}\n`;
  const parsedCancelled = parseAgySessionRounds(cancelledWakeupLog, [prompt1], 1);
  assert.equal(parsedCancelled.rounds[0].state, 'interrupted');
  assert.equal(parsedCancelled.rounds[0].steps.some(step => step.status === 'running'), false, 'turn_cancelled must clear running steps');
  assert.equal(parsedCancelled.rounds[0].steps.find(step => step.id === 'bg-2')?.status, 'failed');
});

test('agy ignores empty { output: "" } shells, clears stale non-async running steps on end_turn, and clears prior round on next prompt', () => {
  const prompt1Line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's2', prompt: [{ type: 'text', text: '第一轮' }] } });
  const prompt1 = { seq: 1, at: '2026-11-27T11:00:00Z', kind: 'prompt', method: 'session/prompt', text: '第一轮', line: prompt1Line, logOffset: 0 };
  const round1Lines = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 'read-1', kind: 'read', title: 'read_file', rawInput: { Path: 'a.ts' }, status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 'cmd-1', kind: 'execute', title: 'pnpm build', rawInput: { CommandLine: 'pnpm build', WaitMsBeforeAsync: 10000 }, status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call_update', toolCallId: 'cmd-1', status: 'failed', rawOutput: { output: '' }, content: [{ type: 'content', content: { type: 'text', text: 'killed after timeout' } }] } } }),
    // A subsequent empty rawOutput must NOT overwrite existing non-empty output.
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call_update', toolCallId: 'cmd-1', status: 'failed', rawOutput: { output: '' } } } }),
    // A separate tool with only { output: "" } and no content must keep output undefined instead of '{"output": ""}'.
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 'cmd-empty', kind: 'execute', title: 'true', rawInput: { CommandLine: 'true' }, status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call_update', toolCallId: 'cmd-empty', status: 'failed', rawOutput: { output: '' } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 'bg-open', kind: 'execute', title: 'bg', rawInput: { CommandLine: 'bg', WaitMsBeforeAsync: 500 }, status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一轮结束。\n状态：完成' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }),
  ];
  const round1Log = `${round1Lines.join('\n')}\n`;
  let parsed = parseAgySessionRounds(round1Log, [prompt1], 1);
  assert.equal(parsed.rounds[0].steps.find(s => s.id === 'read-1')?.status, undefined, 'sync read step missing completion update is cleared on end_turn');
  assert.equal(parsed.rounds[0].steps.find(s => s.id === 'cmd-1')?.output, 'killed after timeout', 'empty { output: "" } falls back to content and does not overwrite prior output');
  assert.equal(parsed.rounds[0].steps.find(s => s.id === 'cmd-empty')?.output, undefined, 'empty { output: "" } does not render raw JSON string');
  assert.equal(parsed.rounds[0].steps.find(s => s.id === 'bg-open')?.status, 'running', 'async command remains running on initial end_turn');

  // Wakeup reopens round 1 without status line, then user starts round 2 -> round 1 bg-open must be cleared.
  const wakeupOnly = `${round1Log}${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台更新好了。' } } } })}\n`;
  const prompt2Offset = Buffer.byteLength(wakeupOnly);
  const prompt2Line = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's2', prompt: [{ type: 'text', text: '第二轮' }] } });
  const prompt2 = { seq: 2, at: '2026-11-27T11:02:00Z', kind: 'prompt', method: 'session/prompt', text: '第二轮', line: prompt2Line, logOffset: prompt2Offset };
  const withRound2 = `${wakeupOnly}${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二轮完成。\n状态：完成' } } } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } })}\n`;
  parsed = parseAgySessionRounds(withRound2, [prompt1, prompt2], 2);
  assert.equal(parsed.rounds.length, 2);
  assert.equal(parsed.rounds[0].steps.find(s => s.id === 'bg-open')?.status, undefined, 'finalizing round 1 on prompt 2 clears stale running background steps');
});

test('isAgyTranscriptTurnIdle & settleAgyIdleWakeupRound settle statusless wakeups safely without false positives', () => {
  const runningBgTranscript = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-27T11:00:00Z', content: '<USER_REQUEST>\n跑测试\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:01Z', tool_calls: [{ name: 'run_command', args: {} }] }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: '2026-11-27T11:00:11Z', content: 'Tool is running as a background task with task id: conv-1/task-3' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:12Z', content: '正在等待后台测试结束。' }),
  ].join('\n');
  assert.equal(isAgyTranscriptTurnIdle(runningBgTranscript, '正在等待后台测试结束。'), false, 'must NOT settle while task-3 is still running');

  const doneBgTranscript = [
    runningBgTranscript,
    JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-27T11:00:30Z', content: '[Message] sender=conv-1/task-3 content=Task id "conv-1/task-3" finished with result:\nCommand exited with code 0.' }),
    JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:32Z', content: '后台测试已经全部跑完，没有问题。' }),
  ].join('\n');
  assert.equal(isAgyTranscriptTurnIdle(doneBgTranscript, '后台测试已经全部跑完，没有问题。'), true);
  assert.equal(isAgyTranscriptTurnIdle(doneBgTranscript, '还在流式输出一半'), false, 'must NOT settle before ACP stdout matches final transcript reply');

  const openWakeupRound = {
    number: 1,
    inputs: [{ seq: 1, text: '跑测试', at: '2026-11-27T11:00:00Z', delivered: true }],
    state: 'running',
    steps: [
      { id: 'bg-1', kind: 'command', name: 'pnpm test', status: 'running', input: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 10000 } },
      { id: 'agy-text-1-1', kind: 'text', name: '说明', text: '后台测试已经全部跑完，没有问题。' },
    ],
  };
  const settled = settleAgyIdleWakeupRound(openWakeupRound, doneBgTranscript);
  assert.ok(settled);
  assert.equal(settled.state, 'waiting');
  assert.equal(settled.conclusion, '后台测试已经全部跑完，没有问题。');
  assert.equal(settled.steps.length, 1);
  assert.equal(settled.steps[0].status, undefined);
  // Original cached round must not be mutated.
  assert.equal(openWakeupRound.state, 'running');
  assert.equal(openWakeupRound.steps[0].status, 'running');

  // Unresolved invoke_subagent prevents premature idle settlement — even if a background command emits a NotificationTimeoutSeconds reminder (P1 #3).
  const subagentTranscript = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-27T11:00:00Z', content: '<USER_REQUEST>\n调研\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:01Z', tool_calls: [{ name: 'invoke_subagent', args: {} }, { name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 5000 } }] }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-11-27T11:00:02Z', content: 'Launched subagent conv-sub' }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'RUNNING', created_at: '2026-11-27T11:00:03Z', content: 'Tool is running as a background task with task id: conv-1/task-4' }),
    JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-27T11:00:10Z', content: '[Message] sender=conv-1/task-4 content=Task id "conv-1/task-4" is still running after 10s.' }),
    JSON.stringify({ step_index: 6, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-27T11:00:15Z', content: '[Message] sender=conv-1/task-4 content=Task id "conv-1/task-4" finished with result:\nCommand exited with code 0.' }),
    JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:16Z', content: '测试跑完了，继续等子代理返回。' }),
  ].join('\n');
  assert.equal(isAgyTranscriptTurnIdle(subagentTranscript, '测试跑完了，继续等子代理返回。'), false, 'task-4 timeout reminder must NOT decrement pending subagent count');

  // Daemon background command (IsDaemon: true) must NOT deadlock statusless wakeup settlement (P1 #3).
  const daemonTranscript = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-27T11:00:00Z', content: '<USER_REQUEST>\n起服务\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:01Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }] }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: '2026-11-27T11:00:02Z', content: 'Tool is running as a background task with task id: conv-1/task-3' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:03Z', content: '开发服务器已后台启动。' }),
  ].join('\n');
  assert.equal(isAgyTranscriptTurnIdle(daemonTranscript, '开发服务器已后台启动。'), true, 'IsDaemon background task must not block idle settlement');
});

// #2BC685：额度用尽时 agy 以 end_turn 结束 prompt，后台测试跑完后补发的工具结束通知又把这一轮当成唤醒重新打开；
// 唤醒里的模型调用同样因额度用尽而终止，只写一行提示、不写状态行，原生 transcript 里也没有这一步，这一轮于是永远「正在运行」。
const agyUpdate = (update) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-quota', update } });
const agyText = (text) => agyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const agyPrompt1 = { seq: 1, at: '2026-11-29T08:32:50Z', kind: 'prompt', method: 'session/prompt', text: '提交开 PR', logOffset: 0,
  line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's-quota', prompt: [{ type: 'text', text: '提交开 PR' }] } }) };
const agyCancel = (seq, logOffset) => ({ seq, at: '2026-11-29T08:56:56Z', kind: 'interrupt', actor: 'admin', method: 'session/cancel',
  line: JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's-quota' } }), ...(logOffset !== undefined ? { logOffset } : {}) });

test('agy wakeup that only hits a quota / auth error settles instead of running forever', () => {
  const quota1 = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h47m37s.\n';
  const quota2 = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h47m24s.\n';
  const promptLog = [
    agyText('冲突合并后编译零错误，正在跑回归测试。\n\n状态：完成\n'),
    agyUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg-test', kind: 'execute', title: 'node --test', rawInput: { CommandLine: 'node --test', WaitMsBeforeAsync: 10000 }, status: 'in_progress' }),
    agyText(quota1),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }),
  ].join('\n') + '\n';
  const lateToolDone = `${agyUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-test', status: 'completed', rawOutput: { output: 'pass 29', exit_code: 0 } })}\n`;

  let parsed = parseAgySessionRounds(`${promptLog}${lateToolDone}`, [agyPrompt1], 1);
  assert.equal(parsed.rounds[0].state, 'running', 'a late background completion may legitimately wake the model');

  parsed = parseAgySessionRounds(`${promptLog}${lateToolDone}${agyText(quota2)}\n`, [agyPrompt1], 1);
  assert.equal(parsed.rounds.length, 1);
  assert.equal(parsed.rounds[0].state, 'waiting', 'the wakeup ended with a quota error and must not stay running');
  assert.match(parsed.rounds[0].conclusion ?? '', /Individual quota reached.*2h47m24s/);
  assert.equal(parsed.rounds[0].steps.find(step => step.id === 'bg-test')?.status, 'ok');
  assert.equal(parsed.rounds[0].steps.some(step => step.status === 'running'), false);
  const parser = createAgyReplayParser();
  parser.feedLines(`${promptLog}${lateToolDone}${agyText(quota2)}\n`.split('\n'), [agyPrompt1], 1);
  assert.equal(parser.hasOpenWakeup, false, 'a settled quota wakeup must not keep the session from hibernating');

  const unauthenticated = parseAgySessionRounds(`${promptLog}${lateToolDone}${agyText('\n⚠ UNAUTHENTICATED (code 401): Request is missing required authentication credential.\n')}\n`, [agyPrompt1], 1);
  assert.equal(unauthenticated.rounds[0].state, 'waiting');
  assert.match(unauthenticated.rounds[0].conclusion ?? '', /UNAUTHENTICATED \(code 401\)/);

  // Cross-chunk split NOT_FOUND (code 404) during wakeup — including split right after `)` — must settle cleanly with network error
  const split404Wakeup = parseAgySessionRounds(
    `${promptLog}${lateToolDone}${agyText('\n⚠ NOT_')}\n${agyText('FOUND (code 404): Requested entity was not found.\n')}\n`,
    [agyPrompt1],
    1,
  );
  assert.equal(split404Wakeup.rounds[0].state, 'waiting');
  assert.equal(split404Wakeup.rounds[0].error?.kind, 'network');
  assert.match(split404Wakeup.rounds[0].error?.summary ?? '', /404/);

  const splitAfterParenWakeup = parseAgySessionRounds(
    `${promptLog}${lateToolDone}${agyText('\n⚠ NOT_FOUND (code 404)')}\n${agyText(': missing\n')}\n`,
    [agyPrompt1],
    1,
  );
  assert.equal(splitAfterParenWakeup.rounds[0].state, 'waiting');
  assert.equal(splitAfterParenWakeup.rounds[0].error?.kind, 'network');
  assert.equal(splitAfterParenWakeup.rounds[0].error?.detail, '⚠ NOT_FOUND (code 404): missing');

  // Split between \r and \n, plus extra trailing whitespace chunk after settlement, must never reopen or drop error
  const splitCrLfWakeup = parseAgySessionRounds(
    `${promptLog}${lateToolDone}${agyText('\n⚠ NOT_FOUND (code 404): missing\r')}\n${agyText('\n')}\n${agyText('  \n')}\n`,
    [agyPrompt1],
    1,
  );
  assert.equal(splitCrLfWakeup.rounds[0].state, 'waiting');
  assert.equal(splitCrLfWakeup.rounds[0].error?.kind, 'network');
  assert.equal(splitCrLfWakeup.rounds[0].error?.detail, '⚠ NOT_FOUND (code 404): missing');

  // Complete terminal warning without any trailing newline must still project settled waiting/network and not block hibernation
  const noTrailingNewlineLog = `${promptLog}${lateToolDone}${agyText('\n⚠ NOT_FOUND (code 404)')}\n${agyText(': missing')}\n`;
  const noNewlineParser = createAgyReplayParser();
  noNewlineParser.feedLines(noTrailingNewlineLog.split('\n'), [agyPrompt1], 1);
  assert.equal(noNewlineParser.hasOpenWakeup, false);
  const noNewlineParsed = parseAgySessionRounds(noTrailingNewlineLog, [agyPrompt1], 1);
  assert.equal(noNewlineParsed.rounds[0].state, 'waiting');
  assert.equal(noNewlineParsed.rounds[0].error?.kind, 'network');
  assert.equal(noNewlineParsed.rounds[0].error?.detail, '⚠ NOT_FOUND (code 404): missing');

  // 会自动重试的告警、流被打断后模型会接着输出：都不算唤醒结束
  for (const text of ['\n⚠ API error (attempt 2): 503 Service Unavailable\n', '\n⚠ The stream was interrupted. Please continue the task you were working on.\n']) {
    const notTerminal = parseAgySessionRounds(`${promptLog}${lateToolDone}${agyText(text)}\n`, [agyPrompt1], 1);
    assert.equal(notTerminal.rounds[0].state, 'running', `${text.trim()} must not settle the wakeup`);
  }
});

test('agy cancel of an idle wakeup settles it as interrupted at the recorded log offset', () => {
  const promptLog = [
    agyUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg-1', kind: 'execute', title: 'pnpm test', rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 10000 }, status: 'in_progress' }),
    agyText('已启动全量测试，等待结束。'),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }),
  ].join('\n') + '\n';
  const wakeup = [
    agyUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-1', status: 'completed', rawOutput: { output: 'fail 1', exit_code: 1 } }),
    agyUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg-2', kind: 'execute', title: 'node --test one', rawInput: { CommandLine: 'node --test one', WaitMsBeforeAsync: 10000 }, status: 'in_progress' }),
    agyText('有一条失败，正在单独复测。'),
  ].join('\n') + '\n';
  const log = `${promptLog}${wakeup}`;
  const cancelAtEnd = agyCancel(2, Buffer.byteLength(log));

  assert.equal(parseAgySessionRounds(log, [agyPrompt1], 1).rounds[0].state, 'running');
  assert.equal(parseAgySessionRounds(log, [agyPrompt1, cancelAtEnd], 1).rounds[0].state, 'running', 'an undelivered cancel changes nothing yet');
  assert.equal(parseAgySessionRounds(log, [agyPrompt1, agyCancel(2)], 2).rounds[0].state, 'running', 'cancels without a recorded offset (older cores) are ignored');
  assert.equal(parseAgySessionRounds(log, [agyPrompt1, agyCancel(2, Buffer.byteLength(promptLog))], 2).rounds[0].state, 'running',
    'a cancel sent before the wakeup started must not end it');

  const cancelled = parseAgySessionRounds(log, [agyPrompt1, cancelAtEnd], 2);
  assert.equal(cancelled.rounds.length, 1);
  assert.equal(cancelled.rounds[0].state, 'interrupted');
  assert.equal(cancelled.rounds[0].conclusion, '有一条失败，正在单独复测。');
  assert.equal(cancelled.rounds[0].steps.find(step => step.id === 'bg-2')?.status, 'failed');
  assert.equal(cancelled.rounds[0].steps.some(step => step.status === 'running'), false);

  // 增量回放：日志不再增长，只有 inbox 多了一条已送达的打断
  const parser = createAgyReplayParser();
  parser.feedLines(log.split('\n'), [agyPrompt1], 1);
  assert.equal(parser.tailRounds([agyPrompt1], 1)[0]?.state, 'running');
  parser.applyEntries([agyPrompt1, cancelAtEnd], 2);
  assert.equal(parser.hasOpenWakeup, false);
  assert.deepEqual(parser.tailRounds([agyPrompt1, cancelAtEnd], 2), []);
  assert.equal(parser.stableRounds[0].state, 'interrupted');

  // agy 停掉后台任务后补发的结束通知只更新步骤，不再把被打断的一轮当成唤醒重新打开
  const killed = `${log}${agyUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-2', status: 'failed', rawOutput: { output: 'killed' } })}\n`;
  const afterKill = parseAgySessionRounds(killed, [agyPrompt1, cancelAtEnd], 2);
  assert.equal(afterKill.rounds[0].state, 'interrupted');
  assert.equal(afterKill.rounds[0].steps.find(step => step.id === 'bg-2')?.output, 'killed');
  // 模型真的又开口说话时照旧接着这一轮
  const spoke = parseAgySessionRounds(`${killed}${agyText('复测结束，全部通过。\n状态：完成')}\n`, [agyPrompt1, cancelAtEnd], 2);
  assert.equal(spoke.rounds[0].state, 'review');

  // 打断之后才开始的下一次唤醒不受这次打断影响
  const nextWakeup = `${log}${agyUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-1', status: 'completed', rawOutput: { output: 'retry pass', exit_code: 0 } })}\n`;
  const reopened = parseAgySessionRounds(`${nextWakeup}${agyText('又收到一次后台结果，继续核对。')}\n`, [agyPrompt1, cancelAtEnd], 2);
  assert.equal(reopened.rounds[0].state, 'running');
});

test('Codex permanently rejected review/start and double-rejected turn/start do not stay stuck in pendingInputs', () => {
  const entries = [
    { seq: 2, at: '2026-11-27T11:00:00Z', method: 'review/start', text: '/review', line: JSON.stringify({ id: 2, method: 'review/start', params: { threadId: 't1' } }) },
    { seq: 3, at: '2026-11-27T11:01:00Z', method: 'turn/start', text: '继续修改', line: JSON.stringify({ id: 3, method: 'turn/start', params: { threadId: 't1' } }) },
    { seq: 4, at: '2026-11-27T11:01:01Z', kind: 'retry', retryOf: 3, method: 'turn/steer', text: '继续修改', line: JSON.stringify({ id: 4, method: 'turn/steer', params: { threadId: 't1' } }) },
    { seq: 5, at: '2026-11-27T11:02:00Z', method: 'turn/start', text: '还在重试的消息', line: JSON.stringify({ id: 5, method: 'turn/start', params: { threadId: 't1' } }) },
  ];
  const log = [
    JSON.stringify({ id: 2, error: { code: -32000, message: 'no uncommitted changes to review' } }),
    JSON.stringify({ id: 3, error: { code: -32000, message: 'turn busy' } }),
    JSON.stringify({ id: 4, error: { code: -32000, message: 'model quota exceeded' } }),
    JSON.stringify({ id: 5, error: { code: -32000, message: 'turn busy' } }),
  ].join('\n');

  const parsed = parseCodexSessionRounds(log, entries, 5);
  assert.equal(parsed.rounds.length, 2);
  assert.equal(parsed.rounds[0].state, 'interrupted');
  assert.match(parsed.rounds[0].conclusion ?? '', /no uncommitted changes to review/);
  assert.equal(parsed.rounds[1].state, 'interrupted');
  assert.match(parsed.rounds[1].conclusion ?? '', /model quota exceeded/);
  // Entry 5 only failed once with no retry recorded yet -> remains in pendingInputs while driver retries.
  assert.deepEqual(parsed.pendingInputs.map(input => input.seq), [5]);
});

test('LocalStageExecutor sanitizes dead running rounds across engines, settles agy wakeup with diff refresh & hibernation, and exposes lastActivityAt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-settlement-'));
  const home = join(root, 'home'); mkdirSync(home);
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'test@example.invalid'); git(source, 'config', 'user.name', 'test');
  writeFileSync(join(source, 'README.md'), 'init\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'init');

  // Custom agy ACP fixture that performs a post-end_turn wakeup: edits wakeup.txt and finishes with 状态：完成
  // while leaving its background run_command without a completed tool_call_update!
  const wakeupFixture = join(root, 'agy-wakeup-fixture.cjs');
  writeFileSync(wakeupFixture, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let cwd = process.cwd();
const sessionId = 'agy-wakeup-session-1';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === 'session/new' || msg.method === 'session/load') {
    cwd = msg.params?.cwd || cwd;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, modes: { availableModes: [{ id: 'ask', name: 'Ask' }], currentModeId: 'ask' } } });
  } else if (msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt || []).map(p => p.text || '').join('\\n');
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'bg-cmd-1', kind: 'execute', title: 'pnpm test', rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 10000 }, status: 'in_progress' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在等待后台测试。' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    if (text.includes('WAKEUP_WITH_STATUS')) {
      setTimeout(() => {
        fs.writeFileSync(path.join(cwd, 'wakeup.txt'), 'edited during wakeup\\n');
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台测试通过并写入 wakeup.txt。\\n状态：完成' } } } });
      }, 80);
    } else if (text.includes('WAKEUP_STATUSLESS')) {
      setTimeout(() => {
        const transcriptDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
        fs.mkdirSync(transcriptDir, { recursive: true });
        fs.writeFileSync(path.join(transcriptDir, 'transcript_full.jsonl'), [
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-27T11:00:00Z', content: '<USER_REQUEST>\\n无状态行唤醒\\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-11-27T11:00:01Z', content: 'Tool is running as a background task with task id: agy-wakeup-session-1/task-2' }),
          JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-27T11:00:02Z', content: '[Message] sender=agy-wakeup-session-1/task-2 content=Task id "agy-wakeup-session-1/task-2" finished with result:\\nCommand exited with code 0.' }),
          JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T11:00:03Z', content: '后台任务已经全部完成（忘记写状态行）。' }),
        ].join('\\n') + '\\n');
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台任务已经全部完成（忘记写状态行）。' } } } });
      }, 80);
    }
  }
});
`, { mode: 0o755 });

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 2 }],
    agents: [
      { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'] },
      { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] },
    ],
  }, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, [], { GEMINI_API_KEY: 'fake-key' }, true);
  const local = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir: join(root, 'worktrees'),
    agyCommand: [process.execPath, wakeupFixture],
    agyIdleTimeoutMs: 400,
    env: { HOME: home, GEMINI_API_KEY: 'fake-key' },
  });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'settlement-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 2 });
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems('p')) {
      for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage).catch(() => {});
    }
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  // 1) agy wakeup with 状态：完成 + file edit + no tool_call_update -> settles to review, refreshes diff, and can hibernate!
  const item1 = store.createWorkItem({ projectId: 'p', template: 'session', title: 'wakeup review', goal: 'WAKEUP_WITH_STATUS', requestedAgents: { develop: 'agy' } });
  const stage1Id = store.listStageTasks(item1.id)[0].id;
  scheduler.start();
  await until(() => {
    const view = local.session(store.getStageTask(stage1Id));
    return view.state === 'review' && view.rounds[0]?.diff?.fileList?.some(f => f.path === 'wakeup.txt');
  }, 15_000, 'agy wakeup review + refreshed diff');
  const settledView = local.session(store.getStageTask(stage1Id));
  assert.equal(settledView.rounds[0].conclusion, '后台测试通过并写入 wakeup.txt。');
  assert.equal(settledView.rounds[0].steps.some(step => step.status === 'running'), false);
  // Idle hibernation must NOT be blocked by the stale background run_command step.
  await until(() => Boolean(local.session(store.getStageTask(stage1Id)).hibernated), 15_000, 'agy wakeup session hibernates once settled');

  // 2) agy wakeup WITHOUT 状态：完成 settles to waiting via transcript_full.jsonl instead of infinite running.
  const item2 = store.createWorkItem({ projectId: 'p', template: 'session', title: 'wakeup statusless', goal: 'WAKEUP_STATUSLESS', requestedAgents: { develop: 'agy' } });
  const stage2Id = store.listStageTasks(item2.id)[0].id;
  await until(() => {
    const view = local.session(store.getStageTask(stage2Id));
    return view.state === 'waiting' && (view.rounds[0]?.conclusion ?? '').includes('忘记写状态行');
  }, 15_000, 'agy statusless wakeup settles via transcript');

  // 3) Ended/interrupted attempt (all engines, e.g. claude-code) sanitizes open running rounds & running steps and exposes lastActivityAt while running.
  const item3 = store.createWorkItem({ projectId: 'p', template: 'session', title: 'dead running round', goal: '排查卡住', requestedAgents: { develop: 'claude' } });
  const stage3 = store.listStageTasks(item3.id)[0];
  db.prepare(`UPDATE stage_tasks SET status = 'claimed', attempts = 1, agent_id = 'claude' WHERE id = ?`).run(stage3.id);
  const controlDir = join(config.dataDir, 'control', `${stage3.id}-a1`);
  mkdirSync(join(controlDir, 'receipts'), { recursive: true });
  writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
    engine: 'claude-code',
    controlDir,
    worktree: source,
    branch: 'agent-os/test-dead',
    base: git(source, 'rev-parse', 'HEAD'),
    startedAt: '2026-11-27T10:00:00.000Z',
    agentId: 'claude',
  }));
  const inbox3 = new AttemptInbox(controlDir);
  inbox3.send(JSON.stringify({ type: 'user', message: { role: 'user', content: '排查卡住' } }), { actor: 'core', kind: 'prompt', text: '排查卡住' });
  writeFileSync(join(controlDir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1, at: '2026-11-27T10:00:01.000Z' }));
  const log3Path = stageLogPath(config.dataDir, stage3.id, 1);
  mkdirSync(dirname(log3Path), { recursive: true });
  writeFileSync(log3Path, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: '排查卡住' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-hung', name: 'Bash', input: { command: 'sleep 999' } }] } }),
  ].join('\n') + '\n');
  const oldTime = new Date('2026-11-27T10:01:00.000Z');
  utimesSync(log3Path, oldTime, oldTime);

  const runningView = local.session(store.getStageTask(stage3.id));
  assert.equal(runningView.state, 'running');
  assert.equal(runningView.rounds[0].state, 'running');
  assert.equal(runningView.rounds[0].steps[0].status, 'running');
  assert.ok(runningView.lastActivityAt, 'active running session exposes lastActivityAt');
  assert.doesNotThrow(() => SessionSchema.parse(runningView), 'SessionSchema validates lastActivityAt');

  // Now stage crashes / interrupts without writing a result line.
  db.prepare(`UPDATE stage_tasks SET status = 'needs_attention', attention_reason = '进程异常退出' WHERE id = ?`).run(stage3.id);
  const endedView = local.session(store.getStageTask(stage3.id));
  assert.equal(endedView.state, 'interrupted');
  assert.equal(endedView.lastActivityAt, undefined, 'interrupted session clears lastActivityAt');
  assert.equal(endedView.rounds[0].state, 'interrupted', 'dead attempt running round must be sanitized to interrupted');
  assert.equal(endedView.rounds[0].steps[0].status, 'failed', 'dead attempt running step must be sanitized to failed');

  // 4) P0 #1: Codex synthetic rejected round between two completed turns must NOT shift round-snapshots.json diff alignment!
  const item4 = store.createWorkItem({ projectId: 'p', template: 'session', title: 'codex snapshot alignment', goal: '对齐快照', requestedAgents: { develop: 'claude' } });
  const stage4 = store.listStageTasks(item4.id)[0];
  db.prepare(`UPDATE stage_tasks SET status = 'claimed', attempts = 1, agent_id = 'codex' WHERE id = ?`).run(stage4.id);
  const c4Dir = join(config.dataDir, 'control', `${stage4.id}-a1`);
  mkdirSync(join(c4Dir, 'receipts'), { recursive: true });
  writeFileSync(join(c4Dir, 'local.json'), JSON.stringify({
    engine: 'codex',
    controlDir: c4Dir,
    worktree: source,
    branch: 'agent-os/codex-snap',
    base: git(source, 'rev-parse', 'HEAD'),
    startedAt: '2026-11-27T10:00:00.000Z',
    sessionId: 'thread-snap-1',
    agentId: 'codex',
  }));
  const inbox4 = new AttemptInbox(c4Dir);
  inbox4.send(JSON.stringify({ id: 1, method: 'turn/start', params: { threadId: 'thread-snap-1' } }), { actor: 'core', kind: 'prompt', text: '第一轮', method: 'turn/start' });
  inbox4.send(JSON.stringify({ id: 2, method: 'review/start', params: { threadId: 'thread-snap-1' } }), { actor: 'admin', text: '/review', method: 'review/start' });
  inbox4.send(JSON.stringify({ id: 3, method: 'turn/start', params: { threadId: 'thread-snap-1' } }), { actor: 'admin', text: '第三轮', method: 'turn/start' });
  writeFileSync(join(c4Dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 3, at: '2026-11-27T10:02:00.000Z' }));
  writeFileSync(join(c4Dir, 'round-snapshots.json'), JSON.stringify({
    version: 1,
    initialTree: 'tree0',
    base: 'head0',
    rounds: [
      { key: 'codex:turn-1', offset: 100, at: '2026-11-27T10:00:30.000Z', base: 'tree0', tree: 'tree1', head: 'head0', files: [{ status: 'M', path: 'first.ts', additions: 2, deletions: 0 }], totalFiles: [{ status: 'M', path: 'first.ts', additions: 2, deletions: 0 }] },
      { key: 'codex:turn-3', offset: 300, at: '2026-11-27T10:02:30.000Z', base: 'tree1', tree: 'tree2', head: 'head0', files: [{ status: 'A', path: 'third.ts', additions: 5, deletions: 0 }], totalFiles: [{ status: 'M', path: 'first.ts', additions: 2, deletions: 0 }, { status: 'A', path: 'third.ts', additions: 5, deletions: 0 }] },
    ],
  }));
  const log4Path = stageLogPath(config.dataDir, stage4.id, 1);
  mkdirSync(dirname(log4Path), { recursive: true });
  writeFileSync(log4Path, [
    JSON.stringify({ id: 1, result: { turn: { id: 'turn-1' } } }),
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 'turn-1' } } }),
    JSON.stringify({ method: 'item/completed', params: { turnId: 'turn-1', item: { id: 'm1', type: 'agentMessage', text: '第一轮完成。\n状态：完成' } } }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }),
    JSON.stringify({ id: 2, error: { code: -32000, message: 'nothing to review' } }),
    JSON.stringify({ id: 3, result: { turn: { id: 'turn-3' } } }),
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 'turn-3' } } }),
    JSON.stringify({ method: 'item/completed', params: { turnId: 'turn-3', item: { id: 'm3', type: 'agentMessage', text: '第三轮完成。\n状态：完成' } } }),
    JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-3', status: 'completed' } } }),
  ].join('\n') + '\n');

  const codexView = local.session(store.getStageTask(stage4.id));
  assert.equal(codexView.rounds.length, 3);
  assert.equal(codexView.rounds[0].diff?.fileList?.[0]?.path, 'first.ts');
  assert.equal(codexView.rounds[0].diff?.index, 1);
  assert.equal(codexView.rounds[1].state, 'interrupted');
  assert.equal(codexView.rounds[1].diff, undefined, 'rejected /review round must NOT steal round 3 snapshot');
  assert.equal(codexView.rounds[2].diff?.fileList?.[0]?.path, 'third.ts', 'round 3 must keep its own snapshot');
  assert.equal(codexView.rounds[2].diff?.index, 2);
  assert.equal(codexView.handoffReady?.available, true, 'round 3 handoffReady remains intact after rejected round 2');

  // 5) P1 #2: non-wakeup ACP updates (e.g. usage_update) after end_turn must NOT overwrite Round 1 frozen snapshot!
  const item5 = store.createWorkItem({ projectId: 'p', template: 'session', title: 'no false snapshot refresh', goal: 'NO_WAKEUP_USAGE_ONLY', requestedAgents: { develop: 'agy' } });
  const stage5Id = store.listStageTasks(item5.id)[0].id;
  await until(() => {
    const view = local.session(store.getStageTask(stage5Id));
    return view.state === 'waiting' && view.rounds.length === 1 && Boolean(view.rounds[0].diff);
  }, 15_000, 'agy round 1 settled');
  const s5ViewBefore = local.session(store.getStageTask(stage5Id));
  writeFileSync(join(s5ViewBefore.worktree, 'manual-between-rounds.txt'), 'user manual edit\n');
  // Append a late usage_update directly to the live log to simulate non-wakeup post-end_turn traffic.
  const log5Path = stageLogPath(config.dataDir, stage5Id, 1);
  writeFileSync(log5Path, readFileSync(log5Path, 'utf8') + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-wakeup-session-1', update: { sessionUpdate: 'usage_update', used: 1200, size: 100000 } } }) + '\n');
  await new Promise(r => setTimeout(r, 250));
  const s5ViewAfter = local.session(store.getStageTask(stage5Id));
  assert.equal(s5ViewAfter.rounds[0].diff?.fileList?.some(f => f.path === 'manual-between-rounds.txt') ?? false, false, 'non-wakeup update must NOT mutate frozen round 1 snapshot');

  // 6) P1 #3 large (> 600 KB) transcript_full.jsonl tail read still settles statusless wakeup cleanly!
  const bigTranscriptPath = agyTranscriptPath(home, 'agy-wakeup-session-1');
  const bigFiller = 'x'.repeat(20_000);
  const fillerLines = Array.from({ length: 35 }, (_, idx) => JSON.stringify({ step_index: idx + 1, type: 'GENERIC', status: 'DONE', created_at: '2026-11-27T10:00:00Z', content: bigFiller }));
  const currentContent = readFileSync(bigTranscriptPath, 'utf8');
  writeFileSync(bigTranscriptPath, `${fillerLines.join('\n')}\n${currentContent}`);
  assert.ok(readFileSync(bigTranscriptPath).length > 600_000);
  const bigSettledView = local.session(store.getStageTask(stage2Id));
  assert.equal(bigSettledView.state, 'waiting', 'bounded tail reader settles >600KB transcript without full-file parse');
  assert.match(bigSettledView.rounds[0]?.conclusion ?? '', /忘记写状态行/);
});

test('Cockpit UI renders 失败 (not 未完成), shows live silence indicator after 90s, and re-notifies on wakeup conclusion change', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/' });
  const keys = ['window', 'document', 'HTMLElement', 'HTMLButtonElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLDetailsElement', 'HTMLDialogElement', 'Node', 'Event', 'CustomEvent', 'AbortController', 'AbortSignal', 'MutationObserver', 'getComputedStyle', 'fetch'];
  const originals = keys.map(key => [key, globalThis[key]]);
  for (const key of keys) {
    if (key !== 'fetch' && dom.window[key] !== undefined) globalThis[key] = dom.window[key];
  }
  const staleAt = new Date(Date.now() - 150_000).toISOString();
  const freshAt = new Date(Date.now() - 5_000).toISOString();
  let currentActivityAt = staleAt;
  const makeSnapshot = () => ({
    available: true,
    project: { id: 'p', name: 'P' },
    agents: [{ id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{
      workItem: { id: 'w-silent', projectId: 'p', title: '长耗时任务', goal: '排查', template: 'session', status: 'running', createdAt: staleAt, updatedAt: staleAt },
      stage: { id: 'st-silent', workItemId: 'w-silent', seq: 1, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'agy', createdAt: staleAt, updatedAt: staleAt },
      session: {
        stageId: 'st-silent',
        attempt: 1,
        state: 'running',
        permissionMode: 'auto',
        canAccept: false,
        lastActivityAt: currentActivityAt,
        pendingInputs: [],
        approvals: [],
        rounds: [{ number: 1, inputs: [{ seq: 1, text: '排查', at: staleAt, delivered: true }], steps: [], state: 'running' }],
      },
    }],
  });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(makeSnapshot());
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp, sessionRoundsHtml } = await import('../desktop/src/ui/cockpit.ts');
  const rootEl = dom.window.document.querySelector('#app');
  const app = new CockpitApp(new CoreClient('http://cockpit-settlement-dom.invalid', 'token'), rootEl, () => {}, () => {}, makeSnapshot(),
    undefined, undefined, { pollIntervalMs: 60, minRetryMs: 20, maxRetryMs: 60 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  // 1) Step state label uses 失败 instead of 未完成 (both single and grouped child steps).
  const html = sessionRoundsHtml([{
    number: 1,
    inputs: [{ seq: 1, text: '构建', at: '2026-11-27T11:00:00Z', delivered: true }],
    state: 'review',
    steps: [
      { id: 'c1', kind: 'command', name: 'pnpm build', status: 'failed', input: { CommandLine: 'pnpm build' } },
      { id: 'c2', kind: 'command', name: 'pnpm test', status: 'ok', input: { CommandLine: 'pnpm test' }, output: 'ok' },
    ],
  }], new Set(), new Set(), 'agy');
  assert.match(html, /session-tool-state is-failed">失败</);
  assert.doesNotMatch(html, /未完成/);

  // 2) runningSilenceMs helper
  const now = Date.parse('2026-11-27T11:10:00.000Z');
  assert.equal(runningSilenceMs({ state: 'running', lastActivityAt: '2026-11-27T11:08:00.000Z', approvals: [] }, now), 120_000);
  assert.equal(runningSilenceMs({ state: 'running', lastActivityAt: '2026-11-27T11:08:00.000Z', approvals: [{ status: 'pending' }] }, now), undefined);
  assert.equal(runningSilenceMs({ state: 'review', lastActivityAt: '2026-11-27T11:08:00.000Z', approvals: [] }, now), undefined);
  assert.equal(RUNNING_SILENCE_HINT_MS, 90_000);

  // 3) Live CockpitApp DOM shows silence cue when lastActivityAt is stale (> 90s) and hides when fresh.
  await app.start();
  await until(() => rootEl.querySelector('button[data-session="w-silent"]'), 3_000, 'session button');
  rootEl.querySelector('button[data-session="w-silent"]').click();
  await until(() => rootEl.querySelector('[data-cockpit-content]')?.dataset.session === 'w-silent', 3_000, 'selected silent session');
  const idleCue = rootEl.querySelector('[data-running-idle]');
  const idleNote = rootEl.querySelector('[data-running-idle-note]');
  assert.ok(idleCue && !idleCue.hidden, 'stale running session shows inline silence cue');
  assert.match(idleCue.textContent ?? '', /无新输出/);
  assert.ok(idleNote, 'stale running session shows compose-bar silence hint');

  currentActivityAt = freshAt;
  await until(() => {
    const cue = rootEl.querySelector('[data-running-idle]');
    return cue && cue.hidden && !rootEl.querySelector('[data-running-idle-note]');
  }, 3_000, 'fresh running session hides silence cue');

  // 4) Notifications re-fire when a wakeup round settles to review with a new conclusion, yet dedupe identical conclusions across restarts.
  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const baseItem = {
    workItem: { id: 'w-notify', title: '后台唤醒' },
    stage: { attempts: 1, agentId: 'agy' },
    session: { state: 'review', rounds: [{ number: 1, conclusion: '正在等待测试。' }], approvals: [] },
  };
  const tracker = new CockpitNotificationTracker('core-wakeup', storage);
  tracker.seed({ items: [], agents: [{ id: 'agy', name: 'agy' }] });
  assert.equal(tracker.newCandidates({ items: [baseItem], agents: [{ id: 'agy', name: 'agy' }] }).length, 1);
  assert.equal(tracker.newCandidates({ items: [baseItem], agents: [{ id: 'agy', name: 'agy' }] }).length, 0);
  const afterWakeupItem = {
    ...baseItem,
    session: { ...baseItem.session, rounds: [{ number: 1, conclusion: '全量回归已通过。' }] },
  };
  const nextCandidates = tracker.newCandidates({ items: [afterWakeupItem], agents: [{ id: 'agy', name: 'agy' }] });
  assert.equal(nextCandidates.length, 1, 'post-wakeup updated conclusion fires a fresh notification');
  assert.equal(nextCandidates[0].body, '全量回归已通过。');
  assert.notEqual(
    cockpitNotificationCandidate(baseItem, 'agy')?.key,
    cockpitNotificationCandidate(afterWakeupItem, 'agy')?.key,
  );
});

test('LocalStageExecutor: agy quota wakeup settles, and interrupting an idle wakeup ends it even though agy never answers the cancel', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-idle-cancel-'));
  const home = join(root, 'home'); mkdirSync(home);
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'test@example.invalid'); git(source, 'config', 'user.name', 'test');
  writeFileSync(join(source, 'README.md'), 'init\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'init');

  // 与真实 agy 一致：prompt 以 end_turn 结束后，后台命令跑完再补发工具结束通知并唤醒模型；
  // 没有在跑的 prompt 时收到 session/cancel 不作任何输出，只在 cancels.log 里记下收到过
  const fixture = join(root, 'agy-idle-cancel-fixture.cjs');
  writeFileSync(fixture, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const sessionId = 'agy-idle-cancel-session';
const update = u => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  else if (msg.method === 'session/new' || msg.method === 'session/load') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, modes: { availableModes: [{ id: 'ask', name: 'Ask' }], currentModeId: 'ask' } } });
  else if (msg.method === 'session/set_mode') send({ jsonrpc: '2.0', id: msg.id, result: {} });
  else if (msg.method === 'session/cancel') fs.appendFileSync(path.join(${JSON.stringify(root)}, 'cancels.log'), 'cancel\\n');
  else if (msg.method === 'session/prompt') {
    const text = (msg.params?.prompt || []).map(p => p.text || '').join('\\n');
    update({ sessionUpdate: 'tool_call', toolCallId: 'bg-1', kind: 'execute', title: 'pnpm test', rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 10000 }, status: 'in_progress' });
    if (text.includes('QUOTA_WAKEUP')) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h47m37s.\\n' } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-1', status: 'completed', rawOutput: { output: 'pass', exit_code: 0 } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h47m24s.\\n' } });
      }, 80);
    } else {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已启动全量测试。' } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-1', status: 'completed', rawOutput: { output: 'fail 1', exit_code: 1 } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '有一条失败，正在核对。' } });
      }, 80);
    }
  }
});
`, { mode: 0o755 });

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 2 }],
    agents: [{ id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'], maxConcurrency: 2 }],
  }, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const fakeKey = ['fake', 'gemini', 'key'].join('-');
  const agents = new AgentRegistry(config.agents, config.projects, [], { GEMINI_API_KEY: fakeKey }, true);
  const local = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir: join(root, 'worktrees'),
    agyCommand: [process.execPath, fixture],
    agyIdleTimeoutMs: 0,
    env: { HOME: home, GEMINI_API_KEY: fakeKey },
  });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'idle-cancel-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 2 });
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems('p')) {
      for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage).catch(() => {});
    }
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  scheduler.start();

  // 1) 唤醒里又撞上额度上限：这一轮收为等你，结论是 agy 的额度提示
  const quotaItem = store.createWorkItem({ projectId: 'p', template: 'session', title: 'quota wakeup', goal: 'QUOTA_WAKEUP', requestedAgents: { develop: 'agy' } });
  const quotaStageId = store.listStageTasks(quotaItem.id)[0].id;
  await until(() => {
    const view = local.session(store.getStageTask(quotaStageId));
    return view.rounds[0]?.steps.some(step => step.id === 'bg-1' && step.status === 'ok') && view;
  }, 15_000, 'late background completion replayed');
  const quotaView = local.session(store.getStageTask(quotaStageId));
  assert.equal(quotaView.rounds[0].state, 'waiting');
  assert.match(quotaView.rounds[0].conclusion ?? '', /2h47m24s/);
  assert.notEqual(quotaView.state, 'running');

  // 2) 没写状态行的唤醒：agy 对打断不作回应，核心按发出时的日志位置把它收为已打断
  const idleItem = store.createWorkItem({ projectId: 'p', template: 'session', title: 'idle wakeup', goal: '跑测试', requestedAgents: { develop: 'agy' } });
  const idleStageId = store.listStageTasks(idleItem.id)[0].id;
  await until(() => {
    const round = local.session(store.getStageTask(idleStageId)).rounds[0];
    return round?.state === 'running' && round.steps.some(step => step.text === '有一条失败，正在核对。');
  }, 15_000, 'statusless wakeup is running');
  assert.equal(local.session(store.getStageTask(idleStageId)).state, 'running');
  const seq = await local.interrupt(store.getStageTask(idleStageId), 'admin');
  const cancelEntry = new AttemptInbox(join(config.dataDir, 'control', `${idleStageId}-a1`)).entries().find(entry => entry.seq === seq);
  assert.equal(typeof cancelEntry?.logOffset, 'number', 'the cancel records where the log was when it was sent');
  await until(() => local.session(store.getStageTask(idleStageId)).rounds[0]?.state === 'interrupted', 15_000, 'idle wakeup interrupted');
  const interrupted = local.session(store.getStageTask(idleStageId));
  assert.notEqual(interrupted.state, 'running');
  assert.equal(interrupted.rounds[0].conclusion, '有一条失败，正在核对。');
  assert.match(readFileSync(join(root, 'cancels.log'), 'utf8'), /cancel/, 'agy still receives the cancel');
});
