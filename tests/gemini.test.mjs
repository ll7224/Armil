import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTaskCenterConfig, upstreamAuthHeaders } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createModelProxyServer, ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { extractUsage, UsageAccumulator } from '../src/task-center/model-usage.ts';
import { GeminiEventParser } from '../src/cli/gemini-parser.ts';
import { workerCommand, workerEnv } from '../src/task-center/worker-command.ts';
import { geminiModelEnv, modelAccessEnv } from '../src/task-center/executor.ts';
import { SetupService } from '../src/task-center/setup.ts';
import { ConnectionDiagnostics, ConnectionDiagnosticsSchema } from '../src/task-center/connection-diagnostics.ts';
import { ConnectionDiagnosticsResultSchema } from '../src/task-center/api-contract.ts';

const GOOGLE_KEY = 'test-google-key-123';

/** Gemini 用量：提示 1200 其中 1000 命中缓存，工具结果 30，输出 40 + 思考 10 */
const GEMINI_USAGE = { promptTokenCount: 1200, cachedContentTokenCount: 1000, toolUsePromptTokenCount: 30, candidatesTokenCount: 40, thoughtsTokenCount: 10, totalTokenCount: 1280 };
/** 价格（美元 / 百万 token）：输入 1.25、输出 10、缓存读 0.125 → 230×1.25 + 50×10 + 1000×0.125 = 912.5 → 913 微美元 */
const pricing = [{ provider: 'google', model: 'gemini-test', inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: 0.125 }];

const sseChunk = data => `data: ${JSON.stringify(data)}\r\n\r\n`;

test('config: gemini-cli runs only with Google models, direct cannot use Google yet, and smallModel is allowed', () => {
  const base = { projects: [{ id: 'p', name: 'p', workspaceDir: '.', models: { google: { apiKeyEnv: 'GOOGLE_KEY' } } }] };
  const agent = { id: 'g', role: '程序员', capabilities: ['develop'], engine: 'gemini-cli', provider: 'google', model: 'gemini-test', smallModel: 'gemini-small' };
  const config = parseTaskCenterConfig({ ...base, agents: [agent] }, '/');
  assert.equal(config.agents[0].smallModel, 'gemini-small');
  assert.throws(() => parseTaskCenterConfig({ ...base, agents: [{ ...agent, provider: 'anthropic' }] }, '/'), /gemini-cli 只能搭配 google/);
  assert.throws(() => parseTaskCenterConfig({ ...base, agents: [{ ...agent, engine: 'direct', smallModel: undefined, capabilities: ['classify'] }] }, '/'), /direct 引擎暂不支持 google/);
  assert.throws(() => parseTaskCenterConfig({ ...base, agents: [{ ...agent, engine: 'codex', provider: 'openai' }] }, '/'), /smallModel 只对 claude-code 与 gemini-cli/);
  // Gemini 默认用 x-goog-api-key；中转可改为 Bearer；x-goog-api-key 不能写进固定请求头
  assert.deepEqual(upstreamAuthHeaders('google', { headers: {} }, 'k'), { 'x-goog-api-key': 'k' });
  assert.deepEqual(upstreamAuthHeaders('google', { auth: 'bearer', headers: {} }, 'k'), { authorization: 'Bearer k' });
  assert.throws(() => parseTaskCenterConfig({ projects: [{ id: 'p', name: 'p', workspaceDir: '.', models: { google: { apiKeyEnv: 'K', headers: { 'X-Goog-Api-Key': 'x' } } } }] }, '/'), /由代理设置/);
});

test('usage: Gemini usageMetadata counts cache hits and tool results as input, thoughts as output; SSE and JSON arrays', () => {
  assert.deepEqual(extractUsage('google', { usageMetadata: GEMINI_USAGE }),
    { inputTokens: 230, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 0 });
  const stream = new UsageAccumulator('google', true);
  stream.push(Buffer.from(sseChunk({ candidates: [], usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 1000 } })));
  stream.push(Buffer.from(sseChunk({ candidates: [], usageMetadata: GEMINI_USAGE })));
  assert.deepEqual(stream.finish(), { inputTokens: 230, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 0 }, 'the last chunk carries the final totals');
  const array = new UsageAccumulator('google', false);
  array.push(Buffer.from(JSON.stringify([{ usageMetadata: { promptTokenCount: 10 } }, { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } }])));
  assert.deepEqual(array.finish(), { inputTokens: 10, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(new UsageAccumulator('google', false).finish(), undefined, 'a response without usage is unmeterable');
});

