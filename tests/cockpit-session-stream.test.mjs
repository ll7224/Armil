import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema, CockpitSessionItemSchema } from '../src/task-center/api-contract.ts';
import { SseParser } from '../desktop/src/sse.ts';
import { mergeStreamRound } from '../desktop/src/cockpit.ts';

const jsonl = rows => `${rows.map(r => JSON.stringify(r)).join('\n')}\n`;

async function readUntil(reader, parser, decoder, predicate, timeoutMs = 3000) {
  const frames = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise(resolve => setTimeout(() => resolve({ timeout: true }), remaining)),
    ]);
    if (result.timeout || result.done) break;
    for (const frame of parser.push(decoder.decode(result.value, { stream: true }))) {
      frames.push({ ...frame, json: JSON.parse(frame.data) });
    }
    if (predicate(frames)) break;
  }
  return frames;
}

test('cockpit single-session endpoint and SSE session stream emit initial snapshot, fast delta patches, structural snapshots, and evict on token rotate', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-stream-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'repo');
  mkdirSync(workspaceDir, { recursive: true });
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });

  const project = { id: 'p1', name: 'Demo', workspaceDir, maxConcurrency: 2 };
  const agent = { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p1'] };
  const item = store.createWorkItem({ projectId: 'p1', template: 'session', title: '实时流验证', goal: '验证增量推送', requestedAgents: { develop: 'codex' } });
  const stage = store.listStageTasks(item.id)[0];
  const claimed = store.claimStage(stage.id, 'owner', 30_000, 'codex');
  assert.ok(claimed, 'stage should be claimed');

  // Seed an active Codex attempt with 1 running turn
  const dir = join(dataDir, 'control', `${claimed.id}-a${claimed.attempts}`);
  const logPath = stageLogPath(dataDir, claimed.id, claimed.attempts);
  mkdirSync(join(dataDir, 'logs', claimed.id), { recursive: true });
  const inbox = new AttemptInbox(dir);
  writeFileSync(join(dir, 'local.json'), JSON.stringify({
    engine: 'codex',
    controlDir: dir,
    sessionId: 'th-stream-1',
    worktree: workspaceDir,
    isGitRepo: false,
    workspaceMode: 'local',
    permissionMode: 'auto',
    startedAt: claimed.updatedAt,
    agentId: 'codex',
  }));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify({ threadId: 'th-stream-1', settledStartSeq: 0 }));
  const seq1 = inbox.send(id => JSON.stringify({ id, method: 'turn/start', params: { threadId: 'th-stream-1', input: [{ type: 'text', text: '验证增量推送' }] } }), {
    text: '验证增量推送', kind: 'prompt', method: 'turn/start',
  });
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: seq1 }));
  writeFileSync(logPath, jsonl([
    { id: seq1, result: { turn: { id: 'turn-1' } } },
    { method: 'turn/started', params: { turn: { id: 'turn-1' } } },
    { method: 'item/reasoning/summaryTextDelta', params: { turnId: 'turn-1', itemId: 'rs-1', delta: '分析需求' } },
    { method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'msg-1', delta: '第一段' } },
  ]));

  const server = createTaskCenterServer({
    store,
    tokens,
    projects: [project],
    cockpit: { projectId: 'p1', projectIds: ['p1'], agents: [agent], executor: local },
    heartbeatMs: 60_000,
    tokenCheckMs: 50,
    sessionStreamThrottleMs: 15,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. GET /api/v1/cockpit advertises sessionStream: true
  const cockpitRes = await fetch(`${baseUrl}/api/v1/cockpit`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(cockpitRes.status, 200);
  const cockpitJson = CockpitSchema.parse(await cockpitRes.json());
  assert.equal(cockpitJson.sessionStream, true);
  assert.equal(cockpitJson.sessionProgress, true);

  // 2. GET /api/v1/cockpit/sessions/:stageId returns single session item
  const singleRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${claimed.id}?history=summary&limit=5`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(singleRes.status, 200);
  const singleJson = CockpitSessionItemSchema.parse(await singleRes.json());
  assert.equal(singleJson.stage.id, claimed.id);
  assert.equal(singleJson.session.rounds.length, 1);
  assert.equal(singleJson.session.rounds[0].steps.find(s => s.id === 'msg-1').text, '第一段');

  // 3. GET /api/v1/cockpit/sessions/:stageId/stream sends initial snapshot, then fast session.patch on delta
  const abort = new AbortController();
  const streamRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${claimed.id}/stream`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal: abort.signal,
  });
  assert.equal(streamRes.status, 200);

  const reader = streamRes.body.getReader();
  const parser = new SseParser();
  const decoder = new TextDecoder();

  const initialFrames = await readUntil(reader, parser, decoder, frames => frames.some(f => f.event === 'session.snapshot'));
  assert.equal(initialFrames[0]?.event, 'session.snapshot', `expected initial snapshot, got: ${JSON.stringify(initialFrames)}`);
  assert.equal(initialFrames[0].json.item.session.rounds[0].steps.find(s => s.id === 'msg-1').text, '第一段');

  // Append a streaming text delta + reasoning delta and notify immediately
  appendFileSync(logPath, jsonl([
    { method: 'item/reasoning/summaryTextDelta', params: { turnId: 'turn-1', itemId: 'rs-1', delta: '并验证流式推送' } },
    { method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'msg-1', delta: '，第二段' } },
  ]));
  const beforePatch = Date.now();
  local.notifySessionChange(claimed.id);

  const nextFrames = await readUntil(reader, parser, decoder, frames => frames.some(f => f.event === 'session.patch'), 2000);
  const patchFrame = nextFrames.find(f => f.event === 'session.patch');
  assert.ok(patchFrame, `expected incremental session.patch event, got: ${JSON.stringify(nextFrames)}`);
  assert.ok(Date.now() - beforePatch < 1000, 'session.patch must arrive promptly via executor notification');
  assert.equal(patchFrame.json.attempt, claimed.attempts);
  const progressUrl = `${baseUrl}/api/v1/cockpit/sessions/${claimed.id}?view=progress`;
  assert.equal((await fetch(progressUrl)).status, 401);
  const marker = await (await fetch(progressUrl, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.deepEqual(marker, { stageId: claimed.id, attempt: claimed.attempts, status: claimed.status, frameAsOf: patchFrame.json.asOf });
  // 轮内只带相对上一帧追加的部分，桌面端在快照的那一轮上接上
  assert.deepEqual(patchFrame.json.round.steps.find(s => s.id === 'msg-1').textAppend, { at: '第一段'.length, value: '，第二段' });
  const rebuilt = mergeStreamRound(initialFrames[0].json.item.session.rounds.at(-1), patchFrame.json.round);
  assert.equal(rebuilt.steps.find(s => s.id === 'msg-1').text, '第一段，第二段');
  assert.equal(rebuilt.steps.find(s => s.id === 'rs-1').text, '分析需求并验证流式推送');

  // Complete the turn (structural state changes: running -> review, canAccept flips to true) -> emits session.snapshot
  appendFileSync(logPath, jsonl([
    { method: 'item/completed', params: { turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', text: '全部完成\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed', durationMs: 320 } } },
  ]));
  local.notifySessionChange(claimed.id);

  const settledFrames = await readUntil(reader, parser, decoder, frames => frames.some(f => f.event === 'session.snapshot' && f.json.item.session.state === 'review'), 2000);
  const settledFrame = settledFrames.find(f => f.event === 'session.snapshot' && f.json.item.session.state === 'review');
  assert.ok(settledFrame, `structural state change emits session.snapshot, got: ${JSON.stringify(settledFrames)}`);
  assert.equal(settledFrame.json.item.session.canAccept, true);
  assert.equal(settledFrame.json.item.session.rounds[0].conclusion, '全部完成');

  // 4. Validation errors on single-session and stream endpoints (404 / 400)
  const missingRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/no-such-stage`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(missingRes.status, 404);
  const badLimitRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${claimed.id}?limit=999`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(badLimitRes.status, 400);

  // 5. Token rotation immediately closes the active session stream
  tokens.issue();
  const eof = await Promise.race([
    reader.read(),
    new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1500)),
  ]);
  assert.equal(eof.done, true, 'rotating admin tokens must terminate open session SSE stream');
  abort.abort();
});

