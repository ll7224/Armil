import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { createMockExecutor } from '../src/task-center/executor.ts';
import { IntakeQueueService } from '../src/task-center/intake-queue.ts';
import { OutboundWebhookService } from '../src/task-center/outbound-webhooks.ts';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';
import { extractCockpitPushCandidate } from '../src/task-center/push-relay.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { StewardDispatchService, protectStewardPush, STEWARD_DISPATCH_KEY_PREFIX } from '../src/task-center/steward/dispatch.ts';
import { interpret } from '../src/task-center/steward/intent.ts';
import { StewardConversation } from '../src/task-center/steward/messages.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { stewardFixture } from './helpers/steward.mjs';

const projects = ['Relay','Desk'].map(name => ({ id:name.toLowerCase(), name, workspaceDir:process.cwd(), maxConcurrency:4, models:{} }));
const ids = projects.map(p => p.id);
const agents = [
  { id:'first', engine:'claude-code', permissionMode:'default' },
  { id:'second', engine:'codex', permissionMode:'bypassPermissions' },
  { id:'third', engine:'agy', permissionMode:'auto' },
].map(a => ({...a,role:a.engine,model:'mock',provider:'openai',capabilities:['develop'],projects:ids,maxConcurrency:4}));
const policy = (projectId, allowedEngines = ['codex'], allowedWebhooks = []) => ({projectId,allowedEngines,allowedWebhooks});
const grants = { enabled:true, projectIds:ids, manageProjectIds:ids, dispatchProjectIds:ids, dispatchPolicies:ids.map(id => policy(id)) };
const message = (text='Relay 修好重复审批。', extra={}) => ({ version:2, text, clientMessageId:randomUUID(),
  ...(extra.askModel ? {} : { directDispatch: true }), ...extra });
const manual = (m, extra={}) => ({ version:2, clientMessageId:m.clientMessageId, projectId:'relay', requestId:randomUUID(), ...extra });
const ordinary = { projectId:'relay', title:'普通', goal:'普通队列', source:{channel:'steward'} };
const all = db => db.prepare('SELECT * FROM steward_dispatches ORDER BY rowid').all();

function rig(t, options={}) {
  const {db} = openDatabase(options.path ?? ':memory:');
  const store = new TaskStore(db);
  const preferences = new StewardPreferences(store,()=>projects,canonicalizeDirectory,options.routes);
  const webhooks = new OutboundWebhookService({db,fetchImpl:options.fetch ?? (async()=>{throw Error('offline');}),retryDelaysMs:[0,10,15]});
  const queue = new IntakeQueueService({db,store,webhooks,listProjects:()=>projects,listEligibleAgents:()=>agents,
    keepAwake:options.keepAwake, ...options.queue});
  if (preferences.read().version === 1) {
    preferences.patch({version:1,...grants,...options.settings});
    queue.updateSettings({ paused:!!options.paused,maxConcurrentSessions:8,maxConcurrentPerProject:4 });
  }
  const dispatch = new StewardDispatchService({store,preferences,queue,projects:()=>projects,isGitRepo:()=>true,fault:options.fault});
  const chat = new StewardConversation(store,preferences,()=>projects,1000,dispatch);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    chat.dispose(); dispatch.dispose(); db.close();
  };
  t.after(close);
  const post = (text,extra) => chat.post(message(text,{version:preferences.read().version,...extra}));
  return {db,store,preferences,queue,webhooks,dispatch,chat,post,close};
}

test('分类与直派分离：未点名、否定、过去、条件、停手、引用、疑问、设计、冲突、遗漏限制均不开工',async t => {
  const r = rig(t,{settings:{projectIds:['relay'],manageProjectIds:['relay'],dispatchProjectIds:['relay'],dispatchPolicies:[policy('relay')]}});
  for (const text of ['不要修改 Relay。','停止处理 Relay。','Relay 的审批已经修好了。','Relay 先放着，等我看完再改。',
    'Relay 修了审批。','Relay 修复审批了。','Relay 修好审批的进展。','Relay 修复审批，稍等。','Relay 修复审批需要几天','Relay 修复登录的方案','修复审批，Relay 只是参考。',
    'Relay 修复审批，没问题再改。','不要用 Codex 修改 Relay。','Relay 修复审批，暂停修改别打扰我。',
    '整理一下思路。','Relay 暂时不要改。','请不要处理 Relay。','Relay 如果有空就修改。','讨论怎么优化 Relay。',
    'Relay 只做设计和拆分。','请修改 Relay 吗？','别人说：把 Relay 改掉。','引用：Relay 修好审批。','“Relay 修复审批”',
    'Relay 修好审批。客户说：不能动数据库。','Relay 用 Codex，不要用 Codex，修好审批。']) {
    const m = await r.post(text);
    assert.ok(m.draft.parts.every(p => p.dispatchable === false && p.dispatchBlockReason),text);
    assert.equal(m.dispatches,undefined,text);
  }
  assert.equal(all(r.db).length,0);
  const example = interpret('乙项目修一下重启后审批重复弹出的问题。答过的不要再问，没答的不能丢。丙项目的列表太挤了，先给我看一个有 20 个会话的窄窗效果，别改其他页面。上午除非真有急事别打扰我。',
    [{id:'relay',name:'乙'},{id:'desk',name:'丙'}],ids,undefined,[],{directDispatch:true}).draft;
  assert.deepEqual(example.parts.map(p => [p.projectId,p.dispatchable]),[['relay',true],['desk',true]]);
  assert.deepEqual(example.shared,['别改其他页面。','上午除非真有急事别打扰我。']);
  const part = text => interpret(text,projects,ids,undefined,[],{directDispatch:true}).draft.parts[0];
  assert.equal(part('Relay 交给 Claude 修好审批。').requestedEngine,'claude-code');
  assert.equal(part('Relay 用 agy 修好审批。').requestedEngine,'agy');
  const wanted = part('Relay 修好审批，用 Codex，不要用 Claude。');
  assert.equal(wanted.requestedEngine,'codex');
  assert.deepEqual(wanted.excludedEngines,['claude-code']);
  assert.equal(wanted.dispatchable,true);
  // 方案 A：自由文字（directDispatch 未开、无「派发：」前缀）永不自动派发，但保留一键手动「派发」；「派发：」与 directDispatch:true 同指纹去重
  const free = await r.post('Relay 实现撤销功能。',{directDispatch:undefined});
  assert.equal(free.dispatches,undefined);
  assert.equal(free.draft.parts[0].dispatchable,false);
  assert.equal(free.draft.parts[0].manualDispatch,true);
  const manualUndo = r.dispatch.manual(manual(free));
  assert.equal(manualUndo.state,'dispatched');
  const prefixedReuse = await r.post('派发：Relay 实现撤销功能。',{directDispatch:undefined});
  assert.equal(prefixedReuse.dispatches[0].state,'reused');
  assert.equal(prefixedReuse.dispatches[0].workItemId,manualUndo.workItemId);
  // askModel 与 directDispatch 互斥（400）；重放篡改 directDispatch 返 409；引用前缀与前导 BOM/不可见格式符不触发直派
  await assert.rejects(r.chat.post({version:2,text:'Relay 修复审批。',clientMessageId:randomUUID(),askModel:true,directDispatch:true}),
    {status:400,message:/外发建议与直接派发不能同时启用/});
  const idempId = randomUUID();
  await r.chat.post({version:2,text:'Relay 修复审批。',clientMessageId:idempId});
  await assert.rejects(r.chat.post({version:2,text:'Relay 修复审批。',clientMessageId:idempId,directDispatch:true}),{status:409});
  assert.equal((await r.post('\uFEFF派发：Relay 修复审批。',{directDispatch:undefined})).dispatches,undefined);
  assert.equal((await r.post('派发：Relay 修复审批不\u2066要做。',{directDispatch:undefined})).dispatches,undefined);
  assert.equal((await r.post('派发：Relay 修复审批取\u00AD消。',{directDispatch:undefined})).dispatches,undefined);
  assert.equal((await r.post('别人说：派发：Relay 修复审批。',{directDispatch:undefined})).dispatches,undefined);
  assert.equal((await r.post('“派发：Relay 修复审批。”',{directDispatch:undefined})).dispatches,undefined);
  assert.equal((await r.post('派发：Relay 修复审批不要做。',{directDispatch:undefined})).dispatches,undefined);
  assert.equal((await r.post('修好审批。',{projectId:'relay'})).dispatches[0].state,'dispatched');
  const m = await r.post('Relay 修好审批。客户说：不能动数据库。');
  assert.match(m.draft.parts[0].dispatchBlockReason,/未分配/);
  const req = manual(m);
  const confirmed = r.dispatch.manual(req);
  assert.match(r.store.getWorkItem(confirmed.workItemId).goal,/不能动数据库/);
  assert.equal(confirmed.acknowledged,true);
  assert.deepEqual(r.dispatch.manual(req),{ ...confirmed, acknowledged: false });
  assert.throws(()=>r.dispatch.manual({...req,projectId:'desk'}),{status:409});
  assert.throws(()=>r.dispatch.manual(manual(m,{version:1})),{status:409});
  const other = await r.post('Relay 修好审批。客户说：不能修改 Desk。');
  assert.throws(()=>r.dispatch.manual(manual(other)),{status:409});
});

