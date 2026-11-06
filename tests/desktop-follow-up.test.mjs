import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { CoordinationService } from '../src/task-center/coordination.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { isFollowupMessage } from '../desktop/src/coordination.ts';
import { coordinationStatusHtml, followupSummary, labelSelectHtml } from '../desktop/src/ui/coordination.ts';

test('the status block says what pausing does, shows what is processing, and offers retry for failed follow-ups', () => {
  const running = coordinationStatusHtml({ processing: { kind: 'followup', id: 'f', conversationId: 'c' }, queued: { messages: 1, followups: 2 }, failed: { messages: [], followups: [] } });
  assert.match(running, /协调运行中/);
  assert.match(running, /正在处理：后台跟进/);
  assert.match(running, /data-coordination-pause/);
  assert.match(running, /排队：1 条消息 · 2 条后台跟进/);
  const paused = coordinationStatusHtml({ paused: { at: 't', by: 'admin', reason: '排查连接' }, queued: { messages: 1, followups: 0 }, failed: { messages: [{ id: 'm', conversationId: 'c', createdAt: 't' }],
    followups: [{ id: 'f1', conversationId: 'c', objectKey: 'k', workItemId: 'w', trigger: 'failed', status: 'failed', error: '上游 503', createdAt: 't', updatedAt: 't' }] } });
  assert.match(paused, /协调已暂停<\/strong>：排查连接/);
  assert.match(paused, /任务中心与 Worker 照常运行/);
  assert.match(paused, /data-coordination-resume/);
  assert.match(paused, /（恢复后处理）/);
  assert.match(paused, /后台跟进失败：上游 503/);
  assert.match(paused, /data-coordination-followup-retry="f1"/);
  assert.match(paused, /1 条消息处理失败/);
  assert.equal(coordinationStatusHtml(undefined), '');
});

test('labels are offered only on your own messages, auto labels say so, and follow-ups are counted and marked', () => {
  assert.equal(labelSelectHtml({ id: 'a', role: 'agent' }), '');
  const auto = labelSelectHtml({ id: 'm', role: 'admin', label: 'intervention', labelSource: 'auto' });
  assert.match(auto, /<option value="intervention" selected>故障介入（自动）<\/option>/);
  assert.match(labelSelectHtml({ id: 'm', role: 'admin' }), /<option value="" selected>未标注<\/option>/);
  assert.equal(isFollowupMessage({ role: 'agent', body: '【跟进】原因：…' }), true);
  assert.equal(isFollowupMessage({ role: 'system', body: '【跟进】' }), false);
  const f = (status) => ({ id: status, conversationId: 'c', objectKey: status, workItemId: 'w', trigger: 'failed', status, createdAt: 't', updatedAt: 't' });
  assert.equal(followupSummary([f('done'), f('merged'), f('failed'), f('queued')]), '后台跟进 4 条：完成 1，合并 1，失败 1，排队 1');
  assert.equal(followupSummary([]), '');
});

test('the desktop client pauses, resumes, labels and retries follow-ups against a real core', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-follow-up-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const projects = [{ id: 'a', name: 'a', workspaceDir: dir, maxConcurrency: 1, models: {} }];
  const agent = { id: 'coordinator', role: '协调', capabilities: ['coordinate'], engine: 'direct', provider: 'anthropic', model: 'm', connectionId: 'connection', maxConcurrency: 1, skills: [], projects: ['a'] };
  const agents = new AgentRegistry([agent], projects, [{ id: 'connection', provider: 'anthropic', apiKeyEnv: 'TEST_KEY', headers: {} }], { TEST_KEY: 'test-only' });
  let fail = true;
  const service = new CoordinationService({ db, store, agents, projects, modelAccess: { registry: new ModelAccessRegistry(), anthropicBaseUrl: 'http://invalid', openaiBaseUrl: 'http://invalid/v1' },
    model: async r => { if (r.system.includes('后台跟进') && fail) throw new Error('上游 503'); return r.system.includes('后台跟进') ? '原因：测试失败' : '好的'; } });
  t.after(() => service.stop());
  const item = store.createWorkItem({ projectId: 'a', template: 'standalone-test', title: '失败的任务', goal: 'g' });
  const c = service.create({ title: '跟进', agentId: agent.id, projectIds: ['a'], workItemIds: [item.id] });
  service.start();
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects, ledger: new UsageLedger(db), coordination: service });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new CoreClient(`http://127.0.0.1:${server.address().port}`, token);

  assert.ok((await client.coordinationPause('维护')).paused);
  const sent = await client.coordinationPost(c.id, { body: '快点', clientKey: 'k', intent: 'discuss' });
  const stage = store.listStageTasks(item.id)[0];
  store.failStage(store.claimStage(stage.id, 'core', 90_000), 'core', '测试失败');
  await service.idle();
  assert.equal((await client.coordinationStatus()).queued.messages, 1);
  assert.equal((await client.coordinationHistory(c.id)).messages.length, 1);
  assert.equal((await client.coordinationResume()).paused, undefined);
  await service.idle();
  const failed = (await client.coordinationStatus()).failed.followups;
  assert.equal(failed.length, 1);
  fail = false;
  await client.coordinationRetryFollowup(failed[0].id);
  await service.idle();
  assert.deepEqual((await client.coordinationFollowups(c.id)).followups.map(f => f.status), ['done']);
  const labelled = await client.coordinationLabel(c.id, sent.id, 'urge');
  assert.deepEqual([labelled.label, labelled.labelSource], ['urge', 'admin']);
  const messages = (await client.coordinationHistory(c.id)).messages;
  assert.ok(messages.some(isFollowupMessage));
  assert.equal(messages.find(m => m.id === sent.id).status, 'replied');
});
