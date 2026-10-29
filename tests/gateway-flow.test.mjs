import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTaskCenterConfig, loadTaskCenterConfig, modelEnvironment } from '../src/task-center/config.ts';
import { SetupService, SetupChangeSchema } from '../src/task-center/setup.ts';
import { ConnectionDiagnostics } from '../src/task-center/connection-diagnostics.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { ModelAccessRegistry, createModelProxyServer } from '../src/task-center/model-proxy.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';

test('draft catalog to saved shared provider, scheduled stages and attributed settlements', async t => {
 const dir=mkdtempSync(join(tmpdir(),'gateway-flow-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'config.json'); const source={dataDir:join(dir,'data'),projects:[{id:'p',name:'P',workspaceDir:dir,budget:{limitUsd:1},models:{}}],agents:[],connections:[],pricing:[
   {provider:'anthropic',model:'main',inputPerMTok:2,outputPerMTok:5}, {provider:'anthropic',model:'report',inputPerMTok:4,outputPerMTok:10}]};
 writeFileSync(path,JSON.stringify(source)); const active=parseTaskCenterConfig(source,process.cwd());
 const setup=new SetupService(path,active,'disabled',{}); const db=openDatabase(join(dir,'db')).db; t.after(()=>db.close());
 const ledger=new BudgetLedger(db,active); let catalogCalls=0;
 const diagnostics=new ConnectionDiagnostics({setup,ledger,config:active,fetchImpl:async(_url,init)=>{catalogCalls++;assert.equal(init.method,'GET');return new Response(JSON.stringify({data:[{id:'main'},{id:'report'},{id:'unpriced'}]}),{status:200})}});
 const draft={mode:'create',revision:setup.view().revision,connection:{name:'Shared',provider:'anthropic',baseUrl:'https://relay.example'},apiKey:'fake-test-key'};
 const catalog=await diagnostics.run({...draft,action:'models'}); assert.deepEqual(catalog.models,['main','report','unpriced']);
 assert.equal(setup.view().connections.length,0); assert.equal(catalogCalls,1); assert.equal(ledger.summary('p').recent.length,0);
 const saved=setup.save(SetupChangeSchema.parse({...draft,kind:'connection',idempotencyKey:'5b0c4977-d184-4e4c-a4a0-414d71375373',connection:{...draft.connection,enabledModels:['main','report','unpriced']}}));
 const connectionId=saved.createdConnectionId;
 for (const [id,model,capability] of [['tester','main','test'],['reporter','report','report']]) setup.save(SetupChangeSchema.parse({kind:'agent',mode:'create',revision:setup.view().revision,catalogSelection:true,
   agent:{id,role:id,engine:'direct',provider:'anthropic',model,connectionId,capabilities:[capability]}}));
 const config=await loadTaskCenterConfig(path); const env=modelEnvironment(config,{}); const agents=new AgentRegistry(config.agents,config.projects,config.connections,env,config.pricing);
 assert.match(agents.connectionUnavailable({...config.agents[0],model:'unpriced'}),/单价/);
 assert.match(agents.connectionUnavailable({...config.agents[0],model:'not-enabled'}),/未启用/);
 const registry=new ModelAccessRegistry(), calls=[]; const actualLedger=new BudgetLedger(db,config);
 const proxy=createModelProxyServer({config,ledger:actualLedger,access:registry,env,fetchImpl:async(url,init)=>{calls.push({url,body:JSON.parse(Buffer.from(init.body).toString())});return new Response(JSON.stringify({content:[],usage:{input_tokens:10,output_tokens:5}}),{headers:{'content-type':'application/json'}})}});
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve)); t.after(()=>{proxy.closeAllConnections();proxy.close()});
 const origin=`http://127.0.0.1:${proxy.address().port}`; const executions=[];
 const executor={run:async({workItem,stage,agent,modelAccess})=>{
   executions.push({workItem:workItem.id,stage:stage.id,agent:agent.id,attempt:stage.attempts});
   const request=model=>fetch(`${origin}/anthropic/v1/messages`,{method:'POST',headers:{'x-api-key':modelAccess.token,'content-type':'application/json'},body:JSON.stringify({model,max_tokens:10,messages:[]})});
   assert.equal((await request('not-enabled')).status,403); assert.equal((await request('unpriced')).status,403);
   assert.equal((await request(agent.model)).status,200); return {output:'ok'};
 },inspectInterrupted:async()=>({kind:'restart'})};
 const store=new TaskStore(db); const scheduler=new TaskScheduler(store,executor,config.projects,{owner:'test',agents,leaseMs:90000,pollIntervalMs:10,modelAccess:{registry,anthropicBaseUrl:`${origin}/anthropic`,openaiBaseUrl:`${origin}/openai/v1`}});t.after(()=>scheduler.stop());
 const item=store.createWorkItem({projectId:'p',template:'standalone-test',title:'test',goal:'verify'}); await scheduler.runUntilIdle();
 assert.deepEqual(executions.map(e=>e.agent),['tester','reporter']); assert.deepEqual(calls.map(c=>c.body.model),['main','report']);
 const usage=actualLedger.summary('p').recent; assert.equal(usage.length,2); assert.equal(actualLedger.summary('p').spentUsd,0.000135);
 for(const execution of executions) { const row=usage.find(row=>row.stageId===execution.stage); assert.equal(row.projectId,'p');assert.equal(row.workItemId,item.id);assert.equal(row.connectionId,connectionId);assert.equal(row.attempt,execution.attempt); }
});

