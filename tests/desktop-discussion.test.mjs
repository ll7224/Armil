import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDiscussionSnapshot, replyState, toolSummary, upsertMessage } from '../desktop/src/discussion.ts';
import { discussionLog, discussionSection, talkEntry, talkSheet } from '../desktop/src/ui/discussion.ts';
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
  assert.match(html, /<details class="plate-fallback">[\s\S]*name="answer-0"[\s\S]*提交回答/);
});


test('snapshot merged with in-flight SSE events cannot leave a completed reply pending', () => {
  const pending = msg({ replyStatus: 'pending', updatedAt: T(1) });
  const replied = msg({ replyStatus: 'replied', updatedAt: T(2) });
  const answer = msg({ id: 'm2', seq: 2, role: 'agent', body: 'done', updatedAt: T(2) });
  const result = mergeDiscussionSnapshot([pending], [replied, answer]);
  assert.equal(replyState(result).kind, 'idle');
  assert.deepEqual(result.map(m => m.id), ['m1', 'm2']);
});

test('project conversation shares rendering and message merging without a synthetic work item',()=>{
 const first={id:'project-message',projectId:'alpha',seq:1,role:'admin',body:'项目目标',replyStatus:'pending',createdAt:'2026-10-28T00:00:00Z',updatedAt:'2026-10-28T00:00:00Z'};
 const settled={...first,replyStatus:'replied',updatedAt:'2026-10-28T00:00:01Z'};
 const reply={id:'project-reply',projectId:'alpha',seq:2,role:'agent',body:'项目答复',createdAt:'2026-10-28T00:00:01Z',updatedAt:'2026-10-28T00:00:01Z'};
 const messages=upsertMessage(upsertMessage([first],settled),reply);
 assert.equal(replyState(messages).kind,'idle');
 const html=discussionSection('project:alpha',{messages},undefined,true);
 assert.match(html,/项目总对话/);assert.match(html,/项目目标/);assert.match(html,/project:alpha/);assert.doesNotMatch(html,/等你在「需要你处理」里审核/);
});

test('project plans show versions, exact dependencies and review actions; inspection requires scope and selection',async()=>{
 const {projectPlans}=await import('../desktop/src/ui/project-plans.ts');const {inspectionForm,projectSuggestions}=await import('../desktop/src/ui/project-inspection.ts');
 const plan={id:'plan',projectId:'p',version:3,status:'pending',content:'## 问题\n登录',tasks:[{key:'api',title:'API',goal:'goal',acceptance:'test',dependsOn:[]},{key:'ui',title:'UI',goal:'goal',acceptance:'test',dependsOn:['api']}],workItems:{}};
 const html=projectPlans([plan]);assert.match(html,/data-version="3"/);assert.match(html,/前置：api/);assert.match(html,/批准并创建 2 个工作项/);
 const inspection=inspectionForm('p',true);assert.match(inspection,/name="scope"/);assert.match(inspection,/可能计费/);assert.match(inspection,/disabled/);
 const suggestions=projectSuggestions([{id:'s',projectId:'p',title:'<script>bad</script>',goal:'目标',reason:'src/a.ts:1',acceptance:'验收',commit:'abcdef',status:'proposed'}]);
 assert.match(suggestions,/type="checkbox"/);assert.match(suggestions,/将所选转为需求/);assert.doesNotMatch(suggestions,/<script>/);assert.match(suggestions,/abcdef/);
 const messages=[{...msg({workItemId:undefined}),inspectionCommit:'abc',toolCalls:[{name:'submit_project_plan',input:{}},{name:'submit_inspection_suggestions',input:{}},{name:'read_file',input:{path:'a.ts'}}]}];
 assert.match(discussionLog({messages}),/查看了 1 处代码/);
});

