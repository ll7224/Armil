import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { ProjectRegistry } from '../src/task-center/project-registry.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { SetupService, projectHasHistory } from '../src/task-center/setup.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema, SetupSnapshotSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(check, label, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
}

function initGitRepo(dir, remoteUrl) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'lp02-http@example.invalid');
  git(dir, 'config', 'user.name', 'LP02 HTTP');
  writeFileSync(join(dir, 'README.md'), 'init\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  if (remoteUrl) git(dir, 'remote', 'add', 'origin', remoteUrl);
  return dir;
}

async function createHarness(t, initialProjects = []) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-lp02-http-'));
  const configPath = join(root, 'task-center.json');
  const rawConfig = {
    executor: 'local',
    dataDir: join(root, 'data'),
    concurrency: { global: 4 },
    projects: initialProjects,
    agents: [
      { id: 'local-claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', maxConcurrency: 4 },
    ],
  };
  writeFileSync(configPath, JSON.stringify(rawConfig, null, 2));
  const config = parseTaskCenterConfig(rawConfig, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const registry = new ProjectRegistry({
    db,
    staticProjects: config.projects,
    defaultConcurrency: config.concurrency.global,
    store,
  });
  const agents = new AgentRegistry(config.agents, () => registry.allProjects(), [], {}, true);
  const worktreeDir = join(root, 'worktrees');
  const local = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir,
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    env: { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'claude-home') },
  });
  const scheduler = new TaskScheduler(store, local, () => registry.allProjects(), {
    owner: 'lp02-http-core',
    agents,
    leaseMs: 30_000,
    pollIntervalMs: 20,
    globalConcurrency: 4,
  });
  const setup = new SetupService(configPath, config, 'github unavailable', process.env, undefined, projectId => projectHasHistory(store, projectId), registry);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    projectRegistry: registry,
    ledger: new UsageLedger(db),
    setup,
    controls: scheduler,
    liveInput: local,
    cockpit: {
      executor: local,
      projectId: registry.defaultCockpitProjectId(),
      agents: config.agents,
      resolveAgentProjectIds: agentId =>
        registry.activeCockpitProjects().map(p => p.id).filter(projectId => agents.eligible('develop', projectId).some(c => c.id === agentId)),
    },
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage).catch(() => {});
    }
    server.closeAllConnections();
    await new Promise(resolveClose => server.close(resolveClose));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const req = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  return { root, worktreeDir, store, registry, local, scheduler, baseUrl, token, req };
}

test('OpenAPI document publishes all /api/v1/cockpit/projects* routes and schemas', () => {
  const doc = buildOpenApiDocument('1.0.0');
  for (const route of [
    '/api/v1/cockpit/projects',
    '/api/v1/cockpit/projects/inspect',
    '/api/v1/cockpit/projects/order',
    '/api/v1/cockpit/projects/{id}',
    '/api/v1/cockpit/projects/{id}/remove',
  ]) {
    assert.ok(doc.paths[route], `OpenAPI missing path ${route}`);
  }
  for (const schema of [
    'CockpitProject',
    'CockpitProjectsAdd',
    'CockpitProjectsAddResponse',
    'CockpitProjectInspect',
    'CockpitProjectInspectResult',
    'CockpitProjectPatch',
    'CockpitProjectPatchResponse',
    'CockpitProjectsOrder',
    'CockpitProjectsOrderResponse',
    'CockpitProjectRemove',
    'CockpitProjectRemoveResponse',
  ]) {
    assert.ok(doc.components.schemas[schema], `OpenAPI missing schema ${schema}`);
  }
});

