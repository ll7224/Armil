import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createModelProxyServer, ModelAccessRegistry, upstreamUrl } from '../src/task-center/model-proxy.ts';
import { costMicros, UsageAccumulator } from '../src/task-center/model-usage.ts';
import { modelAccessEnv } from '../src/task-center/executor.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { ProjectUsageSchema } from '../src/task-center/api-contract.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';

const ANTHROPIC_KEY = 'sk-ant-REAL-SECRET-0001';
const OPENAI_KEY = 'sk-openai-REAL-SECRET-0002';

/** 价格（美元 / 百万 token）：Anthropic 测试模型 4 / 20，缓存读 0.2，5m 写 5、1h 写 8；OpenAI 测试模型 2 / 8，缓存读 0.5 */
const pricing = [
  { provider: 'anthropic', model: 'claude-test', inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5, cacheWrite1hPerMTok: 8 },
  { provider: 'openai', model: 'gpt-test', inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 },
];

/** 100 输入 + 50 输出 + 1000 缓存读 + 200 缓存写 = 400 + 1000 + 200 + 1000 = 2600 微美元 */
const ANTHROPIC_USAGE = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };
const ANTHROPIC_COST_USD = 0.0026;
const ANTHROPIC_TTL_USAGE = {
  ...ANTHROPIC_USAGE,
  cache_creation: { ephemeral_5m_input_tokens: 120, ephemeral_1h_input_tokens: 80 },
};
/** 100×4 + 50×20 + 1000×0.2 + 120×5 + 80×8 = 2840 微美元 */
const ANTHROPIC_TTL_COST_USD = 0.00284;
/** 输入 1100 其中 1000 命中缓存：100×2 + 50×8 + 1000×0.5 = 1100 微美元 */
const OPENAI_USAGE = { input_tokens: 1100, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 50 };
const OPENAI_COST_USD = 0.0011;

const sse = events => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

const ANTHROPIC_STREAM = sse([
  ['message_start', { type: 'message_start', message: { id: 'm1', usage: { ...ANTHROPIC_USAGE, output_tokens: 1 } } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } }],
  ['message_stop', { type: 'message_stop' }],
]);
const ANTHROPIC_TTL_STREAM = sse([
  ['message_start', { type: 'message_start', message: { id: 'm1', usage: { ...ANTHROPIC_TTL_USAGE, output_tokens: 1 } } }],
  ['message_delta', { type: 'message_delta', usage: { output_tokens: 50 } }],
  ['message_stop', { type: 'message_stop' }],
]);
const OPENAI_STREAM = sse([
  ['response.created', { type: 'response.created', response: { id: 'r1' } }],
  ['response.output_text.delta', { type: 'response.output_text.delta', delta: '你好' }],
  ['response.completed', { type: 'response.completed', response: { id: 'r1', usage: OPENAI_USAGE } }],
]);
const ANTHROPIC_TOOL_STREAM = sse([
  ['message_start', { type:'message_start', message:{id:'m1',usage:{...ANTHROPIC_USAGE,output_tokens:1}} }],
  ['content_block_start', {type:'content_block_start',index:0,content_block:{type:'tool_use',id:'tool1',name:'read',input:{}}}],
  ['content_block_delta', {type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"path":"a"}'}}],
  ['message_delta', {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:50}}],
  ['message_stop', {type:'message_stop'}],
]);
const OPENAI_TOOL_STREAM = sse([
  ['response.created', {type:'response.created',response:{id:'r1'}}],
  ['response.output_item.added', {type:'response.output_item.added',item:{type:'function_call',id:'f1',call_id:'c1',name:'read',arguments:''}}],
  ['response.function_call_arguments.delta', {type:'response.function_call_arguments.delta',delta:'{"path":"a"}'}],
  ['response.completed', {type:'response.completed',response:{id:'r1',usage:OPENAI_USAGE}}],
]);

/**
 * 假上游：按请求体里的 scenario 字段决定响应，并记录收到的请求以便断言凭证注入。
 */
