import test from 'node:test';
import assert from 'node:assert/strict';
import { stewardFixture } from './helpers/steward.mjs';
import { projectTaskEventForDevice } from '../src/task-center/device-route-policy.ts';
import { TaskEventSchema } from '../src/task-center/api-contract.ts';
import { StewardOverviewSchema } from '../src/task-center/steward/contract.ts';
import { classifySession } from '../src/task-center/steward/classify.ts';

const settings = '/steward/settings';
const overview = '/steward/overview';

test('三项目：空范围零读取，冷/热同一待决定，交卷待核验，停用不改原会话', async t => {
  const f = stewardFixture(t);
  const [a,b,c] = f.trio();
  f.seed('relay', '子任务不重复出现', '子问题\n状态：等你回答', b.item.id);
  const archived = f.seed('relay', '归档', '旧问题\n状态：等你回答');
  f.store.archiveSessionWorkItem(archived.item.id, true, 'admin');
  const spy = t.mock.method(f.local, 'sessionSnapshotForRuntime');
  await f.listen();
  const req = f.request;
  assert.equal((await req('/health')).body.capabilities.steward, true);
  assert.deepEqual((await req(overview)).body.items, []);
  assert.equal(spy.mock.callCount(), 0);
  assert.equal((await req(settings, { version: 1, enabled: true, projectIds: ['desk'] })).status, 200);
  const scoped = await req(overview);
  assert.deepEqual(scoped.body.items.map(i => i.workItemId), [c.item.id]);
  assert.deepEqual(spy.mock.calls.map(c => c.arguments[0].id), [c.stage.id]);
  const saved = await req(settings,{ version: 2, projectIds: f.ids });
  assert.equal(saved.status, 200);
  const seq = f.store.latestEventSeq();
  const full = StewardOverviewSchema.parse((await req(overview)).body);
  assert.deepEqual(full.items.map(i => i.kind), ['question', 'review', 'running']);
  assert.equal(full.pending,1);
  assert.equal(full.items[0].detail, '保留几天的审批记录？');
  assert.equal(full.items[0].workItemId, b.item.id);
  const badge = (await req(overview+'?view=badge')).body;
  assert.equal(badge.pending,1);
  assert.deepEqual(badge.items,[]);
  assert.equal(JSON.stringify(full).includes(f.root),false);
  assert.equal(f.store.latestEventSeq(), seq);
  const reads = spy.mock.callCount();
  a.finish('说明已补充。\n状态：完成');
  assert.equal((await req(overview)).body.items.filter(i=>i.kind==='review').length,2);
  assert.equal(spy.mock.callCount(),reads+1);
  assert.equal((await req(settings,{ version: 3, enabled: false })).status,200);
  assert.deepEqual((await req(overview)).body.items,[]);
  assert.equal(spy.mock.callCount(),reads+1);
  assert.equal((await req(settings,{version: 3,displayName: '迟到'})).status,409);
});

test('管家长回复：连续提问、确认条件、选项和链接按原顺序保留，删节可见', async t => {
  const f = stewardFixture(t);
  const background = '背景'.repeat(300);
  const examples = [
    ['连续提问', background + '\n', '1. 保留几天？\n2. 放哪里？'],
    ['确认条件', background + '。', '保留几天？默认 7 天。确定吗？'],
    ['选项和链接', background + '\n', '请选择：保留 7 天或 30 天。\n参考 https://a.invalid/?id=1'],
    ['开头是设问', '为什么会重复？\n' + background + '\n', '请选择：保留 7 天或 30 天。'],
    ['没有分段', background, '1. 保留几天？\n2. 放哪里？'],
    ['英文问号', background + '\n', 'How long?\nWhere?'],
    ['无问号指令', background, '请从 7 天或 30 天中选一个。\n参考 https://a.invalid/?id=1'],
    ['同一行的指令', background, '请从 7 天或 30 天中选一个。\n放哪里？'],
    ['多句后接指令', background + '。', '沿用当前路径。请从 7 天或 30 天中选一个。\n存放位置：默认目录'],
  ];
  for (const [title, prefix, suffix] of examples) {
    f.seed('relay', title, prefix + suffix + '\n状态：等你回答');
  }
  f.seed('relay', '先提问再附长文', '用哪个目录？\n' + background + '\n请参考末尾的示例。\n状态：等你回答');
  await f.listen();
  await f.request(settings, {version:1, enabled:true, projectIds:['relay']});
  const { items, pending } = StewardOverviewSchema.parse((await f.request(overview)).body);
  assert.equal(pending, examples.length + 1);
  const byTitle = new Map(items.map(i => [i.title, i.detail]));
  for (const [title, , suffix] of examples) {
    const detail = byTitle.get(title);
    assert.ok(detail.endsWith(suffix), title + '的末尾原文不可丢');
    assert.ok(detail.includes('…') && detail.length <= 600, title + '需要有界且标出省略');
  }
  const early = byTitle.get('先提问再附长文');
  assert.match(early, /用哪个目录？[\s\S]*…[\s\S]*请参考末尾的示例。$/);
  assert.ok(early.length <= 600);
  const atLimit = '🧭'.repeat(300);
  const preview = conclusion => classifySession({id:'i'}, {id:'s',attempts:1}, '项目',
    {state:'question', rounds:[{number:1,state:'question',conclusion}]})[0].detail;
  assert.equal(preview(atLimit), atLimit);
  assert.equal(preview(atLimit + '放哪里？'), '…' + '🧭'.repeat(297) + '放哪里？');
});

