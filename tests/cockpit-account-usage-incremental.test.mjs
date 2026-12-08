import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectAccountUsageSummaries, getLastAccountUsageLogBytesRead } from '../src/task-center/account-usage.ts';

test('P1 #7: incremental usage ledger reads only appended bytes on multi-MB log and preserves lifetime totals after log expiration', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yanshi-usage-inc-'));
  try {
    const nowMs = Date.parse('2026-12-06T12:00:00.000Z');
    const at = '2026-12-06T11:30:00.000Z';
    const controlDir = join(dataDir, 'control', 'st-big-a1');
    const logDir = join(dataDir, 'logs', 'st-big');
    mkdirSync(join(controlDir, 'inbox'), { recursive: true });
    mkdirSync(logDir, { recursive: true });

    writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
      engine: 'claude-code',
      accountId: 'acc-1',
      runtimeModel: 'claude-sonnet-4-6',
      startedAt: at,
    }));
    writeFileSync(join(controlDir, 'inbox', '1.json'), JSON.stringify({ seq: 1, kind: 'prompt', at }));

    // Build an ~2 MB Claude log (plenty big to distinguish full reread vs incremental delta)
    const fillerLine = `${JSON.stringify({ type: 'assistant', message: { id: 'pad', content: [{ type: 'text', text: 'A'.repeat(4000) }] } })}\n`;
    const logPath = join(logDir, 'attempt-1.log');
    const initialChunks = [
      `${JSON.stringify({ type: 'system', model: 'claude-sonnet-4-6' })}\n`,
      fillerLine.repeat(500),
      `${JSON.stringify({ type: 'result', timestamp: at, usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, total_cost_usd: 0.05 })}\n`,
    ];
    writeFileSync(logPath, initialChunks.join(''));

    const accounts = [{
      id: 'acc-1',
      engine: 'claude-code',
      kind: 'oauth',
      label: 'Claude Primary',
      sortOrder: 0,
      enabled: true,
      routeKind: 'official',
      secretConfigured: false,
      status: 'ready',
      createdAt: at,
      updatedAt: at,
    }];

    // 1. Initial collection reads the log and writes persisted ledger
    const first = collectAccountUsageSummaries({ dataDir, accounts, nowMs }).get('acc-1');
    assert.equal(first.total.tokens, 1500);
    assert.equal(first.total.costUsd, 0.05);
    const firstBytes = getLastAccountUsageLogBytesRead();
    assert.ok(firstBytes > 2_000_000, `initial scan should read full log, got ${firstBytes}`);
    assert.equal(existsSync(join(dataDir, 'account-usage-ledger.json')), true, 'ledger persisted on disk');

    // 2. Unchanged log reads 0 bytes
    const second = collectAccountUsageSummaries({ dataDir, accounts, nowMs }).get('acc-1');
    assert.equal(second.total.tokens, 1500);
    assert.equal(getLastAccountUsageLogBytesRead(), 0, 'unchanged log must read 0 bytes');

    // 3. Appending a small result line reads ONLY the appended bytes, NOT the 2 MB prefix!
    const appendedLine = `${JSON.stringify({ type: 'result', timestamp: at, usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, total_cost_usd: 0.02 })}\n`;
    const appendedBytes = Buffer.byteLength(appendedLine, 'utf8');
    appendFileSync(logPath, appendedLine);

    const third = collectAccountUsageSummaries({ dataDir, accounts, nowMs }).get('acc-1');
    assert.equal(third.total.tokens, 1800);
    assert.equal(third.total.costUsd, 0.07);
    assert.equal(getLastAccountUsageLogBytesRead(), appendedBytes, 'incremental scan must read ONLY newly appended bytes');

    // 4. After log expiration / deletion (retention), lifetime total does NOT shrink!
    rmSync(logPath, { force: true });
    rmSync(controlDir, { recursive: true, force: true });
    const afterRetention = collectAccountUsageSummaries({ dataDir, accounts, nowMs }).get('acc-1');
    assert.equal(afterRetention.total.tokens, 1800, 'lifetime total must survive log deletion');
    assert.equal(afterRetention.total.costUsd, 0.07, 'lifetime cost must survive log deletion');
    assert.equal(getLastAccountUsageLogBytesRead(), 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
