import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionDiagnosticsUi, diagnosticsRows, freshDiagnostics, invalidateDiagnostics, isCurrentDiagnostic, readConnectionForm } from '../desktop/src/connection-diagnostics.ts';
import { modelsForConnection, agentDraftForConnection } from '../desktop/src/local-setup.ts';
import { setupSheet } from '../desktop/src/ui/setup.ts';
const data={revision:'r',restartRequired:false,connections:[],agents:[],projects:[{id:'p',name:'演示',workspaceDir:'.',limitUsd:1,repository:null,issuesEnabled:false}],pricing:[]};
const formFixture=t=>{
 const Native=globalThis.FormData;globalThis.FormData=class {constructor(form){this.form=form}get(key){return this.form.values[key]??null}};t.after(()=>{globalThis.FormData=Native});
 const values={id:'relay',provider:'anthropic',baseUrl:'https://relay.test',apiKey:'fake-ui-key',headers:'{}',pricing:'[]',selectedModels:'["m"]',diagnosticProject:'p',modelSearch:'',manualModel:''};
 const list={innerHTML:''},status={textContent:''},buttons=[{disabled:false}],confirmation={checked:false},recovery={hidden:true},unblock={disabled:true};
 const form={values,dataset:{mode:'create',revision:'r'},isConnected:true,querySelector(selector){
   if(selector==='[data-diagnostic-list]')return list;if(selector==='[data-diagnostic-status]')return status;
   if(selector==='[name=confirmUnblock]')return confirmation;if(selector==='[data-diagnostic-recovery]')return recovery;if(selector==='[data-diagnostic-unblock]')return unblock;
   const name=/name=([^\]]+)/.exec(selector)?.[1];if(name)return {get value(){return values[name]??''},set value(v){values[name]=v}};
 },querySelectorAll(){return buttons}};return {values,form,list,status,buttons,confirmation,recovery,unblock};
};

test('catalog rendering escapes IDs and reports verified, failed, unpriced and manual selection',()=>{
 const rows=diagnosticsRows(['<x>','priced','failed'],['<x>'],new Set(['priced']),[{model:'failed',ok:false,message:'<denied>',latencyMs:2,costUsd:0}]);
 assert.match(rows,/&lt;x&gt;/);assert.match(rows,/缺少单价/);assert.match(rows,/未测试/);assert.match(rows,/未通过/);assert.match(rows,/&lt;denied&gt;/);assert.doesNotMatch(rows,/<x>/);
 assert.doesNotMatch(diagnosticsRows(['a','b'],[],new Set(),[],'b'),/value="a"/);
});

test('changing input invalidates results and late response cannot restore them',async t=>{
 const {form,values,list,status}=formFixture(t);let finish;const client={connectionDiagnostics:async()=>new Promise(resolve=>{finish=resolve})};
 const ui=new ConnectionDiagnosticsUi(client,()=>[]);const pending=ui.run(form,'models');
 values.baseUrl='https://new.test';ui.changed(form,{name:'baseUrl',matches:()=>false});
 finish({ok:true,message:'old result',latencyMs:2,models:['old-model']});await pending;
 assert.doesNotMatch(list.innerHTML,/old-model/);assert.equal(status.textContent,'旧请求已取消，请重新检测。');
 const state=freshDiagnostics();const generation=state.generation;invalidateDiagnostics(state);assert.equal(isCurrentDiagnostic(state,generation),false);
});

test('probe requests use explicit project and transient key; selection edits invalidate old results',async t=>{
 const {form,values,list,status}=formFixture(t);const calls=[];
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async input=>{calls.push(input);return {ok:true,message:'done',latencyMs:3,results:[{model:'m',ok:true,message:'正常',latencyMs:3,costUsd:0.0001}]}}},()=>[{provider:'anthropic',model:'m'}]);
 await ui.run(form,'probe');assert.equal(calls[0].projectId,'p');assert.deepEqual(calls[0].models,['m']);assert.equal(calls[0].apiKey,'fake-ui-key');assert.equal(calls[0].kind,undefined);assert.match(list.innerHTML,/已验证/);
 ui.changed(form,{name:'diagnosticProject',matches:()=>false});assert.doesNotMatch(list.innerHTML,/已验证/);
 values.manualModel='extra';ui.addModel(form);assert.deepEqual(JSON.parse(values.selectedModels),['m','extra']);assert.equal(values.manualModel,'');
 values.apiKey='';const request=readConnectionForm(form);assert.equal(request.apiKey,undefined);
 values.newPriceModel='extra';values.newPriceInput='1';values.newPriceOutput='2';values.newPriceCacheWrite='3';
 assert.equal(readConnectionForm(form).connection.pricing[0].cacheWritePerMTok,3);
 assert.doesNotMatch(status.textContent,/fake-ui-key/);
});

