import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli/runner.ts';
import { CodexAdapter } from '../src/cli/codex-adapter.ts';
import { ClaudeAdapter } from '../src/cli/claude-adapter.ts';
import { findApprovalRequest } from '../src/core/approval.ts';

const valid = { operation: '删除测试文件', detail: '仅临时文件，等待用户批准', impact: '仅该文件', rollback: '按记录的内容恢复测试文件', timeoutSeconds: 1800 };
const invalid = { ...valid, rollback: 'x'.repeat(733) };

function call(engine, id, input) {
  return engine === 'codex'
    ? { type: 'item.started', item: { id, type: 'mcp_tool_call', server: 'agent_os', tool: 'request_approval', arguments: input } }
    : { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__agent_os__request_approval', input }] } };
}
function end(engine, id, failed) {
  return engine === 'codex'
    ? { type: 'item.completed', item: { id, type: 'mcp_tool_call', server: 'agent_os', tool: 'request_approval', status: 'completed', result: { isError: failed } } }
    : { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: failed }] } };
}
function answer(engine) {
  return engine === 'codex'
    ? { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: '任务已完成' } }
    : { type: 'result', result: '任务已完成' };
}
function execute(engine, events, onEvent = () => {}) {
  const adapter = engine === 'codex' ? new CodexAdapter() : new ClaudeAdapter();
  // A controlled CLI stream exercises the real adapters and runner without a
  // model turn, group message, or dangerous operation.
  const script = `(async () => { for (const event of ${JSON.stringify(events)}) {
    process.stdout.write(JSON.stringify(event)+'\\n');
    await new Promise(resolve => setTimeout(resolve, 30));
  } })();`;
  adapter.command = process.execPath;
  adapter.buildArgs = () => ['-e', script];
  return runCli({ adapter, prompt: 'probe', cwd: process.cwd(), stopToolNames: ['request_approval'], timeoutMs: 3000, onEvent });
}

for (const engine of ['codex', 'claude']) {
  test(`${engine}: invalid approval can be corrected before pausing`, async () => {
    const observed = [];
    const result = await execute(engine, [
      call(engine, 'bad', invalid), end(engine, 'bad', true),
      call(engine, 'corrected', valid), end(engine, 'corrected', false),
      answer(engine),
    ], event => observed.push(event));
    assert.equal(result.toolCalls[0].toolUseId, 'corrected');
    assert.deepEqual(findApprovalRequest(result.toolCalls), valid);
    assert.ok(observed.some(e => e.type === 'tool_end' && e.toolUseId === 'corrected' && !e.failed));
    assert.ok(!observed.some(e => e.type === 'result'), 'must pause before continuing past approval');
  });
  test(`${engine}: invalid approval cannot become a completed task`, async () => {
    await assert.rejects(execute(engine, [call(engine, 'bad', invalid), end(engine, 'bad', true), answer(engine)]), /rollback/);
  });
  test(`${engine}: failed approval tool cannot become a pending approval`, async () => {
    await assert.rejects(execute(engine, [call(engine, 'failed', valid), end(engine, 'failed', true), answer(engine)]), /审批/);
  });
  test(`${engine}: missing approval acknowledgement cannot become success`, async () => {
    await assert.rejects(execute(engine, [call(engine, 'unfinished', valid), answer(engine)]), /审批/);
  });
}

test('approval lookup rejects invalid input instead of treating it as absent', () => {
  assert.equal(findApprovalRequest([]), undefined);
  assert.throws(() => findApprovalRequest([{ toolName: 'request_approval', input: invalid }]), /rollback/);
});

test('MCP advertises limits in prose and accepts a corrected request after validation failure', async () => {
  const client = new Client({ name: 'approval-regression', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', fileURLToPath(new URL('../src/mcp/app-tools-server.ts', import.meta.url))] }));
    const { tools } = await client.listTools();
    const approval = tools.find(t => t.name === 'request_approval');
    // Code-mode discovery preserves prose even when numeric schema constraints
    // disappear from its generated TypeScript declaration.
    assert.match(approval.description, /rollback[^。]*500/);
    const rejected = await client.callTool({ name: 'request_approval', arguments: invalid });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /rollback/);
    const accepted = await client.callTool({ name: 'request_approval', arguments: valid });
    assert.notEqual(accepted.isError, true);
  } finally { await client.close(); }
});
