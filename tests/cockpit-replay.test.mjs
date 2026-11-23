import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';
import { parseSessionRounds } from '../src/task-center/session.ts';
import { agyPromptLine, parseAgySessionRounds } from '../src/task-center/agy-live.ts';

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