test('stream parser: Gemini CLI stream-json becomes the same tool, stats and result events as other engines', () => {
  // 行内容取自 Gemini CLI 0.66.0 headless 实际输出
  const lines = [
    '{"type":"init","timestamp":"t","session_id":"s1","model":"gemini-test"}',
    '{"type":"message","timestamp":"t","role":"user","content":"写文件并提交"}',
    '{"type":"message","timestamp":"t","role":"assistant","content":"先写文件。","delta":true}',
    '{"type":"tool_use","timestamp":"t","tool_name":"write_file","tool_id":"w1","parameters":{"file_path":"out.txt","content":"hi"}}',
    '{"type":"tool_result","timestamp":"t","tool_id":"w1","status":"success"}',
    '{"type":"tool_use","timestamp":"t","tool_name":"run_shell_command","tool_id":"b1","parameters":{"command":"git commit -m x"}}',
    '{"type":"tool_result","timestamp":"t","tool_id":"b1","status":"error","output":"Tool execution denied by policy.","error":{"type":"policy_violation"}}',
    '{"type":"error","timestamp":"t","severity":"warning","message":"retrying"}',
    '{"type":"message","timestamp":"t","role":"assistant","content":"已写入 ","delta":true}',
    '{"type":"message","timestamp":"t","role":"assistant","content":"out.txt。","delta":true}',
    '{"type":"result","timestamp":"t","status":"success","stats":{"total_tokens":260,"input_tokens":200,"output_tokens":40,"cached":80,"input":120,"duration_ms":67,"tool_calls":2}}',
    'not json',
  ];
  const parser = new GeminiEventParser();
  const events = lines.flatMap(line => parser.parseEvents(line));
  const stats = { durationMs: 67, totalTokens: 260, inputTokens: 120, outputTokens: 40, cacheReadTokens: 80 };
  assert.deepEqual(events, [
    { type: 'session', sessionId: 's1' },
    { type: 'tool_start', toolUseId: 'w1', toolName: 'Write', label: '写入文件', detail: 'out.txt' },
    { type: 'tool_end', toolUseId: 'w1', failed: false },
    { type: 'tool_start', toolUseId: 'b1', toolName: 'Bash', label: '运行命令', detail: 'git commit -m x' },
    { type: 'tool_end', toolUseId: 'b1', failed: true },
    { type: 'stats', stats },
    { type: 'result', answer: '已写入 out.txt。', sessionId: 's1', stats },
  ]);

  const failing = new GeminiEventParser();
  assert.deepEqual(failing.parseEvents('{"type":"error","severity":"error","message":"配额用尽"}'), [{ type: 'error', message: '配额用尽' }]);
  assert.deepEqual(failing.parseEvents('{"type":"result","status":"error","error":{"type":"FatalAuthenticationError","message":"鉴权失败"}}').at(-1), { type: 'error', message: '鉴权失败' });

  // 最后一轮只有工具调用、没有文字时，用最近一段文字作为总结
  const quiet = new GeminiEventParser();
  for (const line of ['{"type":"message","role":"assistant","content":"做完了","delta":true}', '{"type":"tool_use","tool_name":"glob","tool_id":"g1","parameters":{"pattern":"*.ts"}}'])
    quiet.parseEvents(line);
  assert.equal(quiet.parseEvents('{"type":"result","status":"success","stats":{}}').at(-1).answer, '做完了');
});

/** 假 Gemini 上游：记录请求路径与请求头，按模型名返回 SSE 或 JSON */
async function fakeGemini(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, headers: req.headers, body });
    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk({ candidates: [{ content: { role: 'model', parts: [{ text: '你' }] } }], usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 1000 } }));
      return res.end(sseChunk({ candidates: [{ content: { role: 'model', parts: [{ text: '好' }] }, finishReason: 'STOP' }], usageMetadata: GEMINI_USAGE }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.includes(':countTokens') ? { totalTokens: 5 } : { candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }], usageMetadata: GEMINI_USAGE }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

async function proxyHarness(t, { allowedModels } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const upstream = await fakeGemini(t);
  const project = { id: 'p', name: 'p', workspaceDir: dir, maxConcurrency: 1, models: {} };
  const ledger = new UsageLedger(db);
  const access = new ModelAccessRegistry();
  const pauses = [];
  const proxy = createModelProxyServer({ config: { projects: [project], pricing }, ledger, access, env: { GOOGLE_KEY },
    onPause: (context, reason, kind) => pauses.push({ reason, kind }) });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const connection = { connectionId: 'gemini', provider: 'google', upstream: { baseUrl: `${upstream.base}/relay`, apiKeyEnv: 'GOOGLE_KEY', headers: {} }, ...(allowedModels ? { allowedModels } : {}) };
  const token = access.issue({ projectId: 'p', workItemId: 'w1', stageId: 's1', attempt: 1, connection });
  return { ledger, pauses, upstream, origin: `http://127.0.0.1:${proxy.address().port}`, token };
}

