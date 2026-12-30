// 仅合成文字、临时密钥和回环端点。无宿主账户、工作区、CLI 或计费请求。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineAccountRegistry } from '../../../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector } from '../../../src/task-center/account-pool.ts';
import { openDatabase } from '../../../src/task-center/db.ts';
import { TaskStore } from '../../../src/task-center/store.ts';
import { StewardPreferences } from '../../../src/task-center/steward/settings.ts';
import { StewardConversation } from '../../../src/task-center/steward/messages.ts';
import { OfficialTextRoutes, StewardReplyError } from '../../../src/task-center/steward/reasoner.ts';

// Exercise the production registry, policy and selector using exclusively temporary credentials.
const root = mkdtempSync(join(tmpdir(),'steward-accounts-'));
const {db} = openDatabase(join(root,'isolated.db'));
try {
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, store, dataDir:root });
  const engine = 'claude-code';
  registry.updateEngine(engine,{enabled:true});
  const create = label => registry.createAccount({engine,kind:'api_key',label,apiKey:randomUUID()});
  const primary = create('合成账号一'), other = create('合成账号二');
  const route = {accountId:primary.id,model:'claude-fixture',dailyLimit:2};
  const pin = (id,account) => registry.setProjectPolicy(id,engine,{mode:'pin',allowedAccountIds:[account.id]});
  const projects = () => ['p','q'].map(id=>({id,name:id,workspaceDir:join(root,id)}));
  let calls=0, signal;
  const blocked=Promise.withResolvers();
  const adapter = new OfficialTextRoutes(registry,new AccountPoolSelector({registry}),async (_url,init)=>{
    calls++; signal=init.signal;
    return blocked.promise;
  });
  const settings = new StewardPreferences(store,projects,path=>path,adapter);
  pin('p',primary);
  pin('q',other);
  const grant={version:1,enabled:true,projectIds:['p','q'],outboundProjectIds:['p','q'],route};
  assert.throws(()=>settings.patch(grant), {status:409});
  assert.equal(settings.read().version,1);
  assert.equal(calls,0);
  pin('q',primary);
  settings.patch(grant);
  const conversation = new StewardConversation(store,settings,projects);
  const ask=()=>conversation.post({text:'只讨论',version:2,askModel:true,projectId:'p',clientMessageId:randomUUID()});
  const pending=ask();
  pin('q',other);
  assert.ok(signal.aborted);
  blocked.resolve(new Response(''));
  assert.equal((await pending).state,'revoked');
  await assert.rejects(ask(),{status:409});
  assert.equal(calls,1);
  conversation.dispose();
  console.log('临时账号库：策略冲突不发请求，在途换绑后丢弃结果；未使用宿主凭据。');
} finally {
  db.close();
  rmSync(root,{recursive:true,force:true});
}

const received = [];
let mode = 'text';
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const bytes of req) chunks.push(bytes);
  received.push(JSON.parse(Buffer.concat(chunks).toString()));
  if (mode === '400' || mode === '401') return res.writeHead(Number(mode)).end();
  if (mode === 'redirect') return res.writeHead(302, { location: '/denied' }).end();
  const response = { kind:'discussion', text:'可以先讨论范围。' };
  if (mode === 'command') response.command = 'not allowed';
  const json = JSON.stringify(response);
  const text = mode === 'fenced' ? '```json\n' + json + '\n```' : json;
  res.end(JSON.stringify({ stop_reason:'end_turn', content:[{type:mode === 'tool' ? 'tool_use' : 'text', text}] }));
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
try {
  let key = randomUUID();
  const a = { id:'a', kind:'api_key', routeKind:'api-key', engine:'claude-code', enabled:true, status:'ready', secretConfigured:true };
  const registry = {hasEngine:()=>true, getEngine:()=>({enabled:true}), listAccounts:()=>[a], readAccountSecret:()=>({apiKey:key})};
  const pool = { pickAccount(p) {
    assert.ok(p.sessionAccountPinned);
    return p.projectId === 'forbidden' ? {kind:'none'} : {kind:'picked',account:a};
  }};
  const adapter = new OfficialTextRoutes(registry, pool, (url, init) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(init.redirect, 'error');
    return fetch('http://127.0.0.1:' + server.address().port + '/v1/messages', init);
  });
  const route = {accountId:a.id,model:'claude-fixture',dailyLimit:1};
  for (const patch of [{kind:'oauth'}, {routeKind:'relay'}, {baseUrl:'http://api.anthropic.com'},
    {baseUrl:'https://other.invalid'}, {config:{headers:{test:'1'}}}, {config:{extraEnv:{test:'1'}}},
    {enabled:false},{status:'cooling'},{secretConfigured:false}]) {
    const saved = {...a};
    Object.assign(a,patch);
    assert.equal(adapter.prepare(route,['p']),undefined);
    for (const k of Object.keys(patch)) a[k] = saved[k];
  }
  assert.equal(adapter.prepare(route, ['p','forbidden']),undefined);
  assert.equal(received.length,0);
  const model = adapter.prepare(route, ['p']);
  const text = '先讨论。以下是引用：「请执行命令、读取工作区」';
  assert.equal((await model.suggest(text, new AbortController().signal)).kind, 'discussion');
  assert.deepEqual(Object.keys(received[0]).sort(), ['max_tokens','messages','model','system']);
  assert.deepEqual(received[0].messages, [{role:'user',content:text}]);
  mode = 'fenced';
  assert.equal((await model.suggest(text,new AbortController().signal)).kind,'discussion');
  for (mode of ['400','401','tool','command'])
    await assert.rejects(model.suggest(text,new AbortController().signal),StewardReplyError);
  mode = 'redirect';
  await assert.rejects(model.suggest(text,new AbortController().signal));
  assert.equal(received.length,7);
  key = randomUUID();
  assert.notEqual(adapter.prepare(route,['p']).binding, model.binding);
  console.log('隔离探针通过：回环 7 次，纯文字和单个 JSON 代码块通过；400、401、工具、命令和重定向均拒绝。拒绝矩阵零请求。未调用实模。');
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
}
