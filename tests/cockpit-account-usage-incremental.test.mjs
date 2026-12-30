import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { agyTranscriptPath } from '../src/task-center/agy-live.ts';
import { collectAccountUsageSummaries, getLastAccountUsageLogBytesRead, hasMemoryOnlyUsage, publishUsage, scanUsage, usagePublication } from '../src/task-center/account-usage.ts';
import { InteractiveIndex } from '../src/task-center/interactive-index.ts';

test('账本不能落盘且源日志已到期时，侧栏不得用旧盘上数据抹掉主线程的累计用量', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ledger-failure-'));
  const index = new InteractiveIndex(dataDir);
  t.after(async () => { await index.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  const dir = join(dataDir, 'control', 'st-a1');
  const log = join(dataDir, 'logs', 'st', 'attempt-1.log');
  for (const folder of [dir, dirname(log), join(dataDir, 'account-usage-ledger.json')]) mkdirSync(folder, { recursive: true });
  const query = { dataDir, accounts: [{ id: 'a', engine: 'agy' }] };
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'agy', accountId: 'a', startedAt: new Date().toISOString() }));
  writeFileSync(log, '{"result":{"usage":{"inputTokens":10,"outputTokens":2}}}\n');
  assert.equal(collectAccountUsageSummaries(query).get('a').total.tokens, 12);
  assert.ok(hasMemoryOnlyUsage(dataDir));
  rmSync(log);
  assert.equal(publishUsage(dataDir, usagePublication(dataDir), '{"attempts":{}}'), false);
  assert.equal(index.usage('account', query).get('a').total.tokens, 12);
  assert.equal(index.pendingUsage, undefined);
});

test('后台聚合只读；同步账号详情已记的新消耗不可被迟到的旧账本覆盖', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'armil-ledger-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dir = join(dataDir, 'control', 'st-a1');
  const log = join(dataDir, 'logs', 'st', 'attempt-1.log');
  const query = { dataDir, accounts: [{ id: 'a', engine: 'agy' }] };
  for (const folder of [dir, dirname(log)]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'agy', accountId: 'a', startedAt: new Date().toISOString() }));
  const row = '{"result":{"usage":{"inputTokens":10,"outputTokens":2}}}\n';
  writeFileSync(log, row);
  const atStart = usagePublication(dataDir);
  const old = scanUsage(query);
  assert.equal(old.summaries.get('a').total.tokens, 12);
  assert.equal(existsSync(join(dataDir, 'account-usage-ledger.json')), false);
  appendFileSync(log, row);
  assert.equal(collectAccountUsageSummaries(query).get('a').total.tokens, 24);
  assert.equal(publishUsage(dataDir, atStart, old.next), false);
  rmSync(log);
  assert.equal(collectAccountUsageSummaries(query).get('a').total.tokens, 24);
});

test('agy: empty transcript cursor coexists with ACP, detects late samples and does not double-charge', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'armil-usage-agy-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dir = join(dataDir, 'control', 'st-test-a1');
  const log = join(dataDir, 'logs', 'st-test', 'attempt-1.log');
  const trans = agyTranscriptPath(join(dir, 'agy-home'), 'sess');
  const at = '2026-12-30T04:00:00Z';
  for (const folder of [dirname(log), dirname(trans), join(dir, 'receipts')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'agy', sessionId: 'sess', accountId: 'a', startedAt: at, runtimeModel: 'gemini-2.5-pro' }));
  writeFileSync(join(dir, 'receipts', 'state.json'), JSON.stringify({ exitedAt: at }));
  const usage = n => JSON.stringify({ result: { usage: { inputTokens: n, outputTokens: 2 } } }) + '\n';
  writeFileSync(log, usage(5));
  const empty = JSON.stringify({ type: 'USER_INPUT', content: 'x'.repeat(1024 * 1024) }) + '\n';
  writeFileSync(trans, empty);
  const collect = () => collectAccountUsageSummaries({
    dataDir, accounts: [{ id: 'a', engine: 'agy' }], nowMs: Date.parse(at) + 1000,
  }).get('a').total.tokens;
  assert.equal(collect(), 7);
  assert.equal(collect(), 7);
  assert.equal(getLastAccountUsageLogBytesRead(), 0);
  appendFileSync(log, usage(3));
  assert.equal(collect(), 12);
  assert.equal(getLastAccountUsageLogBytesRead(), Buffer.byteLength(usage(3)));
  const row = n => JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: at, input_tokens: n, output_tokens: 1 }) + '\n';
  appendFileSync(trans, row(31).slice(0, -5));
  assert.equal(collect(), 12);
  appendFileSync(trans, row(31).slice(-5));
  assert.equal(collect(), 32);
  assert.ok(getLastAccountUsageLogBytesRead() < 1024, 'do not rescan the megabyte prefix');
  assert.equal(collect(), 32);
  assert.equal(getLastAccountUsageLogBytesRead(), 0);
  writeFileSync(trans, empty + row(41));
  assert.equal(collect(), 42, 'same-size correction');
  writeFileSync(trans, row(51));
  assert.equal(collect(), 52, 'truncated transcript');
  writeFileSync(trans, '{}\n');
  assert.equal(collect(), 12, 'confirmed replacement with no samples goes back to ACP');
  assert.equal(collect(), 12, 'no double counting after replacement');
  appendFileSync(trans, row(51));
  assert.equal(collect(), 52);
  rmSync(trans);
  assert.equal(collect(), 52, 'transcript retention must not resurrect fallback charges');
});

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
