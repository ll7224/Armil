import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { processAlive, processStartedAt } from '../src/core/process-identity.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';
import { parseClaudeProjectRounds, parseSessionRounds, sessionConclusion } from '../src/task-center/session.ts';
import { claudeUserLine } from '../src/task-center/live-input.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema, LocalDiffResponseSchema, WorktreeFileSchema, LocalEscapeResultSchema, SessionHistoryPageSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(fn) {
  const end = Date.now() + 8000;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for cockpit state');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function gitFixture(root) {
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Cockpit probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  return source;
}

function appendClaudeProjectRound(file, sessionId, text, conclusion, at) {
  appendFileSync(file, `${JSON.stringify({ type: 'user', sessionId, timestamp: at, message: { role: 'user', content: [{ type: 'text', text }] } })}\n`);
  appendFileSync(file, `${JSON.stringify({ type: 'assistant', sessionId, timestamp: new Date(Date.parse(at) + 10).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: conclusion }] } })}\n`);
}

function localConfig(root, source, extra = {}) {
  return parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 2 }],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] }], ...extra }, root);
}

test('session status is an exact last-line declaration; missing declarations wait for an answer', () => {
  assert.deepEqual(sessionConclusion('答案\n状态：完成\n'), { text: '答案', state: 'review' });
  assert.equal(sessionConclusion('状态：完成\n还有一段').state, 'waiting');
  assert.equal(sessionConclusion('请回答。\n状态：等你回答').state, 'question');
  assert.equal(sessionConclusion('写完了').state, 'waiting');
});

test('round replay keeps input delivery, complete tool input/output, and queued messages separate', () => {
  const entry = { seq: 1, at: '2026-11-20T00:00:00Z', kind: 'prompt', text: '人的目标', line: claudeUserLine('实际提示词') };
  const log = [entry.line,
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'large.txt', offset: 30 } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: '完整内容\n第二行' }] } }),
    JSON.stringify({ type: 'result', result: '好了\n状态：完成', is_error: false, duration_ms: 123 }),
  ].join('\n');
  const parsed = parseSessionRounds(log, [entry, { seq: 2, at: entry.at, text: '稍后执行', line: claudeUserLine('稍后执行') }], 1);
  assert.deepEqual(parsed.rounds[0].inputs.map(i => i.text), ['人的目标']);
  assert.deepEqual(parsed.rounds[0].steps[0].input, { file_path: 'large.txt', offset: 30 });
  assert.equal(parsed.rounds[0].steps[0].output, '完整内容\n第二行');
  assert.equal(parsed.rounds[0].state, 'review');
  assert.deepEqual(parsed.pendingInputs.map(i => [i.text, i.delivered]), [['稍后执行', false]]);
});

test('append-only Claude replay keeps a stable prefix and reparses only the open tail', () => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-incremental-replay-'));
  const dataDir = join(root, 'data');
  const stageId = 'incremental-stage';
  const dir = join(dataDir, 'control', `${stageId}-a1`);
  const logPath = stageLogPath(dataDir, stageId, 1);
  mkdirSync(join(dir, 'inbox'), { recursive: true });
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  mkdirSync(join(dataDir, 'logs', stageId), { recursive: true });
  const worktree = join(root, 'worktree'); mkdirSync(worktree, { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'claude-code', controlDir: dir, worktree, branch: 'fixture', base: 'fixture', startedAt: new Date().toISOString() }));
  const stage = { id: stageId, attempts: 1, status: 'claimed', updatedAt: new Date().toISOString() };
  const at = '2026-11-20T00:00:00.000Z';
  const line = (text, seq) => {
    const protocol = claudeUserLine(text);
    writeFileSync(join(dir, 'inbox', `${seq}.json`), JSON.stringify({ seq, line: protocol, kind: 'prompt', text, at, actor: 'admin' }));
    return protocol;
  };
  const first = line('第一轮', 1);
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1 }));
  const event = value => JSON.stringify(value);
  writeFileSync(logPath, [first, event({ type: 'system', subtype: 'init' }), event({ type: 'assistant', message: { content: [{ type: 'text', text: '第一轮说明' }] } }), event({ type: 'result', result: '第一轮完成\n状态：完成', is_error: false })].join('\n') + '\n');
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees') });
  const firstView = local.session(stage);
  assert.deepEqual(firstView.rounds.map(round => round.state), ['review']);
  const cache = local.attemptReplayCache.get(dir);
  assert.equal(cache.stableRounds.length, 1);
  const second = line('第二轮', 2);
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 2 }));
  appendFileSync(logPath, `\n${second}\n${event({ type: 'system', subtype: 'init' })}\n${event({ type: 'assistant', message: { content: [{ type: 'text', text: '正在处理' }] } })}\n`);
  stage.updatedAt = new Date().toISOString();
  const running = local.session(stage);
  assert.deepEqual(running.rounds.map(round => round.state), ['review', 'running']);
  assert.equal(cache.stableRounds.length, 1);
  assert.equal(cache.tailRounds.length, 1);
  appendFileSync(logPath, `${event({ type: 'result', result: '第二轮完成\n状态：完成', is_error: false })}\n`);
  stage.updatedAt = new Date().toISOString();
  const completed = local.session(stage);
  assert.deepEqual(completed.rounds.map(round => round.state), ['review', 'review']);
  assert.equal(cache.stableRounds.length, 2);
  assert.equal(cache.tailRounds.length, 0);
  assert.equal(cache.tailOffset, statSync(logPath).size);
  rmSync(root, { recursive: true, force: true });
});

