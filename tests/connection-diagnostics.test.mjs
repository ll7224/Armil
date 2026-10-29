import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTaskCenterConfig, loadTaskCenterConfig } from '../src/task-center/config.ts';
import { SetupService, SetupChangeSchema } from '../src/task-center/setup.ts';
import { ConnectionDiagnostics, ConnectionDiagnosticsSchema } from '../src/task-center/connection-diagnostics.ts';
import { ConnectionDiagnosticsResultSchema } from '../src/task-center/api-contract.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { createServer } from 'node:http';
import { costMicros } from '../src/task-center/model-usage.ts';

const KEY = 'fake-probe-secret';
const usage = { input_tokens: 4, output_tokens: 2 };
const modelResponse = (provider, extra = {}) => provider === 'anthropic'
  ? { type:'message', content:[{type:'text',text:'OK'}], usage, ...extra }
  : { object:'response', status:'completed', output:[{type:'message',content:[{type:'output_text',text:'OK'}]}], usage, ...extra };
const json = (body, status = 200) => new Response(JSON.stringify(body), {status,headers:{'content-type':'application/json'}});
function harness(t, { provider = 'anthropic', limit = 1, globalLimit = limit, extraProjects = [], fetchImpl = async () => json({data:[{id:'m'}]}), timeoutMs } = {}) {
  const dir=mkdtempSync(join(tmpdir(),'connection-probe-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source={dataDir:join(dir,'data'),projects:[{id:'p',name:'p',workspaceDir:dir,budget:{limitUsd:limit}}, ...extraProjects],
    pricing:[{provider,model:'m',inputPerMTok:1,outputPerMTok:2}]};
  const path=join(dir,'config.json'); writeFileSync(path,JSON.stringify(source));
  const config=parseTaskCenterConfig(source,process.cwd()); const {db}=openDatabase(join(dir,'db'));t.after(()=>db.close());
  const setup=new SetupService(path,config,'disabled',{ENV_KEY:KEY}); const ledger=new UsageLedger(db);
  const service=new ConnectionDiagnostics({setup,config,ledger,fetchImpl,timeoutMs});
  const draft = overrides => ConnectionDiagnosticsSchema.parse({revision:setup.view().revision,mode:'create',connection:{id:'relay',provider,apiKeyEnv:'ENV_KEY',baseUrl:provider==='anthropic'?'https://relay.test':'https://relay.test/v1'},action:'models',...overrides});
  return {dir,path,config,setup,ledger,db,service,draft};
}

test('catalog uses draft auth, bounded pagination and never stores or returns Key; check is not inference', async t=>{
  const calls=[]; const h=harness(t,{fetchImpl:async(url,init)=>{calls.push({url,init});return json(calls.length===1?{data:[{id:'m'}, {id:KEY}],has_more:true,last_id:'m'}:{data:[{id:'n'}],has_more:false});}});
  const result=await h.service.run(h.draft());
  assert.deepEqual(result.models,['m','n']); assert.equal(result.ok,true); assert.equal(calls.length,2);
  assert.equal(calls[0].init.headers['x-api-key'],KEY);assert.equal(calls[0].init.redirect,'error');assert.match(calls[1].url,/after_id=m/);
  assert.ok(!JSON.stringify(result).includes(KEY));assert.equal(h.ledger.summary('p').recent.length,0);
  assert.equal(existsSync(join(h.config.dataDir,'desktop-setup.json')),false);
  const check=await h.service.run(h.draft({action:'check'}));assert.equal(check.ok,true);assert.equal(check.models,undefined);
  ConnectionDiagnosticsResultSchema.parse(check);
});

test('unsupported list is distinct from bad auth, rate limiting, malformed data and network failure', async t=>{
  for (const [status,kind] of [[404,'unsupported'],[401,'auth'],[429,'rate_limit']]) {
    const h=harness(t,{fetchImpl:async()=>json({error:KEY},status)});
    const result=await h.service.run(h.draft());assert.equal(result.kind,kind);assert.ok(!JSON.stringify(result).includes(KEY));
  }
  const h=harness(t,{fetchImpl:async()=>{throw new Error(`private ${KEY}`);}});
  assert.equal((await h.service.run(h.draft())).kind,'network');
  const bad=harness(t,{fetchImpl:async()=>json({message:KEY})});assert.equal((await bad.service.run(bad.draft())).kind,'protocol');
});

test('both native protocols test from draft, settle the selected project and do not save it', async t=>{
  for (const provider of ['anthropic','openai']) {
    const h=harness(t,{provider,fetchImpl:async(url,init)=>{
      assert.equal(init.method,'POST');assert.equal(init.redirect,'error');assert.equal(init.headers[provider==='anthropic'?'x-api-key':'authorization'],provider==='anthropic'?KEY:`Bearer ${KEY}`);
      assert.equal(url,provider==='anthropic'?'https://relay.test/v1/messages':'https://relay.test/v1/responses');assert.equal(JSON.parse(init.body).model,'m');
      return json(modelResponse(provider));
    }});
    const result=await h.service.run(h.draft({action:'probe',projectId:'p',models:['m']}));
    assert.equal(result.ok,true);assert.equal(result.results[0].costUsd,0.000008);assert.equal(result.results[0].usage.outputTokens,2);
    assert.equal(h.ledger.summary('p').costUsd,0.000008);
    assert.equal(h.ledger.summary('p').recent[0].projectId,'p');assert.equal(existsSync(join(h.config.dataDir,'desktop-setup.json')),false);
    ConnectionDiagnosticsResultSchema.parse(result);
  }
});

test('new anonymous provider cannot incur a diagnostic charge before it has a stable identity', async t=>{
  let calls=0;const h=harness(t,{fetchImpl:async()=>{calls++;return json(modelResponse('anthropic'))}});
  const draft=h.draft({connection:{provider:'anthropic',name:'新供应商',apiKeyEnv:'ENV_KEY'},action:'probe',projectId:'p',models:['m']});
  await assert.rejects(h.service.run(draft),/先保存供应商/);
  assert.equal(calls,0);assert.equal(h.ledger.summary('p').recent.length,0);
});

test('missing usage is marked with unknown cost and never blocks later models; invalid protocol is not a pass', async t=>{
  let calls=0; const h=harness(t,{fetchImpl:async()=>{calls++;return json(modelResponse('anthropic',{usage:undefined}));}});
  const result=await h.service.run(h.draft({action:'probe',projectId:'p',models:['m','other']}));
  assert.equal(result.results[0].metering,'unmeterable');assert.equal(result.results[0].costUsd,undefined);assert.match(result.results[0].message,/缺少用量/);
  assert.equal(result.results[1].ok,true);assert.equal(calls,2);assert.equal(h.ledger.summary('p').unpriced.calls,2);
  const invalid=harness(t,{fetchImpl:async()=>json({usage})});assert.equal((await invalid.service.run(invalid.draft({action:'probe',projectId:'p',models:['m']}))).results[0].kind,'protocol');
});

test('timeouts are recorded as interrupted calls and concurrent same-project probes are rejected', async t=>{
  const h=harness(t,{timeoutMs:10,fetchImpl:async(_url,init)=>{await new Promise((_r,reject)=>init.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));}});
  const keepAlive=setInterval(()=>{},50);t.after(()=>clearInterval(keepAlive));
  const pending=h.service.run(h.draft({action:'probe',projectId:'p',models:['m']}));
  await assert.rejects(h.service.run(h.draft({action:'probe',projectId:'p',models:['m']})),error=>error.status===409);
  const result=await pending;assert.equal(result.results[0].kind,'timeout');assert.equal(result.results[0].metering,'estimated');
  assert.equal(h.ledger.summary('p').recent.length,1);assert.equal(h.ledger.summary('p').recent[0].costUsd,null,'no usage arrived, so the cost is unknown');
});