test('长回复保留末尾原问题；单条日志不可读不挤占待办，恢复只重读这一条', async t => {
  const f = stewardFixture(t);
  const broken = f.seed('armil', '不可读的日志');
  const question = '保留 7 天还是 30 天？';
  f.seed('relay', '保留期限', '背景说明。'.repeat(180) + '\n\n' + question + '\n状态：等你回答');
  const read = f.local.sessionSnapshotForRuntime.bind(f.local);
  let fail = true;
  const spy = t.mock.method(f.local, 'sessionSnapshotForRuntime', (stage, options) => {
    if (stage.id === broken.stage.id && fail) throw new Error('日志暂不可读');
    return read(stage, options);
  });
  await f.listen();
  await f.request(settings, {version:1, enabled:true, projectIds:f.ids});
  const full = StewardOverviewSchema.parse((await f.request(overview)).body);
  assert.equal(full.items[0].detail, '…' + question);
  assert.deepEqual(full.items.map(i => i.kind), ['question', 'unavailable']);
  const badge = (await f.request(overview + '?view=badge')).body;
  for (const data of [full, badge]) {
    assert.equal(data.checking, false);
    assert.equal(data.pending, 1);
    assert.equal(data.unavailable, 1);
  }
  assert.deepEqual(badge.items, []);
  const reads = spy.mock.callCount();
  fail = false;
  const recovered = (await f.request(overview)).body;
  assert.equal(recovered.unavailable, 0);
  assert.deepEqual(recovered.items.map(i => i.kind), ['question', 'running']);
  assert.deepEqual(spy.mock.calls.slice(reads).map(c => c.arguments[0].id), [broken.stage.id]);
});

test('仅本机管理员有权限，设备 SSE、侧栏不附带管家实体或更新标记', async t => {
  const f = stewardFixture(t);
  await f.listen();
  await f.request(settings,{version:1,displayName:'私有名称'});
  const ev = f.store.listEventsAfter(0).find(e => e.type === 'steward.settings.updated');
  TaskEventSchema.parse(ev);
  assert.equal(projectTaskEventForDevice(ev,{}),undefined);
  const schema = (await f.request('/openapi.json')).body;
  assert.ok(schema.paths['/api/v1/steward/settings'].patch);
  assert.ok(schema.paths['/api/v1/steward/overview'].get);
  assert.ok(schema.paths['/api/v1/steward/messages'].post);
  assert.ok(schema.paths['/api/v1/steward/mandates/{id}/control'].post);
  f.store.recordStewardChanged('messages');
  const change = f.store.listEventsAfter(ev.seq).find(e => e.type === 'steward.changed');
  TaskEventSchema.parse(change);
  assert.equal(projectTaskEventForDevice(change,{}),undefined);
  for (const [scope,platform,code] of [['mobile_cockpit','ios','DESKTOP_ONLY'],['remote_desktop','macos','HOST_ADMIN_ONLY']]) {
    const challenge = f.tokens.createPairingChallenge({scope});
    const {token} = f.tokens.redeemPairingChallenge({code:challenge.code,deviceName:'测试设备',platform,scope});
    for(const [url,patch] of [[overview],[settings],[settings,{version:2,enabled:true}]]){
      const r=await f.request(url,patch,token);
      assert.equal(r.status,403);
      assert.equal(r.body.code,code);
    }
    for (const path of ['/steward/messages','/steward/routes','/steward/mandates','/steward/mandates/id']) {
      assert.equal((await f.request(path,undefined,token)).status,403);
    }
    for (const path of ['/steward/messages','/steward/mandates','/steward/mandates/id/control']) {
      assert.equal((await f.post(path,{},token)).status,403);
    }
    assert.equal((await f.request('/cockpit?view=sidebar',undefined,token)).body.stewardChange,undefined);
  }
});