test('terminal Claude JSONL rounds are recovered only inside the handoff window', () => {
  const sessionId = 'terminal-session';
  const events = [
    { type: 'user', sessionId, timestamp: '2026-11-20T00:00:00.000Z', message: { content: [{ type: 'text', text: 'before handoff' }] } },
    { type: 'user', sessionId, timestamp: '2026-11-20T00:00:02.000Z', message: { content: [{ type: 'text', text: 'terminal request' }] } },
    { type: 'assistant', sessionId, timestamp: '2026-11-20T00:00:03.000Z', message: { content: [{ type: 'tool_use', id: 'terminal-read', name: 'Read', input: { file_path: 'README.md' } }] } },
    { type: 'user', sessionId, timestamp: '2026-11-20T00:00:04.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'terminal-read', content: 'terminal output' }] } },
    { type: 'assistant', sessionId, timestamp: '2026-11-20T00:00:05.000Z', message: { content: [{ type: 'text', text: '终端结论\n状态：完成' }] } },
    { type: 'user', sessionId, timestamp: '2026-11-20T00:00:10.000Z', message: { content: [{ type: 'text', text: 'after resume' }] } },
    { type: 'user', sessionId, timestamp: '2026-11-20T00:00:03.500Z', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent input' }] } },
  ];
  const rounds = parseClaudeProjectRounds(events.map(event => JSON.stringify(event)).join('\n'), sessionId, '2026-11-20T00:00:01.000Z', '2026-11-20T00:00:09.000Z');
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].source, 'terminal');
  assert.equal(rounds[0].inputs[0].text, 'terminal request');
  assert.equal(rounds[0].state, 'review');
  assert.equal(rounds[0].conclusion, '终端结论');
  assert.deepEqual([rounds[0].steps[0].name, rounds[0].steps[0].output], ['Read', 'terminal output']);
});

test('terminal Claude JSONL normalizes XML command envelopes and skips isMeta/local-command companion entries', () => {
  const sessionId = 'terminal-skill-session';
  const events = [
    {
      type: 'user',
      sessionId,
      timestamp: '2026-11-26T07:36:38.349Z',
      message: {
        role: 'user',
        content: '<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>方案讨论</command-args>',
      },
    },
    {
      type: 'user',
      sessionId,
      isMeta: true,
      timestamp: '2026-11-26T07:36:38.350Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /Users/test/.claude/skills/grill-me' }] },
    },
    {
      type: 'user',
      sessionId,
      timestamp: '2026-11-26T07:36:38.351Z',
      message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' },
    },
    {
      type: 'assistant',
      sessionId,
      timestamp: '2026-11-26T07:36:39.000Z',
      message: { content: [{ type: 'tool_use', id: 'skill-read', name: 'Read', input: { file_path: 'README.md' } }] },
    },
    {
      type: 'user',
      sessionId,
      timestamp: '2026-11-26T07:36:40.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'skill-read', content: 'skill output' }] },
    },
    {
      type: 'assistant',
      sessionId,
      timestamp: '2026-11-26T07:36:41.000Z',
      message: { content: [{ type: 'text', text: '请先回答第一个问题。\n\n状态：等你回答' }] },
    },
    {
      type: 'user',
      sessionId,
      timestamp: '2026-11-26T07:36:42.000Z',
      message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>' },
    },
    {
      type: 'user',
      sessionId,
      isCompactSummary: true,
      timestamp: '2026-11-26T07:36:42.500Z',
      message: { role: 'user', content: 'This session is being continued from a previous conversation...' },
    },
    {
      type: 'user',
      sessionId,
      isVisibleInTranscriptOnly: true,
      timestamp: '2026-11-26T07:36:42.600Z',
      message: { role: 'user', content: 'Compaction transcript marker' },
    },
  ];
  const rounds = parseClaudeProjectRounds(events.map(event => JSON.stringify(event)).join('\n'), sessionId, '2026-11-26T07:36:00.000Z', '2026-11-26T07:37:00.000Z');
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].inputs[0].text, '/grill-me 方案讨论');
  assert.equal(rounds[0].state, 'question');
  assert.equal(rounds[0].conclusion, '请先回答第一个问题。');
  assert.deepEqual([rounds[0].steps[0].name, rounds[0].steps[0].output], ['Read', 'skill output']);
});

test('local config needs no provider key; Docker and mock retain their provider prerequisites', () => {
  const input = { executor: 'local', projects: [{ id: 'p', name: 'P', workspaceDir: '.' }], agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] }] };
  const config = parseTaskCenterConfig(input, process.cwd());
  assert.equal(config.executor, 'local');
  assert.equal(new AgentRegistry(config.agents, config.projects, [], {}, true).pick('develop', 'p', new Map()).kind, 'picked');
  assert.throws(() => parseTaskCenterConfig({ ...input, executor: 'docker' }, process.cwd()), /未配置 anthropic 上游/);
  assert.throws(() => parseTaskCenterConfig({ ...input, executor: 'mock' }, process.cwd()), /未配置 anthropic 上游/);
});

