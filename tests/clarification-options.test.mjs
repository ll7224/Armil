import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { parseProductOutput, parseQuestionOptions, stageBriefing, PRODUCT_INSTRUCTIONS } from '../src/task-center/product.ts';
import { clarificationCard, answerFieldName, checkerFieldName, choiceFieldName } from '../src/task-center/channel.ts';
import { notificationFor } from '../src/task-center/notifier.ts';
import { FeishuInbound } from '../src/task-center/feishu-inbound.ts';
import { plate } from '../desktop/src/ui/detail.ts';

/** 一个带选项的问题 + 一个没有选项的问题，与 grilling 的输出格式一致 */
const OUTPUT = `分析完毕。
PRODUCT_QUESTIONS_BEGIN
- 要导出什么数据？
  选项：服务自身信息 | 请求日志 | 新增业务数据
  推荐：请求日志 —— 仓库目前只有固定响应，请求日志最容易落地
- 还有什么必须满足的验收方式？
PRODUCT_QUESTIONS_END`;

test('parser: options and the recommended choice are parsed; questions without options stay free-text', () => {
  assert.deepEqual(parseProductOutput(OUTPUT), {
    kind: 'clarify',
    questions: ['要导出什么数据？', '还有什么必须满足的验收方式？'],
    options: [{ choices: ['服务自身信息', '请求日志', '新增业务数据'], recommended: 1, reason: '仓库目前只有固定响应，请求日志最容易落地' }, null],
  });
  // 全角分隔符、推荐项后的「（推荐）」与没有理由都能识别
  assert.deepEqual(parseQuestionOptions('CSV｜JSON', 'JSON（推荐）'), { choices: ['CSV', 'JSON'], recommended: 1 });
  assert.deepEqual(parseQuestionOptions('甲 | 乙', '甲 -- 更简单'), { choices: ['甲', '乙'], recommended: 0, reason: '更简单' });
});

test('parser: malformed options fall back to a free-text question instead of failing the round', () => {
  for (const [choices, recommend, why] of [
    ['只有一个', '只有一个', 'fewer than 2 choices'],
    ['a | b | c | d | e', 'a', 'more than 4 choices'],
    ['a | b', 'c', 'recommendation not among the choices'],
    ['a | a', 'a', 'duplicate choices'],
    ['a | b', undefined, 'no recommendation'],
    [`${'长'.repeat(201)} | b`, 'b', 'choice too long'],
  ]) assert.equal(parseQuestionOptions(choices, recommend), null, why);
  const output = 'PRODUCT_QUESTIONS_BEGIN\n- 甲？\n  选项：只有一个\n  推荐：只有一个\n- 乙？\nPRODUCT_QUESTIONS_END';
  assert.deepEqual(parseProductOutput(output), { kind: 'clarify', questions: ['甲？', '乙？'], options: [null, null] });
  // 「选项」「推荐」行不会被当成新问题
  assert.equal(parseProductOutput(OUTPUT).questions.length, 2);
});

test('product instructions carry the grilling rules: facts first, one frontier per round, recommended options', () => {
  assert.match(PRODUCT_INSTRUCTIONS, /能从仓库查到的事实自己查清/);
  assert.match(PRODUCT_INSTRUCTIONS, /每轮只问前提已经确定的问题/);
  assert.match(PRODUCT_INSTRUCTIONS, /选项：甲方案 \| 乙方案 \| 丙方案\n {2}推荐：乙方案 —— 理由/);
  // 示例本身能被解析器正确读出
  const example = PRODUCT_INSTRUCTIONS.slice(PRODUCT_INSTRUCTIONS.indexOf('PRODUCT_QUESTIONS_BEGIN'), PRODUCT_INSTRUCTIONS.indexOf('PRODUCT_QUESTIONS_END') + 'PRODUCT_QUESTIONS_END'.length);
  const parsed = parseProductOutput(example);
  assert.equal(parsed.kind, 'clarify');
  assert.deepEqual(parsed.options[0], { choices: ['甲方案', '乙方案', '丙方案'], recommended: 1, reason: '理由' });
  assert.equal(parsed.options[1], null);
});

