import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {stageBriefing} from '../src/task-center/product.ts';
import {TaskScheduler} from '../src/task-center/scheduler.ts';
import {openDatabase} from '../src/task-center/db.ts';
import {TaskStore} from '../src/task-center/store.ts';
import {AgentRegistry} from '../src/task-center/agents.ts';
import {DiscussionService} from '../src/task-center/discussion.ts';
import {ModelAccessRegistry} from '../src/task-center/model-proxy.ts';
import {AdminTokenStore} from '../src/task-center/auth.ts';
import {UsageLedger} from '../src/task-center/usage-ledger.ts';
import {createTaskCenterServer} from '../src/task-center/http.ts';
import {TaskEventSchema,ProjectDiscussionSchema} from '../src/task-center/api-contract.ts';

function harness(t,options={}){
 const dir=mkdtempSync(join(tmpdir(),'project-discussion-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'db');const db=openDatabase(path).db;t.after(()=>db.close());
 const store=new TaskStore(db),access=new ModelAccessRegistry();
 const projects=['a','b'].map(id=>({id,name:`项目${id}`,workspaceDir:dir,maxConcurrency:2,models:{},budget:{limitUsd:1}}));
 const agents=new AgentRegistry([{id:'pm',role:'产品经理',capabilities:['product'],engine:'direct',provider:'anthropic',model:'m',maxConcurrency:2,skills:[],projects:['a','b']}],projects);
 const service=new DiscussionService({store,agents,projects,modelAccess:{registry:access,anthropicBaseUrl:'http://fake',openaiBaseUrl:'http://fake/v1'},globalConcurrency:2,openRepo:async()=>({commit:'fixture-sha',list:async()=> 'a.ts',read:async()=> '1:hello',search:async()=> 'a.ts:1:hello'}),model:async()=> '回复',...options});
 return {db,path,store,service,access,projects};
}

test('project history is isolated, does not create a placeholder work item and survives reopening',async t=>{
 const h=harness(t);const old=h.store.createWorkItem({projectId:'a',title:'旧工作项',goal:'原目标'});
 const work=h.store.postDiscussion(old.id,'旧讨论');h.store.recordDiscussionReply(work.id,{agentId:'pm',body:'旧回复',toolCalls:[]});
 h.service.postProject('a','项目方向');await h.service.idle();h.service.postProject('a','继续');await h.service.idle();h.service.postProject('b','另一个项目');await h.service.idle();
 assert.equal(h.store.listWorkItems().length,1);assert.equal(h.store.listDiscussion(old.id).length,2);
 assert.deepEqual(h.store.listProjectDiscussion('a').map(m=>m.seq),[1,2,3,4]);assert.deepEqual(h.store.listProjectDiscussion('b').map(m=>m.seq),[1,2]);
 const reopened=openDatabase(h.path).db;t.after(()=>reopened.close());const reloaded=new TaskStore(reopened);
 assert.equal(reloaded.listProjectDiscussion('a').length,4);assert.equal(reloaded.listDiscussion(old.id).length,2);
 ProjectDiscussionSchema.parse({messages:reloaded.listProjectDiscussion('a'),plans:[],suggestions:[]});
 for(const event of h.store.listEventsAfter(0))TaskEventSchema.parse(event);
 assert.equal('workItemId' in reloaded.listProjectDiscussion('a')[0],false);
});

test('project reply uses project attribution, history and read-only tools; issued access is revoked',async t=>{
 let request;let token;
 const h=harness(t,{model:async input=>{request=input;token=input.access.token;assert.deepEqual(h.access.resolve(token).projectId,'a');assert.equal(h.access.resolve(token).workItemId,undefined);
  assert.match(await input.execute('read_file',{path:'a.ts'}),/hello/);await assert.rejects(input.execute('submit_plan',{content:'not allowed yet'}),/未知工具/);return '项目答复'}});
 h.service.postProject('a','范围');await h.service.idle();
 assert.match(request.system,/项目总对话/);assert.match(request.messages[0].text,/项目a/);assert.match(request.messages[0].text,/范围/);
 assert.equal(h.access.resolve(token),undefined);assert.equal(h.store.listProjectDiscussion('a')[1].toolCalls[0].name,'read_file');
});

test('one pending reply per project; failed and interrupted project replies can retry without duplicate late responses',async t=>{
 const h=harness(t);const first=h.store.postProjectDiscussion('a','hi');assert.throws(()=>h.store.postProjectDiscussion('a','again'),/还在回复/);
 assert.throws(()=>h.store.retryProjectDiscussion('a'),/正在回复/);h.store.failProjectDiscussionReply(first.id,'fixture failure');
 assert.equal(h.store.retryProjectDiscussion('a').id,first.id);assert.equal(h.store.failPendingDiscussionReplies('核心重启'),1);
 assert.equal(h.store.recordProjectDiscussionReply(first.id,{agentId:'pm',body:'迟到',toolCalls:[]}),undefined);
 h.service.retryProject('a');await h.service.idle();assert.equal(h.store.listProjectDiscussion('a').length,2);assert.equal(h.store.listProjectDiscussion('a')[0].replyStatus,'replied');
});

test('project conversations share global, project and Agent concurrency with task discussions',async t=>{
 let finish;const h=harness(t,{globalConcurrency:1,model:async()=>new Promise(resolve=>{finish=resolve})});
 h.service.postProject('a','hold');assert.equal(h.service.activeRuns.length,1);
 h.service.postProject('b','other');await new Promise(resolve=>setTimeout(resolve,0));assert.match(h.store.listProjectDiscussion('b')[0].replyError,/全局并发/);
 const work=h.store.createWorkItem({projectId:'a',title:'work',goal:'goal'});h.service.post(work.id,'work message');
 await new Promise(resolve=>setTimeout(resolve,0));assert.match(h.store.listDiscussion(work.id)[0].replyError,/全局并发/);
 finish('done');await h.service.idle();assert.equal(h.service.activeRuns.length,0);
});

test('project HTTP requires administrator, rejects unconfigured project, validates body and exposes contract',async t=>{
 const h=harness(t);const tokens=new AdminTokenStore(h.db);const token=tokens.issue();
 const server=createTaskCenterServer({store:h.store,tokens,projects:h.projects,ledger:new UsageLedger(h.db),discussion:h.service});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()});
 const root=`http://127.0.0.1:${server.address().port}/api/v1`;const url=root+'/projects/a/discussion';const headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
 assert.equal((await fetch(url)).status,401);assert.equal((await fetch(root+'/projects/missing/discussion',{headers})).status,404);
 assert.equal((await fetch(url,{method:'POST',headers,body:'{"body":""}'})).status,400);
 assert.equal((await fetch(url,{method:'POST',headers,body:'{"body":"hello"}'})).status,202);await h.service.idle();
 const messages=ProjectDiscussionSchema.parse(await(await fetch(url,{headers})).json()).messages;assert.equal(messages.length,2);
 const doc=await(await fetch(root+'/openapi.json')).json();assert.ok(doc.paths['/api/v1/projects/{id}/discussion']);
 assert.equal((await fetch(root+'/projects/a/discussion/retry',{method:'POST',headers})).status,409);
});

