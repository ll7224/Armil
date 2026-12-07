import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';

function writeSyntheticClaudeSession(dataDir, stageId, attempt, toolOutputText) {
  const controlDir = join(dataDir, 'control', `${stageId}-a${attempt}`);
  const inboxDir = join(controlDir, 'inbox');
  const receiptsDir = join(controlDir, 'receipts');
  const logDir = join(dataDir, 'logs', stageId);
  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(receiptsDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const now = '2026-12-06T12:00:00.000Z';
  writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
    engine: 'claude-code',
    controlDir,
    worktree: dataDir,
    sessionId: `sess-${stageId}`,
    permissionMode: 'auto',
    startedAt: now,
    relayPid: 99999991,
    cliPid: 99999992,
  }));
  writeFileSync(join(inboxDir, '1.json'), JSON.stringify({
    seq: 1,
    at: now,
    kind: 'prompt',
    actor: 'admin',
    text: `任务 ${stageId}`,
    line: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `任务 ${stageId}` }] } }),
  }));
  writeFileSync(join(receiptsDir, 'ack.json'), JSON.stringify({ seq: 1 }));
  writeFileSync(join(receiptsDir, 'state.json'), JSON.stringify({ exitedAt: now, exitCode: 0 }));

  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: `sess-${stageId}` }),
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: `任务 ${stageId}` } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'echo big' } }],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: toolOutputText }],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm2',
        role: 'assistant',
        content: [{ type: 'text', text: `完成 ${stageId}` }],
      },
    }),
    JSON.stringify({ type: 'result', subtype: 'success', result: `完成 ${stageId}` }),
  ];
  writeFileSync(join(logDir, `attempt-${attempt}.log`), `${lines.join('\n')}\n`);

  return {
    id: stageId,
    workItemId: `wi-${stageId}`,
    stageKey: 'session',
    agentId: 'claude',
    attempts: attempt,
    status: 'needs_attention',
    createdAt: now,
    updatedAt: now,
  };
}

test('P1 #5: attemptReplayCache enforces entry/byte budget, releases on archive/accept, and rebuilds archived session from disk on demand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-replay-budget-'));
  const maxBytes = 1024 * 1024; // 1 MiB budget
  const executor = new LocalStageExecutor({
    dataDir: dir,
    worktreeDir: join(dir, 'worktrees'),
    attemptReplayCacheMaxEntries: 10,
    attemptReplayCacheMaxBytes: maxBytes,
  });

  try {
    const bigOutput = 'X'.repeat(128 * 1024); // ~256 KiB UTF-16 per session
    const stages = [];
    for (let i = 0; i < 20; i++) {
      const stage = writeSyntheticClaudeSession(dir, `st-${i}`, 1, `${bigOutput}-${i}`);
      stages.push(stage);
      const view = executor.session(stage);
      assert.equal(view.rounds.length, 1);
      assert.match(view.rounds[0].conclusion ?? '', new RegExp(`完成 st-${i}`));
    }

    // Even before archiving, budget strictly caps retained entries and bytes
    const midStats = executor.getAttemptReplayCacheStats();
    assert.ok(midStats.entries <= 10, `expected <= 10 entries, got ${midStats.entries}`);
    assert.ok(midStats.bytes <= maxBytes, `expected bytes <= ${maxBytes}, got ${midStats.bytes}`);

    // Archiving all 20 sessions releases all replay cache entries
    for (const stage of stages) {
      await executor.stopForArchive(stage);
    }
    const afterArchive = executor.getAttemptReplayCacheStats();
    assert.equal(afterArchive.entries, 0, 'all archived sessions must be evicted from attemptReplayCache');
    assert.equal(afterArchive.bytes, 0, 'retained replay bytes must drop to 0 after archiving');

    // Opening an archived session later rebuilds its full history from disk cleanly
    const rebuilt = executor.session(stages[0]);
    assert.equal(rebuilt.rounds.length, 1);
    assert.equal(rebuilt.rounds[0].conclusion, '完成 st-0');
    assert.ok(rebuilt.rounds[0].steps.some(s => (s.output ?? '').includes('XXX')));

    // Accepting also releases replay cache
    executor.markParkedAccepted(stages[0]);
    const afterAccept = executor.getAttemptReplayCacheStats();
    assert.equal(afterAccept.entries, 0, 'markParkedAccepted must evict replay cache');
    assert.equal(afterAccept.bytes, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
