import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { settleModelCall } from '../src/task-center/model-settlement.ts';
import { createModelProxyServer, ModelAccessRegistry } from '../src/task-center/model-proxy.ts';

const price = { provider: 'anthropic', model: 'm', inputPerMTok: 2, outputPerMTok: 10,
  cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 4 };
const usage = { inputTokens: 4, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 8637, cacheWrite1hTokens: 8637 };
const record = { projectId: 'p', provider: 'anthropic', model: 'm', statusCode: 200 };
function harness(t, { limit = 1, globalLimit = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'model-reservation-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'core.db'); const { db } = openDatabase(path); t.after(() => db.close());
  const config = { projects: ['p', 'q'].map(id => ({ id, name: id, workspaceDir: dir, budget: { limitUsd: limit },
    models: { anthropic: { apiKeyEnv: 'FAKE_KEY' } } })), budget: { globalLimitUsd: globalLimit },
    pricing: [price], reservation: { defaultMaxOutputTokens: 1000 } };
  const ledger = new BudgetLedger(db, config);
  const seed = (overrides = {}) => ledger.settle(undefined, { ...record, usage, costMicros: 34_596, metering: 'metered', ...overrides });
  return { path, db, config, ledger, seed };
}

test('legacy metered input totals set a persistent project/provider/model reservation floor', t => {
  const h = harness(t); h.seed();
  const huge = { ...usage, inputTokens: 1_000_000 };
  h.seed({ projectId: 'q', usage: huge }); h.seed({ model: 'other', usage: huge });
  h.seed({ provider: 'openai', usage: huge }); h.seed({ usage: huge, metering: 'estimated' });
  h.seed({ usage: huge, metering: 'unmeterable' });
  h.seed({ usage: { ...usage, inputTokens: 4, cacheReadTokens: 100, cacheWriteTokens: 9000 } });
  assert.equal(h.ledger.observedInputTokens('p', 'anthropic', 'm'), 9104);
  assert.equal(h.ledger.observedInputTokens('p', 'anthropic', 'unknown'), 0);
  const reopened = openDatabase(h.path).db; t.after(() => reopened.close());
  assert.equal(new BudgetLedger(reopened, h.config).observedInputTokens('p', 'anthropic', 'm'), 9104);
});

test('shared settlement keeps real fees and pauses the provider when they exceed a paid reservation', t => {
  const h = harness(t); const reserved = h.ledger.reserve('p', 296); assert.equal(reserved.ok, true);
  const outcome = settleModelCall(h.ledger, { reservationId: reserved.id, record, price, usage, completed: true, metered: true });
  assert.equal(outcome.costMicros, 34_596); assert.equal(outcome.metering, 'metered');
  assert.equal(outcome.reservationExceeded, true); assert.match(outcome.blockReason, /超出.*预留/);
  assert.equal(h.ledger.summary('p').spentUsd, 0.034596); assert.equal(h.ledger.summary('p').reservedUsd, 0);
  assert.match(new BudgetLedger(h.db, h.config).blockReason('p', 'anthropic'), /超出.*预留/);
  assert.equal(h.ledger.unblock('p', 'anthropic'), true);
  assert.equal(h.ledger.observedInputTokens('p', 'anthropic', 'm'), 8641, 'manual recovery does not erase the learned floor');
  const free = settleModelCall(h.ledger, { record, price, usage, completed: true, metered: false });
  assert.equal(free.reservationExceeded, undefined); assert.equal(h.ledger.blockReason('p', 'anthropic'), undefined);
});

async function proxy(t, h, fetchImpl, connection) {
  const access = new ModelAccessRegistry(), pauses = [];
  const server = createModelProxyServer({ config: h.config, ledger: h.ledger, access, env: { FAKE_KEY: 'fake-key' }, fetchImpl,
    onPause: (...args) => pauses.push(args) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const token = access.issue({ projectId: 'p', ...(connection ? { connection } : {}) });
  const call = (path = '/anthropic/v1/messages') => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', max_tokens: 16, messages: [{ role: 'user', content: 'Reply only OK.' }] }),
  });
  return { call, pauses };
}

test('normal proxy rejects the known 8637-cache-write case before upstream with only $0.01 left', async t => {
  for (const global of [false, true]) {
    const h = harness(t, { limit: global ? 1 : 0.044596, globalLimit: global ? 0.044596 : 1 }); h.seed();
    let calls = 0;
    const p = await proxy(t, h, async () => { calls++; throw new Error('must not call upstream'); });
    const response = await p.call(); assert.equal(response.status, 403); assert.match((await response.json()).error.message, /预算/);
    assert.equal(calls, 0); assert.equal(p.pauses[0][3].micros, 34_724);
    assert.equal(h.ledger.summary('p').recent.length, 1); assert.equal(h.ledger.summary('p').reservedUsd, 0);
  }
});

test('connection prices reprice the learned input floor and exact available budget can run', async t => {
  const h = harness(t, { limit: 0.104044 }); h.seed(); let calls = 0;
  const connectionPrice = { ...price, outputPerMTok: 20, cacheWrite1hPerMTok: 8 };
  const p = await proxy(t, h, async () => {
    calls++; assert.equal(h.ledger.summary('p').reservedUsd, 0.069448);
    return new Response(JSON.stringify({ usage: { input_tokens: 4, output_tokens: 4 } }), { headers: { 'content-type': 'application/json' } });
  }, { connectionId: 'relay', provider: 'anthropic', upstream: { apiKeyEnv: 'FAKE_KEY', headers: {} }, prices: [connectionPrice] });
  assert.equal((await p.call()).status, 200); assert.equal(calls, 1);
  assert.equal(h.ledger.summary('p').reservedUsd, 0); assert.equal(h.ledger.blockReason('p', 'anthropic'), undefined);
});

test('a first unexpected overrun pauses normal proxy calls, including after ledger recreation', async t => {
  const h = harness(t); let calls = 0;
  const p = await proxy(t, h, async () => {
    calls++; return new Response(JSON.stringify({ usage: { input_tokens: 4, output_tokens: 4, cache_creation_input_tokens: 8637,
      cache_creation: { ephemeral_1h_input_tokens: 8637 } } }), { headers: { 'content-type': 'application/json' } });
  });
  const first = await p.call(); assert.equal(first.status, 200); assert.equal((await first.json()).usage.cache_creation_input_tokens, 8637);
  assert.equal(p.pauses[0][2], 'reservation_exceeded');
  assert.match(new BudgetLedger(h.db, h.config).blockReason('p', 'anthropic'), /超出.*预留/);
  assert.equal((await p.call()).status, 403); assert.equal(calls, 1); assert.equal(h.ledger.summary('p').recent.length, 1);
});

test('proxy transport rejection conservatively settles paid reservations once while token counting remains free', async t => {
  for (const free of [false, true]) {
    const h = harness(t); let reserved;
    const p = await proxy(t, h, async () => {
      reserved = h.ledger.summary('p').reservedUsd;
      throw new Error('connection reset after request may have reached upstream');
    });
    assert.equal((await p.call(free ? '/anthropic/v1/messages/count_tokens' : undefined)).status, 502);
    const summary = h.ledger.summary('p');
    assert.equal(summary.spentUsd, reserved); assert.equal(summary.reservedUsd, 0); assert.equal(summary.recent.length, 1);
    assert.equal(summary.recent[0].metering, free ? 'metered' : 'estimated');
    assert.equal(h.ledger.observedInputTokens('p', 'anthropic', 'm'), 0);
    if (free) assert.equal(reserved, 0); else assert.ok(reserved > 0);
  }
});
