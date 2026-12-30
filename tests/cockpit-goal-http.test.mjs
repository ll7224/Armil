import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import {
  buildOpenApiDocument,
  CockpitSchema,
  CockpitSessionItemSchema,
  ProcessPolicyUpdateResponseSchema,
} from '../src/task-center/api-contract.ts';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
}

async function until(fn, timeoutMs = 12_000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('OpenAPI spec includes Goal Mode schemas and endpoints', () => {
  const doc = buildOpenApiDocument('1.0.0');
  assert.ok(doc.components.schemas.SessionGoalState);
  assert.ok(doc.components.schemas.StageGoalSet);
  assert.ok(doc.components.schemas.StageGoalActionResult);
  assert.ok(doc.paths['/api/v1/stages/{id}/goal']?.post);
  assert.ok(doc.paths['/api/v1/stages/{id}/goal']?.delete);
  assert.ok(doc.paths['/api/v1/stages/{id}/goal/pause']?.post);
  assert.ok(doc.paths['/api/v1/stages/{id}/goal/resume']?.post);
});

test('HTTP validation, process goalLongRunRemindMinutes settings, and SSE session.patch goal updates & clear', async t => {
  const root = mkdtempSync(join(tmpdir(), 'goal-http-'));
  const repo = join(root, 'repo');
  makeRepo(repo);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const codexHome = join(root, 'codex-home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const fakeCodex = join(root, 'fake-codex-http.cjs');
  writeFileSync(fakeCodex, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const threadId = '019b0000-0000-7000-8000-' + String(process.pid).padStart(12, '0');
const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '03');
fs.mkdirSync(dir, { recursive: true });
const rollout = path.join(dir, 'rollout-' + threadId + '.jsonl');
fs.writeFileSync(rollout, '');
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let goal = null;
let n = 0;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') emit({ id: msg.id, result: { userAgent: 'codex-cli/0.171.0' } });
  else if (msg.method === 'thread/start' || msg.method === 'thread/resume') emit({ id: msg.id, result: { thread: { id: threadId, path: rollout } } });
  else if (msg.method === 'turn/start') {
    const tid = 't-' + (++n);
    emit({ id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    emit({ method: 'turn/started', params: { threadId, turn: { id: tid, status: 'inProgress' } } });
    setTimeout(() => {
      emit({ method: 'item/completed', params: { threadId, turnId: tid, item: { type: 'agentMessage', id: 'm-' + n, text: '初始轮完成。\\n\\n状态：完成' } } });
      emit({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } });
    }, 25);
  } else if (msg.method === 'thread/goal/set') {
    const p = msg.params || {};
    goal = {
      objective: p.objective || (goal && goal.objective) || 'goal',
      status: p.status || 'active',
      tokenBudget: p.tokenBudget !== undefined ? p.tokenBudget : (goal ? goal.tokenBudget : null),
      tokensUsed: 100,
      timeUsedSeconds: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    emit({ id: msg.id, result: { goal } });
    emit({ method: 'thread/goal/updated', params: { threadId, goal } });
  } else if (msg.method === 'thread/goal/clear') {
    goal = null;
    emit({ id: msg.id, result: {} });
    emit({ method: 'thread/goal/cleared', params: { threadId } });
  } else if (msg.method === 'thread/goal/get') {
    emit({ id: msg.id, result: { goal } });
  }
});
`);

  // 这里验证 HTTP 对不支持暂停/恢复的引擎返回 400，不要依赖本机 Claude 账号或模型响应。
  const fakeClaude = join(root, 'fake-claude-http.cjs');
  writeFileSync(fakeClaude, `
const emit = message => console.log(JSON.stringify(message));
const session_id = process.argv[process.argv.indexOf('--session-id') + 1];
let callback_id;
emit({ type: 'system', subtype: 'init', session_id, model: 'claude-test' });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    if (msg.request.subtype === 'initialize') callback_id = msg.request.hooks.UserPromptSubmit[0].hookCallbackIds[0];
    emit({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
  } else if (msg.type === 'user') {
    emit({ type: 'user', isReplay: true, message: msg.message });
    emit({ type: 'control_request', request_id: 'boundary', request: {
      subtype: 'hook_callback', callback_id, input: { prompt: msg.message.content },
    } });
  } else if (msg.type === 'control_response' && msg.response.request_id === 'boundary') {
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: '状态：完成' }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, result: '状态：完成' });
  }
});
`);

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    projects: [{ id: 'p-http', name: 'HttpRepo', workspaceDir: repo, baseRef: 'HEAD', maxConcurrency: 4 }],
    agents: [
      { id: 'local-codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'default', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 4 },
      { id: 'local-claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'default', permissionMode: 'auto', capabilities: ['develop'], maxConcurrency: 4 },
    ],
  }, root);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const attachments = new AttachmentStore(dataDir);
  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: [process.execPath, fakeClaude],
    codexCommand: [process.execPath, fakeCodex],
    agyCredentialIsolation: false,
    env: { ...process.env, CODEX_HOME: codexHome },
  });
  const scheduler = new TaskScheduler(store, local, config.projects, {
    owner: 'goal-http-core',
    agents: new AgentRegistry(config.agents, config.projects, [], { GEMINI_API_KEY: 'fake-key' }, true),
    engineUnavailable: () => undefined,
    leaseMs: 60_000,
    pollIntervalMs: 30,
    globalConcurrency: 4,
  });
  scheduler.start();

  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    attachments,
    controls: scheduler,
    liveInput: local,
    sessionStreamThrottleMs: 15,
    cockpit: {
      executor: local,
      projectId: 'p-http',
      projectIds: ['p-http'],
      agents: config.agents,
      dataDir,
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) {
        await local.ensureStopped(stage).catch(() => {});
      }
    }
    local.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const req = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    return { status: res.status, body: json };
  };

  // 1. Validation: reject tokenBudget on Claude & reject goalMode on non-session template
  const badBudget = await req('POST', '/work-items', {
    projectId: 'p-http', template: 'session', title: 'Bad', goal: 'Test',
    agents: { develop: 'local-claude' }, workspaceMode: 'local',
    goalMode: { enabled: true, tokenBudget: 1000 },
  });
  assert.equal(badBudget.status, 400);

  const badTemplate = await req('POST', '/work-items', {
    projectId: 'p-http', template: 'bugfix', title: 'Bad', goal: 'Test',
    goalMode: { enabled: true },
  });
  assert.equal(badTemplate.status, 400);

  // 2. Process settings goalLongRunRemindMinutes PATCH + schema check
  const patchSettings = await req('PATCH', '/cockpit/processes/settings', { goalLongRunRemindMinutes: 120 });
  assert.equal(patchSettings.status, 200);
  const parsedSettings = ProcessPolicyUpdateResponseSchema.parse(patchSettings.body);
  assert.equal(parsedSettings.goalLongRunRemindMinutes, 120);

  // 3. Start normal Codex session, connect SSE stream, then set + clear goal and verify session.patch carries goal & goal: null
  const created = await req('POST', '/work-items', {
    projectId: 'p-http', template: 'session', title: 'SSE Goal', goal: '普通启动',
    agents: { develop: 'local-codex' }, workspaceMode: 'local',
  });
  assert.equal(created.status, 201);
  const stageId = created.body.stages[0].id;

  await until(async () => {
    const res = await req('GET', `/cockpit/sessions/${stageId}`);
    return res.body?.session?.state === 'review';
  }, 10_000, 'initial turn ready');

  const ac = new AbortController();
  const sseRes = await fetch(`http://127.0.0.1:${port}/api/v1/cockpit/sessions/${stageId}/stream`, {
    headers: { authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buf = '';
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let event = 'message';
          let data = '';
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data) frames.push({ event, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted on cleanup */ }
  })();

  await until(() => frames.some(f => f.event === 'session.snapshot'), 5_000, 'initial snapshot');

  // Set goal -> SSE emits goal active (via snapshot or patch)
  const setRes = await req('POST', `/stages/${stageId}/goal?attempt=1`, { objective: 'SSE 推送目标', tokenBudget: 8000 });
  assert.equal(setRes.status, 202);
  await until(() => frames.some(f =>
    (f.event === 'session.patch' && f.data.goal?.objective === 'SSE 推送目标')
    || (f.event === 'session.snapshot' && f.data.item?.session?.goal?.objective === 'SSE 推送目标'),
  ), 5_000, 'sse goal set');

  // Pause goal (canAccept flips false -> true -> snapshot), then clear while paused (canAccept stays true -> MUST emit session.patch with goal: null!)
  const pauseRes = await req('POST', `/stages/${stageId}/goal/pause?attempt=1`);
  assert.equal(pauseRes.status, 202);
  await until(() => frames.some(f =>
    (f.event === 'session.patch' && f.data.goal?.status === 'paused')
    || (f.event === 'session.snapshot' && f.data.item?.session?.goal?.status === 'paused'),
  ), 5_000, 'sse goal paused');

  // Verify GET /cockpit and GET /cockpit/sessions/:stageId conform to Zod schemas
  const cockpitRes = await req('GET', '/cockpit');
  assert.equal(cockpitRes.status, 200);
  const cockpitParsed = CockpitSchema.parse(cockpitRes.body);
  assert.equal(cockpitParsed.items[0].session.goal?.objective, 'SSE 推送目标');

  const singleRes = await req('GET', `/cockpit/sessions/${stageId}`);
  const singleParsed = CockpitSessionItemSchema.parse(singleRes.body);
  assert.equal(singleParsed.session.goal?.tokenBudget, 8000);

  // Clear paused goal -> canAccept stays true so SSE patch explicitly sends goal: null
  const delRes = await req('DELETE', `/stages/${stageId}/goal?attempt=1`);
  assert.equal(delRes.status, 202);
  await until(() => frames.some(f => f.event === 'session.patch' && f.data.goal === null), 5_000, 'sse patch goal cleared');

  // 4. Unsupported engine pause/resume MUST return 400 Bad Request (not 409)
  const claudeCreated = await req('POST', '/work-items', {
    projectId: 'p-http', template: 'session', title: 'Claude 400 Check', goal: 'hello',
    agents: { develop: 'local-claude' }, workspaceMode: 'local',
  });
  assert.equal(claudeCreated.status, 201);
  const claudeStageId = claudeCreated.body.stages[0].id;
  await until(async () => {
    const res = await req('GET', `/cockpit/sessions/${claudeStageId}`);
    return res.body?.session?.state === 'review';
  }, 10_000, 'claude ready for 400 pause/resume test');

  const claudePause = await req('POST', `/stages/${claudeStageId}/goal/pause?attempt=1`);
  assert.equal(claudePause.status, 400);
  const claudeResume = await req('POST', `/stages/${claudeStageId}/goal/resume?attempt=1`);
  assert.equal(claudeResume.status, 400);

  ac.abort();
  await pump;
});