/** 数据库里的一轮带选项的澄清，以及已发出的通知 */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clarification-options-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const clock = { now: Date.parse('2026-10-31T08:00:00Z') };
  const store = new TaskStore(db, () => clock.now);
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: '导出', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'core', 90_000, 'pm');
  const { questions, options } = parseProductOutput(OUTPUT);
  const round = store.submitClarification({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, questions, questionOptions: options, agentId: 'pm' });
  const key = `clarification:${round.id}`;
  store.enqueueNotification({ key, kind: 'decision', projectId: 'demo', workItemId: item.id, title: '待澄清：导出', body: 'b' });
  store.recordNotificationAttempt(key, { ok: true, messageId: 'om_1' });
  const inbound = new FeishuInbound({ store, operators: [{ openId: 'ou_me', name: '阎浮' }], chatIds: new Set(['oc_g']), cardTtlMs: 86_400_000, now: () => clock.now });
  return { store, item, stage, round, key, inbound };
}

test('store: options are persisted and returned; the discussion opening and notification mention the recommendation', t => {
  const h = setup(t);
  const round = h.store.getArtifact(h.round.id);
  assert.deepEqual(round.questionOptions, parseProductOutput(OUTPUT).options);
  assert.match(round.content, /1\. 要导出什么数据？\n {3}选项：服务自身信息 \/ 请求日志 \/ 新增业务数据\n {3}推荐：请求日志（仓库目前只有固定响应/);
  assert.match(round.content, /2\. 还有什么必须满足的验收方式？$/);
  assert.match(h.store.listDiscussion(h.item.id)[0].body, /推荐：请求日志/);
  const event = h.store.listEventsAfter(0).find(e => e.type === 'artifact.updated' && e.payload.artifact.status === 'pending');
  assert.match(notificationFor(event, h.store).body, /要导出什么数据？（推荐：请求日志）\n- 还有什么必须满足的验收方式？$/);
});

test('answer kinds are derived from the text: recommended, another option or custom; the next product run sees them', t => {
  const h = setup(t);
  h.store.answerClarification(h.round.id, ['新增业务数据', '补 README'], 'admin');
  assert.deepEqual(h.store.getArtifact(h.round.id).answerKinds, ['option', 'custom']);
  const briefing = stageBriefing(h.store, h.store.getWorkItem(h.item.id), h.store.getStageTask(h.stage.id)).join('\n');
  assert.match(briefing, /答：新增业务数据（选了其他选项）/);
  assert.match(briefing, /答：补 README（管理员自己填写）/);

  const other = setup(t);
  other.store.answerClarification(other.round.id, ['请求日志', 'x'], 'admin');
  assert.deepEqual(other.store.getArtifact(other.round.id).answerKinds, ['recommended', 'custom']);
});

/** 提交一次卡片表单 */
const submit = (h, form, eventId = 'ev') => h.inbound.handleCardAction({
  event_id: eventId, operator: { open_id: 'ou_me' }, context: { open_chat_id: 'oc_g' },
  action: { value: { action: 'answer_clarification', artifactId: h.round.id, version: h.round.version, notificationKey: h.key }, form_value: form },
});

test('Feishu: untouched checkers take the recommendation; one other checker, a custom answer or the legacy dropdown also work', t => {
  // 都不动：勾选器没有回传时按推荐项处理；没有选项的问题仍必须填写
  let h = setup(t);
  assert.deepEqual(submit(h, {}).toast, { type: 'error', content: '每个问题都需要回答' });
  assert.equal(submit(h, { [answerFieldName(1)]: '不需要' }, 'ev2').toast.type, 'success');
  assert.deepEqual(h.store.getArtifact(h.round.id).answers, ['请求日志', '不需要']);
  assert.deepEqual(h.store.getArtifact(h.round.id).answerKinds, ['recommended', 'custom']);

  // 取消推荐、勾选另一项（飞书回传布尔值或字符串都能识别）
  for (const checked of [true, 'true']) {
    h = setup(t);
    submit(h, { [checkerFieldName(0, 0)]: false, [checkerFieldName(0, 1)]: false, [checkerFieldName(0, 2)]: checked, [answerFieldName(1)]: '不需要' });
    assert.deepEqual(h.store.getArtifact(h.round.id).answers, ['新增业务数据', '不需要']);
  }

  // 自己填写优先于勾选
  h = setup(t);
  const response = submit(h, { [checkerFieldName(0, 1)]: true, [answerFieldName(0)]: ' 只导出版本号 ', [answerFieldName(1)]: '不需要' });
  assert.deepEqual(h.store.getArtifact(h.round.id).answers, ['只导出版本号', '不需要']);
  assert.deepEqual(h.store.getArtifact(h.round.id).answerKinds, ['custom', 'custom']);
  assert.match(JSON.stringify(response.card.data), /只导出版本号（自己填写）/);

  // 勾了多项或一项都不勾：提示是第几题，澄清保持待作答
  h = setup(t);
  assert.deepEqual(submit(h, { [checkerFieldName(0, 0)]: true, [checkerFieldName(0, 1)]: true, [answerFieldName(1)]: 'y' }, 'two').toast, { type: 'error', content: '第 1 题只能勾选一项' });
  assert.deepEqual(submit(h, { [checkerFieldName(0, 0)]: false, [checkerFieldName(0, 1)]: false, [checkerFieldName(0, 2)]: false, [answerFieldName(1)]: 'y' }, 'none').toast, { type: 'error', content: '第 1 题请勾选一项，或自己填写' });
  assert.equal(h.store.getArtifact(h.round.id).status, 'pending');

  // 已经发出的旧卡片（下拉单选，回传选项下标）照旧能提交；伪造的下标被拒绝
  h = setup(t);
  for (const bad of ['7', '-1', '1.5', 'x']) assert.deepEqual(submit(h, { [choiceFieldName(0)]: bad, [answerFieldName(1)]: 'y' }, `bad-${bad}`).toast, { type: 'error', content: '选项无效，请重新选择' });
  submit(h, { [choiceFieldName(0)]: '2', [answerFieldName(1)]: '不需要' }, 'legacy');
  assert.deepEqual(h.store.getArtifact(h.round.id).answers, ['新增业务数据', '不需要']);
});

