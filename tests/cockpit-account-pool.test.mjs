import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector, parseCooldownUntilFromError } from '../src/task-center/account-pool.ts';

function setupPool(t, quotas = new Map()) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-os-ap04-pool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'task-center.db'));
  t.after(() => db.close());
  let clock = Date.parse('2026-12-02T00:00:00.000Z');
  const registry = new EngineAccountRegistry({ db, dataDir: dir, now: () => clock });
  const selector = new AccountPoolSelector({
    registry,
    getQuota: (engine, id) => quotas.get(`${engine}:${id}`),
    now: () => clock,
  });
  return {
    registry,
    selector,
    advanceMs: ms => { clock += ms; },
  };
}

test('AP-04: parseCooldownUntilFromError extracts agy reset duration and falls back cleanly for Claude', () => {
  const base = Date.parse('2026-12-02T00:00:00.000Z');
  assert.equal(
    parseCooldownUntilFromError('⚠ Individual quota reached. Resets in 2h30m.', 'agy', base),
    '2026-12-02T02:30:00.000Z',
  );
  assert.equal(
    parseCooldownUntilFromError('429 Too Many Requests', 'claude-code', base),
    '2026-12-02T00:30:00.000Z',
  );
});

test('AP-04: priority sticky, quota strategy, preempt threshold, project blockRelays/pin, and passive Claude cooldown', t => {
  const quotas = new Map();
  const { registry, selector, advanceMs } = setupPool(t, quotas);

  const a1 = registry.createAccount({ engine: 'agy', kind: 'oauth', label: '主力号', accountKey: 'sub:1', status: 'ready' });
  const a2 = registry.createAccount({ engine: 'agy', kind: 'oauth', label: '备用号', accountKey: 'sub:2', status: 'ready' });
  const relay = registry.createAccount({ engine: 'agy', kind: 'relay', label: '中转兜底', baseUrl: 'https://relay.example.com', apiKey: 'k1' });

  // Priority sticky picks active account a1
  assert.equal(selector.pickAccount({ engine: 'agy' }).account.id, a1.id);

  // Enable rotation + 95% preempt threshold
  registry.updateEngine('agy', { rotationEnabled: true, acknowledgeTos: true, rotationStrategy: 'priority', rotationPreemptPercent: 95 });
  quotas.set(`agy:${a1.id}`, { windows: [{ label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 97 }] });
  quotas.set(`agy:${a2.id}`, { windows: [{ label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 20 }] });

  const preempted = selector.pickAccount({ engine: 'agy', modelHint: 'gemini-4-neon' });
  assert.equal(preempted.kind, 'picked');
  assert.equal(preempted.account.id, a2.id);
  assert.equal(preempted.preemptedFrom, a1.id);

  // Quota strategy picks highest remaining 5h
  registry.updateEngine('agy', { rotationStrategy: 'quota' });
  quotas.set(`agy:${a1.id}`, { windows: [{ label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 60 }] });
  quotas.set(`agy:${a2.id}`, { windows: [{ label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 15 }] });
  assert.equal(selector.pickAccount({ engine: 'agy', modelHint: 'gemini-4-neon' }).account.id, a2.id);

  // Project blockRelays prevents fallback to relay when both official accounts are cooling
  registry.setProjectPolicy('corp', 'agy', { mode: 'inherit', blockRelays: true });
  selector.recordRuntimeFailure('agy', a1.id, 'Individual quota reached. Resets in 10m');
  selector.recordRuntimeFailure('agy', a2.id, 'Individual quota reached. Resets in 20m');

  const corpPick = selector.pickAccount({ engine: 'agy', projectId: 'corp' });
  assert.equal(corpPick.kind, 'none');
  // Personal project without blockRelays cleanly falls back to relay!
  const personalPick = selector.pickAccount({ engine: 'agy', projectId: 'personal' });
  assert.equal(personalPick.kind, 'picked');
  assert.equal(personalPick.account.id, relay.id);

  // Cooldown expires after 11 minutes -> a1 recovers automatically
  advanceMs(11 * 60_000);
  const recovered = selector.pickAccount({ engine: 'agy', projectId: 'corp' });
  assert.equal(recovered.kind, 'picked');
  assert.equal(recovered.account.id, a1.id);

  // Claude passive 429 cooldown
  const c1 = registry.createAccount({ engine: 'claude-code', kind: 'oauth', label: 'Claude 1', accountKey: 'sub:c1', status: 'ready' });
  const c2 = registry.createAccount({ engine: 'claude-code', kind: 'oauth', label: 'Claude 2', accountKey: 'sub:c2', status: 'ready' });
  const failRes = selector.recordRuntimeFailure('claude-code', c1.id, 'Error 429 rate_limit_error');
  assert.equal(failRes.transitioned, 'cooling');
  assert.equal(selector.pickAccount({ engine: 'claude-code' }).kind, 'none');
  assert.equal(selector.pickAccount({ engine: 'claude-code', sessionAccountPinned: true, sessionAccountId: c1.id }).kind, 'none');
  registry.updateEngine('claude-code', { rotationEnabled: true, acknowledgeTos: true });
  assert.equal(selector.pickAccount({ engine: 'claude-code' }).account.id, c2.id);
});