test('new provider diagnostics do not require or send an internal ID', async t => {
 const {form,values}=formFixture(t); delete values.id; values.name='我的供应商'; let request;
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async input=>{request=input;return {ok:true,message:'ok',latencyMs:1,models:[]}}},()=>[]);
 await ui.run(form,'models');
 assert.equal(request.connection.name,'我的供应商'); assert.equal(request.connection.id,undefined);
 const html=setupSheet('connection',data);
 assert.match(html,/供应商名称/); assert.doesNotMatch(html,/name="id"/);
});

test('catalog selection stops at 500 models without discarding existing choices', t => {
 const {form,values,status}=formFixture(t);const selected=Array.from({length:500},(_,index)=>`m${index}`);
 values.selectedModels=JSON.stringify(selected);const target={name:'',value:'new-model',checked:true,matches:()=>true};
 const ui=new ConnectionDiagnosticsUi({},()=>[]);ui.changed(form,target);
 assert.equal(target.checked,false);assert.deepEqual(JSON.parse(values.selectedModels),selected);assert.match(status.textContent,/最多选择 500/);
});

test('selected model catalog is independent of pricing and guides Agent choices without changing legacy connections',()=>{
 const connection={id:'c',provider:'anthropic',apiKeyEnv:'KEY',models:['chosen','unpriced'],pricing:[{model:'chosen',inputPerMTok:1,outputPerMTok:2}],headers:{},keyConfigured:true,keySource:'managed'};
 const snapshot={...data,connections:[connection],pricing:[{provider:'anthropic',model:'other',inputPerMTok:1,outputPerMTok:2}]};
 assert.deepEqual(modelsForConnection(snapshot,'anthropic','c'),['chosen']);assert.equal(agentDraftForConnection(snapshot,'c').agent.model,'chosen');
 assert.deepEqual(modelsForConnection({...snapshot,connections:[{...connection,models:undefined}]},'anthropic','c'),['other','chosen']);
 const html=setupSheet('connection',snapshot,'c');assert.match(html,/data-diagnostic-action="check"/);assert.match(html,/data-diagnostic-action="models"/);assert.match(html,/data-diagnostic-action="probe"/);assert.match(html,/缺少单价/);assert.match(html,/可能计费/);assert.match(html,/value="p"/);
});


test('editing an in-flight probe cancels it and cannot issue another paid request until it settles', async t=>{
 const {form,values,status,buttons}=formFixture(t);let calls=0;let signal;let finish;
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async(_input,abort)=>{calls++;signal=abort;return new Promise(resolve=>{finish=resolve})}},()=>[]);
 const pending=ui.run(form,'probe');values.baseUrl='https://other.test';ui.changed(form,{name:'baseUrl',matches:()=>false});
 assert.equal(signal.aborted,true);assert.equal(buttons[0].disabled,true);
 await ui.run(form,'probe');assert.equal(calls,1);
 finish({ok:true,message:'old',latencyMs:1,results:[{model:'m',ok:true,message:'OK',latencyMs:1}]});await pending;
 assert.equal(buttons[0].disabled,false);assert.match(status.textContent,/旧请求已取消/);assert.match(status.textContent,/可能已产生费用/);
});

test('successful probe state survives save redraw and guides the next Agent model', async t=>{
 const {form,values,list}=formFixture(t);values.selectedModels='["bad","good"]';
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async()=>({ok:false,message:'partial',latencyMs:1,results:[{model:'bad',kind:'protocol',ok:false,message:'fail',latencyMs:1},{model:'good',kind:'ok',ok:true,message:'OK',latencyMs:1}]})},()=>[]);
 await ui.run(form,'probe');assert.equal(ui.preferredModel(form),'good');assert.equal(ui.hasProbeResults(form),true);
 const next={...form,values:{...values},querySelector:form.querySelector};ui.afterSave(form,next);assert.match(list.innerHTML,/已验证/);assert.equal(ui.preferredModel(next),'good');
});

test('leaving a form cancels the active probe and drops its late result', async t=>{
 const {form,list}=formFixture(t);let signal;let finish;
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async(_input,abort)=>{signal=abort;return new Promise(resolve=>{finish=resolve})}},()=>[]);
 const pending=ui.run(form,'probe');form.isConnected=false;ui.cancelAll();assert.equal(signal.aborted,true);
 finish({ok:true,message:'late',latencyMs:1,results:[{model:'m',ok:true,message:'OK',latencyMs:1}]});await pending;
 assert.equal(ui.hasProbeResults(form),false);assert.doesNotMatch(list.innerHTML,/已验证/);
});