test('askModel 即使明确指定项目与引擎也只调用离线建议一次，不新建委托、不冲掉回复',async t=>{
  let calls=0;
  const routes = { subscribe:()=>()=>{}, prepare:()=>({binding:'fixture',suggest:async()=>{
    calls++; return {kind:'draft',text:'建议先复现。'};
  }}) };
  const r=rig(t,{routes,settings:{outboundProjectIds:['relay'],route:{accountId:'a',model:'claude-mock',dailyLimit:1}}});
  const p=message('派发：Relay 用 Codex 修复审批。',{askModel:true,projectId:'relay'});
  const m=await r.chat.post(p);
  assert.equal(m.state,'answered');
  assert.equal(m.acknowledged,true);
  assert.equal(m.draft.parts[0].dispatchable,true);
  assert.deepEqual(await r.chat.post(p),{ ...m, acknowledged: false });
  assert.equal(calls,1);
  assert.equal(all(r.db).length,0);
});

test('双项目真实顶层会话、原话隔离、原子托管、零尝试改约定、非 Git 阻塞、本机路由',async t=>{
  const f=stewardFixture(t);
  for (const p of f.projects.slice(1)) execFileSync('git',['-C',p.workspaceDir,'init','-q']);
  await f.listen();
  assert.equal((await f.request('/health')).body.capabilities.stewardDispatch,true);
  await f.request('/intake/settings',{autoKeepAwake:false});
  const settings = await f.request('/steward/settings',{version:1,...grants,projectIds:f.ids,manageProjectIds:f.ids,
    dispatchProjectIds:f.ids,dispatchPolicies:f.ids.map(id=>policy(id))});
  assert.equal(settings.status,200);
  const opts = (await f.request('/steward/dispatch-options')).body;
  assert.deepEqual(opts.projects.find(p=>p.projectId==='relay'),{projectId:'relay',engines:['codex'],isGitRepo:true});
  const input=message('Relay 用 Codex 修好重复审批。答过的不要再问，没答的不能丢。Desk 调整窄窗列表，别改其他页面。共同约束：不推送。');
  const observed=[];
  const off=f.store.onEvents(()=>{
    for (const w of f.store.listSessionWorkItemsPaged(f.ids,{archived:false}))
      observed.push(f.db.prepare(`SELECT d.state,a.state sent FROM steward_dispatches d JOIN steward_actions a USING(action_key)
        JOIN steward_contracts c ON c.mandate_id=a.mandate_id AND c.revision=1 WHERE d.work_item_id=?`).get(w.id));
  });
  const result=await f.post('/steward/messages',input);
  off();
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(result.body.dispatches?.map(d=>d.state),['dispatched','dispatched'],JSON.stringify(result.body));
  assert.ok(observed.length>=2 && observed.every(row=>row?.state==='dispatched' && row.sent==='sent'));
  const works=f.store.listSessionWorkItemsPaged(f.ids,{archived:false});
  assert.deepEqual(works.map(w=>w.projectId).sort(),[...ids].sort());
  for(const w of works) {
    assert.equal(w.template,'session');
    assert.ok(!w.parentWorkItemId);
    assert.equal(w.workspaceMode,'worktree');
    assert.equal(w.requestedAgents.develop,'codex');
    assert.match(w.goal,/验收标准/);
    assert.match(w.goal,/共同约束：不推送/);
    assert.match(w.goal,w.projectId==='relay'?/答过的不要再问，没答的不能丢/:/别改其他页面/);
    assert.doesNotMatch(w.goal,w.projectId==='relay'?/Desk|窄窗/:/Relay|重复审批|没答的/);
    assert.equal(f.store.listStageTasks(w.id)[0].attempts,0);
    const expected=STEWARD_DISPATCH_KEY_PREFIX+createHash('sha256').update(input.clientMessageId+'\0'+w.projectId).digest('hex').slice(0,32);
    assert.ok(result.body.dispatches.some(d=>d.actionKey===expected && d.workItemId===w.id));
  }
  assert.equal((await f.request('/steward/dispatches')).body.items.length,2);
  let m=(await f.request('/steward/mandates')).body.items[0];
  for (const action of ['pause','resume','revise']) {
    const res=await f.post('/steward/mandates/'+m.id+'/control',{requestId:randomUUID(),epoch:m.epoch,revision:m.revision,
      action,...(action==='revise'?{original:'先验证重启'}:{})});
    assert.equal(res.status,200,JSON.stringify(res.body));
    m=res.body;
  }
  assert.equal(m.revision,2);
  assert.equal(m.epoch,4);
  assert.equal(m.original,'先验证重启');
  const nonGit=await f.post('/steward/messages',message('Armil 修好导航。'));
  assert.equal(nonGit.body.dispatches[0].state,'blocked');
  assert.match(nonGit.body.dispatches[0].reason,/Git/);
  assert.equal(f.store.listSessionWorkItemsPaged(f.ids,{archived:false}).length,2);
  const draft=await f.post('/steward/messages',message('Relay 修复登录。客户说：不能动数据库。'));
  const req=manual(draft.body,{version:2});
  const confirmed=await f.post('/steward/dispatches',req);
  assert.equal(confirmed.body.state,'queued');
  assert.equal(confirmed.body.acknowledged,true);
  assert.deepEqual(await f.post('/steward/dispatches',req),{ ...confirmed, body: { ...confirmed.body, acknowledged: false } });
  f.registry.hideProject('relay');
  const restored=f.registry.addLocalProject(f.projects[1].workspaceDir);
  assert.equal(restored.status,'restored');
  assert.equal(f.db.prepare('SELECT status FROM session_intake_queue WHERE id=?').get(confirmed.body.queueItemId).status,'cancelled');
  assert.ok((await f.request('/steward/dispatches')).body.items.every(d=>d.projectId!=='relay'));
});