async function fakeUpstream(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ path: req.url, headers: req.headers, body });
    const json = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json', 'x-upstream': 'yes' }); res.end(JSON.stringify(payload)); };
    switch (body.scenario) {
      case 'anthropic-json': return json(200, { id: 'm1', content: [{ type: 'text', text: 'hi' }], usage: ANTHROPIC_USAGE });
      case 'anthropic-sse': res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end(ANTHROPIC_STREAM);
      case 'anthropic-ttl-json': return json(200, { id: 'm1', content: [], usage: ANTHROPIC_TTL_USAGE });
      case 'anthropic-ttl-sse': res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end(ANTHROPIC_TTL_STREAM);
      case 'openai-json': return json(200, { id: 'r1', output: [], usage: OPENAI_USAGE });
      case 'openai-sse': res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end(OPENAI_STREAM);
      case 'anthropic-tool-sse': res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end(ANTHROPIC_TOOL_STREAM);
      case 'openai-tool-sse': res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end(OPENAI_TOOL_STREAM);
      case 'no-usage': return json(200, { id: 'm1', content: [] });
      case 'bad-request': return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } });
      case 'redirect': res.writeHead(302,{location:body.redirectTo});res.end();return;
      case 'hang': {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse([['message_start', { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1 } } }]]));
        return; // 不结束，等客户端断开
      }
      default: return json(500, { error: 'unknown scenario' });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

/**
 * 搭一套完整代理：临时数据库 + 账本 + 令牌注册表 + 代理服务器。
 * @param overrides 覆盖项目配置（预算、上游）
 */
