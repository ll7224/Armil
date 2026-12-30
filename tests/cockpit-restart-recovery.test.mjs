import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { LocalModelCatalog, classifyRuntimeAlert } from '../src/task-center/session-model.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { parseStoredTokenIdentity } from '../src/task-center/agy-auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema, SessionSchema } from '../src/task-center/api-contract.ts';
import { claudeSessionPath } from '../src/task-center/live-input.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(check, label = 'condition', timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 30));
  }
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
}

test('agy startup authenticate failure: exposes restart, allows switching model/effort/mode, restarts in same worktree with new config', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-restart-agy-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  initGitRepo(repo);

  const failAuthFlag = join(root, 'fail-auth.flag');
  const agyLog = join(root, 'agy-runs.json');
  writeFileSync(failAuthFlag, '1');
  writeFileSync(agyLog, '[]');

  const fakeAgyScript = join(root, 'fake-agy.cjs');
  writeFileSync(fakeAgyScript, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    const failFlag = ${JSON.stringify(failAuthFlag)};
    const logPath = ${JSON.stringify(agyLog)};
    const runs = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    const current = { runIndex: runs.length + 1, authFailed: false, createdNew: false, loaded: false, mode: null, configs: [], prompts: [], envModel: process.env.AGENT_OS_GEMINI_MODEL };
    runs.push(current);
    const flush = () => fs.writeFileSync(logPath, JSON.stringify(runs, null, 2));
    flush();

    let model = 'gemini-4-neon';
    let effort = 'high';
    const configOptions = () => ([
      { id: 'model', category: 'model', currentValue: model, options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      ] },
      { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [
        { value: 'low', name: 'Low' }, { value: 'high', name: 'High' },
      ] },
    ]);

    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        console.log(JSON.stringify({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } }));
        return;
      }
      if (msg.method === 'authenticate') {
        if (fs.existsSync(failFlag)) {
          current.authFailed = true;
          flush();
          console.log(JSON.stringify({
            id: msg.id,
            error: {
              code: -32000,
              message: "No browser is available here (this is a remote (SSH) session, so the browser's sign-in redirect can't reach this machine). Run \`agy acp --login\` in a terminal on this machine, then retry; or use a Gemini API key.",
            },
          }));
          setTimeout(() => process.exit(1), 20);
          return;
        }
        console.log(JSON.stringify({ id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'session/new') {
        current.createdNew = true;
        flush();
        console.log(JSON.stringify({ id: msg.id, result: { sessionId: 'agy-restarted-' + current.runIndex, configOptions: configOptions() } }));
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
        const text = (msg.params.prompt || []).map(p => p.text || '').join('');
        current.prompts.push(text);
        flush();
        console.log(JSON.stringify({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '重启成功，已按新配置完成。\\n状态：完成' } } } }));
        console.log(JSON.stringify({ id: msg.id, result: { stopReason: 'end_turn' } }));
      }
    });
  `);

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const project = { id: 'p', name: 'P', workspaceDir: repo, maxConcurrency: 2 };
  const claudeAgent = { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', permissionMode: 'auto', projects: ['p'], maxConcurrency: 2 };
  const agyAgent = { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'gemini-4-neon', permissionMode: 'auto', projects: ['p'], maxConcurrency: 2 };
  const modelCatalog = new LocalModelCatalog(dataDir, {
    probe: async engine => ({
      options: engine === 'agy'
        ? [
            { value: 'gemini-4-neon', label: 'Gemini 4 Neon', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
            { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
          ]
        : [{ value: 'sonnet', label: 'Sonnet', supportedEfforts: ['low', 'high'], defaultEffort: 'high' }],
      detectedDefault: engine === 'agy' ? 'gemini-4-neon' : 'sonnet',
      defaultSupportedEfforts: ['low', 'high'],
      defaultEffort: 'high',
      probedAt: '2026-11-27T00:00:00Z',
    }),
  });
  await modelCatalog.warm(['claude-code', 'agy']);
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    agyCommand: [process.execPath, fakeAgyScript],
    env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    modelCatalog,
    agyCredentialIsolation: false,
  });
  // Put claude FIRST in the registry so an unpinned retry would drift to claude!
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'restart-core',
    agents: new AgentRegistry([claudeAgent, agyAgent], [project], [], {}, true),
    leaseMs: 10_000, pollIntervalMs: 30, globalConcurrency: 2,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project],    controls: scheduler, liveInput: executor,
    cockpit: { executor, projectId: 'p', agents: [claudeAgent, agyAgent], modelCatalog },
    engineOf: id => [claudeAgent, agyAgent].find(a => a.id === id)?.engine,
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  scheduler.start();
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) {
      for (const st of store.listStageTasks(wi.id)) await executor.ensureStopped(st).catch(() => {});
    }
    modelCatalog.stop();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const req = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  const created = await req('/work-items', 'POST', {
    projectId: 'p', title: 'worktree 架构讨论', goal: '帮我思考 worktree 绑定对话的设计', template: 'session',
    agents: { develop: 'agy' }, permissionMode: 'default', model: 'gemini-4-neon', effort: 'high',
  });
  assert.equal(created.status, 201);
  const workItemId = created.body.id;
  const stageId = created.body.stages[0].id;

  // Attempt 1 fails authenticate before session/new
  const interruptedSnap = await until(async () => {
    const snap = await req('/cockpit');
    const it = snap.body.items.find(x => x.stage.id === stageId);
    return it?.stage.status === 'needs_attention' && it.session.state === 'interrupted' ? snap.body : null;
  }, 'agy interrupted without sessionId');
  CockpitSchema.parse(interruptedSnap);

  const interrupted = interruptedSnap.items.find(x => x.stage.id === stageId);
  assert.equal(interrupted.session.sessionId, undefined);
  // 首轮鉴权失败也必须保留用户的开场输入作为失败轮次（带感叹号与原地重试入口），不能丢失已发对话
  assert.equal(interrupted.session.rounds.length, 1);
  assert.equal(interrupted.session.rounds[0].state, 'interrupted');
  assert.equal(interrupted.session.rounds[0].inputs[0].text, '帮我思考 worktree 绑定对话的设计');
  assert.equal(interrupted.session.rounds[0].error?.kind, 'auth');
  assert.equal(interrupted.session.fault?.kind, 'auth');
  assert.equal(interrupted.session.fault?.recoverable, true);
  assert.equal(interrupted.session.fault?.recoveryMode, 'restart');
  assert.equal(interrupted.session.resume.available, false);
  assert.match(interrupted.session.resume.reason, /session id/);
  assert.deepEqual(interrupted.session.restart, { available: true, kind: 'start' });
  assert.equal(interrupted.session.model.switchable, true);
  assert.equal(interrupted.session.effort.switchable, true);

  // Runtime alert should classify authenticate failure as auth_expired
  assert.equal(modelCatalog.engineStatus('agy')?.lastRuntimeAlert?.code, 'auth_expired');

  // Native resume must still be rejected (409) because there is no session id
  const resumeRejected = await req(`/work-items/${workItemId}/resume`, 'POST', { stageId, attempt: 1 });
  assert.equal(resumeRejected.status, 409);

  // Switch model, effort, and permissionMode while interrupted
  assert.equal((await req(`/stages/${stageId}/model?attempt=1`, 'POST', { model: 'claude-sonnet-4-6' })).status, 202);
  assert.equal((await req(`/stages/${stageId}/effort?attempt=1`, 'POST', { effort: 'low' })).status, 202);
  assert.equal((await req(`/stages/${stageId}/permission-mode?attempt=1`, 'POST', { mode: 'bypassPermissions' })).status, 202);

  // Clear auth failure and trigger restart (POST /retry)
  unlinkSync(failAuthFlag);
  const restarted = await req(`/work-items/${workItemId}/retry`, 'POST', { stageId, attempt: 1 });
  assert.equal(restarted.status, 200);

  // Wait for Attempt 2 to complete round 1
  const recovered = await until(async () => {
    const snap = await req('/cockpit');
    const it = snap.body.items.find(x => x.stage.id === stageId);
    return it?.stage.attempts === 2 && it.session.canAccept ? it : null;
  }, 'agy attempt 2 settled');
  SessionSchema.parse(recovered.session);

  assert.equal(recovered.stage.agentId, 'agy', 'restart pinned original agent instead of drifting to claude');
  assert.equal(recovered.session.worktree, interrupted.session.worktree, 'reused original worktree');
  assert.equal(recovered.session.branch, interrupted.session.branch, 'reused original branch');
  assert.equal(recovered.session.sessionId, 'agy-restarted-2');
  assert.equal(recovered.session.rounds.length, 1);
  assert.match(recovered.session.rounds[0].conclusion, /重启成功/);

  const runs = JSON.parse(readFileSync(agyLog, 'utf8'));
  assert.equal(runs.length, 2);
  assert.equal(runs[0].authFailed, true);
  assert.equal(runs[1].createdNew, true);
  assert.equal(runs[1].loaded, false);
  assert.equal(runs[1].mode, 'auto');
  assert.ok(runs[1].configs.some(c => c.configId === 'model' && c.value === 'claude-sonnet-4-6'));
  assert.ok(runs[1].configs.some(c => c.configId === 'thought_level' && c.value === 'low'));
  assert.ok(runs[1].prompts.some(p => p.includes('帮我思考 worktree 绑定对话的设计')));

  // Now stop Attempt 2 cleanly -> it HAS a sessionId, so resume is available and POST /retry must reject with 409
  await executor.ensureStopped(store.getStageTask(stageId));
  const afterRun2Stop = await until(async () => {
    const snap = await req('/cockpit');
    const it = snap.body.items.find(x => x.stage.id === stageId);
    return it?.stage.status === 'needs_attention' ? it : null;
  }, 'attempt 2 interrupted after completing round 1');
  assert.equal(afterRun2Stop.session.resume.available, true);
  assert.equal(afterRun2Stop.session.restart, undefined);
  const retryRejectedWhenResumable = await req(`/work-items/${workItemId}/retry`, 'POST', { stageId, attempt: 2 });
  assert.equal(retryRejectedWhenResumable.status, 409);
  assert.match(retryRejectedWhenResumable.body.error, /接着这次会话/);
});

test('claude-code and codex startup failures before native session file expose restart and apply switched model on retry', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-restart-cc-codex-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  const claudeHome = join(home, '.claude');
  const codexHome = join(home, '.codex');
  mkdirSync(claudeHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  initGitRepo(repo);

  const claudeFailFlag = join(root, 'claude-fail.flag');
  const claudeLog = join(root, 'claude-argv.json');
  writeFileSync(claudeFailFlag, '1');
  writeFileSync(claudeLog, '[]');
  const fakeClaude = join(root, 'fake-claude.cjs');
  writeFileSync(fakeClaude, `
    const fs = require('node:fs');
    const failFlag = ${JSON.stringify(claudeFailFlag)};
    const logPath = ${JSON.stringify(claudeLog)};
    const runs = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    runs.push({ argv: process.argv.slice(2), cwd: process.cwd() });
    fs.writeFileSync(logPath, JSON.stringify(runs, null, 2));
    if (fs.existsSync(failFlag)) {
      console.error('auth failed before session file');
      process.exit(1);
    }
    require(${JSON.stringify(resolve('tests/fixtures/cockpit-cli.cjs'))});
  `);

  const codexFailFlag = join(root, 'codex-fail.flag');
  const codexLog = join(root, 'codex-argv.json');
  writeFileSync(codexFailFlag, '1');
  writeFileSync(codexLog, '[]');
  const fakeCodex = join(root, 'fake-codex.cjs');
  writeFileSync(fakeCodex, `
    const fs = require('node:fs');
    const path = require('node:path');
    const readline = require('node:readline');
    const failFlag = ${JSON.stringify(codexFailFlag)};
    const logPath = ${JSON.stringify(codexLog)};
    const runs = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    runs.push({ argv: process.argv.slice(2), cwd: process.cwd() });
    fs.writeFileSync(logPath, JSON.stringify(runs, null, 2));
    if (fs.existsSync(failFlag)) {
      console.error('codex startup failed before thread');
      process.exit(1);
    }
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        console.log(JSON.stringify({ id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'thread/start') {
        const tid = 'codex-thread-2';
        const sdir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '11', '27');
        fs.mkdirSync(sdir, { recursive: true });
        const rollout = path.join(sdir, 'rollout-' + tid + '.jsonl');
        fs.writeFileSync(rollout, '');
        console.log(JSON.stringify({ id: msg.id, result: { thread: { id: tid, path: rollout }, model: msg.params?.model || 'gpt-5.4' } }));
        return;
      }
      if (msg.method === 'turn/start') {
        const turnId = 'turn-1';
        console.log(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }));
        console.log(JSON.stringify({ method: 'item/completed', params: { turnId, item: { id: 'm1', type: 'agentMessage', text: 'Codex 重启成功\\n状态：完成' } } }));
        console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } }));
      }
    });
  `);

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const project = { id: 'p', name: 'P', workspaceDir: repo, maxConcurrency: 4 };
  const claudeAgent = { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'opus', permissionMode: 'auto', projects: ['p'], maxConcurrency: 2 };
  const codexAgent = { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'gpt-5.4', permissionMode: 'auto', projects: ['p'], maxConcurrency: 2 };
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    command: [process.execPath, fakeClaude],
    codexCommand: [process.execPath, fakeCodex],
    env: { HOME: home, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome },
  });
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'cc-codex-core',
    agents: new AgentRegistry([claudeAgent, codexAgent], [project], [], {}, true),
    leaseMs: 10_000, pollIntervalMs: 30, globalConcurrency: 4,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project],    controls: scheduler, liveInput: executor,
    cockpit: { executor, projectId: 'p', agents: [claudeAgent, codexAgent] },
    engineOf: id => [claudeAgent, codexAgent].find(a => a.id === id)?.engine,
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  scheduler.start();
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) {
      for (const st of store.listStageTasks(wi.id)) await executor.ensureStopped(st).catch(() => {});
    }
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const req = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  // --- Claude Code startup failure -> switch model -> restart ---
  const cItem = await req('/work-items', 'POST', {
    projectId: 'p', title: 'Claude 启动失败', goal: '检查脚本', template: 'session', agents: { develop: 'claude' }, model: 'opus', effort: 'high',
  });
  const cStageId = cItem.body.stages[0].id;
  const cInterrupted = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === cStageId);
    return it?.stage.status === 'needs_attention' ? it : null;
  }, 'claude startup failure');
  assert.equal(cInterrupted.session.resume.available, false);
  assert.deepEqual(cInterrupted.session.restart, { available: true, kind: 'start' });
  assert.equal((await req(`/stages/${cStageId}/model?attempt=1`, 'POST', { model: 'sonnet' })).status, 202);
  assert.equal((await req(`/stages/${cStageId}/effort?attempt=1`, 'POST', { effort: 'medium' })).status, 202);

  unlinkSync(claudeFailFlag);
  assert.equal((await req(`/work-items/${cItem.body.id}/retry`, 'POST', { stageId: cStageId, attempt: 1 })).status, 200);
  const cRecovered = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === cStageId);
    return it?.stage.attempts === 2 && it.session.canAccept ? it : null;
  }, 'claude restart settled');
  assert.equal(cRecovered.session.worktree, cInterrupted.session.worktree);
  assert.notEqual(cRecovered.session.sessionId, cInterrupted.session.sessionId, 'fresh Claude session UUID generated on restart');
  const cRuns = JSON.parse(readFileSync(claudeLog, 'utf8'));
  assert.equal(cRuns.length, 2);
  assert.ok(cRuns[1].argv.includes('--session-id'));
  assert.ok(!cRuns[1].argv.includes('--resume'));
  assert.equal(cRuns[1].argv[cRuns[1].argv.indexOf('--model') + 1], 'sonnet');
  assert.equal(cRuns[1].argv[cRuns[1].argv.indexOf('--effort') + 1], 'medium');

  // --- Codex startup failure -> switch model -> restart ---
  const xItem = await req('/work-items', 'POST', {
    projectId: 'p', title: 'Codex 启动失败', goal: '检查测试', template: 'session', agents: { develop: 'codex' }, model: 'gpt-5.4',
  });
  const xStageId = xItem.body.stages[0].id;
  const xInterrupted = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === xStageId);
    return it?.stage.status === 'needs_attention' ? it : null;
  }, 'codex startup failure');
  assert.equal(xInterrupted.session.resume.available, false);
  assert.deepEqual(xInterrupted.session.restart, { available: true, kind: 'start' });
  assert.equal((await req(`/stages/${xStageId}/model?attempt=1`, 'POST', { model: 'gpt-5.4-mini' })).status, 202);

  unlinkSync(codexFailFlag);
  assert.equal((await req(`/work-items/${xItem.body.id}/retry`, 'POST', { stageId: xStageId, attempt: 1 })).status, 200);
  const xRecovered = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === xStageId);
    return it?.stage.attempts === 2 && it.session.canAccept ? it : null;
  }, 'codex restart settled');
  assert.equal(xRecovered.session.worktree, xInterrupted.session.worktree);
  const xRuns = JSON.parse(readFileSync(codexLog, 'utf8'));
  assert.equal(xRuns.length, 2);
  assert.ok(xRuns[1].argv.includes('model="gpt-5.4-mini"'));
});

test('failed in-place switch before target sessionId exposes restart kind=switch, preserves Attempt 1 history & worktree, and applies switched model', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-restart-switch-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  initGitRepo(repo);

  const failSwitchFlag = join(root, 'fail-switch-agy.flag');
  const agyLog = join(root, 'switch-agy.json');
  writeFileSync(failSwitchFlag, '1');
  writeFileSync(agyLog, '[]');
  const fakeAgy = join(root, 'fake-switch-agy.cjs');
  writeFileSync(fakeAgy, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    const failFlag = ${JSON.stringify(failSwitchFlag)};
    const logPath = ${JSON.stringify(agyLog)};
    const runs = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    const cur = { configs: [], prompts: [] };
    runs.push(cur);
    const flush = () => fs.writeFileSync(logPath, JSON.stringify(runs, null, 2));
    flush();
    let model = 'gemini-4-neon';
    const opts = () => [{ id: 'model', category: 'model', currentValue: model, options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    ] }];
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') return console.log(JSON.stringify({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } }));
      if (msg.method === 'authenticate') {
        if (fs.existsSync(failFlag)) {
          console.log(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'No browser is available here' } }));
          return setTimeout(() => process.exit(1), 20);
        }
        return console.log(JSON.stringify({ id: msg.id, result: {} }));
      }
      if (msg.method === 'session/new') return console.log(JSON.stringify({ id: msg.id, result: { sessionId: 'agy-sw-ok', configOptions: opts() } }));
      if (msg.method === 'session/set_mode') return console.log(JSON.stringify({ id: msg.id, result: {} }));
      if (msg.method === 'session/set_config_option') {
        cur.configs.push(msg.params);
        if (msg.params.configId === 'model') model = msg.params.value;
        flush();
        return console.log(JSON.stringify({ id: msg.id, result: { configOptions: opts() } }));
      }
      if (msg.method === 'session/prompt') {
        cur.prompts.push((msg.params.prompt || []).map(p => p.text || '').join(''));
        flush();
        console.log(JSON.stringify({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '交接重试成功。\\n状态：完成' } } } }));
        console.log(JSON.stringify({ id: msg.id, result: { stopReason: 'end_turn' } }));
      }
    });
  `);

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const project = { id: 'p', name: 'P', workspaceDir: repo, maxConcurrency: 2 };
  const claudeAgent = { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', permissionMode: 'default', projects: ['p'], maxConcurrency: 2 };
  const agyAgent = { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'gemini-4-neon', permissionMode: 'auto', projects: ['p'], maxConcurrency: 2 };
  const modelCatalog = new LocalModelCatalog(dataDir, {
    probe: async () => ({
      options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }, { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }],
      probedAt: '2026-11-27T00:00:00Z',
    }),
  });
  await modelCatalog.warm(['agy']);
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    agyCommand: [process.execPath, fakeAgy],
    env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), COCKPIT_FIXTURE_DELAY_MS: '10' },
    modelCatalog, agyCredentialIsolation: false,
  });
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'sw-restart-core',
    agents: new AgentRegistry([claudeAgent, agyAgent], [project], [], {}, true),
    leaseMs: 10_000, pollIntervalMs: 30, globalConcurrency: 2,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project],    controls: scheduler, liveInput: executor, attachments: new AttachmentStore(dataDir),
    cockpit: { executor, projectId: 'p', agents: [claudeAgent, agyAgent], modelCatalog },
    engineOf: id => [claudeAgent, agyAgent].find(a => a.id === id)?.engine,
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  scheduler.start();
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) {
      for (const st of store.listStageTasks(wi.id)) await executor.ensureStopped(st).catch(() => {});
    }
    modelCatalog.stop();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const req = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  const created = await req('/work-items', 'POST', {
    projectId: 'p', title: '交接失败重试', goal: '先由 Claude 完成第一轮', template: 'session', agents: { develop: 'claude' },
  });
  const workItemId = created.body.id;
  const stageId = created.body.stages[0].id;
  const a1 = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === stageId);
    return it?.stage.attempts === 1 && it.session.canAccept ? it : null;
  }, 'attempt 1 settled');
  writeFileSync(join(a1.session.worktree, 'work.txt'), 'uncommitted from attempt 1\n');

  // Switch in-place to agy -> Attempt 2 fails authenticate before session/new
  assert.equal((await req(`/stages/${stageId}/switch?attempt=1`, 'POST', { requestId: randomUUID(), agentId: 'agy', note: '请接手继续写' })).status, 202);
  // 最终回执可能早于 relay 退出。先独立核对两个进程已结束，再断言用户能安全重启，不能等待断言本身变绿。
  await until(() => {
    const stage = store.getStageTask(stageId);
    if (stage?.attempts !== 2 || stage.status !== 'needs_attention') return false;
    const record = executor.record(stage);
    assert.ok(record);
    const { relay, cli } = executor.processStates(record, record.controlDir);
    return relay === 'dead' && cli === 'dead';
  }, 'attempt 2 switch failed and old processes exited');
  const a2Failed = (await req('/cockpit')).body.items.find(x => x.stage.id === stageId);
  assert.equal(a2Failed.stage.attempts, 2);
  assert.equal(a2Failed.stage.status, 'needs_attention');

  assert.equal(a2Failed.stage.agentId, 'agy');
  assert.equal(a2Failed.session.resume.available, false);
  assert.deepEqual(a2Failed.session.restart, { available: true, kind: 'switch' });
  assert.equal(a2Failed.session.rounds.length, 1, 'Attempt 1 round is still visible');

  // Switch agy model on Attempt 2 before retrying switch
  assert.equal((await req(`/stages/${stageId}/model?attempt=2`, 'POST', { model: 'claude-sonnet-4-6' })).status, 202);

  // P2 #7: retry on switch-kind rejects mismatched agentId with 400 and stale attempt with 409 upfront
  assert.equal((await req(`/work-items/${workItemId}/retry`, 'POST', { stageId, attempt: 1 })).status, 409);
  const badAgent = await req(`/work-items/${workItemId}/retry`, 'POST', { stageId, attempt: 2, agentId: 'claude' });
  assert.equal(badAgent.status, 400);
  assert.match(badAgent.body.error, /原交接目标/);

  unlinkSync(failSwitchFlag);
  assert.equal((await req(`/work-items/${workItemId}/retry`, 'POST', { stageId, attempt: 2 })).status, 200);

  const a3 = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === stageId);
    return it?.stage.attempts === 3 && it.session.canAccept && it.session.rounds.at(-1)?.agent?.id === 'agy' ? it : null;
  }, 'attempt 3 switch retry settled');
  SessionSchema.parse(a3.session);
  assert.equal(a3.session.worktree, a1.session.worktree);
  assert.equal(readFileSync(join(a3.session.worktree, 'work.txt'), 'utf8'), 'uncommitted from attempt 1\n');
  assert.deepEqual(a3.session.rounds.map(r => r.agent?.id), ['claude', 'agy']);
  assert.equal(a3.session.rounds[1].handoff?.fromAttempt, 1);
  assert.equal(a3.session.rounds[1].handoff?.note, '请接手继续写');
  const agyRuns = JSON.parse(readFileSync(agyLog, 'utf8'));
  assert.equal(agyRuns.length, 2);
  assert.ok(agyRuns[1].configs.some(c => c.configId === 'model' && c.value === 'claude-sonnet-4-6'));
  assert.ok(agyRuns[1].prompts.some(p => p.includes('本会话交接') && p.includes('请接手继续写') && p.includes('work.txt')));
});

