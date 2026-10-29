import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { costMicros, UsageAccumulator } from '../src/task-center/model-usage.ts';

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

/** 2026-10-29 OpenAI 官方定价页 Standard 档、短上下文：美元 / 百万 token；缓存写入为 30 分钟档，长时写入为 12 小时档。 */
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

test('example price table matches the official Claude and OpenAI prices without enabling the conditional Haiku tier', () => {
  const raw = JSON.parse(readFileSync(new URL('../config/task-center.example.json', import.meta.url), 'utf8'));
  // 示例的 OpenAI Agent 留有待填写的模型名；这里只验证价格表及其 schema。
  const config = parseTaskCenterConfig({ projects: [{ id: 'p', name: 'P', workspaceDir: '.' }], pricing: raw.pricing }, process.cwd());
  const rows = provider => config.pricing.filter(p => p.provider === provider).map(p => [
    p.model, p.inputPerMTok, p.outputPerMTok, p.cacheReadPerMTok, p.cacheWritePerMTok, p.cacheWrite1hPerMTok,
  ]);
  assert.deepEqual(rows('anthropic'), expectedPrices);
  assert.deepEqual(rows('openai'), expectedOpenAIPrices);
  assert.equal(config.pricing.length, expectedPrices.length + expectedOpenAIPrices.length);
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

/** gpt-6.1-terra 官方价：输入 1、输出 5、缓存读取 0.05、30 分钟写入 1.25、12 小时写入 2.5（美元 / 百万 token） */
const terra = { provider: 'openai', model: 'gpt-6.1-terra', inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 1.25, cacheWrite1hPerMTok: 2.5 };

/** 按 OpenAI Prompt caching 文档的算法：普通输入 × 输入价 + 读取 × 读取价 + 30 分钟写入 × 1.25 倍 + 12 小时写入 × 2.5 倍（#92） */
function officialOpenAICost({ input, cached, write30m, write12h, output }) {
  const ordinary = input - cached - write30m - write12h;
  return Math.ceil(ordinary * 1 + cached * 0.05 + write30m * 1 * 1.25 + write12h * 1 * 2.5 + output * 5);
}

test('OpenAI cache writes are split from ordinary input and priced by TTL, in JSON and fragmented SSE', () => {
  // OpenAI 文档示例：12000 输入，其中 4000 读取、7000 写入（30 分钟 3000、12 小时 4000），普通输入 1000
  const usage = { input_tokens: 12000, output_tokens: 100,
    input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 } } };
  const expected = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 4000, cacheWriteTokens: 7000, cacheWrite1hTokens: 4000 };
  for (const streaming of [false, true]) {
    const text = streaming
      ? `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}\n\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage } })}\n\n`
      : JSON.stringify({ object: 'response', usage });
    const meter = new UsageAccumulator('openai', streaming);
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += 7) meter.push(bytes.slice(i, i + 7));
    assert.deepEqual(meter.finish(), expected);
    assert.equal(costMicros(meter.finish(), terra), officialOpenAICost({ input: 12000, cached: 4000, write30m: 3000, write12h: 4000, output: 100 }));
    assert.equal(costMicros(meter.finish(), terra), 15450);
  }
});

test('OpenAI writes without a TTL breakdown count as 30-minute writes; responses without write fields are unchanged', () => {
  const meter = usage => { const m = new UsageAccumulator('openai', false); m.push(new TextEncoder().encode(JSON.stringify({ usage }))); return m.finish(); };
  const total = meter({ input_tokens: 1000, output_tokens: 0, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 } });
  assert.deepEqual(total, { inputTokens: 500, outputTokens: 0, cacheReadTokens: 200, cacheWriteTokens: 300 });
  assert.equal(costMicros(total, terra), officialOpenAICost({ input: 1000, cached: 200, write30m: 300, write12h: 0, output: 0 }));
  // 只有明细、没有合计时由明细推出合计
  assert.deepEqual(meter({ input_tokens: 1000, output_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens_details: { ttl_30m_tokens: 100, ttl_12h_tokens: 50 } } }),
    { inputTokens: 850, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 150, cacheWrite1hTokens: 50 });
  // 旧响应只有 cached_tokens：与改动前一致，写入为 0
  assert.deepEqual(meter({ input_tokens: 1100, output_tokens: 50, input_tokens_details: { cached_tokens: 1000 } }),
    { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 0 });
  // 字段不一致（读写之和超过总输入）时普通输入不为负
  assert.equal(meter({ input_tokens: 100, output_tokens: 0, input_tokens_details: { cached_tokens: 80, cache_write_tokens: 80 } }).inputTokens, 0);
});