test('请求优先于交卷、等待与故障；重复与不同尝试分别处理', () => {
  const item = {id:'item',title:'测试',projectId:'p'};
  const stage = {id:'s',attempts:3,status:'claimed'};
  const query = (extra={},collab={}) => classifySession(item, stage, '项目',
    { approvals:[],state:'review',rounds:[],...extra }, {delegations:[],...collab});
  const life={ phase:'awaiting_plan_approval',chainId:'chain',plan:{version:2,approvalStatus:'pending_user',goalSummary:'请核准'} };
  assert.deepEqual(query({},{lifecycle:life}).map(e=>e.kind),['plan']);
  const text = {state:'question', rounds:[{number:1,state:'question',conclusion:'用哪个目录？'}]};
  assert.deepEqual(query(text,{lifecycle:life}).map(e=>e.kind),['plan','question']);
  assert.equal(query(text,{waitingForDelegations:true})[0].detail, '用哪个目录？');
  const end = '怎么保留？\nA. 7 天\nB. 30 天';
  for (const [prefix, expected] of [
    ['说明。'.repeat(300) + '\n\n', end],
    ['说明'.repeat(450) + '。请选一个期限。\n', '请选一个期限。\n' + end],
  ]) {
    const conclusion = prefix + end;
    const duplicate = query({state:'question', rounds:[{number:1,state:'question',conclusion}],
      approvals:[{id:'same',status:'pending',questions:[{question:conclusion}]}]});
    assert.deepEqual(duplicate.map(i => i.detail), ['…' + expected]);
  }
  const inline = query({state:'question',rounds:[{number:1,state:'question',conclusion:'背景'.repeat(500)+'保留几天？'}]});
  assert.match(inline[0].detail, /保留几天？$/);
  assert.ok(inline[0].detail.length <= 600);
  const parked = {...stage, status:'needs_attention'};
  for (const state of ['review','waiting','question']) {
    const session = {state, rounds:[], hibernated:{reason:'idle'}};
    assert.equal(classifySession(item,parked,'项目',session)[0].kind, state);
  }
  assert.equal(classifySession(item,parked,'项目',{state:'elsewhere',rounds:[]})[0].kind,'elsewhere');
  for (const summary of ['进程意外退出', undefined]) {
    const [entry] = classifySession(item,{...parked,attentionReason:'空闲已休眠'},'项目',
      {state:'interrupted', hibernated:{reason:'idle'}, rounds:[{error:{summary}}]});
    assert.equal(entry.kind,'blocked');
    assert.equal(entry.detail,summary || '会话已中断');
  }
  const child={kind:'question',delegationId:'d',approvalId:'0',childStageId:'s1',childAttempt:1,title:'子任务',questions:[{question:'细节？'}]};
  const req={status:'pending',id:'0',tool:'file',detail:'能否写入？'};
  const entries = query({state:'question', approvals:[req,req,{...req,status:'cancelled'}]},
    {pendingApprovals:[child,child,{...child,childAttempt:2}]});
  assert.deepEqual(entries.map(x=>x.kind),['approval','question','question']);
  assert.equal(new Set(entries.map(x=>x.key)).size,3);
  for (const blockedReason of ['consecutive_failures','loop_detected','stop_unconfirmed','rate_limited','limit_reached']) {
    assert.equal(query({state:'waiting'}, {waitingForDelegations:true,blockedReason})[0].kind, 'blocked');
  }
  for (const status of ['blocked','usageLimited','budgetLimited']) assert.equal(query({goal:{status}})[0].kind,'blocked');
  for (const task of [{hold:'未确认'},{owner:'user'}]) {
    assert.equal(query({}, {delegations:[{task,title:'复查',id:'d'}]})[0].kind,'blocked');
  }
  assert.equal(classifySession(item,{...stage,attempts:0,status:'failed'},'项目',{state:'running',approvals:[],rounds:[]})[0].kind,'blocked');
  assert.deepEqual(query({state:'accepted'}),[]);
});