test('unrecoverable interrupted session, pre-spawn failure neverSpawned receipt, archived session lock, and stage.agentId model validation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-unrecoverable-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  const claudeHome = join(home, '.claude');
  mkdirSync(claudeHome, { recursive: true });
  initGitRepo(repo);

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const project = { id: 'p', name: 'P', workspaceDir: repo, maxConcurrency: 3 };
  const claudeAgent = { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', permissionMode: 'auto', projects: ['p'], maxConcurrency: 2 };
  const agyAgent = { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'gemini-4-neon', permissionMode: 'auto', projects: ['p'], maxConcurrency: 2 };
  const modelCatalog = new LocalModelCatalog(dataDir, {
    probe: async engine => ({
      options: engine === 'agy' ? [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }] : [{ value: 'sonnet', label: 'Sonnet' }],
      probedAt: '2026-11-27T00:00:00Z',
    }),
  });
  await modelCatalog.warm(['claude-code', 'agy']);
  const executor = new LocalStageExecutor({
    dataDir, worktreeDir,
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    env: { HOME: home, CLAUDE_CONFIG_DIR: claudeHome, COCKPIT_FIXTURE_DELAY_MS: '10' },
    modelCatalog,
  });
  const scheduler = new TaskScheduler(store, executor, [project], {
    owner: 'unrec-core',
    agents: new AgentRegistry([claudeAgent, agyAgent], [project], [], {}, true),
    leaseMs: 10_000, pollIntervalMs: 30, globalConcurrency: 3,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: [project],    controls: scheduler, liveInput: executor, attachments: new AttachmentStore(dataDir),
    cockpit: { executor, projectId: 'p', agents: [claudeAgent, agyAgent], modelCatalog },
    engineOf: id => [claudeAgent, agyAgent].find(a => a.id === id)?.engine,
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  scheduler.start();
  t.after(async () => {
    await scheduler.stop();
    for (const wi of store.listWorkItems()) {
      for (const st of store.listStageTasks(wi.id)) await executor.ensureStopped(st).catch(() => {});
    }
    modelCatalog.stop();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const req = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1) Session completes Round 1, then stops -> archive rejects /model, /effort, /permission-mode -> unarchive -> delete Claude .jsonl -> truly unrecoverable!
  const created = await req('/work-items', 'POST', {
    projectId: 'p', title: '不可恢复测试', goal: '完成一轮', template: 'session', agents: { develop: 'claude' },
  });
  const workItemId = created.body.id;
  const stageId = created.body.stages[0].id;
  const settled = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === stageId);
    return it?.session.canAccept ? it : null;
  }, 'round 1 completed');

  // Archive -> control mutations must be rejected with 409
  assert.equal((await req(`/cockpit/sessions/${workItemId}/archive`, 'POST', { archived: true })).status, 200);
  const archModel = await req(`/stages/${stageId}/model?attempt=1`, 'POST', { model: 'sonnet' });
  assert.equal(archModel.status, 409);
  assert.match(archModel.body.error, /已归档/);
  assert.equal((await req(`/stages/${stageId}/effort?attempt=1`, 'POST', { effort: 'low' })).status, 409);
  assert.equal((await req(`/stages/${stageId}/permission-mode?attempt=1`, 'POST', { mode: 'default' })).status, 409);

  // Unarchive -> now interrupted & resumable; delete native .jsonl to simulate external data loss after completed rounds
  assert.equal((await req(`/cockpit/sessions/${workItemId}/archive`, 'POST', { archived: false })).status, 200);
  const sessionFile = claudeSessionPath(claudeHome, settled.session.sessionId);
  assert.ok(sessionFile && existsSync(sessionFile), 'claude session file existed');
  unlinkSync(sessionFile);

  // Verify backend refuses both resume and restart AND locks controls (model/effort/permissionMode)
  const unrecSnap = await req('/cockpit');
  const unrec = unrecSnap.body.items.find(x => x.stage.id === stageId);
  assert.equal(unrec.session.resume.available, false);
  assert.equal(unrec.session.restart.available, false);
  assert.match(unrec.session.restart.reason, /已有历史对话/);
  assert.equal(unrec.session.model.switchable, false);
  assert.equal(unrec.session.effort.switchable, false);
  assert.equal((await req(`/stages/${stageId}/model?attempt=1`, 'POST', { model: 'sonnet' })).status, 409);
  assert.equal((await req(`/stages/${stageId}/effort?attempt=1`, 'POST', { effort: 'low' })).status, 409);
  assert.equal((await req(`/stages/${stageId}/permission-mode?attempt=1`, 'POST', { mode: 'default' })).status, 409);
  assert.equal((await req(`/work-items/${workItemId}/retry`, 'POST', { stageId, attempt: 1 })).status, 409);

  // 2) Pre-spawn failure after local.json is written must write neverSpawned receipt so restart stays available (not cli: 'unknown')
  const brokenItem = store.createWorkItem({
    projectId: 'p', template: 'session', title: '预启动失败', goal: '触发 deliver 失败',
    requestedAgents: { develop: 'claude' },
    attachments: [{ id: 'missing-att-id', name: 'missing.txt', mediaType: 'text/plain', size: 12, kind: 'file' }],
  });
  const brokenStageId = store.listStageTasks(brokenItem.id)[0].id;
  const brokenSnap = await until(async () => {
    const it = (await req('/cockpit')).body.items.find(x => x.stage.id === brokenStageId);
    return it && (it.stage.status === 'failed' || it.stage.status === 'needs_attention') ? it : null;
  }, 'pre-spawn failure');
  const receipt = JSON.parse(readFileSync(join(dataDir, 'control', `${brokenStageId}-a1`, 'receipts', 'state.json'), 'utf8'));
  assert.equal(receipt.neverSpawned, true);
  assert.ok(receipt.exitedAt);
  assert.deepEqual(brokenSnap.session.restart, { available: true, kind: 'start' }, 'neverSpawned avoids false cli: unknown');

  // 3) http.ts validates /model against stage.agentId rather than stale item.requestedAgents.develop
  db.prepare(`UPDATE work_items SET requested_agents = ? WHERE id = ?`).run(JSON.stringify({ develop: 'agy' }), brokenItem.id);
  const modelRes = await req(`/stages/${brokenStageId}/model?attempt=1`, 'POST', { model: 'sonnet' });
  assert.equal(modelRes.status, 202, 'claude stage accepts claude model even if requestedAgents.develop was agy');
});

