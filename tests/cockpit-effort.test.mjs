import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { CockpitSchema } from '../src/task-center/api-contract.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
}

test('3-engine reasoning effort: Claude (--effort + apply_flag_settings), Codex (turn/start.effort), and agy (ACP thought_level)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-effort-3eng-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  initRepo(repo);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  // Fake Claude CLI recording argv, obeying UserPromptSubmit hook, and handling apply_flag_settings
  const claudeScript = join(root, 'fake-claude.mjs');
  const claudeLog = join(root, 'claude-calls.json');
  writeFileSync(claudeScript, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const seen = { argv: process.argv.slice(2), efforts: [] };
    const flush = () => writeFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(seen));
    flush();
    let promptHook;
    let pendingUser;
    let round = 0;
    const replyUser = line => {
      round++;
      console.log(line);
      console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'opus' }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '收到。\\n状态：等你回答' }] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '收到。\\n状态：等你回答' }));
    };
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
        promptHook = msg.request?.hooks?.UserPromptSubmit?.[0]?.hookCallbackIds?.[0];
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [
          { value: 'default', resolvedModel: 'opus', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { value: 'opus', resolvedModel: 'opus', displayName: 'Opus', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { value: 'haiku', resolvedModel: 'haiku', displayName: 'Haiku', supportedEffortLevels: ['low', 'medium'] },
        ] } } }));
        return;
      }
      if (msg.type === 'control_response' && pendingUser && msg.response?.request_id === 'prompt-hook-' + (round + 1)) {
        const u = pendingUser; pendingUser = undefined;
        replyUser(u);
        return;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'apply_flag_settings') {
        seen.efforts.push(msg.request.settings?.effortLevel);
        flush();
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }));
        return;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'set_model') {
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { model: msg.request.model } } }));
        return;
      }
      if (msg.type === 'user') {
        if (promptHook) {
          pendingUser = line;
          console.log(JSON.stringify({ type: 'control_request', request_id: 'prompt-hook-' + (round + 1), request: { subtype: 'hook_callback', callback_id: promptHook, input: { hook_event_name: 'UserPromptSubmit' } } }));
        } else {
          replyUser(line);
        }
      }
    });
  `);

  // Fake Codex app-server recording turn/start.effort
  const codexScript = join(root, 'fake-codex.mjs');
  const codexLog = join(root, 'codex-turns.json');
  writeFileSync(codexScript, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const turns = [];
    const flush = () => writeFileSync(${JSON.stringify(codexLog)}, JSON.stringify(turns));
    let turnNum = 0;
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { console.log(JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.171.0' } })); return; }
      if (msg.method === 'thread/start') { console.log(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr-eff-1' }, model: 'gpt-5.4' } })); return; }
      if (msg.method === 'turn/steer') {
        console.log(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'no active turn' } }));
        return;
      }
      if (msg.method === 'turn/start') {
        turnNum++;
        turns.push({ model: msg.params?.model ?? null, effort: msg.params?.effort ?? null });
        flush();
        const turnId = 'turn-' + turnNum;
        console.log(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }));
        console.log(JSON.stringify({ method: 'turn/started', params: { turn: { id: turnId } } }));
        console.log(JSON.stringify({ method: 'item/completed', params: { turnId, item: { id: 'answer-' + turnNum, type: 'agentMessage', text: '好的。\\n状态：等你回答' } } }));
        console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } }));
      }
    });
  `);

  // Fake agy ACP recording thought_level set_config_option
  const agyScript = join(root, 'fake-agy.mjs');
  const agyLog = join(root, 'agy-efforts.json');
  writeFileSync(agyScript, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const changes = [];
    const flush = () => writeFileSync(${JSON.stringify(agyLog)}, JSON.stringify(changes));
    let currentModel = 'gemini-4-neon';
    let currentThought = 'high';
    const configOptions = () => ([
      { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
      { id: 'thought_level', category: 'thought_level', currentValue: currentThought, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
    ]);
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { authMethods: [{ id: 'oauth-personal' }] } })); return; }
      if (msg.method === 'authenticate') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })); return; }
      if (msg.method === 'session/new') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-eff-1', configOptions: configOptions() } })); return; }
      if (msg.method === 'session/set_mode') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })); return; }
      if (msg.method === 'session/set_config_option') {
        changes.push({ configId: msg.params.configId, value: msg.params.value });
        flush();
        if (msg.params.configId === 'thought_level') currentThought = msg.params.value;
        if (msg.params.configId === 'model') currentModel = msg.params.value;
        console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } }));
        return;
      }
      if (msg.method === 'session/prompt') {
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-eff-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到。\\n状态：等你回答' } } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
      }
    });
  `);

  const modelCatalog = new LocalModelCatalog(dataDir, {
    env: { HOME: root },
    probe: async engine => {
      if (engine === 'claude-code') {
        return {
          options: [
            { value: 'opus', label: 'Opus', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
            { value: 'haiku', label: 'Haiku', supportedEfforts: ['low', 'medium'], defaultEffort: 'medium' },
          ],
          detectedDefault: 'opus',
          defaultSupportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
          probedAt: '2026-11-23T00:00:00Z',
        };
      }
      if (engine === 'codex') {
        return {
          options: [{ value: 'gpt-5.4', label: 'GPT-5.4', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' }],
          detectedDefault: 'gpt-5.4',
          defaultSupportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
          probedAt: '2026-11-23T00:00:00Z',
        };
      }
      return {
        options: [
          { value: 'gemini-4-neon', label: 'Gemini 4 Neon', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        ],
        detectedDefault: 'gemini-4-neon',
        defaultSupportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        probedAt: '2026-11-23T00:00:00Z',
      };
    },
  });
  await modelCatalog.warm(['claude-code', 'codex', 'agy']);

  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: [process.execPath, claudeScript],
    codexCommand: [process.execPath, codexScript],
    agyCommand: [process.execPath, agyScript],
    modelCatalog,
    env: { HOME: root },
  });

  const { db } = openDatabase(join(dataDir, 'center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const agents = [
    { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'], maxConcurrency: 2 },
    { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'], maxConcurrency: 2 },
    { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'], maxConcurrency: 2 },
  ];
  const project = { id: 'p', name: '偃师', workspaceDir: repo };
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'effort-test-core',
    agents: new AgentRegistry(agents, [project], [], {}, true),
    leaseMs: 5_000,
    pollIntervalMs: 40,
    globalConcurrency: 3,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project],
    controls: scheduler,
    liveInput: executor,
    cockpit: { executor, projectId: 'p', agents, modelCatalog },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  scheduler.start();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) {
        await executor.ensureStopped(stage).catch(() => {});
      }
    }
    modelCatalog.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const until = async (fn, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise(r => setTimeout(r, 30));
    }
    throw new Error('Timed out waiting for condition');
  };

  // Non-session work items reject effort
  const badNonSession = await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: 'p', template: 'quick-fix', title: 't', goal: 'g', effort: 'high' }),
  });
  assert.equal(badNonSession.status, 400);

  const launchSession = async (agentId, effort) => {
    const res = await fetch(`${baseUrl}/api/v1/work-items`, {
      method: 'POST', headers,
      body: JSON.stringify({ projectId: 'p', template: 'session', title: `effort-${agentId}`, goal: '测试思考强度', agents: { develop: agentId }, effort }),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    const stageId = created.stages[0].id;
    const stage = await until(() => {
      const current = store.getStageTask(stageId);
      return current?.status === 'claimed' && current.attempts >= 1 ? current : undefined;
    });
    return { workItem: store.getWorkItem(created.id), stage };
  };

  // 1) Claude: startup --effort low -> mid-session max -> switch to haiku (unsupported max -> auto-fallback to default null!)
  const claudeRun = await launchSession('claude', 'low');
  await until(() => executor.session(claudeRun.stage).rounds[0]?.state === 'question');
  assert.ok(JSON.parse(readFileSync(claudeLog, 'utf8')).argv.includes('--effort'));
  assert.ok(JSON.parse(readFileSync(claudeLog, 'utf8')).argv.includes('low'));

  const claudeSetMax = await fetch(`${baseUrl}/api/v1/stages/${claudeRun.stage.id}/effort?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ effort: 'max' }),
  });
  assert.equal(claudeSetMax.status, 202);
  await until(() => JSON.parse(readFileSync(claudeLog, 'utf8')).efforts.includes('max'));
  await until(() => executor.session(claudeRun.stage).effort?.value === 'max');
  assert.equal(executor.session(claudeRun.stage).effort?.value, 'max');

  // Switch model to haiku (which only supports low/medium) -> effort auto-falls back to default & sends null!
  const claudeSwitchHaiku = await fetch(`${baseUrl}/api/v1/stages/${claudeRun.stage.id}/model?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'haiku' }),
  });
  assert.equal(claudeSwitchHaiku.status, 202);
  await until(() => JSON.parse(readFileSync(claudeLog, 'utf8')).efforts.includes(null));
  assert.equal(executor.session(claudeRun.stage).effort?.requested, 'default');

  // 2) Codex: initial effort xhigh on first turn -> switch to low -> applies on second turn
  const codexRun = await launchSession('codex', 'xhigh');
  await until(() => executor.session(codexRun.stage).rounds[0]?.state === 'question');
  assert.equal(JSON.parse(readFileSync(codexLog, 'utf8'))[0].effort, 'xhigh');

  const codexSetLow = await fetch(`${baseUrl}/api/v1/stages/${codexRun.stage.id}/effort?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ effort: 'low' }),
  });
  assert.equal(codexSetLow.status, 202);
  const codexSetBody = await codexSetLow.json();
  assert.equal(codexSetBody.appliesNextTurn, true);
  const codexInputRes = await fetch(`${baseUrl}/api/v1/stages/${codexRun.stage.id}/input`, {
    method: 'POST', headers, body: JSON.stringify({ body: '继续第二轮' }),
  });
  assert.equal(codexInputRes.status, 202, `codex /input failed: ${await codexInputRes.clone().text()}`);
  await until(() => JSON.parse(readFileSync(codexLog, 'utf8')).length >= 2);
  assert.equal(JSON.parse(readFileSync(codexLog, 'utf8'))[1].effort, 'low');

  // 3) agy: startup thought_level xhigh -> mid-session medium via ACP session/set_config_option
  const agyRun = await launchSession('agy', 'xhigh');
  await until(() => executor.session(agyRun.stage).rounds[0]?.state === 'question');
  assert.deepEqual(JSON.parse(readFileSync(agyLog, 'utf8')), [{ configId: 'thought_level', value: 'xhigh' }]);

  const agySetMed = await fetch(`${baseUrl}/api/v1/stages/${agyRun.stage.id}/effort?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ effort: 'medium' }),
  });
  assert.equal(agySetMed.status, 202);
  await until(() => executor.session(agyRun.stage).effort?.value === 'medium');

  // Snapshot validates cleanly against CockpitSchema; only answering Codex's question counted 1 called intervention, effort/model switches counted 0
  const snapRes = await fetch(`${baseUrl}/api/v1/cockpit`, { headers });
  const snap = CockpitSchema.parse(await snapRes.json());
  assert.equal(snap.todayInterventions.called, 1);
  assert.equal(snap.todayInterventions.proactive, 0);
});

test('cockpit DOM: slim 2-line header, unified model+effort ghost trigger, drill-down popover with model fallback & reset', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-effort.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });

  const calls = [];
  const at = '2026-11-23T16:00:00.000Z';
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      {
        id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto',
        models: [
          { value: 'default', label: '跟随 CLI 默认（Opus）', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
          { value: 'haiku', label: 'Haiku', source: 'cli', supportedEfforts: ['low', 'medium'], defaultEffort: 'medium' },
        ],
      },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/work-items') {
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      const workItem = { ...body, requestedAgents: body.agents, id: 'w-eff', status: 'running', createdAt: at, updatedAt: at };
      snapshot.items.push({
        workItem,
        stage: { id: 's-eff', workItemId: 'w-eff', stageKey: 'session', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-eff', attempt: 1, state: 'question', branch: 'agent-os/eff', worktree: '/tmp/wt', permissionMode: 'auto',
          model: { requested: body.model ?? 'default', value: 'opus', source: 'claude', switchable: true, options: snapshot.agents[0].models.slice(1) },
          effort: { requested: body.effort ?? 'default', value: body.effort ?? 'high', supported: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', switchable: true },
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: body.goal, at, delivered: true }], steps: [], state: 'question', conclusion: '请确认' }],
        },
      });
      return Response.json({ ...workItem, stages: [snapshot.items[0].stage] }, { status: 201 });
    }
    if (path.endsWith('/effort')) {
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      snapshot.items[0].session.effort.requested = body.effort;
      snapshot.items[0].session.effort.value = body.effort === 'default' ? 'high' : body.effort;
      return Response.json({ effort: body.effort, session: snapshot.items[0].session }, { status: 202 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-effort.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 60, minRetryMs: 20, maxRetryMs: 60 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => !document.querySelector('[data-session-new] button[type="submit"]').disabled);

  // Single unified model+effort trigger in new-session ghost toolbar (no separate effort pill, no verbose prefixes)
  assert.equal(document.querySelector('[data-effort-toggle="new"]'), null, 'effort must be fused into the model trigger');
  const newTrigger = document.querySelector('[data-model-toggle="new"]');
  assert.ok(newTrigger);
  assert.equal(newTrigger.querySelector('.cockpit-me-pill-model').textContent, 'Opus');
  assert.equal(newTrigger.querySelector('[data-effort-pill-text]').textContent, 'high');
  assert.doesNotMatch(document.querySelector('[data-session-new] .cockpit-composer-controls').textContent, /Agent|权限|模型/);

  // Open unified Option A popover -> both model list and caliper effort scale render together on one surface; pick max
  newTrigger.click();
  const newPopoverBefore = document.querySelector('[data-me-popover="new"]');
  assert.equal(newPopoverBefore.hidden, false);
  assert.equal(document.querySelector('[data-model-popover="new"]').hidden, false);
  assert.equal(document.querySelector('[data-effort-popover="new"]').hidden, false);
  document.querySelector('[data-effort-popover="new"] [data-effort-pick="max"]').click();
  assert.equal(document.querySelector('[data-model-toggle="new"] [data-effort-pill-text]').textContent, 'max');
  assert.equal(document.querySelector('[data-effort-popover="new"] [data-effort-current]').textContent, 'max');
  assert.equal(document.querySelectorAll('[data-model-toggle="new"] [data-effort-tick-idx].is-on').length, 5);

  // Switch model to haiku directly on the same surface -> nearest-cap adapts max -> medium in 0ms without tearing down popover
  document.querySelector('[data-model-popover="new"] [data-model-pick="haiku"]').click();
  assert.equal(document.querySelector('[data-me-popover="new"]'), newPopoverBefore, 'model switch must patch popover in-place without DOM teardown');
  assert.equal(document.querySelector('[data-me-popover="new"]').hidden, false);
  assert.equal(document.querySelector('[data-model-toggle="new"] .cockpit-me-pill-model').textContent, 'Haiku');
  assert.equal(document.querySelector('[data-model-toggle="new"] [data-effort-pill-text]').textContent, 'medium');
  assert.equal(document.querySelector('[data-effort-track="new"]').dataset.effortLevels, 'low,medium');
  assert.match(document.querySelector('[data-effort-popover="new"]').textContent, /原 max 已就近适配至 medium/);

  // Switch back to default directly, select xhigh, and submit
  document.querySelector('[data-model-popover="new"] [data-model-pick="default"]').click();
  document.querySelector('[data-effort-popover="new"] [data-effort-pick="xhigh"]').click();
  document.querySelector('[name="goal"]').value = '用 xhigh 跑一轮';
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => document.querySelector('[data-session-compose]'));
  assert.equal(calls[0].body.effort, 'xhigh');

  // Verify slim 2-line header has no mode/model/effort controls, and reply bar has one unified trigger without prefix clutter
  assert.equal(document.querySelector('.session-meta [data-session-mode]'), null);
  assert.equal(document.querySelector('.session-meta [data-session-model]'), null);
  assert.equal(document.querySelector('[data-effort-toggle="session"]'), null);
  assert.doesNotMatch(document.querySelector('[data-session-mode]').textContent, /权限|模型/);
  assert.doesNotMatch(document.querySelector('[data-session-model]').textContent, /权限|模型/);
  assert.match(document.querySelector('.session-meta').textContent, /agent-os\/eff/);

  // In-session unified Option A popover: opens with model list + caliper; continuous pointer drag tracks sub-stop progress and commits ONCE on pointerup
  document.querySelector('[data-model-toggle="session"]').click();
  assert.equal(document.querySelector('[data-me-popover="session"]').hidden, false);
  assert.equal(document.querySelector('[data-model-popover="session"]').hidden, false);
  assert.equal(document.querySelector('[data-effort-popover="session"]').hidden, false);
  const track = document.querySelector('[data-effort-track="session"]');
  track.getBoundingClientRect = () => ({ left: 100, right: 330, width: 230, top: 0, bottom: 30, height: 30, x: 100, y: 0, toJSON: () => ({}) });
  const effortCallsBefore = calls.filter(c => c.path.endsWith('/effort')).length;
  const makePointer = (type, clientX) => Object.assign(new dom.window.Event(type, { bubbles: true, cancelable: true }), { button: 0, pointerId: 1, clientX });
  // Inner range is [115, 315] (200px usable). Start at high (215), drag smoothly to intermediate (140 -> p=0.125) without firing API
  track.dispatchEvent(makePointer('pointerdown', 215));
  assert.equal(track.classList.contains('is-dragging'), true);
  document.dispatchEvent(makePointer('pointermove', 140));
  assert.equal(track.style.getPropertyValue('--effort-p'), '0.1250');
  assert.equal(calls.filter(c => c.path.endsWith('/effort')).length, effortCallsBefore, 'no HTTP call during active drag');
  // Release at low (115) -> snaps to 0.0000 and commits ONCE
  document.dispatchEvent(makePointer('pointerup', 115));
  assert.equal(track.classList.contains('is-dragging'), false);
  assert.equal(track.style.getPropertyValue('--effort-p'), '0.0000');
  assert.equal(document.querySelectorAll('[data-model-toggle="session"] [data-effort-tick-idx].is-on').length, 1);
  await until(() => calls.filter(c => c.path.endsWith('/effort')).length === effortCallsBefore + 1);
  assert.equal(calls.at(-1).body.effort, 'low');
  assert.equal(document.querySelector('[data-model-toggle="session"] [data-effort-pill-text]').textContent, 'low');

  document.querySelector('[data-effort-reset="session"]').click();
  await until(() => calls.some(c => c.path.endsWith('/effort') && c.body.effort === 'default'));
  await until(() => document.querySelector('[data-model-toggle="session"] [data-effort-pill-text]').textContent === 'high');

  // Escape closes unified popover
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.querySelector('[data-me-popover="session"]').hidden, true);
});

test('interrupted session allows switching model, effort, and permission mode before resuming, while accepted locks controls', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-interrupted-ctrl-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  initRepo(repo);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  const agyScript = join(root, 'fake-agy.mjs');
  const agyLog = join(root, 'agy-runs.json');
  const crashFlag = join(root, 'crash-once.flag');
  writeFileSync(crashFlag, '1');
  writeFileSync(agyScript, `
    import { createInterface } from 'node:readline';
    import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
    const logPath = ${JSON.stringify(agyLog)};
    const runs = existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : [];
    const current = { loaded: false, mode: null, configs: [] };
    runs.push(current);
    const flush = () => writeFileSync(logPath, JSON.stringify(runs));
    flush();
    let model = 'gemini-4-neon';
    let effort = 'high';
    const configOptions = () => [
      { id: 'model', category: 'model', currentValue: model, options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      ] },
      { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ] },
    ];
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { console.log(JSON.stringify({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } })); return; }
      if (msg.method === 'authenticate') { console.log(JSON.stringify({ id: msg.id, result: {} })); return; }
      if (msg.method === 'session/new') {
        console.log(JSON.stringify({ id: msg.id, result: { sessionId: 'agy-int-1', configOptions: configOptions() } }));
        return;
      }
      if (msg.method === 'session/load') {
        current.loaded = true;
        flush();
        console.log(JSON.stringify({ id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: configOptions() } }));
        return;
      }
      if (msg.method === 'session/set_mode') {
        current.mode = msg.params.modeId;
        flush();
        console.log(JSON.stringify({ id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'session/set_config_option') {
        current.configs.push({ configId: msg.params.configId, value: msg.params.value });
        if (msg.params.configId === 'model') model = msg.params.value;
        if (msg.params.configId === 'thought_level') effort = msg.params.value;
        flush();
        console.log(JSON.stringify({ id: msg.id, result: { configOptions: configOptions() } }));
        return;
      }
      if (msg.method === 'session/prompt') {
        console.log(JSON.stringify({ method: 'session/update', params: { sessionId: 'agy-int-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '配额耗尽。\\n状态：等你回答' } } } }));
        console.log(JSON.stringify({ id: msg.id, result: { stopReason: 'end_turn' } }));
        if (existsSync(${JSON.stringify(crashFlag)})) {
          unlinkSync(${JSON.stringify(crashFlag)});
          setTimeout(() => process.exit(0), 40);
        }
      }
    });
  `);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const project = { id: 'p-int', name: 'Test', workspaceDir: repo };
  const agyAgent = { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'gemini-4-neon', permissionMode: 'auto', projects: ['p-int'], maxConcurrency: 2 };
  const modelCatalog = new LocalModelCatalog(dataDir, {
    probe: async () => ({
      engine: 'agy',
      status: 'ready',
      models: [
        { value: 'gemini-4-neon', label: 'Gemini 4 Neon', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
        { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
      ],
      detectedDefault: 'gemini-4-neon',
      defaultSupportedEfforts: ['low', 'high'],
      defaultEffort: 'high',
      probedAt: '2026-11-23T00:00:00Z',
    }),
  });
  await modelCatalog.warm(['agy']);
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir, env: { ...process.env, HOME: root },
    agyCommand: [process.execPath, agyScript],
    modelCatalog,
  });
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'int-test-core',
    agents: new AgentRegistry([agyAgent], [project], [], {}, true),
    leaseMs: 5_000,
    pollIntervalMs: 40,
    globalConcurrency: 2,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project],
    controls: scheduler,
    liveInput: executor,
    cockpit: { executor, projectId: project.id, agents: [agyAgent], modelCatalog },
  });
  const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  scheduler.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const req = async (path, method = 'GET', body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  const until = async (fn, ms = 12000) => {
    const end = Date.now() + ms;
    while (true) {
      const value = await fn();
      if (value) return value;
      if (Date.now() > end) throw new Error('Timed out waiting for condition');
      await new Promise(r => setTimeout(r, 40));
    }
  };
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) {
        await executor.ensureStopped(stage).catch(() => {});
      }
    }
    modelCatalog.stop();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const created = await req('/api/v1/work-items', 'POST', {
    projectId: project.id, title: '中断切模型', goal: '先跑一轮再中断', template: 'session',
    agents: { develop: 'agy' }, permissionMode: 'default', model: 'default', effort: 'high',
  });
  assert.equal(created.status, 201);
  const stageId = created.body.stages[0].id;

  // Wait for first attempt to exit and become needs_attention / interrupted
  const interruptedItem = await until(async () => {
    const snap = await req('/api/v1/cockpit');
    const item = snap.body.items.find(it => it.stage.id === stageId);
    return item?.stage.status === 'needs_attention' && item.session.state === 'interrupted' ? item : null;
  });
  assert.equal(interruptedItem.session.model.switchable, true);
  assert.equal(interruptedItem.session.effort.switchable, true);

  // Switch model, effort, and permission mode while interrupted
  const mRes = await req(`/api/v1/stages/${stageId}/model?attempt=1`, 'POST', { model: 'claude-sonnet-4-6' });
  assert.equal(mRes.status, 202);
  assert.equal(mRes.body.model, 'claude-sonnet-4-6');
  assert.equal(mRes.body.appliesNextTurn, true);

  const eRes = await req(`/api/v1/stages/${stageId}/effort?attempt=1`, 'POST', { effort: 'low' });
  assert.equal(eRes.status, 202);
  assert.equal(eRes.body.effort, 'low');

  const pRes = await req(`/api/v1/stages/${stageId}/permission-mode?attempt=1`, 'POST', { mode: 'bypassPermissions' });
  assert.equal(pRes.status, 202);
  assert.equal(pRes.body.permissionMode, 'bypassPermissions');

  // Verify cockpit snapshot reflects persisted settings and 0 interventions counted
  const afterEdit = await req('/api/v1/cockpit');
  const editedItem = afterEdit.body.items.find(it => it.stage.id === stageId);
  assert.equal(editedItem.session.model.requested, 'claude-sonnet-4-6');
  assert.equal(editedItem.session.effort.requested, 'low');
  assert.equal(editedItem.session.permissionMode, 'bypassPermissions');
  assert.equal(afterEdit.body.todayInterventions.called, 0);
  assert.equal(afterEdit.body.todayInterventions.proactive, 0);

  // Resume the session and verify the resumed agy ACP process applies the new mode, model, and effort!
  const resumeRes = await req(`/api/v1/work-items/${created.body.id}/resume`, 'POST', { stageId, attempt: 1 });
  assert.equal(resumeRes.status, 200);
  const resumedRun = await until(() => {
    const runs = JSON.parse(readFileSync(agyLog, 'utf8'));
    const second = runs[1];
    return second?.loaded
      && second.configs.some(c => c.configId === 'model' && c.value === 'claude-sonnet-4-6')
      && second.configs.some(c => c.configId === 'thought_level' && c.value === 'low')
      ? second : null;
  });
  assert.equal(resumedRun.mode, 'auto');

  // Mark accepted -> controls must become non-switchable and reject changes with 409
  const liveSnap = await req('/api/v1/cockpit');
  const attempt2 = liveSnap.body.items.find(it => it.stage.id === stageId).stage.attempts;
  const localPath = join(dataDir, 'control', `${stageId}-a${attempt2}`, 'local.json');
  const rec = JSON.parse(readFileSync(localPath, 'utf8'));
  writeFileSync(localPath, JSON.stringify({ ...rec, acceptedAt: new Date().toISOString() }));
  const acceptedSnap = await req('/api/v1/cockpit');
  const acceptedItem = acceptedSnap.body.items.find(it => it.stage.id === stageId);
  assert.equal(acceptedItem.session.model.switchable, false);
  assert.equal(acceptedItem.session.effort.switchable, false);
  const rejectModel = await req(`/api/v1/stages/${stageId}/model?attempt=${attempt2}`, 'POST', { model: 'gemini-4-neon' });
  assert.equal(rejectModel.status, 409);
});

test('Cockpit DOM: interrupted session enables controls and places input-note in footer; accepted dims disabled selects', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://cockpit-int.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'EventSource'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    FormData: dom.window.FormData, AbortController: dom.window.AbortController,
    EventSource: undefined,
  });

  const at = '2026-11-23T16:30:00.000Z';
  const calls = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      {
        id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', allowCustomModel: false,
        models: [
          { value: 'default', label: '跟随 CLI 默认', source: 'default', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
          { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
          { value: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)', source: 'cli', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
          { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', source: 'cli', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
        ],
      },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-int', projectId: 'p', title: '配额耗尽中断', goal: '测试', template: 'session', status: 'needs_attention', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-int', workItemId: 'w-int', stageKey: 'session', agentId: 'agy', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-int', attempt: 1, state: 'interrupted', branch: 'agent-os/int', worktree: '/tmp/wt', permissionMode: 'bypassPermissions',
          model: { requested: 'default', value: 'gemini-4-neon', source: 'acp', switchable: true, options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' }, { value: 'gemini-pro-orchestrator-g1-pro', label: 'Orchestrator (Argon)', source: 'cli' }, { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', source: 'cli' }] },
          effort: { requested: 'high', value: 'high', supported: ['low', 'high'], defaultEffort: 'high', switchable: true },
          canAccept: false, approvals: [], pendingInputs: [],
          resume: { available: true, reason: '本机会话已中断（退出码 0）' },
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '继续', at, delivered: true }], steps: [], state: 'interrupted', conclusion: '配额耗尽' }],
        },
      },
      {
        workItem: { id: 'w-acc', projectId: 'p', title: '已验收', goal: '完成', template: 'session', status: 'done', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-acc', workItemId: 'w-acc', stageKey: 'session', agentId: 'agy', status: 'done', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-acc', attempt: 1, state: 'accepted', branch: 'agent-os/acc', worktree: '/tmp/wt2', permissionMode: 'auto',
          model: { requested: 'gemini-4-neon', value: 'gemini-4-neon', source: 'acp', switchable: false, options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' }] },
          effort: { requested: 'high', value: 'high', supported: ['low', 'high'], defaultEffort: 'high', switchable: false },
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '完成', at, delivered: true }], steps: [], state: 'review', conclusion: '已完成' }],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path.endsWith('/model')) {
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      snapshot.items[0].session.model.requested = body.model;
      return Response.json({ model: body.model, appliesNextTurn: true, session: snapshot.items[0].session }, { status: 202 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-int.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 60, minRetryMs: 20, maxRetryMs: 60 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  // Select interrupted session
  await until(() => document.querySelector('button[data-session="w-int"]'));
  document.querySelector('button[data-session="w-int"]').click();
  await until(() => document.querySelector('[data-session-model]'));

  const modelBtn = document.querySelector('[data-session-model]');
  const modeSelect = document.querySelector('[data-session-mode]');
  assert.equal(document.querySelector('[data-effort-toggle="session"]'), null);
  assert.equal(modelBtn.disabled, false);
  assert.equal(modeSelect.disabled, false);
  assert.equal(modelBtn.classList.contains('is-disabled'), false);
  assert.equal(modelBtn.querySelector('.cockpit-me-pill-model').textContent, 'Gemini 4 Neon');
  assert.equal(modelBtn.querySelector('[data-effort-pill-text]').textContent, 'high');

  // [data-input-note] must live inside .session-compose-foot, NOT inside .session-actions
  const inputNote = document.querySelector('[data-input-note]');
  assert.ok(inputNote.closest('.session-compose-foot'));
  assert.equal(inputNote.closest('.session-actions'), null);

  // Switch model on interrupted session directly on Option A single-surface popover (and verify duplicate Orchestrator (Argon) label is deduplicated)
  modelBtn.click();
  const popBefore = document.querySelector('[data-me-popover="session"]');
  assert.equal(popBefore.hidden, false);
  assert.equal(document.querySelector('[data-model-popover="session"]').hidden, false);
  assert.equal(document.querySelector('[data-effort-popover="session"]').hidden, false);
  const argonOptions = [...document.querySelectorAll('[data-model-popover="session"] [data-model-pick]')].filter(el => el.textContent.includes('Orchestrator (Argon)'));
  assert.equal(argonOptions.length, 1, 'duplicate runtime vs catalog label should be deduplicated');
  document.querySelector('[data-model-popover="session"] [data-model-pick="claude-sonnet-4-6"]').click();
  await until(() => calls.some(c => c.path.endsWith('/model') && c.body.model === 'claude-sonnet-4-6'));
  assert.equal(document.querySelector('[data-me-popover="session"]'), popBefore, 'interrupted model switch patches popover in-place');

  // Select accepted session -> model trigger is disabled with .is-disabled + tooltip
  const acceptedToggle = document.querySelector('[data-ended-drawer] summary');
  if (acceptedToggle) acceptedToggle.click();
  await until(() => document.querySelector('button[data-session="w-acc"]'));
  document.querySelector('button[data-session="w-acc"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-acc');

  const accModel = document.querySelector('[data-session-model]');
  assert.equal(accModel.disabled, true);
  assert.equal(accModel.classList.contains('is-disabled'), true);
  assert.match(accModel.title, /已验收结束/);
});

test('agy model switch: atomic model+effort sync, in-flight effort queuing without 409, fixed-model clearing, and lightweight SSE session.patch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-agy-sync-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  initRepo(repo);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  // Fake agy ACP with per-model thought_level tiers (4-tier neon, 3-tier argon, 0-tier fixed flash) + 120ms switch latency
  const agyScript = join(root, 'fake-agy-dynamic.mjs');
  const agyLog = join(root, 'agy-dynamic-log.json');
  writeFileSync(agyScript, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const changes = [];
    const flush = () => writeFileSync(${JSON.stringify(agyLog)}, JSON.stringify(changes));
    const tiers = {
      'gemini-4-neon': { def: 'high', list: ['low', 'medium', 'high', 'xhigh'] },
      'gemini-4-argon': { def: 'medium', list: ['low', 'medium', 'high'] },
      'gemini-3.8-flash': { def: null, list: [] },
    };
    let currentModel = 'gemini-4-neon';
    let currentThought = 'high';
    const configOptions = () => {
      const m = tiers[currentModel];
      const opts = [
        { id: 'model', category: 'model', currentValue: currentModel, options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
          { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        ] },
      ];
      if (m.list.length) {
        opts.push({ id: 'thought_level', category: 'thought_level', currentValue: currentThought, options: m.list.map(v => ({ value: v, name: v })) });
      }
      return opts;
    };
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { authMethods: [{ id: 'oauth-personal' }] } })); return; }
      if (msg.method === 'authenticate') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })); return; }
      if (msg.method === 'session/new') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-dyn-1', configOptions: configOptions() } })); return; }
      if (msg.method === 'session/set_mode') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })); return; }
      if (msg.method === 'session/set_config_option') {
        const reply = () => {
          changes.push({ configId: msg.params.configId, value: msg.params.value });
          if (msg.params.configId === 'model') {
            currentModel = msg.params.value;
            // ACP resets thought_level to new model default when switching models
            currentThought = tiers[currentModel].def;
          } else if (msg.params.configId === 'thought_level') {
            currentThought = msg.params.value;
          }
          flush();
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } }));
        };
        if (msg.params.configId === 'model') setTimeout(reply, 120);
        else reply();
        return;
      }
      if (msg.method === 'session/prompt') {
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-dyn-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到。\\n状态：等你回答' } } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
      }
    });
  `);

  const modelCatalog = new LocalModelCatalog(dataDir, {
    env: { HOME: root },
    probe: async () => ({
      options: [
        { value: 'gemini-4-neon', label: 'Gemini 4 Neon', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { value: 'gemini-4-argon', label: 'Gemini 4 Argon', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      ],
      detectedDefault: 'gemini-4-neon',
      defaultSupportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      probedAt: '2026-12-04T00:00:00Z',
    }),
  });
  await modelCatalog.warm(['agy']);

  const executor = new LocalStageExecutor({
    dataDir, worktreeDir, agyCommand: [process.execPath, agyScript], modelCatalog, env: { HOME: root },
  });
  const { db } = openDatabase(join(dataDir, 'center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const agyAgent = { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'], maxConcurrency: 2 };
  const project = { id: 'p', name: '偃师', workspaceDir: repo };
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'agy-sync-core', agents: new AgentRegistry([agyAgent], [project], [], {}, true), leaseMs: 5_000, pollIntervalMs: 30, globalConcurrency: 2,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project], controls: scheduler, liveInput: executor,
    cockpit: { executor, projectId: 'p', agents: [agyAgent], modelCatalog },
    sessionStreamThrottleMs: 15,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  scheduler.start();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const streamAbort = new AbortController();

  t.after(async () => {
    streamAbort.abort();
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) await executor.ensureStopped(stage).catch(() => {});
    }
    modelCatalog.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const until = async (fn, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for condition');
  };

  const created = await (await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: 'p', template: 'session', title: 'agy-sync', goal: '测试模型联动', agents: { develop: 'agy' }, effort: 'xhigh' }),
  })).json();
  const stageId = created.stages[0].id;
  const stage = await until(() => {
    const st = store.getStageTask(stageId);
    return st?.status === 'claimed' && executor.session(st).rounds[0]?.state === 'question' ? st : undefined;
  });

  // 1. Verify runtimeModelOptions retains catalog supportedEfforts
  const initialSession = executor.session(stage);
  const argonOpt = initialSession.model.options.find(o => o.value === 'gemini-4-argon');
  assert.deepEqual(argonOpt?.supportedEfforts, ['low', 'medium', 'high'], 'runtimeModelOptions must retain per-model supportedEfforts');

  // 2. Open SSE session stream to verify model/effort updates travel as lightweight session.patch (not full session.snapshot)
  const sseEvents = [];
  const sseRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${encodeURIComponent(stageId)}/stream`, {
    headers: { authorization: `Bearer ${token}` }, signal: streamAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await sseReader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = sseBuf.indexOf('\n\n')) >= 0) {
          const block = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          const ev = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim();
          const dataLine = /^data:\s*(.+)$/m.exec(block)?.[1]?.trim();
          if (ev && dataLine) sseEvents.push({ event: ev, data: JSON.parse(dataLine) });
        }
      }
    } catch { /* aborted on teardown */ }
  })();
  await until(() => sseEvents.some(e => e.event === 'session.snapshot'));
  const snapshotsBefore = sseEvents.filter(e => e.event === 'session.snapshot').length;

  // 3. Atomic switch to gemini-4-argon (effort: high) -> immediate 202 already reflects 3-tier supported list without stale xhigh
  const switchRes = await fetch(`${baseUrl}/api/v1/stages/${stageId}/model?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-argon', effort: 'high' }),
  });
  assert.equal(switchRes.status, 202);
  const switchBody = await switchRes.json();
  assert.deepEqual(switchBody.session.effort.supported, ['low', 'medium', 'high']);
  assert.equal(switchBody.session.effort.requested, 'high');
  assert.equal(switchBody.session.effort.value, undefined, 'stale xhigh runtimeEffort must be cleared while model switch is in-flight');

  // 4. Immediately change effort to low WHILE model switch is still in-flight (120ms ACP delay) -> no 409, queued behind model settle!
  const midFlightEffort = await fetch(`${baseUrl}/api/v1/stages/${stageId}/effort?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ effort: 'low' }),
  });
  assert.equal(midFlightEffort.status, 202, 'effort switch during in-flight agy model switch must queue instead of 409');

  await until(() => executor.session(store.getStageTask(stageId)).model?.value === 'gemini-4-argon'
    && executor.session(store.getStageTask(stageId)).effort?.value === 'low');
  const agyChanges = JSON.parse(readFileSync(agyLog, 'utf8'));
  const argonModelIdx = agyChanges.findIndex(c => c.configId === 'model' && c.value === 'gemini-4-argon');
  const lowAfterArgonIdx = agyChanges.findIndex((c, i) => i > argonModelIdx && c.configId === 'thought_level' && c.value === 'low');
  assert.ok(argonModelIdx >= 0 && lowAfterArgonIdx > argonModelIdx, 'thought_level=low must be sent strictly AFTER model=gemini-4-argon settles');

  // Verify SSE transmitted model/effort updates via lightweight session.patch without re-sending session.snapshot
  await until(() => sseEvents.some(e => e.event === 'session.patch' && e.data.model?.value === 'gemini-4-argon' && e.data.effort?.value === 'low'));
  assert.equal(sseEvents.filter(e => e.event === 'session.snapshot').length, snapshotsBefore, 'model/effort switch must not trigger full session.snapshot');

  // 5. Switch to fixed-reasoning gemini-3.8-flash -> clears effortOptions, runtimeEffort, and marks effort non-switchable
  const flashRes = await fetch(`${baseUrl}/api/v1/stages/${stageId}/model?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-3.8-flash' }),
  });
  assert.equal(flashRes.status, 202);
  await until(() => executor.session(store.getStageTask(stageId)).model?.value === 'gemini-3.8-flash');
  const flashSess = executor.session(store.getStageTask(stageId));
  assert.equal(flashSess.effort.supported, undefined, 'fixed-reasoning model must clear stale effortOptions');
  assert.equal(flashSess.effort.value, undefined, 'fixed-reasoning model must clear stale runtimeEffort');
  assert.equal(flashSess.effort.switchable, false);
});

