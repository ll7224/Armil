import test from 'node:test';
import assert from 'node:assert/strict';
import { briefingWithSummarizer, buildHandoffBriefing, HANDOFF_BRIEFING_BUDGET, HANDOFF_PATCH_MAX_LINES } from '../src/task-center/handoff-briefing.ts';

const at = '2026-12-01T00:00:00.000Z';
const long = (label, size) => `${label}${'这是一段很长的说明，'.repeat(Math.ceil(size / 10))}`.slice(0, size);
/** 20 轮长会话：每轮输入 2k、结论 6k；第 1 轮输入就是目标 */
function longSession() {
  return Array.from({ length: 20 }, (_, index) => ({
    number: index + 1, state: index === 19 ? 'review' : 'waiting',
    inputs: [{ seq: index + 1, at, delivered: true, text: index === 0 ? '做一个长任务' : long(`第${index + 1}轮要求：`, 2_000),
      ...(index === 3 ? { attachments: [{ id: 'att-1', name: 'design.md', mediaType: 'text/markdown', size: 2048 }] } : {}) }],
    steps: [], conclusion: long(`第${index + 1}轮结论：`, 6_000),
  }));
}
const files = Array.from({ length: 30 }, (_, index) => ({ status: 'M', path: `src/file-${index}.ts`, additions: 20, deletions: 3 }));
const bigPatch = Array.from({ length: 900 }, (_, index) => `+line ${index}`).join('\n');

function input(overrides = {}) {
  const rounds = longSession();
  return {
    intro: ['## 本会话交接', '本轮要求：接着做'],
    goal: '做一个长任务',
    rounds,
    pendingInputs: [{ seq: 99, at, delivered: false, text: '中断前刚发出的请求' }],
    speaker: () => 'Claude',
    handedOffIds: new Set(['att-1']),
    conversationTitle: '最近对话记录',
    conclusion: rounds.at(-1).conclusion,
    changes: { label: '相对会话起点 abc', files, patch: bigPatch, diffCommand: 'git diff abc' },
    ...overrides,
  };
}