const planInput=()=>({content:'## 问题\n需求\n## 范围\n三个任务\n## 方案\n实现\n## 验收条件\n通过',tasks:[
 {key:'a',title:'前置',goal:'前置目标',acceptance:'前置验收',template:'standalone-test',dependsOn:[]},
 {key:'b',title:'后置',goal:'后置目标',acceptance:'后置验收',template:'standalone-test',dependsOn:['a']},
 {key:'c',title:'独立',goal:'并行目标',acceptance:'独立验收',template:'standalone-test',dependsOn:[]},
]});

test('project plan submission waits for exact-version approval and creates the whole DAG once',async t=>{
 const h=harness(t,{model:async request=>{await request.execute('submit_project_plan',planInput());return '请审核'}});
 h.service.postProject('a','安排执行');await h.service.idle();
 assert.equal(h.store.listWorkItems().length,0);const plan=h.store.listProjectPlans('a')[0];assert.equal(plan.status,'pending');
 assert.throws(()=>h.store.decideProjectPlan('a',plan.id,2,'approved'),/版本已变化/);
 assert.throws(()=>h.store.decideProjectPlan('b',plan.id,1,'approved'),/不存在/);
 const approved=h.store.decideProjectPlan('a',plan.id,1,'approved');assert.equal(h.store.listWorkItems().length,3);
 assert.deepEqual(h.store.decideProjectPlan('a',plan.id,1,'approved').workItems,approved.workItems);assert.equal(h.store.listWorkItems().length,3);
 const stage=key=>h.store.listStageTasks(approved.workItems[key])[0];
 assert.equal(h.store.claimStage(stage('b').id,'core',1000),undefined);assert.match(h.store.dependencyReason(approved.workItems.b),/前置/);
 assert.ok(h.store.claimStage(stage('a').id,'core',1000));assert.ok(h.store.claimStage(stage('c').id,'core',1000));
 assert.equal(h.store.claimStage(stage('b').id,'core',1000),undefined);
 for(const current of h.store.listStageTasks(approved.workItems.a)) {if(current.status!=='claimed')h.store.claimStage(current.id,'core',1000);h.store.completeStage(current.id,'core','done')}
 assert.equal(h.store.getWorkItem(approved.workItems.a).status,'completed');assert.ok(h.store.claimStage(stage('b').id,'core',1000));
 assert.equal(h.store.getWorkItem(approved.workItems.b).projectPlanId,plan.id);
 for(const event of h.store.listEventsAfter(0))TaskEventSchema.parse(event);
});

