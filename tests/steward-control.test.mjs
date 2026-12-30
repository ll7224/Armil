import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { UserPriority } from '../src/task-center/steward/control-fence.ts';
import { StewardConversation } from '../src/task-center/steward/messages.ts';
import { stewardFixture } from './helpers/steward.mjs';
import { StewardMandates } from '../src/task-center/steward/mandates.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';

const url = '/steward/mandates';
const bind = ({item, stage}, version = 2) => ({workItemId:item.id, stageId:stage.id, attempt:stage.attempts,
  version, original:'保持原目录，只看结果', requestId:randomUUID()});
const control = (f, m, action, original) => f.post(url+'/'+m.id+'/control',
  {requestId:randomUUID(),action,original,epoch:m.epoch,revision:m.revision});
async function setup(t, options) {
  const f = stewardFixture(t, options);
  await f.listen();
  const saved = await f.request('/steward/settings',{version:1,enabled:true,projectIds:f.ids,manageProjectIds:['armil']});
  assert.equal(saved.status,200);
  return f;
}

test('同一会话只绑定一次，约定逐版保留；收回封住旧代、旧尝试，不动进程和已发送记录', async t => {
  const f = await setup(t), s = f.seed('armil','边栏');
  const before = readFileSync(join(s.dir,'local.json'),'utf8');
  const requests = [bind(s),bind(s)];
  const results = await Promise.all(requests.map(body=>f.post(url,body)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const i = results.findIndex(r=>r.status===200), m = results[i].body;
  const api = new StewardMandates(f.store,new StewardPreferences(f.store,()=>f.projects,canonicalizeDirectory),f.local);
  assert.equal(m.acknowledged, true);
  assert.deepEqual((await f.post(url,requests[i])).body,{ ...m, acknowledged: false });
  assert.equal((await f.post(url,{...requests[i],original:'改口'})).status,409);
  assert.equal(api.canConsume(m.id,1,1,1),true);
  assert.equal(api.canConsume(m.id,1,1,2),false);
  for (const state of ['pending','sent']) f.db.prepare('INSERT INTO steward_actions VALUES(?,?,1,1,1,?)').run(state,m.id,state);
  const paused = (await control(f,m,'pause')).body;
  assert.equal(paused.state,'paused');
  assert.equal(api.canConsume(m.id,1,1,1),false);
  assert.equal((await control(f,m,'resume')).status,409);
  assert.deepEqual(f.db.prepare('SELECT state FROM steward_actions ORDER BY state').all().map(r=>r.state),['cancelled','sent']);
  const revised = (await control(f,paused,'revise','保留当前配色')).body;
  assert.equal(revised.revision,2);
  assert.equal(revised.state,'paused');
  assert.equal(f.db.prepare('SELECT count(*) n FROM steward_contracts').get().n,2);
  const resumed = (await control(f,revised,'resume')).body;
  assert.equal(api.canConsume(m.id,resumed.epoch,2,1),true);
  assert.equal(api.canConsume(m.id,1,1,1),false);
  f.local.isSessionLeaving = ()=>{ throw Error('收回不应等待终端或请求调度锁'); };
  assert.equal((await control(f,resumed,'release')).body.state,'released');
  assert.equal((await f.post(url,requests[i])).body.state,'released');
  assert.equal((await f.request(url)).body.items.length,0);
  assert.equal(readFileSync(join(s.dir,'local.json'),'utf8'),before);
  assert.deepEqual(f.store.getStageTask(s.stage.id),s.stage);
});

test('拒绝未授权、子会话、归档、验收、正在交出及外部占用；收窄后不复活', async t => {
  const f = await setup(t), s = f.seed('armil','主会话'), p = bind(s);
  assert.equal((await f.post(url,bind(f.seed('relay','只读')))).status,403);
  assert.equal((await f.post(url,bind(f.seed('armil','子会话',undefined,s.item.id)))).status,409);
  const done = f.seed('armil','已完成');
  assert.equal(f.store.completeStage(done.stage,'fixture','完成'),true);
  assert.equal((await f.post(url,bind(done))).status,409);
  f.store.archiveSessionWorkItem(done.item.id,true,'admin');
  assert.equal((await f.post(url,bind(done))).status,409);
  const leaving = f.seed('armil','交出');
  writeFileSync(join(leaving.dir,'handoff-request.json'),'{}');
  assert.equal((await f.post(url,bind(leaving))).status,409);
  const probe = f.local.hasExternalProcessForStage;
  f.local.hasExternalProcessForStage = ()=>true;
  assert.equal((await f.post(url,p)).status,409);
  f.local.hasExternalProcessForStage = probe;
  const m = (await f.post(url,p)).body;
  assert.equal(m.state,'tracking');
  assert.equal((await f.request('/steward/settings',{version:2,manageProjectIds:[]})).status,200);
  assert.equal((await f.request('/steward/settings',{version:3,manageProjectIds:['armil']})).status,200);
  assert.equal((await f.request(url+'/'+m.id)).status,404);
  assert.equal((await f.post(url,p)).status,404);
  assert.equal((await f.request(url)).body.items.length,0);
});

test('发话先冻结，发送未返回不能恢复，断线不回滚，核心回传不算人改口；手机、远端也优先',async t=>{
  const f=await setup(t),s=f.seed('armil','手动');
  let m=(await f.post(url,bind(s))).body;
  const get=async()=> (await f.request(url+'/'+m.id)).body;
  f.store.recordStageInput(s.stage,2,'协作回传','core');
  assert.equal((await get()).state,'tracking');
  const path='/stages/'+s.stage.id+'/input';
  const inFlight=Promise.withResolvers(), called=Promise.withResolvers();
  f.local.sendInput=async()=>{called.resolve();await inFlight.promise;throw Error('模拟下发后断线');};
  const pending=f.post(path,{body:'人工更正'});
  await called.promise;
  m=await get();
  assert.equal(m.state,'paused');
  assert.equal((await control(f,m,'resume')).status,409);
  inFlight.resolve();
  assert.equal((await pending).status,409);
  assert.equal((await get()).state,'paused');
  for(const [scope,platform] of [['mobile_cockpit','ios'],['remote_desktop','macos']]){
    const challenge=f.tokens.createPairingChallenge({scope});
    const {token}=f.tokens.redeemPairingChallenge({code:challenge.code,deviceName:'测试设备',platform,scope});
    assert.equal((await f.post(url,bind(s),token)).status,403);
    m=(await control(f,m,'resume')).body;
    f.local.sendInput=async()=>{assert.equal((await get()).state,'paused');return 42;};
    const r=await f.post(path,{body:'改成蓝色'},token);
    assert.equal(r.status,202,JSON.stringify(r.body));
    m=await get();
    assert.equal(m.state,'paused');
  }
});

test('手工队列的入队、编辑、恢复、立即引导先冻结，重复请求和自动排空不重复冻结',async t=>{
  const f=await setup(t),s=f.seed('armil','手动');
  const m=(await f.post(url,bind(s))).body;
  const path='/stages/'+s.stage.id, get=async()=>(await f.request(url+'/'+m.id)).body;
  const resume=async()=>{
    const paused=await get();
    assert.equal(paused.state,'paused');
    assert.equal((await control(f,paused,'resume')).body.state,'tracking');
  };
  const session=f.local.session.bind(f.local);
  f.local.session=(...args)=>({...session(...args),state:'running'});
  f.local.midTurnInputCapabilityForStage=()=>'native-steer';
  f.local.liveState=async()=>({available:true,inputs:[],approvals:[]});
  f.local.sendInput=async()=>42;
  const payload={body:'第一条',deliveryMode:'queue',clientMessageId:randomUUID()};
  const r=await f.post(path+'/input',payload);
  assert.ok(r.body.queued,JSON.stringify(r.body));
  const queue=path+'/queue/'+r.body.queued.id;
  await resume();
  const restored = await get();
  const api = new StewardMandates(f.store,new StewardPreferences(f.store,()=>f.projects,canonicalizeDirectory),f.local);
  assert.equal(api.canConsume(m.id,restored.epoch,restored.revision,1),false,'队列有人的消息时不能消费自动动作');
  await f.post(path+'/input',payload);
  assert.equal((await get()).state,'tracking');
  assert.equal((await f.request(path+'/queue/missing',{body:'无效'})).status,404);
  assert.equal((await get()).state,'tracking');
  const edit=await f.request(queue,{body:'修改后'});
  assert.equal(edit.status,200,JSON.stringify(edit.body));
  await resume();
  await f.post(path+'/queue/resume',{});
  await resume();
  const dispatched=await f.post(queue+'/steer',{});
  assert.equal(dispatched.status,202,JSON.stringify(dispatched.body));
  assert.equal((await get()).state,'paused');
  await resume();
  const queued=await f.post(path+'/input',{...payload,clientMessageId:randomUUID()});
  await resume();
  const removed=await f.request(path+'/queue/'+queued.body.queued.id,undefined,f.admin,'DELETE');
  assert.equal(removed.status,200);
  assert.equal((await get()).state,'paused');
});

test('命令、目标、重试、打断、交出与在后台完成的终端转移不沿用旧代',async t=>{
  const f=await setup(t),s=f.seed('armil','手动');
  f.store.takeOver(s.stage.id,1,'admin');
  const m=(await f.post(url,bind(s))).body;
  const path='/stages/'+s.stage.id, get=async()=>(await f.request(url+'/'+m.id)).body;
  f.local.liveState=async()=>({available:true,inputs:[],approvals:[]});
  const session=f.local.session.bind(f.local);
  f.local.session=(...args)=>({...session(...args),state:'interrupted',pendingInputs:[],rounds:[{error:{retryable:true,retrySource:{attempt:1,seq:2,kind:'inbox'}}}]});
  f.local.resolveRetryPayload=()=>({text:'原话',skills:[],attachments:[]});
  f.local.isInputRetried=()=>false;
  for(const [action,payload,method] of [
    ['command',{name:'compact'},'runCommand'],['goal',{objective:'整理'},'setGoal'],
    ['goal/pause',{},'pauseGoal'],['goal/resume',{},'resumeGoal'],['goal',{},'clearGoal'],
    ['retry-input',{attempt:1,seq:2,kind:'inbox'},'sendInput'],['interrupt',{},'interrupt'],['escape',{mode:'now'},'escape'],
  ]){
    let reached=false;
    f.local[method]=async()=>{reached=true;assert.equal((await get()).state,'paused');throw Error('模拟故障');};
    const r=await f.request(path+'/'+action+'?attempt=1',payload,f.admin,method==='clearGoal'?'DELETE':'POST');
    assert.ok(reached,action+': '+JSON.stringify(r));
    const paused=await get();
    assert.equal(paused.state,'paused',action);
    assert.equal((await control(f,paused,'resume')).body.state,'tracking');
  }
  f.local.session=session;
  f.local.requestSwitch=()=>{throw Error('模拟切换失败');};
  await f.post(path+'/switch?attempt=1',{requestId:randomUUID(),agentId:'codex',note:'在此会话切换'});
  const switched=await get();
  assert.equal(switched.state,'paused');
  assert.equal((await control(f,switched,'resume')).body.state,'tracking');
  writeFileSync(join(s.dir,'handoff-request.json'),'{}');
  f.local.notifySessionChange(s.stage.id,{immediate:true});
  const paused=await get();
  assert.equal(paused.state,'paused');
  assert.equal((await control(f,paused,'resume')).status,409);
  assert.equal((await control(f,paused,'release')).body.state,'released');
});

test('验收、删除、归档与批量归档同事务解除；归档回滚时绑定也回滚，重启重读不丢',async t=>{
  const f=await setup(t);
  for(const op of ['accept','delete','archive','batch']){
    const s=f.seed('armil',op),m=(await f.post(url,bind(s))).body;
    if(op==='accept') f.store.completeStage(s.stage,'fixture','完成');
    if(op==='delete') f.store.deleteSessionWorkItem(s.item.id,'admin');
    if(op==='archive'){
      assert.throws(()=>f.store.runInTransaction(()=>{
        f.store.archiveSessionWorkItem(s.item.id,true,'admin');throw Error('rollback');
      }),/rollback/);
      assert.equal((await f.request(url+'/'+m.id)).body.state,'tracking');
      f.store.archiveSessionWorkItem(s.item.id,true,'admin');
    }
    if(op==='batch'){
      f.store.failStage(s.stage,'fixture','停止');
      f.store.archiveWorkItems([s.item.id],true,'admin');
    }
    assert.equal(f.db.prepare('SELECT state FROM steward_mandates WHERE id=?').get(m.id).state,'released',op);
  }
});

test('同一阶段重新认领保留托管，动作绑定新尝试；切换途中不可恢复，休眠验收立即解除',async t=>{
  const f=await setup(t),s=f.seed('armil','手动');
  const m=(await f.post(url,bind(s))).body;
  f.store.releaseStage(s.stage,'fixture');
  const next=f.store.claimStage(s.stage.id,'fixture',600000,'codex');
  assert.equal(next.attempts,2);
  const api=new StewardMandates(f.store,new StewardPreferences(f.store,()=>f.projects,canonicalizeDirectory),f.local);
  assert.equal(api.get(m.id).state,'tracking');
  assert.equal(api.canConsume(m.id,1,1,1),false);
  const nextDir=s.dir.slice(0,-1)+'2';
  mkdirSync(nextDir,{recursive:true});
  writeFileSync(join(nextDir,'local.json'),readFileSync(join(s.dir,'local.json')));
  assert.equal(api.canConsume(m.id,1,1,2),true);
  writeFileSync(join(nextDir,'switch-request.json'),'{}');
  assert.equal(api.canConsume(m.id,1,1,2),false);
  f.store.markNeedsAttention(next,'fixture','休眠');
  assert.equal(f.store.acceptParkedSession(next.id,2,'完成'),true);
  assert.equal(api.get(m.id).state,'released');
});

test('两条托管与一条普通会话：重开隔离库，延迟交出仅暂停对应会话，重定位撤权不串项目',async t=>{
  const f=await setup(t);
  const [a,b,c]=f.trio();
  await f.request('/steward/settings',{version:2,manageProjectIds:['armil','relay']});
  const ma=(await f.post(url,bind(a,3))).body, mb=(await f.post(url,bind(b,3))).body;
  const p={clientMessageId:randomUUID(),version:3,text:'Relay 和 Armil 先讨论。'};
  assert.equal((await f.post('/steward/messages',p)).status,200);
  const snapshot=join(f.root,'restart.db');
  f.db.prepare('VACUUM INTO ?').run(snapshot);
  writeFileSync(join(a.dir,'handoff-request.json'),'{}');
  const {db}=openDatabase(snapshot);
  const store=new TaskStore(db);
  const prefs=new StewardPreferences(store,()=>f.projects,canonicalizeDirectory);
  const control=new StewardMandates(store,prefs,f.local);
  const priority=new UserPriority(store,f.local), history=new StewardConversation(store,prefs,()=>f.projects);
  try {
    assert.equal(control.get(ma.id).state,'paused');
    assert.equal(control.get(mb.id).state,'tracking');
    assert.equal(control.list().items.length,2);
    assert.equal(history.list().items[0].text,p.text);
    assert.deepEqual(store.getStageTask(c.stage.id),c.stage);
    const original=f.projects[0].workspaceDir;
    f.projects[0].workspaceDir=f.projects[2].workspaceDir;
    prefs.reconcile();
    f.projects[0].workspaceDir=original;
    prefs.reconcile();
    assert.deepEqual(control.list().items.map(m=>m.id),[mb.id]);
    assert.equal(history.list().items.length,0);
    assert.throws(()=>control.bind(bind(a,3)),{status:409});
    assert.equal(store.getStageTask(b.stage.id).attempts,1);
  } finally { priority.dispose();history.dispose();db.close(); }
});

test('方案退回、拒绝和改变协作策略均先暂停；单纯同意方案不算改口', async t => {
  const f = await setup(t), s = f.seed('armil','修改计划');
  const m = (await f.post(url,bind(s))).body;
  const get = async () => (await f.request(url+'/'+m.id)).body;
  const path = '/stages/'+s.stage.id+'/collaboration';
  const chainId = randomUUID();
  f.store.ensureDelegationChain(chainId,s.item.id,2);
  const at = new Date().toISOString();
  // No CLI: the parent is kept in a synthetic running turn throughout.
  const session = f.local.session.bind(f.local);
  f.local.session = (...args) => ({...session(...args),state:'running'});
  for (const [index,action] of ['request_changes','reject','approve'].entries()) {
    const version = index+1;
    f.store.upsertCollaborationLifecycle(s.item.id,{chainId,phase:'awaiting_plan_approval',updatedAt:at,
      plan:{version,goalSummary:'核对变化',approvalStatus:'pending_user',subtasks:[{id:'S1',title:'整理',status:'pending'}],
        riskLevel:'low',openQuestions:[],affectedAreas:[],riskFactors:[],triggeredHighRisks:[],escalationReasons:[],submittedAt:at,updatedAt:at}});
    const response = await f.post(path+'/plan-decision',{chainId,planVersion:version,action,
      ...(action==='approve' ? {} : {note:'别动数据库'})});
    assert.equal(response.status,200,JSON.stringify(response.body));
    const latest = await get();
    assert.equal(latest.state,action==='approve'?'tracking':'paused',action);
    if (latest.state==='paused') assert.equal((await control(f,latest,'resume')).status,200);
  }
  const updated = await f.request(path,{enabled:false});
  assert.equal(updated.status,200,JSON.stringify(updated.body));
  assert.equal((await get()).state,'paused');
});

test('归档获取独占锁前、删除停机前已让位；停机失败仍暂停，收回不等锁', async t => {
  let hook;
  const f = await setup(t,{controls:{
    runExclusiveSessionAction: async (_wid,_sid,stop,_why,apply) => {
      if (stop) await hook('归档');
      return apply({stopActiveRun:()=>hook('删除')});
    },
  }});
  for (const action of ['archive','delete']) {
    const s = f.seed('armil',action), m = (await f.post(url,bind(s))).body;
    const get = async () => (await f.request(url+'/'+m.id)).body;
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    hook = async name => { started.resolve(name); await finish.promise; throw Error('停机失败'); };
    const pending = f.post('/cockpit/sessions/'+s.item.id+'/'+action,action==='archive'?{archived:true}:{});
    const result = await Promise.race([started.promise,pending]);
    try {
      assert.equal(result,action==='archive'?'归档':'删除');
      const paused = await get();
      assert.equal(paused.state,'paused',action);
      assert.ok(paused.epoch>m.epoch);
      assert.equal((await control(f,paused,'resume')).status,409);
      if (action==='delete') assert.equal((await control(f,paused,'release')).body.state,'released');
    } finally {
      finish.resolve();
      assert.equal((await pending).status,409);
    }
    assert.equal((await get()).state,action==='archive'?'paused':'released');
    assert.ok(f.store.getWorkItem(s.item.id));
  }
});

test('跟踪约定和修订保留一万字，不能借此把模型消息上限一起放大', async t => {
  const f = await setup(t), s = f.seed('armil','长要求');
  const original = '甲'.repeat(9999)+'乙';
  const m = (await f.post(url,{...bind(s),original})).body;
  assert.equal(m.original?.length,10000);
  assert.equal(m.original.at(-1),'乙');
  assert.equal((await control(f,m,'revise',original.slice(0,6001))).body.original.length,6001);
  assert.equal((await f.post('/steward/messages',{clientMessageId:randomUUID(),version:2,text:original.slice(0,6001)})).status,400);
});

test('人工补派、改派、干预和取消在协作执行器接手前暂停绑定', async t => {
  const f = await setup(t), s = f.seed('armil','检查');
  const m = (await f.post(url,bind(s))).body;
  const d = f.store.createDelegationAtomic({
    id:'d',parentWorkItemId:s.item.id,parentStageId:s.stage.id,parentAttempt:1,parentRoundNumber:1,
    chainId:'chain',maxLimit:2,maxParallelReadonly:2,targetAgentId:'codex',targetEngine:'codex',
    effectivePermissionMode:'auto',mode:'readonly',title:'检查',instruction:'检查样式',clientRequestId:'d',
    actor:'test',childGoalPrompt:'检查',requireStartApproval:false,
  }).delegation;
  const api = new StewardMandates(f.store,new StewardPreferences(f.store,()=>f.projects,canonicalizeDirectory),f.local);
  for (const [method,path,input] of [
    ['dispatchManualDelegations','/stages/'+s.stage.id+'/delegations/dispatch',{preset:'verify'}],
    ['reassignDelegation','/delegations/d/reassign',{targetAgentId:'codex'}],
    ['control','/delegations/d/control',{requestId:randomUUID(),revision:1,runNo:1,attemptNo:1,action:'return',reason:'别动数据库'}],
    ['cancelDelegation','/delegations/d/cancel',{reason:'先停下'}],
  ]) {
    let observed;
    t.mock.method(DelegationCoordinator.prototype,method,async()=>{
      observed=api.get(m.id).state;
      return d;
    });
    const response=await f.post(path,input);
    assert.ok([200,201].includes(response.status),JSON.stringify(response.body));
    assert.equal(observed,'paused',method);
    assert.equal((await control(f,api.get(m.id),'resume')).body.state,'tracking');
  }
});

test('卸载工作区在停机前暂停绑定；卸载中不可恢复，失败不回滚', async t => {
  const started=Promise.withResolvers(), finish=Promise.withResolvers();
  const f=await setup(t,{controls:{
    runExclusiveSessionAction: async (_wid,_sid,_stop,_why,apply)=>apply({
      stopActiveRun: async ()=>{ started.resolve('unload'); await finish.promise; throw Error('卸载停机失败'); },
    }),
  }});
  const s=f.seed('armil','卸载工作区');
  const m=(await f.post(url,bind(s))).body;
  const get=async ()=>(await f.request(url+'/'+m.id)).body;
  const session=f.local.session.bind(f.local);
  f.local.session=(...args)=>({...session(...args),state:'waiting',pendingInputs:[],approvals:[],workspace:{mode:'worktree'}});
  f.local.hasExternalProcessForStage=()=>false;
  const pending=f.post('/cockpit/sessions/'+s.item.id+'/worktree/unload',{});
  try {
    assert.equal(await Promise.race([started.promise,pending]),'unload');
    const paused=await get();
    assert.equal(paused.state,'paused');
    assert.ok(paused.epoch>m.epoch);
    assert.equal((await control(f,paused,'resume')).status,409);
  } finally {
    finish.resolve();
    assert.equal((await pending).status,409);
  }
  assert.equal((await get()).state,'paused');
});
