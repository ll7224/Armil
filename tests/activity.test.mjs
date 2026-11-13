import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseActivity, TAKEOVER_UNAVAILABLE } from '../src/task-center/activity.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { StageActivitySchema } from '../src/task-center/api-contract.ts';

/** Claude Code stream-json 的几行：说话、读文件成功、跑命令失败、最终结论 */
const claudeLog = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '先看看现有的 /echo 实现。' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/echo.ts' } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: '...' }] } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: '1 failed' }] } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: 'src/echo.ts' } }] } }),
  'not json at all',
  JSON.stringify({ type: 'result', subtype: 'success', result: '给 /echo 加了 HEAD，测试通过。', session_id: 's1' }),
].join('\n');

test('a Claude Code log reads as steps in order: what it said, each tool with its outcome, and the conclusion', () => {
  const steps = parseActivity('claude-code', claudeLog);
  assert.deepEqual(steps.map(step => [step.kind, step.kind === 'tool' ? step.status : step.text]), [
    ['text', '先看看现有的 /echo 实现。'],
    ['tool', 'ok'],
    ['tool', 'failed'],
    ['tool', 'running'],
    ['result', '给 /echo 加了 HEAD，测试通过。'],
  ]);
  const read = steps[1];
  assert.match(`${read.label} ${read.detail ?? ''}`, /src\/echo\.ts/);
  assert.deepEqual(parseActivity('claude-code', ''), []);
});

test('GET /stages/:id/activity is read-only and says why taking over is not available yet', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'activity-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = new TaskStore(db);
  const item = store.createWorkItem({ projectId: 'p', template: 'development', title: '加 HEAD', goal: 'g' });
  const develop = store.listStageTasks(item.id)[0];
  store.claimStage(develop.id, 'core', 60_000, 'coder');
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const engines = [];
  const server = createTaskCenterServer({ store, tokens, projects: [{ id: 'p', name: 'P', workspaceDir: dir, maxConcurrency: 1, models: {} }], ledger: new UsageLedger(db),
    readLog: async (stage, attempt) => (stage.id === develop.id ? { attempt: attempt ?? 1, text: claudeLog } : undefined),
    engineOf: id => { engines.push(id); return 'claude-code'; } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = async id => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/stages/${id}/activity`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  const { status, body } = await get(develop.id);
  assert.equal(status, 200);
  assert.doesNotThrow(() => StageActivitySchema.parse(body));
  assert.deepEqual([body.agentId, body.engine, body.running, body.attempt, body.steps.length], ['coder', 'claude-code', true, 1, 5]);
  assert.deepEqual(body.takeover, { available: false, reason: TAKEOVER_UNAVAILABLE });
  assert.deepEqual(engines, ['coder']);
  const other = store.listStageTasks(item.id)[1];
  assert.deepEqual((await get(other.id)).body.steps, [], 'a stage without a log has no steps');
  assert.equal((await get('none')).status, 404);
});