test('invalid dependency graphs roll back the reply; replaced plans cannot be approved',async t=>{
 const h=harness(t);const bad=planInput();bad.tasks[0].dependsOn=['b'];
 const first=h.store.postProjectDiscussion('a','plan');
 assert.throws(()=>h.store.recordProjectDiscussionReply(first.id,{agentId:'pm',body:'bad',toolCalls:[],plan:bad}),/循环/);
 assert.equal(h.store.listProjectDiscussion('a').length,1);assert.equal(h.store.listProjectPlans('a').length,0);assert.equal(h.store.listWorkItems().length,0);
 h.store.recordProjectDiscussionReply(first.id,{agentId:'pm',body:'first',toolCalls:[],plan:planInput()});const old=h.store.listProjectPlans('a')[0];
 const second=h.store.postProjectDiscussion('a','revise');h.store.recordProjectDiscussionReply(second.id,{agentId:'pm',body:'new',toolCalls:[],plan:planInput()});
 assert.equal(h.store.getProjectPlan(old.id).status,'superseded');assert.throws(()=>h.store.decideProjectPlan('a',old.id,1,'approved'),/新版本取代/);
 const current=h.store.listProjectPlans('a')[1];h.store.decideProjectPlan('a',current.id,2,'changes_requested','缩小范围');
 assert.equal(h.store.listWorkItems().length,0);assert.equal(h.store.getProjectPlan(current.id).decisionNote,'缩小范围');
});

const makeSuggestion = title => ({title,goal:`完成${title}`,reason:'src/login.ts:12 缺少失败重试分支',acceptance:'模拟失败后可重新登录，测试通过'});

test('inspection is explicit, reads pinned code, stores suggestions only; selection is atomic, project-scoped and idempotent',async t=>{
 let mode='normal',firstCommit;
 const h=harness(t,{model:async request=>{
  const names=request.tools.map(tool=>tool.name);
  if(mode==='normal') { assert.ok(!names.includes('submit_inspection_suggestions')); await assert.rejects(request.execute('submit_inspection_suggestions',{suggestions:[makeSuggestion('修复')]}),/未知工具/); return '普通答复'; }
  assert.ok(!names.includes('submit_project_plan'));
  await assert.rejects(request.execute('submit_inspection_suggestions',{suggestions:[makeSuggestion('修复')]}),/先读取/);
  await request.execute('read_file',{path:'src/login.ts'});
  await request.execute('submit_inspection_suggestions',{suggestions:[makeSuggestion('重试'),makeSuggestion('测试')]});return '发现两条建议';
 }});
 h.service.postProject('a','普通讨论');await h.service.idle();assert.equal(h.store.listProjectSuggestions('a').length,0);
 mode='inspect';const message=h.service.inspectProject('a','登录失败恢复');await h.service.idle();
 assert.equal(h.store.listWorkItems().length,0);const suggestions=h.store.listProjectSuggestions('a');assert.equal(suggestions.length,2);
 assert.equal(h.store.getProjectDiscussionMessage(message.id).inspectionCommit,'fixture-sha');assert.equal(suggestions[0].commit,'fixture-sha');
 assert.throws(()=>h.store.decideProjectSuggestions('b',[suggestions[0].id],'accepted'),/不存在/);
 assert.throws(()=>h.store.decideProjectSuggestions('a',[suggestions[0].id,'missing'],'accepted'),/不存在/);assert.equal(h.store.listWorkItems().length,0);
 const accepted=h.store.decideProjectSuggestions('a',[suggestions[0].id],'accepted')[0];
 assert.equal(h.store.listWorkItems().length,1);assert.equal(h.store.getWorkItem(accepted.workItemId).template,'triage');
 assert.match(h.store.getWorkItem(accepted.workItemId).background,/fixture-sha/);
 assert.equal(h.store.decideProjectSuggestions('a',[accepted.id,accepted.id],'accepted')[0].workItemId,accepted.workItemId);assert.equal(h.store.listWorkItems().length,1);
 h.store.decideProjectSuggestions('a',[suggestions[1].id],'rejected');assert.equal(h.store.listWorkItems().length,1);
 const reopened=openDatabase(h.path).db;t.after(()=>reopened.close());assert.equal(new TaskStore(reopened).listProjectSuggestions('a')[0].status,'accepted');
 for(const event of h.store.listEventsAfter(0))TaskEventSchema.parse(event);
});