test('完全重复复用等待中的动作并动态回链；相似并行；完成后显式重派幂等',async t=>{
  const r=rig(t,{paused:true});
  const first=await r.post(), second=await r.post();
  const original=first.dispatches[0], alias=second.dispatches[0];
  assert.equal(original.state,'queued');
  assert.equal(alias.state,'reused');
  assert.equal(alias.reusedActionKey,original.actionKey);
  assert.equal(alias.workItemId,undefined);
  assert.equal((await r.post('Relay 修好重复审批。再保留未答审批。')).dispatches[0].state,'queued');
  assert.equal(r.queue.counts().queued,2);
  r.queue.updateSettings({paused:false});
  const link=r.chat.list().items[1].dispatches[0];
  assert.equal(link.workItemId,r.queue.getItem(original.queueItemId).workItemId);
  assert.equal((await r.post()).dispatches[0].workItemId,link.workItemId);
  assert.throws(()=>r.dispatch.manual(manual(first,{forceNew:true})),{status:409});
  r.queue.syncSessionState({workItem:r.store.getWorkItem(link.workItemId),stageId:link.stageId,sessionState:'accepted'});
  assert.equal(r.chat.list().items[0].dispatches[0].completed,true);
  const req=manual(first,{forceNew:true});
  const again=r.dispatch.manual(req);
  assert.equal(again.state,'dispatched');
  assert.notEqual(again.actionKey,original.actionKey);
  assert.notEqual(again.workItemId,link.workItemId);
  assert.equal(again.acknowledged,true);
  assert.deepEqual(r.dispatch.manual(req),{ ...again, acknowledged: false });
  assert.equal(r.queue.listItems().length,3);
});

for (const point of ['beforeEnqueue','afterEnqueue','paused','beforeDequeue']) {
  test('真实关闭再打开 SQLite：'+point+'，重启对账不重复、不复活',async t=>{
    const {root}=stewardFixture(t);
    const path=join(root,'crash.db');
    let reached=0;
    const r=rig(t,{path,paused:point==='paused' || point==='afterEnqueue',fault(phase){
      if(phase!==point) return;
      reached++;
      assert.equal(r.db.isTransaction,false);
      if(point==='beforeDequeue') r.preferences.patch({version:2,dispatchProjectIds:[]});
      else throw Error('test crash');
    }});
    const p=message();
    if(point==='beforeDequeue') await r.chat.post(p);
    else await assert.rejects(r.chat.post(p),/test crash/);
    assert.equal(reached,1);
    const before=all(r.db)[0];
    assert.equal(before.state,point==='beforeDequeue'?'cancelled':point==='paused'?'queued':'pending');
    assert.equal(r.queue.listItems().length,point==='beforeEnqueue'?0:1);
    r.close();
    const restarted=rig(t,{path});
    restarted.dispatch.reconcilePendingDispatches();
    restarted.queue.updateSettings({paused:false});
    restarted.dispatch.reconcilePendingDispatches();
    const result=(await restarted.chat.post(p)).dispatches[0];
    assert.equal(result.actionKey,before.action_key);
    assert.equal(result.state,point==='beforeDequeue'?'cancelled':'dispatched');
    assert.equal(restarted.queue.listItems().length,1);
    assert.equal(restarted.store.listSessionWorkItemsPaged(ids,{archived:false}).length,point==='beforeDequeue'?0:1);
  });
}

test('对账逐个识别取消、失败、在途、完成、排队、无账本残留；取消不可回滚成待派发',async t=>{
  const r=rig(t,{paused:true});
  const states=['cancelled','failed','running','completed','awaiting_human','queued','queued'];
  for(const [i,state] of states.entries()){
    const d=(await r.post('Relay 修复问题 '+i)).dispatches[0];
    if(i===0) {
      await r.queue.cancelItem(d.queueItemId);
      assert.equal(all(r.db)[0].state,'cancelled');
      r.dispatch.reconcilePendingDispatches();
      assert.equal(all(r.db)[0].state,'cancelled');
    }
    if(i===states.length-1) {
      r.db.prepare('DELETE FROM steward_dispatches WHERE action_key=?').run(d.actionKey);
      continue;
    }
    let work=null, stage=null;
    if(['running','completed','awaiting_human'].includes(state)) {
      work=r.store.createWorkItem({...ordinary,template:'session'}).id;
      stage=r.store.listStageTasks(work)[0].id;
    }
    r.db.prepare('UPDATE session_intake_queue SET status=?,work_item_id=?,stage_id=?,dispatched_at=? WHERE id=?')
      .run(state,work,stage,work?'now':null,d.queueItemId);
    r.db.prepare("UPDATE steward_dispatches SET state='pending',queue_item_id=NULL WHERE action_key=?").run(d.actionKey);
  }
  r.dispatch.reconcilePendingDispatches();
  const rows=all(r.db);
  assert.deepEqual(rows.map(row=>row.state),['cancelled','failed','dispatched','dispatched','dispatched','queued']);
  for (const row of rows) {
    const q=r.queue.getItem(row.queue_item_id);
    assert.equal(q.idempotencyKey,row.action_key);
    if(row.state==='dispatched') {
      assert.equal(q.workItemId,row.work_item_id);
      assert.equal(q.stageId,row.stage_id);
    }
  }
  assert.equal(r.queue.counts().cancelled,2);
  assert.equal(r.queue.listItems().length,states.length);
});

