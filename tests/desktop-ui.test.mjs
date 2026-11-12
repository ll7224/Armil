import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTimeline, actorOf } from '../desktop/src/timeline.ts';
import { orderGroups, waitingCount } from '../desktop/src/lobby.ts';
import { fromSnapshot } from '../desktop/src/board.ts';

const T = n => `2026-10-25T08:00:${String(n).padStart(2, '0')}.000Z`;
const stage = (over = {}) => ({ id: 's1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'blocked', attempts: 0, updatedAt: T(0), ...over });
const item = (over = {}) => ({ id: 'w1', projectId: 'p', template: 'development', title: 't', goal: '做一件事', status: 'pending', createdAt: T(0), updatedAt: T(0), ...over });

test('timeline: stage transitions, human decisions and agent output read as a log', () => {
  const merge = stage({ id: 's2', seq: 1, stageKey: 'merge', capability: 'merge' });
  const events = [
    { seq: 1, createdAt: T(1), type: 'work_item.created', payload: { workItem: item(), stages: [stage(), merge] } },
    { seq: 2, createdAt: T(2), type: 'stage_task.updated', payload: { stageTask: stage({ status: 'claimed', attempts: 1, agentId: 'coder' }) } },
    { seq: 3, createdAt: T(2), type: 'work_item.updated', payload: { workItem: item({ status: 'running' }) } },
    // 只改等待原因之类的事件不产生条目
    { seq: 4, createdAt: T(3), type: 'stage_task.updated', payload: { stageTask: stage({ status: 'claimed', attempts: 1, agentId: 'coder' }) } },
    { seq: 5, createdAt: T(4), type: 'stage_task.updated', payload: { stageTask: stage({ status: 'completed', attempts: 1, agentId: 'coder', result: '加了 /ping' }) } },
    { seq: 6, createdAt: T(5), type: 'stage_task.updated', payload: { stageTask: { ...merge, status: 'claimed', attempts: 1, agentId: 'core-merge' } } },
    // 同一事务：先开门禁、再把阶段转待人处理，只记一条
    { seq: 7, createdAt: T(6), type: 'gate.updated', payload: { gate: { id: 'g1', gate: 'merge', status: 'pending', workItemId: 'w1' } } },
    { seq: 8, createdAt: T(6), type: 'stage_task.updated', payload: { stageTask: { ...merge, status: 'needs_attention', attempts: 1, agentId: 'core-merge', attentionReason: '等待合并审批' } } },
    { seq: 9, createdAt: T(7), type: 'gate.updated', payload: { gate: { id: 'g1', gate: 'merge', status: 'approved', decidedBy: 'admin', decisionNote: '看过了', workItemId: 'w1' } } },
    { seq: 10, createdAt: T(8), type: 'work_item.updated', payload: { workItem: item({ status: 'completed' }) } },
  ];
  const timeline = buildTimeline(events);
  assert.deepEqual(timeline.map(e => [e.actor, e.tone, e.text]), [
    ['核心', 'quiet', '任务创建（手动发布）'],
    ['coder', 'quiet', '开始研发'],
    ['coder', 'agent', '研发完成'],
    ['核心', 'quiet', '开始合并门禁'],
    ['核心', 'attention', '等待合并审批'],
    ['你', 'human', '批准了合并审批'],
    ['核心', 'success', '任务完成'],
  ]);
  assert.equal(timeline[2].detail, '加了 /ping');
  assert.equal(timeline[5].detail, '看过了');
});

test('timeline: clarifications, plans, retries and stops', () => {
  const product = stage({ stageKey: 'product', capability: 'product' });
  const events = [
    { seq: 1, createdAt: T(1), type: 'work_item.created', payload: { workItem: item({ source: { kind: 'issue', repo: 'o/r', number: 1, url: 'u' } }), stages: [product] } },
    { seq: 2, createdAt: T(2), type: 'stage_task.updated', payload: { stageTask: { ...product, status: 'claimed', attempts: 1, agentId: 'pm' } } },
    { seq: 3, createdAt: T(3), type: 'artifact.updated', payload: { artifact: { id: 'a1', stageId: 's1', kind: 'clarification', status: 'pending', version: 1, questions: ['搜什么？'] } } },
    { seq: 4, createdAt: T(4), type: 'artifact.updated', payload: { artifact: { id: 'a1', stageId: 's1', kind: 'clarification', status: 'answered', version: 1, questions: ['搜什么？'], answers: ['站内文档'] } } },
    { seq: 5, createdAt: T(4), type: 'stage_task.updated', payload: { stageTask: { ...product, status: 'ready', attempts: 1, agentId: 'pm' } } },
    { seq: 6, createdAt: T(5), type: 'stage_task.updated', payload: { stageTask: { ...product, status: 'claimed', attempts: 2, agentId: 'pm' } } },
    { seq: 7, createdAt: T(6), type: 'artifact.updated', payload: { artifact: { id: 'a2', stageId: 's1', kind: 'plan', status: 'submitted', version: 1, content: '## 方案' } } },
    { seq: 8, createdAt: T(7), type: 'work_item.updated', payload: { workItem: item({ status: 'failed', stopReason: '方案审核被拒绝' }) } },
  ];
  assert.deepEqual(buildTimeline(events).map(e => [e.actor, e.text]), [
    ['核心', '任务创建（由 Issue o/r#1 准入）'],
    ['pm', '开始产品拆解'],
    ['pm', '提出 1 个澄清问题'],
    ['你', '回答了澄清问题'],
    ['核心', '产品拆解重新排队'],
    ['pm', '开始产品拆解（第 2 次）'],
    ['pm', '提交第 1 版方案'],
    ['核心', '任务已停止：方案审核被拒绝'],
  ]);
  assert.equal(actorOf('core-delivery'), '核心');
  assert.equal(actorOf(undefined), '核心');
});

test('waiting orders: groups by urgency, catches blocked tasks with no pending decision, filters by project', () => {
  const board = fromSnapshot({ seq: 1, workItems: [
    { ...item({ id: 'w1', projectId: 'a', status: 'needs_attention' }), stages: [stage({ workItemId: 'w1', status: 'needs_attention', attentionReason: '等待合并审批' })] },
    { ...item({ id: 'w2', projectId: 'a', status: 'needs_attention' }), stages: [stage({ id: 's9', workItemId: 'w2', status: 'needs_attention', attentionReason: '项目预算已用尽' })] },
    { ...item({ id: 'w3', projectId: 'b', status: 'running' }), stages: [] },
  ] });
  const decisions = [
    { kind: 'candidate', id: 'c1', projectId: 'b', title: '建议区', body: '', url: 'u', score: 60, createdAt: T(1) },
    { kind: 'gate', id: 'g1', workItemId: 'w1', workItemTitle: 't', title: '合并审批', body: '', actions: ['approve'], createdAt: T(2) },
  ];
  const groups = orderGroups(decisions, board, { plans: [], suggestions: [] }, { callsign: id => id, projectName: id => id });
  assert.deepEqual(groups.map(g => [g.key, g.entries.length]), [['plan', 1], ['blocked', 1], ['candidate', 1]]);
  assert.equal(groups[1].entries[0].note, '项目预算已用尽', 'a budget pause shows up although nothing is pending');
  assert.equal(waitingCount(groups), 2, 'suggestions do not count as urgent');
  assert.deepEqual(orderGroups(decisions, board, { plans: [], suggestions: [] }, { callsign: id => id, projectName: id => id }, 'b').map(g => g.key), ['candidate']);
});

test('the desktop app never writes the admin token outside the keychain module', () => {
  const dir = 'desktop/src';
  const files = [...readdirSync(dir).map(f => join(dir, f)), ...readdirSync(join(dir, 'ui')).map(f => join(dir, 'ui', f))]
    .filter(f => f.endsWith('.ts') && !f.endsWith('credentials.ts'));
  for (const file of files) assert.ok(!/localStorage|sessionStorage|indexedDB/.test(readFileSync(file, 'utf8')), file);
});

/** Exercise the actual App decision/render path without starting a core or browser. */
async function decisionHarness(t, selection, decisions) {
  const { App } = await import('../desktop/src/ui/app.ts');
  const slot = { innerHTML: '' };
  let resolve;
  const response = new Promise(done => { resolve = done; });
  const app = Object.create(App.prototype);
  Object.assign(app, {
    root: { querySelector: selector => selector === '.plate-slot' ? slot : { classList: { toggle() {} } } },
    client: { decideGate: () => response, decideCandidate: () => response },
    selection, decisions, board: { items: new Map() }, details: new Map(), plates: new Map(), drawnPlate: '', compact: false,
    refreshDecisions: async () => {}, loadDetail: async () => {},
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { app, slot, resolve, form: { querySelector: () => null } };
}

const gateDecision = (id, workItemId) => ({ kind: 'gate', id, workItemId, title: `审批 ${id}`, actions: ['approve'], createdAt: T(0) });

test('approval feedback stays with its task after the decision disappears and while switching tasks', async t => {
  const { app, slot, resolve, form } = await decisionHarness(t, { kind: 'task', id: 'a' }, [gateDecision('ga', 'a'), gateDecision('gb', 'b')]);
  const pending = app.decide('gate:ga', 'approve', form);
  app.decisions = [gateDecision('gb', 'b')]; // SSE can remove the decision before the HTTP response.
  resolve();
  await Promise.resolve();
  assert.match(slot.innerHTML, /已放行/);
  app.selection = { kind: 'task', id: 'b' };
  app.renderPlate();
  assert.match(slot.innerHTML, /data-plate="gate:gb"/);
  assert.doesNotMatch(slot.innerHTML, /is-cleared/);
  app.selection = { kind: 'task', id: 'a' };
  app.renderPlate();
  assert.match(slot.innerHTML, /已放行/, 'the originating task retains its feedback');
  t.mock.timers.tick(900);
  await pending;
  assert.equal(slot.innerHTML, '', 'feedback expires');
});

test('an approval response arriving after navigation does not replace the new task form', async t => {
  const { app, slot, resolve, form } = await decisionHarness(t, { kind: 'task', id: 'a' }, [gateDecision('ga', 'a'), gateDecision('gb', 'b')]);
  const pending = app.decide('gate:ga', 'approve', form);
  app.selection = { kind: 'task', id: 'b' };
  app.renderPlate();
  const otherForm = slot.innerHTML;
  resolve();
  await Promise.resolve();
  assert.equal(slot.innerHTML, otherForm);
  t.mock.timers.tick(900);
  await pending;
});

test('candidate feedback is scoped to the selected candidate, not another item or new-task screen', async t => {
  const candidate = id => ({ kind: 'candidate', id, title: id, body: '', url: 'https://example.com', createdAt: T(0) });
  const { app, slot, resolve, form } = await decisionHarness(t, { kind: 'decision', key: 'candidate:a' }, [candidate('a'), candidate('b')]);
  const pending = app.decide('candidate:a', 'approve', form);
  resolve();
  await Promise.resolve();
  assert.match(slot.innerHTML, /已批准开发/);
  app.selection = { kind: 'decision', key: 'candidate:b' };
  app.renderPlate();
  assert.match(slot.innerHTML, /data-plate="candidate:b"/);
  app.selection = { kind: 'new' };
  app.renderPlate();
  assert.equal(slot.innerHTML, '');
  t.mock.timers.tick(900);
  await pending;
});

test('blocked controls render core eligibility, require stop confirmation and stay read-only on narrow screens', async () => {
  const { blockedPlate } = await import('../desktop/src/ui/detail.ts');
  const controls = { stageId: 's', attempt: 2, retry: false, stop: true, reason: '项目预算不足：上次预估需 $0.086，当前剩余 $0.02；请调整预算并重启核心' };
  const html = blockedPlate('执行受阻', controls);
  assert.match(html, /项目预算不足/);
  assert.match(html, /上次预估需 \$0\.086，当前剩余 \$0\.02/);
  assert.match(html, /data-control="retry" disabled/);
  assert.match(html, /data-control="confirm-stop"/);
  assert.doesNotMatch(html, /data-control="stop"/);
  const confirmed = blockedPlate('执行受阻', controls, { confirmStop: true });
  assert.match(confirmed, /data-control="stop"/);
  assert.match(confirmed, /不会撤销/);
  assert.doesNotMatch(blockedPlate('执行受阻', controls, {}, true), /data-control=/);
  assert.doesNotMatch(blockedPlate('执行受阻'), /data-control=/);
});

test('a task waiting on a decision can still be stopped from below that decision, with confirmation', async t => {
  const { plate } = await import('../desktop/src/ui/detail.ts');
  const controls = { stageId: 's', attempt: 1, retry: false, stop: true, reason: '请先处理待定门禁审批' };
  const review = { kind: 'gate', id: 'g', workItemId: 'a', title: '方案审核', actions: ['approve', 'request-changes', 'reject'], createdAt: T(0) };
  const html = plate(review, {}, false, 0, { controls, state: {} });
  assert.match(html, /data-act="reject"/, 'the decision itself stays');
  assert.match(html, /data-recovery[^]*data-control="confirm-stop"/);
  assert.doesNotMatch(html, /data-control="stop"/, 'stopping needs a second click');
  const confirming = plate(review, {}, false, 0, { controls, state: { confirmStop: true, error: '旧执行正在退出' } });
  assert.match(confirming, /data-control="stop"[^]*data-control="cancel-stop"/);
  assert.match(confirming, /待定的决定一并撤销/);
  assert.match(confirming, /旧执行正在退出/);
  // 核心不允许停止、门禁自带「停止」、没有传入控制、紧凑模式：都不出现停止区
  assert.doesNotMatch(plate(review, {}, false, 0, { controls: { ...controls, stop: false }, state: {} }), /data-control=/);
  assert.doesNotMatch(plate({ ...review, actions: ['approve', 'reject', 'stop'] }, {}, false, 0, { controls, state: {} }), /data-control=/);
  assert.doesNotMatch(plate(review, {}, false, 0), /data-control=/);
  assert.doesNotMatch(plate(review, {}, true, 0, { controls, state: {} }), /data-control=/);
  const clarification = { kind: 'clarification', id: 'c', workItemId: 'a', workItemTitle: 't', title: '待澄清', questions: ['甲？'], options: [], createdAt: T(0) };
  assert.match(plate(clarification, {}, false, 0, { controls, state: {} }), /data-control="confirm-stop"/);

  // 任务详情：决定下方出现停止区，确认后按核心给的阶段与尝试停止，并显示停止完成
  const { app, slot } = await decisionHarness(t, { kind: 'task', id: 'a' }, [review]);
  app.details = new Map([['a', { detail: { controls } }]]);
  app.board.items.set('a', { status: 'needs_attention', stages: [] });
  app.renderPlate();
  assert.match(slot.innerHTML, /data-plate="gate:g"[^]*data-control="confirm-stop"/);
  const recovery = { querySelector: selector => selector === 'textarea[name=note]' ? { value: '需求取消了' } : null };
  await app.controlTask('confirm-stop', { querySelector: () => null });
  assert.match(slot.innerHTML, /确认停止工作项/);
  let sent;
  app.client.controlWorkItem = async (id, action, input) => { sent = { id, action, input }; return { id, status: 'failed', stoppedAt: T(1) }; };
  const pending = app.controlTask('stop', recovery);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(sent, { id: 'a', action: 'stop', input: { stageId: 's', attempt: 1, note: '需求取消了' } });
  assert.match(slot.innerHTML, /已停止工作项/);
  t.mock.timers.tick(900);
  await pending;
});

test('manual retry and stop are visible as human decisions in the timeline', () => {
  const entries = buildTimeline(['retry', 'stop'].map((action, i) => ({ seq: i + 1, createdAt: T(i), type: 'work_item.controlled', payload: { workItemId: 'w', stageId: 's', attempt: 1, action, actor: 'admin', note: '已排查' } })));
  assert.deepEqual(entries.map(e => [e.actor, e.tone, e.text, e.detail]), [['你', 'human', '要求重试当前阶段', '已排查'], ['你', 'human', '停止了工作项', '已排查']]);
});

test('explicit retry selection shows availability and preserves the selected route in the timeline', async t => {
  const { blockedPlate } = await import('../desktop/src/ui/detail.ts');
  const controls={stageId:'s',attempt:1,retry:true,stop:true,agents:[{id:'codex',role:'程序员',engine:'codex',provider:'openai',model:'gpt'},
    {id:'bad',role:'旧 Agent',engine:'claude-code',provider:'anthropic',model:'m',reason:'缺少 Key'}]};
  const html=blockedPlate('受阻',controls,{retryAgentId:'codex'});
  assert.match(html,/value="codex" selected/);assert.match(html,/value="bad" disabled/);assert.match(html,/缺少 Key/);
  const events=[{seq:1,createdAt:T(1),type:'work_item.controlled',payload:{workItemId:'w',stageId:'s',attempt:1,action:'retry',actor:'admin',oldAgentId:'old',newAgentId:'codex',route:{engine:'codex',provider:'openai',model:'gpt',connectionId:'relay'}}}];
  assert.match(buildTimeline(events)[0].text,/指定 codex/);assert.match(buildTimeline(events)[0].detail,/old → codex · codex · openai \/ gpt · relay/);
  const {app,form}=await decisionHarness(t,{kind:'task',id:'a'},[]);
  app.details=new Map([['a',{detail:{controls}}]]);app.board.items.set('a',{status:'needs_attention',stages:[]});
  form.querySelector=selector=>selector==='select[name=retryAgentId]'?{value:'codex'}:null;
  let sent;app.client.controlWorkItem=async(_id,_action,input)=>{sent=input;return {id:'a',status:'running'}};
  const pending=app.controlTask('retry',form);await Promise.resolve();await Promise.resolve();
  assert.equal(sent.agentId,'codex');t.mock.timers.tick(900);await pending;
});

test('ready task explains why its specified retry is waiting', async () => {
  const {taskSheet}=await import('../desktop/src/ui/detail.ts');
  const waiting=stage({status:'ready',retryAgentId:'codex',agentId:'old',waitingReason:'等待指定 Agent codex 空闲'});
  const detail={...item({status:'running'}),stages:[waiting],gates:[],escalations:[],artifacts:[]};
  assert.match(taskSheet(detail,{entries:[],truncated:false},'项目',{compact:false,back:false}),/等待指定 Agent codex 空闲/);
});

test('task detail distinguishes recent supplier attribution, unknown history and unknown cost', async () => {
  const {taskSheet}=await import('../desktop/src/ui/detail.ts');
  const totals={calls:4,costUsd:0.1,unmeterableCalls:0,tokens:{inputTokens:9,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0},unpriced:{calls:1,inputTokens:9,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0}};
  const usage={projectId:'p',...totals,global:totals,recent:[
    {projectId:'p',workItemId:'w1',stageId:'s',attempt:3,connectionId:'relay',provider:'openai',model:'relay-only',costUsd:null,metering:'metered',createdAt:T(0)},
    {projectId:'p',workItemId:'w1',stageId:'s',attempt:2,connectionId:'relay',provider:'openai',model:'gpt',costUsd:0.02,metering:'metered',createdAt:T(0)},
    {projectId:'p',workItemId:'w1',provider:'anthropic',model:'old',costUsd:0.08,metering:'estimated',createdAt:T(0)},
    {projectId:'p',workItemId:'other',provider:'openai',model:'private',costUsd:0,metering:'metered',createdAt:T(0)},
  ]};
  const html=taskSheet({...item(),stages:[],gates:[],escalations:[],artifacts:[]},{entries:[],truncated:false},'项目',{compact:false,back:false,usage});
  assert.match(html,/累计按官方价折算 \$0\.100000（只统计，不设上限）/);assert.match(html,/1 次调用的模型不在官方价格表中，费用未知/);assert.match(html,/费用未知（按用量）/);
  assert.doesNotMatch(html,/预留|预算/);assert.match(html,/供应商 relay/);assert.match(html,/尝试 2/);assert.match(html,/供应商 未知/);assert.match(html,/预估/);assert.doesNotMatch(html,/private/);
});

test('sidebar usage follows the selected project: cost, tokens and cache rate', async () => {
  const {usagePanel,usageFor,cacheRate}=await import('../desktop/src/ui/usage.ts');
  const totals=(cost,tokens,unpricedCalls=0)=>({calls:1,costUsd:cost,unmeterableCalls:0,tokens,unpriced:{calls:unpricedCalls,inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}});
  const overview={global:totals(1.5,{inputTokens:1000,outputTokens:500,cacheReadTokens:8000,cacheWriteTokens:1000},2),
    projects:[{projectId:'a',...totals(1.2,{inputTokens:500,outputTokens:200,cacheReadTokens:1500,cacheWriteTokens:0})}]};
  const all=usagePanel(overview,undefined,'全部项目');
  assert.match(all,/全部项目/);assert.match(all,/\$1\.50/);assert.match(all,/10\.5K/);assert.match(all,/80\.0%/);assert.match(all,/2 次调用/);
  const a=usagePanel(overview,'a','项目 A');
  assert.match(a,/项目 A/);assert.match(a,/\$1\.20/);assert.match(a,/2\.2K/);assert.match(a,/75\.0%/);assert.doesNotMatch(a,/<span>费用未知<\/span>/);
  assert.equal(usageFor(overview,'none').calls,0,'a project without calls shows zero');
  assert.equal(cacheRate(usageFor(overview,'none')),undefined);assert.match(usagePanel(overview,'none','空'),/缓存率<\/span><span class="mono">—/);
  assert.match(usagePanel(undefined,undefined,'全部项目'),/费用<\/span><span class="mono">—/);
  const {navCost}=await import('../desktop/src/ui/usage.ts');
  assert.match(navCost(overview),/\$1\.50\+/,'total row marks unknown-cost calls with +');assert.match(navCost(overview),/另有 2 次调用费用未知/);
  assert.match(navCost(overview,'a'),/>\$1\.20</);assert.match(navCost(overview,'none'),/>\$0\.00</);assert.equal(navCost(undefined,'a'),'');
});

test('stop requires confirmation and the control request retains the original task when selection changes', async t => {
  const { app, slot, form } = await decisionHarness(t, { kind: 'task', id: 'a' }, []);
  const controls = { stageId: 'sa', attempt: 3, retry: true, stop: true };
  app.details = new Map([['a', { detail: { controls } }]]);
  app.board.items.set('a', { status: 'needs_attention', stages: [] });
  const requests = [];
  let resolve;
  app.client.controlWorkItem = (...args) => { requests.push(args); return new Promise(done => { resolve = done; }); };
  await app.controlTask('stop', form);
  assert.equal(requests.length, 0);
  await app.controlTask('confirm-stop', form);
  assert.match(slot.innerHTML, /确认停止工作项/);
  const operation = app.controlTask('stop', form);
  await app.controlTask('stop', form);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], ['a', 'stop', { stageId: 'sa', attempt: 3, note: undefined }]);
  app.selection = { kind: 'new' };
  resolve({ id: 'a', status: 'failed', stoppedAt: T(3) });
  await Promise.resolve();
  await Promise.resolve();
  assert.doesNotMatch(slot.innerHTML, /已停止工作项/);
  t.mock.timers.tick(900);
  await operation;
});

test('failed tasks take the plate only while the core allows retry; a typed note survives a background redraw', async t => {
  const { app, slot } = await decisionHarness(t, { kind: 'task', id: 'a' }, []);
  const stages = [{ status: 'failed', error: 'exit 137' }];
  app.board.items.set('a', { status: 'failed', stages });
  app.details = new Map([['a', { detail: { controls: { stageId: 'sa', attempt: 1, retry: false, stop: true, reason: '已进入清理' } } }]]);
  app.renderPlate();
  assert.equal(slot.innerHTML, '');
  app.details.set('a', { detail: { controls: { stageId: 'sa', attempt: 1, retry: true, stop: true } } });
  app.renderPlate();
  assert.match(slot.innerHTML, /exit 137/);
  app.rememberNote({ name: 'note', value: '已换镜像', closest: () => ({}) });
  app.details.set('a', { detail: { controls: { stageId: 'sa', attempt: 1, retry: true, stop: false, reason: '旧执行正在退出' } } });
  app.renderPlate();
  assert.match(slot.innerHTML, /旧执行正在退出/);
  assert.match(slot.innerHTML, /<textarea name="note"[^>]*>已换镜像<\/textarea>/);
});

test('a successful control keeps the loaded timeline until the detail reloads', async t => {
  const { app, form } = await decisionHarness(t, { kind: 'task', id: 'a' }, []);
  const timeline = { entries: [{ text: '旧记录' }], truncated: false };
  app.details = new Map([['a', { detail: { controls: { stageId: 'sa', attempt: 1, retry: true, stop: true } }, timeline }]]);
  app.board.items.set('a', { status: 'needs_attention', stages: [] });
  app.client.controlWorkItem = async () => ({ id: 'a', status: 'running' });
  const operation = app.controlTask('retry', form);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(app.details.get('a').timeline, timeline);
  t.mock.timers.tick(900);
  await operation;
});

test('the blocked plate explains an unconfirmed worker exit while keeping the buttons usable', async () => {
  const { blockedPlate } = await import('../desktop/src/ui/detail.ts');
  const html = blockedPlate('执行受阻', { stageId: 's', attempt: 1, retry: true, stop: true, exitUnconfirmed: '查询容器失败：daemon down' });
  assert.match(html, /没能确认旧 Worker 已退出：查询容器失败：daemon down/);
  assert.doesNotMatch(html, /data-control="retry" disabled/);
  assert.doesNotMatch(html, /data-control="confirm-stop" disabled/);
});

test('new project-review API failures leave existing work-item approvals usable',async()=>{
 const {App}=await import('../desktop/src/ui/app.ts');const app=Object.create(App.prototype);
 const pending={gates:[],clarifications:[],escalations:[],candidates:[],intakes:[]};
 Object.assign(app,{projects:[],client:{pendingDecisions:async()=>pending,projectReviews:async()=>{throw new Error('接口不存在')}},board:{items:new Map()},reviews:{plans:[],suggestions:[]},landed:true,
 renderNav(){},renderList(){},renderPane(){},renderPlate(){}});
 await app.refreshDecisions();assert.equal(app.pending,pending);assert.deepEqual(app.decisions,[]);assert.match(app.reviewsError,/原任务审批仍可使用/);
});

test('project approval in-flight guards and failures remain attached to the original plan after SSE/navigation',async()=>{
 const {App}=await import('../desktop/src/ui/app.ts');const {ConversationEditors}=await import('../desktop/src/discussion.ts');
 const editors=new ConversationEditors(),app=Object.create(App.prototype);let reject,calls=0;
 const response=new Promise((resolve,fail)=>{reject=fail});const section={dataset:{projectId:'a',projectPlan:'plan-a',version:'3'}};
 const button={dataset:{planDecision:'approved'},closest:()=>section},target={closest:selector=>selector==='[data-plan-decision]'?button:null};
 Object.assign(app,{editors,selection:{kind:'project',id:'a'},client:{decideProjectPlan:async(...args)=>{calls++;assert.deepEqual(args,['a','plan-a',3,'approved','保留入口']);return response;}},rememberEditor(){},restoreEditor(){},renderDiscussion(){}});
 editors.get('project:a').notes.set('plan-a','保留入口');const pending=app.onClick({target});await app.onClick({target});assert.equal(calls,1);
 app.selection={kind:'project',id:'b'};reject(new Error('核心连接断开'));await pending;
 assert.equal(editors.get('project:a').errors.get('plan:plan-a'),'核心连接断开');assert.equal(editors.get('project:b').errors.size,0);assert.equal(editors.get('project:a').pending.size,0);
});

test('paid diagnostic completion refreshes the sidebar from the real usage ledger',async()=>{
 const {App}=await import('../desktop/src/ui/app.ts');const app=Object.create(App.prototype),form={};let probes=0,refreshes=0;
 const button={dataset:{diagnosticAction:'probe'},closest:()=>form},target={closest:selector=>selector==='[data-diagnostic-action]'?button:null};
 Object.assign(app,{connectionDiagnostics:{run:async(f,action)=>{assert.equal(f,form);assert.equal(action,'probe');probes++;}},refreshUsage:async()=>{refreshes++;}});
 await app.onClick({target});assert.equal(probes,1);assert.equal(refreshes,1);
});

test('provider save freezes edits and does not prefill an imported model the user removed', async t => {
 const {App}=await import('../desktop/src/ui/app.ts'); const app=Object.create(App.prototype);
 const Native=globalThis.FormData; globalThis.FormData=class {constructor(){} get(){return null} has(){return false}}; t.after(()=>{globalThis.FormData=Native});
 let resolve; const response=new Promise(done=>{resolve=done}); const fieldset={disabled:false}; const submit={disabled:false};
 const feedback={hidden:false,textContent:'',classList:{add(){}}}; const slot={innerHTML:'',querySelector(){return null}};
 const form={dataset:{setupForm:'connection',mode:'create',revision:'r',catalogRule:'enabled'},isConnected:true,querySelector(selector){
   if(selector==='[data-setup-edit-fields]') return fieldset; if(selector==='button[type=submit]') return submit;
   if(selector==='.setup-feedback') return feedback; return null;
 }};
 // The form reader requires its fields; the fake FormData represents the submitted values.
 globalThis.FormData=class {constructor(){} get(k){return ({name:'Relay',provider:'anthropic',headers:'{}',pricing:'[]',selectedModels:'["small"]',providerEnabled:'true'})[k]??null} has(){return false}};
 const draft={agent:{id:'coder',role:'程序员',capabilities:['develop'],engine:'claude-code',provider:'anthropic',model:'main',smallModel:'small'},notes:[]};
 const snapshot={revision:'r2',restartRequired:true,createdConnectionId:'provider-new',connections:[{id:'provider-new',name:'Relay',provider:'anthropic',enabled:true,enabledModels:['small'],pricing:[],headers:{},keyConfigured:true}],agents:[],projects:[],pricing:[]};
 Object.assign(app,{setupData:{...snapshot,revision:'r'},selection:{kind:'setup',section:'connection',draft},client:{saveSetup:()=>response},root:{querySelector:()=>slot},renderDesk(){},connectionDiagnostics:{preferredModel(){},hasProbeResults(){return false}}});
 const pending=app.saveSetup(form); assert.equal(fieldset.disabled,true); assert.equal(submit.disabled,true);
 resolve(snapshot); await pending; assert.equal(fieldset.disabled,false); assert.equal(app.continueDraft.agent.model,'');
 assert.equal(app.continueDraft.agent.smallModel,'small'); assert.match(app.continueDraft.notes.join(''),/重新选择模型/);
});

test('provider address suggests a visible name only for untouched new forms', async () => {
 const {App}=await import('../desktop/src/ui/app.ts');const {providerNameFromUrl,setupSheet}=await import('../desktop/src/ui/setup.ts');
 const app=Object.create(App.prototype);app.setupData=undefined;
 const name={value:''},address={name:'baseUrl',value:'https://relay.example:8443/v1'};
 const form={dataset:{mode:'create'},querySelector(selector){return selector==='[name=name]'?name:selector==='[name=baseUrl]'?address:null}};
 address.closest=()=>form;
 app.onSetupChange(address);assert.equal(name.value,'relay.example:8443');
 address.value='https://updated.example/v1';app.onSetupChange(address);assert.equal(name.value,'updated.example');
 address.value='not-a-url';app.onSetupChange(address);assert.equal(name.value,'');
 address.value='https://relay.example';app.onSetupChange(address);assert.equal(name.value,'relay.example');
 name.value='我的名称';address.value='https://other.example';app.onSetupChange(address);assert.equal(name.value,'我的名称');
 name.value='';form.dataset.nameTouched='true';app.onSetupChange(address);assert.equal(name.value,'');
 delete form.dataset.nameTouched;form.dataset.mode='edit';app.onSetupChange(address);assert.equal(name.value,'');
 assert.equal(providerNameFromUrl('https://user:secret@relay.example/'), '');assert.equal(providerNameFromUrl('https://relay.example/?token=secret'), '');assert.equal(providerNameFromUrl('not a URL'), '');
 const data={revision:'r',connections:[],agents:[],projects:[],pricing:[]};
 const html=setupSheet('connection',data,undefined,{connection:{id:'internal-id',provider:'openai',baseUrl:'https://relay.example/v1'},notes:[]});
 assert.match(html,/data-suggested-name="relay\.example"/);assert.match(html,/name="name" value="relay\.example"/);assert.doesNotMatch(html,/name="name" value="internal-id"/);
});

test('dismissed loopback history remains distinct from a rejected escalation', async () => {
 const {EscalationSchema,WorkItemEventsSchema}=await import('../src/task-center/api-contract.ts');
 const escalation={id:'e',projectId:'p',workItemId:'w1',stageId:'s1',attempt:1,kind:'network',subject:'localhost',status:'dismissed',decisionNote:'回环已修复',createdAt:T(0),decidedAt:T(1)};
 assert.equal(EscalationSchema.parse(escalation).status,'dismissed');
 const event={seq:1,createdAt:T(1),type:'escalation.updated',payload:{escalation}};
 assert.equal(WorkItemEventsSchema.parse({events:[event],truncated:false}).events[0].payload.escalation.status,'dismissed');
 const [entry]=buildTimeline([event]);assert.match(entry.text,/标记误报并重试/);assert.doesNotMatch(entry.text,/拒绝/);assert.equal(entry.detail,'回环已修复');
});