test('method A keeps a long session briefing under budget with detailed recent rounds and one-line digests', () => {
  const text = buildHandoffBriefing(input());
  assert.ok(text.length <= HANDOFF_BRIEFING_BUDGET, `长度 ${text.length}`);
  // 旧做法：24k 对话 + 20k diff + 文件清单
  assert.match(text, /### 第 20 轮（你 → Claude · 声明完成，待验收）\n\n\*\*你\*\*：\n第20轮要求/, '最近一轮给出完整输入');
  assert.match(text, /### 第 19 轮（你 → Claude · 轮次已结束，尚未声明完成）\n\n\*\*你\*\*：/, '最近两轮详细');
  assert.match(text, /### 第 18 轮（你 → Claude · 轮次已结束，尚未声明完成）\n你：第18轮要求：/, '更早的轮次是一条摘要');
  assert.ok(!/第18轮结论：[^\n]{500,}/.test(text), '摘要里的结论被截短');
  assert.match(text, /较早第 1～\d+ 轮对话因长度限制省略/);
  assert.match(text, /未送达的用户输入[\s\S]*中断前刚发出的请求/, '未送达的输入总会保留');
  assert.match(text, /## 最新结论\n`{3,}\n第20轮结论/);
  assert.match(text, /30 个文件，\+600 −90/);
  assert.match(text, new RegExp(`diff 过大，未内嵌（共 900 行，超过 ${HANDOFF_PATCH_MAX_LINES} 行或 3000 字符）`));
  assert.match(text, /git diff abc -- "src\/file-0\.ts"/);
  assert.match(text, /git diff abc --stat/);
  assert.ok(!text.includes('+line 500'), '大 diff 不内嵌');
});

test('method A embeds a small diff and keeps every round when the session is short', () => {
  const rounds = longSession().slice(0, 3).map(round => ({ ...round, conclusion: `第${round.number}轮结论` }));
  const text = buildHandoffBriefing(input({ rounds, pendingInputs: [], conclusion: '第3轮结论',
    changes: { label: '相对会话起点 abc', files: files.slice(0, 1), patch: '--- a\n+++ b\n+ok', diffCommand: 'git diff abc' } }));
  assert.match(text, /### 第 1 轮（你 → Claude[\s\S]*（同上方「会话目标」）/);
  assert.doesNotMatch(text, /较早第/);
  assert.match(text, /## 改动\n`{3,}diff\n--- a\n\+\+\+ b\n\+ok/);
  const ck09 = buildHandoffBriefing(input({ rounds, pendingInputs: [], goalTitle: '源目标', conclusionTitle: '源结论' }));
  assert.match(ck09, /## 源目标/); assert.match(ck09, /## 源结论/); assert.match(ck09, /（同上方「源目标」）/);
});

test('method A marks attachments that did not travel with the handoff', () => {
  // 6 轮：第 4 轮落在更早轮次的摘要里，附件标记跟在摘要行后面
  const rounds = longSession().slice(0, 6).map(round => ({ ...round, conclusion: `第${round.number}轮结论` }));
  const text = buildHandoffBriefing(input({ rounds, pendingInputs: [], handedOffIds: new Set(), conclusion: '第6轮结论' }));
  assert.match(text, /### 第 4 轮[^\n]*\n你：第4轮要求[^\n]*\n\[附件：design\.md（text\/markdown，2\.0 KB，未随转交附上）\]/);
});

test('method A stays within the budget for extreme input: huge role prompt, hundreds of long paths, many queued inputs', () => {
  const files400 = Array.from({ length: 400 }, (_, i) => ({ status: 'M', path: `packages/some-really-long-package-name/src/components/deeply/nested/Component${i}.test.tsx`, additions: 10, deletions: 2 }));
  const text = buildHandoffBriefing(input({
    goal: '目标'.repeat(3000), conclusion: '结论'.repeat(4000),
    extraSections: [{ title: '源角色设定', body: '角色设定很长'.repeat(1500) }],
    pendingInputs: [1, 2, 3, 4, 5].map(n => ({ seq: 100 + n, at, delivered: false, text: `排队要求${n}`.repeat(300) })),
    changes: { label: '相对会话起点 abc', files: files400, diffCommand: 'git diff abc' },
  }));
  assert.ok(text.length <= HANDOFF_BRIEFING_BUDGET, `长度 ${text.length}`);
  assert.match(text, /## 源角色设定\n`{3,}\n角色设定很长[\s\S]*内容较长，已截断/);
  assert.match(text, /…另有 \d+ 个文件，可运行 git diff abc --stat 查看/);
  assert.match(text, /未送达的用户输入[\s\S]*排队要求1[\s\S]*…另有 \d+ 条未送达的输入因长度限制省略/);
  assert.match(text, /## 最新结论/);
  // 预算再小也不会弄坏代码块：每个栅栏都成对
  const tiny = buildHandoffBriefing(input({ budget: 4_000 }));
  for (const fence of tiny.match(/^`{3,}/gm)) assert.ok(tiny.split('\n').filter(line => line.startsWith(fence) && line.replace(/^`+/, '').length >= 0).length >= 2);
  assert.match(tiny, /中断前刚发出的请求/, '未送达的输入总会保留');
});

test('method B replaces only the conversation and falls back to method A on error, timeout or empty output', async () => {
  const base = input();
  const seen = [];
  const ok = await briefingWithSummarizer(base, { summarize: async request => { seen.push(request); return '用户要做长任务；第 20 轮已完成，待验收。'; } }, 1_000);
  assert.equal(ok.method, 'model');
  assert.match(ok.text, /## 最近对话记录（摘要）\n`{3,}markdown\n用户要做长任务/);
  assert.match(ok.text, /中断前刚发出的请求/, '未送达的输入不交给模型改写');
  assert.match(ok.text, /## 最新结论/); assert.match(ok.text, /30 个文件/);
  assert.doesNotMatch(ok.text, /### 第 18 轮/);
  assert.equal(seen[0].files.length, 30);
  assert.ok(seen[0].conversation.includes('第20轮要求'));

  const failed = await briefingWithSummarizer(base, { summarize: async () => { throw new Error('模型不可用'); } }, 1_000);
  assert.deepEqual([failed.method, failed.error], ['rules', '模型不可用']);
  assert.equal(failed.text, buildHandoffBriefing(base));

  let aborted = false;
  const slow = await briefingWithSummarizer(base, { summarize: (_, signal) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) }, 50);
  assert.equal(slow.method, 'rules'); assert.match(slow.error, /超过 50ms/); assert.equal(aborted, true);

  const empty = await briefingWithSummarizer(base, { summarize: async () => '  ' }, 1_000);
  assert.equal(empty.method, 'rules');
  assert.equal((await briefingWithSummarizer(base, undefined, 1_000)).method, 'rules');
});
