import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, MIGRATIONS } from '../src/task-center/db.ts';
import { DatabaseSync } from 'node:sqlite';
import { DiscussionError, TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, stagePrompt } from '../src/task-center/executor.ts';
import { followUpFor } from '../src/task-center/classifier.ts';
import { ProductFlowExecutor, PLAN_SECTIONS } from '../src/task-center/product.ts';
import { DiscussionService, replyViaProxy, toModelMessages } from '../src/task-center/discussion.ts';
import { GitRepoReader, GitWorkspaces, normalizeRepoPath } from '../src/task-center/git-workspace.ts';
import { maskCodeSecrets, sensitiveFileLabel } from '../src/task-center/delivery-checks.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { DiscussionSchema, DiscussionMessageSchema, TaskEventSchema } from '../src/task-center/api-contract.ts';

const projects = [{ id: 'alpha', name: 'alpha', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} }];
const agentConfigs = [
  { id: 'classifier', role: '分类', capabilities: ['classify'], engine: 'direct', provider: 'anthropic', model: 'm', skills: [], maxConcurrency: 1, projects: ['alpha'] },
  { id: 'pm', role: '产品', capabilities: ['product'], engine: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5', skills: [], maxConcurrency: 1, projects: ['alpha'] },
];
const planText = label => PLAN_SECTIONS.map(name => `## ${name}\n${label}的${name}`).join('\n');

/** 假的产品 CLI：第一次提问；提示词里有讨论记录后出方案 */
function fakeCli() {
  const prompts = [];
  return {
    prompts,
    async run({ workItem, stage, agent, approvals, briefing }) {
      const prompt = stagePrompt(workItem, stage, agent, approvals, briefing);
      prompts.push({ stage: stage.stageKey, prompt });
      if (stage.stageKey !== 'product') return { output: `${stage.stageKey} 完成` };
      if (prompt.includes('工作项讨论区的对话记录')) return { output: `PRODUCT_PLAN_BEGIN\n${planText('重跑')}\nPRODUCT_PLAN_END` };
      return { output: 'PRODUCT_QUESTIONS_BEGIN\n- 导出 CSV 还是 Excel？\nPRODUCT_QUESTIONS_END' };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
}

function harness(t, { model, openRepo, agents = agentConfigs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'discussion-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new AgentRegistry(agents, projects);
  const cli = fakeCli();
  const classify = {
    async run() {
      const classification = { taskType: 'feature', clarity: 'ambiguous', summary: '导出', reasoning: '格式不清', openQuestions: [] };
      return { output: 'feature/ambiguous', followUp: followUpFor(classification) };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  let discussion;
  const scheduler = new TaskScheduler(store, new ProductFlowExecutor(store, new RoutingExecutor({ direct: classify, cli })), projects,
    { agents: registry, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10, externalRuns: () => discussion?.activeRuns ?? [] });
  const access = new ModelAccessRegistry();
  discussion = new DiscussionService({
    store, agents: registry, projects, model, stageRuns: () => scheduler.activeRuns, globalConcurrency: 1,
    modelAccess: { registry: access, anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' },
    openRepo: openRepo ?? (async () => { throw new Error('测试中没有仓库'); }),
  });
  const productStage = id => store.listStageTasks(id).find(stage => stage.stageKey === 'product');
  return { db, store, cli, scheduler, discussion, access, productStage };
}

/** 跑到产品阶段提出澄清问题、停在等待讨论 */
async function waitingForDiscussion(h) {
  const item = h.store.createWorkItem({ projectId: 'alpha', title: '导出报表', goal: '支持导出' });
  await h.scheduler.runUntilIdle();
  return item;
}

test('store: one reply at a time, retry only failed messages, restart marks pending replies failed', async t => {
  const { store } = harness(t);
  const item = store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 't', goal: 'g' });
  assert.throws(() => store.postDiscussion('nope', 'hi'), error => error instanceof DiscussionError && error.status === 404);
  const first = store.postDiscussion(item.id, '你好');
  assert.equal(first.seq, 1);
  assert.equal(first.replyStatus, 'pending');
  assert.throws(() => store.postDiscussion(item.id, '再问一句'), error => error.status === 409);
  assert.throws(() => store.retryDiscussion(item.id), /正在回复/);

  const reply = store.recordDiscussionReply(first.id, { agentId: 'pm', body: '你好，我看了代码', toolCalls: [{ name: 'read_file', input: { path: 'a.ts' } }] });
  assert.equal(reply.seq, 2);
  assert.deepEqual(reply.toolCalls, [{ name: 'read_file', input: { path: 'a.ts' } }]);
  assert.equal(store.getDiscussionMessage(first.id).replyStatus, 'replied');
  assert.equal(store.recordDiscussionReply(first.id, { agentId: 'pm', body: '重复', toolCalls: [] }), undefined, 'a settled message is not replied twice');
  assert.throws(() => store.retryDiscussion(item.id), /没有需要重试/);

  const second = store.postDiscussion(item.id, '第二个问题');
  store.failDiscussionReply(second.id, '预算耗尽');
  assert.equal(store.getDiscussionMessage(second.id).replyError, '预算耗尽');
  assert.equal(store.retryDiscussion(item.id).replyStatus, 'pending');
  assert.equal(store.failPendingDiscussionReplies('核心重启'), 1);
  assert.equal(store.getDiscussionMessage(second.id).replyStatus, 'failed');
  // 失败后的回复不再写入
  assert.equal(store.recordDiscussionReply(second.id, { agentId: 'pm', body: '迟到的回复', toolCalls: [] }), undefined);
  assert.deepEqual(store.listDiscussion(item.id).map(m => m.seq), [1, 2, 3]);
  // 事件可被契约解析，且不进入时间线
  for (const message of store.listDiscussion(item.id)) DiscussionMessageSchema.parse(message);
  assert.ok(store.listWorkItemEvents(item.id).every(event => event.type !== 'discussion.updated'));
});

test('clarification opens the discussion; a plan from the discussion goes through plan review and completes the stage', async t => {
  const calls = [];
  const model = async request => {
    calls.push(request);
    if (calls.length === 1) return '导出 CSV 就够了吗？';
    // 第二次：先交一份缺章节的方案，被工具拒绝后再交完整方案
    await assert.rejects(request.execute('submit_plan', { content: '## 问题\n只有一节' }), /缺少必需章节/);
    assert.match(await request.execute('submit_plan', { content: planText('讨论') }), /已收下/);
    return '已提交第 1 版方案，请审核。';
  };
  const h = harness(t, { model });
  const item = await waitingForDiscussion(h);
  const stage = h.productStage(item.id);
  assert.match(stage.attentionReason, /请在讨论区回答/);
  const [opening] = h.store.listDiscussion(item.id);
  assert.equal(opening.role, 'agent');
  assert.equal(opening.agentId, 'pm');
  assert.match(opening.body, /导出 CSV 还是 Excel？/);
  assert.equal(h.store.discussionStage(item.id).id, stage.id);

  h.discussion.post(item.id, 'Excel 不需要');
  await h.discussion.idle();
  assert.equal(calls[0].tools.map(tool => tool.name).join(','), 'list_files,read_file,search_code,submit_plan');
  assert.match(calls[0].system, /submit_plan/);
  // 对话首条是工作项背景，开场提问是 assistant，管理员的话是 user
  assert.deepEqual(calls[0].messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.match(calls[0].messages[0].text, /工作项：导出报表/);
  assert.equal(h.access.resolve(calls[0].access.token), undefined, 'the token is revoked after the reply');

  h.discussion.post(item.id, '可以，出方案');
  await h.discussion.idle();
  const messages = h.store.listDiscussion(item.id);
  const last = messages.at(-1);
  assert.equal(last.role, 'agent');
  assert.ok(last.artifactId);
  assert.deepEqual(last.toolCalls, [{ name: 'submit_plan', input: {} }]);
  assert.equal(h.store.listArtifacts({ workItemId: item.id, kind: 'clarification' })[0].status, 'superseded');
  const reviewing = h.productStage(item.id);
  assert.equal(reviewing.status, 'needs_attention');
  assert.match(reviewing.attentionReason, /待方案审核：第 1 版/);
  assert.equal(h.store.discussionStage(item.id), undefined, 'no more plan submission while under review');

  const [gate] = h.store.listGates({ stageId: stage.id, status: 'pending' });
  h.store.decideGate(gate.id, 'approved', 'admin');
  assert.equal(h.productStage(item.id).status, 'completed');
  assert.equal(h.store.getArtifact(h.store.getWorkItem(item.id).approvedPlanId).content, planText('讨论'));

  // 审核中或完成后，讨论仍可继续，但不再提供提交方案的工具
  h.discussion.post(item.id, '还有个问题');
  await h.discussion.idle();
  assert.deepEqual(calls.at(-1).tools.map(tool => tool.name), ['list_files', 'read_file', 'search_code']);
});

test('changes requested on a discussed plan reruns the product stage with the discussion transcript', async t => {
  const model = async request => { await request.execute('submit_plan', { content: planText('初版') }); return '提交了'; };
  const h = harness(t, { model });
  const item = await waitingForDiscussion(h);
  h.discussion.post(item.id, '只要 CSV');
  await h.discussion.idle();
  const [gate] = h.store.listGates({ status: 'pending' });
  h.store.decideGate(gate.id, 'changes_requested', 'admin', '加上字段说明');
  await h.scheduler.runUntilIdle();
  const prompt = h.cli.prompts.filter(p => p.stage === 'product').at(-1).prompt;
  assert.match(prompt, /工作项讨论区的对话记录[\s\S]*管理员：只要 CSV/);
  assert.match(prompt, /要求修改：加上字段说明/);
});

test('reply failures: no product agent, model errors, and a plan when the stage moved on are reported and retryable', async t => {
  const none = harness(t, { agents: [agentConfigs[0]], model: async () => 'never' });
  const lonely = none.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 't', goal: 'g' });
  none.discussion.post(lonely.id, '在吗');
  await none.discussion.idle();
  assert.match(none.store.listDiscussion(lonely.id)[0].replyError, /没有具备 product 能力的 Agent/);

  let fail = true;
  const flaky = harness(t, { model: async () => { if (fail) throw new Error('预算不足：' + 'x'.repeat(500)); return '好的'; } });
  const item = flaky.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 't', goal: 'g' });
  flaky.discussion.post(item.id, '问一下');
  await flaky.discussion.idle();
  const failed = flaky.store.listDiscussion(item.id)[0];
  assert.equal(failed.replyStatus, 'failed');
  assert.ok(failed.replyError.length < 320, 'long upstream errors are truncated');
  fail = false;
  flaky.discussion.retry(item.id);
  await flaky.discussion.idle();
  assert.equal(flaky.store.listDiscussion(item.id).at(-1).body, '好的');

  // 模型提交方案前阶段已不在等待讨论：回复整体不写入，消息转失败
  const moved = harness(t, { model: async request => {
    await request.execute('submit_plan', { content: planText('迟到') });
    moved.store.answerClarification(moved.store.listArtifacts({ kind: 'clarification', status: 'pending' })[0].id, ['自己答了']);
    return '提交了';
  } });
  const raced = await waitingForDiscussion(moved);
  moved.discussion.post(raced.id, '出方案');
  await moved.discussion.idle();
  const message = moved.store.listDiscussion(raced.id).at(-1);
  assert.equal(message.role, 'admin');
  assert.match(message.replyError, /不在等待讨论/);
  assert.equal(moved.store.listArtifacts({ workItemId: raced.id, kind: 'plan' }).length, 0);
});

test('stop aborts an in-flight reply and marks it failed', async t => {
  const h = harness(t, { model: request => new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  const item = h.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 't', goal: 'g' });
  h.discussion.post(item.id, '慢慢想');
  await h.discussion.stop();
  assert.match(h.store.listDiscussion(item.id)[0].replyError, /核心停止/);
});

test('interrupting a step aborts only the reply in flight and leaves it retryable', async t => {
  const h = harness(t, { model: request => new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  const item = h.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 't', goal: 'g' });
  assert.equal(h.discussion.interrupt(item.id), undefined, 'nothing to interrupt');
  const message = h.discussion.post(item.id, '慢慢想');
  assert.equal(h.discussion.interrupt(item.id).id, message.id);
  await h.discussion.idle();
  const after = h.store.listDiscussion(item.id)[0];
  assert.deepEqual([after.replyStatus, after.replyError], ['failed', '你打断了这一步']);
  assert.equal(h.store.retryDiscussion(item.id).replyStatus, 'pending', 'it can be retried');
  await h.discussion.stop();
});

test('history mapping merges same-role messages and keeps the newest ones under the size limit', () => {
  const msg = (seq, role, body) => ({ seq, role, body });
  const result = toModelMessages('背景', [msg(1, 'agent', '问题'), msg(2, 'agent', '补充'), msg(3, 'admin', '回答')]);
  assert.deepEqual(result.map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(result[1].text, '问题\n\n补充');
  const long = toModelMessages('背景', [msg(1, 'admin', 'a'.repeat(50_000)), msg(2, 'agent', 'b'.repeat(20_000)), msg(3, 'admin', '最新')]);
  assert.ok(!long.some(m => m.text.includes('aaaa')), 'the oldest message is dropped');
  assert.equal(long.at(-1).text, '最新');
});

test('git reader: committed code only, sensitive files refused, secrets masked, paths confined', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# 示例\n导出功能\n');
  writeFileSync(join(repo, 'src', 'export.ts'), Array.from({ length: 450 }, (_, i) => i === 0 ? 'export function toCsv() {}' : `// line ${i + 1}`).join('\n'));
  writeFileSync(join(repo, 'src', 'aws.ts'), 'const key = "AKIAABCDEFGHIJKLMNOP";\n');
  writeFileSync(join(repo, '.env'), 'TOKEN=committed-secret\n');
  writeFileSync(join(repo, '.git-credentials'), 'https://user:very-secret@git.example\n');
  writeFileSync(join(repo, '.ENV'), 'UPPER_ENV_SECRET=secret\n');
  writeFileSync(join(repo, 'src', 'keys.json'), '-----' + 'BEGIN PRIVATE' + ' KEY-----\nPRIVATE_BODY_SENTINEL\n-----END PRIVATE' + ' KEY-----\n');
  writeFileSync(join(repo, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_123456789012345678901234567890\n');
  writeFileSync(join(repo, 'src', 'multiline.ts'), Array.from({length: 30}, (_, i) => `  line ${i + 1}`).join('\n'));
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  writeFileSync(join(repo, 'uncommitted.ts'), 'export const draft = 1;\n');

  const reader = await GitRepoReader.open(new GitWorkspaces(join(dir, 'data')), 'alpha', repo, 'HEAD', maskCodeSecrets, sensitiveFileLabel);
  const root = await reader.list();
  assert.match(root, /README\.md/);
  assert.match(root, /^src\/$/m);
  assert.doesNotMatch(root, /uncommitted/);
  assert.match(await reader.list('src'), /src\/export\.ts/);
  const file = await reader.read('src/export.ts');
  assert.match(file, /^1\texport function toCsv/);
  assert.match(file, /只显示第 1～400 行/);
  assert.match(await reader.read('./src/export.ts', 449), /^449\t\/\/ line 449/);
  await assert.rejects(reader.read('.env'), /环境变量文件，不读取/);
  await assert.rejects(reader.read('.npmrc'), /凭证配置文件，不读取/);
  await assert.rejects(reader.read('.git-credentials'), /凭证配置文件，不读取/);
  await assert.rejects(reader.read('.ENV'), /环境变量文件，不读取/);
  await assert.rejects(reader.read('src/keys.json'), /包含私钥，不读取/);
  assert.equal(await reader.search('PRIVATE_BODY_SENTINEL'), '没有找到匹配');
  assert.match(await reader.read('src/multiline.ts'), /30\t  line 30/);
  assert.equal(await reader.search('npm_123456789012345678901234567890'), '没有找到匹配');
  await assert.rejects(reader.read('uncommitted.ts'), /文件不存在/);
  await assert.rejects(reader.read('../outside'), /路径无效/);
  assert.doesNotMatch(await reader.read('src/aws.ts'), /AKIAABCDEFGHIJKLMNOP/);
  assert.match(await reader.search('tocsv'), /src\/export\.ts:1:export function toCsv/);
  assert.equal(await reader.search('committed-secret'), '没有找到匹配', 'matches inside sensitive files are hidden');
  assert.equal(await reader.search('no-such-text'), '没有找到匹配');
  assert.throws(() => normalizeRepoPath('/etc/passwd/../x'), /路径无效/);
  assert.equal(normalizeRepoPath('/src/'), 'src');
});

/** 假的上游：按顺序返回预设响应，记录收到的请求体 */
async function fakeUpstream(t, responses) {
  const bodies = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      bodies.push({ url: req.url, body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(responses[bodies.length - 1]));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { bodies, origin: `http://127.0.0.1:${server.address().port}` };
}

test('SDK tool loops: Anthropic tool_use → tool_result and OpenAI function_call → function_call_output', async t => {
  const executed = [];
  const execute = async (name, input) => { executed.push([name, input]); if (input.path === 'missing') throw new Error('文件不存在'); return '1\texport function toCsv() {}'; };
  const tools = [{ name: 'read_file', description: 'd', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }];
  const usage = { input_tokens: 1, output_tokens: 1 };

  const anthropic = await fakeUpstream(t, [
    { id: 'm1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', usage,
      content: [{ type: 'text', text: '我看看' }, { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'src/export.ts' } }, { type: 'tool_use', id: 'tu2', name: 'read_file', input: { path: 'missing' } }] },
    { id: 'm2', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: '现在只有 CSV。' }] },
  ]);
  const text = await replyViaProxy({
    agent: { provider: 'anthropic', model: 'claude-opus-5-5' }, access: { token: 'tok', anthropicBaseUrl: anthropic.origin, openaiBaseUrl: '' },
    system: 's', messages: [{ role: 'user', text: '导出是什么格式？' }], tools, execute, signal: new AbortController().signal,
  });
  assert.equal(text, '现在只有 CSV。');
  assert.equal(anthropic.bodies[0].url, '/v1/messages');
  assert.equal(anthropic.bodies[0].body.tools[0].input_schema.required[0], 'path');
  const results = anthropic.bodies[1].body.messages.at(-1).content;
  assert.deepEqual(results.map(r => [r.tool_use_id, Boolean(r.is_error)]), [['tu1', false], ['tu2', true]]);
  assert.match(results[1].content, /工具调用失败：文件不存在/);

  const openai = await fakeUpstream(t, [
    { id: 'r1', object: 'response', status: 'completed', model: 'gpt', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: [{ type: 'reasoning', id: 'rs1', summary: [] }, { type: 'function_call', id: 'fc1', call_id: 'call1', name: 'read_file', arguments: '{"path":"src/export.ts"}', status: 'completed' }] },
    { id: 'r2', object: 'response', status: 'completed', model: 'gpt', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: [{ type: 'message', id: 'msg1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '只有 CSV。', annotations: [] }] }] },
  ]);
  const reply = await replyViaProxy({
    agent: { provider: 'openai', model: 'gpt' }, access: { token: 'tok', anthropicBaseUrl: '', openaiBaseUrl: `${openai.origin}/v1` },
    system: 's', messages: [{ role: 'user', text: '导出？' }], tools, execute, signal: new AbortController().signal,
  });
  assert.equal(reply, '只有 CSV。');
  assert.equal(openai.bodies[0].url, '/v1/responses');
  const input = openai.bodies[1].body.input;
  // 推理条目与函数调用原样交回，紧跟函数结果
  assert.deepEqual(input.slice(1).map(item => item.type), ['reasoning', 'function_call', 'function_call_output']);
  assert.equal(input.at(-1).call_id, 'call1');
  assert.deepEqual(executed.map(([, input]) => input.path), ['src/export.ts', 'missing', 'src/export.ts']);
});

test('Anthropic tool loop sends back only standard block fields, dropping relay extras such as _inputJson', async t => {
  const tools = [{ name: 'list_tasks', description: 'd', parameters: { type: 'object', properties: {}, additionalProperties: false } }];
  const usage = { input_tokens: 1, output_tokens: 1 };
  // 中转对无参数的工具调用附带 `_inputJson: ""`，原样交回会被官方接口以 Extra inputs are not permitted 拒绝
  const upstream = await fakeUpstream(t, [
    { id: 'm1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', usage,
      content: [{ type: 'text', text: '先看任务', citations: null, relayNote: 'x' }, { type: 'tool_use', id: 'tu1', name: 'list_tasks', input: {}, caller: { type: 'direct' }, _inputJson: '' }] },
    { id: 'm2', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: '没有任务。' }] },
  ]);
  const text = await replyViaProxy({
    agent: { provider: 'anthropic', model: 'claude-opus-5-5' }, access: { token: 'tok', anthropicBaseUrl: upstream.origin, openaiBaseUrl: '' },
    system: 's', messages: [{ role: 'user', text: '有哪些任务？' }], tools, execute: async () => '[]', signal: new AbortController().signal,
  });
  assert.equal(text, '没有任务。');
  assert.deepEqual(upstream.bodies[1].body.messages[1], {
    role: 'assistant',
    content: [{ type: 'text', text: '先看任务' }, { type: 'tool_use', id: 'tu1', name: 'list_tasks', input: {} }],
  });
});

test('HTTP: read, post, conflict while replying, retry, auth and event schema', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let failNext = false;
  const h = harness(t, { model: async () => { await gate; if (failNext) throw new Error('模拟失败'); return '收到'; } });
  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects, discussion: h.discussion, ledger: new UsageLedger(h.db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const call = async (path, init = {}, auth = token) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' } });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };
  const item = await waitingForDiscussion(h);
  const path = `/work-items/${item.id}/discussion`;
  assert.equal((await call(path, {}, 'bad')).status, 401);
  assert.equal((await call('/work-items/nope/discussion')).status, 404);
  const openapi = await call('/openapi.json');
  for (const status of ['404', '503']) {
    assert.ok(openapi.body.paths['/api/v1/work-items/{id}/discussion'].post.responses[status]);
    assert.ok(openapi.body.paths['/api/v1/work-items/{id}/discussion/retry'].post.responses[status]);
  }
  const initial = await call(path);
  DiscussionSchema.parse(initial.body);
  assert.equal(initial.body.canSubmitPlan, true);
  assert.equal(initial.body.messages.length, 1);
  assert.equal((await call(path, { method: 'POST', body: JSON.stringify({ body: '  ' }) })).status, 400);
  const posted = await call(path, { method: 'POST', body: JSON.stringify({ body: 'CSV 就行' }) });
  assert.equal(posted.status, 202);
  assert.equal(posted.body.replyStatus, 'pending');
  assert.equal((await call(path, { method: 'POST', body: JSON.stringify({ body: '再问' }) })).status, 409);
  assert.equal((await call(`${path}/retry`, { method: 'POST' })).status, 409);
  release();
  await h.discussion.idle();
  const after = await call(path);
  assert.deepEqual(after.body.messages.map(m => m.role), ['agent', 'admin', 'agent']);
  failNext = true;
  assert.equal((await call(path, { method: 'POST', body: JSON.stringify({ body: '请重试' }) })).status, 202);
  await h.discussion.idle();
  assert.equal((await call(path)).body.messages.filter(m => m.role === 'admin').at(-1).replyStatus, 'failed');
  failNext = false;
  assert.equal((await call(`${path}/retry`, { method: 'POST' })).status, 202);
  await h.discussion.idle();
  assert.equal((await call(path)).body.messages.filter(m => m.role === 'admin').at(-1).replyStatus, 'replied');
  for (const event of h.store.listEventsAfter(0).filter(event => event.type === 'discussion.updated')) TaskEventSchema.parse(event);
});


test('discussion replies share project, agent and global concurrency with stages', async t => {
  let release; const waiting = new Promise(resolve => { release = resolve; });
  let started = 0;
  const h = harness(t, { model: async () => { started++; await waiting; return 'done'; } });
  const a = h.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 'a', goal: 'a' });
  const b = h.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 'b', goal: 'b' });
  h.discussion.post(a.id, 'one');
  h.discussion.post(b.id, 'two');
  assert.equal(started, 1);
  assert.match(h.store.listDiscussion(b.id)[0].replyError, /并发已满/);
  release(); await h.discussion.idle();
  h.discussion.retry(b.id); await h.discussion.idle();
  assert.equal(started, 2);
  assert.equal(h.store.listDiscussion(b.id)[0].replyStatus, 'replied');
});