test('撤销、停用、重新授权同话只派新键；旧消息和孤立权限不复活；防休眠跟随提交', async t=>{
  const changes=[];
  const r=rig(t,{keepAwake:{status:()=>({enabled:changes.at(-1)}),setEnabled:v=>changes.push(v)}});
  r.queue.updateSettings({maxConcurrentPerProject:1});
  const ordinaryRow=r.queue.enqueue(ordinary).item;
  const p=message();
  const d=(await r.chat.post(p)).dispatches[0];
  assert.equal(d.state,'queued');
  assert.equal(changes.at(-1),true);
  r.db.prepare("UPDATE session_intake_queue SET status='completed' WHERE id=?").run(ordinaryRow.id);
  r.preferences.patch({version:2,manageProjectIds:[]});
  assert.equal(changes.at(-1),false);
  assert.equal(r.queue.getItem(d.queueItemId).status,'cancelled');
  assert.equal(all(r.db)[0].reason,'派发授权已撤回');
  r.preferences.patch({version:3,...grants});
  assert.equal((await r.chat.post(p)).dispatches[0].state,'cancelled');
  const next=(await r.post()).dispatches[0];
  assert.notEqual(next.actionKey,d.actionKey);
  assert.equal(next.state,'dispatched');
  const queued=(await r.post('Relay 修改登录')).dispatches[0];
  r.preferences.patch({version:4,enabled:false});
  assert.equal(r.queue.getItem(queued.queueItemId).status,'cancelled');
  assert.equal(r.preferences.read().dispatchProjectIds,undefined);
  assert.equal(r.queue.getItem(next.queueItemId).status,'running');
  r.preferences.patch({version:5,...grants});
  const old=message('Relay 修复历史缺陷。',{version:6});
  const legacy=new StewardConversation(r.store,r.preferences,()=>projects);
  await legacy.post(old);
  legacy.dispose();
  // A genuine pre-ST-04 draft has no execution metadata at all.
  const draft = { kind:'draft', shared:[], inference:'交付草稿', parts:[{ projectId:'relay', kind:'draft', source:old.text }] };
  r.db.prepare('UPDATE steward_messages SET draft=? WHERE client_id=?').run(JSON.stringify(draft),old.clientMessageId);
  const before=all(r.db).length;
  const replay = await r.chat.post(old);
  assert.equal(replay.dispatches,undefined);
  assert.equal(replay.draft.parts[0].dispatchable,false);
  assert.throws(()=>r.dispatch.manual(manual(old,{version:6})),{status:409});
  assert.equal(all(r.db).length,before);
});

test('无守卫时保留前缀原地等待，带同名 channel 的普通项照常出队；禁止改派、重试、篡改和伪造',async t=>{
  const r=rig(t,{paused:true});
  const d=(await r.post()).dispatches[0];
  assert.throws(()=>r.queue.enqueue({...ordinary,idempotencyKey:d.actionKey}),{status:400});
  assert.throws(()=>r.queue.routeItem(d.queueItemId,{projectId:'desk'}),{status:409});
  const plain=r.queue.enqueue(ordinary).item;
  const early=new IntakeQueueService({db:r.db,store:r.store,listProjects:()=>projects});
  early.updateSettings({paused:false});
  assert.equal(r.queue.getItem(d.queueItemId).status,'queued');
  assert.equal(r.queue.getItem(plain.id).status,'running');
  r.queue.updateSettings({paused:true});
  for(const [i,sql] of ["project_id='desk'","goal='different'","workspace_mode='local'","agent_id='first'"].entries()){
    const target=i===0?d:(await r.post('Relay 修复审批 '+i)).dispatches[0];
    r.db.prepare('UPDATE session_intake_queue SET '+sql+' WHERE id=?').run(target.queueItemId);
  }
  r.queue.updateSettings({paused:false});
  assert.equal(r.queue.counts().failed,4);
  assert.ok(all(r.db).every(row=>row.state==='blocked' && row.reason.includes('不符')));
  assert.throws(()=>r.queue.retryItem(d.queueItemId),{status:409});
  assert.equal(r.store.listSessionWorkItemsPaged(ids,{archived:false}).length,1);
});

test('HTTP 管理员、手机 body 与 header 均拒绝保留前缀；手机无管家能力和管理路由',async t=>{
  const f=stewardFixture(t);
  const url=await f.listen();
  const scope='mobile_cockpit';
  const mobile=f.tokens.redeemPairingChallenge({code:f.tokens.createPairingChallenge({scope}).code,scope,deviceName:'iPhone',platform:'ios'}).token;
  for(const token of [f.admin,mobile]) {
    const key=' '+STEWARD_DISPATCH_KEY_PREFIX+'reserved';
    assert.equal((await f.post('/intake/queue',{...ordinary,idempotencyKey:key},token)).status,400);
    const res=await fetch(url+'/api/v1/intake/queue',{method:'POST',body:JSON.stringify(ordinary),
      headers:{authorization:'Bearer '+token,'content-type':'application/json','x-idempotency-key':key}});
    assert.equal(res.status,400);
  }
  for (const path of ['/steward/dispatch-options','/steward/dispatches'])
    assert.equal((await f.request(path,undefined,mobile)).status,403);
  assert.equal((await f.request('/health',undefined,mobile)).body.capabilities.stewardDispatch,undefined);
  assert.equal(f.db.prepare('SELECT count(*) n FROM session_intake_queue').get().n,0);
});

