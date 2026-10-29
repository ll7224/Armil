import test from 'node:test';
import assert from 'node:assert/strict';
import { agentDraftForConnection, billingImpact, engineDraft, latestClaude, localImport, modelsForConnection, recommendRoles, uniqueId } from '../desktop/src/local-setup.ts';
import { setupList, setupSheet } from '../desktop/src/ui/setup.ts';

const price = (model, provider = 'anthropic') => ({ provider, model, inputPerMTok: 1, outputPerMTok: 2 });
const snapshot = (over = {}) => ({
  revision: 'r1', restartRequired: false, connections: [], agents: [], projects: [],
  pricing: [price('claude-opus-4-5-20251101'), price('claude-opus-5-5'), price('claude-opus-5'), price('claude-sonnet-5-5'), price('claude-haiku-4-5'), price('claude-haiku-4-5-20251001')],
  ...over,
});
const config = (over = {}) => ({ file: '/h/.claude/settings.json', providerId: null, baseUrl: null, credential: null, apiKeyEnv: null, model: null, smallModel: null, wireApi: null, skipped: [], ...over });
const claude = over => ({ engine: 'claude-code', path: '/usr/local/bin/claude', config: config(over), configError: null });
const codex = over => ({ engine: 'codex', path: '/usr/local/bin/codex', config: config({ file: '/h/.codex/config.toml', providerId: 'openai', ...over }), configError: null });

test('latest model per family prefers higher versions and undated aliases', () => {
  const models = snapshot().pricing.map(p => p.model);
  assert.equal(latestClaude(models, 'opus'), 'claude-opus-5-5');
  assert.equal(latestClaude(models, 'haiku'), 'claude-haiku-4-5');
  assert.equal(latestClaude(['claude-sonnet-4-5-20250929'], 'sonnet'), 'claude-sonnet-4-5-20250929');
  assert.equal(latestClaude(['gpt-5'], 'opus'), undefined);
  assert.equal(uniqueId('coder', ['coder', 'coder-2']), 'coder-3');
});

test('Claude Code relay import maps auth kind and models without any credential value', () => {
  const result = localImport(claude({ baseUrl: 'https://relay.example.com', credential: 'auth-token', model: 'claude-opus-5-5', smallModel: 'claude-haiku-4-5' }), snapshot());
  assert.equal(result.blocker, undefined);
  assert.deepEqual(result.draft.connection, { id: 'local-claude', provider: 'anthropic', baseUrl: 'https://relay.example.com', auth: 'bearer' });
  assert.deepEqual(result.draft.agent, { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic',
    model: 'claude-opus-5-5', smallModel: 'claude-haiku-4-5', connectionId: 'local-claude' });
  assert.ok(result.draft.notes.some(note => note.includes('不会导入')));
  assert.ok(result.draft.notes.some(note => note.includes('第三方中转')));
});

