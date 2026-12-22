import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterHandler } from '../src/task-center/http.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { IntakeQueueService } from '../src/task-center/intake-queue.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { TaskEventSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { applyEvent, fromSnapshot } from '../desktop/src/live-board.ts';
import { isArchivedSession, sessionGroups, sessionLabel } from '../desktop/src/cockpit.ts';
import { cockpitNotificationCandidate } from '../desktop/src/notifications.ts';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-archive-delete-'));
  const repoDir = join(root, 'repo');
  const worktreeDir = join(root, 'worktrees');
  const dataDir = join(root, 'data');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'Test User');
  git(repoDir, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repoDir, 'README.md'), 'hello\n');
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '-m', 'init');
  return { root, repoDir, worktreeDir, dataDir };
}

function apiRequest(port, token, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined });
    });
    req.on('error', reject);
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

test('cockpit backend: archive anytime (including live running process), unarchive, delete-preview, and delete with optional worktree cleanup', async t => {
  const { root, repoDir, worktreeDir, dataDir } = makeTempRepo();
  const claudeHome = join(root, 'claude-home');
  const { db } = openDatabase(':memory:');
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const projects = [{ id: 'yanshi', name: '偃师', workspaceDir: repoDir, baseRef: 'main', maxConcurrency: 4, models: {} }];
  const agentsList = [{ id: 'claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'claude-sonnet', capabilities: ['develop'], maxConcurrency: 4, permissionMode: 'auto' }];
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, COCKPIT_FIXTURE_DELAY_MS: '20' },
  });
  const registry = new AgentRegistry(agentsList, projects, [], process.env, true);
  const scheduler = new TaskScheduler(store, executor, projects, { owner: 'core-test', agents: registry, leaseMs: 60_000, pollIntervalMs: 50, globalConcurrency: 4 });
  const queue = new IntakeQueueService({ db, store, listProjects: () => projects, listAgentIds: () => ['claude'] });
  const server = createServer(createTaskCenterHandler({
    store, tokens, projects, ledger: {},
    intake: { queue },
    controls: scheduler,
    liveInput: executor,
    attachments: new AttachmentStore(dataDir),
    cockpit: { executor, projectId: 'yanshi', agents: agentsList },
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    try { await scheduler.stop(); } catch {}
    try {
      for (const item of store.listWorkItems()) {
        for (const st of store.listStageTasks(item.id)) {
          try { await executor.ensureStopped(st); } catch {}
        }
      }
    } catch {}
    try { server.closeAllConnections(); server.close(); } catch {}
    try { db.close(); } catch {}
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  // 已派发但未认领：取消后第一次 tick 也不能启动该会话。
  const ready = queue.enqueue({ projectId: 'yanshi', title: '取消未认领', goal: '不应执行' }).item;
  assert.equal(store.getStageTask(ready.stageId).status, 'ready');
  const stopped = await apiRequest(port, token, 'POST', `/api/v1/intake/queue/${ready.id}/cancel`, {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.item.status, 'cancelled');
  await scheduler.tick();
  assert.equal(store.getStageTask(ready.stageId).attempts, 0);
  assert.equal(store.getStageTask(ready.stageId).status, 'needs_attention');
  assert.ok(store.getWorkItem(ready.workItemId).archivedAt);
  scheduler.start();

  // 1. 发布会话，等待进入「问你」状态（未进入待验收）
  const created = await apiRequest(port, token, 'POST', '/api/v1/work-items', {
    projectId: 'yanshi', template: 'session', title: '测试随时归档', goal: '帮我提问确认一下', agents: { develop: 'claude' }, permissionMode: 'auto', workspaceMode: 'worktree',
  });
  assert.equal(created.status, 201);
  const sessionId = created.body.id;
  const stageId = created.body.stages[0].id;

  const until = async (fn, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error('timed out waiting for condition');
  };

  const liveItem = await until(async () => {
    const snap = await apiRequest(port, token, 'GET', '/api/v1/cockpit');
    const found = snap.body.items.find(item => item.workItem.id === sessionId);
    return found?.session.state === 'question' ? found : undefined;
  });
  assert.equal(liveItem.session.canAccept, false, 'not in review stage');
  const worktreePath = liveItem.session.worktree;
  const nativeSessionFile = join(claudeHome, 'projects', '-cockpit-fixture', `${liveItem.session.sessionId}.jsonl`);
  assert.ok(worktreePath && existsSync(worktreePath), 'worktree created');
  assert.ok(existsSync(nativeSessionFile), 'native CLI session file exists');

  // 记一条介入，验证之后删除会话会从统计中排除
  store.recordSessionIntervention({
    sourceKey: `test:${sessionId}:1`, projectId: 'yanshi', workItemId: sessionId, stageId, attempt: 1,
    agentId: 'claude', category: 'called', subtype: 'question', permissionMode: 'auto', actor: 'admin',
  });
  assert.equal(store.cockpitTodayInterventionCounts('yanshi').called, 1);

  // 2. 不进入验收，直接随时归档：停止活跃进程、自动卸载干净 worktree 目录，保留控制日志并可随时复水续接（WT-02）
  const archived = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${sessionId}/archive`, { archived: true });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.changed, true);
  assert.equal(archived.body.worktreeUnloaded, true);
  assert.equal(archived.body.snapshotSaved, false, 'clean worktree writes no archived snapshot ref');
  assert.ok(archived.body.workItem.archivedAt);
  assert.equal(archived.body.workItem.status, 'needs_attention');
  assert.equal(scheduler.running.length, 0, 'scheduler run stopped cleanly');
  assert.equal(existsSync(worktreePath), false, 'archive unloads clean worktree from disk');
  assert.ok(existsSync(join(dataDir, 'control', `${stageId}-a1`)), 'archive keeps control dir');

  // 3. 取消归档：回到活跃列表且仍可续接（不自动乱跑），点恢复工作区可按原路径重建
  const unarchived = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${sessionId}/archive`, { archived: false });
  assert.equal(unarchived.status, 200);
  assert.equal(unarchived.body.changed, true);
  assert.equal(unarchived.body.workItem.archivedAt, undefined);
  const afterUnarchive = (await apiRequest(port, token, 'GET', '/api/v1/cockpit')).body.items.find(item => item.workItem.id === sessionId);
  assert.equal(afterUnarchive.session.resume?.available, true, 'unarchived unloaded session remains resumable');
  assert.equal(afterUnarchive.session.workspace?.state, 'unloaded');

  const rehydrated = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${sessionId}/worktree/rehydrate`);
  assert.equal(rehydrated.status, 200);
  assert.equal(rehydrated.body.rehydrated, true);
  assert.equal(rehydrated.body.worktree, worktreePath);
  assert.ok(existsSync(worktreePath), 'worktree rehydrated at original path');

  // 3b. 测试正在运行中的长任务也能直接停止并归档（不产生竞态）
  const runningCreated = await apiRequest(port, token, 'POST', '/api/v1/work-items', {
    projectId: 'yanshi', template: 'session', title: '长任务归档测试', goal: '长任务测试', agents: { develop: 'claude' }, permissionMode: 'auto', workspaceMode: 'worktree',
  });
  const runningId = runningCreated.body.id;
  await until(async () => {
    const snap = await apiRequest(port, token, 'GET', '/api/v1/cockpit');
    const found = snap.body.items.find(item => item.workItem.id === runningId);
    return found?.stage.status === 'claimed' && found.session.state === 'running' && found.session.worktree ? found : undefined;
  });
  const archivedRunning = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${runningId}/archive`, { archived: true });
  assert.equal(archivedRunning.status, 200);
  assert.ok(archivedRunning.body.workItem.archivedAt);
  assert.equal(scheduler.running.length, 0, 'running session stopped cleanly on archive');

  // 队列取消与直接归档共用真实 scheduler / relay 停止路径。
  const enqueued = await apiRequest(port, token, 'POST', '/api/v1/intake/queue', {
    projectId: 'yanshi', title: '取消长任务', goal: '长任务测试', agentId: 'claude',
  });
  assert.equal(enqueued.status, 201);
  const queued = enqueued.body.item;
  await until(() => {
    const stage = store.getStageTask(queued.stageId);
    return stage.status === 'claimed' && executor.workspaceContextForWorkItem(stage);
  });
  const cancelled = await apiRequest(port, token, 'POST', `/api/v1/intake/queue/${queued.id}/cancel`, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.item.status, 'cancelled');
  assert.ok(store.getWorkItem(queued.workItemId).archivedAt);
  assert.equal(store.getStageTask(queued.stageId).status, 'needs_attention');
  assert.equal(scheduler.running.length, 0);
  await scheduler.tick();
  assert.equal(store.getStageTask(queued.stageId).status, 'needs_attention');

  // 4. 删除预检：干净 worktree 默认勾选清理
  const cleanPreview = await apiRequest(port, token, 'GET', `/api/v1/cockpit/sessions/${sessionId}/delete-preview`);
  assert.equal(cleanPreview.status, 200);
  assert.equal(cleanPreview.body.worktree.exists, true);
  assert.equal(cleanPreview.body.worktree.dirty, false);
  assert.equal(cleanPreview.body.worktree.unmergedCommits, 0);
  assert.equal(cleanPreview.body.worktree.hasChanges, false);
  assert.equal(cleanPreview.body.worktree.defaultRemove, true);

  // 写入未提交文件 → 预检标脏且默认不勾选
  writeFileSync(join(worktreePath, 'uncommitted.txt'), 'draft\n');
  const dirtyPreview = await apiRequest(port, token, 'GET', `/api/v1/cockpit/sessions/${sessionId}/delete-preview`);
  assert.equal(dirtyPreview.body.worktree.dirty, true);
  assert.equal(dirtyPreview.body.worktree.dirtyFiles, 1);
  assert.equal(dirtyPreview.body.worktree.hasChanges, true);
  assert.equal(dirtyPreview.body.worktree.defaultRemove, false);

  // 提交但未合并到 main → 预检检测未合并提交且默认不勾选
  git(worktreePath, 'add', 'uncommitted.txt');
  git(worktreePath, 'commit', '-m', 'session commit');
  const unmergedPreview = await apiRequest(port, token, 'GET', `/api/v1/cockpit/sessions/${sessionId}/delete-preview`);
  assert.equal(unmergedPreview.body.worktree.dirty, false);
  assert.equal(unmergedPreview.body.worktree.unmergedCommits, 1);
  assert.equal(unmergedPreview.body.worktree.hasChanges, true);
  assert.equal(unmergedPreview.body.worktree.defaultRemove, false);

  // 模拟一个子转交会话指向它，验证 childHandoffs 统计
  const child = store.createWorkItem({ projectId: 'yanshi', template: 'session', title: '子会话', goal: '子任务' });
  db.prepare('UPDATE work_items SET session_source = ? WHERE id = ?').run(JSON.stringify({
    requestId: 'req-1', workItemId: sessionId, stageId, attempt: 1, round: 1, controlVersion: 1, tree: '0'.repeat(40), commit: git(repoDir, 'rev-parse', 'HEAD'), instruction: '',
  }), child.id);
  const childPreview = await apiRequest(port, token, 'GET', `/api/v1/cockpit/sessions/${sessionId}/delete-preview`);
  assert.equal(childPreview.body.childHandoffs, 1);

  // 5. 执行删除（同时清理 worktree 与分支）
  const boardBefore = fromSnapshot(store.snapshot());
  assert.ok(boardBefore.items.has(sessionId));
  const seqBefore = store.latestEventSeq();
  const deleted = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${sessionId}/delete`, { removeWorktree: true });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body, { deleted: true, workItemId: sessionId, worktreeRemoved: true, branchRemoved: false });

  // 验证磁盘、分支、列表、详情、统计与 SSE 事件（并确保不触碰 CLI 家目录原始历史）
  assert.equal(existsSync(worktreePath), false, 'worktree removed');
  assert.equal(existsSync(join(dataDir, 'control', `${stageId}-a1`)), false, 'control dir removed');
  assert.equal(existsSync(join(dataDir, 'logs', stageId)), false, 'logs dir removed');
  assert.equal(existsSync(nativeSessionFile), true, 'native CLI history untouched');
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', `refs/heads/agent-os/${sessionId}`), 'session branch removed');
  assert.equal((await apiRequest(port, token, 'GET', `/api/v1/work-items/${sessionId}`)).status, 404);
  const cockpitAfter = await apiRequest(port, token, 'GET', '/api/v1/cockpit');
  assert.equal(cockpitAfter.body.items.some(item => item.workItem.id === sessionId), false);
  assert.equal(cockpitAfter.body.todayInterventions.called, 0, 'deleted session excluded from today interventions');
  const summaryAfter = await apiRequest(port, token, 'GET', '/api/v1/cockpit/interventions');
  assert.equal(summaryAfter.body.totals.called, 0, 'deleted session excluded from intervention summary');

  const events = store.listEventsAfter(seqBefore);
  assert.equal(events.at(-1).type, 'work_item.deleted');
  TaskEventSchema.parse(events.at(-1));
  const boardAfter = events.reduce(applyEvent, boardBefore);
  assert.equal(boardAfter.items.has(sessionId), false, 'SSE work_item.deleted removes item from factory board');

  // 6. 验证不清理 worktree 的删除模式保留 worktree 和分支，以及已合并分支默认勾选清理
  const keepItem = store.createWorkItem({ projectId: 'yanshi', template: 'session', title: '保留工作区测试', goal: '测试' });
  const keepWorktree = join(worktreeDir, keepItem.id);
  git(repoDir, 'worktree', 'add', '-b', `agent-os/${keepItem.id}`, keepWorktree, 'main');
  writeFileSync(join(keepWorktree, 'merged.txt'), 'ok\n');
  git(keepWorktree, 'add', 'merged.txt');
  git(keepWorktree, 'commit', '-m', 'merged change');
  git(repoDir, 'merge', '--ff-only', `agent-os/${keepItem.id}`);
  const mergedPreview = await apiRequest(port, token, 'GET', `/api/v1/cockpit/sessions/${keepItem.id}/delete-preview`);
  assert.equal(mergedPreview.status, 200);
  assert.equal(mergedPreview.body.worktree.unmergedCommits, 0, 'merged branch has 0 unmerged commits');
  assert.equal(mergedPreview.body.worktree.defaultRemove, true, 'merged clean worktree defaults to remove');
  const deletedKeep = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${keepItem.id}/delete`, { removeWorktree: false });
  assert.equal(deletedKeep.status, 200);
  assert.deepEqual(deletedKeep.body, { deleted: true, workItemId: keepItem.id, worktreeRemoved: false, branchRemoved: false });
  assert.ok(existsSync(keepWorktree), 'worktree kept when removeWorktree is false');

  // 7. 回归：活跃 Claude 会话在 local.json 尚无 cliPid（仅 receipts/state.json 有 pid）时，
  //    不能把驾驶舱自有 CLI 误判成外部终端，可直接勾选清理 worktree；但若存在真正的外部进程仍应拦截。
  const liveDelCreated = await apiRequest(port, token, 'POST', '/api/v1/work-items', {
    projectId: 'yanshi', template: 'session', title: '活跃会话直删测试', goal: '帮我提问确认一下', agents: { develop: 'claude' }, permissionMode: 'auto', workspaceMode: 'worktree',
  });
  assert.equal(liveDelCreated.status, 201);
  const liveDelId = liveDelCreated.body.id;
  const liveDelStageId = liveDelCreated.body.stages[0].id;
  const liveDelItem = await until(async () => {
    const snap = await apiRequest(port, token, 'GET', '/api/v1/cockpit');
    const found = snap.body.items.find(item => item.workItem.id === liveDelId);
    return found?.session.state === 'question' ? found : undefined;
  });
  const liveDelControl = join(dataDir, 'control', `${liveDelStageId}-a1`);
  const liveDelLocal = JSON.parse(readFileSync(join(liveDelControl, 'local.json'), 'utf8'));
  const liveDelState = JSON.parse(readFileSync(join(liveDelControl, 'receipts', 'state.json'), 'utf8'));
  assert.equal(liveDelLocal.cliPid, undefined, 'local.json does not record cliPid while live');
  assert.ok(Number.isInteger(liveDelState.pid), 'receipts/state.json holds the live cli pid');
  // 模拟真实 Claude Code 写入 ~/.claude/sessions/<cliPid>.json
  const claudeSessionsDir = join(claudeHome, 'sessions');
  mkdirSync(claudeSessionsDir, { recursive: true });
  writeFileSync(join(claudeSessionsDir, `${liveDelState.pid}.json`), JSON.stringify({
    pid: liveDelState.pid,
    sessionId: liveDelItem.session.sessionId,
    cwd: liveDelItem.session.worktree,
    procStart: liveDelState.pidIdentity,
  }));
  const liveOwnPreview = await apiRequest(port, token, 'GET', `/api/v1/cockpit/sessions/${liveDelId}/delete-preview`);
  assert.equal(liveOwnPreview.status, 200);
  assert.equal(liveOwnPreview.body.liveProcess, true);
  assert.equal(liveOwnPreview.body.externalProcess, false, 'own cockpit CLI process must not be flagged as external');
  assert.equal(liveOwnPreview.body.worktree.defaultRemove, true);

  // 叠加一个真实的外部进程记录 -> 仍能准确识别外部终端并禁止清理 worktree
  const dummyExternal = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { dummyExternal.kill('SIGKILL'); } catch {} });
  const extFile = join(claudeSessionsDir, `${dummyExternal.pid}.json`);
  writeFileSync(extFile, JSON.stringify({
    pid: dummyExternal.pid,
    sessionId: liveDelItem.session.sessionId,
    cwd: liveDelItem.session.worktree,
  }));
  const withExtPreview = await apiRequest(port, token, 'GET', `/api/v1/cockpit/sessions/${liveDelId}/delete-preview`);
  assert.equal(withExtPreview.body.externalProcess, true, 'genuine external process is still detected');
  assert.equal(withExtPreview.body.worktree.defaultRemove, false);
  const blockedDelete = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${liveDelId}/delete`, { removeWorktree: true });
  assert.equal(blockedDelete.status, 409);

  // 关闭外部进程后，直接删除仍处于活跃状态的驾驶舱会话并清理 worktree 应成功
  dummyExternal.kill('SIGKILL');
  rmSync(extFile, { force: true });
  const directLiveDelete = await apiRequest(port, token, 'POST', `/api/v1/cockpit/sessions/${liveDelId}/delete`, { removeWorktree: true });
  assert.equal(directLiveDelete.status, 200);
  assert.deepEqual(directLiveDelete.body, { deleted: true, workItemId: liveDelId, worktreeRemoved: true, branchRemoved: false });
  assert.equal(existsSync(liveDelItem.session.worktree), false, 'live session worktree removed cleanly');

  // 8. OpenAPI 文档包含新接口
  const openapi = buildOpenApiDocument('test');
  assert.ok(openapi.paths['/api/v1/cockpit/sessions/{id}/archive'].post);
  assert.ok(openapi.paths['/api/v1/cockpit/sessions/{id}/delete-preview'].get);
  assert.ok(openapi.paths['/api/v1/cockpit/sessions/{id}/delete'].post);
  assert.ok(openapi.paths['/api/v1/cockpit/sessions/{id}/worktree/unload'].post);
  assert.ok(openapi.paths['/api/v1/cockpit/sessions/{id}/worktree/rehydrate'].post);
});

test('cockpit pure model: archived non-accepted sessions move to 已归档 and suppress notifications', () => {
  const at = '2026-11-24T00:00:00.000Z';
  const make = (id, state, archivedAt) => ({
    workItem: { id, projectId: 'p', template: 'session', title: id, goal: id, status: state === 'accepted' ? 'completed' : 'needs_attention', createdAt: at, updatedAt: at, ...(archivedAt ? { archivedAt } : {}) },
    stage: { id: `s-${id}`, workItemId: id, seq: 0, stageKey: 'develop', capability: 'develop', status: state === 'accepted' ? 'completed' : 'needs_attention', attempts: 1, updatedAt: at },
    session: { stageId: `s-${id}`, attempt: 1, state, rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] },
  });
  const activeQ = make('w-q', 'question');
  const archivedQ = make('w-arch', 'interrupted', '2026-11-24T01:00:00.000Z');
  const accepted = make('w-acc', 'accepted');
  assert.equal(isArchivedSession(activeQ), false);
  assert.equal(isArchivedSession(archivedQ), true);
  assert.equal(isArchivedSession(accepted), true);
  assert.equal(sessionLabel(archivedQ), '已归档');
  assert.equal(sessionLabel(accepted), '已验收');
  assert.equal(cockpitNotificationCandidate(archivedQ, 'Claude'), undefined, 'archived session never triggers notifications');
  const groups = sessionGroups([activeQ, archivedQ, accepted]);
  assert.deepEqual(groups.find(g => g.key === 'waiting').items.map(i => i.workItem.id), ['w-q']);
  assert.deepEqual(groups.find(g => g.key === 'ended').items.map(i => i.workItem.id), ['w-arch', 'w-acc']);
});

test('cockpit DOM: right-click context menu archive, running archive confirmation, unarchive, delete preview & deleted parent origin', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-ctx.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-11-24T00:00:00.000Z';
  const requests = [];
  const makeItem = (id, title, state, extra = {}) => ({
    workItem: { id, projectId: 'p', template: 'session', title, goal: title, status: state === 'accepted' ? 'completed' : state === 'running' ? 'running' : 'needs_attention', createdAt: at, updatedAt: at, ...extra.workItem },
    stage: { id: `s-${id}`, workItemId: id, seq: 0, stageKey: 'develop', capability: 'develop', status: state === 'accepted' ? 'completed' : state === 'running' ? 'claimed' : 'needs_attention', agentId: 'claude', attempts: 1, updatedAt: at, ...extra.stage },
    session: { stageId: `s-${id}`, attempt: 1, state, rounds: [{ number: 1, inputs: [{ seq: 1, text: title, at, delivered: true }], steps: [], state, conclusion: '回复' }], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [], resume: { available: true }, ...extra.session },
  });
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      makeItem('w-question', '问你的测试会话', 'question'),
      makeItem('w-running', '正在跑的会话', 'running'),
      makeItem('w-child', '转交子会话', 'interrupted', {
        workItem: { sessionSource: { requestId: 'r1', workItemId: 'w-deleted-parent', stageId: 's-old', attempt: 1, round: 2, controlVersion: 1, tree: 'a', commit: 'b', instruction: '' } },
      }),
      makeItem('w-accepted', '已验收会话', 'accepted'),
    ],
  };
  let previewMode = 'clean';
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    const archiveMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/archive$/.exec(path);
    if (archiveMatch) {
      const id = archiveMatch[1];
      const body = JSON.parse(options.body);
      requests.push({ kind: 'archive', id, body });
      const target = snapshot.items.find(item => item.workItem.id === id);
      if (body.archived) {
        target.workItem.archivedAt = at;
        target.session.state = 'interrupted';
        target.stage.status = 'needs_attention';
      } else {
        delete target.workItem.archivedAt;
      }
      return Response.json({ workItem: target.workItem, changed: true });
    }
    const previewMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/delete-preview$/.exec(path);
    if (previewMatch) {
      const id = previewMatch[1];
      const target = snapshot.items.find(item => item.workItem.id === id);
      const dirty = previewMode === 'dirty';
      return Response.json({
        workItemId: id,
        title: target.workItem.title,
        running: target.session.state === 'running',
        liveProcess: target.session.state === 'running',
        elsewhere: false,
        externalProcess: false,
        childHandoffs: 0,
        worktree: {
          path: `/tmp/wt/${id}`,
          branch: `agent-os/${id}`,
          exists: true,
          branchExists: true,
          dirty,
          dirtyFiles: dirty ? 2 : 0,
          unmergedCommits: dirty ? 1 : 0,
          hasChanges: dirty,
          defaultRemove: !dirty,
        },
      });
    }
    const deleteMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/delete$/.exec(path);
    if (deleteMatch) {
      const id = deleteMatch[1];
      const body = JSON.parse(options.body);
      requests.push({ kind: 'delete', id, body });
      snapshot.items = snapshot.items.filter(item => item.workItem.id !== id);
      return Response.json({ deleted: true, workItemId: id, worktreeRemoved: body.removeWorktree, branchRemoved: body.removeWorktree });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-ctx.invalid', 'tok'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 5000, minRetryMs: 20, maxRetryMs: 50 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs;
    while (!fn()) { if (Date.now() > deadline) throw new Error('DOM timeout'); await new Promise(resolve => setTimeout(resolve, 10)); }
  };
  const rightClick = el => el.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }));

  await app.start();
  await until(() => document.querySelector('[data-session="w-question"]'));

  // 0. 左侧活跃会话列表包含「项目」层级（带文件夹图标、可折叠）与扁平单行会话：无「等我 / 运行中」分组标题、无 Agent 名称文本，前方带图标，右侧用绿/蓝/红点区分状态
  const activeNav = document.querySelector('.cockpit-nav-active');
  assert.equal(activeNav.querySelector('h2'), null, 'active sidebar hides 等我 / 运行中 group headers');
  assert.equal(activeNav.querySelector('.cockpit-projects-label > span')?.textContent, '项目');
  assert.ok(activeNav.querySelector('.cockpit-projects-label [data-add-project]'), 'the label offers a persistent + to add local projects');
  const projectGroup = activeNav.querySelector('[data-project-group="p"]');
  assert.ok(projectGroup, 'renders project folder group for the active project');
  assert.equal(projectGroup.open, true, 'project folder is expanded by default');
  assert.ok(projectGroup.querySelector('.cockpit-project-folder svg'), 'project row renders a folder icon');
  assert.equal(projectGroup.querySelector('.cockpit-project-name')?.textContent, '偃师');
  assert.doesNotMatch(activeNav.textContent, /等我|运行中|待验收|Claude|Codex|agy/);
  const runningRow = projectGroup.querySelector('.cockpit-project-sessions [data-session="w-running"]');
  const questionRow = projectGroup.querySelector('.cockpit-project-sessions [data-session="w-question"]');
  assert.ok(runningRow.querySelector('.cockpit-session-icon svg'), 'active row leads with agent icon');
  assert.equal(runningRow.dataset.sessionDot, 'running');
  assert.equal(runningRow.querySelector('.cockpit-session-dot.is-running')?.getAttribute('role'), 'img');
  assert.equal(questionRow.dataset.sessionDot, 'done');
  assert.ok(questionRow.querySelector('.cockpit-session-dot.is-done'));
  assert.equal(document.querySelector('.cockpit-archive [data-session="w-accepted"] .cockpit-session-dot'), null, 'archived row shows no active dot');
  // 折叠项目后状态保持，选中已归档会话不会意外展开已折叠项目，重新展开后恢复
  projectGroup.open = false;
  projectGroup.dispatchEvent(new dom.window.Event('toggle'));
  assert.equal(document.querySelector('[data-project-group="p"]').open, false);
  document.querySelector('.cockpit-archive [data-session="w-accepted"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-accepted');
  assert.equal(document.querySelector('[data-project-group="p"]').open, false, 'selecting an archived session preserves collapsed active project');
  document.querySelector('[data-project-group="p"]').open = true;
  document.querySelector('[data-project-group="p"]').dispatchEvent(new dom.window.Event('toggle'));
  assert.equal(document.querySelector('[data-project-group="p"]').open, true);

  // 1. 查看来源已被删除的转交子会话：展示柔和提示而非死链按钮
  document.querySelector('[data-session="w-child"]').click();
  await until(() => document.querySelector('.session-origin-missing'));
  assert.match(document.querySelector('.session-origin-missing').textContent, /来源会话已删除/);

  // 2. 右键「问你」会话直接归档（无需弹窗、无需进入待验收）
  document.querySelector('[data-session="w-question"]').click();
  await until(() => document.querySelector('[data-cockpit-content]').dataset.session === 'w-question');
  rightClick(document.querySelector('[data-session="w-question"]'));
  await until(() => !document.querySelector('[data-session-context-menu]').hidden);
  assert.ok(document.querySelector('[data-context-action="archive"]'));
  assert.ok(document.querySelector('[data-context-action="delete"]'));
  document.querySelector('[data-context-action="archive"]').click();
  await until(() => requests.some(r => r.kind === 'archive' && r.id === 'w-question' && r.body.archived === true));
  await until(() => document.querySelector('[data-session-new]'), 2500);
  assert.equal(document.querySelector('[data-ended-drawer]').open, false, 'archiving selected active session keeps archive drawer collapsed');

  // 3. 在底部「已归档」中查看手动归档会话：应显示恢复横幅，且右键含「取消归档」和「删除…」
  document.querySelector('[data-ended-drawer] summary').click();
  document.querySelector('[data-ended-drawer]').open = true;
  document.querySelector('[data-ended-drawer]').dispatchEvent(new dom.window.Event('toggle'));
  const archivedBtn = document.querySelector('.cockpit-archive [data-session="w-question"]');
  assert.ok(archivedBtn);
  archivedBtn.click();
  await until(() => document.querySelector('[data-session-unarchive]'));
  rightClick(document.querySelector('.cockpit-archive [data-session="w-question"]'));
  await until(() => document.querySelector('[data-context-action="unarchive"]'));
  document.querySelector('[data-context-action="unarchive"]').click();
  await until(() => requests.some(r => r.kind === 'archive' && r.id === 'w-question' && r.body.archived === false));
  await until(() => document.querySelector('.cockpit-nav-active [data-session="w-question"]'));

  // 4. 右键「已验收」会话：只展示「删除…」，不展示无意义的「取消归档」
  rightClick(document.querySelector('.cockpit-archive [data-session="w-accepted"]'));
  await until(() => !document.querySelector('[data-session-context-menu]').hidden);
  assert.equal(document.querySelector('[data-context-action="unarchive"]'), null);
  assert.ok(document.querySelector('[data-context-action="delete"]'));
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => document.querySelector('[data-session-context-menu]').hidden);

  // 5. 右键「运行中」会话归档：弹轻量确认框，确认后停止并归档
  rightClick(document.querySelector('[data-session="w-running"]'));
  await until(() => document.querySelector('[data-context-action="archive"]:not(:disabled)'));
  document.querySelector('[data-context-action="archive"]').click();
  await until(() => document.querySelector('[data-confirm-archive]'));
  document.querySelector('[data-confirm-archive]').click();
  await until(() => requests.some(r => r.kind === 'archive' && r.id === 'w-running' && r.body.archived === true));
  await until(() => document.querySelector('.cockpit-archive [data-session="w-running"]'));

  // 6. 右键删除（干净 worktree 默认勾选清理）
  previewMode = 'clean';
  rightClick(document.querySelector('[data-session="w-question"]'));
  await until(() => document.querySelector('[data-context-action="delete"]:not(:disabled)'));
  document.querySelector('[data-context-action="delete"]').click();
  await until(() => document.querySelector('[data-confirm-remove-worktree]'));
  assert.equal(document.querySelector('[data-confirm-remove-worktree]').checked, true, 'clean worktree checked by default');
  document.querySelector('[data-confirm-delete]').click();
  await until(() => requests.some(r => r.kind === 'delete' && r.id === 'w-question' && r.body.removeWorktree === true));
  await until(() => !document.querySelector('[data-session="w-question"]'));

  // 7. 右键删除（有脏改动和未合并提交默认不勾选）
  previewMode = 'dirty';
  rightClick(document.querySelector('[data-session="w-child"]'));
  await until(() => document.querySelector('[data-context-action="delete"]:not(:disabled)'));
  document.querySelector('[data-context-action="delete"]').click();
  await until(() => document.querySelector('[data-confirm-remove-worktree]'));
  assert.equal(document.querySelector('[data-confirm-remove-worktree]').checked, false, 'dirty worktree unchecked by default');
  assert.match(document.querySelector('.cockpit-confirm-wt-hint').textContent, /2 个未提交改动.*1 个未合并提交/);
  document.querySelector('[data-confirm-delete]').click();
  await until(() => requests.some(r => r.kind === 'delete' && r.id === 'w-child' && r.body.removeWorktree === false));
  await until(() => !document.querySelector('[data-session="w-child"]'));
});