test('出队读取收窄后的白名单、精确匹配 Agent/引擎、最严审批、默认权限封顶与断流不换人',async t=>{
  const r=rig(t,{paused:true,settings:{dispatchPolicies:[policy('relay',['claude-code','codex']),policy('desk',['claude-code'])]}});
  const grant=()=>r.db.prepare("SELECT generation FROM steward_dispatch_access WHERE project_id='relay'").get().generation;
  const initial=grant();
  r.store.saveCollaborationDefault({version:3,enabled:true,processEnabled:true,lifecycleMode:'standard',deliveryAction:'commit_branch',
    planApprovalPolicy:'always_ask'},{scope:'project',projectId:'relay'});
  await r.post('Relay 用 Claude 修好审批。');
  await r.post('Relay 用 agy 改登录。');
  const auto=await r.post('Relay 调整间距。');
  r.queue.updateSettings({defaultPlanApprovalPolicy:'always_ask'});
  const strict=await r.post('Desk 更新按钮，交给 Claude。');
  r.preferences.patch({version:2,dispatchPolicies:[policy('relay')]});
  assert.equal(grant(),initial);
  r.queue.updateSettings({paused:false,defaultPlanApprovalPolicy:'auto_unless_high_risk'});
  assert.deepEqual(all(r.db).map(d=>d.state),['blocked','blocked','dispatched','dispatched']);
  const get=m=>r.store.getWorkItem(r.queue.getItem(m.dispatches[0].queueItemId).workItemId);
  const w=get(auto);
  assert.equal(w.requestedAgents.develop,'second');
  assert.equal(w.permissionMode,'auto');
  assert.deepEqual(w.collaboration.allowedAgentIds,['second']);
  assert.equal(w.collaboration.lifecycleMode,'full_cycle');
  assert.equal(w.collaboration.lifecycleScope,'session');
  assert.equal(w.collaboration.planChallengeRequired,true);
  assert.equal(w.collaboration.deliveryAction,'ready_for_review');
  assert.equal(w.collaboration.planApprovalPolicy,'always_ask');
  assert.equal(get(strict).permissionMode,'default');
  assert.equal(get(strict).collaboration.planApprovalPolicy,'always_ask');
  assert.equal(get(strict).requestedAgents.develop,'first');
  const ask=await r.post('Relay 修好新问题。客户说：不能清空记录。');
  assert.equal(r.dispatch.manual(manual(ask,{version:3,requestedAgentId:'first'})).state,'blocked');
  const stage=r.store.claimStage(r.store.listStageTasks(w.id)[0].id,'old',30000,'second');
  assert.ok(r.store.releaseStage(stage,'old'));
  const runs=[];
  const executor=createMockExecutor(0), run=executor.run;
  executor.run=async input=>{ runs.push([input.workItem.id,input.agent.id]);return run(input); };
  const scheduler=new TaskScheduler(r.store,executor,projects,{agents:new AgentRegistry(agents,projects),owner:'new',leaseMs:30000,pollIntervalMs:10});
  await scheduler.runUntilIdle();
  assert.deepEqual(runs.find(x=>x[0]===w.id),[w.id,'second']);
});

test('建会话/托管原子回滚，权限和 Agent 异常均在事务外补写失败，无 Webhook 泄漏',async t=>{
  const r=rig(t);
  r.db.exec("CREATE TRIGGER fail_action BEFORE INSERT ON steward_actions BEGIN SELECT RAISE(ABORT,'故障'); END;");
  const d=(await r.post()).dispatches[0];
  assert.equal(d.state,'failed');
  assert.equal(r.queue.getItem(d.queueItemId).status,'failed');
  for(const table of ['work_items','steward_mandates','steward_contracts','steward_actions','outbound_webhook_dedup'])
    assert.equal(r.db.prepare('SELECT count(*) n FROM '+table).get().n,0,table);
  for(const queue of [{capRemotePermission:()=>({ok:false,error:'拒绝'})},{listEligibleAgents:()=>{throw Error('无效 Agent');}}]){
    const failed=rig(t,{queue});
    assert.equal((await failed.post()).dispatches[0].state,'failed');
    assert.equal(failed.queue.counts().failed,1);
  }
});

test('Webhook 按 URL 摘要授权，队列与会话每次外发重查，改址、缺账、重试间撤权即停；普通外发不变', async t=>{
  const sends=[];
  let revoke=false;
  const r=rig(t,{fetch:async(url,req)=>{
    const event=JSON.parse(req.body);
    sends.push([url,event.event]);
    if (revoke) {
      revoke=false;
      r.preferences.patch({version:r.preferences.read().version,dispatchPolicies:[policy('relay')]});
      return new Response('',{status:503});
    }
    return new Response('',{status:200});
  }});
  const a=r.webhooks.create({label:'A',url:'https://a.example/one?hidden=value'});
  const b=r.webhooks.create({label:'B',url:'https://b.example/two'});
  const choose=()=>r.dispatch.options().webhooks.find(h=>h.id===a.id);
  const allow=()=>{
    const {id,urlSha256}=choose();
    r.preferences.patch({version:r.preferences.read().version,dispatchPolicies:[policy('relay',['codex'],[{id,urlSha256}])]});
  };
  const first=(await r.post()).dispatches[0];
  assert.doesNotMatch(JSON.stringify(r.dispatch.options()),/hidden|value/);
  assert.equal(r.db.prepare('SELECT count(*) n FROM outbound_webhook_dedup').get().n,0);
  const original=choose();
  allow();
  const d=(await r.post('Relay 修好登录。')).dispatches[0];
  await delay(10);
  assert.deepEqual(sends,[[a.url,'queue.dispatched']]);
  const session=d=>({workItem:r.store.getWorkItem(d.workItemId),stageId:d.stageId,stageStatus:'claimed',sessionState:'accepted'});
  r.queue.syncSessionState(session(first));
  await delay(10);
  assert.deepEqual(sends[1],[a.url,'session.delivered']);
  const next='https://a.example/changed';
  r.webhooks.update(a.id,{url:next});
  const {id,urlSha256}=original;
  assert.throws(()=>r.preferences.patch({version:3,dispatchPolicies:[policy('relay',['codex'],[{id,urlSha256}])]}),{status:409});
  r.queue.syncSessionState({...session(d),sessionState:'question',pendingQuestionId:'q'});
  await delay(10);
  assert.equal(sends.length,2);
  allow();
  revoke=true;
  r.queue.syncSessionState(session(d));
  await delay(75);
  assert.deepEqual(sends.slice(2),[[next,'session.delivered']]);
  const record=r.webhooks.listDeliveries().find(row=>row.eventKey.includes(d.workItemId));
  assert.equal(record.status,'failed');
  assert.equal(record.attempts,1);
  allow();
  r.db.prepare('DELETE FROM steward_dispatches WHERE action_key=?').run(d.actionKey);
  r.db.prepare("UPDATE session_intake_queue SET status='running' WHERE id=?").run(d.queueItemId);
  r.queue.syncSessionState({...session(d),sessionState:'interrupted'});
  await delay(10);
  assert.equal(sends.length,3);
  r.queue.enqueue(ordinary);
  await delay(15);
  assert.deepEqual(sends.slice(3).map(x=>x[0]).sort(),[next,b.url].sort());
});

test('PushRelay 完整预览也剥离主、子会话的方案/审批/目标，普通会话保留正文',async t=>{
  const r=rig(t);
  const d=(await r.post()).dispatches[0];
  for(const data of [
    {pendingApproval:{id:'a',tool:'read',detail:'私有'}},
    {pendingPlanApproval:{chainId:'c',planVersion:1,goalSummary:'私有'}},
    {goal:{status:'blocked',objective:'私有',updatedAt:'now'}},
    {pendingDelegationApproval:{delegationId:'child',approvalId:'b',title:'私有'}},
  ]) {
    const event=extractCockpitPushCandidate({workItemId:d.workItemId,stageId:d.stageId,attempt:1,sessionState:'waiting',...data});
    assert.match(event.summary,/私有/);
    const {summary,...safe}=event;
    assert.deepEqual(protectStewardPush(r.db,{id:d.workItemId},event),safe);
    assert.deepEqual(protectStewardPush(r.db,{id:'child',parentWorkItemId:d.workItemId},event),safe);
    assert.deepEqual(protectStewardPush(r.db,{id:'ordinary'},event),event);
  }
});