test('inspection retry retains its original commit and missing structured results are recoverable',async t=>{
 const refs=[];let attempt=0;
 const h=harness(t,{openRepo:async project=>{refs.push(project.baseRef);return {commit:project.baseRef??'pinned-first',read:async()=>'code',list:async()=>'a.ts',search:async()=>'a.ts:1:code'}},model:async request=>{
  if(attempt++===0)throw new Error('temporary');
  await request.execute('read_file',{path:'a.ts'});await request.execute('submit_inspection_suggestions',{suggestions:[]});return '无新增建议';
 }});
 const message=h.service.inspectProject('a','检查');await h.service.idle();assert.equal(h.store.getProjectDiscussionMessage(message.id).replyStatus,'failed');
 h.service.retryProject('a');await h.service.idle();assert.deepEqual(refs,[undefined,'pinned-first']);assert.equal(h.store.getProjectDiscussionMessage(message.id).replyStatus,'replied');assert.equal(h.store.listProjectSuggestions('a').length,0);
});

test('more than twenty dependency waits cannot starve independent work; failed predecessors expose a stoppable blocked item',async t=>{
 const h=harness(t);const parent=h.store.createWorkItem({projectId:'a',title:'parent',goal:'goal',template:'standalone-test'});
 for(let i=0;i<25;i++){const child=h.store.createWorkItem({projectId:'a',title:`child${i}`,goal:'goal',template:'standalone-test'});h.db.prepare('UPDATE work_items SET dependencies=? WHERE id=?').run(JSON.stringify([parent.id]),child.id);}
 const independent=h.store.createWorkItem({projectId:'a',title:'independent',goal:'goal',template:'standalone-test'});
 const first=h.store.listStageTasks(parent.id)[0];h.store.claimStage(first.id,'old',10000);
 h.store.refreshDependencyWaits('a');assert.equal(h.store.listReadyStages('a').length,26);
 assert.equal(h.store.claimNext('core',10000,'a').workItemId,independent.id);
 h.store.failStage(first.id,'old','parent failure');h.store.refreshDependencyWaits('a');
 const child=h.store.listWorkItems('a').find(item=>item.title==='child0'),stage=h.store.listStageTasks(child.id)[0];
 assert.equal(child.status,'needs_attention');assert.match(stage.attentionReason,/失败/);assert.match(h.store.retryBlockReason(stage),/前置/);
 assert.throws(()=>h.store.controlWorkItem(child.id,'retry',{stageId:stage.id,attempt:0},'admin'),/前置/);
 h.store.controlWorkItem(child.id,'stop',{stageId:stage.id,attempt:0},'admin');assert.ok(h.store.getWorkItem(child.id).stoppedAt);
});