test('150 个活跃会话：单批冷读、未变化不重放、不挤掉当前页，撤权中断跨批读取', async t => {
  const f = stewardFixture(t);
  const active=f.seed('armil','用户正在编辑');
  const other=Array.from({length:150}, (_,i) => f.seed('relay','重启检查 '+i, '审批记录？\n状态：等你回答'));
  await f.listen();
  f.local.sessionSnapshotForRuntime(active.stage);
  const spy=t.mock.method(f.local,'sessionUncached');
  await f.request(settings,{version:1,enabled:true,projectIds:['relay']});
  for(let pass=1;pass<=2;pass++){
    const before=spy.mock.callCount();
    const start=performance.now();
    const result=await f.request(overview);
    const elapsed=performance.now()-start;
    assert.equal(result.body.pending,150);
    assert.equal(spy.mock.callCount()-before,pass===1?150:0);
    assert.ok(f.local.sessionCache.peek(active.stage));
    t.diagnostic('pass '+pass+': '+elapsed.toFixed(1)+'ms, replay '+(spy.mock.callCount()-before));
  }
  const snapshot=t.mock.method(f.local,'sessionSnapshotForRuntime');
  await f.request(settings, {version:2,displayName:'小满'});
  assert.equal((await f.request(overview)).body.settings.displayName, '小满');
  assert.equal(snapshot.mock.callCount(),0, '改名不重扫日志');
  f.local.notifySessionChange(other[100].stage.id);
  assert.equal((await f.request(overview)).body.pending,150);
  assert.equal(snapshot.mock.callCount(),1);
  for (const entry of other) f.local.notifySessionChange(entry.stage.id);
  const orig=f.local.sessionSnapshotForRuntime.bind(f.local);
  let once=true;
  f.local.sessionSnapshotForRuntime=(...args)=>{
    if (once) { once=false; setImmediate(()=>f.registry.hideProject('relay')); }
    return orig(...args);
  };
  const revoked=await f.request(overview);
  assert.equal(revoked.status,409);
  assert.equal(revoked.body.items,undefined);
  assert.deepEqual((await f.request(overview)).body.items,[]);
});

test('子任务启动确认、运行期请求、目标阻塞只归入获准的父会话；子日志不占用用户缓存', async t => {
  const f = stewardFixture(t);
  const first = f.seed('armil', '核对日志');
  const second = f.seed('armil', '核对样式');
  const third = f.seed('armil', '目标');
  third.goal('blocked');
  function delegate(parent, id, requireStartApproval) {
    return f.store.createDelegationAtomic({
      id, parentWorkItemId: parent.item.id, parentStageId: parent.stage.id, parentAttempt: 1, parentRoundNumber: 1,
      chainId: 'chain_' + id, maxLimit: 2, maxParallelReadonly: 2, targetAgentId: 'codex', targetEngine: 'codex',
      effectivePermissionMode: 'auto', mode: 'readonly', title: '检查', instruction: '检查样式', clientRequestId: id,
      actor: 'test', childGoalPrompt: '检查', requireStartApproval,
    }).delegation;
  }
  const child = delegate(first, 'live', false);
  delegate(second, 'pending', true);
  const childStage = f.store.claimStage(child.childStageId, 'fixture', 30000, 'codex');
  const read = f.local.sessionSnapshotForRuntime.bind(f.local);
  let question = '用哪个样本？';
  let unreadable = false;
  const spy = t.mock.method(f.local,'sessionSnapshotForRuntime', (stage, options) => {
    if (stage.id !== childStage.id) return read(stage, options);
    assert.equal(options.retain, false);
    if (unreadable) throw new Error('子会话日志暂不可读');
    return {approvals:[{id:'ask', tool:'question', status:'pending', questions:[{question}]}]};
  });
  await f.listen();
  await f.request(settings, {version:1, enabled:true, projectIds:['armil']});
  const cold = (await f.request(overview)).body;
  assert.deepEqual(cold.items.map(i => i.kind), ['approval','question','blocked']);
  assert.deepEqual(cold.items.map(i => i.workItemId), [second.item.id, first.item.id, third.item.id]);
  assert.match(cold.items[1].detail, /用哪个样本/);
  const count = spy.mock.callCount();
  assert.deepEqual((await f.request(overview)).body.items, cold.items);
  assert.equal(spy.mock.callCount(), count);
  question = '改成新样本？';
  f.local.notifySessionChange(childStage.id);
  assert.match((await f.request(overview)).body.items[1].detail, /新样本/);
  assert.deepEqual(spy.mock.calls.slice(count).map(c => c.arguments[0].id), [childStage.id,first.stage.id]);
  unreadable = true;
  f.local.notifySessionChange(childStage.id);
  const partial = await f.request(overview);
  assert.equal(partial.status, 200);
  assert.equal(partial.body.checking, false);
  assert.equal(partial.body.pending, 2);
  assert.deepEqual(partial.body.items.map(i => i.kind), ['approval','blocked','unavailable']);
  assert.equal(partial.body.items.at(-1).workItemId, first.item.id);
  unreadable = false;
  assert.equal((await f.request(overview)).body.items[1].kind, 'question');
});