test('预记失败时两项目和消息一起回滚；已同步建会话后丢回执不覆盖已派发',async t=>{
  const r=rig(t);
  r.db.exec("CREATE TRIGGER fail_pending BEFORE INSERT ON steward_dispatches WHEN NEW.project_id='desk' BEGIN SELECT RAISE(ABORT,'预记失败'); END;");
  await assert.rejects(r.post('Relay 修改首页。Desk 修复滚动。'),/预记失败/);
  assert.equal(r.chat.list().items.length,0);
  assert.deepEqual(all(r.db),[]);
  assert.equal(r.queue.listItems().length,0);
  const { root } = stewardFixture(t);
  const path=join(root,'sync.db');
  const sync=rig(t,{path, fault(point) {
    if (point === 'afterEnqueue') throw Error('回执丢失');
  }});
  const p=message();
  await assert.rejects(sync.chat.post(p),/回执丢失/);
  const [sent]=all(sync.db);
  assert.equal(sent.state,'dispatched');
  sync.close();
  const restarted=rig(t,{path});
  restarted.dispatch.reconcilePendingDispatches();
  assert.equal((await restarted.chat.post(p)).dispatches[0].workItemId,sent.work_item_id);
  assert.equal(restarted.queue.listItems().length,1);
  assert.equal(restarted.store.listSessionWorkItemsPaged(ids,{archived:false}).length,1);
});

test('孤立 pending 只有三代授权与启用状态仍匹配才可补入队；旧请求重试先认回终态',async t=>{
  for (const field of ['read_generation','manage_generation','dispatch_generation','enabled']) {
    const r=rig(t,{fault(point){ if(point==='beforeEnqueue') throw Error('待恢复'); }});
    await assert.rejects(r.post(),/待恢复/);
    if (field==='enabled') r.db.exec('UPDATE steward_settings SET enabled=0');
    else r.db.exec('UPDATE steward_dispatches SET '+field+'=0');
    r.dispatch.reconcilePendingDispatches();
    assert.equal(all(r.db)[0].state,'cancelled',field);
    assert.equal(r.queue.listItems().length,0);
  }
  const r=rig(t,{paused:true});
  const m=await r.post('Relay 修好审批。客户说：不能动数据库。');
  const req=manual(m);
  const queued=r.dispatch.manual(req);
  await r.queue.cancelItem(queued.queueItemId);
  r.db.exec("UPDATE steward_dispatches SET state='pending',queue_item_id=NULL");
  assert.equal(r.dispatch.manual(req).state,'cancelled');
  assert.equal(r.queue.listItems().length,1);
});

test('指定引擎临时离线不可替换；排除项和未授权引擎都不进入主子会话候选', async t=>{
  const available=[...agents];
  const r=rig(t,{paused:true,queue:{listEligibleAgents:()=>available},
    settings:{dispatchPolicies:ids.map(id => policy(id,['codex','claude-code']))}});
  const wanted=await r.post('Relay 用 Codex 修复登录。');
  const free=await r.post('Desk 修复审批，不要用 Claude。');
  available.splice(1,1);
  r.queue.updateSettings({paused:false});
  for(const m of [wanted,free]) {
    assert.equal(r.queue.getItem(m.dispatches[0].queueItemId).status,'failed');
    assert.equal(r.chat.list().items.find(i=>i.seq===m.seq).dispatches[0].state,'blocked');
  }
  assert.equal(r.store.listSessionWorkItemsPaged(ids,{archived:false}).length,0);
  available.push(agents[1]);
  const sent=(await r.post('Desk 修复按钮，用 Codex，不要用 Claude。')).dispatches[0];
  const w=r.store.getWorkItem(sent.workItemId);
  assert.equal(w.requestedAgents.develop,'second');
  assert.deepEqual(w.collaboration.allowedAgentIds,['second']);
});

test('从普通队列取消后关闭 DB，重启和重复消息都不复活已取消键',async t=>{
  const {root}=stewardFixture(t);
  const path=join(root,'ordinary-cancel.db');
  const r=rig(t,{paused:true,path});
  const p=message();
  const current=(await r.chat.post(p)).dispatches[0];
  await r.queue.cancelItem(current.queueItemId,'本人取消');
  r.close();
  const restarted=rig(t,{path});
  restarted.dispatch.reconcilePendingDispatches();
  restarted.queue.updateSettings({paused:false});
  const [seen]=(await restarted.chat.post(p)).dispatches;
  assert.equal(seen.actionKey,current.actionKey);
  assert.equal(seen.state,'cancelled');
  assert.equal(seen.reason,'本人取消');
  assert.equal(restarted.queue.listItems().length,1);
  assert.equal(restarted.store.listSessionWorkItemsPaged(ids,{archived:false}).length,0);
});

test('ST-04 取消、待批准、过去式、条件、转述和多项目关系：通过对话也不入队',async t=>{
  const r=rig(t);
  // 跨项目归属不清与纯转述：即使手动派发也返 409
  for (const text of [
    '小王说，Relay 修复审批。','Relay 等 Desk 完成后修复审批。',
    'Relay 别影响 Desk，修复审批。','Relay 参照 Desk 修复审批。',
    'Relay 依赖 Desk 更新接口。','Relay 修复审批，和 Desk 保持一致，更新按钮。',
    'Relay 删除 Desk 修改记录。','Relay 修复 Desk 更新按钮。',
  ]) {
    const m=await r.post(text);
    assert.equal(m.dispatches,undefined,text);
    for(const p of m.draft.parts) assert.throws(()=>r.dispatch.manual(manual(m,{projectId:p.projectId})),{status:409},text);
  }
  // 否定/暂缓/条件/进展：自由文本和显式直派均不自动入队，保留手动提示避免正常功能词被误杀成死路
  for (const text of [
    'Relay 修复审批，不要。','Relay 修复审批，我改主意了。','Relay 修复审批，需要我先同意。',
    'Relay 修复审批，经我批准后执行。','若测试失败，Relay 修复审批。','Relay 修复审批已上线。',
    'Relay 修复审批由小王负责。','Relay 修复审批，明天开始。','Relay 修复审批不要做。',
  ]) {
    const m=await r.post(text);
    assert.equal(m.dispatches,undefined,text);
    assert.ok(m.draft.parts.every(p=>!p.dispatchable && p.manualDispatch && p.dispatchBlockReason),text);
  }
  assert.deepEqual(all(r.db),[]);
  assert.deepEqual(r.queue.listItems(),[]);
  assert.deepEqual(r.store.listSessionWorkItemsPaged(ids,{archived:false}),[]);
});