test('conversation editing state survives view replacement and keeps in-flight actions and errors scoped',async()=>{
 const {ConversationEditors}=await import('../desktop/src/discussion.ts');const editors=new ConversationEditors(),a=editors.get('project:a');
 a.draft='尚未发出的消息';a.scope='只检查登录';a.notes.set('plan-a','保留原流程');a.selected.add('suggestion-a');
 const b=editors.get('project:b');assert.equal(b.draft,'');assert.equal(b.selected.size,0);
 assert.equal(editors.get('project:a').draft,'尚未发出的消息');assert.equal(editors.get('project:a').notes.get('plan-a'),'保留原流程');
 assert.ok(editors.begin('project:a','send'));assert.equal(editors.begin('project:a','send'),false);
 assert.ok(editors.get('project:a').pending.has('send'));assert.ok(!editors.get('project:b').pending.has('send'));
 editors.finish('project:a','send','发送失败');assert.equal(editors.get('project:a').errors.get('send'),'发送失败');
 assert.ok(editors.begin('project:a','send'));assert.ok(!editors.get('project:a').errors.has('send'));
 editors.finish('project:a','send');assert.equal(editors.get('project:a').selected.has('suggestion-a'),true);
});

test('直接和它对话: a wide view that names the agent, shows each code read in order and can interrupt the step in flight', () => {
  const discussion = { canSubmitPlan: true, messages: [
    msg({ id: 'a', seq: 1, body: '导出要支持哪些格式？', replyStatus: 'replied' }),
    msg({ id: 'b', seq: 2, role: 'agent', agentId: 'pm-1', body: '看过现有实现，建议先做 CSV',
      toolCalls: [{ name: 'list_files', input: { path: 'src' } }, { name: 'read_file', input: { path: 'src/export.ts', start_line: 1, end_line: 80 } }] }),
    msg({ id: 'c', seq: 3, body: '好，那 Excel 呢', replyStatus: 'pending' }),
  ] };
  const html = talkSheet('w1', '导出 <报表>', discussion);
  assert.match(html, /你在直接和 pm-1 对话，总管只旁观/);
  assert.match(html, /data-talk-return="w1"[^>]*>交还总管/);
  assert.match(html, /导出 &lt;报表&gt;/);
  assert.match(html, /<ol class="msg-steps"><li class="mono">列出 src<\/li><li class="mono">读取 src\/export\.ts 第 1～80 行<\/li><\/ol><div class="prose">看过现有实现/, 'steps come before the reply, in order');
  assert.match(html, /产品经理正在回复… <button[^>]*data-discussion-interrupt>打断这一步/);
  assert.match(html, /<button type="submit" class="btn-ink" disabled>/, 'no second message while replying');
  assert.doesNotMatch(discussionLog(discussion), /data-discussion-interrupt/, 'the project conversation keeps its compact form');
  const entry = talkEntry('w1', discussion);
  assert.match(entry, /你：好，那 Excel 呢/);
  assert.match(entry, /正在回复/);
  assert.match(entry, /data-talk="w1"[^>]*>直接和它对话/);
  assert.match(talkEntry('w2', { messages: [] }), /还没有对话/);
});