test('stored keys resolve without returning them; changed destination requires explicit credential choice and stale draft fails', async t=>{
  const h=harness(t);const saved=h.setup.save(SetupChangeSchema.parse({kind:'connection',mode:'create',revision:h.setup.view().revision,connection:h.draft().connection,apiKey:KEY}));
  const edit={revision:saved.revision,mode:'edit',expectedId:'relay',connection:{id:'relay',provider:'anthropic'},action:'check'};
  assert.equal((await h.service.run(ConnectionDiagnosticsSchema.parse(edit))).ok,true);
  await assert.rejects(h.service.run(ConnectionDiagnosticsSchema.parse({...edit,connection:{...edit.connection,baseUrl:'https://another.test'}})),/重新填写 Key/);
  await assert.rejects(h.service.run(h.draft({revision:'stale'})),error=>error.status===409);
  assert.ok(!JSON.stringify(h.setup.view()).includes(KEY));
  await h.service.run(ConnectionDiagnosticsSchema.parse({...edit,action:'probe',projectId:'p',models:['m']}));
  assert.equal(h.ledger.summary('p').recent[0].connectionId,'relay');
});

test('selected models survive saved setup and core reload; prior single-model Agent contract stays valid', async t=>{
  const h=harness(t);const original=readFileSync(h.path,'utf8');
  h.setup.save(SetupChangeSchema.parse({kind:'connection',mode:'create',revision:h.setup.view().revision,connection:{id:'relay',provider:'anthropic',apiKeyEnv:'ENV_KEY',models:['m','unpriced']}}));
  const config=await loadTaskCenterConfig(h.path);assert.deepEqual(config.connections[0].models,['m','unpriced']);assert.equal(readFileSync(h.path,'utf8'),original);
});

