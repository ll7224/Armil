import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDiscussionSnapshot, replyState, toolSummary, upsertMessage } from '../desktop/src/discussion.ts';
import { discussionLog, discussionSection } from '../desktop/src/ui/discussion.ts';
import { plate } from '../desktop/src/ui/detail.ts';

const T = n => `2026-10-27T08:00:${String(n).padStart(2, '0')}.000Z`;
const msg = (over = {}) => ({ id: 'm1', projectId: 'p', workItemId: 'w', seq: 1, role: 'admin', body: '你好', createdAt: T(0), updatedAt: T(0), ...over });

test('messages merge by id in sequence order and stale updates are ignored', () => {
  const pending = msg({ replyStatus: 'pending', updatedAt: T(1) });
  const replied = msg({ replyStatus: 'replied', updatedAt: T(3) });
  const reply = msg({ id: 'm2', seq: 2, role: 'agent', body: '你好！', updatedAt: T(3) });
  let list = upsertMessage([], reply);
  list = upsertMessage(list, pending);
  assert.deepEqual(list.map(m => m.seq), [1, 2]);
  list = upsertMessage(list, replied);
  assert.equal(list[0].replyStatus, 'replied');
  assert.equal(upsertMessage(list, pending)[0].replyStatus, 'replied', 'an older event does not roll back');
  assert.equal(upsertMessage(list, replied).length, 2, 'duplicates are not added');
});

test('reply state follows the last admin message; tool calls read as short notes', () => {
  assert.deepEqual(replyState([]), { kind: 'idle' });
  assert.deepEqual(replyState([msg({ replyStatus: 'pending' })]), { kind: 'replying' });
  assert.deepEqual(replyState([msg({ replyStatus: 'failed', replyError: '预算不足' })]), { kind: 'failed', error: '预算不足' });
  assert.deepEqual(replyState([msg({ replyStatus: 'failed' }), msg({ id: 'm2', seq: 2, replyStatus: 'replied' })]), { kind: 'idle' });
  assert.equal(toolSummary({ name: 'list_files', input: {} }), '列出 根目录');
  assert.equal(toolSummary({ name: 'read_file', input: { path: 'a.ts', start_line: 10, end_line: 20 } }), '读取 a.ts 第 10～20 行');
  assert.equal(toolSummary({ name: 'read_file', input: { path: 'a.ts' } }), '读取 a.ts');
  assert.equal(toolSummary({ name: 'search_code', input: { query: 'csv', path: 'src' } }), '搜索代码（src）');
});

test('discussion render escapes content, shows plan, tools, failures and disables sending while replying', () => {
  const discussion = { canSubmitPlan: true, messages: [
    msg({ id: 'a', seq: 1, role: 'agent', agentId: 'pm', body: '<b>CSV 还是 Excel？</b>' }),
    msg({ id: 'b', seq: 2, body: '只要 CSV', replyStatus: 'replied' }),
    msg({ id: 'c', seq: 3, role: 'agent', agentId: 'pm', body: '方案已提交', artifactId: 'plan-1',
      toolCalls: [{ name: 'read_file', input: { path: 'src/export.ts' } }, { name: 'submit_plan', input: {} }] }),
    msg({ id: 'd', seq: 4, body: '再确认一下', replyStatus: 'failed', replyError: '<预算不足>' }),
  ] };
  const log = discussionLog(discussion);
  assert.match(log, /&lt;b&gt;CSV 还是 Excel？&lt;\/b&gt;/);
  assert.match(log, /产品经理（pm）/);
  assert.match(log, /查看了 1 处代码/);
  assert.match(log, /读取 src\/export\.ts/);
  assert.match(log, /提交了一版方案/);
  assert.match(log, /回复失败：&lt;预算不足&gt;/);
  assert.match(log, /data-discussion-retry/);
  assert.match(log, /直接在讨论里给出方案/);

  const replying = discussionSection('w"1', { canSubmitPlan: false, messages: [msg({ replyStatus: 'pending' })] });
  assert.match(replying, /data-discussion="w&quot;1"/);
  assert.match(replying, /正在回复/);
  assert.match(replying, /<button type="submit" class="btn-ink" disabled>/);
  assert.doesNotMatch(discussionSection('w', { canSubmitPlan: false, messages: [] }), /disabled/);
  assert.match(discussionLog(undefined, '<x>'), /读取讨论失败：&lt;x&gt;/);
});

test('the clarification plate points to the discussion and keeps the per-question answer as a fallback', () => {
  const decision = { kind: 'clarification', id: 'c1', workItemId: 'w', workItemTitle: 't', title: '待澄清', questions: ['导出 <CSV>？'], createdAt: T(0) };
  const html = plate(decision, { busy: false }, false, 0);
  assert.match(html, /data-open-discussion/);
  assert.match(html, /导出 &lt;CSV&gt;？/);
  assert.match(html, /<details class="plate-fallback">[\s\S]*name="answer"[\s\S]*提交回答/);
});


test('snapshot merged with in-flight SSE events cannot leave a completed reply pending', () => {
  const pending = msg({ replyStatus: 'pending', updatedAt: T(1) });
  const replied = msg({ replyStatus: 'replied', updatedAt: T(2) });
  const answer = msg({ id: 'm2', seq: 2, role: 'agent', body: 'done', updatedAt: T(2) });
  const result = mergeDiscussionSnapshot([pending], [replied, answer]);
  assert.equal(replyState(result).kind, 'idle');
  assert.deepEqual(result.map(m => m.id), ['m1', 'm2']);
});