test('agy is a Google-backed local cockpit engine with unified cockpit permission modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-agy-config-'));
  const source = gitFixture(root);
  const config = parseTaskCenterConfig({ executor: 'local', projects: [{ id: 'p', name: 'P', workspaceDir: source }],
    agents: [{ id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'gemini-test', permissionMode: 'bypassPermissions', projects: ['p'] }] }, root);
  assert.equal(config.agents[0].permissionMode, 'bypassPermissions');
  assert.ok(config.local.agyCommand.length >= 2);
  assert.match(config.local.agyCommand.at(-1), /acp/);
  assert.throws(() => parseTaskCenterConfig({ executor: 'local', projects: [{ id: 'p', name: 'P', workspaceDir: source }],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', permissionMode: 'plan', projects: ['p'] }] }, root), /权限模式 plan 不适用于 claude-code/);
  assert.throws(() => parseTaskCenterConfig({ executor: 'local', projects: [{ id: 'p', name: 'P', workspaceDir: source }],
    agents: [{ id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'gemini-test', permissionMode: 'accept-edits', projects: ['p'] }] }, root), /权限模式 accept-edits 不适用于 agy/);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

test('real relay: create → stream a round → steer → ask → answer → accept; original repository is preserved', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-integration-'));
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Cockpit probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  writeFileSync(join(source, 'uncommitted.txt'), 'keep this');
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 2,
    limits: { silentTimeoutMs: 40, maxDurationMs: 80 } }], agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] }] }, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')] });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'core-1', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 2 });
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), controls: scheduler, liveInput: local,
    cockpit: { executor: local, projectId: 'p', agents: config.agents } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const created = await request('/work-items', { projectId: 'p', template: 'session', title: '本机闭环', goal: '读取文件后完成', agents: { develop: 'claude' }, workspaceMode: 'worktree' });
  assert.equal(created.status, 201);
  const item = store.listWorkItems()[0]; const stages = store.listStageTasks(item.id);
  assert.equal(stages.length, 1); assert.equal(stages[0].stageKey, 'session');
  scheduler.start();
  const view = async () => {
    const res = await request('/cockpit'); assert.equal(res.status, 200); CockpitSchema.parse(res.body); return res.body.items[0];
  };
  const cockpitSnapshot = await request('/cockpit');
  assert.equal(cockpitSnapshot.body.agents[0].permissionMode, 'auto', 'cockpit exposes the Agent default permission mode');
  await until(async () => (await view())?.session.rounds[0]?.steps[0]);
  assert.equal(store.getStageTask(stages[0].id).takeover.by, 'admin');
  const stableReplay = local.session(store.getStageTask(stages[0].id));
  assert.strictEqual(local.session(store.getStageTask(stages[0].id)), stableReplay, 'unchanged log and control files reuse the parsed session view');
  const modeResponse = await request(`/stages/${stages[0].id}/permission-mode?attempt=1`, { mode: 'default' });
  assert.equal(modeResponse.status, 202);
  const changedMode = await view();
  assert.equal(changedMode.session.permissionMode, 'default');
  const modeEvent = store.listEventsAfter(0).find(event => event.type === 'stage_task.permission_mode');
  assert.deepEqual([modeEvent.payload.from, modeEvent.payload.to], ['auto', 'default']);
  assert.equal(modeEvent.payload.inputSeq, 2);
  const sent = await request(`/stages/${stages[0].id}/input`, { body: '运行中追加：保留原文件，改文件' }); assert.equal(sent.status, 202);
  const reviewed = await until(async () => { const v = await view(); return v.session.state === 'review' && v; });
  assert.equal(reviewed.session.rounds.length, 1, 'steering stays in the same turn');
  assert.equal(reviewed.session.rounds[0].inputs.length, 2);
  assert.match(reviewed.session.rounds[0].steps[0].output, /第二行/);
  const statusBeforeSnapshot = git(reviewed.session.worktree, 'status', '--porcelain=v1');
  const branchBeforeSnapshot = git(reviewed.session.worktree, 'branch', '--show-current');
  const diffResponse = await request(`/stages/${stages[0].id}/diffs?attempt=1`);
  assert.equal(diffResponse.status, 200);
  LocalDiffResponseSchema.parse(diffResponse.body);
  assert.equal(diffResponse.body.current.files[0].path, 'changed.txt');
  assert.match(diffResponse.body.current.patch, /changed\.txt/);
  const roundDiff = await request(`/stages/${stages[0].id}/diffs?attempt=1&round=1&file=changed.txt`);
  assert.equal(roundDiff.status, 200);
  LocalDiffResponseSchema.parse(roundDiff.body);
  assert.equal(roundDiff.body.current.scope, 'round');
  assert.equal(roundDiff.body.current.selectedFile, 'changed.txt');
  assert.equal((await request(`/stages/${stages[0].id}/diffs?attempt=1&round=1&file=not-in-diff`)).status, 409);
  const snapshotStatus = git(reviewed.session.worktree, 'status', '--porcelain=v1');
  const snapshotBranch = git(reviewed.session.worktree, 'branch', '--show-current');
  const controlDir = join(config.dataDir, 'control', `${stages[0].id}-a1`);
  assert.equal(snapshotStatus, statusBeforeSnapshot, 'diff snapshot does not alter worktree status');
  assert.equal(snapshotBranch, branchBeforeSnapshot, 'diff snapshot does not alter branch');
  assert.equal(readdirSync(controlDir).some(name => name.startsWith('snapshot-index-')), false, 'temporary snapshot index is removed');
  assert.equal(store.getStageTask(stages[0].id).status, 'claimed', 'session is neither timed out nor auto-completed');
  assert.ok(!reviewed.session.worktree.startsWith(source + '/'));
  assert.equal(existsSync(join(reviewed.session.worktree, '.git')), true);
  // 文件浏览：相对 / 绝对路径都按 worktree 读，越界拒绝，原始字节只给图片
  const fileView = await request(`/stages/${stages[0].id}/files?attempt=1&path=README.md`);
  assert.equal(fileView.status, 200); WorktreeFileSchema.parse(fileView.body);
  assert.deepEqual([fileView.body.kind, fileView.body.path, fileView.body.content], ['text', 'README.md', 'original\n']);
  const absoluteView = await request(`/stages/${stages[0].id}/files?attempt=1&path=${encodeURIComponent(join(reviewed.session.worktree, 'changed.txt'))}`);
  assert.equal(absoluteView.body.path, 'changed.txt');
  const rootView = await request(`/stages/${stages[0].id}/files?attempt=1&path=.`);
  assert.equal(rootView.body.kind, 'directory'); WorktreeFileSchema.parse(rootView.body);
  assert.ok(rootView.body.entries.some(entry => entry.name === 'README.md' && entry.type === 'file'));
  assert.equal((await request(`/stages/${stages[0].id}/files?attempt=1&path=..%2F..%2Fcore.db`)).status, 400);
  assert.equal((await request(`/stages/${stages[0].id}/files?attempt=1&path=${encodeURIComponent(join(root, 'core.db'))}`)).status, 400);
  assert.equal((await request(`/stages/${stages[0].id}/files?attempt=1&path=missing.md`)).status, 404);
  assert.equal((await request(`/stages/${stages[0].id}/files?attempt=2&path=README.md`)).status, 409);
  assert.equal((await request(`/stages/${stages[0].id}/files/raw?attempt=1&path=README.md`)).status, 415);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  writeFileSync(join(reviewed.session.worktree, 'shot.png'), png);
  const raw = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/stages/${stages[0].id}/files/raw?attempt=1&path=shot.png`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(raw.status, 200); assert.equal(raw.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), png);
  rmSync(join(reviewed.session.worktree, 'shot.png'));
  assert.equal((await request(`/stages/${stages[0].id}/input`, { body: '提问：问我下一步' })).status, 202);
  await until(async () => (await view()).session.state === 'question');
  assert.notStrictEqual(local.session(store.getStageTask(stages[0].id)), stableReplay, 'a changed inbox or log invalidates the cached session view');
  assert.equal((await request(`/stages/${stages[0].id}/accept?attempt=1`, {})).status, 409);
  await request(`/stages/${stages[0].id}/input`, { body: '无状态：暂时停下' });
  await until(async () => (await view()).session.state === 'waiting');
  await request(`/stages/${stages[0].id}/input`, { body: '回答：现在完成' });
  await until(async () => (await view()).session.canAccept);
  const summaryView = await request('/cockpit?history=summary&limit=2');
  assert.equal(summaryView.status, 200);
  assert.equal(summaryView.body.items[0].session.rounds.length, 2, 'summary cockpit only returns the newest history page');
  assert.ok(summaryView.body.items[0].session.history.totalRounds > 2);
  assert.equal(summaryView.body.items[0].session.history.hasEarlier, true);
  const beforeRound = summaryView.body.items[0].session.rounds[0].number;
  const olderPage = await request(`/stages/${stages[0].id}/session-history?attempt=1&beforeRound=${beforeRound}&limit=2`);
  assert.equal(olderPage.status, 200);
  SessionHistoryPageSchema.parse(olderPage.body);
  assert.ok(olderPage.body.rounds.length > 0);
  assert.ok(olderPage.body.rounds.every(round => round.number < beforeRound));
  assert.equal((await request(`/stages/${stages[0].id}/session-history?attempt=9&beforeRound=${beforeRound}`)).status, 409);
  assert.equal((await request(`/stages/${stages[0].id}/accept?attempt=9`, {})).status, 409);
  assert.equal((await request(`/stages/${stages[0].id}/accept?attempt=1`, {})).status, 202);
  await until(() => {
    const current = store.getWorkItem(item.id);
    if (current.status === 'failed' || current.status === 'needs_attention') throw new Error(JSON.stringify({ current, stage: store.getStageTask(stages[0].id) }));
    return current.status === 'completed';
  });
  const interventionSummary = await request('/cockpit/interventions');
  assert.equal(interventionSummary.status, 200);
  assert.deepEqual(interventionSummary.body.totals, { called: 2, proactive: 2, acceptance: 1, handoff: 0, escape: 0 });
  assert.deepEqual(interventionSummary.body.averagePerTask, { called: 2, proactive: 2, northStarTotal: 4, taskCount: 1 });
  assert.deepEqual(interventionSummary.body.byPermissionMode.map(row => [row.mode, row.count]), [['default', 5]]);
  assert.equal(store.listEventsAfter(0).filter(event => event.type === 'stage_task.permission_mode').length, 1, 'mode switches are not interventions');
  const originalIntervention = store.listInterventions({ projectId: 'p' }).find(intervention => intervention.category === 'proactive');
  assert.ok(originalIntervention);
  const correctionResponse = await request(`/cockpit/interventions/${originalIntervention.id}/correct`, { category: 'called', subtype: 'manual_reclassification', reason: '这一轮实际是在回答上一轮问题' });
  assert.equal(correctionResponse.status, 200);
  assert.equal(correctionResponse.body.supersedesId, originalIntervention.id);
  const correctedSummary = store.cockpitInterventionSummary('p');
  assert.deepEqual(correctedSummary.totals, { called: 3, proactive: 1, acceptance: 1, handoff: 0, escape: 0 });
  assert.equal(store.listInterventions({ projectId: 'p' }).length, 6, '原始记录与更正记录都可查询');
  assert.throws(() => store.correctIntervention(originalIntervention.id, 'proactive', 'second', 'admin'), /已经更正/);
  assert.equal(readFileSync(join(source, 'README.md'), 'utf8'), 'original\n');
  assert.equal(readFileSync(join(source, 'uncommitted.txt'), 'utf8'), 'keep this');
});

test('a cockpit session can interrupt one turn, keep the CLI alive, then continue with a later input', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-interrupt-'));
  const source = gitFixture(root);
  const config = localConfig(root, source, { projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 2, limits: { silentTimeoutMs: 60_000, maxDurationMs: 120_000 } }] });
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')] });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'interrupt-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 2 });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '打断当前轮', goal: '长任务：先运行，再继续', requestedAgents: { develop: 'claude' } });
  const [stage] = store.listStageTasks(item.id);
  scheduler.start();
  t.after(async () => {
    await scheduler.stop();
    await local.ensureStopped(store.getStageTask(stage.id));
    db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await until(() => local.session(store.getStageTask(stage.id)).rounds[0]?.steps[0]);
  const receiptPath = join(config.dataDir, 'control', `${stage.id}-a1`, 'receipts', 'state.json');
  const cli = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const seq = await local.interrupt(store.getStageTask(stage.id), 'admin');
  assert.equal(seq, 2);
  await until(() => local.session(store.getStageTask(stage.id)).rounds[0]?.state === 'interrupted');
  assert.ok(processAlive(cli.pid), 'interrupt ends only the current turn, not the CLI process');
  const next = await local.sendInput(store.getStageTask(stage.id), '继续下一轮', 'admin');
  assert.equal(next, 3);
  await until(() => local.session(store.getStageTask(stage.id)).rounds[1]?.state === 'review');
  const session = local.session(store.getStageTask(stage.id));
  assert.equal(session.rounds.length, 2);
  assert.equal(session.rounds[1].inputs[0].text, '继续下一轮');
});

test('Claude local commands (/compact, /context) keep the relay running, block a duplicate command, and leave round snapshots aligned', async t => {
  // 2026-11-26：真实 Claude 的 /compact 不触发 UserPromptSubmit，relay 曾在压缩完成时停掉 CLI，会话卡在「正在压缩上下文…」。
  const root = mkdtempSync(join(tmpdir(), 'cockpit-local-commands-'));
  const source = gitFixture(root);
  const config = localConfig(root, source);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    env: { COCKPIT_FIXTURE_DELAY_MS: '20', COCKPIT_FIXTURE_COMPACT_MS: '600' } });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'local-command-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 2 });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '本地命令', goal: '改文件，然后压缩', requestedAgents: { develop: 'claude' } });
  const [created] = store.listStageTasks(item.id);
  const stage = () => store.getStageTask(created.id);
  const view = () => local.session(stage());
  scheduler.start();
  t.after(async () => {
    await scheduler.stop();
    await local.ensureStopped(stage()).catch(() => {});
    db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await until(() => view().rounds[0]?.state === 'review');
  const compact = await local.runCommand(stage(), 'compact', undefined, 'admin');
  await assert.rejects(local.runCommand(stage(), 'compact', undefined, 'admin'), /当前轮次仍在运行/);
  const settled = await until(() => view().systemEvents?.find(event => event.seq === compact.seq && event.status !== 'running'));
  assert.deepEqual([settled.status, settled.summary, settled.detail], ['ok', '已压缩上下文', 'Compacted']);
  assert.equal(stage().status, 'claimed', stage().attentionReason);
  const context = await local.runCommand(stage(), 'context', undefined, 'admin');
  const contextEvent = await until(() => view().systemEvents?.find(event => event.seq === context.seq && event.status !== 'running'));
  assert.deepEqual([contextEvent.status, contextEvent.detail], ['ok', '## Context Usage']);
  await local.sendInput(stage(), '第二轮', 'admin');
  await until(() => view().rounds[1]?.state === 'review');
  assert.equal(view().rounds.length, 2, 'local commands are not rounds');
  const dir = join(config.dataDir, 'control', `${created.id}-a1`);
  const ledger = JSON.parse(readFileSync(join(dir, 'round-snapshots.json'), 'utf8'));
  assert.deepEqual(ledger.rounds.map(round => round.key), ['claude:1', 'claude:2']);
  assert.deepEqual(local.diff(stage(), 1).current.files.map(file => file.path), ['changed.txt']);
  assert.deepEqual(local.diff(stage(), 2).current.files, []);
});

test('a cockpit approval allow executes once and a denial carries its explanation without executing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-approval-'));
  const source = gitFixture(root);
  const config = localConfig(root, source);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')] });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'approval-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 2 });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '审批往返', goal: '先完成一轮', requestedAgents: { develop: 'claude' } });
  const [stage] = store.listStageTasks(item.id);
  scheduler.start();
  t.after(async () => { await scheduler.stop(); await local.ensureStopped(store.getStageTask(stage.id)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  await until(() => local.session(store.getStageTask(stage.id)).state === 'review');
  const worktree = local.session(store.getStageTask(stage.id)).worktree;
  await local.sendInput(store.getStageTask(stage.id), '审批通过测试', 'admin');
  const allowedRequest = await until(() => local.session(store.getStageTask(stage.id)).approvals.find(approval => approval.status === 'pending'));
  await local.decide(store.getStageTask(stage.id), allowedRequest.id, true, 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).rounds[1]?.state === 'review');
  assert.equal(readFileSync(join(worktree, 'approved-2.txt'), 'utf8'), 'executed');

  await local.sendInput(store.getStageTask(stage.id), '审批拒绝测试', 'admin');
  const deniedRequest = await until(() => local.session(store.getStageTask(stage.id)).approvals.find(approval => approval.id !== allowedRequest.id && approval.status === 'pending'));
  await local.decide(store.getStageTask(stage.id), deniedRequest.id, false, 'admin', '先确认路径，再执行。');
  await until(() => local.session(store.getStageTask(stage.id)).rounds[2]?.state === 'review');
  assert.equal(existsSync(join(worktree, 'approved-3.txt')), false);
  assert.match(local.session(store.getStageTask(stage.id)).rounds[2].steps.find(step => step.id === 'toolu-approval-3').output, /先确认路径，再执行/);

  // 停在待审批时切到「全量放开」，立即放行当前请求，且后续请求自动允许而不产生审批卡。
  await local.sendInput(store.getStageTask(stage.id), '审批通过测试：切到全量放开', 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).approvals.find(approval => approval.status === 'pending'));
  await local.setPermissionMode(store.getStageTask(stage.id), 'bypassPermissions', 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).rounds[3]?.state === 'review');
  assert.equal(readFileSync(join(worktree, 'approved-4.txt'), 'utf8'), 'executed');

  const countBeforeAuto = local.session(store.getStageTask(stage.id)).approvals.length;
  await local.sendInput(store.getStageTask(stage.id), '审批通过测试：自动放行', 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).rounds[4]?.state === 'review');
  assert.equal(readFileSync(join(worktree, 'approved-5.txt'), 'utf8'), 'executed');
  assert.equal(local.session(store.getStageTask(stage.id)).approvals.length, countBeforeAuto);
});

test('escape waits for the current turn, stops the relay before terminal resume, then reconnects the same Claude session', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-escape-'));
  const source = gitFixture(root);
  const config = localConfig(root, source);
  const claudeHome = join(root, 'claude-home');
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { CLAUDE_CONFIG_DIR: claudeHome } });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'escape-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 2 });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '安全交出', goal: '慢任务：等这一轮结束', requestedAgents: { develop: 'claude' } });
  const [stage] = store.listStageTasks(item.id);
  const token = new AdminTokenStore(db).issue();
  const server = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: config.projects, ledger: new UsageLedger(db), controls: scheduler,
    liveInput: local, cockpit: { executor: local, projectId: 'p', agents: config.agents } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  scheduler.start();
  t.after(async () => { await scheduler.stop(); await local.ensureStopped(store.getStageTask(stage.id)).catch(() => {}); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  await until(() => local.session(store.getStageTask(stage.id)).rounds[0]?.steps[0]);
  const receiptPath = join(config.dataDir, 'control', `${stage.id}-a1`, 'receipts', 'state.json');
  const firstCli = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const escaped = await request(`/stages/${stage.id}/escape?attempt=1`, { mode: 'wait' });
  assert.equal(escaped.status, 202);
  LocalEscapeResultSchema.parse(escaped.body);
  const escapeOperation = buildOpenApiDocument('test').paths['/api/v1/stages/{id}/escape'].post;
  assert.match(escapeOperation.summary, /Claude、Codex 与 agy/);
  assert.deepEqual(escapeOperation.responses[202].content['application/json'].schema, { $ref: '#/components/schemas/LocalEscapeResult' });
  assert.equal(escaped.body.pending, true);
  assert.match(escaped.body.command, /claude --resume /);
  await until(() => local.session(store.getStageTask(stage.id)).state === 'elsewhere');
  assert.ok(JSON.parse(readFileSync(receiptPath, 'utf8')).exitedAt);
  assert.equal(processAlive(firstCli.pid), false, 'terminal handoff stops the cockpit CLI');
  const handoff = local.session(store.getStageTask(stage.id));
  assert.equal(handoff.handoff.command, escaped.body.command);
  assert.deepEqual(store.cockpitTodayInterventionCounts('p'), { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 1 });

  const sessionFile = join(claudeHome, 'projects', '-cockpit-fixture', `${handoff.sessionId}.jsonl`);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(handoff.handoff.at) + 2200 - Date.now())));
  appendClaudeProjectRound(sessionFile, handoff.sessionId, '终端第一轮', '终端第一轮完成\n状态：完成', new Date(Date.parse(handoff.handoff.at) + 1000).toISOString());
  appendClaudeProjectRound(sessionFile, handoff.sessionId, '终端第二轮', '终端第二轮需要回答\n状态：等你回答', new Date(Date.parse(handoff.handoff.at) + 2000).toISOString());
  await until(() => store.getStageTask(stage.id).status === 'needs_attention');

  const sessionsDir = join(claudeHome, 'sessions'); mkdirSync(sessionsDir, { recursive: true });
  const terminalProcess = join(sessionsDir, 'terminal.json');
  writeFileSync(terminalProcess, JSON.stringify({ pid: process.pid, procStart: processStartedAt(process.pid), sessionId: handoff.sessionId, cwd: handoff.worktree }));
  const blocked = await local.resumeState(store.getStageTask(stage.id));
  assert.equal(blocked.available, false, 'an active terminal session blocks cockpit resume');
  assert.match(blocked.reason ?? '', /仍在终端/);
  rmSync(terminalProcess);

  await scheduler.controlWorkItem(item.id, 'resume', { stageId: stage.id, attempt: 1 }, 'admin');
  await until(() => store.getStageTask(stage.id).attempts === 2 && store.getStageTask(stage.id).status === 'claimed');
  const resumed = store.getStageTask(stage.id);
  assert.equal(resumed.resumedFrom, 1);
  assert.equal(local.session(resumed).sessionId, handoff.sessionId);
  assert.equal(local.session(resumed).worktree, handoff.worktree);
  assert.equal(local.session(resumed).branch, handoff.branch);
  await until(() => local.session(store.getStageTask(stage.id)).rounds.filter(round => round.source === 'terminal').length === 2);
  assert.deepEqual(local.session(resumed).rounds.filter(round => round.source === 'terminal').map(round => round.inputs[0].text), ['终端第一轮', '终端第二轮']);
  await local.sendInput(resumed, '接回来后继续', 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).state === 'review');
  assert.equal(local.session(store.getStageTask(stage.id)).rounds.at(-1).inputs[0].text, '接回来后继续');
  assert.equal(local.session(store.getStageTask(stage.id)).rounds.filter(round => round.source === 'terminal').length, 2, 'resumed cockpit rounds are not re-imported as terminal rounds');

  const idleEscape = await local.escape(store.getStageTask(stage.id), 'now', 'admin');
  assert.equal(idleEscape.pending, false);
  assert.equal(local.session(store.getStageTask(stage.id)).state, 'elsewhere');
  const resumedReceipt = join(config.dataDir, 'control', `${stage.id}-a2`, 'receipts', 'state.json');
  await until(() => JSON.parse(readFileSync(resumedReceipt, 'utf8')).exitedAt);
});

test('escape interrupts a running turn before releasing the session to the terminal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-escape-interrupt-'));
  const source = gitFixture(root);
  const config = localConfig(root, source);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { CLAUDE_CONFIG_DIR: join(root, 'claude-home') } });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'escape-interrupt-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 1 });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '打断后交出', goal: '长任务：打断后交给终端', requestedAgents: { develop: 'claude' } });
  const [stage] = store.listStageTasks(item.id);
  scheduler.start();
  t.after(async () => { await scheduler.stop(); await local.ensureStopped(store.getStageTask(stage.id)).catch(() => {}); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  await until(() => local.session(store.getStageTask(stage.id)).rounds[0]?.steps[0]);
  const result = await local.escape(store.getStageTask(stage.id), 'interrupt', 'admin');
  assert.equal(result.pending, true);
  await until(() => local.session(store.getStageTask(stage.id)).state === 'elsewhere');
  const session = local.session(store.getStageTask(stage.id));
  assert.equal(session.handoff.mode, 'interrupt');
  assert.equal(session.rounds[0].state, 'interrupted');
  const receipt = JSON.parse(readFileSync(join(config.dataDir, 'control', `${stage.id}-a1`, 'receipts', 'state.json'), 'utf8'));
  assert.ok(receipt.exitedAt);
  assert.equal(processAlive(receipt.pid), false);
});

test('Claude Code cockpit passes initial --model, syncs runtime model & options, handles set_model & error rollback, and preserves model on resume', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-claude-model-'));
  const source = gitFixture(root);
  const config = localConfig(root, source);
  const claudeHome = join(root, 'claude-home');
  const argsFile = join(root, 'args.jsonl');
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir: join(root, 'worktrees'),
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    env: { CLAUDE_CONFIG_DIR: claudeHome, COCKPIT_ARGS_FILE: argsFile },
  });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'claude-model-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 1 });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'Claude 模型选择', goal: '先使用 sonnet 运行一轮', model: 'sonnet', requestedAgents: { develop: 'claude' } });
  const [stage] = store.listStageTasks(item.id);
  scheduler.start();
  t.after(async () => { await scheduler.stop(); await local.ensureStopped(store.getStageTask(stage.id)).catch(() => {}); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  await until(() => local.session(store.getStageTask(stage.id)).state === 'review');
  const initialArgs = JSON.parse(readFileSync(argsFile, 'utf8').trim().split('\n')[0]);
  const modelFlag = initialArgs.indexOf('--model');
  assert.ok(modelFlag >= 0 && initialArgs[modelFlag + 1] === 'sonnet');
  let session = local.session(store.getStageTask(stage.id));
  assert.equal(session.model.requested, 'sonnet');
  assert.equal(session.model.value, 'sonnet');
  assert.equal(session.model.source, 'claude');
  assert.ok(session.model.options.some(opt => opt.value === 'haiku'));

  await local.setModel(store.getStageTask(stage.id), 'haiku', 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).model.value === 'claude-haiku-4-5' && !local.session(store.getStageTask(stage.id)).model.pending);
  session = local.session(store.getStageTask(stage.id));
  assert.equal(session.model.requested, 'haiku');
  assert.equal(session.model.error, undefined);

  await local.setModel(store.getStageTask(stage.id), 'invalid-model', 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).model.error);
  session = local.session(store.getStageTask(stage.id));
  assert.match(session.model.error, /not supported/);
  assert.equal(session.model.requested, 'claude-haiku-4-5');
  assert.equal(session.model.value, 'claude-haiku-4-5');

  await local.escape(store.getStageTask(stage.id), 'now', 'admin');
  await until(() => local.session(store.getStageTask(stage.id)).state === 'elsewhere');
  await scheduler.controlWorkItem(item.id, 'resume', { stageId: stage.id, attempt: 1 }, 'admin');
  await until(() => store.getStageTask(stage.id).attempts === 2 && store.getStageTask(stage.id).status === 'claimed');
  const lines = await until(() => {
    const raw = readFileSync(argsFile, 'utf8').trim().split('\n').filter(Boolean);
    return raw.length >= 2 ? raw : undefined;
  });
  const resumedArgs = JSON.parse(lines[1]);
  const resumedModelFlag = resumedArgs.indexOf('--model');
  assert.ok(resumedModelFlag >= 0 && resumedArgs[resumedModelFlag + 1] === 'claude-haiku-4-5');
});

test('cockpit API exposes model catalog, validates work-item model by template, and switches stage model without intervention', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-api-model-'));
  const source = gitFixture(root);
  const config = localConfig(root, source);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { CLAUDE_CONFIG_DIR: join(root, 'claude-home') } });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'api-model-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 1 });
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), controls: scheduler, liveInput: local,
    cockpit: { executor: local, projectId: 'p', agents: config.agents } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  scheduler.start();
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage).catch(() => {});
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };

  const initial = await request('/cockpit');
  assert.equal(initial.status, 200);
  CockpitSchema.parse(initial.body);
  assert.equal(initial.body.agents[0].allowCustomModel, true);
  assert.ok(initial.body.agents[0].models.some(opt => opt.value === 'sonnet'));

  const nonSession = await request('/work-items', { projectId: 'p', template: 'development', title: '非会话模型拒绝', goal: 'reject model', model: 'sonnet' });
  assert.equal(nonSession.status, 400);

  const created = await request('/work-items', { projectId: 'p', template: 'session', title: 'API 模型切换', goal: '验证 API', agents: { develop: 'claude' }, model: 'sonnet' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.model, 'sonnet');
  const stageId = created.body.stages[0].id;
  await until(() => local.session(store.getStageTask(stageId)).state === 'review');

  const changed = await request(`/stages/${stageId}/model?attempt=1`, { model: 'haiku' });
  assert.equal(changed.status, 202, JSON.stringify(changed.body));
  assert.equal(changed.body.model, 'haiku');
  await until(() => local.session(store.getStageTask(stageId)).model.value === 'claude-haiku-4-5');
  const modelEvent = store.listEventsAfter(0).find(event => event.type === 'stage_task.model');
  assert.deepEqual([modelEvent.payload.from, modelEvent.payload.to], ['sonnet', 'haiku']);
  assert.equal(store.listInterventions({ workItemId: created.body.id }).length, 0);
  assert.equal(Boolean(buildOpenApiDocument('test').paths['/api/v1/stages/{id}/model']?.post), true);
});