test('cockpit DOM Option A: 0ms caliper sync on model switch, zero-teardown patching, and optimistic lock against stale poll', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-opt-a.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'EventSource'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    FormData: dom.window.FormData, AbortController: dom.window.AbortController,
    EventSource: undefined,
  });

  const at = '2026-12-04T12:00:00.000Z';
  const calls = [];
  let releaseModelReq;
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      {
        id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', allowCustomModel: false,
        models: [
          { value: 'default', label: '跟随 CLI 默认（Gemini 4 Neon）', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { value: 'gemini-4-argon', label: 'Gemini 4 Argon', source: 'cli', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
          { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', source: 'cli' },
        ],
      },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-a', projectId: 'p', title: '方案A联调', goal: '测试', template: 'session', status: 'running', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-a', workItemId: 'w-a', stageKey: 'session', agentId: 'agy', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-a', attempt: 1, state: 'question', branch: 'agent-os/a', worktree: '/tmp/wt-a', permissionMode: 'auto',
          // Intentionally omit supportedEfforts on runtime model.options to verify frontend catalog enrichment
          model: {
            requested: 'gemini-4-neon', value: 'gemini-4-neon', source: 'acp', switchable: true,
            options: [
              { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' },
              { value: 'gemini-4-argon', label: 'Gemini 4 Argon', source: 'cli' },
              { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', source: 'cli' },
            ],
          },
          effort: { requested: 'xhigh', value: 'xhigh', supported: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', switchable: true },
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: 'hi', at, delivered: true }], steps: [], state: 'question', conclusion: 'ok' }],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(structuredClone(snapshot));
    if (path.endsWith('/model')) {
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      if (body.model === 'gemini-4-argon') {
        await new Promise(resolve => { releaseModelReq = resolve; });
        snapshot.items[0].session.model.requested = 'gemini-4-argon';
        snapshot.items[0].session.model.value = 'gemini-4-argon';
        snapshot.items[0].session.effort = { requested: 'high', value: 'high', supported: ['low', 'medium', 'high'], defaultEffort: 'medium', switchable: true };
      } else if (body.model === 'gemini-3.8-flash') {
        snapshot.items[0].session.model.requested = 'gemini-3.8-flash';
        snapshot.items[0].session.model.value = 'gemini-3.8-flash';
        snapshot.items[0].session.effort = { requested: 'default', switchable: false };
      }
      return Response.json({ model: body.model, session: structuredClone(snapshot.items[0].session) }, { status: 202 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-opt-a.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, structuredClone(snapshot),
    undefined, undefined, { pollIntervalMs: 30, minRetryMs: 20, maxRetryMs: 40 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('button[data-session="w-a"]'));
  document.querySelector('button[data-session="w-a"]').click();
  await until(() => document.querySelector('[data-session-model]'));

  document.querySelector('[data-model-toggle="session"]').click();
  const popNode = document.querySelector('[data-me-popover="session"]');
  assert.equal(popNode.hidden, false);
  assert.equal(document.querySelector('[data-effort-track="session"]').dataset.effortLevels, 'low,medium,high,xhigh');

  // Switch from 4-tier neon (xhigh) -> 3-tier argon while POST /model is pending:
  document.querySelector('[data-model-popover="session"] [data-model-pick="gemini-4-argon"]').click();
  // 0ms immediate updates BEFORE HTTP resolves:
  assert.equal(document.querySelector('[data-me-popover="session"]'), popNode, 'popover DOM must survive model switch without teardown');
  assert.equal(document.querySelector('[data-session-model] .cockpit-me-pill-model').textContent, 'Gemini 4 Argon');
  assert.equal(document.querySelector('[data-session-model] [data-effort-pill-text]').textContent, 'high');
  assert.equal(document.querySelector('[data-effort-track="session"]').dataset.effortLevels, 'low,medium,high');
  assert.match(document.querySelector('[data-effort-popover="session"]').textContent, /原 xhigh 已就近适配至 high/);
  assert.deepEqual(calls[0].body, { model: 'gemini-4-argon', effort: 'high' });

  // Wait >2 poll cycles (60ms) while server still returns stale neon/xhigh -> optimistic lock must hold argon/high smoothly!
  await new Promise(r => setTimeout(r, 80));
  assert.equal(document.querySelector('[data-me-popover="session"]'), popNode, 'background polling must not tear down open popover');
  assert.equal(document.querySelector('[data-session-model] .cockpit-me-pill-model').textContent, 'Gemini 4 Argon');
  assert.equal(document.querySelector('[data-session-model] [data-effort-pill-text]').textContent, 'high');

  // Resolve POST /model and switch to fixed-reasoning Flash -> caliper collapses cleanly to 固定推理
  releaseModelReq();
  await until(() => document.querySelector('[data-me-status]')?.textContent.includes('实时生效'));
  document.querySelector('[data-model-popover="session"] [data-model-pick="gemini-3.8-flash"]').click();
  assert.equal(document.querySelector('[data-me-popover="session"]'), popNode);
  assert.equal(document.querySelector('[data-effort-track="session"]'), null, 'fixed-reasoning model hides caliper slider');
  assert.match(document.querySelector('[data-effort-popover="session"]').textContent, /固定推理/);
  assert.equal(document.querySelector('[data-session-model] [data-effort-pill-text]'), null);
});