test('diagnostic endpoints require auth and validate input and openapi contracts', async t=>{
  const h=harness(t);const tokens=new AdminTokenStore(h.db);const token=tokens.issue();
  const server=createTaskCenterServer({store:new TaskStore(h.db),tokens,projects:h.config.projects,ledger:h.ledger,setup:h.setup,connectionDiagnostics:h.service});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
  const base=`http://127.0.0.1:${server.address().port}/api/v1`;const path='/setup/connection-diagnostics';
  assert.equal((await fetch(base+path,{method:'POST',body:'{}'})).status,401);
  const headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
  assert.equal((await fetch(base+path,{method:'POST',headers,body:JSON.stringify({...h.draft(),action:'probe',projectId:'p',models:[]})})).status,400);
  const response=await fetch(base+path,{method:'POST',headers,body:JSON.stringify(h.draft())});assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.ok(!(await response.text()).includes(KEY));
  const doc=await(await fetch(base+'/openapi.json')).json();assert.ok(doc.paths['/api/v1/setup/connection-diagnostics']);
});

test('cross-origin redirects never forward credentials or invoke the redirected target', async t=>{
  let leaked=0;const target=createServer((_req,res)=>{leaked++;res.end('{}');});await new Promise(r=>target.listen(0,'127.0.0.1',r));
  t.after(()=>target.close());const upstream=createServer((_req,res)=>{res.writeHead(302,{location:`http://127.0.0.1:${target.address().port}/models`});res.end();});await new Promise(r=>upstream.listen(0,'127.0.0.1',r));t.after(()=>upstream.close());
  const h=harness(t,{fetchImpl:fetch});const result=await h.service.run(h.draft({connection:{id:'relay',provider:'openai',apiKeyEnv:'ENV_KEY',baseUrl:`http://127.0.0.1:${upstream.address().port}`}}));
  assert.equal(result.ok,false);assert.equal(leaked,0);
});

test('shutdown cancels a batch, records the interrupted call exactly once and rejects new diagnostics', async t=>{
  let calls=0;
  const h=harness(t,{fetchImpl:async(_url,init)=>{
    calls++;
    await new Promise((_resolve,reject)=>init.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}));
  }});
  const pending=h.service.run(h.draft({action:'probe',projectId:'p',models:['m','next']}));
  await new Promise(resolve=>setImmediate(resolve));
  await h.service.stop();const result=await pending;
  assert.equal(calls,1);assert.equal(result.results.length,1);assert.equal(result.results[0].metering,'estimated');
  assert.equal(h.ledger.summary('p').recent.length,1);
  await h.service.stop();assert.equal(h.ledger.summary('p').recent.length,1);
  await assert.rejects(h.service.run(h.draft()),error=>error.status===503);
});

