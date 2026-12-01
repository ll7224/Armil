import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';
import { parseClaudeProjectRounds, parseSessionRounds } from '../src/task-center/session.ts';
import { agyPromptLine, parseAgySessionRounds } from '../src/task-center/agy-live.ts';
import { parseCodexSessionRounds } from '../src/task-center/codex-session.ts';

const jsonl = rows => `${rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n')}\n`;
function fixture(t, engine = 'claude-code') {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stage = { id: 'replay-stage', attempts: 1, status: 'claimed', updatedAt: '2026-11-20T00:00:00Z' };
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  const log = stageLogPath(dataDir, stage.id, 1);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  const inbox = new AttemptInbox(dir);
  writeFileSync(log, '');
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine, controlDir: dir, sessionId: 'fixture',
    worktree: root, branch: 'fixture', base: 'fixture', startedAt: stage.updatedAt }));
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  const prompt = text => inbox.send(seq => engine === 'agy' ? agyPromptLine(seq, 'fixture', text) : claudeUserLine(text),
    { text, kind: 'prompt', ...(engine === 'agy' ? { method: 'session/prompt' } : {}) });
  const full = () => (engine === 'agy' ? parseAgySessionRounds : parseSessionRounds)(readFileSync(log, 'utf8'), inbox.entries(), inbox.acked());
  return { root, local, stage, dir, log, inbox, prompt, full };
}

