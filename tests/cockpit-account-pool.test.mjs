import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector, parseCooldownUntilFromError } from '../src/task-center/account-pool.ts';
import { classifyRuntimeAlert, LocalModelCatalog } from '../src/task-center/session-model.ts';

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
    dir,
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

test('AC-01: provider rejection does not expire, cool down, or rotate a healthy account', t => {
  const { dir, registry, selector } = setupPool(t);
  const catalog = new LocalModelCatalog(dir, { env: { HOME: dir, CODEX_HOME: dir } });
  t.after(() => catalog.stop());
  const host = registry.ensureHostDefaultAccount('codex', { routeKind: 'relay', status: 'ready' });
  for (const error of [
    'unexpected status 403 Forbidden: xingchi (HTTP 403, client_not_allowed, request id: abc)',
    'HTTP 403 Forbidden: access denied',
    'HTTP 403 Unauthorized: blocked by workspace policy',
    'HTTP 403 Forbidden: cannot read billing profile',
    '⚠ PERMISSION_DENIED (code 403): policy restriction',
    'unexpected status 404 Not Found: ChatGPT is switched off in Magpie, so "model-x" is not served',
  ]) {
    const outcome = selector.recordRuntimeFailure('codex', host.id, error);
    catalog.recordRuntimeAlert('codex', error);
    const alert = catalog.engineStatus('codex').lastRuntimeAlert;
    assert.equal(alert.code, 'provider_error');
    assert.equal(alert.summary, outcome.summary);
    assert.equal(outcome.code, 'provider_error');
    assert.equal(outcome.transitioned, 'none');
    assert.equal(registry.getAccount(host.id).status, 'ready');
    assert.equal(selector.pickAccount({ engine: 'codex' }).account.id, host.id);
  }
  const quota = { kind: 'quota', summary: '触发模型限额或频率限制' };
  const truncated = '⚠ PERMISSION_DENIED (code 403): ...';
  assert.equal(classifyRuntimeAlert(truncated, quota).code, 'quota_exceeded', '不要二次猜测回放器已确认的故障');
  assert.equal(selector.recordRuntimeFailure('codex', host.id, 'HTTP 401 Unauthorized').transitioned, 'auth_expired');
});

test('relay auth_expired recovery: 403 quota errors cool down, and allowAuthExpiredRetry probes non-OAuth accounts without bypassing OAuth', t => {
  // 1. 403 with explicit quota/balance wording classifies as quota_exceeded (temporary cooling), while api_key_expired remains auth_expired
  assert.equal(classifyRuntimeAlert('API Error: 403 insufficient_quota: credit balance is too low')?.code, 'quota_exceeded');
  assert.equal(classifyRuntimeAlert('HTTP 403: 账号额度不足，请充值')?.code, 'quota_exceeded');
  assert.equal(classifyRuntimeAlert('Failed to authenticate. API Error: 403 vm2api: API key has expired (HTTP 403, api_key_expired)')?.code, 'auth_expired');

  const { registry, selector } = setupPool(t);
  const hostRelay = registry.ensureHostDefaultAccount('claude-code', { routeKind: 'relay', status: 'ready' });
  const failRes = selector.recordRuntimeFailure(
    'claude-code',
    hostRelay.id,
    'Failed to authenticate. API Error: 403 vm2api: API key has expired (HTTP 403, api_key_expired)',
  );
  assert.equal(failRes.transitioned, 'auth_expired');

  // Default pickAccount still refuses auth_expired
  const blocked = selector.pickAccount({ engine: 'claude-code' });
  assert.equal(blocked.kind, 'none');
  assert.match(blocked.reason, /恢复就绪|额度|密钥/);

  // Explicit session retry (allowAuthExpiredRetry) probes externally managed host_default / relay accounts
  const retried = selector.pickAccount({ engine: 'claude-code', allowAuthExpiredRetry: true });
  assert.equal(retried.kind, 'picked');
  assert.equal(retried.account.id, hostRelay.id);

  const pinnedRetried = selector.pickAccount({
    engine: 'claude-code',
    sessionAccountId: hostRelay.id,
    sessionAccountPinned: true,
    allowAuthExpiredRetry: true,
  });
  assert.equal(pinnedRetried.kind, 'picked');
  assert.equal(pinnedRetried.account.id, hostRelay.id);

  // If another ready account exists with rotation enabled, prefer the ready account over auth_expired
  const healthyRelay = registry.createAccount({ engine: 'claude-code', kind: 'relay', label: '健康中转', baseUrl: 'https://ok.example.com', apiKey: 'k2' });
  registry.updateEngine('claude-code', { rotationEnabled: true, acknowledgeTos: true });
  const preferHealthy = selector.pickAccount({ engine: 'claude-code', allowAuthExpiredRetry: true });
  assert.equal(preferHealthy.kind, 'picked');
  assert.equal(preferHealthy.account.id, healthyRelay.id);

  // Managed isolated OAuth accounts still require explicit re-login even with allowAuthExpiredRetry
  const oauth = registry.createAccount({ engine: 'agy', kind: 'oauth', label: 'OAuth 1', accountKey: 'sub:o1', status: 'ready' });
  registry.markAccountAuthExpired(oauth.id, '401 unauthorized');
  const oauthBlocked = selector.pickAccount({ engine: 'agy', allowAuthExpiredRetry: true });
  assert.equal(oauthBlocked.kind, 'none');
});