test('response body cancellation and transport failure are recorded once as interrupted calls', async t=>{
  let ready;const reading=new Promise(resolve=>{ready=resolve});
  const h=harness(t,{fetchImpl:async(_url,init)=>new Response(new ReadableStream({
    start(controller){init.signal.addEventListener('abort',()=>controller.error(new Error('body interrupted')),{once:true});},
    pull(){ready();},
  }),{status:200})});
  const controller=new AbortController();const pending=h.service.run(h.draft({action:'probe',projectId:'p',models:['m']}),controller.signal);
  await reading;controller.abort();
  const result=await pending;assert.equal(result.results[0].metering,'estimated');assert.equal(result.results[0].ok,false);
  assert.equal(h.ledger.summary('p').recent.length,1);
  const disconnected=harness(t,{fetchImpl:async()=>{throw new Error('upstream reset after accepting request')}});
  const failure=await disconnected.service.run(disconnected.draft({action:'probe',projectId:'p',models:['m']}));
  assert.equal(failure.results[0].kind,'network');assert.equal(failure.results[0].metering,'estimated');assert.equal(failure.results[0].costUsd,undefined);
  assert.equal(disconnected.ledger.summary('p').recent.length,1);
});

test('HTTP client disconnect reaches the upstream and records one interrupted call', async t=>{
  let ready;const started=new Promise(resolve=>{ready=resolve});let aborted=false;
  const h=harness(t,{fetchImpl:async(_url,init)=>{
    ready();await new Promise((_resolve,reject)=>init.signal.addEventListener('abort',()=>{aborted=true;reject(new Error('cancelled'))},{once:true}));
  }});
  const tokens=new AdminTokenStore(h.db);const token=tokens.issue();
  const server=createTaskCenterServer({store:new TaskStore(h.db),tokens,projects:h.config.projects,ledger:h.ledger,setup:h.setup,connectionDiagnostics:h.service});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()});
  const controller=new AbortController();
  const request=fetch(`http://127.0.0.1:${server.address().port}/api/v1/setup/connection-diagnostics`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(h.draft({action:'probe',projectId:'p',models:['m']})),signal:controller.signal});
  const rejected=assert.rejects(request);await started;controller.abort();await rejected;
  // 等待服务端收到连接关闭事件；stop 仅在确认上游已取消之后作收尾。
  for(let i=0;i<50&&!aborted;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(aborted,true);await h.service.stop();
  const summary=h.ledger.summary('p');assert.equal(summary.recent.length,1);assert.equal(summary.recent[0].metering,'estimated');
});

test('official prices and cache usage use the same settlement as normal model calls; incomplete replies fail', async t=>{
  const rawUsage={input_tokens:10,output_tokens:2,cache_read_input_tokens:20,cache_creation_input_tokens:30,cache_creation:{ephemeral_5m_input_tokens:20,ephemeral_1h_input_tokens:10}};
  // 草稿里的连接级单价已不再使用（D21），费用只按官方价格表 1 / 2 美元折算
  const price={model:'m',inputPerMTok:1,outputPerMTok:2};
  const h=harness(t,{fetchImpl:async()=>json(modelResponse('anthropic',{usage:rawUsage,stop_reason:'max_tokens'}))});
  const result=await h.service.run(h.draft({action:'probe',projectId:'p',models:['m'],connection:{id:'relay',provider:'anthropic',apiKeyEnv:'ENV_KEY',pricing:[{model:'m',inputPerMTok:30,outputPerMTok:40}]}}));
  assert.equal(result.results[0].kind,'protocol');assert.equal(result.results[0].costUsd,costMicros({inputTokens:10,outputTokens:2,cacheReadTokens:20,cacheWriteTokens:30,cacheWrite1hTokens:10},price)/1_000_000);
  assert.equal(h.ledger.summary('p').recent[0].cacheWriteTokens,30);
  const openai=harness(t,{provider:'openai',fetchImpl:async()=>json(modelResponse('openai',{status:'incomplete'}))});
  assert.equal((await openai.service.run(openai.draft({action:'probe',projectId:'p',models:['m']}))).results[0].kind,'protocol');
});

test('empty, partial or invalid usage is recorded as unknown cost, never as zero, and never blocks',async t=>{
  for(const provider of ['anthropic','openai'])for(const bad of [{},{input_tokens:4},{input_tokens:-1,output_tokens:2}]){
    const h=harness(t,{provider,fetchImpl:async()=>json(modelResponse(provider,{usage:bad}))});
    const result=await h.service.run(h.draft({action:'probe',projectId:'p',models:['m']}));
    assert.equal(result.results[0].metering,'unmeterable');assert.equal(result.results[0].costUsd,undefined);assert.equal(h.ledger.summary('p').recent[0].costUsd,null);
  }
});