test('search queries are not persisted in tool call summaries', async t => {
  const secret = 'npm_123456789012345678901234567890';
  const h = harness(t, { openRepo: async () => ({ commit: 'abc', search: async () => '没有找到匹配' }),
    model: async request => { await request.execute('search_code', { query: secret }); return 'done'; } });
  const item = h.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 't', goal: 'g' });
  h.discussion.post(item.id, 'search'); await h.discussion.idle();
  assert.doesNotMatch(JSON.stringify(h.store.listDiscussion(item.id)), new RegExp(secret));
});


test('v18 migration backs up existing tasks and preserves them while creating discussion storage', t => {
  const dir = mkdtempSync(join(tmpdir(), 'discussion-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.db'); const old = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(m => m.version <= 18)) old.exec(migration.sql);
  old.exec(`PRAGMA user_version = 18; INSERT INTO work_items (id, project_id, template, title, goal, status, created_at, updated_at)
    VALUES ('w', 'alpha', 'standalone-test', '原任务', 'goal', 'pending', '2026-01-01', '2026-01-01')`);
  old.close();
  const { db, backupPath } = openDatabase(path);
  assert.ok(backupPath && existsSync(backupPath));
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 18); backup.close();
  const store = new TaskStore(db); assert.equal(store.getWorkItem('w').title, '原任务');
  assert.equal(store.postDiscussion('w', '你好').replyStatus, 'pending');
  db.close();
  const reopened = openDatabase(path).db;
  assert.equal(new TaskStore(reopened).failPendingDiscussionReplies('核心重启'), 1);
  assert.equal(new TaskStore(reopened).listDiscussion('w')[0].replyStatus, 'failed');
  reopened.close();
});