test('unblock requires explicit confirmation, restores only the selected project/provider and never auto-probes',async t=>{
 const {form,status,list,confirmation,recovery,unblock}=formFixture(t);let unblocks=0;let probes=0;
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async()=>{probes++;return {ok:false,message:'paused',latencyMs:1,results:[{model:'m',ok:false,kind:'unmeterable',message:'缺少用量',latencyMs:1}]}},unblockModels:async(project,provider)=>{assert.equal(project,'p');assert.equal(provider,'anthropic');unblocks++}},()=>[]);
 await ui.run(form,'probe');assert.match(list.innerHTML,/未通过/);
 assert.equal(recovery.hidden,false);assert.equal(unblock.disabled,true);await ui.unblock(form);assert.equal(unblocks,0);
 confirmation.checked=true;ui.changed(form,{name:'confirmUnblock'});assert.equal(unblock.disabled,false);await ui.unblock(form);
 assert.equal(unblocks,1);assert.equal(probes,1);assert.equal(ui.hasProbeResults(form),false);assert.match(status.textContent,/已解除暂停/);assert.equal(recovery.hidden,true);assert.equal(confirmation.checked,false);
});

test('editing during save cannot re-enable submit or launch a diagnostic with a stale revision',async t=>{
 const {form,buttons}=formFixture(t);let calls=0;
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async()=>{calls++}},()=>[]);
 form.dataset.saving='true';ui.changed(form,{name:'baseUrl',matches:()=>false});assert.equal(buttons[0].disabled,true);
 await ui.run(form,'probe');assert.equal(calls,0);
});

test('probe result explains cache charges and distinguishes actual fee from reservation',()=>{
 const html=diagnosticsRows(['m'],['m'],new Set(['m']),[{model:'m',ok:false,kind:'budget',message:'实费超出预留，已停止本批',latencyMs:2705,costUsd:0.034596,reservedUsd:0.000296,reservationExceeded:true,metering:'metered',usage:{inputTokens:4,outputTokens:4,cacheReadTokens:0,cacheWriteTokens:8637}}]);
 assert.match(html,/费用 \$0\.034596/);assert.match(html,/预留 \$0\.000296/);assert.match(html,/缓存写 8637/);assert.match(html,/缓存读 0/);assert.match(html,/按上游用量计费/);assert.match(html,/未通过/);
});

test('reservation overrun shows recovery immediately and requires confirmation without auto-probing',async t=>{
 const {form,confirmation,recovery,unblock,status}=formFixture(t);let probes=0,unblocks=0;
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async()=>{probes++;return {ok:false,message:'超额后暂停',latencyMs:1,
   results:[{model:'m',ok:false,kind:'budget',reservationExceeded:true,message:'超出预留',latencyMs:1}]}},
   unblockModels:async()=>{unblocks++}},()=>[]);
 await ui.run(form,'probe');assert.equal(recovery.hidden,false);assert.equal(unblock.disabled,true);
 await ui.unblock(form);assert.equal(unblocks,0);
 confirmation.checked=true;ui.changed(form,{name:'confirmUnblock'});await ui.unblock(form);
 assert.equal(unblocks,1);assert.equal(probes,1);assert.equal(recovery.hidden,true);assert.match(status.textContent,/手动重新测试/);
});

test('refresh preserves selected models and marks only those absent from a successful catalog', async t => {
 const {form,values,list}=formFixture(t); values.selectedModels='["m","manual"]'; let count=0;
 const ui=new ConnectionDiagnosticsUi({connectionDiagnostics:async()=>{count++; return count===1 ? {ok:true,message:'ok',latencyMs:1,models:['m','new']} : {ok:false,message:'failed',latencyMs:1}}},()=>[]);
 await ui.run(form,'models'); assert.deepEqual(JSON.parse(values.selectedModels),['m','manual']);
 assert.match(list.innerHTML,/manual<small>[^<]*本次列表未返回/); assert.match(list.innerHTML,/value="new"(?! checked)/);
 await ui.run(form,'models'); assert.match(list.innerHTML,/manual<small>[^<]*本次列表未返回/); assert.match(list.innerHTML,/value="new"/);
 ui.changed(form,{name:'baseUrl',matches:()=>false}); assert.doesNotMatch(list.innerHTML,/本次列表未返回/);
});

test('imported models are visibly preselected and disabled legacy providers are labeled',()=>{
 const draft={connection:{id:'local',provider:'anthropic'},agent:{id:'coder',role:'程序员',capabilities:['develop'],engine:'claude-code',provider:'anthropic',model:'main',smallModel:'small'},notes:[]};
 const html=setupSheet('connection',data,undefined,draft);
 assert.match(html,/value="main" checked/); assert.match(html,/value="small" checked/); assert.match(html,/data-setup-edit-fields/);
 const c={id:'c',provider:'anthropic',apiKeyEnv:'KEY',pricing:[],headers:{},enabled:false,keyConfigured:true,keySource:'managed'};
 const agent={...draft.agent,connectionId:'c'}; const snapshot={...data,connections:[c],agents:[agent]};
 assert.match(setupSheet('agent',snapshot,'coder'),/已停用/);
});
