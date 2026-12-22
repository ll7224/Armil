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

test('3-engine serviceTier: Claude (--fast-mode + apply_flag_settings + cooldown), Codex (priority/ultrafast/null reset + adaptation), and agy rejection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-service-tier-3eng-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  initRepo(repo);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  // Fake Claude CLI recording argv, fastMode toggles, and reporting fast_mode_state
  const claudeScript = join(root, 'fake-claude.mjs');
  const claudeLog = join(root, 'claude-calls.json');
  writeFileSync(claudeScript, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const seen = { argv: process.argv.slice(2), flagSettings: [], models: [] };
    const flush = () => writeFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(seen));
    flush();
    const fastIdx = seen.argv.indexOf('--fast-mode');
    let fastEnabled = fastIdx >= 0 && seen.argv[fastIdx + 1] === 'on';
    let currentModel = 'opus';
    let promptHook;
    let pendingUser;
    let round = 0;
    const replyUser = line => {
      round++;
      const cooldown = round === 2 && fastEnabled;
      console.log(line);
      console.log(JSON.stringify({
        type: 'system', subtype: 'init', model: currentModel,
        fast_mode_state: cooldown ? 'cooldown' : (fastEnabled ? 'on' : 'off'),
        ...(cooldown ? { fast_mode_disabled_reason: 'cooldown' } : {}),
      }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '收到。\\n状态：等你回答' }] } }));
      console.log(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false, result: '收到。\\n状态：等你回答',
        fast_mode_state: cooldown ? 'cooldown' : (fastEnabled ? 'on' : 'off'),
        ...(cooldown ? { fast_mode_disabled_reason: 'cooldown' } : {}),
      }));
    };
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
        promptHook = msg.request?.hooks?.UserPromptSubmit?.[0]?.hookCallbackIds?.[0];
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [
          { value: 'default', resolvedModel: 'opus', supportsFastMode: true, supportedEffortLevels: ['low', 'medium', 'high'] },
          { value: 'opus', resolvedModel: 'opus', displayName: 'Opus', supportsFastMode: true, supportedEffortLevels: ['low', 'medium', 'high'] },
          { value: 'haiku', resolvedModel: 'haiku', displayName: 'Haiku', supportsFastMode: false, supportedEffortLevels: ['low', 'medium'] },
        ] } } }));
        return;
      }
      if (msg.type === 'control_response' && pendingUser && msg.response?.request_id === 'prompt-hook-' + (round + 1)) {
        const u = pendingUser; pendingUser = undefined;
        replyUser(u);
        return;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'apply_flag_settings') {
        seen.flagSettings.push(msg.request.settings ?? {});
        if (typeof msg.request.settings?.fastMode === 'boolean') fastEnabled = msg.request.settings.fastMode;
        flush();
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }));
        return;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'set_model') {
        currentModel = msg.request.model;
        seen.models.push(msg.request.model);
        flush();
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

  // Fake Codex app-server recording thread/start and turn/start serviceTier (preserving explicit null vs omitted)
  const codexScript = join(root, 'fake-codex.mjs');
  const codexLog = join(root, 'codex-calls.json');
  writeFileSync(codexScript, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const record = { starts: [], turns: [] };
    const flush = () => writeFileSync(${JSON.stringify(codexLog)}, JSON.stringify(record));
    let turnNum = 0;
    let activeTier = null;
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { console.log(JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.175.0' } })); return; }
      if (msg.method === 'thread/start') {
        const hasTier = Object.hasOwn(msg.params ?? {}, 'serviceTier');
        activeTier = hasTier ? msg.params.serviceTier : null;
        record.starts.push({ model: msg.params?.model ?? null, hasServiceTier: hasTier, serviceTier: activeTier });
        flush();
        console.log(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr-tier-1' }, model: msg.params?.model ?? 'xingchi/gpt-6.1-sol', serviceTier: activeTier } }));
        return;
      }
      if (msg.method === 'turn/steer') {
        console.log(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'no active turn' } }));
        return;
      }
      if (msg.method === 'turn/start') {
        turnNum++;
        const hasTier = Object.hasOwn(msg.params ?? {}, 'serviceTier');
        if (hasTier) activeTier = msg.params.serviceTier;
        record.turns.push({ model: msg.params?.model ?? null, hasServiceTier: hasTier, serviceTier: hasTier ? msg.params.serviceTier : '__omitted__' });
        flush();
        const turnId = 'turn-' + turnNum;
        console.log(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }));
        console.log(JSON.stringify({ method: 'thread/settings/updated', params: { threadId: 'thr-tier-1', threadSettings: { serviceTier: activeTier } } }));
        console.log(JSON.stringify({ method: 'turn/started', params: { turn: { id: turnId } } }));
        const statusLine = turnNum === 5 ? '状态：完成' : '状态：等你回答';
        console.log(JSON.stringify({ method: 'item/completed', params: { turnId, item: { id: 'answer-' + turnNum, type: 'agentMessage', text: '好的。\\n' + statusLine } } }));
        console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } }));
      }
    });
  `);

  // Fake agy ACP
  const agyScript = join(root, 'fake-agy.mjs');
  writeFileSync(agyScript, `
    import { createInterface } from 'node:readline';
    const configOptions = [
      { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    ];
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { authMethods: [{ id: 'oauth-personal' }] } })); return; }
      if (msg.method === 'authenticate') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })); return; }
      if (msg.method === 'session/new') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-tier-1', configOptions } })); return; }
      if (msg.method === 'session/set_mode') { console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })); return; }
      if (msg.method === 'session/prompt') {
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-tier-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到。\\n状态：等你回答' } } } }));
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
            { value: 'opus', label: 'Opus', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high', serviceTiers: [{ id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' }] },
            { value: 'haiku', label: 'Haiku', supportedEfforts: ['low', 'medium'], defaultEffort: 'medium' },
          ],
          detectedDefault: 'opus',
          defaultSupportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
          defaultServiceTiers: [{ id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' }],
          probedAt: '2026-12-09T00:00:00Z',
        };
      }
      if (engine === 'codex') {
        return {
          options: [
            {
              value: 'xingchi/gpt-6.1-sol', label: 'xingchi/gpt-6.1-sol',
              supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
              serviceTiers: [
                { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
                { id: 'ultrafast', name: 'Ultrafast', description: '' },
              ],
            },
            {
              value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol',
              supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high',
              serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
            },
            { value: 'gpt-image-2', label: 'GPT Image 2' },
          ],
          detectedDefault: 'xingchi/gpt-6.1-sol',
          defaultSupportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
          defaultServiceTiers: [
            { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
            { id: 'ultrafast', name: 'Ultrafast', description: '' },
          ],
          probedAt: '2026-12-09T00:00:00Z',
        };
      }
      return {
        options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
        detectedDefault: 'gemini-4-neon',
        probedAt: '2026-12-09T00:00:00Z',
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
    owner: 'service-tier-test-core',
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
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for condition');
  };

  // --- 1. agy rejects non-default serviceTier on work-item creation ---
  const agyRejectCreate = await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: 'p', template: 'session', title: 'agy-bad', goal: 'test', agents: { develop: 'agy' }, serviceTier: 'fast' }),
  });
  assert.equal(agyRejectCreate.status, 400);

  // Create normal agy session and verify POST /service-tier rejects
  const agyItem = await (await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: 'p', template: 'session', title: 'agy-ok', goal: 'test', agents: { develop: 'agy' } }),
  })).json();
  const agyStageId = agyItem.stages[0].id;
  await until(() => {
    const st = store.getStageTask(agyStageId);
    return st?.status === 'claimed' && executor.session(st).rounds[0]?.state === 'question';
  });
  const agyRejectSwitch = await fetch(`${baseUrl}/api/v1/stages/${agyStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'priority' }),
  });
  assert.equal(agyRejectSwitch.status, 400);

  // --- 2. Claude Code: --fast-mode on, live apply_flag_settings, cooldown state, auto-reset on Haiku ---
  const claudeItem = await (await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: 'p', template: 'session', title: 'claude-fast', goal: '快速排查', agents: { develop: 'claude' }, serviceTier: 'fast' }),
  })).json();
  const claudeStageId = claudeItem.stages[0].id;
  await until(() => {
    const st = store.getStageTask(claudeStageId);
    if (!st || st.status !== 'claimed') return false;
    const sess = executor.session(st, undefined, undefined, undefined, undefined, claudeItem.serviceTier);
    return sess.rounds[0]?.state === 'question' && sess.serviceTier?.state === 'on';
  });
  const claudeSeen1 = JSON.parse(readFileSync(claudeLog, 'utf8'));
  const fmIdx = claudeSeen1.argv.indexOf('--fast-mode');
  assert.ok(fmIdx >= 0 && claudeSeen1.argv[fmIdx + 1] === 'on', 'Claude starts with --fast-mode on');
  let claudeSess = executor.session(store.getStageTask(claudeStageId), undefined, undefined, undefined, undefined, claudeItem.serviceTier);
  assert.equal(claudeSess.serviceTier?.requested, 'fast');
  assert.equal(claudeSess.serviceTier?.state, 'on');
  assert.equal(claudeSess.serviceTier?.switchable, true);

  // Toggle Fast OFF live
  const claudeOff = await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'default' }),
  });
  assert.equal(claudeOff.status, 202);
  await until(() => JSON.parse(readFileSync(claudeLog, 'utf8')).flagSettings.some(s => s.fastMode === false));

  // Toggle Fast ON live & trigger round 2 (fake CLI emits cooldown)
  const claudeOn = await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'fast' }),
  });
  assert.equal(claudeOn.status, 202);
  await until(() => JSON.parse(readFileSync(claudeLog, 'utf8')).flagSettings.some(s => s.fastMode === true));
  const claudeR2 = await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/input?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ body: '继续第二轮' }),
  });
  assert.equal(claudeR2.status, 202);
  await until(() => {
    const sess = executor.session(store.getStageTask(claudeStageId));
    return sess.rounds.length >= 2 && sess.rounds[1]?.state === 'question' && sess.serviceTier?.state === 'cooldown';
  });
  claudeSess = executor.session(store.getStageTask(claudeStageId));
  assert.equal(claudeSess.serviceTier?.state, 'cooldown');
  assert.equal(claudeSess.serviceTier?.disabledReason, 'cooldown');

  // Switch model from Opus -> Haiku (no fast support) => auto-resets serviceTier to default and sends fastMode: false
  const flagsBeforeHaiku = JSON.parse(readFileSync(claudeLog, 'utf8')).flagSettings.length;
  const toHaiku = await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/model?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'haiku' }),
  });
  assert.equal(toHaiku.status, 202);
  const haikuBody = await toHaiku.json();
  assert.equal(haikuBody.serviceTier, 'default');
  await until(() => JSON.parse(readFileSync(claudeLog, 'utf8')).flagSettings.slice(flagsBeforeHaiku).some(s => s.fastMode === false));
  claudeSess = executor.session(store.getStageTask(claudeStageId));
  assert.equal(claudeSess.serviceTier?.requested, 'default');
  assert.equal(claudeSess.serviceTier?.switchable, false);

  // --- 3. Codex: ultrafast start -> priority -> default (null reset!) -> ultrafast -> model adapt to priority -> model adapt to default ---
  const codexItem = await (await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({
      projectId: 'p', template: 'session', title: 'codex-tiers', goal: '极速测试',
      agents: { develop: 'codex' }, model: 'xingchi/gpt-6.1-sol', serviceTier: 'ultrafast',
    }),
  })).json();
  const codexStageId = codexItem.stages[0].id;
  await until(() => {
    const st = store.getStageTask(codexStageId);
    return st?.status === 'claimed' && executor.session(st).rounds[0]?.state === 'question';
  });
  let codexCalls = JSON.parse(readFileSync(codexLog, 'utf8'));
  assert.equal(codexCalls.starts[0].serviceTier, 'ultrafast', 'thread/start receives ultrafast');
  assert.equal(codexCalls.turns[0].serviceTier, 'ultrafast', 'turn 1 receives ultrafast');

  // Turn 2: switch to priority (Fast)
  const toPriority = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'priority' }),
  });
  assert.equal(toPriority.status, 202);
  const toPriorityBody = await toPriority.json();
  assert.equal(toPriorityBody.appliesNextTurn, true);
  assert.equal(toPriorityBody.serviceTier, 'priority');
  await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/input?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ body: 'turn 2 priority' }),
  });
  await until(() => {
    const sess = executor.session(store.getStageTask(codexStageId));
    return sess.rounds.length >= 2 && sess.rounds[1]?.state === 'question' && sess.serviceTier?.value === 'priority';
  });
  codexCalls = JSON.parse(readFileSync(codexLog, 'utf8'));
  assert.equal(codexCalls.turns[1].serviceTier, 'priority', 'turn 2 receives priority');

  // Turn 3: revert to default -> MUST explicitly send serviceTier: null (not ultrafast!)
  const toDefault = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'default' }),
  });
  assert.equal(toDefault.status, 202);
  await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/input?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ body: 'turn 3 default' }),
  });
  await until(() => {
    const sess = executor.session(store.getStageTask(codexStageId));
    return sess.rounds.length >= 3 && sess.rounds[2]?.state === 'question' && sess.serviceTier?.value === undefined;
  });
  codexCalls = JSON.parse(readFileSync(codexLog, 'utf8'));
  assert.equal(codexCalls.turns[2].hasServiceTier, true, 'turn 3 must explicitly include serviceTier key');
  assert.equal(codexCalls.turns[2].serviceTier, null, 'turn 3 must send serviceTier: null to clear thread override');

  // Turn 4: set ultrafast, then switch model to gpt-6.2-sol (priority only) -> auto-adapts ultrafast -> priority
  await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'ultrafast' }),
  });
  const toSol62 = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/model?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gpt-6.2-sol' }),
  });
  assert.equal(toSol62.status, 202);
  const sol62Body = await toSol62.json();
  assert.equal(sol62Body.serviceTier, 'priority', 'ultrafast adapts down to priority on Fast-only model');
  await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/input?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ body: 'turn 4 adapted priority' }),
  });
  await until(() => {
    const sess = executor.session(store.getStageTask(codexStageId));
    return sess.rounds.length >= 4 && sess.rounds[3]?.state === 'question' && sess.serviceTier?.value === 'priority';
  });
  codexCalls = JSON.parse(readFileSync(codexLog, 'utf8'));
  assert.equal(codexCalls.turns[3].model, 'gpt-6.2-sol');
  assert.equal(codexCalls.turns[3].serviceTier, 'priority');

  // Turn 5: switch model to gpt-image-2 (no speed tiers) -> auto-adapts priority -> default (null)
  const toImg = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/model?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gpt-image-2' }),
  });
  assert.equal(toImg.status, 202);
  const imgBody = await toImg.json();
  assert.equal(imgBody.serviceTier, 'default');
  await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/input?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ body: 'turn 5 no-tier' }),
  });
  await until(() => {
    const sess = executor.session(store.getStageTask(codexStageId));
    return sess.rounds.length >= 5 && sess.rounds[4]?.state === 'review' && sess.serviceTier?.value === undefined;
  });
  codexCalls = JSON.parse(readFileSync(codexLog, 'utf8'));
  assert.equal(codexCalls.turns[4].serviceTier, null);

  // Full cockpit snapshot must validate against CockpitSchema
  const cockpitRes = await fetch(`${baseUrl}/api/v1/cockpit`, { headers });
  assert.equal(cockpitRes.status, 200);
  const cockpitJson = await cockpitRes.json();
  assert.doesNotThrow(() => CockpitSchema.parse(cockpitJson));

  // Accept codex session -> subsequent service-tier change must return 409
  const acceptRes = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/accept?attempt=1`, { method: 'POST', headers, body: '{}' });
  assert.equal(acceptRes.status, 202);
  await until(() => store.getStageTask(codexStageId)?.status === 'completed');
  const acceptedReject = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'priority' }),
  });
  assert.equal(acceptedReject.status, 409);
});

