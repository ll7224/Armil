import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';
import { agyPromptLine } from '../src/task-center/agy-live.ts';

for (const engine of ['claude-code', 'agy', 'codex']) {
  test(`${engine}: retained gzip logs preserve session rounds, pending inputs and snapshots across cache invalidation and core restart`, t => {
    const root = mkdtempSync(join(tmpdir(), 'cockpit-archived-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const stage = { id: 'archived-stage', attempts: 1, status: 'completed', updatedAt: '2026-11-22T00:00:00Z' };
    const dir = join(root, 'control', `${stage.id}-a1`);
    const inbox = new AttemptInbox(dir);
    const seq = inbox.send(n => engine === 'agy' ? agyPromptLine(n, 'fixture', '原始目标') : engine === 'codex'
      ? JSON.stringify({ id: n, method: 'turn/start', params: { input: [{ type: 'text', text: '原始目标' }] } }) : claudeUserLine('原始目标'),
    { text: '原始目标', kind: 'prompt', ...(engine === 'agy' ? { method: 'session/prompt' } : engine === 'codex' ? { method: 'turn/start' } : {}) });
    mkdirSync(join(dir, 'receipts'), { recursive: true });
    writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
    writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine, controlDir: dir, worktree: root, base: 'base', branch: 'fixture', startedAt: stage.updatedAt }));
    writeFileSync(join(dir, 'round-snapshots.json'), JSON.stringify({ version: 1, initialTree: 'base', rounds: [{ tree: 'tree', files: [{ path: 'guide.md', status: 'A', additions: 2, deletions: 0 }], totalFiles: [] }] }));
    const rows = engine === 'agy' ? [
      { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成核对\n状态：完成' } } } },
      { id: seq, result: { stopReason: 'end_turn' } },
    ] : engine === 'codex' ? [
      { id: seq, result: { turn: { id: 'turn-1' } } },
      { method: 'turn/started', params: { turn: { id: 'turn-1' } } },
      { method: 'item/completed', params: { turnId: 'turn-1', item: { id: 'answer', type: 'agentMessage', text: '完成核对\n状态：完成' } } },
      { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } },
    ] : [JSON.parse(claudeUserLine('原始目标')), { type: 'result', result: '完成核对\n状态：完成', is_error: false }];
    const log = `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
    const path = stageLogPath(root, stage.id, 1); mkdirSync(join(root, 'logs', stage.id), { recursive: true });
    writeFileSync(path, log);
    const options = { dataDir: root, worktreeDir: join(root, 'worktrees'), env: { CODEX_HOME: join(root, 'codex') } };
    const executor = new LocalStageExecutor(options);
    const baseline = executor.session(stage);
    assert.equal(baseline.rounds.length, 1);
    assert.equal(baseline.rounds[0].conclusion, '完成核对');
    assert.equal(baseline.rounds[0].inputs[0].delivered, true);
    assert.equal(baseline.pendingInputs.length, 0);
    assert.equal(baseline.rounds[0].diff.additions, 2);

    writeFileSync(`${path}.gz`, gzipSync(log)); rmSync(path);
    const afterRetention = executor.session(stage);
    assert.deepEqual(afterRetention.rounds, baseline.rounds, 'log rotation invalidates the cache without erasing old rounds');
    assert.deepEqual(afterRetention.pendingInputs, baseline.pendingInputs);
    const restarted = new LocalStageExecutor(options).session(stage);
    assert.deepEqual(restarted.rounds, baseline.rounds, 'a fresh core reads the archived log, not an empty history');
    assert.deepEqual(restarted.pendingInputs, baseline.pendingInputs);
  });
}
