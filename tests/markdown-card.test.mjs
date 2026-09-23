import test from 'node:test';
import assert from 'node:assert/strict';
import { isMarkdown, buildMarkdownCard, splitMarkdownChunks, escapeFeishuMarkdown } from '../src/im/card.ts';

test('isMarkdown identifies markdown syntax correctly', () => {
  assert.equal(isMarkdown('hello world'), false);
  assert.equal(isMarkdown('这是一条普通的纯文本通知'), false);
  assert.equal(isMarkdown('# 每日网络流量与分流分析报告'), true);
  assert.equal(isMarkdown('### 今日判断\n情况良好'), true);
  assert.equal(isMarkdown('• **统计日期**：2026-09-19'), true);
  assert.equal(isMarkdown('- 列表项1\n- 列表项2'), true);
  assert.equal(isMarkdown('请查看 `chatgpt.com` 的流量'), true);
  assert.equal(isMarkdown('```bash\ncurl http://example.com\n```'), true);
  assert.equal(isMarkdown('[文档链接](https://example.feishu.cn)'), true);
});

test('buildMarkdownCard extracts title and formats Card 2.0 DSL', () => {
  const md = `# 每日网络流量与分流分析报告

• **统计日期**：2026-09-19
• **小时窗口**：24/24

### 今日判断
全天网络稳定。`;

  const card = buildMarkdownCard({ markdown: md });
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, '每日网络流量与分流分析报告');
  assert.equal(card.config.summary.content, '每日网络流量与分流分析报告');
  assert.equal(card.header.template, 'turquoise');
  assert.ok(card.body.elements.length >= 1);
  // Redundant leading H1 should be stripped from body
  assert.ok(!card.body.elements[0].content.startsWith('# 每日网络流量与分流分析报告'));
  assert.ok(card.body.elements[0].content.includes('**统计日期**'));
});

test('buildMarkdownCard honors custom title and subtitle', () => {
  const card = buildMarkdownCard({
    title: '定时巡检完成报告 · task-123',
    subtitle: '计划时间：2026-09-20 16:00',
    markdown: '### 巡检摘要\n全部服务正常。',
    template: 'green',
  });

  assert.equal(card.header.title.content, '定时巡检完成报告 · task-123');
  assert.equal(card.header.subtitle.content, '计划时间：2026-09-20 16:00');
  assert.equal(card.header.template, 'green');
});

test('splitMarkdownChunks splits long text at paragraph or heading boundaries', () => {
  const longText = Array.from({ length: 20 }, (_, i) => `### 第 ${i + 1} 节\n这是第 ${i + 1} 节的详细内容，包含若干分析与说明。`).join('\n\n');
  assert.ok(longText.length > 500);

  const chunks = splitMarkdownChunks(longText, 300);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 400); // with tolerance
  }
});

test('escapeFeishuMarkdown escapes HTML tags while keeping markdown intact', () => {
  const input = '访问 <chatgpt.com> 或 <div class="box">，**粗体不变**';
  const output = escapeFeishuMarkdown(input);
  assert.ok(!output.includes('<chatgpt.com>'));
  assert.ok(output.includes('<&zwj;chatgpt.com>'));
  assert.ok(output.includes('**粗体不变**'));
});