test('scheduler runs independent work past dependency queue and approved plan context survives restart',async t=>{
 const h=harness(t);const admin=h.store.postProjectDiscussion('a','方案');h.store.recordProjectDiscussionReply(admin.id,{body:'请审核',plan:planInput()});
 const plan=h.store.listProjectPlans('a')[0],approved=h.store.decideProjectPlan('a',plan.id,1,'approved');
 const reopened=openDatabase(h.path).db;t.after(()=>reopened.close());const store=new TaskStore(reopened);
 const item=store.getWorkItem(approved.workItems.b),stage=store.listStageTasks(item.id)[0];
 const briefing=stageBriefing(store,item,stage).join('\n');assert.match(briefing,/前置目标/);assert.match(briefing,/后置验收/);assert.match(briefing,/前置：a/);
 assert.equal(store.claimStage(stage.id,'core',10000),undefined);
 const runs=[];const executor={run:async input=>{runs.push(input.workItem.id);return {needsAttention:'hold',output:'hold'}},inspectInterrupted:async()=>({kind:'unknown',reason:'hold'})};
 const agents=new AgentRegistry([{id:'tester',role:'test',capabilities:['test'],engine:'direct',provider:'anthropic',model:'m',maxConcurrency:2,skills:[],projects:['a']}],h.projects);
 const scheduler=new TaskScheduler(store,executor,h.projects,{agents,owner:'core',leaseMs:10000,pollIntervalMs:10000,globalConcurrency:2});
 await scheduler.tick();await new Promise(resolve=>setTimeout(resolve,10));await scheduler.stop();
 assert.ok(runs.includes(approved.workItems.a));assert.ok(runs.includes(approved.workItems.c));assert.ok(!runs.includes(approved.workItems.b));
});

test('project inspection and reviews HTTP require admin and validate project, selection and exact plan version',async t=>{
 const h=harness(t,{model:async request=>{if(request.tools.some(tool=>tool.name==='submit_inspection_suggestions')){await request.execute('read_file',{path:'a.ts'});await request.execute('submit_inspection_suggestions',{suggestions:[makeSuggestion('HTTP')]});}else await request.execute('submit_project_plan',planInput());return '请审核'}});
 const tokens=new AdminTokenStore(h.db),token=tokens.issue();const server=createTaskCenterServer({store:h.store,tokens,projects:h.projects,ledger:new UsageLedger(h.db),discussion:h.service});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()});
 const root=`http://127.0.0.1:${server.address().port}/api/v1`,headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
 const post=(path,body,auth=headers)=>fetch(root+path,{method:'POST',headers:auth,body:JSON.stringify(body)});
 assert.equal((await post('/projects/a/inspection',{scope:'检查'},{})).status,401);
 assert.equal((await post('/projects/no/inspection',{scope:'检查'})).status,404);
 assert.equal((await post('/projects/a/inspection',{scope:''})).status,400);
 assert.equal((await post('/projects/a/inspection',{scope:'检查'})).status,202);await h.service.idle();
 const suggestion=h.store.listProjectSuggestions('a')[0];assert.ok(suggestion,JSON.stringify(h.store.listProjectDiscussion('a')));assert.equal((await post('/projects/b/suggestions/decision',{ids:[suggestion.id],decision:'accepted'})).status,404);
 assert.equal((await post('/projects/a/suggestions/decision',{ids:[suggestion.id],decision:'accepted'})).status,200);
 h.service.postProject('a','安排');await h.service.idle();const plan=h.store.listProjectPlans('a')[0];
 assert.equal((await post(`/projects/a/plans/${plan.id}/decision`,{version:2,decision:'approved'})).status,409);
 assert.equal((await post(`/projects/a/plans/${plan.id}/decision`,{version:1,decision:'changes_requested'})).status,400);
 assert.equal((await fetch(root+'/project-reviews')).status,401);
 const reviews=await(await fetch(root+'/project-reviews',{headers})).json();assert.equal(reviews.plans.length,1);assert.equal(reviews.suggestions.length,0);
 const discussion=ProjectDiscussionSchema.parse(await(await fetch(root+'/projects/a/discussion',{headers})).json());assert.equal(discussion.suggestions[0].status,'accepted');
 const doc=await(await fetch(root+'/openapi.json')).json();assert.ok(doc.paths['/api/v1/projects/{id}/inspection']);assert.ok(doc.paths['/api/v1/projects/{id}/suggestions/decision']);
});