test('watching an executing agent: steps in order, a disabled input that says why, and an entry only for agent-run stages', async () => {
  const { watchEntry, watchSheet, watchableStage } = await import('../desktop/src/ui/activity.ts');
  const stage = (over) => ({ id: 's', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'completed', attempts: 1, updatedAt: T(0), ...over });
  const stages = [stage({ id: 'd', agentId: 'coder', status: 'claimed', attempts: 2 }), stage({ id: 'm', seq: 4, stageKey: 'merge', agentId: 'core-merge', status: 'blocked' })];
  assert.equal(watchableStage(stages).id, 'd', 'core-run stages are not watched');
  assert.match(watchEntry({ id: 'w1', stages }), /coder 正在执行研发（第 2 次）.*data-watch="w1"/);
  assert.equal(watchEntry({ id: 'w2', stages: [stage({ agentId: 'core-ci', stageKey: 'ci' })] }), '');
  const reason = '运行中输入、工具审批、打断与接管随 PC-07（#148）提供';
  const activity = { stageId: 'd', stageKey: 'develop', attempt: 2, agentId: 'coder', engine: 'claude-code', running: true, takeover: { available: false, reason },
    steps: [{ kind: 'text', text: '先看 <echo>' }, { kind: 'tool', id: 't1', label: '读取文件', detail: 'src/echo.ts', status: 'ok' }, { kind: 'tool', id: 't2', label: '运行命令', detail: 'npm test', status: 'running' }] };
  const html = watchSheet('w1', '加 HEAD', activity);
  assert.match(html, /你在旁观 coder 执行研发（第 2 次，进行中）/);
  assert.match(html, /先看 &lt;echo&gt;[\s\S]*读取文件[\s\S]*src\/echo\.ts[\s\S]*is-running/);
  assert.match(html, /<textarea name="input"[^>]* disabled placeholder="暂时只能旁观"><\/textarea>[\s\S]*<button type="submit" class="btn-ink" disabled>发送[\s\S]*data-watch-note>运行中输入、工具审批、打断与接管随 PC-07（#148）提供/, 'an older core without input keeps the input disabled');
  assert.match(html, /data-talk-return="w1">交给总管/);
  assert.match(watchSheet('w1', 't', { ...activity, running: false, steps: [] }), /这次尝试没有留下可读的输出/);
});

test('watching with live input on: the input is enabled, says when it lands, and lists what you added with delivery', async () => {
  const { watchSheet, watchLogHtml, watchInputNote } = await import('../desktop/src/ui/activity.ts');
  const { buildTimeline } = await import('../desktop/src/timeline.ts');
  const activity = { stageId: 'd', stageKey: 'develop', attempt: 1, agentId: 'coder', engine: 'claude-code', running: true, steps: [],
    takeover: { available: true },
    input: { available: true, sent: [{ seq: 2, text: '顺便补 <测试>', at: T(1), actor: 'admin', delivered: true }, { seq: 3, text: '用中文注释', at: T(2), actor: 'admin', delivered: false }] } };
  const html = watchSheet('w1', '加 HEAD', activity);
  assert.match(html, /data-watch-input="d"/);
  assert.match(html, /<textarea name="input"[^>]*placeholder="补充给 coder 的话[^"]*"><\/textarea>/);
  assert.doesNotMatch(html, /<textarea[^>]* disabled/);
  assert.match(watchInputNote(activity), /^coder 做完当前这一步后会看到。接管后还可以打断这一步/);
  assert.match(watchLogHtml(activity), /已送达<\/span><div class="prose">顺便补 &lt;测试&gt;[\s\S]*等待送达<\/span><div class="prose">用中文注释/);
  const closed = { ...activity, input: { available: false, reason: '这次执行已经给出结论或已结束，补充的消息不会再送达', sent: [] } };
  assert.equal(watchInputNote(closed), '这次执行已经给出结论或已结束，补充的消息不会再送达');
  assert.match(watchSheet('w1', 't', closed), /<textarea name="input"[^>]* disabled/);

  const stages = [{ id: 'd', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, updatedAt: T(0) }];
  const workItem = { id: 'w1', projectId: 'p', title: '加 HEAD', goal: 'g', status: 'running', template: 'development', createdAt: T(0), updatedAt: T(0) };
  const entries = buildTimeline([
    { seq: 1, createdAt: T(0), type: 'work_item.created', payload: { workItem, stages } },
    { seq: 2, createdAt: T(1), type: 'stage_task.input', payload: { workItemId: 'w1', stageId: 'd', attempt: 1, inputSeq: 2, body: '顺便补一条 HEAD 的测试', actor: 'admin' } },
  ]);
  assert.deepEqual(entries.filter(e => e.seq === 2).map(e => [e.actor, e.tone, e.text]), [['你', 'human', '在研发第 1 次执行中补充：顺便补一条 HEAD 的测试']]);
});

test('taking over an executing agent: the banner offers takeover, then interrupt and a confirmed hand-back; the timeline records each step', async () => {
  const { watchBannerHtml, watchInputNote, watchPlaceholder } = await import('../desktop/src/ui/activity.ts');
  const { buildTimeline } = await import('../desktop/src/timeline.ts');
  const activity = { stageId: 'd', stageKey: 'develop', attempt: 1, agentId: 'coder', engine: 'claude-code', running: true, steps: [],
    takeover: { available: true }, input: { available: true, sent: [] } };
  const watching = watchBannerHtml('w1', activity);
  assert.match(watching, /你在旁观 coder 执行研发（第 1 次，进行中）。<button[^>]*data-watch-takeover>接管<\/button>/);
  assert.match(watching, /data-stage-id="d" data-attempt="1" data-watch-takeover>/, 'takeover carries the attempt it was offered for');
  assert.doesNotMatch(watching, /data-watch-interrupt|data-watch-handback/);
  assert.doesNotMatch(watchBannerHtml('w1', { ...activity, takeover: { available: false, reason: '只支持本机' } }), /data-watch-takeover/, 'no takeover button when the core cannot take over');

  const held = { ...activity, takeover: { available: true, by: 'admin', at: T(1) } };
  const banner = watchBannerHtml('w1', held);
  assert.match(banner, /你在直接和 coder 对话，总管只旁观。<button[^>]*data-watch-interrupt>打断这一步<\/button><button[^>]*data-watch-handback>交还总管/);
  assert.doesNotMatch(banner, /data-talk-return/, 'while you hold it, handing back is the way out, not handing a message to the coordinator');
  assert.doesNotMatch(watchBannerHtml('w1', { ...held, running: false }), /data-watch-interrupt/, 'nothing to interrupt once it stopped running');
  const confirming = watchBannerHtml('w1', held, { confirmHandback: true });
  assert.match(confirming, /交还后它做完手上这一轮就结束这次执行[\s\S]*data-watch-handback-confirm>确认交还[\s\S]*data-watch-handback-cancel>取消/);
  assert.match(confirming, /data-stage-id="d" data-attempt="1" data-watch-handback-confirm>/, 'the confirmed hand-back carries the attempt');
  assert.match(banner, /data-stage-id="d" data-attempt="1" data-watch-interrupt>/);
  assert.match(watchBannerHtml('w1', held, { busy: true }), /data-watch-interrupt disabled/);
  assert.match(watchBannerHtml('w1', held, { error: '没有交还：分支历史被<改写>' }), /role="alert">没有交还：分支历史被&lt;改写&gt;/);
  assert.match(watchInputNote(held), /打断这一步.*白名单外的工具会在上面等你批准/);
  assert.equal(watchPlaceholder(held), '直接告诉 coder 接下来怎么做');

  const stages = [{ id: 'd', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, updatedAt: T(0) }];
  const workItem = { id: 'w1', projectId: 'p', title: '加 HEAD', goal: 'g', status: 'running', template: 'development', createdAt: T(0), updatedAt: T(0) };
  const step = (seq, payload) => ({ seq, createdAt: T(seq), type: 'stage_task.takeover', payload: { workItemId: 'w1', stageId: 'd', attempt: 1, actor: 'admin', ...payload } });
  const entries = buildTimeline([
    { seq: 1, createdAt: T(0), type: 'work_item.created', payload: { workItem, stages } },
    step(2, { action: 'taken' }),
    step(3, { action: 'interrupted', inputSeq: 4 }),
    step(4, { action: 'handed_back', snapshot: { head: 'abcdef1234', commits: [{ sha: '1234567890', subject: '加 HEAD' }], modified: ['src/echo.ts'] } }),
    step(5, { action: 'cancelled', reason: '这次执行刚好给出结论' }),
  ]).filter(e => e.seq > 1);
  assert.deepEqual(entries.map(e => [e.actor, e.text]), [
    ['你', '直接接管了研发第 1 次执行，总管只旁观'],
    ['你', '打断了研发第 1 次执行的当前这一步'],
    ['你', '把研发第 1 次执行交还总管：1 个新提交、1 个未提交的文件（头提交 abcdef1）'],
    ['核心', '接管研发第 1 次执行没有生效：这次执行刚好给出结论'],
  ]);
  assert.equal(entries[2].detail, '1234567 加 HEAD\n未提交：src/echo.ts');
});

test('tool approvals while taken over: a red card per waiting call, answered ones read as a quiet record, and the timeline names the decision', async () => {
  const { watchApprovalsHtml, watchLogHtml, watchSheet } = await import('../desktop/src/ui/activity.ts');
  const { buildTimeline } = await import('../desktop/src/timeline.ts');
  const approvals = [
    { id: 'r1', tool: 'Bash', detail: 'npm install <left-pad>', at: T(1), status: 'pending' },
    { id: 'r2', tool: 'WebFetch', detail: 'https://example.com', at: T(2), status: 'allowed', by: 'admin', decidedAt: T(3) },
    { id: 'r3', tool: 'Bash', detail: 'curl x', at: T(2), status: 'denied', by: 'core', decidedAt: T(3) },
  ];
  const held = { stageId: 'd', stageKey: 'develop', attempt: 1, agentId: 'coder', engine: 'claude-code', running: true, steps: [{ kind: 'interrupted' }],
    takeover: { available: true, by: 'admin', at: T(1) }, input: { available: true, sent: [] }, approvals };
  const cards = watchApprovalsHtml(held);
  assert.equal((cards.match(/class="watch-approval"/g) ?? []).length, 1, 'only the waiting call gets a card');
  assert.match(cards, /coder 想用 Bash[\s\S]*npm install &lt;left-pad&gt;[\s\S]*class="btn-grease"[^>]*data-watch-approve="r1">允许这一次[\s\S]*data-watch-deny="r1">拒绝/);
  assert.match(watchApprovalsHtml(held, { busy: true }), /data-watch-approve="r1" disabled/);
  assert.match(cards, /data-stage-id="d" data-attempt="1" data-watch-approve="r1"/);
  assert.equal(watchApprovalsHtml({ ...held, takeover: { available: true } }), '', 'no cards unless you hold the takeover');
  const log = watchLogHtml(held);
  assert.match(log, /已打断<\/span><span class="watch-label">你打断了这一步/);
  assert.match(log, /你允许了这一次<\/span><span class="watch-label">WebFetch[\s\S]*按白名单拒绝<\/span><span class="watch-label">Bash/);
  assert.doesNotMatch(log, /npm install/, 'the waiting call is shown as a card, not in the record');
  assert.match(watchSheet('w1', 't', held), /<div data-watch-approvals>[\s\S]*watch-approval[\s\S]*<\/div>\s*<form/);

  const stages = [{ id: 'd', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, updatedAt: T(0) }];
  const workItem = { id: 'w1', projectId: 'p', title: 't', goal: 'g', status: 'running', template: 'development', createdAt: T(0), updatedAt: T(0) };
  const entries = buildTimeline([
    { seq: 1, createdAt: T(0), type: 'work_item.created', payload: { workItem, stages } },
    { seq: 2, createdAt: T(1), type: 'stage_task.approval', payload: { workItemId: 'w1', stageId: 'd', attempt: 1, requestId: 'r1', tool: 'Bash', detail: 'npm install left-pad', allowed: true, actor: 'admin', inputSeq: 4 } },
    { seq: 3, createdAt: T(2), type: 'stage_task.approval', payload: { workItemId: 'w1', stageId: 'd', attempt: 1, requestId: 'r2', tool: 'WebFetch', detail: 'https://example.com', allowed: false, actor: 'admin', inputSeq: 5 } },
  ]).filter(e => e.seq > 1);
  assert.deepEqual(entries.map(e => [e.actor, e.text]), [['你', '允许了这一次 Bash：npm install left-pad'], ['你', '拒绝了 WebFetch：https://example.com']]);
});

test('taken-over Codex questions render as a neutral form with draft-preserving refresh, and cancelled requests read as void', async () => {
  const { JSDOM } = await import('jsdom');
  const { watchApprovalsHtml, watchLogHtml } = await import('../desktop/src/ui/activity.ts');
  const { readAllQuestionDrafts, readQuestionAnswers } = await import('../desktop/src/ui/question-card.ts');
  const question = { id: 'q1', tool: '向你提问', detail: '口令：部署口令？', at: T(1), status: 'pending',
    questions: [{ id: 'env', header: '环境', question: '部署到哪？', options: [{ label: 'staging', description: '预发' }, { label: 'prod', description: '线上' }] },
      { id: 'pw', header: '口令', question: '部署口令？', isSecret: true }] };
  const held = { stageId: 'd', stageKey: 'develop', attempt: 2, agentId: 'coder', engine: 'codex', running: true, steps: [],
    takeover: { available: true, by: 'admin', at: T(1) }, input: { available: true, sent: [] },
    approvals: [question, { id: 'q0', tool: '运行命令', detail: 'npm test', at: T(0), status: 'cancelled' }] };
  const html = watchApprovalsHtml(held);
  assert.match(html, /class="watch-approval watch-question"/);
  assert.match(html, /coder 在问你/);
  assert.match(html, /data-stage-id="d" data-attempt="2" data-watch-approve="q1"[^>]*>提交回答/);
  assert.match(html, /data-watch-deny="q1"[^>]*>跳过/);
  assert.match(html, /type="password"/);
  assert.equal((html.match(/data-question-card/g) ?? []).length, 1, '作废的请求不再给卡片');
  assert.match(watchLogHtml(held), /已作废<\/span><span class="watch-label">运行命令/);

  const dom = new JSDOM(`<div id="box">${html}</div>`);
  const box = dom.window.document.querySelector('#box');
  box.querySelector('[data-question-choice][value="prod"]').checked = true;
  box.querySelector('[data-question="pw"] [data-question-other]').value = ' pass word ';
  const drafts = readAllQuestionDrafts(box);
  const redrawn = new JSDOM(`<div id="box">${watchApprovalsHtml(held, {}, drafts)}</div>`).window.document.querySelector('#box');
  assert.equal(redrawn.querySelector('[data-question-choice][value="prod"]').checked, true, '刷新后保留选择');
  assert.equal(redrawn.querySelector('[data-question="pw"] [data-question-other]').value, ' pass word ');
  const card = redrawn.querySelector('[data-question-card]');
  assert.deepEqual(readQuestionAnswers(card, question.questions), { answers: { env: ['prod'], pw: [' pass word '] }, missing: [] }, '口令原样提交');
});

test('resuming a blocked attempt: the banner offers to continue its session, a resumed takeover says so, and the timeline records it', async () => {
  const { watchBannerHtml, watchInputNote } = await import('../desktop/src/ui/activity.ts');
  const { buildTimeline } = await import('../desktop/src/timeline.ts');
  const ended = { stageId: 'd', stageKey: 'develop', attempt: 1, agentId: 'coder', engine: 'claude-code', running: false, steps: [],
    takeover: { available: false, reason: '这次执行已经结束' }, input: { available: false, reason: '这次执行已经给出结论或已结束，补充的消息不会再送达', sent: [] }, resume: { available: true } };
  assert.match(watchBannerHtml('w1', ended), /已结束）。<button type="button" class="link" data-watch-resume>接着这次会话<\/button>/);
  assert.match(watchInputNote(ended), /「接着这次会话」会带着它的上下文重新执行，开始后由你直接接管/);
  const gone = { ...ended, resume: { available: false, reason: '会话记录已清理' } };
  assert.doesNotMatch(watchBannerHtml('w1', gone), /data-watch-resume/);
  assert.equal(watchInputNote(gone), '这次执行已经给出结论或已结束，补充的消息不会再送达');
  const resumed = { ...ended, attempt: 2, running: true, resume: undefined, resumedFrom: 1, takeover: { available: true, by: 'admin', at: T(2) }, input: { available: true, sent: [] } };
  assert.match(watchBannerHtml('w1', resumed), /你在直接和 coder 对话（接着第 1 次的会话），总管只旁观。/);

  const stages = [{ id: 'd', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'needs_attention', attempts: 1, updatedAt: T(0) }];
  const workItem = { id: 'w1', projectId: 'p', title: 't', goal: 'g', status: 'needs_attention', template: 'development', createdAt: T(0), updatedAt: T(0) };
  const entries = buildTimeline([
    { seq: 1, createdAt: T(0), type: 'work_item.created', payload: { workItem, stages } },
    { seq: 2, createdAt: T(1), type: 'work_item.controlled', payload: { workItemId: 'w1', stageId: 'd', attempt: 1, action: 'resume', actor: 'admin', newAgentId: 'coder' } },
    { seq: 3, createdAt: T(2), type: 'stage_task.takeover', payload: { workItemId: 'w1', stageId: 'd', attempt: 2, action: 'taken', actor: 'admin', resumedFrom: 1 } },
  ]).filter(e => e.seq > 1);
  assert.deepEqual(entries.map(e => [e.actor, e.text]), [
    ['你', '要求接着第 1 次执行的会话重新执行，开始后直接接管'],
    ['你', '接着第 1 次的会话开始研发第 2 次执行，直接接管，总管只旁观'],
  ]);
});

test('takeover, hand-back and approvals send the attempt to the core as ?attempt=', async t => {
  const { CoreClient } = await import('../desktop/src/api.ts');
  const urls = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { urls.push([init.method, url]); return new Response('{}', { status: 200 }); };
  t.after(() => { globalThis.fetch = fetch; });
  const client = new CoreClient('http://core', 'tok');
  await client.stageTakeover('s/1', 'takeover', 2);
  await client.stageTakeover('s/1', 'handback', 2);
  await client.decideStageApproval('s/1', 'r1', 'allow', 2);
  assert.deepEqual(urls, [
    ['POST', 'http://core/api/v1/stages/s%2F1/takeover?attempt=2'],
    ['POST', 'http://core/api/v1/stages/s%2F1/handback?attempt=2'],
    ['POST', 'http://core/api/v1/stages/s%2F1/approvals/r1?attempt=2'],
  ]);
});

test('an action refused because the attempt moved on explains itself once on the new attempt, without stale controls', async () => {
  const { App } = await import('../desktop/src/ui/app.ts');
  const { carryWatchFailure, watchBannerHtml } = await import('../desktop/src/ui/activity.ts');
  const activity = attempt => ({ stageId: 'd', stageKey: 'develop', attempt, agentId: 'coder', engine: 'claude-code', running: false, steps: [],
    takeover: { available: false, reason: '这次执行已经结束' }, input: { available: false, sent: [] } });
  let current = activity(2);
  const app = Object.create(App.prototype);
  Object.assign(app, {
    selection: { kind: 'watch', id: 'w1' }, activity: new Map([['w1', { data: activity(1) }]]), details: new Map(),
    board: { items: new Map([['w1', { id: 'w1', stages: [{ id: 'd', seq: 0, stageKey: 'develop', agentId: 'coder', attempts: 2, status: 'claimed' }] }]]) },
    client: {
      stageTakeover: async () => { throw new Error('执行尝试已过期'); },
      stageActivity: async () => current,
    },
    renderPane() {},
  });
  // 交还已点过确认：失败后不该在新的那次上留下「等确认交还」
  app.watchControl = { stageId: 'd', attempt: 1, confirmHandback: true };
  await app.controlStage('handback', 'd', 1);
  assert.deepEqual(app.watchControl, { stageId: 'd', attempt: 2, error: '没有交还：执行尝试已过期。执行尝试已变化：第 1 次已结束，现在是第 2 次，请重新操作。' });
  assert.match(watchBannerHtml('w1', current, app.watchControl), /role="alert">没有交还：执行尝试已过期。执行尝试已变化：第 1 次已结束，现在是第 2 次/);
  // 只带一次：之后又换了一次执行时不再沿用
  current = activity(3);
  await app.loadActivity('w1');
  assert.equal(app.watchControl.attempt, 2, 'the carried reason stays with attempt 2; rendering filters it out for attempt 3');
  // 失败时执行没变：原因照旧留在这次上
  assert.deepEqual(carryWatchFailure({ stageId: 'd', attempt: 3, error: '没有接管：x' }, activity(3)), { stageId: 'd', attempt: 3, error: '没有接管：x' });
  assert.match(carryWatchFailure({ stageId: 'old', attempt: 1, error: '没有打断：x' }, activity(1)).error, /执行已换到研发第 1 次，请重新操作/);
});