test('catalog truncation is visible and bounded at 500 models or five pages',async t=>{
  const large=harness(t,{fetchImpl:async()=>json({data:Array.from({length:501},(_,i)=>({id:`m-${i}`}))})});
  const result=await large.service.run(large.draft());assert.equal(result.models.length,500);assert.equal(result.truncated,true);assert.match(result.message,/截断/);
  let calls=0;const pages=harness(t,{fetchImpl:async()=>json({data:[{id:`m-${++calls}`}],has_more:true})});
  const bounded=await pages.service.run(pages.draft());assert.equal(calls,5);assert.equal(bounded.truncated,true);assert.match(bounded.message,/截断/);
});

test('desktop diagnostics show field and upstream authentication errors through the real management API', async t=>{
  const {CoreClient}=await import('../desktop/src/api.ts');const {ConnectionDiagnosticsUi}=await import('../desktop/src/connection-diagnostics.ts');
  let calls=0;const h=harness(t,{fetchImpl:async()=>{calls++;return json({error:KEY},401)}});
  const tokens=new AdminTokenStore(h.db);const token=tokens.issue();
  const server=createTaskCenterServer({store:new TaskStore(h.db),tokens,projects:h.config.projects,ledger:h.ledger,setup:h.setup,connectionDiagnostics:h.service});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()});
  const Native=globalThis.FormData;globalThis.FormData=class {constructor(form){this.values=form.values}get(name){return this.values[name]??null}};t.after(()=>{globalThis.FormData=Native});
  const values={provider:'anthropic',baseUrl:'not-a-url',apiKey:KEY,headers:'{}',pricing:'[]',selectedModels:'["manual"]',modelSearch:''};
  const status={textContent:''},list={innerHTML:''};const form={values,dataset:{mode:'create',revision:h.setup.view().revision,catalogRule:'enabled'},isConnected:true,
    querySelector(selector){if(selector==='[data-diagnostic-status]')return status;if(selector==='[data-diagnostic-list]')return list;
      const name=/name=([^\]]+)/.exec(selector)?.[1];if(name)return {get value(){return values[name]??''},set value(value){values[name]=value}};return null},querySelectorAll(){return []}};
  const ui=new ConnectionDiagnosticsUi(new CoreClient(`http://127.0.0.1:${server.address().port}`,token),()=>[]);
  await ui.run(form,'models');assert.match(status.textContent,/有效的上游地址/);assert.equal(calls,0);
  values.baseUrl='https://relay.test';values.apiKey='';await ui.run(form,'models');assert.match(status.textContent,/填写 API Key/);assert.equal(calls,0);
  values.apiKey=KEY;await ui.run(form,'models');assert.match(status.textContent,/上游拒绝鉴权/);assert.equal(calls,1);assert.match(list.innerHTML,/value="manual" checked/);assert.doesNotMatch(status.textContent,/模型.*个/);assert.ok(!status.textContent.includes(KEY));
});

test('OpenAI model catalog handles the official unpaginated envelope and preserves compatible cursor support', async t => {
  const officialCalls=[];
  const official=harness(t,{provider:'openai',fetchImpl:async(url,init)=>{officialCalls.push({url,init});return json({object:'list',data:[{id:' gpt-one '},{id:'gpt-one'},{id:'gpt-two'}]})}});
  const result=await official.service.run(official.draft());
  assert.deepEqual(result.models,['gpt-one','gpt-two']);assert.equal(result.truncated,false);assert.equal(officialCalls.length,1);
  assert.equal(officialCalls[0].url,'https://relay.test/v1/models');assert.equal(officialCalls[0].init.headers.authorization,`Bearer ${KEY}`);
  assert.equal(official.ledger.summary('p').recent.length,0);assert.equal(existsSync(join(official.config.dataDir,'desktop-setup.json')),false);
  const compatibleCalls=[];
  const compatible=harness(t,{provider:'openai',fetchImpl:async(url)=>{compatibleCalls.push(url);return json(compatibleCalls.length===1?{data:[{id:'a'}],has_more:true,last_id:'a'}:{data:[{id:'b'}],has_more:false})}});
  const paged=await compatible.service.run(compatible.draft());
  assert.deepEqual(paged.models,['a','b']);assert.deepEqual(compatibleCalls,['https://relay.test/v1/models','https://relay.test/v1/models?after_id=a']);
});