test('Feishu card: one checker per option with the recommendation pre-checked, wide multi-line answer boxes, no dropdown', () => {
  const { questions, options } = parseProductOutput(OUTPUT);
  const card = clarificationCard({ kind: 'decision', title: '待澄清', body: '', projectName: '演示',
    clarification: { artifactId: 'a', version: 1, questions, options, notificationKey: 'clarification:a' } });
  const elements = card.body.elements.find(e => e.tag === 'form').elements;
  assert.doesNotMatch(JSON.stringify(card), /select_static/);
  const checkers = elements.filter(e => e.tag === 'checker');
  assert.deepEqual(checkers.map(c => [c.name, c.checked, c.text.content]), [
    [checkerFieldName(0, 0), false, '服务自身信息'], [checkerFieldName(0, 1), true, '请求日志（推荐）'], [checkerFieldName(0, 2), false, '新增业务数据'],
  ]);
  const inputs = elements.filter(e => e.tag === 'input');
  assert.deepEqual(inputs.map(i => [i.name, i.required, i.input_type, i.rows, i.width]), [
    [answerFieldName(0), false, 'multiline_text', 3, 'fill'], [answerFieldName(1), true, 'multiline_text', 3, 'fill'],
  ]);
  assert.match(JSON.stringify(card), /推荐理由：仓库目前只有固定响应/);
  assert.match(JSON.stringify(card), /每题只勾一项/);

  // 旧澄清没有 options 字段：照旧每题一个必填输入框
  const legacy = clarificationCard({ kind: 'decision', title: '待澄清', body: '', projectName: '演示',
    clarification: { artifactId: 'a', version: 1, questions: ['甲？'], notificationKey: 'clarification:a' } });
  assert.doesNotMatch(JSON.stringify(legacy), /checker/);
});

test('desktop plate: radios default to the recommendation with a custom field; free-text questions keep a required box', () => {
  const { questions, options } = parseProductOutput(OUTPUT);
  const html = plate({ kind: 'clarification', id: 'c', workItemId: 'w', workItemTitle: '导出', title: '待澄清：第 1 轮', questions, options, createdAt: '2026-10-31T08:00:00Z' }, {}, false, 0);
  assert.match(html, /<input type="radio" name="choice-0" value="1" checked><span>请求日志<\/span><em>推荐<\/em>/);
  assert.doesNotMatch(html, /value="0" checked/);
  assert.match(html, /推荐理由：仓库目前只有固定响应/);
  assert.match(html, /<textarea name="answer-0" rows="1" placeholder="都不合适？自己填写/);
  assert.match(html, /<textarea id="answer-1" name="answer-1" rows="2" required>/);
  const legacy = plate({ kind: 'clarification', id: 'c', workItemId: 'w', workItemTitle: '导出', title: 't', questions: ['甲？'], options: [], createdAt: '2026-10-31T08:00:00Z' }, {}, false, 0);
  assert.doesNotMatch(legacy, /type="radio"/);
});
