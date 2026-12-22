import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { costMicros } from '../src/task-center/usage-math.ts';

const expectedPrices = [
  ['claude-fable-5', 10, 50, 1, 12.5, 20],
  ['claude-fable-5-1', 10, 50, 0.25, 12.5, 20],
  ['claude-haiku-4-5', 1, 5, 0.1, 1.25, 2],
  ['claude-haiku-4-5-20251001', 1, 5, 0.1, 1.25, 2],
  ['claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125, 0.2],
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

const expectedOpenAIPrices = [
  ['gpt-6.1-sol', 2, 10, 0.1, 2.5, 5],
  ['gpt-6.1-terra', 1, 5, 0.05, 1.25, 2.5],
];

const price = {
  provider: 'anthropic', model: 'claude-opus-5-5',
  inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2,
  cacheWritePerMTok: 5, cacheWrite1hPerMTok: 8,
};

const parsePrice = value => parseTaskCenterConfig({
  projects: [{ id: 'p', name: 'P', workspaceDir: '.' }], pricing: [value],
}, process.cwd()).pricing[0];

test('example price table matches the official Claude, OpenAI and Gemini prices, including long-context tiers', () => {
  const raw = JSON.parse(readFileSync(new URL('../config/task-center.example.json', import.meta.url), 'utf8'));
  const config = parseTaskCenterConfig({ projects: [{ id: 'p', name: 'P', workspaceDir: '.' }], pricing: raw.pricing }, process.cwd());
  const rows = provider => config.pricing.filter(p => p.provider === provider).map(p => [
    p.model, p.inputPerMTok, p.outputPerMTok, p.cacheReadPerMTok, p.cacheWritePerMTok, p.cacheWrite1hPerMTok,
  ]);
  assert.deepEqual(rows('anthropic'), expectedPrices);
  assert.deepEqual(rows('openai'), expectedOpenAIPrices);
  assert.deepEqual(rows('google'), [
    ['gemini-3.1-pro-preview', 2, 12, 0.2, undefined, undefined],
    ['gemini-2.5-pro', 1.25, 10, 0.125, undefined, undefined],
    ['gemini-3-flash-preview', 0.5, 3, 0.05, undefined, undefined],
    ['gemini-2.5-flash', 0.3, 2.5, 0.03, undefined, undefined],
    ['gemini-3.5-flash-lite', 0.3, 2.5, 0.03, undefined, undefined],
    ['gemini-3.1-flash-lite', 0.25, 1.5, 0.025, undefined, undefined],
    ['gemini-2.5-flash-lite', 0.1, 0.4, 0.01, undefined, undefined],
  ]);
  assert.equal(config.pricing.length, expectedPrices.length + expectedOpenAIPrices.length + 7);
  const tiers = Object.fromEntries(config.pricing.filter(p => p.longContext).map(p => [p.model, { ...p.longContext }]));
  assert.deepEqual(tiers, {
    'claude-haiku-5-5': { thresholdTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 0.625, cacheWrite1hPerMTok: 1 },
    'gpt-6.1-sol': { thresholdTokens: 272_000, inputPerMTok: 4, outputPerMTok: 15, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5, cacheWrite1hPerMTok: 10 },
    'gpt-6.1-terra': { thresholdTokens: 272_000, inputPerMTok: 2, outputPerMTok: 7.5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 5 },
    'gemini-3.1-pro-preview': { thresholdTokens: 200_000, inputPerMTok: 4, outputPerMTok: 18, cacheReadPerMTok: 0.4 },
    'gemini-2.5-pro': { thresholdTokens: 200_000, inputPerMTok: 2.5, outputPerMTok: 15, cacheReadPerMTok: 0.25 },
  });
});

test('one-hour cache price is optional, nonnegative and survives config parsing', () => {
  assert.deepEqual(parsePrice(price), price);
  assert.equal(parsePrice({ ...price, cacheWrite1hPerMTok: 0 }).cacheWrite1hPerMTok, 0);
  assert.throws(() => parsePrice({ ...price, cacheWrite1hPerMTok: -1 }), /cacheWrite1hPerMTok/);
  const { cacheWrite1hPerMTok, ...legacy } = price;
  assert.deepEqual(parsePrice(legacy), legacy);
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

const haiku = { provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125, cacheWrite1hPerMTok: 0.2,
  longContext: { thresholdTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 0.625, cacheWrite1hPerMTok: 1 } };
const usageOf = (inputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 1000) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

test('long-context tier applies to the whole request only when the prompt is over the threshold', () => {
  assert.equal(costMicros(usageOf(100_000), haiku), Math.ceil(100_000 * 0.1 + 1000 * 0.5));
  assert.equal(costMicros(usageOf(100_001), haiku), Math.ceil(100_001 * 0.5 + 1000 * 2.5));
  assert.equal(costMicros(usageOf(50_000), haiku), Math.ceil(50_000 * 0.1 + 1000 * 0.5));
});

test('prompt length counts cache reads and writes, so a mostly cached prompt can still cross the threshold', () => {
  const usage = usageOf(10_000, 60_000, 40_000, 0);
  assert.equal(costMicros(usage, haiku), Math.ceil(10_000 * 0.5 + 60_000 * 0.05 + 40_000 * 0.625));
  assert.equal(costMicros(usageOf(0, 60_000, 40_000, 0), haiku), Math.ceil(60_000 * 0.01 + 40_000 * 0.125));
});

test('models without a long tier and old configs price exactly as before; long tiers are validated', () => {
  assert.equal(costMicros(usageOf(900_000), price), Math.ceil(900_000 * 4 + 1000 * 20), 'no long tier: one rate across the full context');
  assert.equal(parsePrice({ provider: 'anthropic', model: 'm', inputPerMTok: 1, outputPerMTok: 2 }).longContext, undefined);
  const withTier = tier => parsePrice({ provider: 'anthropic', model: 'm', inputPerMTok: 1, outputPerMTok: 2, longContext: tier });
  assert.equal(withTier({ thresholdTokens: 100_000, inputPerMTok: 2, outputPerMTok: 4 }).longContext.thresholdTokens, 100_000);
  assert.throws(() => withTier({ thresholdTokens: 0, inputPerMTok: 2, outputPerMTok: 4 }), /thresholdTokens/);
  assert.throws(() => withTier({ thresholdTokens: 1.5, inputPerMTok: 2, outputPerMTok: 4 }), /thresholdTokens/);
  assert.throws(() => withTier({ thresholdTokens: 100_000, inputPerMTok: 2 }), /outputPerMTok/);
  assert.throws(() => withTier({ thresholdTokens: 100_000, inputPerMTok: 2, outputPerMTok: 4, typo: 1 }), /typo|Unrecognized/);
});