test('blocked Claude stage retries specifically on Codex and settles through its provider', async t => {
 const dir=mkdtempSync(join(tmpdir(),'gateway-retry-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const db=openDatabase(join(dir,'db')).db;t.after(()=>db.close());
 const config=parseTaskCenterConfig({dataDir:join(dir,'data'),projects:[{id:'p',name:'P',workspaceDir:dir,budget:{limitUsd:1},models:{}}],
   connections:[{id:'claude',provider:'anthropic',apiKeyEnv:'A_KEY',enabledModels:['claude']},{id:'codex',provider:'openai',baseUrl:'https://relay.example/v1',apiKeyEnv:'O_KEY',enabledModels:['gpt']}],
   agents:[{id:'old',role:'Claude',capabilities:['product'],engine:'claude-code',provider:'anthropic',model:'claude',connectionId:'claude'},
     {id:'new',role:'Codex',capabilities:['product'],engine:'codex',provider:'openai',model:'gpt',connectionId:'codex'}],
   pricing:[{provider:'anthropic',model:'claude',inputPerMTok:1,outputPerMTok:2},{provider:'openai',model:'gpt',inputPerMTok:2,outputPerMTok:8}]},process.cwd());
 const env={A_KEY:'fake-a',O_KEY:'fake-o'};const store=new TaskStore(db), ledger=new BudgetLedger(db,config),access=new ModelAccessRegistry();let calls=0;
 const proxy=createModelProxyServer({config,ledger,access,env,fetchImpl:async(url,init)=>{calls++;assert.equal(url,'https://relay.example/v1/responses');assert.equal(init.headers.get('authorization'),'Bearer fake-o');
   return new Response(JSON.stringify({output:[],usage:{input_tokens:10,output_tokens:5}}),{headers:{'content-type':'application/json'}})}});
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));t.after(()=>{proxy.closeAllConnections();proxy.close()});
 const origin=`http://127.0.0.1:${proxy.address().port}`;const agents=new AgentRegistry(config.agents,config.projects,config.connections,env,config.pricing);
 const scheduler=new TaskScheduler(store,{run:async({agent,modelAccess})=>{assert.equal(agent.id,'new');const res=await fetch(`${origin}/openai/v1/responses`,{method:'POST',headers:{authorization:`Bearer ${modelAccess.token}`,'content-type':'application/json'},body:JSON.stringify({model:'gpt',max_output_tokens:10,input:'test'})});assert.equal(res.status,200);return {output:'ok'}},inspectInterrupted:async()=>({kind:'restart'})},config.projects,
   {owner:'test',agents,leaseMs:90000,pollIntervalMs:10,modelAccess:{registry:access,anthropicBaseUrl:`${origin}/anthropic`,openaiBaseUrl:`${origin}/openai/v1`}});t.after(()=>scheduler.stop());
 const item=store.createWorkItem({projectId:'p',template:'product-analysis',title:'retry',goal:'recover'});const stage=store.listStageTasks(item.id)[0];
 store.claimStage(stage.id,'old-core',90000,'old');store.markNeedsAttention(stage.id,'old-core','Claude blocked');
 await scheduler.controlWorkItem(item.id,'retry',{stageId:stage.id,attempt:1,agentId:'new'},'admin');await scheduler.runUntilIdle();
 assert.equal(calls,1);assert.equal(store.getStageTask(stage.id).attempts,2);
 const [usage]=ledger.summary('p').recent;assert.equal(usage.connectionId,'codex');assert.equal(usage.attempt,2);assert.equal(usage.workItemId,item.id);assert.equal(usage.stageId,stage.id);assert.equal(usage.costUsd,0.00006);
 const event=store.listWorkItemEvents(item.id).find(e=>e.type==='work_item.controlled');assert.equal(event.payload.newAgentId,'new');
});