test('aliases, unpriced models, login and skipped items become notes; IDs avoid collisions', () => {
  const data = snapshot({ connections: [{ id: 'local-claude', provider: 'anthropic', apiKeyEnv: 'X', headers: {}, pricing: [], keyConfigured: true, keySource: 'environment' }],
    agents: [{ id: 'coder', role: 'r', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', maxConcurrency: 1 }] });
  const result = localImport(claude({ model: 'opus[1m]', smallModel: 'claude-haiku-9', skipped: ['extra-headers'] }), data);
  assert.equal(result.draft.connection.id, 'local-claude-2');
  assert.equal(result.draft.agent.id, 'coder-2');
  assert.equal(result.draft.agent.model, '');
  const notes = result.draft.notes.join('\n');
  assert.match(notes, /别名或带有上下文后缀/);
  assert.match(notes, /claude-haiku-9 不在价格表中/);
  assert.match(notes, /账号登录/);
  assert.match(notes, /额外请求头/);
  // 官方地址与已有连接相同时提示可直接引用
  assert.match(notes, /已有连接 local-claude/);
});

test('loopback upstream warns that it only works when core runs on the same machine', () => {
  const notes = localImport(claude({ baseUrl: 'http://127.0.0.1:3425', credential: 'auth-token', model: 'vm2api/claude-opus-5-5[1m]' }), snapshot()).draft.notes.join('\n');
  assert.match(notes, /回环地址/);
  assert.doesNotMatch(notes, /第三方中转/);
  assert.match(notes, /vm2api\/claude-opus-5-5\[1m\]」是别名或带有上下文后缀/);
});

test('Codex: chat wire protocol is blocked; env key name is prefilled; login is not importable as credential', () => {
  assert.match(localImport(codex({ wireApi: 'chat' }), snapshot()).blocker, /Responses/);
  const relay = localImport(codex({ providerId: 'relay', baseUrl: 'https://relay.example.com/v1', credential: 'env-key', apiKeyEnv: 'RELAY_KEY', model: 'gpt-5', wireApi: 'responses' }), snapshot());
  assert.deepEqual(relay.draft.connection, { id: 'local-codex', provider: 'openai', baseUrl: 'https://relay.example.com/v1', apiKeyEnv: 'RELAY_KEY' });
  assert.equal(relay.draft.agent.engine, 'codex');
  assert.equal(relay.draft.agent.smallModel, undefined);
  assert.match(relay.draft.notes.join('\n'), /gpt-5 不在价格表中/);
  const login = localImport(codex({ credential: 'login' }), snapshot());
  assert.match(login.draft.notes.join('\n'), /账号登录暂不能用于无人值守/);
  assert.equal(localImport({ engine: 'codex', path: null, config: null, configError: null }, snapshot()), undefined);
});

test('role recommendations fill only uncovered capabilities with priced models and a keyed connection', () => {
  const all = recommendRoles(snapshot());
  assert.deepEqual(all.map(r => [r.role, r.capabilities.join(','), r.draft.agent.engine, r.draft.agent.model]), [
    ['分类员', 'classify,score', 'direct', 'claude-sonnet-5-5'],
    ['产品经理', 'product', 'claude-code', 'claude-opus-5-5'],
    ['程序员', 'develop', 'claude-code', 'claude-opus-5-5'],
    ['测试工程师', 'test,report', 'claude-code', 'claude-sonnet-5-5'],
  ]);
  assert.equal(all[0].draft.agent.smallModel, undefined);
  assert.equal(all[2].draft.agent.smallModel, 'claude-haiku-4-5');
  assert.match(all[0].draft.notes.join('\n'), /还没有配好 Key/);

  const connections = [{ id: 'missing-key', provider: 'anthropic', apiKeyEnv: 'A', headers: {}, pricing: [], keyConfigured: false, keySource: 'environment' },
    { id: 'relay', provider: 'anthropic', apiKeyEnv: 'B', headers: {}, pricing: [{ model: 'claude-opus-6', inputPerMTok: 1, outputPerMTok: 2 }], keyConfigured: true, keySource: 'managed' }];
  const agents = [{ id: 'classifier', role: '分类员', capabilities: ['classify', 'score'], engine: 'direct', provider: 'anthropic', model: 'm', maxConcurrency: 1 },
    { id: 'tester', role: '测试', capabilities: ['test'], engine: 'claude-code', provider: 'anthropic', model: 'm', maxConcurrency: 1 }];
  const partial = recommendRoles(snapshot({ connections, agents }));
  assert.deepEqual(partial.map(r => [r.role, r.capabilities.join(','), r.draft.agent.id]), [['产品经理', 'product', 'pm'], ['程序员', 'develop', 'coder'], ['测试工程师', 'report', 'tester-2']]);
  // 连接单价里的新模型也参与挑选；只引用配好 Key 的连接
  assert.equal(partial[1].draft.agent.model, 'claude-opus-6');
  assert.equal(partial[1].draft.agent.connectionId, 'relay');

  const none = recommendRoles(snapshot({ pricing: [] }));
  assert.equal(none[0].draft.agent.model, '');
  assert.match(none[0].draft.notes.join('\n'), /价格表中没有 Claude 模型/);
  assert.equal(engineDraft('codex', snapshot()).agent.provider, 'openai');
  assert.match(engineDraft('codex', snapshot()).notes.join('\n'), /OpenAI/);
});

test('setup page renders import actions, blockers and drafts escaped, and prefills only non-secret fields', () => {
  const data = snapshot();
  const local = [claude({ baseUrl: 'https://relay.example.com', credential: 'auth-token', model: 'claude-opus-5-5' }), codex({ wireApi: 'chat' })];
  const list = setupList(data, local);
  assert.match(list, /data-setup-import="claude-code"/);
  assert.doesNotMatch(list, /data-setup-import="codex"/);
  assert.match(list, /Responses/);
  assert.match(list, /建议补充的角色/);
  assert.match(list, /data-setup-recommend="3"/);
  const onlyPath = setupList(data, [{ engine: 'codex', path: '/bin/codex', config: null, configError: '无法读取 <x>' }]);
  assert.match(onlyPath, /data-setup-engine="codex"/);
  assert.match(onlyPath, /无法读取 &lt;x&gt;/);

  const draft = localImport(local[0], data).draft;
  const sheet = setupSheet('connection', data, undefined, draft);
  assert.match(sheet, /name="name" value="relay\.example\.com"/);
  assert.doesNotMatch(sheet, /value="local-claude"/);
  assert.match(sheet, /value="https:\/\/relay.example.com"/);
  assert.match(sheet, /<option value="bearer" selected>/);
  assert.match(sheet, /class="setup-notes"/);
  assert.match(sheet, /data-mode="create"/);
  assert.doesNotMatch(sheet, /data-setup-continue/);
  assert.match(setupSheet('connection', data, undefined, draft, { message: 'ok', continueAgent: true }), /data-setup-continue/);
  const agentSheet = setupSheet('agent', data, undefined, { agent: { ...draft.agent, role: '<b>' }, notes: [] });
  assert.match(agentSheet, /value="&lt;b&gt;"/);
  assert.match(agentSheet, /<option value="claude-code" selected>/);
});


test('manual setup recommends only models priced for its saved connection and keeps providers separate', () => {
  const data = snapshot({ pricing: [price('openai-model', 'openai'), price('anthropic-model')], connections: [
    { id:'openai-relay', provider:'openai', apiKeyEnv:'X', headers:{}, pricing:[{model:'relay-model',inputPerMTok:1,outputPerMTok:2}], keyConfigured:true, keySource:'managed' },
    { id:'other-relay', provider:'openai', apiKeyEnv:'Y', headers:{}, pricing:[{model:'other-model',inputPerMTok:1,outputPerMTok:2}], keyConfigured:true, keySource:'managed' },
  ] });
  assert.deepEqual(modelsForConnection(data, 'openai', 'openai-relay'), ['openai-model', 'relay-model']);
  const draft = agentDraftForConnection(data, 'openai-relay');
  assert.equal(draft.agent.provider, 'openai'); assert.equal(draft.agent.engine, 'codex');
  assert.equal(draft.agent.connectionId, 'openai-relay'); assert.equal(draft.agent.model, 'relay-model');
  assert.doesNotMatch(setupSheet('agent', data, undefined, draft), /<option value="other-model"/);
});

test('setup prioritizes manual connection and explains optional local scan before access', () => {
  const list = setupList(snapshot());
  assert.match(list, /无需在本机安装 CLI/);
  assert.match(list, /data-setup-open="connection"/);
  assert.match(list, /配置文件，其中可能包含 Key/);
  assert.ok(list.indexOf('data-setup-open="connection"') < list.indexOf('data-setup-detect'));
  const connection = setupSheet('connection', snapshot());
  assert.match(connection, /name="newPriceModel"/);
  assert.match(connection, /name="newPriceInput"/);
  assert.match(connection, /name="newPriceOutput"/);
  assert.match(setupSheet('agent', snapshot()), /角色预设/);
  assert.match(setupList(snapshot(), [claude({})]), /setup-local" open/);
});

test('setup categories keep providers, agents and projects in separate lists', () => {
  const data = snapshot({ restartRequired:true, connections: [{ id:'internal', name:'我的中转', provider:'anthropic', baseUrl:'https://relay.test/v1', enabled:false, enabledModels:['m'], apiKeyEnv:'K', headers:{}, pricing:[], keyConfigured:true, keySource:'environment' }] });
  const providers = setupList(data, undefined, undefined, 'connection');
  assert.match(providers, /我的中转/); assert.doesNotMatch(providers, /建议补充的角色/);
  assert.match(providers, /relay.test · 已停用 · 1 个启用模型/);assert.match(providers, /待重启生效/);
  assert.doesNotMatch(providers, /data-setup-open="project"/);
  assert.match(setupList(data, undefined, undefined, 'agent'), /建议补充的角色/);
  assert.doesNotMatch(setupList(data, undefined, undefined, 'project'), /data-setup-open="connection"/);
});

test('agent selector groups enabled models by provider and retains the old project path', async () => {
  const { modelRefOptions } = await import('../desktop/src/ui/setup.ts');
  const c = { apiKeyEnv:'K', headers:{}, pricing:[], keyConfigured:true, keySource:'environment', enabled:true };
  const data = snapshot({ pricing: [price('priced', 'openai')], connections: [
    { ...c, id:'a', name:'中转', provider:'openai', baseUrl:'https://one.test/v1', enabledModels:['priced','unpriced'] },
    { ...c, id:'b', name:'中转', provider:'openai', baseUrl:'https://two.test/v1', enabledModels:['unpriced'] },
    { ...c, id:'old', name:'旧连接', provider:'anthropic', models:['legacy'] },
    { ...c, id:'off', name:'停用', provider:'openai', enabled:false, enabledModels:['off-model'] },
  ] });
  assert.deepEqual(modelsForConnection(data, 'openai', 'a'), ['priced','unpriced']);
  assert.deepEqual(modelsForConnection(data, 'openai', 'off'), []);
  const html = modelRefOptions(data, 'codex', { connectionId:'a', model:'unpriced' });
  assert.match(html, /中转 · one\.test/); assert.match(html, /中转 · two\.test/);
  assert.match(html, /待补费用规则，不能执行/); assert.match(html, /沿用项目上游或旧版连接/);
  assert.match(html, /off-model · 不可用/);
  assert.doesNotMatch(html, /value="other-model"/);
  const sheet = setupSheet('agent', data, undefined, { agent:{id:'x',role:'程序员',capabilities:['develop'],engine:'codex',provider:'openai',connectionId:'a',model:'unpriced'}, notes:[] });
  assert.match(sheet, /name="modelRef"/); assert.match(sheet, /&quot;a&quot;,&quot;unpriced&quot;/);
});

test('upgrading an old catalog preselects referenced main and small models and reports affected agents', async () => {
 const { affectedAgents } = await import('../desktop/src/local-setup.ts');
 const connection={id:'old',provider:'anthropic',apiKeyEnv:'K',headers:{},pricing:[],models:['recommended'],keyConfigured:true,keySource:'environment'};
 const agent={id:'coder',role:'程序员',capabilities:['develop'],engine:'claude-code',provider:'anthropic',model:'main',smallModel:'small',connectionId:'old',maxConcurrency:1};
 const data=snapshot({connections:[connection],agents:[agent]});
 const html=setupSheet('connection',data,'old');
 assert.match(html,/升级为启用目录/);assert.match(html,/recommended.*main.*small/);
 assert.deepEqual(affectedAgents(data,'old',true,['recommended','main']).map(a=>a.id),['coder']);
 assert.deepEqual(affectedAgents(data,'old',false,['recommended','main','small']).map(a=>a.id),['coder']);
 assert.deepEqual(affectedAgents(data,'old',true,['recommended','main','small']),[]);
});

test('changing suppliers keeps an unavailable small model visible rather than silently clearing it', async () => {
 const {smallModelChoice}=await import('../desktop/src/local-setup.ts');
 assert.deepEqual(smallModelChoice('haiku',['sonnet']),{models:['sonnet','haiku'],unavailable:true});
 assert.deepEqual(smallModelChoice('haiku',['sonnet','haiku']),{models:['sonnet','haiku'],unavailable:false});
 assert.deepEqual(smallModelChoice('', ['sonnet']),{models:['sonnet'],unavailable:false});
});

test('unknown Codex wire protocol is blocked instead of silently imported', () => {
  assert.match(localImport(codex({ wireApi:'unsupported' }), snapshot()).blocker, /Responses/);
});


test('unsafe local base URL blocks import rather than defaulting to another upstream', () => {
  const proposal = localImport(claude({ skipped:['base-url-unsafe'] }), snapshot());
  assert.match(proposal.blocker, /凭证/);
  assert.equal(proposal.draft, undefined);
});

test('subscription billing: supplier form, project switch and impact texts follow the core confirmation rules', async () => {
  const { diagnosticsRows } = await import('../desktop/src/connection-diagnostics.ts');
  const relay = { id: 'relay', name: '订阅中转', provider: 'anthropic', apiKeyEnv: 'K', headers: {}, pricing: [], enabled: true, enabledModels: ['relay-model'], billing: 'subscription', keyConfigured: true, keySource: 'managed' };
  const data = snapshot({ connections: [relay],
    agents: [{ id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'relay-model', connectionId: 'relay', maxConcurrency: 1 }],
    projects: [{ id: 'p', name: '沙箱', workspaceDir: '/w', limitUsd: 2, repository: null, issuesEnabled: false, subscriptionMetering: false }] });
  const sheet = setupSheet('connection', data, 'relay');
  assert.match(sheet, /<select name="billing" data-billing-original="subscription"><option value="metered">[^<]*<\/option><option value="subscription" selected>/);
  assert.match(sheet, /订阅计量无需单价/, 'subscription models are not reported as missing a price');
  assert.match(setupList(data, undefined, undefined, 'connection'), /订阅计费/);
  assert.doesNotMatch(setupList(data, undefined, undefined, 'agent'), /缺少单价/);
  assert.match(setupSheet('connection', snapshot()), /data-billing-original=""/, 'a new supplier has no original billing to confirm');

  const project = setupSheet('project', data, 'p');
  assert.match(project, /name="subscriptionMetering" data-subscription-original="false">/);
  assert.match(project, /中转 Key 的上限保证/);

  assert.match(billingImpact(data, 'connection', 'relay', 'metered'), /改为按量计费.*受影响 Agent：程序员（coder）；项目：沙箱/);
  assert.match(billingImpact(data, 'project', 'p', true), /不限制调用次数.*受影响 Agent：程序员（coder）/);
  assert.match(billingImpact(snapshot(), 'project', 'p', false), /新尝试将被拒绝。当前没有引用订阅供应商的 Agent/);

  const rows = diagnosticsRows(['relay-model'], ['relay-model'], new Set(), [{ model: 'relay-model', ok: true, kind: 'ok', message: 'OK', latencyMs: 5, metering: 'metered' }], '', false, true);
  assert.match(rows, /订阅计量，金额未知/);
  assert.doesNotMatch(rows, /费用 \$/);
});