test('v19 migration backs up and preserves existing work-item discussion, artifacts and constraints',async t=>{
 const {MIGRATIONS}=await import('../src/task-center/db.ts');
 const dir=mkdtempSync(join(tmpdir(),'project-upgrade-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'old.db');
 const legacy=new DatabaseSync(path);for(const migration of MIGRATIONS.filter(m=>m.version<=19))legacy.exec(migration.sql);legacy.exec('PRAGMA user_version=19');
 // 旧库按 v19 的表结构写入工作项，不借用当前 TaskStore 的插入语句（它会写入之后版本新增的列）
 legacy.prepare("INSERT INTO work_items (id,project_id,template,title,goal,status,created_at,updated_at) VALUES ('old-item','a','product-analysis','旧需求','旧目标','pending','2026-01-01','2026-01-01')").run();
 // 讨论记录同样按 v19 的表结构直接写入：当前 TaskStore 的查询会用到之后版本才有的列（如 deleted_at）
 const item={id:'old-item'};
 legacy.prepare("INSERT INTO discussion_messages (id,project_id,work_item_id,seq,role,body,reply_status,created_at,updated_at) VALUES ('old-question','a','old-item',1,'admin','旧消息','replied','2026-01-01','2026-01-01')").run();
 legacy.prepare("INSERT INTO discussion_messages (id,project_id,work_item_id,seq,role,agent_id,body,tool_calls,created_at,updated_at) VALUES ('old-reply','a','old-item',2,'agent','pm','旧答复','[]','2026-01-01','2026-01-01')").run();
 legacy.close();
 const {db,backupPath}=openDatabase(path);t.after(()=>db.close());assert.ok(backupPath);
 const backup=new DatabaseSync(backupPath);assert.equal(backup.prepare('PRAGMA user_version').get().user_version,19);backup.close();
 const store=new TaskStore(db);assert.equal(store.getWorkItem(item.id).title,'旧需求');assert.equal(store.listDiscussion(item.id).length,2);assert.deepEqual(store.listProjectDiscussion('a'),[]);
 assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
 assert.throws(()=>db.prepare("INSERT INTO discussion_messages(id,project_id,seq,role,body,created_at,updated_at) VALUES('bad','a',3,'admin','body','now','now')").run(),/NOT NULL/);
});

test('project SDK replies go through the shared proxy ledger and are booked to the right project',async t=>{
 const {createServer}=await import('node:http');const {createModelProxyServer}=await import('../src/task-center/model-proxy.ts');
 let calls=0;const upstream=createServer(async(req,res)=>{for await(const chunk of req){}calls++;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'fixture-message',type:'message',role:'assistant',model:'m',stop_reason:'end_turn',content:[{type:'text',text:'回复完成'}],usage:{input_tokens:10,output_tokens:5}}));});
 await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));t.after(()=>{upstream.closeAllConnections();upstream.close()});
 const h=harness(t,{model:undefined});for(const project of h.projects)project.models={anthropic:{baseUrl:`http://127.0.0.1:${upstream.address().port}`,apiKeyEnv:'FIXTURE_KEY'}};
 const config={projects:h.projects,pricing:[{provider:'anthropic',model:'m',inputPerMTok:1,outputPerMTok:2}]};
 const ledger=new UsageLedger(h.db),proxy=createModelProxyServer({config,ledger,access:h.access,env:{FIXTURE_KEY:'fixture-only-not-real'}});
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));t.after(()=>{proxy.closeAllConnections();proxy.close()});
 const origin=`http://127.0.0.1:${proxy.address().port}`,agents=new AgentRegistry([{id:'pm',role:'产品',capabilities:['product'],engine:'direct',provider:'anthropic',model:'m',maxConcurrency:1,skills:[],projects:['a','b']}],h.projects);
 const service=new DiscussionService({store:h.store,projects:h.projects,agents,openRepo:async()=>{throw new Error('unused')},modelAccess:{registry:h.access,anthropicBaseUrl:origin+'/anthropic',openaiBaseUrl:origin+'/openai/v1'}});
 service.postProject('a','回复一次');await service.idle();assert.equal(h.store.listProjectDiscussion('a')[0].replyStatus,'replied');assert.equal(calls,1);
 assert.equal(ledger.summary('a').costUsd,0.00002);assert.equal(ledger.summary('a').recent[0].workItemId,undefined);assert.equal(ledger.summary('b').costUsd,0);
 service.postProject('b','另一个项目');await service.idle();assert.equal(calls,2);assert.equal(h.store.listProjectDiscussion('b')[0].replyStatus,'replied');assert.equal(ledger.summary('b').costUsd,0.00002);
});

test('inspection without a structured submission fails without silently creating tasks',async t=>{
 const h=harness(t,{model:async request=>{await request.execute('read_file',{path:'a.ts'});return '只有文字，没有结构化建议'}});
 const message=h.service.inspectProject('a','检查');await h.service.idle();
 assert.equal(h.store.getProjectDiscussionMessage(message.id).replyStatus,'failed');assert.match(h.store.getProjectDiscussionMessage(message.id).replyError,/未提交结构化建议/);
 assert.equal(h.store.listProjectSuggestions('a').length,0);assert.equal(h.store.listWorkItems().length,0);
});