for (const engine of ['claude-code', 'agy']) {
  test(`${engine}: an active long turn reads only appended bytes and retains previous snapshots`, t => {
    const h = fixture(t, engine);
    const seq = h.prompt('读取长输出');
    const update = data => ({ method: 'session/update', params: { update: data } });
    const rows = engine === 'agy' ? [] : [claudeUserLine('读取长输出')];
    for (let i = 0; i < 200; i++) {
      const id = `read-${i}`;
      const output = '完整输出行\n'.repeat(1000);
      rows.push(...(engine === 'agy' ? [
        update({ sessionUpdate: 'tool_call', toolCallId: id, kind: 'read', title: '读取', rawInput: { Path: `${id}.txt` }, status: 'in_progress' }),
        update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: output }),
      ] : [
        { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.txt` } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } },
      ]));
    }
    appendFileSync(h.log, jsonl(rows));
    const before = h.local.session(h.stage);
    assert.equal(before.rounds[0].steps.length, 200);
    let bytesRead = 0;
    const readRange = h.local.readLogRange.bind(h.local);
    h.local.readLogRange = (...args) => { const result = readRange(...args); bytesRead += Buffer.byteLength(result); return result; };
    const tail = jsonl(engine === 'agy' ? [update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '仍在处理' } })]
      : [{ type: 'assistant', message: { content: [{ type: 'text', text: '仍在处理' }] } }]);
    appendFileSync(h.log, tail);
    const after = h.local.session(h.stage);
    assert.deepEqual(after.rounds.map(({ diff, ...round }) => round), h.full().rounds);
    assert.equal(before.rounds[0].steps.length, 200, 'a later append must not mutate a previously returned snapshot');
    assert.ok(bytesRead < 8_192 + Buffer.byteLength(tail), `a tiny append reread ${bytesRead} bytes of the active turn`);
    appendFileSync(h.log, jsonl(engine === 'agy' ? [update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n状态：完成' } }), { id: seq, result: { stopReason: 'end_turn' } }]
      : [{ type: 'result', result: '完成\n状态：完成', is_error: false }]));
    assert.deepEqual(h.local.session(h.stage).rounds.map(({ diff, ...round }) => round), h.full().rounds);
  });

  test(`${engine}: updating an active step, partial lines, and late ack never mutate prior snapshots`, t => {
    const h = fixture(t, engine);
    const seq = h.prompt('分步更新');
    const update = data => ({ method: 'session/update', params: { update: data } });
    appendFileSync(h.log, jsonl(engine === 'agy' ? [
      update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: '读取', rawInput: { Path: 'a.txt' }, status: 'in_progress' }),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段' } }),
    ] : [
      claudeUserLine('分步更新'),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }] } },
    ]));
    const snap1 = h.local.session(h.stage);
    assert.equal(snap1.rounds[0].inputs[0].delivered, false);
    assert.equal(snap1.rounds[0].steps[0].status, 'running');
    assert.equal(snap1.rounds[0].steps[0].output, undefined);

    // Late ack without log growth updates delivered on the new snapshot while preserving snap1.
    writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
    h.stage.updatedAt = '2026-11-20T00:00:01Z';
    const snapAck = h.local.session(h.stage);
    assert.equal(snapAck.rounds[0].inputs[0].delivered, true);
    assert.equal(snap1.rounds[0].inputs[0].delivered, false);

    // Write a split (partial) JSON line without a trailing newline, then complete it.
    const nextEvent = JSON.stringify(engine === 'agy'
      ? update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: '结果内容' })
      : { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '结果内容' }] } });
    const midpoint = Math.floor(nextEvent.length / 2);
    appendFileSync(h.log, nextEvent.slice(0, midpoint));
    h.stage.updatedAt = '2026-11-20T00:00:02Z';
    const snapPartial = h.local.session(h.stage);
    assert.deepEqual(snapPartial.rounds.map(({ diff, ...round }) => round), h.full().rounds);

    appendFileSync(h.log, `${nextEvent.slice(midpoint)}\n`);
    if (engine === 'agy') {
      appendFileSync(h.log, jsonl([update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '与第二段' } })]));
    }
    h.stage.updatedAt = '2026-11-20T00:00:03Z';
    const snap2 = h.local.session(h.stage);
    assert.equal(snap2.rounds[0].steps[0].status, 'ok');
    assert.equal(snap2.rounds[0].steps[0].output, '结果内容');
    assert.equal(snap1.rounds[0].steps[0].status, 'running');
    assert.equal(snap1.rounds[0].steps[0].output, undefined);
    if (engine === 'agy') {
      assert.equal(snap1.rounds[0].steps[1].text, '第一段');
      assert.equal(snap2.rounds[0].steps[1].text, '第一段与第二段');
    }
    assert.deepEqual(snap2.rounds.map(({ diff, ...round }) => round), h.full().rounds);

    // Finishing the turn seals it; subsequent truncation/rewrite cleanly falls back to full replay.
    appendFileSync(h.log, jsonl(engine === 'agy'
      ? [update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n状态：完成' } }), { id: seq, result: { stopReason: 'end_turn' } }]
      : [{ type: 'result', result: '完成\n状态：完成', is_error: false }]));
    h.stage.updatedAt = '2026-11-20T00:00:04Z';
    const settled = h.local.session(h.stage);
    assert.deepEqual(settled.rounds.map(({ diff, ...round }) => round), h.full().rounds);

    writeFileSync(h.log, '');
    h.stage.updatedAt = '2026-11-20T00:00:05Z';
    const truncated = h.local.session(h.stage);
    assert.equal(truncated.rounds.length, 0);
  });
}

test('claude-code: incremental replay and session state stay healthy across XML-rewritten /skill follow-ups and late inbox entries', t => {
  const h = fixture(t, 'claude-code');
  const seq1 = h.prompt('先确认现状');
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq1 }));
  appendFileSync(h.log, jsonl([
    claudeUserLine('先确认现状'),
    { type: 'assistant', message: { content: [{ type: 'text', text: '现状已确认。\n\n状态：完成' }] } },
    { type: 'result', result: '现状已确认。\n\n状态：完成', is_error: false, duration_ms: 300 },
  ]));
  const afterRound1 = h.local.session(h.stage);
  assert.equal(afterRound1.state, 'review');
  assert.equal(afterRound1.canAccept, true);
  assert.equal(afterRound1.pendingInputs.length, 0);

  // Follow-up invoking /grill-me: Claude echoes XML envelope instead of raw text
  const grillText = '/grill-me 现在会话交接能否做成本会话交接？先讨论方案。';
  const seq2 = h.inbox.send(claudeUserLine(grillText), {
    text: grillText,
    actor: 'admin',
    skills: [{ name: 'grill-me', scope: 'project' }],
  });
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq2 }));
  h.stage.updatedAt = '2026-11-20T00:00:00.500Z';
  const queuedGrill = h.local.session(h.stage);
  assert.equal(queuedGrill.state, 'running');
  assert.equal(queuedGrill.pendingInputs.length, 1);
  assert.equal(queuedGrill.pendingInputs[0].seq, seq2);
  assert.deepEqual(queuedGrill.pendingInputs[0].skills, [{ name: 'grill-me', scope: 'project' }], 'queued pendingInputs must preserve skills metadata');
  appendFileSync(h.log, jsonl([
    {
      type: 'user',
      message: {
        role: 'user',
        content: '<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>现在会话交接能否做成本会话交接？先讨论方案。</command-args>',
      },
      isReplay: true,
    },
    { type: 'assistant', message: { content: [{ type: 'text', text: '先确认两个问题。\n\n状态：等你回答' }] } },
    { type: 'result', result: '先确认两个问题。\n\n状态：等你回答', is_error: false, duration_ms: 400 },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:01Z';
  const afterGrill = h.local.session(h.stage);
  assert.equal(afterGrill.state, 'question', 'session must leave running state once /grill-me round concludes');
  assert.equal(afterGrill.pendingInputs.length, 0, '/grill-me input must not remain stuck in pendingInputs');
  assert.equal(afterGrill.rounds.length, 2);
  assert.equal(afterGrill.rounds[1].inputs[0].seq, seq2);
  assert.equal(afterGrill.rounds[1].inputs[0].text, grillText);
  assert.deepEqual(afterGrill.rounds[1].inputs[0].skills, [{ name: 'grill-me', scope: 'project' }]);
  assert.deepEqual(afterGrill.rounds.map(({ diff, ...round }) => round), h.full().rounds);

  // Subsequent normal turn settles into review and unlocks canAccept
  const seq3 = h.inbox.send(claudeUserLine('1A 2A'), { text: '1A 2A', actor: 'admin' });
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq3 }));
  appendFileSync(h.log, jsonl([
    claudeUserLine('1A 2A'),
    { type: 'result', result: '方案已定稿。\n\n状态：完成', is_error: false, duration_ms: 200 },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:02Z';
  const afterDone = h.local.session(h.stage);
  assert.equal(afterDone.state, 'review');
  assert.equal(afterDone.canAccept, true, 'acceptance must not be blocked by earlier /grill-me turn');
  assert.equal(afterDone.pendingInputs.length, 0);

  // Late inbox entry arriving after XML replay line was already observed triggers needsFullReparse
  appendFileSync(h.log, jsonl([
    {
      type: 'control_request',
      request_id: 'hook-4',
      request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '/grill-me 再核对一遍边界' } },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: '<command-message>my-plugin:grill-me</command-message>\n<command-name>/my-plugin:grill-me</command-name>\n<command-args>再核对一遍边界</command-args>',
      },
      isReplay: true,
    },
    { type: 'result', result: '已核对。\n\n状态：完成', is_error: false, duration_ms: 150 },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:03Z';
  const beforeLateEntry = h.local.session(h.stage);
  assert.equal(beforeLateEntry.rounds.length, 4);
  assert.equal(beforeLateEntry.rounds[3].inputs.length, 0);

  const lateText = '  /grill-me   再核对一遍边界  ';
  const seq4 = h.inbox.send(claudeUserLine(lateText), { text: lateText, actor: 'admin', skills: [{ name: 'grill-me', scope: 'project' }] });
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq4 }));
  h.stage.updatedAt = '2026-11-20T00:00:04Z';
  const afterLateEntry = h.local.session(h.stage);
  assert.equal(afterLateEntry.pendingInputs.length, 0, 'needsFullReparse must reconcile late inbox entry with whitespace against earlier XML/hook replay');
  assert.equal(afterLateEntry.rounds[3].inputs[0].seq, seq4);
  assert.equal(afterLateEntry.rounds[3].inputs[0].text, lateText);
  assert.deepEqual(afterLateEntry.rounds.map(({ diff, ...round }) => round), h.full().rounds);
});

test('claude-code: UserPromptSubmit opens running round before delayed user isReplay, tracks thinkingTokens, handles mid-turn steering, identical follow-ups, and interrupt-before-replay', t => {
  const h = fixture(t, 'claude-code');
  const seq1 = h.prompt('开始排查');
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq1 }));
  appendFileSync(h.log, jsonl([
    { type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '开始排查' } } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'hook-1', response: {} } },
    { type: 'system', subtype: 'init', model: 'vm2api/claude-opus-5-5' },
    claudeUserLine('开始排查'),
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/a.ts' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-1', response: { still_queued: [] } } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    { type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 5111000, result: '', errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'] },
  ]));
  const afterInterrupt = h.local.session(h.stage);
  assert.equal(afterInterrupt.rounds.length, 1);
  assert.equal(afterInterrupt.rounds[0].state, 'interrupted');

  // Queue two identical follow-up messages; Claude starts round 2 on seq2 and delays user isReplay until after thinking_tokens.
  const seq2 = h.inbox.send(claudeUserLine('目前做到哪里了'), { text: '目前做到哪里了', actor: 'admin' });
  const seq3 = h.inbox.send(claudeUserLine('目前做到哪里了'), { text: '目前做到哪里了', actor: 'admin' });
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq3 }));

  appendFileSync(h.log, jsonl([
    { type: 'control_request', request_id: 'hook-2', request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '目前做到哪里了' } } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'hook-2', response: {} } },
    { type: 'system', subtype: 'init', model: 'vm2api/claude-opus-5-5' },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:01Z';
  const afterHook = h.local.session(h.stage);
  assert.equal(afterHook.state, 'running');
  assert.equal(afterHook.rounds.length, 2, 'UserPromptSubmit must immediately open round 2 instead of leaving input stuck in pendingInputs');
  assert.equal(afterHook.rounds[1].state, 'running');
  assert.deepEqual(afterHook.rounds[1].inputs.map(i => i.seq), [seq2]);
  assert.deepEqual(afterHook.pendingInputs.map(i => i.seq), [seq3], 'identical queued next-turn input must remain pending');
  assert.deepEqual(afterHook.rounds.map(({ diff, ...round }) => round), h.full().rounds);

  // Streaming thinking_tokens before user isReplay updates live thinkingTokens on round 2.
  appendFileSync(h.log, jsonl([
    { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 148, estimated_tokens_delta: 4 },
    { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 313, estimated_tokens_delta: 165 },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:02Z';
  const duringThinking = h.local.session(h.stage);
  assert.equal(duringThinking.rounds.length, 2);
  assert.equal(duringThinking.rounds[1].thinkingTokens, 313);
  assert.deepEqual(duringThinking.pendingInputs.map(i => i.seq), [seq3]);
  assert.deepEqual(duringThinking.rounds.map(({ diff, ...round }) => round), h.full().rounds);

  // Delayed user isReplay=true confirms seq2 without duplicating it or swallowing seq3.
  appendFileSync(h.log, jsonl([
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '目前做到哪里了' }] }, isReplay: true },
    { type: 'assistant', message: { content: [{ type: 'thinking', signature: 'sig' }] } },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:03Z';
  const afterDelayedReplay = h.local.session(h.stage);
  assert.deepEqual(afterDelayedReplay.rounds[1].inputs.map(i => i.seq), [seq2], 'delayed user isReplay must not duplicate seq2 or consume seq3');
  assert.deepEqual(afterDelayedReplay.pendingInputs.map(i => i.seq), [seq3]);
  assert.equal(afterDelayedReplay.rounds[1].thinkingTokens, 313, 'thinking-only assistant block preserves thinkingTokens until visible output or tool arrives');

  // Tool use clears thinkingTokens; mid-turn thinking_tokens sets it again; mid-turn steering attaches to the same running round.
  const seqSteer = h.inbox.send(claudeUserLine('顺便看下日志'), { text: '顺便看下日志', actor: 'admin' });
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seqSteer }));
  appendFileSync(h.log, jsonl([
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: 'src/b.ts' } }] } },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:04Z';
  assert.equal(h.local.session(h.stage).rounds[1].thinkingTokens, undefined);

  appendFileSync(h.log, jsonl([
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'done' }] } },
    { type: 'control_request', request_id: 'hook-steer', request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '顺便看下日志' } } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'hook-steer', response: {} } },
    { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 512, estimated_tokens_delta: 512 },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:05Z';
  const duringSteer = h.local.session(h.stage);
  assert.equal(duringSteer.rounds.length, 2);
  assert.deepEqual(duringSteer.rounds[1].inputs.map(i => i.seq), [seq2, seqSteer]);
  assert.equal(duringSteer.rounds[1].thinkingTokens, 512);
  assert.deepEqual(duringSteer.pendingInputs.map(i => i.seq), [seq3]);

  appendFileSync(h.log, jsonl([
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '顺便看下日志' }] }, isReplay: true },
    { type: 'assistant', message: { content: [{ type: 'text', text: '已排查完成。\n\n状态：完成' }] } },
    { type: 'result', subtype: 'success', is_error: false, duration_ms: 4000, result: '已排查完成。\n\n状态：完成' },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:06Z';
  const afterRound2 = h.local.session(h.stage);
  assert.equal(afterRound2.rounds[1].state, 'review');
  assert.equal(afterRound2.rounds[1].thinkingTokens, undefined, 'settled round must never retain thinkingTokens');
  assert.deepEqual(afterRound2.rounds[1].inputs.map(i => i.seq), [seq2, seqSteer]);
  assert.deepEqual(afterRound2.pendingInputs.map(i => i.seq), [seq3]);
  assert.deepEqual(afterRound2.rounds.map(({ diff, ...round }) => round), h.full().rounds);

  // Round 3: User interrupts BEFORE delayed user isReplay ever arrives; seq3 must stay attached to interrupted round 3 (not leaked back to pendingInputs).
  appendFileSync(h.log, jsonl([
    { type: 'control_request', request_id: 'hook-3', request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '目前做到哪里了' } } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'hook-3', response: {} } },
    { type: 'system', subtype: 'init', model: 'vm2api/claude-opus-5-5' },
    { type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-99', response: { still_queued: [] } } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    { type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 15000, result: '', errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=end_turn'] },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:07Z';
  const afterEarlyInterrupt = h.local.session(h.stage);
  assert.equal(afterEarlyInterrupt.rounds.length, 3);
  assert.equal(afterEarlyInterrupt.rounds[2].state, 'interrupted');
  assert.deepEqual(afterEarlyInterrupt.rounds[2].inputs.map(i => i.seq), [seq3]);
  assert.deepEqual(afterEarlyInterrupt.pendingInputs, []);
  assert.deepEqual(afterEarlyInterrupt.rounds.map(({ diff, ...round }) => round), h.full().rounds);

  // Maintenance command /compact matched on UserPromptSubmit must NOT open a business round or leak thinkingTokens.
  const seqCompact = h.inbox.send(claudeUserLine('/compact'), { text: '/compact', actor: 'admin', kind: 'command', commandName: 'compact' });
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seqCompact }));
  appendFileSync(h.log, jsonl([
    { type: 'control_request', request_id: 'hook-compact', request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '/compact' } } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'hook-compact', response: {} } },
    { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 99, estimated_tokens_delta: 99 },
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 8000 } },
    { type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name><command-message>compact</command-message><command-args/>' }, isReplay: true },
    { type: 'result', subtype: 'success', is_error: false, result: 'Compacted.' },
  ]));
  h.stage.updatedAt = '2026-11-20T00:00:08Z';
  const afterCompact = h.local.session(h.stage);
  assert.equal(afterCompact.rounds.length, 3, 'maintenance command matched via UserPromptSubmit must not create a business round');
  assert.equal(afterCompact.systemEvents?.at(-1)?.command, 'compact');
  assert.equal(afterCompact.systemEvents?.at(-1)?.status, 'ok');
});

// 2026-11-26 真实会话：打断一轮后 CLI 写出 error_during_execution，errors 里只有内部诊断行，曾被当成 Claude 的结论显示
test('claude-code: an interrupted round has no conclusion, and internal diagnostics never become one', () => {
  const entries = [
    { seq: 1, kind: 'prompt', at: '2026-11-26T07:50:00.000Z', text: '先确认现状', line: claudeUserLine('先确认现状') },
    { seq: 2, at: '2026-11-26T07:53:50.830Z', text: '再优化一下方案 A', line: claudeUserLine('再优化一下方案 A') },
    { seq: 3, kind: 'interrupt', at: '2026-11-26T08:11:01.118Z', line: JSON.stringify({ type: 'control_request', request_id: 'interrupt-3', request: { subtype: 'interrupt' } }) },
  ];
  const log = jsonl([
    claudeUserLine('先确认现状'),
    { type: 'result', subtype: 'success', is_error: false, result: '现状已确认。\n\n状态：完成', duration_ms: 300 },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '再优化一下方案 A' }] }, isReplay: true, timestamp: '2026-11-26T07:53:50.903Z' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'cp a b' } }] } },
    { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'ok', is_error: false }] } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-3', response: { still_queued: [] } } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, timestamp: '2026-11-26T08:11:01.173Z' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: 'tool_use', terminal_reason: 'aborted_streaming',
      errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'], duration_ms: 1030276 },
  ]);
  const parsed = parseSessionRounds(log, entries, 3);
  assert.equal(parsed.rounds.length, 2);
  assert.equal(parsed.rounds[1].state, 'interrupted');
  assert.equal(parsed.rounds[1].conclusion, '', 'an interrupted round must not show CLI diagnostics as the conclusion');
  assert.deepEqual(parsed.pendingInputs, []);

  // 真正出错的一轮照常给出错误，只去掉诊断行
  const failed = parseSessionRounds(jsonl([
    claudeUserLine('先确认现状'),
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['API Error: 529 overloaded', '[ede_diagnostic] result_type=assistant'], duration_ms: 10 },
  ]), entries.slice(0, 1), 1);
  assert.equal(failed.rounds[0].state, 'interrupted');
  assert.equal(failed.rounds[0].conclusion, 'API Error: 529 overloaded');
});

// 回显格式认不出时（CLI 以后换了展开格式），不能让这条输入永远挂在待处理里、会话一直显示运行中
test('claude-code: an unrecognised replay echo still settles the earliest pending follow-up in order', t => {
  const h = fixture(t, 'claude-code');
  const seq1 = h.prompt('先确认现状');
  appendFileSync(h.log, jsonl([
    claudeUserLine('先确认现状'),
    { type: 'result', result: '现状已确认。\n\n状态：完成', is_error: false, duration_ms: 300 },
  ]));
  // 回显先于对应 inbox 条目被核心读到：增量解析先记下这条回显，条目到了再整段重放
  const echoedAt = new Date(Date.now() + 60_000).toISOString();
  appendFileSync(h.log, jsonl([
    { type: 'user', message: { role: 'user', content: '<future-envelope skill="future-skill">讨论方案</future-envelope>' }, isReplay: true, timestamp: echoedAt },
    { type: 'result', result: '先问两个问题。\n\n状态：等你回答', is_error: false, duration_ms: 200 },
  ]));
  h.stage.updatedAt = '2026-11-26T00:00:01Z';
  assert.equal(h.local.session(h.stage).rounds[1].inputs.length, 0);
  const seq2 = h.inbox.send(claudeUserLine('/future-skill 讨论方案'), { text: '/future-skill 讨论方案', actor: 'admin' });
  writeFileSync(join(h.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq2 }));
  h.stage.updatedAt = '2026-11-26T00:00:02Z';
  const settled = h.local.session(h.stage);
  assert.equal(settled.state, 'question', 'the session must not stay running after the round ended');
  assert.deepEqual(settled.pendingInputs, []);
  assert.deepEqual(settled.rounds.map(round => round.inputs.map(input => input.seq)), [[seq1], [seq2]]);
  assert.equal(settled.rounds[1].inputs[0].text, '/future-skill 讨论方案');
  assert.deepEqual(settled.rounds.map(({ diff, ...round }) => round), h.full().rounds);

  // 回显早于输入写入时刻：那条输入是之后才发的，不能算进旧轮次
  const early = parseSessionRounds(jsonl([
    { type: 'user', message: { role: 'user', content: '<future-envelope>旧消息</future-envelope>' }, isReplay: true, timestamp: '2026-11-26T08:00:00.000Z' },
    { type: 'result', result: '好的。\n\n状态：完成', is_error: false },
  ]), [{ seq: 5, at: '2026-11-26T08:05:00.000Z', text: '新消息', line: claudeUserLine('新消息') }], 5);
  assert.deepEqual(early.pendingInputs.map(input => input.seq), [5]);
  assert.equal(early.rounds[0].inputs.length, 0);
});

test('claude-code: mid-turn auto-compact emits a compact step inside the round without affecting manual /compact turns', () => {
  const entries = [
    { seq: 1, at: '2026-11-27T00:00:00Z', kind: 'prompt', text: '分析整套流程', line: claudeUserLine('分析整套流程') },
    { seq: 2, at: '2026-11-27T00:01:00Z', kind: 'command', commandName: 'compact', text: '/compact', line: claudeUserLine('/compact') },
  ];
  const log = jsonl([
    claudeUserLine('分析整套流程'),
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', post_tokens: 18000 } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '继续执行中' }] } },
    { type: 'result', result: '已完成。\n状态：完成', is_error: false, duration_ms: 500 },
    // 手动 /compact 不应污染轮次或创建空轮次
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', post_tokens: 8000 } },
    { type: 'result', result: '', is_error: false, duration_ms: 200 },
  ]);
  const parsed = parseSessionRounds(log, entries, 2);
  assert.equal(parsed.rounds.length, 1);
  assert.equal(parsed.rounds[0].steps[0].kind, 'compact');
  assert.equal(parsed.rounds[0].steps[0].name, '上下文已自动压缩');
  assert.equal(parsed.rounds[0].steps[0].status, 'ok');
  assert.equal(parsed.rounds[0].steps[1].kind, 'text');
  assert.equal(parsed.rounds[0].conclusion, '已完成。');

  // Terminal JSONL recovery also surfaces mid-turn compact_boundary once
  const terminalLog = jsonl([
    { type: 'user', sessionId: 'sid-1', timestamp: '2026-11-27T00:02:00Z', message: { role: 'user', content: '终端继续' } },
    { type: 'system', subtype: 'compact_boundary', sessionId: 'sid-1', timestamp: '2026-11-27T00:02:10Z' },
    { type: 'system', subtype: 'compact_boundary', sessionId: 'sid-1', timestamp: '2026-11-27T00:02:11Z' },
    { type: 'assistant', sessionId: 'sid-1', timestamp: '2026-11-27T00:02:20Z', message: { content: [{ type: 'text', text: '终端已完成\n状态：完成' }] } },
  ]);
  const terminalRounds = parseClaudeProjectRounds(terminalLog, 'sid-1', '2026-11-27T00:01:50Z', '2026-11-27T00:03:00Z');
  assert.equal(terminalRounds.length, 1);
  assert.equal(terminalRounds[0].steps.filter(s => s.kind === 'compact').length, 1);
});

test('codex: active long turn reads only appended bytes, retains prior snapshots, and reconciles rollout lazily on settle', t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-replay-codex-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const codexHome = join(root, '.codex');
  const rolloutDir = join(codexHome, 'sessions', '2026', '11', '30');
  mkdirSync(rolloutDir, { recursive: true });
  const threadId = 'thread-inc-1';
  const rolloutPath = join(rolloutDir, `rollout-2026-11-30T00-00-00-${threadId}.jsonl`);
  writeFileSync(rolloutPath, jsonl([
    { timestamp: '2026-11-30T00:00:00Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
    { timestamp: '2026-11-30T00:00:01Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '长任务' }] } } },
  ]));

  const stage = { id: 'codex-replay-stage', attempts: 1, status: 'claimed', updatedAt: '2026-11-30T00:00:00Z' };
  const dir = join(dataDir, 'control', `${stage.id}-a1`);
  const log = stageLogPath(dataDir, stage.id, 1);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  const inbox = new AttemptInbox(dir);
  writeFileSync(log, '');
  writeFileSync(join(dir, 'local.json'), JSON.stringify({
    engine: 'codex', controlDir: dir, sessionId: threadId,
    worktree: root, branch: 'fixture', base: 'fixture', startedAt: stage.updatedAt,
  }));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify({ threadId, sessionPath: rolloutPath, settledStartSeq: 0 }));

  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees'), env: { CODEX_HOME: codexHome } });
  const seq = inbox.send(id => JSON.stringify({ id, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: '长任务' }] } }), {
    text: '长任务', kind: 'prompt', method: 'turn/start',
  });
  const rows = [
    { id: seq, result: { turn: { id: 't1' } } },
    { method: 'turn/started', params: { turn: { id: 't1' } } },
  ];
  for (let i = 0; i < 200; i++) {
    const id = `cmd-${i}`;
    const output = '完整输出行\n'.repeat(1000);
    rows.push(
      { method: 'item/started', params: { turnId: 't1', item: { id, type: 'commandExecution', command: `cat f-${i}.txt`, cwd: root, commandActions: [{ type: 'read' }], status: 'inProgress' } } },
      { method: 'item/completed', params: { turnId: 't1', item: { id, type: 'commandExecution', command: `cat f-${i}.txt`, cwd: root, commandActions: [{ type: 'read' }], status: 'completed', aggregatedOutput: output, exitCode: 0 } } },
    );
  }
  appendFileSync(log, jsonl(rows));
  const before = local.session(stage);
  assert.equal(before.rounds.length, 1);
  assert.equal(before.rounds[0].steps.length, 200);
  assert.equal(before.rounds[0].inputs[0].delivered, false);

  let bytesRead = 0;
  const origReadRange = local.readLogRange.bind(local);
  local.readLogRange = (...args) => { const res = origReadRange(...args); bytesRead += Buffer.byteLength(res); return res; };

  // Appending reasoning delta + agent delta reads only appended bytes and never mutates `before`.
  const tail = jsonl([
    { method: 'item/started', params: { turnId: 't1', item: { id: 'rs-1', type: 'reasoning', summary: [] } } },
    { method: 'item/reasoning/summaryTextDelta', params: { turnId: 't1', itemId: 'rs-1', delta: '先核对日志格式' } },
    { method: 'item/reasoning/summaryPartAdded', params: { turnId: 't1', itemId: 'rs-1', summaryIndex: 1 } },
    { method: 'item/reasoning/summaryTextDelta', params: { turnId: 't1', itemId: 'rs-1', delta: '再输出结论' } },
    { method: 'item/agentMessage/delta', params: { turnId: 't1', itemId: 'ans-1', delta: '仍在处理' } },
  ]);
  appendFileSync(log, tail);
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
  stage.updatedAt = '2026-11-30T00:00:01Z';

  const after = local.session(stage);
  assert.equal(before.rounds[0].steps.length, 200, 'later append must not mutate previously returned Codex snapshot');
  assert.equal(before.rounds[0].inputs[0].delivered, false);
  assert.equal(after.rounds[0].inputs[0].delivered, true);
  assert.ok(bytesRead < 8_192 + Buffer.byteLength(tail), `tiny Codex append reread ${bytesRead} bytes`);
  const reasoning = after.rounds[0].steps.find(s => s.kind === 'reasoning');
  assert.deepEqual(reasoning, { kind: 'reasoning', id: 'rs-1', name: '思考', text: '先核对日志格式\n再输出结论', status: 'running' });

  const fullActive = parseCodexSessionRounds(readFileSync(log, 'utf8'), inbox.entries(), inbox.acked(), readFileSync(rolloutPath, 'utf8'));
  assert.deepEqual(after.rounds.map(({ diff, ...r }) => r), fullActive.rounds);

  // Split partial line without trailing newline is handled cleanly before newline arrives.
  const partialLine = JSON.stringify({ method: 'item/agentMessage/delta', params: { turnId: 't1', itemId: 'ans-1', delta: '，即将结束' } });
  const mid = Math.floor(partialLine.length / 2);
  appendFileSync(log, partialLine.slice(0, mid));
  stage.updatedAt = '2026-11-30T00:00:02Z';
  assert.equal(local.session(stage).rounds[0].steps.at(-1).text, '仍在处理');
  appendFileSync(log, `${partialLine.slice(mid)}\n`);
  stage.updatedAt = '2026-11-30T00:00:03Z';
  assert.equal(local.session(stage).rounds[0].steps.at(-1).text, '仍在处理，即将结束');

  // On turn completion, rollout reconciles policy-refused tool calls absent from app-server notifications.
  appendFileSync(rolloutPath, jsonl([
    { timestamp: '2026-11-30T00:00:04Z', type: 'response_item', payload: { type: 'function_call', call_id: 'refused-1', name: 'exec_command', arguments: '{"cmd":"blocked"}' } },
    { timestamp: '2026-11-30T00:00:04Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'refused-1', output: 'approval policy is Never' } },
    { timestamp: '2026-11-30T00:00:05Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '全部完成\n状态：完成' } },
  ]));
  appendFileSync(log, jsonl([
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'rs-1', type: 'reasoning', summary: ['先核对日志格式', '再输出结论'] } } },
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'rs-empty', type: 'reasoning', summary: [] } } },
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'ans-1', type: 'agentMessage', text: '全部完成\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed', durationMs: 2500 } } },
  ]));
  stage.updatedAt = '2026-11-30T00:00:05Z';
  const settled = local.session(stage);
  const fullSettled = parseCodexSessionRounds(readFileSync(log, 'utf8'), inbox.entries(), inbox.acked(), readFileSync(rolloutPath, 'utf8'));
  assert.deepEqual(settled.rounds.map(({ diff, ...r }) => r), fullSettled.rounds);
  assert.equal(settled.rounds[0].state, 'review');
  assert.equal(settled.rounds[0].conclusion, '全部完成');
  assert.equal(settled.rounds[0].steps.some(s => s.id === 'refused-1'), true, 'settled rollout reconciliation restores refused tool call');
  assert.equal(settled.rounds[0].steps.filter(s => s.kind === 'reasoning').length, 1, 'empty reasoning item is omitted and non-empty reasoning stays ok');
  assert.equal(settled.rounds[0].steps.find(s => s.kind === 'reasoning').status, 'ok');

  // Log truncation safely falls back to full rebuild.
  writeFileSync(log, '');
  stage.updatedAt = '2026-11-30T00:00:06Z';
  assert.equal(local.session(stage).rounds.length, 0);
});