async function setup(t, { budget = { limitUsd: 1 }, globalLimitUsd, models, env, extraProjects = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'model-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const upstream = await fakeUpstream(t);
  const project = {
    id: 'sandbox-a', name: 'A', workspaceDir: process.cwd(), maxConcurrency: 1,
    models: models ?? {
      // 带路径前缀的中转地址，验证拼接逻辑
      anthropic: { baseUrl: `${upstream.base}/relay`, apiKeyEnv: 'TEST_ANTHROPIC_KEY' },
      openai: { baseUrl: `${upstream.base}/v1`, apiKeyEnv: 'TEST_OPENAI_KEY' },
    },
    ...(budget ? { budget } : {}),
  };
  const config = {
    projects: [project, ...extraProjects],
    pricing,
    budget: { globalLimitUsd },
    reservation: { defaultMaxOutputTokens: 1000 },
  };
  const ledger = new UsageLedger(db);
  const access = new ModelAccessRegistry();
  const pauses = [];
  const proxy = createModelProxyServer({
    config, ledger, access,
    env: env ?? { TEST_ANTHROPIC_KEY: ANTHROPIC_KEY, TEST_OPENAI_KEY: OPENAI_KEY },
    onPause: (context, reason, kind, estimate) => pauses.push({ context, reason, kind, estimate }),
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const token = access.issue({ projectId: project.id, workItemId: 'w1', stageId: 's1', label: '测试' });
  return { db, ledger, access, pauses, upstream, origin, token, project, config };
}

/** 以 CLI 的方式调用代理：Anthropic 走 x-api-key，OpenAI 走 Bearer */
function call(env, provider, body, token = env.token) {
  const path = provider === 'anthropic' ? '/anthropic/v1/messages' : '/openai/v1/responses';
  const auth = provider === 'anthropic' ? { 'x-api-key': token, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${token}` };
  return fetch(`${env.origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify(body),
  });
}

const anthropicBody = scenario => ({ model: 'claude-test', max_tokens: 1000, scenario, messages: [{ role: 'user', content: 'hi' }] });
const openaiBody = scenario => ({ model: 'gpt-test', max_output_tokens: 1000, scenario, input: 'hi' });

test('Anthropic JSON: body passes through, the real key is injected, cost is booked to the stage', async t => {
  const env = await setup(t);
  const res = await call(env, 'anthropic', anthropicBody('anthropic-json'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-upstream'), 'yes');
  assert.deepEqual((await res.json()).usage, ANTHROPIC_USAGE);

  const [upstreamReq] = env.upstream.requests;
  assert.equal(upstreamReq.path, '/relay/v1/messages', 'relay base URL prefix is kept');
  assert.equal(upstreamReq.headers['x-api-key'], ANTHROPIC_KEY);
  assert.equal(upstreamReq.headers.authorization, undefined);
  assert.equal(upstreamReq.headers['anthropic-version'], '2023-06-01', 'protocol headers are forwarded');
  assert.ok(!JSON.stringify(upstreamReq.headers).includes(env.token), 'the attempt token never reaches upstream');

  const summary = env.ledger.summary('sandbox-a');
  assert.equal(summary.costUsd, ANTHROPIC_COST_USD);
  assert.deepEqual(
    { ...summary.recent[0], createdAt: undefined },
    { projectId: 'sandbox-a', workItemId: 'w1', stageId: 's1', provider: 'anthropic', model: 'claude-test', statusCode: 200,
      inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200, costUsd: ANTHROPIC_COST_USD, metering: 'metered', createdAt: undefined },
  );
});

test('relay upstreams: Bearer auth for Anthropic and fixed routing headers override whatever the client sent', async t => {
  const env = await setup(t, {
    models: {
      anthropic: { baseUrl: 'http://placeholder', apiKeyEnv: 'TEST_ANTHROPIC_KEY', auth: 'bearer', headers: {} },
      openai: { baseUrl: 'http://placeholder', apiKeyEnv: 'TEST_OPENAI_KEY', headers: { 'x-openai-actor-authorization': 'magpie' } },
    },
  });
  // setup 先建上游再建项目：把占位地址换成假上游
  env.project.models.anthropic.baseUrl = env.upstream.base;
  env.project.models.openai.baseUrl = `${env.upstream.base}/v1`;

  assert.equal((await call(env, 'anthropic', anthropicBody('anthropic-json'))).status, 200);
  const openai = await fetch(`${env.origin}/openai/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.token}`, 'x-openai-actor-authorization': 'spoofed' },
    body: JSON.stringify(openaiBody('openai-json')),
  });
  assert.equal(openai.status, 200);

  const [anthropicReq, openaiReq] = env.upstream.requests;
  assert.equal(anthropicReq.headers.authorization, `Bearer ${ANTHROPIC_KEY}`);
  assert.equal(anthropicReq.headers['x-api-key'], undefined);
  assert.equal(openaiReq.headers.authorization, `Bearer ${OPENAI_KEY}`);
  assert.equal(openaiReq.headers['x-openai-actor-authorization'], 'magpie', 'configured header wins over the client');
});

test('upstream config rejects headers that would override auth or framing', () => {
  const base = { dataDir: '/tmp/tc', projects: [{ id: 'p', name: 'p', workspaceDir: '.', models: { anthropic: { apiKeyEnv: 'K', headers: {} } } }] };
  const withHeaders = headers => ({ ...base, projects: [{ ...base.projects[0], models: { anthropic: { apiKeyEnv: 'K', headers } } }] });
  assert.doesNotThrow(() => parseTaskCenterConfig(withHeaders({ 'X-Route': 'a' }), '/'));
  for (const name of ['Authorization', 'x-api-key', 'Host', 'bad header']) {
    assert.throws(() => parseTaskCenterConfig(withHeaders({ [name]: 'v' }), '/'), /请求头/, name);
  }
  assert.throws(() => parseTaskCenterConfig({ ...base, projects: [{ ...base.projects[0], models: { anthropic: { apiKeyEnv: 'K', auth: 'basic' } } }] }, '/'));
});

test('Anthropic and OpenAI SSE streams are relayed byte-for-byte and metered', async t => {
  const env = await setup(t);
  const anthropic = await call(env, 'anthropic', { ...anthropicBody('anthropic-sse'), stream: true });
  assert.match(anthropic.headers.get('content-type'), /text\/event-stream/);
  assert.equal(await anthropic.text(), ANTHROPIC_STREAM);

  const openai = await call(env, 'openai', { ...openaiBody('openai-sse'), stream: true });
  assert.equal(await openai.text(), OPENAI_STREAM);
  const openaiReq = env.upstream.requests[1];
  assert.equal(openaiReq.path, '/v1/responses');
  assert.equal(openaiReq.headers.authorization, `Bearer ${OPENAI_KEY}`);
  assert.equal(openaiReq.headers['x-api-key'], undefined);

  const { recent, costUsd } = env.ledger.summary('sandbox-a');
  assert.deepEqual(recent.map(r => [r.provider, r.costUsd]), [['openai', OPENAI_COST_USD], ['anthropic', ANTHROPIC_COST_USD]]);
  assert.equal(costUsd, Number((OPENAI_COST_USD + ANTHROPIC_COST_USD).toFixed(6)));
});

test('enabled supplier routes preserve streaming tool calls and record supplier/attempt attribution', async t => {
  const env=await setup(t);
  const connection=(provider,model,apiKeyEnv,baseUrl)=>({connectionId:`relay-${provider}`,provider,upstream:{apiKeyEnv,baseUrl,headers:{}},
    allowedModels:[model],pricesLocked:true,prices:pricing.filter(item=>item.provider===provider).map(({provider,...item})=>item)});
  const a=env.access.issue({projectId:'sandbox-a',workItemId:'w1',stageId:'s1',attempt:2,connection:connection('anthropic','claude-test','TEST_ANTHROPIC_KEY',`${env.upstream.base}/relay`)});
  const o=env.access.issue({projectId:'sandbox-a',workItemId:'w1',stageId:'s1',attempt:3,connection:connection('openai','gpt-test','TEST_OPENAI_KEY',`${env.upstream.base}/v1`)});
  const anthropic={...anthropicBody('anthropic-tool-sse'),stream:true,tools:[{name:'read',input_schema:{type:'object'}}]};
  const openai={...openaiBody('openai-tool-sse'),stream:true,tools:[{type:'function',name:'read',parameters:{type:'object'}}]};
  assert.equal(await (await call(env,'anthropic',anthropic,a)).text(),ANTHROPIC_TOOL_STREAM);
  assert.equal(await (await call(env,'openai',openai,o)).text(),OPENAI_TOOL_STREAM);
  assert.deepEqual(env.upstream.requests.map(request=>request.body.tools),[anthropic.tools,openai.tools]);
  assert.deepEqual(env.ledger.summary('sandbox-a').recent.map(row=>[row.connectionId,row.attempt]),[['relay-openai',3],['relay-anthropic',2]]);
});

test('OpenAI JSON usage subtracts cached tokens from billable input', async t => {
  const env = await setup(t);
  await (await call(env, 'openai', openaiBody('openai-json'))).json();
  const [record] = env.ledger.summary('sandbox-a').recent;
  assert.deepEqual([record.inputTokens, record.cacheReadTokens, record.outputTokens, record.costUsd], [100, 1000, 50, OPENAI_COST_USD]);
});

test('Anthropic JSON and SSE bill mixed cache TTLs separately and keep aggregate usage in the ledger', async t => {
  const env = await setup(t);
  const json = await call(env, 'anthropic', anthropicBody('anthropic-ttl-json'));
  assert.equal(json.status, 200);
  assert.deepEqual((await json.json()).usage, ANTHROPIC_TTL_USAGE);
  const stream = await call(env, 'anthropic', { ...anthropicBody('anthropic-ttl-sse'), stream: true });
  assert.equal(stream.status, 200);
  assert.equal(await stream.text(), ANTHROPIC_TTL_STREAM);

  const summary = env.ledger.summary('sandbox-a');
  assert.equal(summary.costUsd, ANTHROPIC_TTL_COST_USD * 2);
  assert.deepEqual(summary.recent.map(record => [record.cacheWriteTokens, record.costUsd]), [
    [200, ANTHROPIC_TTL_COST_USD], [200, ANTHROPIC_TTL_COST_USD],
  ]);
});

test('upstream errors are relayed and not charged', async t => {
  const env = await setup(t);
  const res = await call(env, 'anthropic', anthropicBody('bad-request'));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.type, 'invalid_request_error');
  const [record] = env.ledger.summary('sandbox-a').recent;
  assert.deepEqual([record.statusCode, record.costUsd, record.metering], [400, 0, 'metered']);
});

test('model proxy refuses redirects without forwarding the upstream Key to another origin', async t=>{
  let calls=0;const target=createServer((_req,res)=>{calls++;res.end('{}')});
  await new Promise(resolve=>target.listen(0,'127.0.0.1',resolve));t.after(()=>{target.closeAllConnections();target.close()});
  const env=await setup(t);
  const response=await call(env,'anthropic',{...anthropicBody('redirect'),redirectTo:`http://127.0.0.1:${target.address().port}/messages`});
  assert.equal(response.status,502);assert.equal(calls,0);
  assert.ok(!(await response.text()).includes(ANTHROPIC_KEY));
});

test('a client that disconnects mid-stream records the partial usage and the upstream request is aborted', async t => {
  const env = await setup(t);
  const abort = new AbortController();
  const res = await fetch(`${env.origin}/anthropic/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.token },
    body: JSON.stringify({ ...anthropicBody('hang'), stream: true }),
    signal: abort.signal,
  });
  const reader = res.body.getReader();
  await reader.read();
  abort.abort();
  for (let i = 0; i < 50 && env.ledger.summary('sandbox-a').recent.length === 0; i++) await new Promise(r => setTimeout(r, 20));

  const [record] = env.ledger.summary('sandbox-a').recent;
  assert.equal(record.metering, 'estimated');
  assert.equal(record.inputTokens, 100);
  assert.equal(record.costUsd, (100 * 4 + 1 * 20) / 1e6, 'the usage received before the disconnect, at the official price');
});

test('only configuration problems refuse calls: missing key, bad token; unpriced models and missing budgets run', async t => {
  const env = await setup(t, { budget: null });
  const unpriced = await call(env, 'anthropic', { ...anthropicBody('anthropic-json'), model: 'claude-unknown' });
  assert.equal(unpriced.status, 200, 'a model outside the official price table runs (D21)');
  assert.equal(env.ledger.summary('sandbox-a').recent[0].costUsd, null);
  assert.equal(env.upstream.requests.length, 1);

  assert.equal((await call(env, 'anthropic', anthropicBody('anthropic-json'), 'aos_px_forged')).status, 401);
  const revoked = env.access.issue({ projectId: 'sandbox-a' });
  env.access.revoke(revoked);
  assert.equal((await call(env, 'anthropic', anthropicBody('anthropic-json'), revoked)).status, 401);
  assert.equal((await fetch(`${env.origin}/anthropic/v1/models`, { method: 'POST', headers: { 'x-api-key': env.token } })).status, 404);
  assert.equal(env.upstream.requests.length, 1, 'bad tokens never reach upstream');

  const noKey = await setup(t, { env: {} });
  const missing = await call(noKey, 'openai', openaiBody('openai-json'));
  const message = (await missing.json()).error.message;
  assert.match(message, /TEST_OPENAI_KEY 未设置/, 'names the variable, not a value');
  assert.match(noKey.pauses[0].reason, /TEST_OPENAI_KEY 未设置/, 'a fixable config problem pauses the stage instead of failing it');
});

test('real API keys never appear in logs, client responses or the usage API', async t => {
  const logged = [];
  for (const method of ['log', 'warn', 'error']) {
    const original = console[method];
    console[method] = (...args) => { logged.push(args.map(String).join(' ')); };
    t.after(() => { console[method] = original; });
  }
  const env = await setup(t);
  const seen = [];
  for (const [provider, body] of [['anthropic', anthropicBody('anthropic-json')], ['openai', openaiBody('openai-sse')], ['anthropic', anthropicBody('bad-request')]]) {
    const res = await call(env, provider, body);
    seen.push(JSON.stringify([...res.headers]), await res.text());
  }
  seen.push(JSON.stringify(env.ledger.summary('sandbox-a')));
  const everything = [...logged, ...seen].join('\n');
  assert.ok(!everything.includes(ANTHROPIC_KEY) && !everything.includes(OPENAI_KEY));
});

test('modelAccessEnv overrides any key inherited from the host environment', () => {
  const env = modelAccessEnv({ token: 'aos_px_t', anthropicBaseUrl: 'http://p/anthropic', openaiBaseUrl: 'http://p/openai/v1' });
  assert.deepEqual(env, {
    ANTHROPIC_BASE_URL: 'http://p/anthropic', ANTHROPIC_API_KEY: 'aos_px_t', ANTHROPIC_AUTH_TOKEN: 'aos_px_t',
    OPENAI_BASE_URL: 'http://p/openai/v1', OPENAI_API_KEY: 'aos_px_t',
  });
  assert.equal(upstreamUrl('https://relay.example.com/api/', '/v1/messages', '?beta=true'), 'https://relay.example.com/api/v1/messages?beta=true');
});

test('usage accumulator: later message_delta output overrides message_start; [DONE] and junk are ignored', () => {
  const meter = new UsageAccumulator('anthropic', true);
  const bytes = new TextEncoder().encode(ANTHROPIC_STREAM + 'data: [DONE]\n\ndata: not-json\n\n');
  for (let i = 0; i < bytes.length; i += 7) meter.push(bytes.slice(i, i + 7)); // 切碎成跨行的小块
  assert.deepEqual(meter.finish(), { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 });
  assert.equal(costMicros(meter.finish(), pricing[0]), 2600);
  assert.equal(new UsageAccumulator('openai', false).finish(), undefined);
});

test('usage API reports official-price cost and unknown-cost calls; the old unblock endpoint is gone', async t => {
  const env = await setup(t);
  await (await call(env, 'anthropic', anthropicBody('no-usage'))).text();
  const store = new TaskStore(env.db);
  const tokens = new AdminTokenStore(env.db);
  const admin = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: [env.project], ledger: env.ledger });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: `Bearer ${admin}` };

  const usage = ProjectUsageSchema.parse(await (await fetch(`${base}/api/v1/projects/sandbox-a/usage`, { headers: auth })).json());
  assert.deepEqual([usage.calls, usage.unmeterableCalls, usage.unpriced.calls, usage.recent[0].costUsd], [1, 1, 1, null]);
  assert.equal('limitUsd' in usage, false);
  assert.equal((await fetch(`${base}/api/v1/projects/nope/usage`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/api/v1/projects/sandbox-a/model-blocks/anthropic`, { method: 'DELETE', headers: auth })).status, 404);
});