test('a running discussion reserves the scheduler slot until the reply finishes', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const h = harness(t, { agents: [...agentConfigs, { id: 'tester', role: '测试', capabilities: ['test'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], maxConcurrency: 1, projects: ['alpha'] }], model: async () => { await gate; return 'done'; } });
  const a = h.store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: 'a', goal: 'a' });
  h.discussion.post(a.id, 'question');
  await h.scheduler.tick();
  assert.equal(h.scheduler.running.length, 0);
  assert.ok(h.store.listReadyStages('alpha').length > 0);
  release(); await h.discussion.idle();
  await h.scheduler.runUntilIdle();
  assert.equal(h.scheduler.running.length, 0);
  assert.ok(h.store.listStageTasks(a.id).some(stage => stage.attempts > 0));
});


test('discussion status revisions remain ordered when changes occur in the same millisecond', t => {
  const dir = mkdtempSync(join(tmpdir(), 'discussion-time-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'db')); t.after(() => db.close());
  const store = new TaskStore(db, () => 1700000000000);
  const item = store.createWorkItem({projectId: 'alpha', template: 'standalone-test', title: 't', goal: 'g'});
  const initial = store.postDiscussion(item.id, 'hi');
  store.failDiscussionReply(initial.id, 'busy');
  const failed = store.getDiscussionMessage(initial.id);
  const retried = store.retryDiscussion(item.id);
  assert.ok(initial.updatedAt < failed.updatedAt && failed.updatedAt < retried.updatedAt);
});
