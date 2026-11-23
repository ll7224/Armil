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

test('cockpit DOM: slim 2-line header, dual-pill compose bar, and effort slider popover with model fallback & reset', async t => {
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

  // Open new-session effort slider, pick max
  document.querySelector('[data-effort-toggle="new"]').click();
  assert.equal(document.querySelector('[data-effort-popover="new"]').hidden, false);
  document.querySelector('[data-effort-popover="new"] [data-effort-pick="max"]').click();
  assert.equal(document.querySelector('[data-effort-toggle="new"] .cockpit-effort-pill-text').textContent, 'max');

  // Switch model to haiku -> max not supported -> falls back to default medium with notice
  const modelSel = document.querySelector('[data-session-new] select[name="model"]');
  modelSel.value = 'haiku';
  modelSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(document.querySelector('[data-effort-toggle="new"] .cockpit-effort-pill-text').textContent, 'medium');
  assert.match(document.querySelector('[data-effort-popover="new"]').textContent, /已回落至默认 medium/);

  // Switch back to default, select xhigh, and submit
  modelSel.value = 'default';
  modelSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  document.querySelector('[data-effort-popover="new"] [data-effort-pick="xhigh"]').click();
  document.querySelector('[name="goal"]').value = '用 xhigh 跑一轮';
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => document.querySelector('[data-session-compose]'));
  assert.equal(calls[0].body.effort, 'xhigh');

  // Verify slim 2-line header has no mode/model/effort controls
  assert.equal(document.querySelector('.session-meta [data-session-mode]'), null);
  assert.equal(document.querySelector('.session-meta [data-session-model]'), null);
  assert.equal(document.querySelector('.session-meta [data-effort-toggle]'), null);
  assert.match(document.querySelector('.session-meta').textContent, /agent-os\/eff/);

  // In-session effort slider: open, pick low, then reset to default
  document.querySelector('[data-effort-toggle="session"]').click();
  assert.equal(document.querySelector('[data-effort-popover="session"]').hidden, false);
  document.querySelector('[data-effort-popover="session"] [data-effort-pick="low"]').click();
  await until(() => calls.some(c => c.path.endsWith('/effort') && c.body.effort === 'low'));
  await until(() => document.querySelector('[data-effort-toggle="session"] .cockpit-effort-pill-text').textContent === 'low');

  document.querySelector('[data-effort-reset="session"]').click();
  await until(() => calls.some(c => c.path.endsWith('/effort') && c.body.effort === 'default'));
  await until(() => document.querySelector('[data-effort-toggle="session"] .cockpit-effort-pill-text').textContent === 'high');

  // Escape closes effort popover
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.querySelector('[data-effort-popover="session"]').hidden, true);
});