test('disabled provider blocks new work but reattached attempt retains its route; re-enabling does not retry paused work', async t => {
 const dir=mkdtempSync(join(tmpdir(),'gateway-disable-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const db=openDatabase(join(dir,'db')).db;t.after(()=>db.close());
 const source={dataDir:join(dir,'data'),projects:[{id:'p',name:'P',workspaceDir:dir,maxConcurrency:2,budget:{limitUsd:1},models:{}}],
   connections:[{id:'relay',provider:'anthropic',baseUrl:'https://relay.example',apiKeyEnv:'KEY',enabledModels:['main','small']}],
   agents:[{id:'agent',role:'Worker',capabilities:['product'],engine:'claude-code',provider:'anthropic',model:'main',smallModel:'small',connectionId:'relay'}],
   pricing:['main','small'].map(model=>({provider:'anthropic',model,inputPerMTok:2,outputPerMTok:5}))};
 const original=parseTaskCenterConfig(source,process.cwd());const env={KEY:'fake-key'};
 const oldAgents=new AgentRegistry(original.agents,original.projects,original.connections,env,original.pricing);
 const oldRoute=oldAgents.connectionFor(original.agents[0]);
 const disabled=parseTaskCenterConfig({...source,connections:[{...source.connections[0],enabled:false}]},process.cwd());
 const disabledAgents=new AgentRegistry(disabled.agents,disabled.projects,disabled.connections,env,disabled.pricing);
 const store=new TaskStore(db),ledger=new BudgetLedger(db,disabled),access=new ModelAccessRegistry();let upstream=0,reattached=0,runs=0;
 const proxy=createModelProxyServer({config:disabled,ledger,access,env,fetchImpl:async()=>{upstream++;return new Response(JSON.stringify({content:[],usage:{input_tokens:10,output_tokens:5}}),{headers:{'content-type':'application/json'}})}});
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));t.after(()=>{proxy.closeAllConnections();proxy.close()});const origin=`http://127.0.0.1:${proxy.address().port}`;
 const call=token=>fetch(`${origin}/anthropic/v1/messages`,{method:'POST',headers:{'x-api-key':token,'content-type':'application/json'},body:JSON.stringify({model:'main',max_tokens:10,messages:[]})});
 const executor={run:async()=>{runs++;return {output:'ok'}},inspectInterrupted:async()=>({kind:'reattach'}),previousModelAccess:async()=>({token:'saved-token',connection:oldRoute}),
   reattach:async({modelAccess})=>{reattached++;assert.equal((await call(modelAccess.token)).status,200);return {output:'ok'}}};
 const old=store.createWorkItem({projectId:'p',template:'product-analysis',title:'old',goal:'g'});const oldStage=store.listStageTasks(old.id)[0];store.claimStage(oldStage.id,'old-core',90000,'agent');
 const waiting=store.createWorkItem({projectId:'p',template:'product-analysis',title:'waiting',goal:'g'});const waitingStage=store.listStageTasks(waiting.id)[0];
 const scheduler=new TaskScheduler(store,executor,disabled.projects,{owner:'new-core',agents:disabledAgents,leaseMs:90000,pollIntervalMs:10,modelAccess:{registry:access,anthropicBaseUrl:`${origin}/anthropic`,openaiBaseUrl:`${origin}/openai/v1`}});
 await scheduler.runUntilIdle();await scheduler.stop();assert.equal(reattached,1);assert.equal(upstream,1);assert.equal(runs,0);
 assert.equal(store.getStageTask(oldStage.id).attempts,1);assert.match(store.getStageTask(waitingStage.id).waitingReason,/停用/);
 const denied=access.issue({projectId:'p',connection:disabledAgents.connectionFor(disabled.agents[0])});assert.equal((await call(denied)).status,403);assert.equal(upstream,1);
 const paused=store.createWorkItem({projectId:'p',template:'product-analysis',title:'paused',goal:'g'});const pausedStage=store.listStageTasks(paused.id)[0];
 store.claimStage(pausedStage.id,'old-core',90000,'agent');store.markNeedsAttention(pausedStage.id,'old-core','需手动恢复');
 const resumed=new TaskScheduler(store,executor,original.projects,{owner:'restored-core',agents:oldAgents,leaseMs:90000,pollIntervalMs:10});
 await resumed.runUntilIdle();assert.equal(runs,1,'ready work becomes eligible');assert.equal(store.getStageTask(pausedStage.id).status,'needs_attention');assert.equal(store.getStageTask(pausedStage.id).attempts,1);
 await resumed.controlWorkItem(paused.id,'retry',{stageId:pausedStage.id,attempt:1},'admin');await resumed.runUntilIdle();await resumed.stop();
 assert.equal(runs,2);assert.equal(store.getStageTask(pausedStage.id).attempts,2);
});
