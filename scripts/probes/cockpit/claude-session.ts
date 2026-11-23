/** CK-01：真实本机 Claude + 真实 relay + 假模型，核对回显、按轮阅读和后续输入。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../../../src/task-center/db.js';
import { TaskStore } from '../../../src/task-center/store.js';
import { TaskScheduler } from '../../../src/task-center/scheduler.js';
import { AgentRegistry } from '../../../src/task-center/agents.js';
import { LocalStageExecutor } from '../../../src/task-center/local-executor.js';
import { parseTaskCenterConfig } from '../../../src/task-center/config.js';

const root = mkdtempSync(join(tmpdir(), 'cockpit-native-'));
const source = join(root, 'source'); mkdirSync(source);
const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { stdio: 'ignore' });
git('init'); git('config', 'user.email', 'probe@example.invalid'); git('config', 'user.name', 'Cockpit probe');
writeFileSync(join(source, 'README.md'), 'COCKPIT_NATIVE_READ_OK\n'); git('add', '.'); git('commit', '-m', 'fixture');
let calls = 0;
let steerReachedModel = false;
const model = createServer((request, response) => {
  let raw = '';
  request.on('data', bytes => { raw += bytes; });
  request.on('end', () => {
    const body = JSON.parse(raw || '{}');
    if (request.url?.includes('count_tokens')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"input_tokens":1}'); return; }
    if (!request.url?.startsWith('/v1/messages')) { response.writeHead(404); response.end(); return; }
    calls++;
    const last = body.messages?.at(-1);
    const gotResult = Array.isArray(last?.content) && last.content.some((block: { type: string }) => block.type === 'tool_result');
    steerReachedModel ||= JSON.stringify(body.messages).includes('NATIVE_STEER');
    const hasCommand = JSON.stringify(body.messages).includes('NATIVE_COMMAND_DONE');
    const tool = !gotResult && body.tools?.some((tool: { name: string }) => tool.name === 'Read') ? 'Read'
      : gotResult && !hasCommand ? 'Bash' : undefined;
    const lastUserText = [...body.messages].reverse().find(message => message.role === 'user' && /NATIVE_(DONE|QUESTION):/.test(JSON.stringify(message.content)));
    const waiting = JSON.stringify(lastUserText).includes('NATIVE_QUESTION');
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const sse = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    sse('message_start', { message: { id: `native_${calls}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    const text = `读取核对完成。\n状态：${waiting ? '等你回答' : '完成'}`;
    sse('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: `toolu_native_${calls}`, name: tool, input: {} } : { type: 'text', text: '' } });
    sse('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool === 'Read' ? { file_path: 'README.md' }
      : { command: `node -e "setTimeout(()=>process.stdout.write('NATIVE_COMMAND_DONE'),1500)"`, description: 'short disposable wait for steering probe' }) } : { type: 'text_delta', text } });
    sse('content_block_stop', { index: 0 });
    sse('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
    sse('message_stop', {}); response.end();
  });
});
await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
const port = (model.address() as { port: number }).port;
const fakeEnv = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: '{{SECRET_7hcnwnw4}}', ANTHROPIC_AUTH_TOKEN: '{{SECRET_7hcnwnw4}}',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'Probe', workspaceDir: source }],
  // This probes steering, not the auto classifier (covered separately by P3).
  // Use the explicit disposable Bash allowlist so a fake classifier outage cannot erase the running-tool window.
  agents: [{ id: 'claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'claude-sonnet-4-6', permissionMode: 'default', capabilities: ['develop'], projects: ['p'] }] }, root);
const { db } = openDatabase(join(root, 'core.db'));
const store = new TaskStore(db);
const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: ['claude', '--settings', JSON.stringify({ env: fakeEnv, permissions: { allow: ['Bash'] } }), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'] });
const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'native-probe', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 1 });
const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'NATIVE_DONE', goal: 'NATIVE_DONE: 读取临时 README 后完成。', requestedAgents: { develop: 'claude' } });
const stageId = store.listStageTasks(item.id)[0].id;
const view = () => local.session(store.getStageTask(stageId)!);
async function until(test: () => boolean, label: string) {
  const end = Date.now() + 30_000;
  while (!test()) {
    if (Date.now() > end) throw new Error(`等不到 ${label}；状态：${JSON.stringify(view())}`);
    await delay(50);
  }
}
try {
  scheduler.start();
  await until(() => view().rounds[0]?.steps.some(step => step.kind === 'command' && step.status === 'running') ?? false, '运行中的命令');
  await local.sendInput(store.getStageTask(stageId)!, 'NATIVE_STEER: 运行中补充，保留原文件。', 'admin');
  await until(() => view().state === 'review', '第一轮待验收');
  assert.equal(view().pendingInputs.length, 0);
  assert.equal(view().rounds[0].inputs[0].text, item.goal, '初始输入按人的目标显示，不暴露包装提示词');
  const command = view().rounds[0].steps.find(step => step.kind === 'command');
  assert.equal(command?.status, 'ok', '运行中的控制点必须是真正执行的命令，不能是分类器拒收');
  assert.match(command?.output ?? '', /NATIVE_COMMAND_DONE/);
  const roundSummary = () => view().rounds.map(round => ({ inputs: round.inputs.length, state: round.state, durationMs: round.durationMs }));
  assert.equal(view().rounds[0].inputs.length, 2, `运行中追加输入属于同一轮：${JSON.stringify(roundSummary())}`);
  assert.equal(steerReachedModel, true, '追加要求进入 CLI 实际发出的模型请求');
  const read = view().rounds[0].steps.find(step => step.kind === 'read');
  assert.ok(read?.input?.file_path);
  assert.match(read?.output ?? '', /COCKPIT_NATIVE_READ_OK/);
  await local.sendInput(store.getStageTask(stageId)!, 'NATIVE_QUESTION: 请等我回答。', 'admin');
  await until(() => view().state === 'question', '第二轮提问');
  assert.equal(view().rounds.length, 2);
  await local.sendInput(store.getStageTask(stageId)!, 'NATIVE_DONE: 我已回答，可以完成。', 'admin');
  await until(() => view().canAccept, '第三轮完成');
  assert.equal(view().rounds.length, 3);
  local.accept(store.getStageTask(stageId)!);
  await until(() => store.getWorkItem(item.id)!.status === 'completed', '验收后结束工作项');
  console.log(JSON.stringify({ passed: true, version: execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim(), modelCalls: calls,
    steerReachedModel, rounds: view().rounds.map(round => ({ inputs: round.inputs.length, state: round.state, tools: round.steps.filter(step => step.kind !== 'text').length })), workItem: store.getWorkItem(item.id)!.status }, null, 2));
} finally {
  await scheduler.stop(); await local.ensureStopped(store.getStageTask(stageId)!);
  model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
  db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