test('ST-04 两项目尾部共同限制不漏到最后一项；并列谓语分别入队',async t=>{
  const r=rig(t);
  for(const limit of [
    '两者都不能动数据库。','上面两项都不能动数据库。','两边都不要改接口。','每个项目都别碰配置。',
    '以上不要改公共接口。','都别动数据库。','禁止改配置。','不改公共接口。','各项目均不可提交。','两项都不得推送。',
  ]) {
    const m=await r.post('Relay 修复审批。Desk 调整列表。'+limit);
    assert.deepEqual(m.draft.shared,[limit]);
    assert.deepEqual(m.dispatches?.map(d=>d.projectId).sort(),[...ids].sort(),limit);
    for(const d of m.dispatches) {
      const goal=r.queue.getItem(d.queueItemId).goal;
      assert.ok(goal.includes(limit),goal);
      assert.ok(!goal.includes(d.projectId==='relay'?'调整列表':'修复审批'));
    }
  }
  const joint=await r.post('Relay 和 Desk 都加上空状态提示，不要自动推送。');
  assert.deepEqual(joint.dispatches.map(d=>d.projectId).sort(),[...ids].sort());
  for (const d of joint.dispatches) {
    assert.doesNotMatch(d.title,/[，,]$/);
    assert.match(r.queue.getItem(d.queueItemId).goal,/空状态提示，[\s\S]*不要自动推送/);
  }
});

test('ST-04 真实选人遵守引擎口语与排除，技术名词不影响选人，截断后没有尾空格',async t=>{
  const r=rig(t,{settings:{dispatchPolicies:[policy('relay',['claude-code','codex']),policy('desk')]}});
  for(const text of ['Relay 修复审批，Codex 来做。','Relay 修复审批，只能 Codex。','Relay 修复审批，Codex 负责。',
    'Codex 修复 Relay 审批。','Relay 修复审批，别 Claude。','Relay 修复审批，Claude 不行。','Relay 修复审批，禁 Claude。',
    'Relay 修复审批，引擎：Codex。','Relay 用 Codex 修复审批。','Relay 用 TypeScript 重构列表。',
    'Relay 使用 React 重写列表。','Relay 用 npm 更新依赖。','Relay 让 API 返回空列表，修复审批。',
    'Relay 修复 '+'a'.repeat(156)+' 后续说明。']) {
    const [d]=(await r.post(text)).dispatches ?? [];
    assert.equal(d?.state,'dispatched',text);
    const work=r.store.getWorkItem(d.workItemId);
    assert.equal(work.requestedAgents.develop,/Claude|Codex/.test(text)?'second':'first',text);
    assert.equal(d.title,d.title.trim());
    if(text.length>160) assert.equal(d.title.length,159);
    r.queue.syncSessionState({workItem:work,stageId:d.stageId,sessionState:'accepted'});
  }
  assert.equal((await r.post('Relay 修复审批，Codex 也行。')).dispatches,undefined);
});

test('ST-04 继承队列生命周期，always_ask 必须真正走会话级方案审核；非强审保留 standard',async t=>{
  for(const [queueMode,approval,projectMode,expected] of [
    ['full_cycle','always_ask',undefined,'full_cycle'],['full_cycle','auto_unless_high_risk',undefined,'full_cycle'],
    ['standard','always_ask','standard','full_cycle'],['standard','auto_unless_high_risk',undefined,'standard'],
    ['full_cycle','auto_unless_high_risk','standard','standard'],
  ]) {
    const r=rig(t);
    r.queue.updateSettings({defaultLifecycleMode:queueMode,defaultPlanApprovalPolicy:approval});
    if(projectMode) r.store.saveCollaborationDefault({version:3,enabled:true,processEnabled:true,lifecycleMode:projectMode},
      {scope:'project',projectId:'relay'});
    const [d]=(await r.post()).dispatches;
    const c=r.store.getWorkItem(d.workItemId).collaboration;
    assert.equal(c.lifecycleMode,expected);
    assert.equal(c.planApprovalPolicy,approval);
    assert.equal(c.deliveryAction,'ready_for_review');
    if(approval==='always_ask') {
      assert.equal(c.lifecycleScope,'session');
      assert.equal(c.planChallengeRequired,true);
    }
  }
});