test('POST /cockpit/projects, /inspect, PATCH, PUT /order, missing-dir relink, SSE broadcast, and /setup sync work end-to-end', async t => {
  const h = await createHarness(t);
  const gitRepo = initGitRepo(join(h.root, 'alpha-repo'), 'https://ghp_tok@github.com/acme/alpha.git');
  const plainDir = join(h.root, 'plain-notes');
  mkdirSync(plainDir, { recursive: true });
  const alphaLink = join(h.root, 'alpha-link');
  symlinkSync(gitRepo, alphaLink);
  const badWorktreeChild = join(h.worktreeDir, 'nested-wt');
  mkdirSync(badWorktreeChild, { recursive: true });

  // 1. 单条无效路径（落在托管 worktreeDir 内）直接返回 400
  const singleBad = await h.req('/cockpit/projects', { paths: [badWorktreeChild] });
  assert.equal(singleBad.status, 400);
  assert.match(singleBad.body.error, /托管的 Worktree 目录/);

  // 2. /inspect 预览：不存在、托管目录拒绝、有效 Git 仓库（含脱敏 remoteLabel）
  const inspMissing = await h.req('/cockpit/projects/inspect', { path: join(h.root, 'nope') });
  assert.equal(inspMissing.status, 200);
  assert.equal(inspMissing.body.exists, false);
  assert.ok(inspMissing.body.rejectedReason);

  const inspGit = await h.req('/cockpit/projects/inspect', { path: gitRepo });
  assert.equal(inspGit.status, 200);
  assert.equal(inspGit.body.exists, true);
  assert.equal(inspGit.body.alreadyAdded, false);
  assert.equal(inspGit.body.rejectedReason, null);
  assert.equal(inspGit.body.git.isGitRepo, true);
  assert.equal(inspGit.body.git.remoteLabel, 'github.com/acme/alpha');

  // 3. 批量添加（含正常 Git、软链重复、非 Git、非法托管目录）
  const beforeSeq = h.store.snapshot().seq;
  const batch = await h.req('/cockpit/projects', { paths: [gitRepo, alphaLink, plainDir, badWorktreeChild] });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.results.map(r => r.status), ['added', 'existing', 'added', 'rejected']);
  const alphaId = batch.body.results[0].project.id;
  const plainId = batch.body.results[2].project.id;
  assert.equal(batch.body.results[0].project.remoteLabel, 'github.com/acme/alpha');
  assert.equal(batch.body.results[0].project.origin, 'cockpit');
  assert.equal(batch.body.results[2].project.isGitRepo, false);
  assert.equal(batch.body.results[2].project.pathExists, true);

  // SSE 事件已写入 events 表
  const eventsAfterAdd = h.store.listEventsAfter(beforeSeq).filter(e => e.type === 'cockpit.projects.updated');
  assert.ok(eventsAfterAdd.some(e => e.payload.action === 'added' && e.payload.projectIds.includes(alphaId)));

  // 4. PATCH 重命名 + 热改 Worktree 钩子
  const patched = await h.req(`/cockpit/projects/${alphaId}`, {
    name: '阿尔法仓库',
    worktree: { setupCommand: 'echo hi', cleanupCommand: 'echo bye' },
  }, 'PATCH');
  assert.equal(patched.status, 200);
  assert.equal(patched.body.project.name, '阿尔法仓库');
  assert.equal(patched.body.project.customName, true);
  assert.deepEqual(patched.body.project.worktree, { setupCommand: 'echo hi', cleanupCommand: 'echo bye' });

  // 5. PUT /order 持久化拖拽排序
  const ordered = await h.req('/cockpit/projects/order', { projectIds: [alphaId, plainId] }, 'PUT');
  assert.equal(ordered.status, 200);
  assert.deepEqual(ordered.body.projects.map(p => p.id), [alphaId, plainId]);

  const cockpitSnap = await h.req('/cockpit');
  assert.equal(cockpitSnap.status, 200);
  CockpitSchema.parse(cockpitSnap.body);
  assert.deepEqual(cockpitSnap.body.projects.map(p => p.id), [alphaId, plainId]);

  // 6. 工厂 GET /setup 同步展示热添加的本机项目（带 origin: 'cockpit' 与 detectedRemote），且允许 mode: 'edit' 升级补充仓库配置
  const setupView = await h.req('/setup');
  assert.equal(setupView.status, 200);
  SetupSnapshotSchema.parse(setupView.body);
  const setupAlpha = setupView.body.projects.find(p => p.id === alphaId);
  assert.ok(setupAlpha, 'cockpit project appears in factory /setup');
  assert.equal(setupAlpha.origin, 'cockpit');
  assert.equal(setupAlpha.detectedRemote, 'github.com/acme/alpha');

  const upgraded = await h.req('/setup', {
    kind: 'project',
    mode: 'edit',
    expectedId: alphaId,
    revision: setupView.body.revision,
    project: {
      id: alphaId,
      name: '阿尔法仓库',
      workspaceDir: gitRepo,
      repositoryUrl: 'https://github.com/acme/alpha',
      baseBranch: 'main',
    },
  });
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.body));
  assert.equal(upgraded.body.projects.find(p => p.id === alphaId)?.repository?.repo, 'alpha');

  // 7. 磁盘目录被删除 → pathExists: false、拒绝新建会话；PATCH 重定位到新目录 → 恢复 pathExists: true 且保留原 projectId
  rmSync(plainDir, { recursive: true, force: true });
  h.local.invalidateProjectGitCache();
  const missingView = await h.req('/cockpit');
  const missingPlain = missingView.body.projects.find(p => p.id === plainId);
  assert.equal(missingPlain.pathExists, false);

  const blockedCreate = await h.req('/work-items', {
    projectId: plainId,
    template: 'session',
    title: '失联目录不能开会话',
    goal: 'test',
    agents: { develop: 'local-claude' },
  });
  assert.equal(blockedCreate.status, 400);
  assert.match(blockedCreate.body.error, /目录不存在/);

  const relocatedDir = join(h.root, 'plain-notes-v2');
  mkdirSync(relocatedDir, { recursive: true });
  const relinked = await h.req(`/cockpit/projects/${plainId}`, { workspaceDir: relocatedDir }, 'PATCH');
  assert.equal(relinked.status, 200);
  assert.equal(relinked.body.project.id, plainId);
  assert.equal(relinked.body.project.pathExists, true);
  assert.equal(relinked.body.project.workspaceDir, resolve(relocatedDir));

  // 重定位到另一个已有项目目录报 409
  const conflict = await h.req(`/cockpit/projects/${plainId}`, { workspaceDir: gitRepo }, 'PATCH');
  assert.equal(conflict.status, 409);
});