test('parseStoredTokenIdentity rejects empty/tokenless JSON and classifyRuntimeAlert detects agy authenticate failure', () => {
  assert.equal(parseStoredTokenIdentity('{}'), undefined);
  assert.equal(parseStoredTokenIdentity('{"email":"user@example.com"}'), undefined);
  assert.equal(parseStoredTokenIdentity('{"access_token":"   ","refresh_token":""}'), undefined);
  assert.ok(parseStoredTokenIdentity('{"refresh_token":"rt-valid"}')?.accountKey?.startsWith('rt:'));

  const alert1 = classifyRuntimeAlert("authenticate 失败：No browser is available here (this is a remote (SSH) session, so the browser's sign-in redirect can't reach this machine).");
  assert.equal(alert1?.code, 'auth_expired');
  const alert2 = classifyRuntimeAlert('Run `agy acp --login` in a terminal on this machine, then retry');
  assert.equal(alert2?.code, 'auth_expired');
});

test('Cockpit DOM: renders restart/retry-switch buttons, hides escape without sessionId, locks unrecoverable & archived controls with honest hints', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://cockpit-restart-dom.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'EventSource'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    FormData: dom.window.FormData, AbortController: dom.window.AbortController,
    EventSource: undefined,
  });

  const at = '2026-11-27T10:00:00.000Z';
  const calls = [];
  const baseModels = [
    { value: 'default', label: '跟随 CLI 默认', source: 'default', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
    { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
    { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', source: 'cli', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
  ];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [{ id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', allowCustomModel: false, models: baseModels }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-start', projectId: 'p', title: '启动失败可重启', goal: '测试', template: 'session', status: 'needs_attention', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-start', workItemId: 'w-start', stageKey: 'session', agentId: 'agy', status: 'needs_attention', attempts: 1, attentionReason: 'authenticate 失败：No browser is available', updatedAt: at },
        session: {
          stageId: 's-start', attempt: 1, state: 'interrupted', branch: 'agent-os/w-start', worktree: '/tmp/wt-start', permissionMode: 'auto',
          model: { requested: 'gemini-4-neon', switchable: true, options: baseModels.slice(1) },
          effort: { requested: 'high', supported: ['low', 'high'], defaultEffort: 'high', switchable: true },
          canAccept: false, approvals: [], pendingInputs: [], rounds: [],
          resume: { available: false, reason: 'agy ACP 会话没有保存 session id' },
          restart: { available: true, kind: 'start' },
        },
      },
      {
        workItem: { id: 'w-switch', projectId: 'p', title: '交接失败可重试', goal: '测试', template: 'session', status: 'needs_attention', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-switch', workItemId: 'w-switch', stageKey: 'session', agentId: 'agy', status: 'needs_attention', attempts: 2, attentionReason: 'authenticate 失败', updatedAt: at },
        session: {
          stageId: 's-switch', attempt: 2, state: 'interrupted', branch: 'agent-os/w-switch', worktree: '/tmp/wt-switch', permissionMode: 'auto',
          model: { requested: 'gemini-4-neon', switchable: true, options: baseModels.slice(1) },
          effort: { requested: 'high', supported: ['low', 'high'], defaultEffort: 'high', switchable: true },
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '第一轮', at, delivered: true }], steps: [], state: 'review', conclusion: '已完成' }],
          resume: { available: false, reason: 'agy ACP 会话没有保存 session id' },
          restart: { available: true, kind: 'switch' },
        },
      },
      {
        workItem: { id: 'w-dead', projectId: 'p', title: '彻底不可恢复', goal: '测试', template: 'session', status: 'needs_attention', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-dead', workItemId: 'w-dead', stageKey: 'session', agentId: 'agy', status: 'needs_attention', attempts: 1, attentionReason: '进程退出', updatedAt: at },
        session: {
          stageId: 's-dead', attempt: 1, state: 'interrupted', branch: 'agent-os/w-dead', worktree: '/tmp/wt-dead', permissionMode: 'auto',
          model: { requested: 'gemini-4-neon', switchable: false, options: baseModels.slice(1) },
          effort: { requested: 'high', supported: ['low', 'high'], defaultEffort: 'high', switchable: false },
          canAccept: false, approvals: [], pendingInputs: [],
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '第一轮', at, delivered: true }], steps: [], state: 'review', conclusion: '已完成' }],
          resume: { available: false, reason: 'Claude 会话记录已不存在' },
          restart: { available: false, reason: '原会话已有历史对话，但原生会话记录已丢失，无法无损重启' },
        },
      },
      {
        workItem: { id: 'w-arch', projectId: 'p', title: '已归档不可恢复', goal: '测试', template: 'session', status: 'needs_attention', archivedAt: at, requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-arch', workItemId: 'w-arch', stageKey: 'session', agentId: 'agy', status: 'needs_attention', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-arch', attempt: 1, state: 'interrupted', branch: 'agent-os/w-arch', worktree: '/tmp/wt-arch', permissionMode: 'auto',
          model: { requested: 'gemini-4-neon', switchable: false, options: baseModels.slice(1) },
          effort: { requested: 'high', supported: ['low', 'high'], defaultEffort: 'high', switchable: false },
          canAccept: false, approvals: [], pendingInputs: [], rounds: [],
          resume: { available: false, reason: 'agy ACP 会话没有保存 session id' },
          restart: { available: false, reason: '工作区分支已变化' },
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
    if (path.endsWith('/retry')) {
      calls.push({ path, body: JSON.parse(options.body) });
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-restart-dom.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 80, minRetryMs: 20, maxRetryMs: 80 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const domUntil = async (pred, ms = 2500) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();

  // 1) Startup failure (restart kind=start)
  await domUntil(() => document.querySelector('button[data-session="w-start"]'));
  document.querySelector('button[data-session="w-start"]').click();
  await domUntil(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-start');

  const restartBtn = document.querySelector('[data-session-restart]');
  assert.ok(restartBtn, 'shows restart button');
  assert.equal(restartBtn.textContent, '重新开始');
  assert.equal(document.querySelector('[data-session-resume]'), null, 'no misleading resume button');
  assert.equal(document.querySelector('[data-session-escape], [data-session-escape-mode]'), null, 'escape hidden when interrupted without sessionId');
  assert.equal(document.querySelector('[data-session-model]').disabled, false, 'model editable before restart');
  assert.equal(document.querySelector('[data-session-mode]').disabled, false, 'permission mode editable before restart');
  assert.match(document.querySelector('[data-session-compose-hints]').textContent, /重新开始/);
  assert.doesNotMatch(document.querySelector('[data-session-compose-hints]').textContent, /接着这次会话/);
  assert.match(document.querySelector('[name="input"]').placeholder, /重新开始/);
  assert.doesNotMatch(document.querySelector('[name="input"]').placeholder, /接着这次会话/);

  restartBtn.click();
  await domUntil(() => calls.some(c => c.path === '/api/v1/work-items/w-start/retry'));
  assert.deepEqual(calls[0].body, { stageId: 's-start', attempt: 1 });
  await domUntil(() => !document.querySelector('[data-session-restart]')?.disabled);

  // 2) Switch failure (restart kind=switch)
  document.querySelector('button[data-session="w-switch"]').click();
  await domUntil(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-switch');
  assert.equal(document.querySelector('[data-session-restart]').textContent, '重试交接');
  assert.match(document.querySelector('[data-session-compose-hints]').textContent, /重试交接/);
  assert.match(document.querySelector('[name="input"]').placeholder, /重试交接/);

  // 3) Truly unrecoverable interrupted session
  document.querySelector('button[data-session="w-dead"]').click();
  await domUntil(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-dead');
  assert.equal(document.querySelector('[data-session-resume]'), null);
  assert.equal(document.querySelector('[data-session-restart]'), null);
  assert.equal(document.querySelector('[data-session-model]').disabled, true, 'model disabled when unrecoverable');
  assert.equal(document.querySelector('[data-session-mode]').disabled, true, 'permission mode disabled when unrecoverable');
  assert.match(document.querySelector('.session-recovery').textContent, /原生会话记录已丢失/);
  assert.doesNotMatch(document.querySelector('[data-session-compose-hints]').textContent, /接着这次会话|重新开始/);
  assert.doesNotMatch(document.querySelector('[name="input"]').placeholder, /接着这次会话|重新开始/);

  // 4) Archived unrecoverable session
  const drawer = document.querySelector('[data-ended-drawer] summary');
  if (drawer) drawer.click();
  await domUntil(() => document.querySelector('button[data-session="w-arch"]'));
  document.querySelector('button[data-session="w-arch"]').click();
  await domUntil(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-arch');
  assert.ok(document.querySelector('[data-session-unarchive]'));
  assert.equal(document.querySelector('[data-session-resume]'), null);
  assert.equal(document.querySelector('[data-session-restart]'), null);
  assert.equal(document.querySelector('[data-session-model]').disabled, true, 'archived session locks model');
  assert.equal(document.querySelector('[data-session-mode]').disabled, true, 'archived session locks permission mode');
  assert.doesNotMatch(document.querySelector('[name="input"]').placeholder, /接着这次会话|重新开始/);
});

test('P1 #4 & #5: sessionCache refreshes restart on external worktree change and pre-local.json attempt fallback keeps controls editable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-restart-cache-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  initGitRepo(repo);

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: home }, agyCredentialIsolation: false });
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  const item = store.createWorkItem({ projectId: 'p', title: '缓存与回退', goal: '测试', template: 'session', requestedAgents: { develop: 'agy' } });
  const stage = store.listStageTasks(item.id)[0];
  const wt = join(worktreeDir, item.id);
  const branch = `agent-os/${item.id}`;
  git(repo, 'worktree', 'add', '-b', branch, wt, 'HEAD');
  const base = git(wt, 'rev-parse', 'HEAD');

  // Attempt 1 failed before establishing sessionId (wrote a1/local.json + exited receipt).
  const a1Dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
  writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
    engine: 'agy', controlDir: a1Dir, worktree: wt, branch, base,
    permissionMode: 'auto', requestedModel: 'gemini-4-neon', startedAt: '2026-11-27T10:00:00Z', agentId: 'agy',
  }));
  writeFileSync(join(a1Dir, 'receipts', 'state.json'), JSON.stringify({
    command: 'agy', startedAt: '2026-11-27T10:00:00Z', acked: 0, exitedAt: '2026-11-27T10:00:01Z', exitCode: 1, neverSpawned: true,
  }));

  // Simulate Attempt 2 crashing BEFORE writing a2/local.json (e.g. auth/worktree preflight throw).
  db.prepare(`UPDATE stage_tasks SET status = 'needs_attention', attempts = 2, agent_id = 'agy', attention_reason = 'pre-local.json crash' WHERE id = ?`).run(stage.id);
  const st2 = store.getStageTask(stage.id);

  // P1 #5: fallback to a1 keeps worktree/branch/restart/switchable intact AND setModel writes to a1/local.json cleanly!
  const beforeEdit = executor.session(st2);
  assert.equal(beforeEdit.worktree, wt);
  assert.equal(beforeEdit.branch, branch);
  assert.deepEqual(beforeEdit.restart, { available: true, kind: 'start' });
  assert.equal(beforeEdit.model?.switchable, true);
  await executor.setModel(st2, 'claude-sonnet-4-6', 'admin');
  const afterEdit = executor.session(st2);
  assert.equal(afterEdit.model?.requested, 'claude-sonnet-4-6');
  assert.equal(JSON.parse(readFileSync(join(a1Dir, 'local.json'), 'utf8')).requestedModel, 'claude-sonnet-4-6');

  // P1 #4: externally switching branch in worktree invalidates cached restart immediately even though sessionSignature & resume are unchanged!
  git(wt, 'checkout', '-b', 'unrelated-branch');
  const afterBranchDrift = executor.session(st2);
  assert.equal(afterBranchDrift.restart?.available, false, 'sessionCache must NOT return stale restart.available=true after external worktree drift');
  assert.match(afterBranchDrift.restart?.reason ?? '', /分支/);
});