test('会话预读：先订阅再发最新首帧；扫描期间轮换令牌，旧请求拿不到侧栏、详情或流正文', { timeout: 10000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-open-'));
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const project = { id: 'p', name: 'Demo', workspaceDir: root, maxConcurrency: 1 };
  const local = new LocalStageExecutor({ dataDir: root, worktreeDir: join(root, 'wt') });
  const agent = { id: 'agy', role: 'Test', capabilities: ['develop'], engine: 'agy', model: 'default', projects: ['p'] };
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '预读', goal: '验证' });
  const stage = store.claimStage(store.listStageTasks(item.id)[0].id, 'probe', 60000, 'agy');
  const dir = join(root, 'control', stage.id + '-a1');
  const inbox = new AttemptInbox(dir);
  mkdirSync(join(root, 'logs', stage.id), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'agy', controlDir: dir, sessionId: 'test',
    worktree: root, isGitRepo: false, workspaceMode: 'local', permissionMode: 'default', startedAt: stage.updatedAt, agentId: 'agy' }));
  writeFileSync(join(dir, 'agy.json'), JSON.stringify({ ready: true, sessionId: 'test' }));
  inbox.send(id => JSON.stringify({ id, method: 'session/prompt', params: {
    sessionId: 'test', prompt: [{ type: 'text', text: '验证' }] } }), { kind: 'prompt', method: 'session/prompt', text: '验证' });
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1, offsets: { 1: 0 } }));
  const log = stageLogPath(root, stage.id, 1);
  const write = text => appendFileSync(log, jsonl([{ method: 'session/update', params: {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }]));
  write('一');
  const server = createTaskCenterServer({ store, tokens, projects: [project], sessionStreamThrottleMs: 10,
    cockpit: { executor: local, projectId: 'p', agents: [agent] } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/cockpit/sessions/' + stage.id;
  const read = (suffix = '') => fetch(url + suffix, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
  let release, opening;
  const gate = count => {
    const barrier = new Promise(resolve => { release = resolve; });
    opening = new Promise(resolve => {
      local.preloadSession = () => { if (--count === 0) resolve(); return barrier; };
    });
  };
  t.after(async () => {
    release();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    local.dispose();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  gate(1);
  const response = await read('/stream');
  await opening;
  const reader = response.body.getReader();
  write('二');
  local.notifySessionChange(stage.id);
  await new Promise(resolve => setTimeout(resolve, 30));
  write('三');
  release();
  const frames = await readUntil(reader, new SseParser(), new TextDecoder(), f => f.length);
  assert.equal(frames[0].event, 'session.snapshot');
  assert.equal(frames[0].json.revision, 1);
  assert.equal(frames[0].json.item.session.rounds[0].steps[0].text, '一二三');
  await reader.cancel();

  const getSidebar = (selected = '') => fetch(new URL('/api/v1/cockpit?view=sidebar' + selected, url), {
    headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000),
  });
  gate(1);
  const selected = getSidebar('&history=summary&selectedWorkItemId=' + item.id);
  assert.ok(await Promise.race([opening.then(() => true), selected.then(() => false)]), '选中项对账绕过了预读');
  write('四');
  release();
  assert.equal((await (await selected).json()).items[0].session.rounds[0].steps[0].text, '一二三四');

  gate(4);
  let scanning;
  const firstScan = new Promise(resolve => { scanning = resolve; });
  local.sidebarProjectViews = async () => {
    if (scanning) { scanning(); scanning = undefined; await local.preloadSession(); }
    return new Map();
  };
  const sidebar = getSidebar();
  await firstScan;
  const activeSidebar = getSidebar('&selectedWorkItemId=' + item.id);
  const detail = read('?history=summary');
  const stream = await read('/stream');
  await opening;
  tokens.issue();
  release();
  assert.equal((await sidebar).status, 401);
  assert.equal((await activeSidebar).status, 401);
  assert.equal((await detail).status, 401);
  assert.doesNotMatch(await stream.text(), /session\.snapshot|session\.patch|一二三/);
});

test('a failure while pushing a stream frame closes only that stream instead of crashing the core', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-stream-guard-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'repo');
  mkdirSync(workspaceDir, { recursive: true });
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  const agent = { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p1'] };
  const item = store.createWorkItem({ projectId: 'p1', template: 'session', title: '推送失败', goal: 'g', requestedAgents: { develop: 'codex' } });
  const claimed = store.claimStage(store.listStageTasks(item.id)[0].id, 'owner', 30_000, 'codex');
  const dir = join(dataDir, 'control', `${claimed.id}-a${claimed.attempts}`);
  mkdirSync(join(dataDir, 'logs', claimed.id), { recursive: true });
  new AttemptInbox(dir);
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'codex', controlDir: dir, sessionId: 'th', worktree: workspaceDir, isGitRepo: false, workspaceMode: 'local', permissionMode: 'auto', startedAt: claimed.updatedAt, agentId: 'codex' }));
  writeFileSync(stageLogPath(dataDir, claimed.id, claimed.attempts), '');
  const server = createTaskCenterServer({ store, tokens, projects: [{ id: 'p1', name: 'P', workspaceDir, maxConcurrency: 1 }],    liveInput: local, cockpit: { executor: local, projectId: 'p1', agents: [agent] }, sessionStreamThrottleMs: 10 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.map(String).join(' '));
  t.after(async () => {
    console.error = originalError;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/cockpit/sessions/${claimed.id}/stream`, { headers: { authorization: `Bearer ${token}` } });
  const reader = res.body.getReader();
  await reader.read();
  local.session = () => { throw new Error('transient fs error'); };
  local.notifySessionChange(claimed.id);
  let done = false;
  const deadline = Date.now() + 2000;
  while (!done && Date.now() < deadline) {
    const result = await Promise.race([reader.read(), new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 200))]);
    if (result.done) done = true;
  }
  assert.equal(done, true, '推送失败时关掉这条流，客户端会退避重连');
  assert.ok(errors.some(line => line.includes('会话增量流推送失败') && line.includes('transient fs error')));
  const health = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/health`);
  assert.equal(health.status, 200, '核心照常服务');
});