test('POST /cockpit/projects/:id/remove enforces active-session block, dirty worktree unload/keep confirmation, history preservation, and same-path restore', async t => {
  const h = await createHarness(t);
  const repoA = initGitRepo(join(h.root, 'repo-a'));
  const repoB = initGitRepo(join(h.root, 'repo-b'));
  const added = await h.req('/cockpit/projects', { paths: [repoA, repoB] });
  assert.equal(added.status, 200);
  const idA = added.body.results[0].project.id;
  const idB = added.body.results[1].project.id;

  // 在 repoA 启动一个 Worktree 会话
  const created = await h.req('/work-items', {
    projectId: idA,
    template: 'session',
    title: 'A 里的 Worktree 会话',
    goal: '写入改动',
    workspaceMode: 'worktree',
    agents: { develop: 'local-claude' },
  });
  assert.equal(created.status, 201);
  const workItemId = created.body.id;

  // 1. 有活跃会话时：dryRun 返回 blocked，直接移除返回 409
  const dryBlocked = await h.req(`/cockpit/projects/${idA}/remove`, { dryRun: true });
  assert.equal(dryBlocked.status, 200);
  assert.equal(dryBlocked.body.blocked, true);
  assert.equal(dryBlocked.body.reason, 'active_sessions');
  assert.equal(dryBlocked.body.activeSessions[0].workItemId, workItemId);

  const hardBlocked = await h.req(`/cockpit/projects/${idA}/remove`, {});
  assert.equal(hardBlocked.status, 409);
  assert.equal(hardBlocked.body.reason, 'active_sessions');

  // 2. 启动调度器跑完一轮生成真实 Worktree，写入未提交脏文件，归档后复水 Worktree（真实还原「会话已归档但 Worktree 仍挂载且脏」场景）
  h.scheduler.start();
  const stageId = created.body.stages[0].id;
  const wtPath = await until(() => {
    const st = h.store.getStageTask(stageId);
    const snap = h.local.session(st);
    return snap.worktree && snap.canAccept ? snap.worktree : undefined;
  }, 'worktree session first round');
  writeFileSync(join(wtPath, 'dirty-feature.txt'), 'uncommitted change\n');
  const archivedA = await h.req(`/cockpit/sessions/${workItemId}/archive`, { archived: true });
  assert.equal(archivedA.status, 200);
  const rehydratedA = await h.req(`/cockpit/sessions/${workItemId}/worktree/rehydrate`, {});
  assert.equal(rehydratedA.status, 200);
  assert.equal(existsSync(join(wtPath, 'dirty-feature.txt')), true);

  // 3. 未传 worktreeAction 时返回 requiresConfirmation + dirtyWorktrees 清单
  const needConfirm = await h.req(`/cockpit/projects/${idA}/remove`, {});
  assert.equal(needConfirm.status, 200);
  assert.equal(needConfirm.body.removed, false);
  assert.equal(needConfirm.body.requiresConfirmation, true);
  assert.equal(needConfirm.body.dirtyWorktrees.length, 1);
  assert.equal(needConfirm.body.dirtyWorktrees[0].workItemId, workItemId);
  assert.equal(needConfirm.body.dirtyWorktrees[0].changeKind, 'dirty');

  // 4. 确认 worktreeAction: 'unload' → 冻结快照卸载 Worktree + 软移除项目，绝不触碰 repoA 源码
  const removedA = await h.req(`/cockpit/projects/${idA}/remove`, { worktreeAction: 'unload' });
  assert.equal(removedA.status, 200);
  assert.equal(removedA.body.removed, true);
  assert.equal(removedA.body.unloadedWorktrees, 1);
  assert.equal(existsSync(wtPath), false, 'dirty worktree directory was unloaded');
  assert.equal(existsSync(join(repoA, 'README.md')), true, 'project source directory untouched on disk');
  assert.ok(git(repoA, 'rev-parse', '--verify', `refs/agent-os/archived/${workItemId}`), 'dirty changes frozen into archived ref');

  // 隐藏期间 GET /cockpit 不再展示 repoA 及其会话，但历史 Diff 只读接口仍可访问
  const hiddenCockpit = await h.req('/cockpit');
  assert.deepEqual(hiddenCockpit.body.projects.map(p => p.id), [idB]);
  assert.deepEqual(hiddenCockpit.body.items, []);

  const histItem = await h.req(`/work-items/${workItemId}`);
  assert.equal(histItem.status, 200);
  assert.equal(histItem.body.id, workItemId);
  const histLog = await h.req(`/stages/${stageId}/session-history?attempt=${h.store.getStageTask(stageId).attempts}&beforeRound=2`);
  assert.equal(histLog.status, 200);
  const histDiff = await h.req(`/stages/${stageId}/diffs?attempt=${h.store.getStageTask(stageId).attempts}`);
  assert.equal(histDiff.status, 200);
  assert.ok(histDiff.body.current.files.some(f => f.path === 'dirty-feature.txt'), 'unloaded diff remains readable while project is hidden');

  // /inspect 识别出这是曾被隐藏的项目
  const inspHidden = await h.req('/cockpit/projects/inspect', { path: repoA });
  assert.equal(inspHidden.body.alreadyAdded, false);
  assert.equal(inspHidden.body.hiddenProjectId, idA);

  // 5. 同路径重新加回 → 复用原 projectId、置顶恢复全部历史会话
  const restored = await h.req('/cockpit/projects', { paths: [repoA] });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.results[0].status, 'restored');
  assert.equal(restored.body.results[0].project.id, idA);
  const afterRestore = await h.req('/cockpit');
  assert.equal(afterRestore.body.projects[0].id, idA);
  assert.equal(afterRestore.body.items.length, 1);
  assert.equal(afterRestore.body.items[0].workItem.id, workItemId);

  // 6. 验证 worktreeAction: 'keep' 保留磁盘 Worktree 仅软隐藏
  const createdB = await h.req('/work-items', {
    projectId: idB,
    template: 'session',
    title: 'B 里的 Worktree 会话',
    goal: 'keep test',
    workspaceMode: 'worktree',
    agents: { develop: 'local-claude' },
  });
  const wiB = createdB.body.id;
  const stageB = createdB.body.stages[0].id;
  const wtPathB = await until(() => {
    const st = h.store.getStageTask(stageB);
    const snap = h.local.session(st);
    return snap.worktree && snap.canAccept ? snap.worktree : undefined;
  }, 'repoB worktree ready');
  writeFileSync(join(wtPathB, 'keep-me.txt'), 'kept on disk\n');
  const archivedB = await h.req(`/cockpit/sessions/${wiB}/archive`, { archived: true });
  assert.equal(archivedB.status, 200);
  const rehydratedB = await h.req(`/cockpit/sessions/${wiB}/worktree/rehydrate`, {});
  assert.equal(rehydratedB.status, 200);
  assert.equal(existsSync(join(wtPathB, 'keep-me.txt')), true);

  const removedKeep = await h.req(`/cockpit/projects/${idB}/remove`, { worktreeAction: 'keep' });
  assert.equal(removedKeep.status, 200);
  assert.equal(removedKeep.body.removed, true);
  assert.equal(removedKeep.body.unloadedWorktrees, 0);
  assert.equal(existsSync(wtPathB), true, 'keep option leaves mounted worktree on disk');
  assert.equal(existsSync(join(repoB, 'README.md')), true);
});