test('ST-04 主会话唤醒/重试/交接不受协作 allowedAgentIds 阻塞，子会话仍严格受父级 allowedAgentIds 约束',async t=>{
  // 1. 显式 retry：主会话直接按 retryAgentId 恢复执行；子会话仍受父级 allowedAgentIds 约束
  for (const [allowed,parentAllowed,ok] of [
    [undefined,undefined,true],[['first','second'],undefined,true],[['second'],undefined,true],[[],undefined,true],
    [['first','second'],['first'],true],[['first','second'],['second'],false],[undefined,[],false],
  ]) {
    const r=rig(t);
    const create=(allowedAgentIds,parentWorkItemId)=>r.store.createWorkItem({projectId:'relay',template:'session',title:'指定重试',
      goal:'重试',requestedAgents:{develop:'second'},parentWorkItemId,
      collaboration:{version:3,enabled:true,processEnabled:true,strategy:'auto',allowedAgentIds}});
    const parent=parentAllowed && create(parentAllowed);
    if (parent) r.store.claimStage(r.store.listStageTasks(parent.id)[0].id,'new',600000,'second');
    const w=create(allowed,parent?.id);
    const st=r.store.claimStage(r.store.listStageTasks(w.id)[0].id,'old',30000,'second');
    r.store.markNeedsAttention(st,'old','重试');
    r.store.controlWorkItem(w.id,'retry',{stageId:st.id,attempt:st.attempts,agentId:'first'},'admin');
    const runs=[];
    const executor=createMockExecutor(0), run=executor.run;
    executor.run=async input=>{runs.push(input.agent.id);return run(input);};
    const scheduler=new TaskScheduler(r.store,executor,projects,{agents:new AgentRegistry(agents,projects),
      owner:'new',leaseMs:30000,pollIntervalMs:10});
    await scheduler.runUntilIdle();
    const after=r.store.getStageTask(st.id);
    assert.deepEqual(runs,ok?['first']:[],JSON.stringify({allowed,parentAllowed}));
    assert.equal(after.status,ok?'completed':'ready');
    assert.equal(after.waitingReason,ok?undefined:'指定重试 Agent 不在允许范围内');
    assert.equal(after.retryAgentId,ok?undefined:'first');
  }
  // 2. 普通会话与管家会话：即使 collaboration.allowedAgentIds 为空或不含目标 Agent，resume / 交接 / 断线重连均不卡死
  for (const how of ['resume','switchParked','stewardReconnect','stewardHandoff']) {
    const r=rig(t,{paused:true});
    let workId;
    if (how.startsWith('steward')) {
      r.store.saveCollaborationDefault({version:3,enabled:true,processEnabled:true,allowedAgentIds:['first']},
        {scope:'project',projectId:'relay'});
      const [d]=(await r.post('Relay 修复审批。')).dispatches;
      r.queue.updateSettings({paused:false});
      workId=r.queue.getItem(d.queueItemId).workItemId;
      assert.deepEqual(r.store.getWorkItem(workId).collaboration.allowedAgentIds,[]);
    } else {
      workId=r.store.createWorkItem({projectId:'relay',template:'session',title:'普通会话',goal:'g',
        requestedAgents:{develop:'second'},collaboration:{version:3,enabled:true,processEnabled:true,strategy:'auto',allowedAgentIds:[]}}).id;
    }
    const st=r.store.claimStage(r.store.listStageTasks(workId)[0].id,'old',30000,'second');
    if (how==='resume') {
      r.store.markNeedsAttention(st,'old','休眠');
      r.store.controlWorkItem(workId,'resume',{stageId:st.id,attempt:1},'admin');
    } else if (how==='switchParked') {
      r.store.markNeedsAttention(st,'old','休眠');
      r.store.switchParkedSession(st.id,1,{requestId:randomUUID(),agentId:'first',fromAgentId:'second',actor:'admin'});
    } else if (how==='stewardReconnect') {
      r.store.switchSessionAgent(st,'old',{requestId:randomUUID(),agentId:'second',fromAgentId:'second',actor:'system',streamReconnect:true});
    } else {
      r.store.switchSessionAgent(st,'old',{requestId:randomUUID(),agentId:'first',fromAgentId:'second',actor:'admin'});
    }
    const runs=[];
    const executor=createMockExecutor(0), run=executor.run;
    executor.run=async input=>{runs.push(input.agent.id);return run(input);};
    const scheduler=new TaskScheduler(r.store,executor,projects,{agents:new AgentRegistry(agents,projects),
      owner:'new',leaseMs:30000,pollIntervalMs:10});
    await scheduler.runUntilIdle();
    const after=r.store.getStageTask(st.id);
    assert.equal(after.status,'completed',how);
    assert.deepEqual(runs,[how==='switchParked'||how==='stewardHandoff'?'first':'second'],how);
  }
});

test('ST-04 队列号反查：键被清空、换成普通键或其他保留键都不能绕过守卫或卡住防休眠',async t=>{
  for (const changed of [null,'normal:123','STEWARD:DISPATCH:fake','steward:dispatch:fake']) {
    let awake=false;
    const keepAwake={status:()=>({enabled:awake}),setEnabled:value=>{awake=value;}};
    const r=rig(t,{paused:true,keepAwake});
    const [d]=(await r.post()).dispatches;
    r.db.prepare('UPDATE session_intake_queue SET idempotency_key=? WHERE id=?').run(changed,d.queueItemId);
    const early=new IntakeQueueService({db:r.db,store:r.store,listProjects:()=>projects,keepAwake});
    early.updateSettings({paused:false});
    assert.equal(early.getItem(d.queueItemId).status,'queued');
    assert.equal(awake,false);
    assert.throws(()=>early.routeItem(d.queueItemId,{projectId:'desk'}),{status:409});
    const plain=early.enqueue(ordinary).item;
    assert.equal(plain.status,'running');
    assert.equal(awake,true);
    early.syncSessionState({workItem:r.store.getWorkItem(plain.workItemId),stageId:plain.stageId,sessionState:'accepted'});
    assert.equal(awake,false);
    r.queue.dispatchAvailable();
    assert.equal(r.queue.getItem(d.queueItemId).status,'failed');
    assert.equal(all(r.db)[0].state,'blocked');
    assert.match(all(r.db)[0].reason,/不符/);
    assert.throws(()=>r.queue.retryItem(d.queueItemId),{status:409});
    r.dispatch.reconcilePendingDispatches();
    assert.equal(r.store.listSessionWorkItemsPaged(ids,{archived:false}).length,1);
    assert.equal(awake,false);
  }
});

test('ST-04 无守卫时不为管家残留项防休眠；启动对账不复活丢失幂等键的入队项',async t=>{
  let awake=false;
  const keepAwake={status:()=>({enabled:awake}),setEnabled:value=>{awake=value;}};
  const r=rig(t,{paused:true,keepAwake});
  const [d]=(await r.post()).dispatches;
  r.dispatch.dispose();
  r.queue.updateSettings({paused:false});
  assert.equal(awake,false);
  assert.equal(r.queue.getItem(d.queueItemId).status,'queued');

  const crash=rig(t,{paused:true,fault:point=>{if(point==='afterEnqueue') throw Error('中断');}});
  await assert.rejects(crash.post(),/中断/);
  crash.db.exec('UPDATE session_intake_queue SET idempotency_key=NULL');
  crash.dispatch.reconcilePendingDispatches();
  crash.queue.updateSettings({paused:false});
  assert.equal(crash.queue.listItems().length,1);
  assert.equal(all(crash.db)[0].state,'blocked');
  assert.equal(crash.store.listSessionWorkItemsPaged(ids,{archived:false}).length,0);
});

test('ST-04 已出队后抹去幂等键，外发不得退化为普通队列；身份变化也要截断在途重试',async t=>{
  const sent=[];
  let item;
  const r=rig(t,{fetch:async(url,req)=>{
    sent.push(JSON.parse(req.body).event);
    r.db.prepare('UPDATE session_intake_queue SET idempotency_key=NULL WHERE id=?').run(item.queueItemId);
    return new Response('',{status:503});
  }});
  r.webhooks.create({label:'已授权',url:'https://allowed.example/hook'});
  item=(await r.post()).dispatches[0];
  const {id,urlSha256}=r.dispatch.options().webhooks[0];
  r.preferences.patch({version:2,dispatchPolicies:[policy('relay',['codex'],[{id,urlSha256}])]});
  const snapshot={workItem:r.store.getWorkItem(item.workItemId),stageId:item.stageId,stageStatus:'claimed'};
  r.queue.syncSessionState({...snapshot,sessionState:'question',pendingQuestionId:'attention'});
  await delay(75);
  assert.deepEqual(sent,['session.needs_human']);
  assert.equal(r.webhooks.listDeliveries()[0].attempts,1);
  r.queue.syncSessionState({...snapshot,sessionState:'accepted'});
  await delay(10);
  assert.deepEqual(sent,['session.needs_human']);
  assert.equal(r.webhooks.listDeliveries().length,1);
});
