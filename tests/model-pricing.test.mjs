import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { costMicros, reservationMicros, UsageAccumulator } from '../src/task-center/model-usage.ts';

/** 2026-10-24 用户提供的 Claude 价格截图：美元 / 百万 token；有条件的 Haiku 5.5 另记在 docs/model-pricing.md。 */
const expectedPrices = [
  ['claude-fable-5', 10, 50, 1, 12.5, 20],
  ['claude-fable-5-1', 10, 50, 0.25, 12.5, 20],
  ['claude-haiku-4-5', 1, 5, 0.1, 1.25, 2],
  ['claude-haiku-4-5-20251001', 1, 5, 0.1, 1.25, 2],
  ['claude-opus-4-5-20251101', 5, 25, 0.5, 6.25, 10],
  ['claude-opus-4-6', 5, 25, 0.5, 6.25, 10],
  ['claude-opus-4-7', 5, 25, 0.5, 6.25, 10],
  ['claude-opus-4-8', 5, 25, 0.5, 6.25, 10],
  ['claude-opus-5', 5, 25, 0.5, 6.25, 10],
  ['claude-opus-5-5', 4, 20, 0.2, 5, 8],
  ['claude-sonnet-4-5-20250929', 3, 15, 0.3, 3.75, 6],
  ['claude-sonnet-4-6', 3, 15, 0.3, 3.75, 6],
  ['claude-sonnet-5', 2, 10, 0.2, 2.5, 4],
  ['claude-sonnet-5-5', 2, 10, 0.1, 2.5, 4],
];

const price = {
  provider: 'anthropic', model: 'claude-opus-5-5',
  inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2,
  cacheWritePerMTok: 5, cacheWrite1hPerMTok: 8,
};

const parsePrice = value => parseTaskCenterConfig({
  projects: [{ id: 'p', name: 'P', workspaceDir: '.' }], pricing: [value],
}, process.cwd()).pricing[0];

test('example price table matches the supplied Claude prices without enabling the conditional Haiku tier', () => {
  const raw = JSON.parse(readFileSync(new URL('../config/task-center.example.json', import.meta.url), 'utf8'));
  // 示例的 OpenAI Agent 留有待填写的模型名；这里只验证价格表及其 schema。
  const config = parseTaskCenterConfig({ projects: [{ id: 'p', name: 'P', workspaceDir: '.' }], pricing: raw.pricing }, process.cwd());
  assert.deepEqual(config.pricing.map(p => [
    p.model, p.inputPerMTok, p.outputPerMTok, p.cacheReadPerMTok, p.cacheWritePerMTok, p.cacheWrite1hPerMTok,
  ]), expectedPrices);
  assert.ok(config.pricing.every(p => p.provider === 'anthropic'));
});

test('one-hour cache price is optional, nonnegative and survives config parsing', () => {
  assert.deepEqual(parsePrice(price), price);
  assert.equal(parsePrice({ ...price, cacheWrite1hPerMTok: 0 }).cacheWrite1hPerMTok, 0);
  assert.throws(() => parsePrice({ ...price, cacheWrite1hPerMTok: -1 }), /cacheWrite1hPerMTok/);
  const { cacheWrite1hPerMTok, ...legacy } = price;
  assert.deepEqual(parsePrice(legacy), legacy);
});

test('cache TTL breakdown is metered in JSON and fragmented SSE without counting one-hour writes twice', () => {
  const usage = {
    input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200,
    cache_creation: { ephemeral_5m_input_tokens: 120, ephemeral_1h_input_tokens: 80 },
  };
  const expected = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200, cacheWrite1hTokens: 80 };
  for (const streaming of [false, true]) {
    const text = streaming
      ? `data: ${JSON.stringify({ type: 'message_start', message: { usage: { ...usage, output_tokens: 1 } } })}\n\n`
        + 'data: {"type":"message_delta","usage":{"output_tokens":50}}\n\n'
      : JSON.stringify({ usage });
    const meter = new UsageAccumulator('anthropic', streaming);
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += 7) meter.push(bytes.slice(i, i + 7));
    assert.deepEqual(meter.finish(), expected);
    assert.equal(costMicros(meter.finish(), price), 2840);
  }
});

test('TTL totals can be derived from the complete breakdown when aggregate cache usage is null', () => {
  const meter = new UsageAccumulator('anthropic', false);
  meter.push(new TextEncoder().encode(JSON.stringify({ usage: {
    input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null,
    cache_creation: { ephemeral_5m_input_tokens: 120, ephemeral_1h_input_tokens: 80 },
  } })));
  assert.equal(meter.finish().cacheWriteTokens, 200);
  assert.equal(costMicros(meter.finish(), price), 1240);
});

test('a partial TTL breakdown without an aggregate still bills every cache write (missing tier counts as zero)', () => {
  for (const [creation, expectedTotal, expectedCost] of [
    // 只有 1 小时明细：1000 × 8 = 8000（修复前合计被当成 0，只计 3000）
    [{ ephemeral_1h_input_tokens: 1000 }, 1000, 8000],
    // 只有 5 分钟明细：1000 × 5 = 5000
    [{ ephemeral_5m_input_tokens: 1000 }, 1000, 5000],
  ]) {
    const meter = new UsageAccumulator('anthropic', false);
    meter.push(new TextEncoder().encode(JSON.stringify({ usage: { input_tokens: 0, output_tokens: 0, cache_creation: creation } })));
    assert.equal(meter.finish().cacheWriteTokens, expectedTotal, JSON.stringify(creation));
    assert.equal(costMicros(meter.finish(), price), expectedCost, JSON.stringify(creation));
  }
});

test('an aggregate smaller than the one-hour breakdown never yields a negative five-minute share', () => {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 100, cacheWrite1hTokens: 1000 };
  assert.equal(costMicros(usage, price), 8000, 'billed as at least the one-hour tokens');
});

test('legacy prices and usage retain their original cache-write billing', () => {
  const { cacheWrite1hPerMTok, ...legacy } = price;
  const usage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 };
  assert.equal(costMicros(usage, legacy), 2600);
  assert.equal(costMicros(usage, price), 2600, 'without TTL details, all cache writes retain the configured aggregate rate');
  assert.equal(costMicros({ ...usage, cacheWrite1hTokens: 80 }, legacy), 2600);
  assert.equal(costMicros({ ...usage, cacheWrite1hTokens: 200 }, price), 3200);
  assert.equal(costMicros({ ...usage, cacheWrite1hTokens: 80 }, { ...price, cacheWrite1hPerMTok: 0 }), 2200);
  assert.equal(costMicros(usage, { provider: 'anthropic', model: 'legacy', inputPerMTok: 4, outputPerMTok: 20 }), 6200);
});

test('budget reservation includes the higher one-hour cache-write price', () => {
  assert.equal(reservationMicros(300, 50, price), 3400);
  const { cacheWrite1hPerMTok, ...legacy } = price;
  assert.equal(reservationMicros(300, 50, legacy), 2500);
});

test('reservation covers byte-heavy text, the observed total input floor and the most expensive cache tier', () => {
  assert.equal(reservationMicros(100, 16, price, 8641), 69_448);
  assert.equal(reservationMicros(9000, 16, price, 8641), 72_320, 'a larger request still raises the reservation');
  assert.equal(reservationMicros(100, 16, { ...price, cacheReadPerMTok: 12 }, 8641), 104_012);
});