test('cockpit DOM speed tiers: adaptive toggle/menu, tooltip copy, model adaptation without popover teardown, and agy hiding', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-speed.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'EventSource'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    FormData: dom.window.FormData, AbortController: dom.window.AbortController,
    EventSource: undefined,
  });

  const at = '2026-12-09T12:00:00.000Z';
  const calls = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      {
        id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', allowCustomModel: false,
        models: [
          { value: 'default', label: '跟随 CLI 默认（Gemini 4 Neon）', source: 'default' },
          { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' },
        ],
      },
      {
        id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', allowCustomModel: true,
        models: [
          {
            value: 'default', label: '跟随 CLI 默认（Opus）', source: 'default',
            supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high',
            serviceTiers: [{ id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' }],
          },
          {
            value: 'opus', label: 'Opus', source: 'cli',
            supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high',
            serviceTiers: [{ id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' }],
          },
          { value: 'haiku', label: 'Haiku', source: 'cli', supportedEfforts: ['low', 'medium'], defaultEffort: 'medium' },
        ],
      },
      {
        id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', allowCustomModel: true,
        models: [
          {
            value: 'default', label: '跟随 CLI 默认（GPT-6.2-Sol）', source: 'default',
            supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high',
            serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
          },
          {
            value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', source: 'cli',
            supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high',
            serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
          },
          {
            value: 'xingchi/gpt-6.1-sol', label: 'xingchi/gpt-6.1-sol', source: 'cli',
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
            serviceTiers: [
              { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
              { id: 'ultrafast', name: 'Ultrafast', description: '' },
            ],
          },
          { value: 'gpt-image-2', label: 'GPT Image 2', source: 'cli' },
        ],
      },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-codex', projectId: 'p', title: 'Codex 极速会话', goal: '测试', template: 'session', status: 'running', requestedAgents: { develop: 'codex' }, serviceTier: 'ultrafast', createdAt: at, updatedAt: at },
        stage: { id: 's-codex', workItemId: 'w-codex', stageKey: 'session', agentId: 'codex', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-codex', attempt: 1, state: 'question', permissionMode: 'auto',
          model: { requested: 'xingchi/gpt-6.1-sol', value: 'xingchi/gpt-6.1-sol', source: 'codex', switchable: true, appliesNextTurn: true },
          effort: { requested: 'high', value: 'high', supported: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', switchable: true, appliesNextTurn: true },
          serviceTier: {
            requested: 'ultrafast', value: 'ultrafast',
            supported: [
              { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
              { id: 'ultrafast', name: 'Ultrafast', description: '' },
            ],
            switchable: true, appliesNextTurn: true,
          },
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: 'hi', at, delivered: true }], steps: [], state: 'question', conclusion: 'ok' }],
        },
      },
      {
        workItem: { id: 'w-claude', projectId: 'p', title: 'Claude 冷却态', goal: '测试', template: 'session', status: 'running', requestedAgents: { develop: 'claude' }, serviceTier: 'fast', createdAt: at, updatedAt: at },
        stage: { id: 's-claude', workItemId: 'w-claude', stageKey: 'session', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-claude', attempt: 1, state: 'question', permissionMode: 'auto',
          model: { requested: 'opus', value: 'opus', source: 'claude', switchable: true },
          effort: { requested: 'high', value: 'high', supported: ['low', 'medium', 'high'], defaultEffort: 'high', switchable: true },
          serviceTier: {
            requested: 'fast', value: 'fast', state: 'cooldown', disabledReason: 'cooldown',
            supported: [{ id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' }],
            switchable: true,
          },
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
    if (path === '/api/v1/work-items') {
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      const created = { ...body, id: 'w-new-tier', status: 'running', requestedAgents: body.agents, createdAt: at, updatedAt: at };
      snapshot.items.push({
        workItem: created,
        stage: { id: 's-new-tier', workItemId: created.id, stageKey: 'session', agentId: body.agents.develop, status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-new-tier', attempt: 1, state: 'running', permissionMode: 'auto',
          canAccept: false, approvals: [], pendingInputs: [], rounds: [],
        },
      });
      return Response.json({ ...created, stages: [snapshot.items.at(-1).stage] }, { status: 201 });
    }
    if (path.endsWith('/service-tier')) {
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      const target = snapshot.items.find(it => path.includes(it.stage.id));
      target.session.serviceTier = { ...target.session.serviceTier, requested: body.serviceTier };
      return Response.json({ serviceTier: body.serviceTier, appliesNextTurn: true, session: structuredClone(target.session) }, { status: 202 });
    }
    if (path.endsWith('/model')) {
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      const target = snapshot.items.find(it => path.includes(it.stage.id));
      target.session.model.requested = body.model;
      if (body.model === 'gpt-6.2-sol') {
        target.session.serviceTier = {
          requested: body.serviceTier ?? 'priority',
          supported: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
          switchable: true, appliesNextTurn: true,
        };
      } else if (body.model === 'gpt-image-2') {
        target.session.serviceTier = { requested: 'default', switchable: false, appliesNextTurn: true };
      }
      return Response.json({ model: body.model, serviceTier: body.serviceTier, appliesNextTurn: true, session: structuredClone(target.session) }, { status: 202 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-speed.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, structuredClone(snapshot),
    undefined, undefined, { pollIntervalMs: 60, minRetryMs: 20, maxRetryMs: 60 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-session-new]'));

  // 1. Default agent is agy -> speed toggle MUST be hidden
  assert.equal(document.querySelector('[data-service-tier-toggle="new"]'), null, 'agy must hide speed tier button');

  // 2. Switch to Claude (1 tier: Fast) -> direct toggle with 2.5x tooltip
  document.querySelector('[data-agent-toggle]').click();
  document.querySelector('[data-agent-pick="claude"]').click();
  await until(() => document.querySelector('[data-service-tier-toggle="new"]'));
  let newToggle = document.querySelector('[data-service-tier-toggle="new"]');
  assert.equal(newToggle.dataset.serviceTierMode, 'toggle');
  assert.equal(newToggle.dataset.serviceTierValue, 'default');
  assert.match(document.querySelector('[data-new-service-tier-wrap] .cockpit-speed-tip-title').textContent, /约 2\.5 倍速度/);
  assert.equal(document.querySelector('[data-new-service-tier-wrap] .cockpit-speed-tip-sub').textContent, '用量更多');
  newToggle.click();
  newToggle = document.querySelector('[data-service-tier-toggle="new"]');
  assert.equal(newToggle.dataset.serviceTierValue, 'fast');
  assert.equal(newToggle.getAttribute('aria-pressed'), 'true');
  assert.ok(newToggle.classList.contains('is-active'));

  // 3. Switch to Codex -> resets to default; default model gpt-6.2-sol has 1 tier (1.5x speed / 用量更多)
  document.querySelector('[data-agent-toggle]').click();
  document.querySelector('[data-agent-pick="codex"]').click();
  await until(() => document.querySelector('[data-new-service-tier-wrap] .cockpit-speed-tip-title')?.textContent === '1.5 倍速度');
  assert.equal(document.querySelector('[data-new-service-tier-wrap] .cockpit-speed-tip-sub').textContent, '用量更多');
  assert.equal(document.querySelector('[data-service-tier-toggle="new"]').dataset.serviceTierMode, 'toggle');

  // 4. Switch new-session Codex model to xingchi/gpt-6.1-sol (2 tiers) -> becomes menu popover, pick Ultrafast & publish
  document.querySelector('[data-model-toggle="new"]').click();
  document.querySelector('[data-model-popover="new"] [data-model-pick="xingchi/gpt-6.1-sol"]').click();
  await until(() => document.querySelector('[data-service-tier-toggle="new"]')?.dataset.serviceTierMode === 'menu');
  document.querySelector('[data-service-tier-toggle="new"]').click();
  const newSpeedPop = document.querySelector('[data-service-tier-popover="new"]');
  assert.equal(newSpeedPop.hidden, false);
  assert.deepEqual(
    [...newSpeedPop.querySelectorAll('[data-service-tier-pick]')].map(b => b.dataset.serviceTierPick),
    ['default', 'priority', 'ultrafast'],
  );
  newSpeedPop.querySelector('[data-service-tier-pick="ultrafast"]').click();
  newToggle = document.querySelector('[data-service-tier-toggle="new"]');
  assert.equal(newToggle.dataset.serviceTierValue, 'ultrafast');
  assert.ok(newToggle.classList.contains('is-ultrafast'));
  assert.equal(newToggle.querySelector('.cockpit-speed-badge')?.textContent, 'Ultra');

  const goalMirror = document.querySelector('[name="goal"]');
  goalMirror.value = '用极速模式开会话';
  goalMirror.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => calls.some(c => c.path === '/api/v1/work-items'));
  assert.equal(calls.find(c => c.path === '/api/v1/work-items').body.serviceTier, 'ultrafast');

  // 5. Wait for publish action to settle, then select active Codex session (ultrafast)
  await until(() => document.querySelector('[data-cockpit-content]')?.dataset.session === 'w-new-tier');
  document.querySelector('button[data-session="w-codex"]').click();
  await until(() => {
    const btn = document.querySelector('[data-service-tier-toggle="session"]');
    return btn?.dataset.serviceTierValue === 'ultrafast' && !btn.disabled;
  });
  let sessToggle = document.querySelector('[data-service-tier-toggle="session"]');
  assert.ok(sessToggle.classList.contains('is-ultrafast'));
  assert.equal(sessToggle.querySelector('.cockpit-speed-badge')?.textContent, 'Ultra');

  // Open menu and pick Fast (priority)
  sessToggle.click();
  const sessPop = document.querySelector('[data-service-tier-popover="session"]');
  assert.equal(sessPop.hidden, false);
  sessPop.querySelector('[data-service-tier-pick="priority"]').click();
  await until(() => calls.some(c => c.path.endsWith('/service-tier')));
  assert.deepEqual(calls.find(c => c.path.endsWith('/service-tier')).body, { serviceTier: 'priority' });

  // Open model popover, switch back to ultrafast first via state, then switch model to gpt-6.2-sol (Fast-only) -> zero-teardown!
  document.querySelector('[data-service-tier-toggle="session"]').click();
  document.querySelector('[data-service-tier-popover="session"] [data-service-tier-pick="ultrafast"]').click();
  await until(() => document.querySelector('[data-service-tier-toggle="session"]')?.dataset.serviceTierValue === 'ultrafast');

  document.querySelector('[data-model-toggle="session"]').click();
  const modelPopNode = document.querySelector('[data-me-popover="session"]');
  assert.equal(modelPopNode.hidden, false);
  document.querySelector('[data-model-popover="session"] [data-model-pick="gpt-6.2-sol"]').click();
  assert.equal(document.querySelector('[data-me-popover="session"]'), modelPopNode, 'model popover survives model switch with speed tier update');
  assert.equal(document.querySelector('[data-service-tier-toggle="session"]')?.dataset.serviceTierMode, 'toggle', 'adjacent speed control updates to single-tier toggle');
  assert.equal(document.querySelector('[data-service-tier-toggle="session"]')?.dataset.serviceTierValue, 'priority', 'ultrafast adapts to priority');
  assert.deepEqual(calls.filter(c => c.path.endsWith('/model')).at(-1).body, { model: 'gpt-6.2-sol', serviceTier: 'priority' });

  // Switch model to gpt-image-2 (no speed tiers) -> speed button disappears without tearing down open model popover
  document.querySelector('[data-model-popover="session"] [data-model-pick="gpt-image-2"]').click();
  assert.equal(document.querySelector('[data-me-popover="session"]'), modelPopNode);
  assert.equal(document.querySelector('[data-service-tier-toggle="session"]'), null, 'unsupported model hides speed button');

  // 6. Select active Claude session in cooldown state -> shows .is-cooldown & cooldown tooltip copy
  document.querySelector('button[data-session="w-claude"]').click();
  await until(() => document.querySelector('[data-service-tier-toggle="session"]')?.classList.contains('is-cooldown'));
  assert.match(document.querySelector('[data-session-service-tier-wrap] .cockpit-speed-tip-meta').textContent, /冷却中/);
});

test('serviceTier edge regressions: Codex resume-to-standard, CLI-default-Fast clear, Goal sync/lock, and Claude ordered-failure race', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-service-tier-edge-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  initRepo(repo);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  // Fake Claude CLI that delays & fails the 1st apply_flag_settings while succeeding the 2nd & 3rd
  const claudeScript = join(root, 'fake-claude-race.mjs');
  const claudeLog = join(root, 'claude-race.json');
  writeFileSync(claudeScript, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const seen = { calls: [] };
    const flush = () => writeFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(seen));
    let promptHook;
    let pendingUser;
    let round = 0;
    let flagCount = 0;
    const queuedFlags = [];
    const replyUser = line => {
      round++;
      console.log(line);
      console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'opus', fast_mode_state: 'off' }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '收到。\\n状态：等你回答' }] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '收到。\\n状态：等你回答', fast_mode_state: 'off' }));
    };
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
        promptHook = msg.request?.hooks?.UserPromptSubmit?.[0]?.hookCallbackIds?.[0];
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [
          { value: 'default', resolvedModel: 'opus', supportsFastMode: true },
          { value: 'opus', resolvedModel: 'opus', displayName: 'Opus', supportsFastMode: true },
        ] } } }));
        return;
      }
      if (msg.type === 'control_response' && pendingUser && msg.response?.request_id === 'prompt-hook-' + (round + 1)) {
        const u = pendingUser; pendingUser = undefined;
        replyUser(u);
        return;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'apply_flag_settings') {
        flagCount++;
        const entry = { n: flagCount, id: msg.request_id, fastMode: msg.request.settings?.fastMode };
        seen.calls.push(entry);
        flush();
        if (flagCount <= 3) {
          queuedFlags.push(entry);
          if (queuedFlags.length === 3) {
            // All 3 rapid clicks are already in inbox before responses arrive: #1 fails, #2 and #3 succeed in order!
            const [first, second, third] = queuedFlags;
            console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: first.id, error: 'transient fast mode failure' } }));
            console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: second.id } }));
            console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: third.id } }));
          }
        } else {
          console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }));
        }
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

  // Fake Codex app-server supporting thread/start (CLI default fast), thread/resume (simulating stale priority if not cleared), turn/start, and thread/goal/set
  const codexScript = join(root, 'fake-codex-edge.mjs');
  const codexLog = join(root, 'codex-edge.json');
  const rolloutDir = join(root, '.codex', 'sessions', '2026', '12', '09');
  mkdirSync(rolloutDir, { recursive: true });
  const rolloutFile = join(rolloutDir, 'rollout-thr-edge-1.jsonl');
  writeFileSync(rolloutFile, '{"type":"session_meta","payload":{"id":"thr-edge-1"}}\n');
  writeFileSync(codexScript, `
    import { createInterface } from 'node:readline';
    import { appendFileSync, writeFileSync } from 'node:fs';
    const log = obj => appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(obj) + '\\n');
    let turnNum = 0;
    let activeTier = 'priority'; // Simulate CLI config.toml service_tier = "fast" default!
    let goal = null;
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { console.log(JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.175.0' } })); return; }
      if (msg.method === 'thread/start') {
        const hasTier = Object.hasOwn(msg.params ?? {}, 'serviceTier');
        if (hasTier) activeTier = msg.params.serviceTier;
        log({ method: 'thread/start', hasTier, serviceTier: hasTier ? msg.params.serviceTier : '__omitted__', activeTier });
        console.log(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr-edge-1', path: ${JSON.stringify(rolloutFile)} }, model: 'xingchi/gpt-6.1-sol', serviceTier: activeTier } }));
        return;
      }
      if (msg.method === 'thread/resume') {
        const hasTier = Object.hasOwn(msg.params ?? {}, 'serviceTier');
        // Deliberately keep returning stale 'priority' on resume response to verify turn/start STILL clears to null as well!
        log({ method: 'thread/resume', hasTier, serviceTier: hasTier ? msg.params.serviceTier : '__omitted__' });
        console.log(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr-edge-1', path: ${JSON.stringify(rolloutFile)} }, model: 'xingchi/gpt-6.1-sol', serviceTier: 'priority' } }));
        return;
      }
      if (msg.method === 'thread/goal/get') {
        console.log(JSON.stringify({ id: msg.id, result: { goal } }));
        return;
      }
      if (msg.method === 'thread/goal/clear') {
        goal = null;
        log({ method: 'thread/goal/clear' });
        console.log(JSON.stringify({ id: msg.id, result: {} }));
        console.log(JSON.stringify({ method: 'thread/goal/cleared', params: { threadId: 'thr-edge-1' } }));
        return;
      }
      if (msg.method === 'thread/goal/set') {
        const p = msg.params ?? {};
        goal = {
          objective: p.objective || goal?.objective || 'goal',
          status: p.status || 'active',
          tokenBudget: p.tokenBudget ?? goal?.tokenBudget ?? null,
          tokensUsed: 10,
          timeUsedSeconds: 1,
          createdAt: goal?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        log({ method: 'thread/goal/set', status: goal.status, activeTier });
        console.log(JSON.stringify({ id: msg.id, result: { goal } }));
        console.log(JSON.stringify({ method: 'thread/goal/updated', params: { threadId: 'thr-edge-1', goal } }));
        return;
      }
      if (msg.method === 'turn/steer') {
        console.log(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'no active turn' } }));
        return;
      }
      if (msg.method === 'turn/start') {
        turnNum++;
        const hasTier = Object.hasOwn(msg.params ?? {}, 'serviceTier');
        if (hasTier) activeTier = msg.params.serviceTier;
        log({ method: 'turn/start', turn: turnNum, hasTier, serviceTier: hasTier ? msg.params.serviceTier : '__omitted__' });
        const turnId = 'turn-' + turnNum;
        console.log(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }));
        // Also simulate Codex returning "default" string on null reset to verify normalization!
        console.log(JSON.stringify({ method: 'thread/settings/updated', params: { threadId: 'thr-edge-1', threadSettings: { serviceTier: activeTier === null ? 'default' : activeTier } } }));
        console.log(JSON.stringify({ method: 'turn/started', params: { turn: { id: turnId } } }));
        console.log(JSON.stringify({ method: 'item/completed', params: { turnId, item: { id: 'a-' + turnNum, type: 'agentMessage', text: '收到。\\n状态：等你回答' } } }));
        console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } }));
      }
    });
  `);

  const modelCatalog = new LocalModelCatalog(dataDir, {
    env: { HOME: root },
    probe: async engine => engine === 'codex'
      ? {
          options: [{
            value: 'xingchi/gpt-6.1-sol', label: 'xingchi/gpt-6.1-sol',
            serviceTiers: [
              { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
              { id: 'ultrafast', name: 'Ultrafast', description: '' },
            ],
          }],
          detectedDefault: 'xingchi/gpt-6.1-sol',
          defaultServiceTiers: [
            { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
            { id: 'ultrafast', name: 'Ultrafast', description: '' },
          ],
          probedAt: '2026-12-09T00:00:00Z',
        }
      : {
          options: [{ value: 'opus', label: 'Opus', serviceTiers: [{ id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' }] }],
          detectedDefault: 'opus',
          defaultServiceTiers: [{ id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' }],
          probedAt: '2026-12-09T00:00:00Z',
        },
  });
  await modelCatalog.warm(['claude-code', 'codex']);

  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    command: [process.execPath, claudeScript],
    codexCommand: [process.execPath, codexScript],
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
  ];
  const project = { id: 'p', name: '偃师', workspaceDir: repo };
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'edge-test-core',
    agents: new AgentRegistry(agents, [project], [], {}, true),
    leaseMs: 5_000, pollIntervalMs: 40, globalConcurrency: 3,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project],
    controls: scheduler, liveInput: executor,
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
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for condition');
  };
  const readCodexEvents = () => readFileSync(codexLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

  // === Regression 1 & 2: Codex CLI-default-Fast clear -> Standard -> Ultrafast -> Goal -> Active Goal lock -> Pause -> Standard -> Resume Goal -> Interrupt -> Fast -> Interrupt -> Standard -> Resume ===
  const codexItem = await (await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: 'p', template: 'session', title: 'codex-edge', goal: '初始标准档', agents: { develop: 'codex' }, model: 'xingchi/gpt-6.1-sol' }),
  })).json();
  const codexStageId = codexItem.stages[0].id;
  await until(() => {
    const st = store.getStageTask(codexStageId);
    return st?.status === 'claimed' && executor.session(st).rounds[0]?.state === 'question';
  });
  let events = readCodexEvents();
  const turn1 = events.find(e => e.method === 'turn/start' && e.turn === 1);
  assert.equal(turn1?.hasTier, true, 'CLI default Fast must be explicitly cleared to null when session requested Standard');
  assert.equal(turn1?.serviceTier, null);
  await until(() => executor.session(store.getStageTask(codexStageId)).serviceTier?.value === undefined);
  assert.equal(executor.session(store.getStageTask(codexStageId)).serviceTier?.pending, undefined, 'Codex "default" string normalizes cleanly to standard');

  // Switch Standard -> Ultrafast, then start Goal -> turn/start with ultrafast must precede thread/goal/set!
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'ultrafast' }),
  })).status, 202);
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/goal?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ objective: '完成优化目标' }),
  })).status, 202);
  await until(() => {
    const sess = executor.session(store.getStageTask(codexStageId));
    return sess.goal?.status === 'active'
      && sess.serviceTier?.value === 'ultrafast'
      && sess.rounds.length >= 2
      && sess.rounds[1]?.state === 'question'
      && readCodexEvents().some(e => e.method === 'thread/goal/set' && e.status === 'active');
  });
  events = readCodexEvents();
  const goalTurnIdx = events.findIndex(e => e.method === 'turn/start' && e.serviceTier === 'ultrafast');
  const goalSetIdx = events.findIndex(e => e.method === 'thread/goal/set' && e.status === 'active');
  assert.ok(goalTurnIdx >= 0 && goalSetIdx > goalTurnIdx, 'Starting Goal after tier switch must sync ultrafast via turn/start before thread/goal/set');

  // While Codex Goal is active, switching serviceTier is disabled and rejected with 409
  const activeGoalSess = executor.session(store.getStageTask(codexStageId));
  assert.equal(activeGoalSess.serviceTier?.switchable, false);
  assert.match(activeGoalSess.serviceTier?.disabledReason ?? '', /目标自主续轮/);
  const midGoalSwitch = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'priority' }),
  });
  assert.equal(midGoalSwitch.status, 409);

  // Pause Goal -> switch Ultrafast -> Standard -> Resume Goal -> sends turn/start(serviceTier: null) before thread/goal/set(active)
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/goal/pause?attempt=1`, {
    method: 'POST', headers, body: '{}',
  })).status, 202);
  await until(() => executor.session(store.getStageTask(codexStageId)).goal?.status === 'paused'
    && readCodexEvents().some(e => e.method === 'thread/goal/set' && e.status === 'paused'));
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'default' }),
  })).status, 202);
  const eventsBeforeResumeGoal = readCodexEvents().length;
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/goal/resume?attempt=1`, {
    method: 'POST', headers, body: '{}',
  })).status, 202);
  await until(() => executor.session(store.getStageTask(codexStageId)).goal?.status === 'active'
    && executor.session(store.getStageTask(codexStageId)).serviceTier?.value === undefined
    && readCodexEvents().slice(eventsBeforeResumeGoal).some(e => e.method === 'thread/goal/set' && e.status === 'active'));
  const resumeGoalEvents = readCodexEvents().slice(eventsBeforeResumeGoal);
  const resetTurnIdx = resumeGoalEvents.findIndex(e => e.method === 'turn/start' && e.hasTier && e.serviceTier === null);
  const resumeGoalSetIdx = resumeGoalEvents.findIndex(e => e.method === 'thread/goal/set' && e.status === 'active');
  assert.ok(resetTurnIdx >= 0 && resumeGoalSetIdx > resetTurnIdx, 'Resuming Goal after switching to Standard must send serviceTier: null via turn/start before thread/goal/set');

  // Clear Goal, enable Fast (priority), stop process to simulate interrupt, switch to Standard while interrupted, then resume -> thread/resume AND next turn/start send serviceTier: null!
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/goal?attempt=1`, {
    method: 'DELETE', headers,
  })).status, 202);
  await until(() => !executor.session(store.getStageTask(codexStageId)).goal);
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'priority' }),
  })).status, 202);
  await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/input?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ body: '先跑一轮 Fast' }),
  });
  await until(() => executor.session(store.getStageTask(codexStageId)).serviceTier?.value === 'priority');

  // Simulate process interruption
  await executor.ensureStopped(store.getStageTask(codexStageId));
  await until(() => store.getStageTask(codexStageId)?.status === 'needs_attention');
  const interruptedToStd = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'default' }),
  });
  assert.equal(interruptedToStd.status, 202);

  // Resume interrupted session -> thread/resume passes serviceTier: null, AND next turn/start STILL passes serviceTier: null even though mock thread/resume returned stale 'priority'
  const eventsBeforeResume = readCodexEvents().length;
  assert.equal((await fetch(`${baseUrl}/api/v1/work-items/${codexItem.id}/resume`, {
    method: 'POST', headers, body: JSON.stringify({ stageId: codexStageId, attempt: 1 }),
  })).status, 200);
  await until(() => {
    const st = store.getStageTask(codexStageId);
    return st?.status === 'claimed' && st.attempts === 2 && readCodexEvents().slice(eventsBeforeResume).some(e => e.method === 'thread/resume');
  });
  const resumeEvt = readCodexEvents().slice(eventsBeforeResume).find(e => e.method === 'thread/resume');
  assert.equal(resumeEvt?.hasTier, true, 'thread/resume must explicitly carry serviceTier: null when reverting to Standard');
  assert.equal(resumeEvt?.serviceTier, null);

  await until(async () => (await executor.liveState(store.getStageTask(codexStageId))).available);
  const resumedInput = await fetch(`${baseUrl}/api/v1/stages/${codexStageId}/input?attempt=2`, {
    method: 'POST', headers, body: JSON.stringify({ body: '恢复后标准档轮次' }),
  });
  assert.equal(resumedInput.status, 202, await resumedInput.text());
  await until(() => readCodexEvents().slice(eventsBeforeResume).some(e => e.method === 'turn/start'));
  const resumedTurn = readCodexEvents().slice(eventsBeforeResume).find(e => e.method === 'turn/start');
  assert.equal(resumedTurn?.hasTier, true, 'turn/start after resume must still send serviceTier: null if thread/resume reported stale priority');
  assert.equal(resumedTurn?.serviceTier, null);

  // === Regression 3: Claude ordered rapid toggles ON -> OFF -> ON where #1 fails and #2/#3 succeed ===
  const claudeItem = await (await fetch(`${baseUrl}/api/v1/work-items`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: 'p', template: 'session', title: 'claude-race', goal: '竞态测试', agents: { develop: 'claude' } }),
  })).json();
  const claudeStageId = claudeItem.stages[0].id;
  await until(() => {
    const st = store.getStageTask(claudeStageId);
    return st?.status === 'claimed' && executor.session(st).rounds[0]?.state === 'question';
  });

  // Fire 3 rapid toggles: ON (#1 fails) -> OFF (#2 ok) -> ON (#3 ok)
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'fast' }),
  })).status, 202);
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'default' }),
  })).status, 202);
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'fast' }),
  })).status, 202);

  await until(() => {
    const sess = executor.session(store.getStageTask(claudeStageId));
    return sess.serviceTier?.state === 'on' && !sess.serviceTier?.pending;
  });
  const settledClaude = executor.session(store.getStageTask(claudeStageId));
  assert.equal(settledClaude.serviceTier?.requested, 'fast', 'earlier failure must NOT clobber latest requestedServiceTier');
  assert.equal(settledClaude.serviceTier?.value, 'fast');
  assert.equal(settledClaude.serviceTier?.error, undefined, 'stale earlier error must not remain after newer request succeeds');

  // Subsequent toggle back to Standard must NOT be swallowed as a no-op!
  assert.equal((await fetch(`${baseUrl}/api/v1/stages/${claudeStageId}/service-tier?attempt=1`, {
    method: 'POST', headers, body: JSON.stringify({ serviceTier: 'default' }),
  })).status, 202);
  await until(() => {
    const sess = executor.session(store.getStageTask(claudeStageId));
    return sess.serviceTier?.state === 'off' && !sess.serviceTier?.pending;
  });
  assert.equal(JSON.parse(readFileSync(claudeLog, 'utf8')).calls.length, 4, '4th toggle to Standard was actually dispatched to Claude');
});