/** 以 Gemini CLI 的方式调用代理：x-goog-api-key 带临时令牌 */
const callGemini = (h, path, body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, headers = {}) => fetch(`${h.origin}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': h.token, ...headers }, body: JSON.stringify(body),
});

test('model proxy: Gemini SSE takes the model from the path, injects the real key, strips ?key= and books usage', async t => {
  const h = await proxyHarness(t);
  const res = await callGemini(h, `/google/v1beta/models/gemini-test:streamGenerateContent?alt=sse&key=${h.token}`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /你[\s\S]*好/, 'the stream is relayed');
  const [upstream] = h.upstream.requests;
  assert.equal(upstream.path, '/relay/v1beta/models/gemini-test:streamGenerateContent?alt=sse', 'relay prefix kept, key query dropped');
  assert.equal(upstream.headers['x-goog-api-key'], GOOGLE_KEY);
  assert.ok(!JSON.stringify(upstream).includes(h.token), 'the attempt token never reaches upstream');

  const summary = h.ledger.summary('p');
  assert.equal(summary.recent[0].provider, 'google');
  assert.equal(summary.recent[0].model, 'gemini-test');
  assert.equal(summary.recent[0].connectionId, 'gemini');
  assert.deepEqual([summary.recent[0].inputTokens, summary.recent[0].outputTokens, summary.recent[0].cacheReadTokens], [230, 50, 1000]);
  assert.equal(summary.costUsd, 0.000913);

  // countTokens 免费，不记账；未在价格表的模型照常转发，费用未知
  assert.equal((await callGemini(h, '/google/v1beta/models/gemini-test:countTokens')).status, 200);
  assert.equal(h.ledger.summary('p').recent.length, 1);
  assert.equal((await callGemini(h, '/google/v1beta/models/gemini-unpriced:generateContent')).status, 200);
  assert.equal(h.ledger.summary('p').recent[0].costUsd, null);
});

test('model proxy: Gemini calls outside the allowed models pause the stage; unknown paths and bad tokens are refused', async t => {
  const h = await proxyHarness(t, { allowedModels: ['gemini-test'] });
  const denied = await callGemini(h, '/google/v1beta/models/gemini-3-flash-preview:generateContent');
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.status, 'PERMISSION_DENIED');
  assert.deepEqual(h.pauses.map(pause => pause.kind), ['model_not_enabled']);
  assert.equal(h.upstream.requests.length, 0);

  for (const path of ['/google/v1beta/models/gemini-test:embedContent', '/google/v1beta/models/..%2Fx:generateContent', '/google/v1beta/files']) {
    assert.equal((await callGemini(h, path)).status, 404, path);
  }
  const unauthorized = await callGemini(h, '/google/v1beta/models/gemini-test:generateContent', undefined, { 'x-goog-api-key': 'wrong' });
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).error.status, 'UNAUTHENTICATED');
  assert.equal(h.upstream.requests.length, 0);
});

test('worker: Gemini CLI runs headless without skipping permissions and only sees the proxy address and attempt token', () => {
  const agent = { id: 'g', engine: 'gemini-cli', provider: 'google', model: 'gemini-test', smallModel: 'gemini-small' };
  const worker = parseTaskCenterConfig({ projects: [{ id: 'p', name: 'p', workspaceDir: '.' }] }, '/').worker;
  const command = workerCommand(agent, '提示词', worker, 'http://gw:7421/openai/v1');
  assert.deepEqual(command, ['gemini', '-p', '提示词', '--output-format', 'stream-json', '--model', 'gemini-test', '--approval-mode', 'default', '--skip-trust']);
  assert.ok(!command.some(arg => /yolo|dangerously|auto_edit/.test(arg)));

  const access = { token: 'aos_px_t', anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1', googleBaseUrl: 'http://127.0.0.1:7421/google' };
  const env = workerEnv(access, 'agent-os-gateway');
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, 'http://agent-os-gateway:7421/google');
  assert.equal(env.GEMINI_API_KEY, 'aos_px_t');
  assert.deepEqual(geminiModelEnv(agent), { AGENT_OS_GEMINI_MODEL: 'gemini-test', AGENT_OS_GEMINI_SMALL_MODEL: 'gemini-small' });
  assert.deepEqual(geminiModelEnv({ ...agent, smallModel: undefined }).AGENT_OS_GEMINI_SMALL_MODEL, 'gemini-test');
  assert.deepEqual(geminiModelEnv({ ...agent, engine: 'codex' }), {});
  assert.equal(modelAccessEnv(access).GEMINI_API_KEY, 'aos_px_t');
  assert.equal(workerEnv({ ...access, googleBaseUrl: undefined }, 'gw').GOOGLE_GEMINI_BASE_URL, undefined);
});

test('worker image: Gemini system settings pin every model alias through env vars and keep telemetry off; policy denies web tools', () => {
  const settings = JSON.parse(readFileSync(new URL('../docker/worker/gemini/settings.json', import.meta.url), 'utf8'));
  assert.equal(settings.security.auth.selectedType, 'gemini-api-key');
  assert.equal(settings.privacy.usageStatisticsEnabled, false);
  assert.equal(settings.telemetry.enabled, false);
  assert.equal(settings.general.enableAutoUpdate, false);
  const pins = settings.modelConfigs.customOverrides;
  assert.ok(pins.every(pin => ['${AGENT_OS_GEMINI_MODEL}', '${AGENT_OS_GEMINI_SMALL_MODEL}'].includes(pin.modelConfig.model)));
  assert.ok(pins.some(pin => pin.match.model === 'base') && pins.some(pin => pin.match.model === 'chat-base'));
  const policy = readFileSync(new URL('../docker/worker/gemini/policies/agent-os.toml', import.meta.url), 'utf8');
  assert.match(policy, /run_shell_command/);
  assert.doesNotMatch(policy.split('\n').filter(line => !line.startsWith('#')).join('\n'), /web_fetch|google_web_search|"\*"/);
});

function diagnosticsHarness(t, fetchImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-diag-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = { dataDir: join(dir, 'data'), projects: [{ id: 'p', name: 'p', workspaceDir: dir }], pricing: [{ provider: 'google', model: 'gemini-test', inputPerMTok: 1, outputPerMTok: 2 }] };
  const path = join(dir, 'config.json'); writeFileSync(path, JSON.stringify(source));
  const config = parseTaskCenterConfig(source, process.cwd());
  const { db } = openDatabase(join(dir, 'db')); t.after(() => db.close());
  const setup = new SetupService(path, config, 'disabled', { ENV_KEY: GOOGLE_KEY });
  const ledger = new UsageLedger(db);
  const service = new ConnectionDiagnostics({ setup, config, ledger, fetchImpl });
  const draft = overrides => ConnectionDiagnosticsSchema.parse({ revision: setup.view().revision, mode: 'create',
    connection: { id: 'gemini', provider: 'google', apiKeyEnv: 'ENV_KEY', baseUrl: 'https://relay.test' }, action: 'models', ...overrides });
  return { service, draft, ledger };
}

const jsonResponse = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('diagnostics: Gemini model list follows page tokens and keeps only generateContent models; probe uses generateContent', async t => {
  const calls = [];
  const h = diagnosticsHarness(t, async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'GET') return jsonResponse(calls.length === 1
      ? { models: [{ name: 'models/gemini-test', supportedGenerationMethods: ['generateContent', 'countTokens'] }, { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'p2' }
      : { models: [{ name: 'models/gemini-small', supportedGenerationMethods: ['generateContent'] }] });
    return jsonResponse({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: 'OK' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } });
  });
  const catalog = await h.service.run(h.draft());
  assert.deepEqual(catalog.models, ['gemini-test', 'gemini-small']);
  assert.equal(calls[0].url, 'https://relay.test/v1beta/models?pageSize=1000');
  assert.match(calls[1].url, /pageToken=p2/);
  assert.equal(calls[0].init.headers['x-goog-api-key'], GOOGLE_KEY);
  assert.ok(!JSON.stringify(catalog).includes(GOOGLE_KEY));

  const probe = await h.service.run(h.draft({ action: 'probe', projectId: 'p', models: ['gemini-test'] }));
  assert.equal(probe.ok, true, probe.message);
  assert.equal(calls.at(-1).url, 'https://relay.test/v1beta/models/gemini-test:generateContent');
  assert.equal(probe.results[0].usage.outputTokens, 2);
  assert.equal(h.ledger.summary('p').recent[0].provider, 'google');
  ConnectionDiagnosticsResultSchema.parse(probe);

  const bad = await h.service.run(h.draft({ action: 'probe', projectId: 'p', models: ['../x'] }));
  assert.equal(bad.results[0].kind, 'protocol');
});
