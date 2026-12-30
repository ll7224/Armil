import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { LocalWorktreeManager, readWorktreePrefs, resolveWorktreeSettings, worktreePrefsPath, writeWorktreePrefs } from '../src/task-center/local-worktrees.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { RetentionService } from '../src/task-center/retention.ts';
import { RoutingExecutor } from '../src/task-center/executor.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { buildOpenApiDocument, CockpitSchema, WorkItemSchema } from '../src/task-center/api-contract.ts';
import { AttachmentStore } from '../src/task-center/attachments.ts';
import { SetupService } from '../src/task-center/setup.ts';
import snapshots from '../scripts/cockpit/local-snapshots.cjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@agent-os.invalid');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'main content\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init main');
  return git(dir, 'rev-parse', 'HEAD');
}

const FAKE_CLAUDE_CMD = [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')];
const FAKE_CODEX_CMD = [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')];
const FAKE_AGY_CMD = [process.execPath, resolve('tests/fixtures/agy-acp.cjs')];

test('LocalWorktreeManager: real Git, non-Git, unborn repo, Detached HEAD, custom baseRef, and legacy flat compat', t => {
  const root = mkdtempSync(join(tmpdir(), 'wt01-manager-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const repoDir = join(root, 'repo-a');
  const mainSha = initRepo(repoDir);
  git(repoDir, 'checkout', '-b', 'feat/alpha');
  writeFileSync(join(repoDir, 'alpha.txt'), 'from alpha\n');
  git(repoDir, 'add', 'alpha.txt');
  git(repoDir, 'commit', '-m', 'alpha commit');
  const alphaSha = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'checkout', 'main');
  // 模拟主仓库里既有旧版 agent-os/<uuid> 分支，又有未提交脏改动
  git(repoDir, 'branch', 'agent-os/legacy-noise', mainSha);
  writeFileSync(join(repoDir, 'dirty-main.txt'), 'uncommitted in main\n');

  const nonGitDir = join(root, 'notes-plain');
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(nonGitDir, 'todo.md'), '# Notes\n');

  const unbornDir = join(root, 'repo-unborn');
  mkdirSync(unbornDir, { recursive: true });
  git(unbornDir, 'init', '-b', 'main');

  const worktreeDir = join(root, 'managed-worktrees');
  const mgr = new LocalWorktreeManager(worktreeDir);

  // 1. 项目 Git 探测：非 Git、unborn、多分支 Git（自动过滤非当前 agent-os/* 噪音分支）
  assert.equal(mgr.isGitRepository(nonGitDir), false);
  assert.deepEqual(mgr.inspectProjectGit(nonGitDir), { pathExists: true, isGitRepo: false, branches: [] });

  const unbornInfo = mgr.inspectProjectGit(unbornDir);
  assert.equal(unbornInfo.isGitRepo, true);
  assert.equal(unbornInfo.headSha, undefined);

  const repoInfo = mgr.inspectProjectGit(repoDir);
  assert.equal(repoInfo.isGitRepo, true);
  assert.equal(repoInfo.currentBranch, 'main');
  assert.equal(repoInfo.headSha, mainSha);
  assert.equal(repoInfo.branches[0], 'main');
  assert.ok(repoInfo.branches.includes('feat/alpha'));
  assert.equal(repoInfo.branches.includes('agent-os/legacy-noise'), false);

  // 2. validateBaseRef 合法与拒绝路径
  assert.equal(mgr.validateBaseRef(repoDir, 'feat/alpha'), alphaSha);
  assert.throws(() => mgr.validateBaseRef(repoDir, '--exec=evil'), /格式无效/);
  assert.throws(() => mgr.validateBaseRef(repoDir, 'main..feat/alpha'), /格式无效/);
  assert.throws(() => mgr.validateBaseRef(repoDir, 'no-such-branch'), /找不到基准分支/);

  // 3. 非 Git 目录：Local 正常，Worktree 拒绝，removeWorktree 永不碰目录
  const plainProject = { id: 'notes', name: 'Notes', workspaceDir: nonGitDir };
  const plainItem = { id: 'item-plain', projectId: 'notes', template: 'session', workspaceMode: 'local' };
  const preparedPlain = mgr.prepareForRun({ workItem: plainItem, project: plainProject });
  assert.equal(preparedPlain.workspaceMode, 'local');
  assert.equal(preparedPlain.isGitRepo, false);
  assert.equal(preparedPlain.worktree, realpathSync(nonGitDir));
  assert.equal(preparedPlain.base, undefined);
  assert.equal(mgr.inspectDeleteWorktree(plainItem, plainProject, preparedPlain, false), undefined);
  assert.deepEqual(mgr.removeWorktree(plainItem, plainProject, preparedPlain), { worktreeRemoved: false, branchRemoved: false });
  assert.ok(existsSync(join(nonGitDir, 'todo.md')), 'non-Git Local project directory untouched');

  assert.throws(() => mgr.prepareForRun({
    workItem: { id: 'item-plain-wt', projectId: 'notes', template: 'session', workspaceMode: 'worktree' },
    project: plainProject,
  }), /不是 Git 仓库/);

  // 4. Unborn Git 目录：Local 正常，Worktree 给出明确提示
  const unbornProject = { id: 'unborn', name: 'Unborn', workspaceDir: unbornDir };
  const preparedUnborn = mgr.prepareForRun({
    workItem: { id: 'item-unborn-local', projectId: 'unborn', template: 'session', workspaceMode: 'local' },
    project: unbornProject,
  });
  assert.equal(preparedUnborn.workspaceMode, 'local');
  assert.equal(preparedUnborn.isGitRepo, true);
  assert.equal(preparedUnborn.base, undefined);
  assert.throws(() => mgr.prepareForRun({
    workItem: { id: 'item-unborn-wt', projectId: 'unborn', template: 'session', workspaceMode: 'worktree' },
    project: unbornProject,
  }), /还没有任何提交/);

  // 5. Worktree 默认从主仓库当前 HEAD 建 Detached HEAD（按项目分层、不建 agent-os/* 分支、不带入主仓库脏改动）
  const gitProject = { id: 'proj-a', name: 'Proj A', workspaceDir: repoDir };
  const wtItem = { id: 'item-wt-1', projectId: 'proj-a', template: 'session', workspaceMode: 'worktree' };
  const branchesBefore = git(repoDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads');
  const preparedWt = mgr.prepareForRun({ workItem: wtItem, project: gitProject });
  assert.equal(preparedWt.workspaceMode, 'worktree');
  assert.equal(preparedWt.worktreeState, 'mounted');
  assert.equal(preparedWt.branch, undefined);
  assert.equal(preparedWt.base, mainSha);
  assert.equal(preparedWt.worktree, join(realpathSync(worktreeDir), 'proj-a', 'item-wt-1'));
  assert.equal(git(preparedWt.worktree, 'branch', '--show-current'), '', 'Detached HEAD has no local branch');
  assert.equal(git(repoDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), branchesBefore, 'no new branch polluted main repo');
  assert.equal(existsSync(join(preparedWt.worktree, 'dirty-main.txt')), false, 'main repo dirty file not copied');

  // Detached HEAD 预检：干净 → 脏 → 独立提交（未合并）
  const cleanInfo = mgr.inspectDeleteWorktree(wtItem, gitProject, preparedWt, false);
  assert.equal(cleanInfo.exists, true);
  assert.equal(cleanInfo.branch, undefined);
  assert.equal(cleanInfo.dirty, false);
  assert.equal(cleanInfo.unmergedCommits, 0);
  assert.equal(cleanInfo.defaultRemove, true);

  writeFileSync(join(preparedWt.worktree, 'draft.txt'), 'hello\n');
  const dirtyInfo = mgr.inspectDeleteWorktree(wtItem, gitProject, preparedWt, false);
  assert.equal(dirtyInfo.dirty, true);
  assert.equal(dirtyInfo.dirtyFiles, 1);
  assert.equal(dirtyInfo.defaultRemove, false);

  git(preparedWt.worktree, 'add', 'draft.txt');
  git(preparedWt.worktree, 'commit', '-m', 'detached work');
  const unmergedInfo = mgr.inspectDeleteWorktree(wtItem, gitProject, preparedWt, false);
  assert.equal(unmergedInfo.dirty, false);
  assert.equal(unmergedInfo.unmergedCommits, 1, 'Detached HEAD commit counted as unmerged');
  assert.equal(unmergedInfo.defaultRemove, false);

  // 续接核验与清理（连带清除空项目分层目录）
  assert.doesNotThrow(() => mgr.assertMountedWorktree(preparedWt, repoDir));
  const removed = mgr.removeWorktree(wtItem, gitProject, preparedWt);
  assert.deepEqual(removed, { worktreeRemoved: true, branchRemoved: false });
  assert.equal(existsSync(preparedWt.worktree), false);
  assert.equal(existsSync(join(worktreeDir, 'proj-a')), false, 'empty project dir pruned');

  // 6. 指定自定义基准分支 feat/alpha
  const alphaItem = { id: 'item-wt-alpha', projectId: 'proj-a', template: 'session', workspaceMode: 'worktree', workspaceBaseRef: 'feat/alpha' };
  const preparedAlpha = mgr.prepareForRun({ workItem: alphaItem, project: gitProject });
  assert.equal(preparedAlpha.base, alphaSha);
  assert.equal(existsSync(join(preparedAlpha.worktree, 'alpha.txt')), true);
  mgr.removeWorktree(alphaItem, gitProject, preparedAlpha);

  // 7. 存量平铺目录 `<worktreeDir>/<id>` + 旧版 `agent-os/<id>` 分支向后兼容
  const legacyId = 'legacy-item-1';
  const legacyPath = join(realpathSync(worktreeDir), legacyId);
  git(repoDir, 'worktree', 'add', '-b', `agent-os/${legacyId}`, legacyPath, mainSha);
  const legacyRecord = { worktree: realpathSync(legacyPath), branch: `agent-os/${legacyId}`, base: mainSha };
  const legacyItem = { id: legacyId, projectId: 'proj-a', template: 'session' }; // workspaceMode: undefined (NULL)
  assert.equal(mgr.resolveEffectiveMode(legacyItem), 'worktree');
  const resumedLegacy = mgr.prepareForRun({ workItem: legacyItem, project: gitProject, previous: legacyRecord });
  assert.equal(resumedLegacy.worktree, realpathSync(legacyPath));
  assert.equal(resumedLegacy.branch, `agent-os/${legacyId}`);
  const legacyRemoved = mgr.removeWorktree(legacyItem, gitProject, legacyRecord);
  assert.deepEqual(legacyRemoved, { worktreeRemoved: true, branchRemoved: true });
  assert.equal(existsSync(legacyPath), false);
});

test('WT-01 HTTP + DB v56 + LocalStageExecutor: Local (Git & non-Git) and Detached HEAD Worktree end-to-end', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt01-e2e-'));
  const gitRepo = join(root, 'repo');
  const mainSha = initRepo(gitRepo);
  git(gitRepo, 'checkout', '-b', 'feat/custom');
  writeFileSync(join(gitRepo, 'custom.txt'), 'custom branch\n');
  git(gitRepo, 'add', 'custom.txt');
  git(gitRepo, 'commit', '-m', 'custom commit');
  const customSha = git(gitRepo, 'rev-parse', 'HEAD');
  git(gitRepo, 'checkout', 'main');

  const nonGitDir = join(root, 'plain');
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(nonGitDir, 'doc.txt'), 'plain doc\n');

  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const claudeHome = join(root, 'claude-home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  const fakeCmd = FAKE_CLAUDE_CMD;

  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const runServer = async (projectDir, projectId) => {
    const subData = join(dataDir, projectId);
    const subWt = join(worktreeDir, projectId);
    mkdirSync(subData, { recursive: true });
    mkdirSync(subWt, { recursive: true });
    const config = parseTaskCenterConfig({
      dataDir: subData,
      executor: 'local',
      local: { projectId, worktreeDir: subWt, claudeCommand: fakeCmd },
      projects: [{ id: projectId, name: projectId, workspaceDir: projectDir, maxConcurrency: 4 }],
      agents: [{ id: 'claude', role: '研发', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', maxConcurrency: 4, projects: [projectId] }],
      concurrency: { global: 4 },
      pollIntervalMs: 50,
    });
    const { db } = openDatabase(join(subData, 'task-center.db'));
    assert.equal(LATEST_SCHEMA_VERSION >= 56, true);
    const store = new TaskStore(db);
    const tokens = new AdminTokenStore(db);
    const token = tokens.issue();
    const attachments = new AttachmentStore(subData);
    const local = new LocalStageExecutor({ dataDir: subData, worktreeDir: subWt, command: fakeCmd, env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, COCKPIT_FIXTURE_DELAY_MS: '20' } });
    const scheduler = new TaskScheduler(store, new RoutingExecutor({ cli: local }), config.projects, {
      owner: `test-${projectId}`,
      agents: new AgentRegistry(config.agents, config.projects, [], {}, true),
      engineUnavailable: () => undefined,
      leaseMs: 30_000,
      pollIntervalMs: 50,
      globalConcurrency: 4,
    });
    const server = createTaskCenterServer({
      store, tokens, projects: config.projects, attachments,
      cockpit: { executor: local, projectId, agents: config.agents },
      controls: scheduler,
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const req = async (method, path, body) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json() };
    };
    const until = async (fn, timeoutMs = 8000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const val = await fn();
        if (val) return val;
        await new Promise(resolve => setTimeout(resolve, 35));
      }
      throw new Error('timed out');
    };
    cleanups.push(async () => {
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
    });
    scheduler.start();
    return { req, until, store, local, subWt };
  };

  // Part A: Git 项目（默认 Local、Detached HEAD Worktree + 自定义基准分支、并发计数与删除安全）
  const gitSrv = await runServer(gitRepo, 'p-git');

  // 非 session 模板传 workspaceMode 拒绝 400
  const badTpl = await gitSrv.req('POST', '/work-items', { projectId: 'p-git', template: 'development', title: 't', goal: 'g', workspaceMode: 'local' });
  assert.equal(badTpl.status, 400);

  // Local 模式传 workspaceBaseRef 拒绝 400
  const badBaseOnLocal = await gitSrv.req('POST', '/work-items', {
    projectId: 'p-git', template: 'session', title: 't', goal: 'g', agents: { develop: 'claude' }, workspaceMode: 'local', workspaceBaseRef: 'main',
  });
  assert.equal(badBaseOnLocal.status, 400);

  // 缺省 workspaceMode 自动落为 local，直接在主仓库运行且可计算 Diff
  const localCreated = await gitSrv.req('POST', '/work-items', {
    projectId: 'p-git', template: 'session', title: '本地会话', goal: '请改文件', agents: { develop: 'claude' },
  });
  assert.equal(localCreated.status, 201);
  WorkItemSchema.parse(localCreated.body);
  assert.equal(localCreated.body.workspaceMode, 'local');

  const localView = await gitSrv.until(async () => {
    const snap = await gitSrv.req('GET', '/cockpit');
    CockpitSchema.parse(snap.body);
    const found = snap.body.items.find(i => i.workItem.id === localCreated.body.id);
    return found?.session.state === 'review' ? { snap: snap.body, item: found } : undefined;
  });
  assert.equal(localView.item.session.worktree, realpathSync(gitRepo));
  assert.equal(localView.item.session.workspace.mode, 'local');
  assert.equal(localView.item.session.workspace.isGitRepo, true);
  assert.equal(localView.snap.project.isGitRepo, true);
  assert.equal(localView.snap.project.currentBranch, 'main');
  assert.equal(localView.snap.project.activeLocalCount, 1);
  assert.equal(localView.snap.project.worktreeCount, 0);
  const localDiff = await gitSrv.req('GET', `/stages/${localView.item.stage.id}/diffs?attempt=1`);
  assert.equal(localDiff.status, 200);
  assert.ok(localDiff.body.current.files.some(f => f.path === 'changed.txt'));

  // Local 会话删除预检不暴露可删 worktree，删除绝不碰主仓库
  const localDelPrev = await gitSrv.req('GET', `/cockpit/sessions/${localCreated.body.id}/delete-preview`);
  assert.equal(localDelPrev.status, 200);
  assert.equal(localDelPrev.body.worktree, undefined);
  const localDel = await gitSrv.req('POST', `/cockpit/sessions/${localCreated.body.id}/delete`, { removeWorktree: true });
  assert.equal(localDel.status, 200);
  assert.deepEqual(localDel.body, { deleted: true, workItemId: localCreated.body.id, worktreeRemoved: false, branchRemoved: false });
  assert.ok(existsSync(join(gitRepo, 'README.md')), 'main repo preserved after deleting Local session');

  // Worktree 模式 + 自定义基准分支 feat/custom：按项目分层目录、Detached HEAD、零新本地分支
  const wtCreated = await gitSrv.req('POST', '/work-items', {
    projectId: 'p-git', template: 'session', title: '独立Worktree', goal: '查看代码', agents: { develop: 'claude' },
    workspaceMode: 'worktree', workspaceBaseRef: 'feat/custom',
  });
  assert.equal(wtCreated.status, 201);
  assert.equal(wtCreated.body.workspaceMode, 'worktree');
  assert.equal(wtCreated.body.workspaceBaseRef, 'feat/custom');

  const wtView = await gitSrv.until(async () => {
    const snap = await gitSrv.req('GET', '/cockpit');
    CockpitSchema.parse(snap.body);
    const found = snap.body.items.find(i => i.workItem.id === wtCreated.body.id);
    return found?.session.state === 'review' ? { snap: snap.body, item: found } : undefined;
  });
  assert.equal(wtView.item.session.worktree, join(realpathSync(gitSrv.subWt), 'p-git', wtCreated.body.id));
  assert.equal(wtView.item.session.branch, undefined);
  assert.equal(wtView.item.session.workspace.mode, 'worktree');
  assert.equal(wtView.item.session.workspace.state, 'mounted');
  assert.equal(wtView.item.session.workspace.baseRef, 'feat/custom');
  assert.equal(git(wtView.item.session.worktree, 'rev-parse', 'HEAD'), customSha);
  assert.equal(git(wtView.item.session.worktree, 'branch', '--show-current'), '');
  assert.equal(wtView.snap.project.worktreeCount, 1);

  // Part B: 非 Git 本地项目：禁止 Worktree，允许 Local 完整跑通且 Diff 优雅降级
  const plainSrv = await runServer(nonGitDir, 'p-plain');
  const plainSnap = await plainSrv.req('GET', '/cockpit');
  CockpitSchema.parse(plainSnap.body);
  assert.equal(plainSnap.body.project.isGitRepo, false);
  assert.deepEqual(plainSnap.body.project.branches, []);

  const plainWtReject = await plainSrv.req('POST', '/work-items', {
    projectId: 'p-plain', template: 'session', title: '拒绝WT', goal: '测试', agents: { develop: 'claude' }, workspaceMode: 'worktree',
  });
  assert.equal(plainWtReject.status, 400);
  assert.match(plainWtReject.body.error, /不是 Git 仓库/);

  const plainLocal = await plainSrv.req('POST', '/work-items', {
    projectId: 'p-plain', template: 'session', title: '非Git对话', goal: '读文档', agents: { develop: 'claude' }, workspaceMode: 'local',
  });
  assert.equal(plainLocal.status, 201);
  const plainView = await plainSrv.until(async () => {
    const snap = await plainSrv.req('GET', '/cockpit');
    CockpitSchema.parse(snap.body);
    const found = snap.body.items.find(i => i.workItem.id === plainLocal.body.id);
    return found?.session.state === 'review' ? found : undefined;
  });
  assert.equal(plainView.session.workspace.mode, 'local');
  assert.equal(plainView.session.workspace.isGitRepo, false);
  assert.equal(plainView.session.rounds[0].diff, undefined);
  const plainDiff = await plainSrv.req('GET', `/stages/${plainView.stage.id}/diffs?attempt=1`);
  assert.equal(plainDiff.status, 200);
  assert.match(plainDiff.body.reason, /不是 Git 仓库/);
});

test('WT-02 LocalWorktreeManager: snapshot unload, exact rehydrate (modify/add/delete/binary/ignored), userBranch preservation, and ref cleanup', t => {
  const root = mkdtempSync(join(tmpdir(), 'wt02-manager-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const repoDir = join(root, 'repo');
  initRepo(repoDir);
  mkdirSync(join(repoDir, 'sub'), { recursive: true });
  writeFileSync(join(repoDir, '.gitignore'), '*.ignored\n');
  writeFileSync(join(repoDir, 'delete-me.txt'), 'bye\n');
  writeFileSync(join(repoDir, 'sub', 'remove-nested.txt'), 'nested bye\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'add base fixtures');

  const worktreeDir = join(root, 'worktrees');
  const controlDir = join(root, 'control');
  const mgr = new LocalWorktreeManager(worktreeDir);
  const project = { id: 'proj-b', name: 'Proj B', workspaceDir: repoDir, baseRef: 'main' };

  // 1. 含未提交修改/新增/删除/二进制/忽略文件 + 未合并提交的 Worktree：卸载冻结 → 原路径精确复水
  const item = { id: 'wt02-item-1', projectId: 'proj-b', template: 'session', workspaceMode: 'worktree' };
  const prepared = mgr.prepareForRun({ workItem: item, project });
  const wtPath = prepared.worktree;

  // 先做一笔未合并提交
  writeFileSync(join(wtPath, 'committed.txt'), 'committed work\n');
  git(wtPath, 'add', 'committed.txt');
  git(wtPath, 'commit', '-m', 'unmerged commit');
  const headBefore = git(wtPath, 'rev-parse', 'HEAD');

  // 再叠加未提交修改、删除、嵌套删除、新增、嵌套新增、二进制、与忽略文件
  writeFileSync(join(wtPath, 'README.md'), 'modified readme\n');
  unlinkSync(join(wtPath, 'delete-me.txt'));
  unlinkSync(join(wtPath, 'sub', 'remove-nested.txt'));
  writeFileSync(join(wtPath, 'added.txt'), 'brand new\n');
  mkdirSync(join(wtPath, 'nested', 'deep'), { recursive: true });
  writeFileSync(join(wtPath, 'nested', 'deep', 'file.txt'), 'deep text\n');
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  writeFileSync(join(wtPath, 'pic.png'), pngBytes);
  writeFileSync(join(wtPath, 'cache.ignored'), 'ignored content\n');
  const statusBefore = git(wtPath, 'status', '--porcelain');

  // 外部终端占用：自动触发跳过保留目录；手动触发抛出错误
  const skipped = mgr.unloadWorktree({ workItem: item, project, record: prepared, controlDir, reason: 'archive', externalProcess: true, strictExternal: false });
  assert.equal(skipped.unloaded, false);
  assert.match(skipped.skippedReason, /外部终端/);
  assert.equal(existsSync(wtPath), true);
  assert.throws(() => mgr.unloadWorktree({ workItem: item, project, record: prepared, controlDir, reason: 'manual', externalProcess: true, strictExternal: true }), /外部终端/);

  // 正式卸载
  const unloaded = mgr.unloadWorktree({ workItem: item, project, record: prepared, controlDir, reason: 'archive', externalProcess: false });
  assert.equal(unloaded.unloaded, true);
  assert.equal(unloaded.snapshotSaved, true);
  assert.equal(unloaded.archiveRef, `refs/agent-os/archived/${item.id}`);
  assert.equal(unloaded.archiveHead, headBefore);
  assert.equal(unloaded.archiveDirty, true);
  assert.equal(unloaded.archiveUnmergedCommits, 1);
  assert.equal(existsSync(wtPath), false, 'worktree directory removed');
  assert.ok(git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${item.id}`), 'archived snapshot ref written');

  // 删除预检：已卸载含未合入快照返回明确预警
  const snapPreview = mgr.inspectArchivedSnapshot(item, project, unloaded.nextRecord);
  assert.ok(snapPreview);
  assert.equal(snapPreview.ref, `refs/agent-os/archived/${item.id}`);
  assert.equal(snapPreview.dirty, true);
  assert.equal(snapPreview.unmergedCommits, 1);
  assert.equal(snapPreview.hasChanges, true);

  // 再次卸载幂等
  const idempotent = mgr.unloadWorktree({ workItem: item, project, record: unloaded.nextRecord, controlDir, reason: 'archive', externalProcess: false });
  assert.equal(idempotent.alreadyUnloaded, true);

  // 原路径无损复水
  const rehydrated = mgr.rehydrateWorktree({ workItem: item, project, record: unloaded.nextRecord, controlDir });
  assert.equal(rehydrated.rehydrated, true);
  assert.equal(rehydrated.restoredDirty, true);
  assert.equal(rehydrated.worktree, wtPath, 'rehydrated at exact original deterministic path');
  assert.equal(git(wtPath, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(git(wtPath, 'status', '--porcelain'), statusBefore, 'git status matches pre-unload with real index aligned to HEAD');
  assert.equal(readFileSync(join(wtPath, 'README.md'), 'utf8'), 'modified readme\n');
  assert.equal(existsSync(join(wtPath, 'delete-me.txt')), false);
  assert.equal(existsSync(join(wtPath, 'sub', 'remove-nested.txt')), false);
  assert.equal(readFileSync(join(wtPath, 'added.txt'), 'utf8'), 'brand new\n');
  assert.equal(readFileSync(join(wtPath, 'nested', 'deep', 'file.txt'), 'utf8'), 'deep text\n');
  assert.deepEqual(readFileSync(join(wtPath, 'pic.png')), pngBytes);
  assert.equal(existsSync(join(wtPath, 'cache.ignored')), false, 'gitignored file excluded from snapshot');
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${item.id}`), 'consumed archive ref removed after rehydrate');

  // 2. 零改动会话卸载不残留 refs/agent-os/archived/<id>
  const cleanItem = { id: 'wt02-clean', projectId: 'proj-b', template: 'session', workspaceMode: 'worktree' };
  const cleanPrepared = mgr.prepareForRun({ workItem: cleanItem, project });
  const cleanUnloaded = mgr.unloadWorktree({ workItem: cleanItem, project, record: cleanPrepared, controlDir, reason: 'archive', externalProcess: false });
  assert.equal(cleanUnloaded.unloaded, true);
  assert.equal(cleanUnloaded.snapshotSaved, false);
  assert.equal(existsSync(cleanPrepared.worktree), false);
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${cleanItem.id}`));
  assert.equal(mgr.inspectArchivedSnapshot(cleanItem, project, cleanUnloaded.nextRecord), undefined);

  // 3. 用户显式创建的 userBranch 在卸载时严格保留，复水时直接检回该分支
  const branchItem = { id: 'wt02-user-branch', projectId: 'proj-b', template: 'session', workspaceMode: 'worktree' };
  const branchPrepared = mgr.prepareForRun({ workItem: branchItem, project });
  git(branchPrepared.worktree, 'switch', '-c', 'feat/keep-me');
  writeFileSync(join(branchPrepared.worktree, 'feat.txt'), 'feature\n');
  git(branchPrepared.worktree, 'add', 'feat.txt');
  git(branchPrepared.worktree, 'commit', '-m', 'user branch commit');
  const branchRecord = { ...branchPrepared, branch: 'feat/keep-me', userBranch: 'feat/keep-me' };
  const branchUnloaded = mgr.unloadWorktree({ workItem: branchItem, project, record: branchRecord, controlDir, reason: 'accept', externalProcess: false });
  assert.equal(branchUnloaded.unloaded, true);
  assert.equal(branchUnloaded.branchRemoved, false);
  assert.ok(git(repoDir, 'rev-parse', '--verify', 'refs/heads/feat/keep-me'), 'userBranch strictly preserved on unload');
  const branchRehydrated = mgr.rehydrateWorktree({ workItem: branchItem, project, record: branchUnloaded.nextRecord, controlDir });
  assert.equal(branchRehydrated.branch, 'feat/keep-me');
  assert.equal(git(branchRehydrated.worktree, 'branch', '--show-current'), 'feat/keep-me');
  mgr.removeWorktree(branchItem, project, branchRehydrated.nextRecord);
  assert.ok(git(repoDir, 'rev-parse', '--verify', 'refs/heads/feat/keep-me'), 'removeWorktree never deletes userBranch');

  // 4. cleanupSessionRefs 精准清理 archived/<id> 与该阶段所有 attempts 的 snapshots/<stageId>-a*/*，不误删其他阶段引用
  const head = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'update-ref', `refs/agent-os/archived/${item.id}`, head);
  git(repoDir, 'update-ref', 'refs/agent-os/snapshots/stage-x-a1/initial', head);
  git(repoDir, 'update-ref', 'refs/agent-os/snapshots/stage-x-a1/round-1', head);
  git(repoDir, 'update-ref', 'refs/agent-os/snapshots/stage-x-a2/initial', head);
  git(repoDir, 'update-ref', 'refs/agent-os/snapshots/stage-other-a1/initial', head);
  const cleanedRefs = mgr.cleanupSessionRefs(repoDir, item.id, 'stage-x');
  assert.deepEqual(cleanedRefs, { archiveRefRemoved: true, snapshotRefsRemoved: 3 });
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${item.id}`));
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', 'refs/agent-os/snapshots/stage-x-a1/round-1'));
  assert.ok(git(repoDir, 'rev-parse', '--verify', 'refs/agent-os/snapshots/stage-other-a1/initial'), 'unrelated stage refs preserved');
  mgr.removeWorktree(item, project, rehydrated.nextRecord);
});

test('WT-02 HTTP + 3-Engine E2E: archive/accept unload, unloaded diff/files/image, rehydrate & 3-engine resume (Claude/Codex/agy), ref cleanup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt02-e2e-'));
  const repoDir = join(root, 'repo');
  initRepo(repoDir);
  writeFileSync(join(repoDir, 'remove-me.txt'), 'to delete\n');
  git(repoDir, 'add', 'remove-me.txt');
  git(repoDir, 'commit', '-m', 'add removable file');

  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const homeDir = join(root, 'home');
  const claudeHome = join(homeDir, '.claude');
  const codexHome = join(homeDir, '.codex');
  for (const d of [dataDir, worktreeDir, homeDir, claudeHome, codexHome]) mkdirSync(d, { recursive: true });

  const config = parseTaskCenterConfig({
    dataDir,
    executor: 'local',
    local: { projectId: 'p-wt02', worktreeDir, claudeCommand: FAKE_CLAUDE_CMD, codexCommand: FAKE_CODEX_CMD, agyCommand: FAKE_AGY_CMD },
    projects: [{ id: 'p-wt02', name: 'WT02', workspaceDir: repoDir, baseRef: 'main', maxConcurrency: 4 }],
    agents: [
      { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', maxConcurrency: 4, projects: ['p-wt02'] },
      { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', maxConcurrency: 4, projects: ['p-wt02'] },
      { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', maxConcurrency: 4, projects: ['p-wt02'] },
    ],
    concurrency: { global: 4 },
    pollIntervalMs: 50,
  });
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const attachments = new AttachmentStore(dataDir);
  const local = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: FAKE_CLAUDE_CMD,
    codexCommand: FAKE_CODEX_CMD,
    agyCommand: FAKE_AGY_CMD,
    env: { ...process.env, HOME: homeDir, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome, GEMINI_API_KEY: 'fake-key', COCKPIT_FIXTURE_DELAY_MS: '20' },
  });
  const scheduler = new TaskScheduler(store, local, config.projects, {
    owner: 'wt02-core',
    agents: new AgentRegistry(config.agents, config.projects, [], { GEMINI_API_KEY: 'fake-key' }, true),
    engineUnavailable: () => undefined,
    leaseMs: 30_000,
    pollIntervalMs: 40,
    globalConcurrency: 4,
  });
  const server = createTaskCenterServer({
    store, tokens, projects: config.projects, attachments,
    controls: scheduler,
    liveInput: local,
    cockpit: { executor: local, projectId: 'p-wt02', agents: config.agents },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const req = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  const until = async (fn, timeoutMs = 15_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise(r => setTimeout(r, 35));
    }
    throw new Error('timed out waiting for WT-02 E2E state');
  };
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) {
      for (const stage of store.listStageTasks(item.id)) {
        await local.ensureStopped(stage).catch(() => {});
      }
    }
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  scheduler.start();

  // 1. Claude Worktree：制造未合并提交 + 未提交修改/新增/删除/图片 → 归档自动快照卸载 → 主仓库直读 Diff/文件/图片 → 取消归档自动复水续接 → 手动卸载/复水 → 验收自动卸载 → 删除清 refs
  const claudeItem = await req('POST', '/work-items', {
    projectId: 'p-wt02', template: 'session', title: 'Claude卸载复水', goal: '请改文件', agents: { develop: 'claude' }, workspaceMode: 'worktree',
  });
  assert.equal(claudeItem.status, 201);
  const claudeId = claudeItem.body.id;
  const claudeStageId = claudeItem.body.stages[0].id;
  const claudeLive = await until(async () => {
    const snap = await req('GET', '/cockpit');
    const found = snap.body.items.find(i => i.workItem.id === claudeId);
    return found?.session.state === 'review' ? found : undefined;
  });
  const claudeWt = claudeLive.session.worktree;
  const claudeSid = claudeLive.session.sessionId;
  assert.ok(claudeWt && existsSync(claudeWt));

  writeFileSync(join(claudeWt, 'committed.txt'), 'unmerged commit\n');
  git(claudeWt, 'add', 'committed.txt');
  git(claudeWt, 'commit', '-m', 'claude unmerged');
  writeFileSync(join(claudeWt, 'README.md'), 'edited by test\n');
  unlinkSync(join(claudeWt, 'remove-me.txt'));
  mkdirSync(join(claudeWt, 'docs'), { recursive: true });
  writeFileSync(join(claudeWt, 'docs', 'note.md'), '# Unloaded preview\n');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  writeFileSync(join(claudeWt, 'shot.png'), png);
  const claudeStatusBefore = git(claudeWt, 'status', '--porcelain');

  // 归档自动存快照并释放磁盘目录
  const arch = await req('POST', `/cockpit/sessions/${claudeId}/archive`, { archived: true });
  assert.equal(arch.status, 200);
  assert.equal(arch.body.worktreeUnloaded, true);
  assert.equal(arch.body.snapshotSaved, true);
  assert.equal(existsSync(claudeWt), false, 'worktree directory removed on archive');
  assert.ok(git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${claudeId}`), 'archive ref created');

  // 卸载后：/cockpit 标记 unloaded、可续接、worktreeCount=0
  const snapAfterArch = await req('GET', '/cockpit');
  CockpitSchema.parse(snapAfterArch.body);
  const archView = snapAfterArch.body.items.find(i => i.workItem.id === claudeId);
  assert.equal(archView.session.workspace.state, 'unloaded');
  assert.equal(archView.session.workspace.hasArchivedSnapshot, true);
  assert.equal(archView.session.resume.available, true);
  assert.equal(snapAfterArch.body.project.worktreeCount, 0);

  // 卸载后主仓库直读累计 Diff、单轮 Diff、目录、文本与图片原始字节
  const totalDiff = await req('GET', `/stages/${claudeStageId}/diffs?attempt=1`);
  assert.equal(totalDiff.status, 200);
  assert.equal(totalDiff.body.current.fromArchive, true);
  assert.ok(totalDiff.body.current.files.some(f => f.path === 'docs/note.md'));
  assert.ok(totalDiff.body.current.files.some(f => f.path === 'remove-me.txt' && f.status === 'D'));
  const roundDiff = await req('GET', `/stages/${claudeStageId}/diffs?attempt=1&round=1`);
  assert.equal(roundDiff.status, 200);
  assert.equal(roundDiff.body.current.fromArchive, true);
  assert.ok(roundDiff.body.current.files.some(f => f.path === 'changed.txt'));

  const dirList = await req('GET', `/stages/${claudeStageId}/files?attempt=1&path=.`);
  assert.equal(dirList.status, 200);
  assert.equal(dirList.body.kind, 'directory');
  assert.ok(dirList.body.entries.some(e => e.name === 'docs' && e.type === 'directory'));
  const textPreview = await req('GET', `/stages/${claudeStageId}/files?attempt=1&path=docs/note.md`);
  assert.equal(textPreview.status, 200);
  assert.equal(textPreview.body.kind, 'text');
  assert.equal(textPreview.body.content, '# Unloaded preview\n');
  const rawImg = await fetch(`http://127.0.0.1:${port}/api/v1/stages/${claudeStageId}/files/raw?attempt=1&path=shot.png`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(rawImg.status, 200);
  assert.equal(rawImg.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await rawImg.arrayBuffer()), png);
  assert.equal((await req('GET', `/stages/${claudeStageId}/files?attempt=1&path=../../etc/passwd`)).status, 400);

  // 删除预检：已卸载但含未合入归档快照 → 返回 archivedSnapshot 预警
  const prevUnloaded = await req('GET', `/cockpit/sessions/${claudeId}/delete-preview`);
  assert.equal(prevUnloaded.status, 200);
  assert.equal(prevUnloaded.body.worktree, undefined);
  assert.equal(prevUnloaded.body.archivedSnapshot.hasChanges, true);
  assert.equal(prevUnloaded.body.archivedSnapshot.dirty, true);
  assert.equal(prevUnloaded.body.archivedSnapshot.unmergedCommits, 1);

  // 取消归档并续接：自动原路径复水并接回同一 Claude sessionId
  assert.equal((await req('POST', `/cockpit/sessions/${claudeId}/archive`, { archived: false })).status, 200);
  const resumedClaude = await req('POST', `/work-items/${claudeId}/resume`, { stageId: claudeStageId, attempt: 1 });
  assert.equal(resumedClaude.status, 200);
  const claudeAttempt2 = await until(async () => {
    const snap = await req('GET', '/cockpit');
    const found = snap.body.items.find(i => i.workItem.id === claudeId);
    return found?.stage.attempts === 2 && found.stage.status === 'claimed' && found.session.workspace?.state === 'mounted' ? found : undefined;
  });
  assert.equal(claudeAttempt2.session.worktree, claudeWt, 'exact original worktree path restored on resume');
  assert.equal(claudeAttempt2.session.sessionId, claudeSid, 'Claude resumed same sessionId');
  assert.equal(git(claudeWt, 'status', '--porcelain'), claudeStatusBefore);
  assert.equal(readFileSync(join(claudeWt, 'docs', 'note.md'), 'utf8'), '# Unloaded preview\n');
  assert.equal(existsSync(join(claudeWt, 'remove-me.txt')), false);

  // 发一轮追问验证续接的 Claude 真正存活并完成
  assert.equal((await req('POST', `/stages/${claudeStageId}/input`, { body: '续接后的确认' })).status, 202);
  await until(async () => {
    const snap = await req('GET', '/cockpit');
    const found = snap.body.items.find(i => i.workItem.id === claudeId);
    return found?.session.rounds.length >= 2 && found.session.canAccept ? found : undefined;
  });

  // 手动卸载（停掉空闲活跃进程并收敛到 needs_attention）→ 手动复水
  const manualUnload = await req('POST', `/cockpit/sessions/${claudeId}/worktree/unload`);
  assert.equal(manualUnload.status, 200);
  assert.equal(manualUnload.body.unloaded, true);
  assert.equal(manualUnload.body.snapshotSaved, true);
  assert.equal(existsSync(claudeWt), false);
  const manualRehydrate = await req('POST', `/cockpit/sessions/${claudeId}/worktree/rehydrate`);
  assert.equal(manualRehydrate.status, 200);
  assert.equal(manualRehydrate.body.rehydrated, true);
  assert.equal(manualRehydrate.body.restoredDirty, true);
  assert.equal(existsSync(claudeWt), true);

  // 再次续接并验收通过 → 自动快照卸载磁盘目录
  assert.equal((await req('POST', `/work-items/${claudeId}/resume`, { stageId: claudeStageId, attempt: 2 })).status, 200);
  const readyAccept = await until(async () => {
    const snap = await req('GET', '/cockpit');
    const found = snap.body.items.find(i => i.workItem.id === claudeId);
    return found?.stage.attempts === 3 && found.stage.status === 'claimed' && found.session.canAccept ? found : undefined;
  });
  assert.equal((await req('POST', `/stages/${claudeStageId}/accept?attempt=${readyAccept.stage.attempts}`, {})).status, 202);
  await until(() => store.getWorkItem(claudeId)?.status === 'completed');
  assert.equal(existsSync(claudeWt), false, 'worktree automatically unloaded on accept');
  assert.ok(git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${claudeId}`), 'accept freezes unmerged changes to archive ref');

  // 删除会话：同步清理 refs/agent-os/archived/<id> 与全部 refs/agent-os/snapshots/<stageId>-a*/*
  const delRes = await req('POST', `/cockpit/sessions/${claudeId}/delete`, { removeWorktree: false });
  assert.equal(delRes.status, 200);
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${claudeId}`), 'archive ref deleted with session');
  const leftoverSnaps = git(repoDir, 'for-each-ref', '--format=%(refname)', `refs/agent-os/snapshots/`)
    .split('\n').filter(r => r.startsWith(`refs/agent-os/snapshots/${claudeStageId}-a`));
  assert.deepEqual(leftoverSnaps, [], 'all stage snapshot refs removed on delete');

  // 2. Codex & agy 双引擎：归档卸载 → 取消归档自动复水 → 续接原 sessionId 并保留未提交改动
  for (const agentId of ['codex', 'agy']) {
    const created = await req('POST', '/work-items', {
      projectId: 'p-wt02', template: 'session', title: `${agentId}复水`, goal: `执行一轮 ${agentId} 任务`, agents: { develop: agentId }, workspaceMode: 'worktree',
    });
    assert.equal(created.status, 201);
    const wid = created.body.id;
    const sid = created.body.stages[0].id;
    const live = await until(async () => {
      const snap = await req('GET', '/cockpit');
      const found = snap.body.items.find(i => i.workItem.id === wid);
      return found?.session.state === 'review' && found.session.sessionId ? found : undefined;
    });
    const origWt = live.session.worktree;
    const origSessionId = live.session.sessionId;
    writeFileSync(join(origWt, `${agentId}-draft.txt`), `draft from ${agentId}\n`);

    const aRes = await req('POST', `/cockpit/sessions/${wid}/archive`, { archived: true });
    assert.equal(aRes.status, 200);
    assert.equal(aRes.body.worktreeUnloaded, true);
    assert.equal(aRes.body.snapshotSaved, true);
    assert.equal(existsSync(origWt), false);

    assert.equal((await req('POST', `/cockpit/sessions/${wid}/archive`, { archived: false })).status, 200);
    assert.equal((await req('POST', `/work-items/${wid}/resume`, { stageId: sid, attempt: 1 })).status, 200);
    const resumed = await until(async () => {
      const snap = await req('GET', '/cockpit');
      const found = snap.body.items.find(i => i.workItem.id === wid);
      return found?.stage.attempts === 2 && found.stage.status === 'claimed' && found.session.workspace?.state === 'mounted' ? found : undefined;
    });
    assert.equal(resumed.session.worktree, origWt, `${agentId} rehydrated at exact original path`);
    assert.equal(resumed.session.sessionId, origSessionId, `${agentId} resumed original sessionId`);
    assert.equal(readFileSync(join(origWt, `${agentId}-draft.txt`), 'utf8'), `draft from ${agentId}\n`);
    assert.equal((await req('POST', `/cockpit/sessions/${wid}/delete`, { removeWorktree: true })).status, 200);
  }

  // 3. 外部终端占用中的会话：归档跳过卸载并保留目录，手动卸载拒绝 409
  const extItem = await req('POST', '/work-items', {
    projectId: 'p-wt02', template: 'session', title: '外部终端保护', goal: '帮我提问', agents: { develop: 'claude' }, workspaceMode: 'worktree',
  });
  const extId = extItem.body.id;
  const extLive = await until(async () => {
    const snap = await req('GET', '/cockpit');
    const found = snap.body.items.find(i => i.workItem.id === extId);
    return found?.session.state === 'question' && found.session.sessionId ? found : undefined;
  });
  const dummyExt = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { dummyExt.kill('SIGKILL'); } catch {} });
  const sessionsDir = join(claudeHome, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `${dummyExt.pid}.json`), JSON.stringify({
    pid: dummyExt.pid, sessionId: extLive.session.sessionId, cwd: extLive.session.worktree,
  }));
  const extArch = await req('POST', `/cockpit/sessions/${extId}/archive`, { archived: true });
  assert.equal(extArch.status, 200);
  assert.equal(extArch.body.worktreeUnloaded, false);
  assert.match(extArch.body.worktreeSkippedReason, /外部终端/);
  assert.equal(existsSync(extLive.session.worktree), true, 'external terminal worktree preserved on archive');
  const extManual = await req('POST', `/cockpit/sessions/${extId}/worktree/unload`);
  assert.equal(extManual.status, 409);
  dummyExt.kill('SIGKILL');
});

test('WT-04: config defaults, prefs persistence, cross-project LRU eviction, and three-class exemptions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt04-lru-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  initRepo(repoA);
  initRepo(repoB);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const claudeHome = join(root, 'claude-home');
  mkdirSync(claudeHome, { recursive: true });

  // 1. config.ts 默认值与边界校验
  const parsedConfig = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    local: { projectId: 'proj-a', worktreeDir },
    projects: [
      { id: 'proj-a', name: 'Project A', workspaceDir: repoA },
      { id: 'proj-b', name: 'Project B', workspaceDir: repoB },
    ],
  }, root);
  assert.equal(parsedConfig.local.worktreeAutoCleanup, true);
  assert.equal(parsedConfig.local.worktreeMaxRetained, 15);
  assert.throws(() => parseTaskCenterConfig({
    executor: 'local', dataDir,
    local: { projectId: 'proj-a', worktreeDir, worktreeMaxRetained: -1 },
    projects: [{ id: 'proj-a', name: 'A', workspaceDir: repoA }],
  }, root));
  assert.throws(() => parseTaskCenterConfig({
    executor: 'local', dataDir,
    local: { projectId: 'proj-a', worktreeDir, worktreeMaxRetained: 201 },
    projects: [{ id: 'proj-a', name: 'A', workspaceDir: repoA }],
  }, root));

  // 运行时覆写文件 cockpit-worktree-prefs.json（0600 原子写入）
  assert.deepEqual(resolveWorktreeSettings(dataDir, { autoCleanup: true, maxRetained: 15 }), { autoCleanup: true, maxRetained: 15 });
  const savedPrefs = writeWorktreePrefs(dataDir, { autoCleanup: false, maxRetained: 4 });
  assert.deepEqual(savedPrefs, { autoCleanup: false, maxRetained: 4 });
  assert.equal(statSync(worktreePrefsPath(dataDir)).mode & 0o777, 0o600);
  assert.equal(readWorktreePrefs(dataDir)?.maxRetained, 4);
  assert.deepEqual(resolveWorktreeSettings(dataDir, { autoCleanup: true, maxRetained: 15 }), { autoCleanup: false, maxRetained: 4 });

  // 2. 跨项目 4 个空闲 Worktree + 1 个 Local 会话：上限 2 时淘汰最旧 2 个，关闭开关或上限 0 不淘汰
  let clock = Date.parse('2026-11-28T00:00:00Z');
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db, () => clock);
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
  });
  const retention = new RetentionService({
    store,
    projects: parsedConfig.projects,
    retention: parsedConfig.retention,
    dataDir,
    cockpitWorktrees: {
      executor,
      defaults: { autoCleanup: true, maxRetained: 15 },
    },
    now: () => clock,
  });

  const makeMountedSession = (projectId, title, options = {}) => {
    const project = parsedConfig.projects.find(p => p.id === projectId);
    const mode = options.mode ?? 'worktree';
    const item = store.createWorkItem({
      projectId, template: 'session', title, goal: title,
      workspaceMode: mode,
      ...(options.pinned ? { worktreePinned: true } : {}),
    });
    const [stage] = store.listStageTasks(item.id);
    store.claimStage(stage.id, 'core', 90_000, 'claude');
    const claimedStage = store.getStageTask(stage.id);
    const prepared = executor.worktrees.prepareForRun({ workItem: item, project });
    const controlDir = join(dataDir, 'control', `${stage.id}-a${claimedStage.attempts}`);
    mkdirSync(controlDir, { recursive: true });
    writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
      engine: 'claude-code',
      agentId: 'claude',
      projectWorkspaceDir: project.workspaceDir,
      workspaceMode: prepared.workspaceMode,
      worktree: prepared.worktree,
      isGitRepo: prepared.isGitRepo,
      ...(prepared.base ? { base: prepared.base } : {}),
      ...(prepared.worktreeState ? { worktreeState: prepared.worktreeState } : {}),
      controlDir,
      sessionId: options.sessionId ?? `sid-${item.id}`,
      ...(options.handedOffAt ? { handedOffAt: options.handedOffAt } : {}),
    }));
    if (options.dirtyFile && mode === 'worktree') {
      writeFileSync(join(prepared.worktree, options.dirtyFile), `dirty-${title}\n`);
    }
    if (options.commitFile && mode === 'worktree') {
      writeFileSync(join(prepared.worktree, options.commitFile), `commit-${title}\n`);
      git(prepared.worktree, 'add', options.commitFile);
      git(prepared.worktree, 'commit', '-m', `commit ${title}`);
    }
    if (options.pendingApproval) {
      const reqDir = join(controlDir, 'approvals');
      mkdirSync(reqDir, { recursive: true });
      writeFileSync(join(reqDir, 'req-1.json'), JSON.stringify({
        id: 'req-1', tool: 'Bash', input: { command: 'echo hi' }, at: new Date(clock).toISOString(), status: 'pending',
      }));
    }
    if (!options.keepClaimed) {
      store.markNeedsAttention(stage.id, 'core', '空闲等待');
    }
    return {
      workItem: store.getWorkItem(item.id),
      stage: store.getStageTask(stage.id),
      worktree: prepared.worktree,
      controlDir,
      project,
    };
  };

  const s1 = makeMountedSession('proj-a', 'oldest-dirty', { dirtyFile: 'draft.txt', commitFile: 'feat.txt' });
  clock += 60_000;
  const s2 = makeMountedSession('proj-b', 'second-clean');
  clock += 60_000;
  const sLocal = makeMountedSession('proj-a', 'local-session', { mode: 'local' });
  clock += 60_000;
  const s3 = makeMountedSession('proj-a', 'third-keep');
  clock += 60_000;
  const s4 = makeMountedSession('proj-b', 'newest-keep');

  // 2a. autoCleanup: false → 不淘汰
  writeWorktreePrefs(dataDir, { autoCleanup: false, maxRetained: 2 });
  let report = await retention.sweep();
  assert.deepEqual(report.evictedWorktrees, []);
  assert.equal(existsSync(s1.worktree), true);
  assert.equal(existsSync(s2.worktree), true);

  // 2b. maxRetained: 0 → 关闭上限淘汰，不淘汰
  writeWorktreePrefs(dataDir, { autoCleanup: true, maxRetained: 0 });
  report = await retention.sweep();
  assert.deepEqual(report.evictedWorktrees, []);
  assert.equal(existsSync(s1.worktree), true);

  // 2c. autoCleanup: true, maxRetained: 2 → 跨项目按最旧顺序淘汰 s1、s2，保留 s3、s4，Local 不受影响
  writeWorktreePrefs(dataDir, { autoCleanup: true, maxRetained: 2 });
  report = await retention.sweep();
  assert.deepEqual(report.evictedWorktrees, [s1.workItem.id, s2.workItem.id]);
  assert.equal(existsSync(s1.worktree), false, 'oldest dirty worktree unloaded');
  assert.equal(existsSync(s2.worktree), false, 'second-oldest clean worktree unloaded');
  assert.equal(existsSync(s3.worktree), true, 'third worktree retained');
  assert.equal(existsSync(s4.worktree), true, 'newest worktree retained');
  assert.equal(existsSync(sLocal.worktree), true, 'local project dir untouched');

  // 验证 s1（脏改动+未合并提交）已冻结快照、unloadReason=lru、且可原路径复水；s2（零改动）不留 archiveRef
  const s1Rec = JSON.parse(readFileSync(join(s1.controlDir, 'local.json'), 'utf8'));
  assert.equal(s1Rec.worktreeState, 'unloaded');
  assert.equal(s1Rec.unloadReason, 'lru');
  assert.equal(s1Rec.archiveRef, `refs/agent-os/archived/${s1.workItem.id}`);
  assert.ok(git(repoA, 'rev-parse', '--verify', `refs/agent-os/archived/${s1.workItem.id}`));
  assert.throws(() => git(repoB, 'rev-parse', '--verify', `refs/agent-os/archived/${s2.workItem.id}`), 'clean evicted session leaves no archive ref');
  const s1Rehydrated = await executor.rehydrateSessionWorktree(s1.workItem, s1.stage, s1.project);
  assert.equal(s1Rehydrated.rehydrated, true);
  assert.equal(s1Rehydrated.worktree, s1.worktree);
  assert.equal(readFileSync(join(s1.worktree, 'draft.txt'), 'utf8'), 'dirty-oldest-dirty\n');

  // 3. 三类豁免保护（运行中/待审批、外部终端占用/elsewhere、已锁定 worktreePinned）
  clock += 60_000;
  const exClaimed = makeMountedSession('proj-a', 'exempt-claimed', { keepClaimed: true });
  clock += 60_000;
  const exApproval = makeMountedSession('proj-b', 'exempt-approval', { pendingApproval: true });
  clock += 60_000;
  const exElsewhere = makeMountedSession('proj-a', 'exempt-elsewhere', { handedOffAt: new Date(clock).toISOString() });
  clock += 60_000;
  const exExternal = makeMountedSession('proj-b', 'exempt-external', { sessionId: 'sid-ext-wt04' });
  const dummyExt = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { dummyExt.kill('SIGKILL'); } catch {} });
  const sessionsDir = join(claudeHome, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `${dummyExt.pid}.json`), JSON.stringify({
    pid: dummyExt.pid, sessionId: 'sid-ext-wt04', cwd: exExternal.worktree,
  }));
  clock += 60_000;
  const exPinned = makeMountedSession('proj-a', 'exempt-pinned', { pinned: true });
  clock += 60_000;
  const idleExtra = makeMountedSession('proj-b', 'idle-evictable');

  // 上限 1：所有非豁免空闲项（s1 复水后、s3、s4、idleExtra）都被淘汰，5 个豁免项全部保留在磁盘上
  writeWorktreePrefs(dataDir, { autoCleanup: true, maxRetained: 1 });
  report = await retention.sweep();
  assert.equal(existsSync(exClaimed.worktree), true, 'claimed session exempt');
  assert.equal(existsSync(exApproval.worktree), true, 'pending approval session exempt');
  assert.equal(existsSync(exElsewhere.worktree), true, 'elsewhere session exempt');
  assert.equal(existsSync(exExternal.worktree), true, 'external process session exempt');
  assert.equal(existsSync(exPinned.worktree), true, 'pinned session exempt');
  assert.equal(existsSync(s1.worktree), false);
  assert.equal(existsSync(s3.worktree), false);
  assert.equal(existsSync(s4.worktree), false);
  assert.equal(existsSync(idleExtra.worktree), false);
  assert.ok(report.evictedWorktrees.includes(idleExtra.workItem.id));
  dummyExt.kill('SIGKILL');
});

test('协作预览后重采：同长覆盖、强制暂存的忽略文件、增删和新 HEAD 与独立快照逐次相同，不改变真实暂存区', async t => {
  const root = mkdtempSync(join(tmpdir(), 'armil-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo $ with space');
  const scratch = join(root, 'scratch with space');
  mkdirSync(scratch);
  initRepo(repo);
  git(repo, 'config', 'core.autocrlf', 'false');
  for (let i = 0; i < 255; i++) writeFileSync(join(repo, i + '.dat'), 'a\r\nb\r\n');
  writeFileSync(join(repo, '.gitignore'), 'special*\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'ignore');
  const file = join(repo, 'README.md');
  const forced = join(repo, 'special\n[x].txt');
  if (process.platform !== 'win32') {
    const preview = await snapshots.previewTree(repo, scratch);
    const trace = join(root, 'test-git.trace');
    const saved = process.env.GIT_TRACE;
    const initialIndex = readFileSync(join(repo, '.git', 'index'));
    try {
      process.env.GIT_TRACE = trace;
      const clean = snapshots.captureTree(repo, scratch, undefined, true, preview.hints);
      assert.equal(clean.tree, preview.tree);
      assert.match(readFileSync(trace, 'utf8'), /git status /);
      assert.doesNotMatch(readFileSync(trace, 'utf8'), /git add /);
      assert.deepEqual(readFileSync(join(repo, '.git', 'index')), initialIndex);
    } finally {
      if (saved === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = saved;
    }
  }
  const same = async change => {
    const before = await snapshots.previewTree(repo, scratch);
    if (!existsSync(forced) && process.platform !== 'win32') assert.ok(before.hints);
    change();
    const index = readFileSync(join(repo, '.git', 'index'));
    const after = snapshots.captureTree(repo, scratch, undefined, true, before.hints);
    assert.notEqual(before.tree, after.tree);
    assert.equal(after.tree, snapshots.captureTree(repo, scratch).tree);
    assert.deepEqual(readFileSync(join(repo, '.git', 'index')), index);
    assert.deepEqual(readdirSync(scratch), []);
  };
  await same(() => writeFileSync(file, 'main Content\n'));
  await same(() => {
    writeFileSync(forced, 'staged');
    git(repo, 'add', '-f', '--', 'special\n[x].txt');
    writeFileSync(forced, 'working');
  });
  await same(() => { rmSync(file); writeFileSync(join(repo, 'new.txt'), 'new'); });
  await same(() => {
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'advance');
    writeFileSync(forced, 'new value');
  });
  rmSync(forced);
  git(repo, 'add', '-u'); git(repo, 'commit', '-qm', 'remove forced file');
  await same(() => {
    git(repo, 'config', 'core.autocrlf', 'input');
    writeFileSync(join(repo, 'untracked.dat'), 'crlf\r\n');
  });
  assert.equal((await snapshots.previewTree(repo, scratch)).hints, undefined);
  git(repo, 'config', 'core.autocrlf', 'false');
  await same(() => writeFileSync(join(repo, '.gitattributes'), '*.dat text eol=lf\n'));
  assert.equal((await snapshots.previewTree(repo, scratch)).hints, undefined);
});

test('侧栏批量 Git 与完整检查一致，保留子目录、脱敏远端、遗留徽标、失效和在途合并', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'armil-sidebar-')));
  const repo = join(root, 'repo');
  const project = { id: 'p', workspaceDir: join(repo, 'src') };
  const projects = [project, { id: 'missing', workspaceDir: join(root, 'absent') }];
  const dataDir = join(root, 'core');
  const worktreeDir = join(root, 'wt');
  initRepo(repo);
  mkdirSync(project.workspaceDir);
  git(repo, 'branch', 'feature');
  git(repo, 'remote', 'add', 'origin', 'https://example.invalid/team/app.git');
  git(repo, 'branch', 'agent-os/11111111-1111-1111-1111-111111111111');
  git(repo, 'branch', 'agent-os/owned');
  const db = openDatabase(join(dataDir, 'core.db')).db;
  const store = new TaskStore(db);
  const executor = new LocalStageExecutor({ dataDir, worktreeDir });
  t.after(() => { executor.dispose(); db.close(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(worktreeDir, 'p', 'orphan'), { recursive: true });
  const read = () => executor.sidebarProjectViews(store, projects, projects);
  const [a, b] = await Promise.all([read(), read()]);
  assert.strictEqual(a.get('p'), b.get('p'));
  const fresh = a.get('p');
  assert.deepEqual(fresh.git, executor.inspectProjectGit(project.workspaceDir));
  assert.equal(fresh.git.relativeSubdir, 'src');
  assert.equal(fresh.legacyCleanupCount, 2);
  assert.equal(fresh.legacyCleanupCount, executor.cachedProjectLegacyCleanupCount(store, projects, 'p'));
  assert.equal(a.get('missing').git.pathExists, false);
  fresh.inspectedAt -= 16_000;
  assert.equal((await read()).get('p').refreshing, true);
  await Promise.all(executor.sidebarProjects.pending.values());
  assert.ok(!(await read()).get('p').refreshing);
  git(repo, 'checkout', 'feature');
  assert.equal((await read()).get('p').git.currentBranch, 'feature');
  git(repo, 'checkout', '--detach');
  assert.deepEqual((await read()).get('p').git, executor.inspectProjectGit(project.workspaceDir));
  executor.invalidateProjectGitCache();
  const beforeMove = read();
  executor.invalidateProjectGitCache();
  assert.equal((await beforeMove).size, 0);
});

test('侧栏：Git 探测异常不能伪装成普通目录，配置修复后可重新盘点', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'armil-unknown-git-')));
  const repo = join(root, 'repo');
  const plain = join(root, 'plain');
  mkdirSync(plain);
  initRepo(repo);
  const projects = [{ id: 'p', workspaceDir: repo }, { id: 'q', workspaceDir: plain }];
  const dataDir = join(root, 'core');
  const db = openDatabase(join(dataDir, 'core.db')).db;
  const store = new TaskStore(db);
  const executor = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt') });
  t.after(() => { executor.dispose(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const config = join(repo, '.git', 'config');
  const original = readFileSync(config);
  writeFileSync(config, '[incomplete');
  const first = await executor.sidebarProjectViews(store, projects, projects);
  assert.equal(first.get('q')?.git.isGitRepo, false);
  assert.equal(first.has('p'), false);
  writeFileSync(config, original);
  const recovered = await executor.sidebarProjectViews(store, projects, projects);
  assert.equal(recovered.get('p')?.git.isGitRepo, true);
});

test('引用维护扫描后：同名新目标、符号引用、活跃尝试和 archived 不可误删，其他旧引用仍可回收', async t => {
  const root = mkdtempSync(join(tmpdir(), 'armil-ref-race-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const head = initRepo(repo);
  const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
  const manager = new LocalWorktreeManager(join(root, 'wt'));
  const snapshot = s => 'refs/agent-os/snapshots/' + s + '-a1/round-1';
  const archived = 'refs/agent-os/archived/keep';
  for (const ref of [snapshot('changed'), snapshot('delete'), snapshot('active'), archived]) git(repo, 'update-ref', ref, tree);
  git(repo, 'symbolic-ref', snapshot('link'), archived);
  const scan = await manager.scanGitRefs(repo);
  assert.ok(scan && !scan.objects.has(snapshot('link')));
  git(repo, 'update-ref', snapshot('changed'), head);
  const r = manager.pruneGitRefs({
    projectWorkspaceDir: repo, scan, nowMs: Date.now(), logDays: 1,
    resolveStage: id => ({ exists: true, activeStage: id === 'active', closed: true, closedAtMs: 0 }),
    resolveHandoff: () => ({ downstreams: [] }),
  });
  assert.equal(r.snapshotRefsRemoved, 1);
  assert.equal(git(repo, 'rev-parse', snapshot('changed')), head);
  assert.equal(git(repo, 'symbolic-ref', snapshot('link')), archived);
  assert.equal(git(repo, 'rev-parse', archived), tree);
  assert.equal(git(repo, 'rev-parse', snapshot('active')), tree);
  assert.throws(() => git(repo, 'show-ref', '--verify', snapshot('delete')));
});

test('WT-04: RetentionService tiered refs/agent-os/* GC preserves unmerged archived refs forever', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt04-refgc-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repoDir = join(root, 'repo');
  const headSha = initRepo(repoDir);
  const headTree = git(repoDir, 'rev-parse', `${headSha}^{tree}`);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const DAY = 86_400_000;

  let clock = Date.parse('2026-11-01T00:00:00Z');
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db, () => clock);
  const project = { id: 'p-gc', name: 'GC Repo', workspaceDir: repoDir, maxConcurrency: 1, models: {}, baseRef: 'HEAD', egress: { allow: [] }, delivery: {}, ci: { pollIntervalMs: 15000, timeoutMs: 1800000, noChecksGraceMs: 120000 }, limits: { silentTimeoutMs: 600000, maxDurationMs: 3600000 } };
  const executor = new LocalStageExecutor({ dataDir, worktreeDir });
  const retention = new RetentionService({
    store,
    projects: [project],
    retention: { branchDays: 7, worktreeDays: 3, logDays: 30, snapshotKeep: 7, sweepIntervalMs: 3600_000 },
    dataDir,
    cockpitWorktrees: { executor, defaults: { autoCleanup: false, maxRetained: 15 } },
    now: () => clock,
  });

  const refExists = ref => {
    try { git(repoDir, 'rev-parse', '--verify', '--quiet', ref); return true; }
    catch { return false; }
  };
  const makeHandoffCommit = (sourceStageId, requestId, atMs = clock) => {
    const body = `Agent OS handoff snapshot\n\nSource: ${sourceStageId} attempt 1 round 1\nTree: ${headTree}\nRequest: ${requestId}\nPayload: deadbeef\n`;
    const atIso = new Date(atMs).toISOString();
    const commit = execFileSync('git', ['-C', repoDir, 'commit-tree', '--no-gpg-sign', headTree, '-p', headSha], {
      input: body,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
        GIT_AUTHOR_DATE: atIso,
        GIT_COMMITTER_DATE: atIso,
      },
    }).trim();
    git(repoDir, 'update-ref', `refs/agent-os/handoffs/${requestId}`, commit);
    return commit;
  };

  // 1. 已归档超过 30 天的会话：逐轮 snapshots/* 清理，未合入 archived/<id> 绝不清理
  const archivedOld = store.createWorkItem({ projectId: 'p-gc', template: 'session', title: 'archived-old', goal: 'g', workspaceMode: 'worktree' });
  const [archivedOldStage] = store.listStageTasks(archivedOld.id);
  store.archiveSessionWorkItem(archivedOld.id, true, 'admin');
  git(repoDir, 'update-ref', `refs/agent-os/snapshots/${archivedOldStage.id}-a1/initial`, headTree);
  git(repoDir, 'update-ref', `refs/agent-os/snapshots/${archivedOldStage.id}-a1/round-1`, headTree);
  git(repoDir, 'update-ref', `refs/agent-os/archived/${archivedOld.id}`, headSha);

  // 2. 仍活跃（未归档未结束）的旧会话：snapshots/* 保留
  const activeOld = store.createWorkItem({ projectId: 'p-gc', template: 'session', title: 'active-old', goal: 'g', workspaceMode: 'worktree' });
  const [activeOldStage] = store.listStageTasks(activeOld.id);
  git(repoDir, 'update-ref', `refs/agent-os/snapshots/${activeOldStage.id}-a1/round-1`, headTree);

  // 3. 转交场景：双方活跃、双方删除、单边删除、双方过期、完全孤儿
  const createHandoffPair = (label, requestId) => {
    const src = store.createWorkItem({ projectId: 'p-gc', template: 'session', title: `src-${label}`, goal: 'g', workspaceMode: 'worktree' });
    const [srcStage] = store.listStageTasks(src.id);
    store.claimStage(srcStage.id, 'core', 90_000, 'claude');
    store.markNeedsAttention(srcStage.id, 'core', 'idle');
    const commit = makeHandoffCommit(srcStage.id, requestId);
    const { workItem: dst } = store.createSessionHandoff(
      { projectId: 'p-gc', template: 'session', title: `dst-${label}`, goal: 'g', workspaceMode: 'worktree', requestedAgents: { develop: 'codex' } },
      { requestId, workItemId: src.id, stageId: srcStage.id, attempt: 1, round: 1, controlVersion: 1, agentId: 'claude', tree: headTree, commit, instruction: 'go' },
      'auto', 'admin',
    );
    return { src, srcStage, dst };
  };
  const hActive = createHandoffPair('active', '11111111-1111-1111-1111-111111111111');
  const hBothDeleted = createHandoffPair('deleted-both', '22222222-2222-2222-2222-222222222222');
  store.deleteSessionWorkItem(hBothDeleted.src.id, 'admin');
  store.deleteSessionWorkItem(hBothDeleted.dst.id, 'admin');
  const hOneDeleted = createHandoffPair('deleted-one', '33333333-3333-3333-3333-333333333333');
  store.deleteSessionWorkItem(hOneDeleted.src.id, 'admin');
  const hBothExpired = createHandoffPair('expired-both', '44444444-4444-4444-4444-444444444444');
  store.archiveSessionWorkItem(hBothExpired.src.id, true, 'admin');
  store.archiveSessionWorkItem(hBothExpired.dst.id, true, 'admin');
  makeHandoffCommit('missing-stage-id', '55555555-5555-5555-5555-555555555555');

  // Day 10：刚删除双方 & 孤儿 handoffs 立即回收；其余保留
  clock += 10 * DAY;
  const archivedRecent = store.createWorkItem({ projectId: 'p-gc', template: 'session', title: 'archived-recent', goal: 'g', workspaceMode: 'worktree' });
  const [archivedRecentStage] = store.listStageTasks(archivedRecent.id);
  store.archiveSessionWorkItem(archivedRecent.id, true, 'admin');
  git(repoDir, 'update-ref', `refs/agent-os/snapshots/${archivedRecentStage.id}-a1/round-1`, headTree);

  // 刚创建的在途 orphan handoff（<1h）不会被提前误删
  makeHandoffCommit('inflight-stage-id', '66666666-6666-6666-6666-666666666666', clock - 5 * 60_000);

  let report = await retention.sweep();
  assert.equal(report.prunedSnapshotRefs, 0, 'no snapshot refs past 30d yet');
  assert.equal(report.prunedHandoffRefs, 2, 'deleted-both and total-orphan handoff refs pruned');
  assert.equal(refExists('refs/agent-os/handoffs/22222222-2222-2222-2222-222222222222'), false);
  assert.equal(refExists('refs/agent-os/handoffs/55555555-5555-5555-5555-555555555555'), false);
  assert.equal(refExists('refs/agent-os/handoffs/66666666-6666-6666-6666-666666666666'), true, 'in-flight <1h orphan handoff ref preserved');
  assert.equal(refExists('refs/agent-os/handoffs/11111111-1111-1111-1111-111111111111'), true);
  assert.equal(refExists('refs/agent-os/handoffs/33333333-3333-3333-3333-333333333333'), true);
  assert.equal(refExists('refs/agent-os/handoffs/44444444-4444-4444-4444-444444444444'), true);

  // Day 35：超过 logDays(30天) 的已归档会话 snapshots/* 与双方均过期 handoff 被清理（以及此时已超过 1h 宽限期的 66666666）；archived/<id> 始终保留
  clock += 25 * DAY;
  report = await retention.sweep();
  assert.equal(report.prunedSnapshotRefs, 2);
  assert.equal(report.prunedHandoffRefs, 2);
  assert.equal(refExists('refs/agent-os/handoffs/66666666-6666-6666-6666-666666666666'), false);
  assert.equal(refExists(`refs/agent-os/snapshots/${archivedOldStage.id}-a1/initial`), false);
  assert.equal(refExists(`refs/agent-os/snapshots/${archivedOldStage.id}-a1/round-1`), false);
  assert.equal(refExists(`refs/agent-os/archived/${archivedOld.id}`), true, 'unmerged archived ref NEVER pruned by TTL');
  assert.equal(refExists(`refs/agent-os/snapshots/${activeOldStage.id}-a1/round-1`), true, 'active session snapshots kept');
  assert.equal(refExists(`refs/agent-os/snapshots/${archivedRecentStage.id}-a1/round-1`), true, 'recent archived snapshots kept');
  assert.equal(refExists('refs/agent-os/handoffs/44444444-4444-4444-4444-444444444444'), false);
  assert.equal(refExists('refs/agent-os/handoffs/11111111-1111-1111-1111-111111111111'), true);
  assert.equal(refExists('refs/agent-os/handoffs/33333333-3333-3333-3333-333333333333'), true);

  // Day 400：一年后再 sweep，未合入 archived/<id> 依然完好
  clock += 365 * DAY;
  await retention.sweep();
  assert.equal(refExists(`refs/agent-os/archived/${archivedOld.id}`), true, 'unmerged archived ref still preserved after 1 year');
});

test('WT-04 HTTP API: /worktree/pin persistence across restart, /worktrees/settings immediate LRU, CORS PATCH, and OpenAPI', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt04-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  initRepo(repoA);
  initRepo(repoB);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const dbPath = join(dataDir, 'task-center.db');

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    local: { projectId: 'proj-a', worktreeDir, worktreeAutoCleanup: true, worktreeMaxRetained: 15 },
    projects: [
      { id: 'proj-a', name: 'Project A', workspaceDir: repoA },
      { id: 'proj-b', name: 'Project B', workspaceDir: repoB },
    ],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'sonnet' }],
  }, root);

  const openApi = buildOpenApiDocument('1.0.0');
  assert.ok(openApi.paths['/api/v1/cockpit/sessions/{id}/worktree/pin']?.post, 'OpenAPI documents /worktree/pin');
  assert.ok(openApi.paths['/api/v1/cockpit/worktrees/settings']?.get, 'OpenAPI documents GET /worktrees/settings');
  assert.ok(openApi.paths['/api/v1/cockpit/worktrees/settings']?.patch, 'OpenAPI documents PATCH /worktrees/settings');

  let clock = Date.parse('2026-11-28T06:00:00Z');
  const { db } = openDatabase(dbPath);
  let dbClosed = false;
  t.after(() => { if (!dbClosed) { try { db.close(); } catch {} } });
  const store = new TaskStore(db, () => clock);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const executor = new LocalStageExecutor({ dataDir, worktreeDir });
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    corsOrigins: ['http://localhost:1420'],
    cockpit: {
      executor,
      projectId: 'proj-a',
      agents: config.agents,
      dataDir,
      worktreeDefaults: { autoCleanup: config.local.worktreeAutoCleanup, maxRetained: config.local.worktreeMaxRetained },
    },
  });
  let serverClosed = false;
  t.after(() => { if (!serverClosed) { try { server.closeAllConnections(); server.close(); } catch {} } });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  // CORS 预检放行 PATCH
  const corsRes = await fetch(`${baseUrl}/cockpit/worktrees/settings`, {
    method: 'OPTIONS',
    headers: { origin: 'http://localhost:1420' },
  });
  assert.equal(corsRes.status, 204);
  assert.match(corsRes.headers.get('access-control-allow-methods') ?? '', /\bPATCH\b/);

  const seedSession = (projectId, title, mode = 'worktree') => {
    const project = config.projects.find(p => p.id === projectId);
    const item = store.createWorkItem({ projectId, template: 'session', title, goal: title, workspaceMode: mode });
    const [stage] = store.listStageTasks(item.id);
    store.claimStage(stage.id, 'core', 90_000, 'claude');
    const claimed = store.getStageTask(stage.id);
    const prepared = executor.worktrees.prepareForRun({ workItem: item, project });
    const controlDir = join(dataDir, 'control', `${stage.id}-a${claimed.attempts}`);
    mkdirSync(controlDir, { recursive: true });
    writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
      engine: 'claude-code', agentId: 'claude', projectWorkspaceDir: project.workspaceDir,
      workspaceMode: prepared.workspaceMode, worktree: prepared.worktree, isGitRepo: prepared.isGitRepo,
      ...(prepared.base ? { base: prepared.base } : {}),
      ...(prepared.worktreeState ? { worktreeState: prepared.worktreeState } : {}),
      controlDir, sessionId: `sid-${item.id}`,
    }));
    store.markNeedsAttention(stage.id, 'core', '空闲');
    return { id: item.id, worktree: prepared.worktree };
  };

  const wOldPinned = seedSession('proj-a', 'old-pinned');
  clock += 60_000;
  const wMidEvict = seedSession('proj-b', 'mid-evict');
  clock += 60_000;
  const wNewKeep = seedSession('proj-a', 'new-keep');
  clock += 60_000;
  const wLocal = seedSession('proj-a', 'local-only', 'local');

  // Local 会话与非当前 cockpit 项目会话拒绝锁定
  assert.equal((await req('POST', `/cockpit/sessions/${wLocal.id}/worktree/pin`, { pinned: true })).status, 409);
  assert.equal((await req('POST', `/cockpit/sessions/${wMidEvict.id}/worktree/pin`, { pinned: true })).status, 409);

  // 锁定最旧的 wOldPinned
  const pinRes = await req('POST', `/cockpit/sessions/${wOldPinned.id}/worktree/pin`, { pinned: true });
  assert.equal(pinRes.status, 200);
  assert.equal(pinRes.body.pinned, true);
  assert.equal(pinRes.body.changed, true);
  assert.equal(pinRes.body.workItem.worktreePinned, true);

  // GET /worktrees/settings 反映当前挂载数（3 个 Worktree，不含 Local）
  const getSet = await req('GET', '/cockpit/worktrees/settings');
  assert.equal(getSet.status, 200);
  assert.equal(getSet.body.autoCleanup, true);
  assert.equal(getSet.body.maxRetained, 15);
  assert.equal(getSet.body.mountedCount, 3);

  // PATCH /worktrees/settings 下调上限到 2：持久化并立即触发跨项目 LRU，跳过已锁定的 wOldPinned，卸载 wMidEvict
  const patchSet = await req('PATCH', '/cockpit/worktrees/settings', { maxRetained: 2 });
  assert.equal(patchSet.status, 200);
  assert.equal(patchSet.body.maxRetained, 2);
  assert.deepEqual(patchSet.body.evicted, [wMidEvict.id]);
  assert.equal(patchSet.body.mountedCount, 2);
  assert.equal(existsSync(wOldPinned.worktree), true, 'pinned oldest worktree protected');
  assert.equal(existsSync(wMidEvict.worktree), false, 'unpinned mid worktree evicted immediately');
  assert.equal(existsSync(wNewKeep.worktree), true, 'newest worktree kept');

  // 模拟核心重启：关闭服务器与数据库并重新打开，验证 worktreePinned 与 worktree prefs 均持久保留
  serverClosed = true;
  await new Promise(resolveClose => { server.closeAllConnections(); server.close(resolveClose); });
  dbClosed = true;
  db.close();

  const { db: db2 } = openDatabase(dbPath);
  t.after(() => db2.close());
  const store2 = new TaskStore(db2);
  assert.equal(store2.getWorkItem(wOldPinned.id)?.worktreePinned, true, 'worktreePinned survives core restart');
  assert.deepEqual(resolveWorktreeSettings(dataDir, { autoCleanup: true, maxRetained: 15 }), { autoCleanup: true, maxRetained: 2 }, 'worktree prefs survive core restart');
});

test('WT-03 LocalWorktreeManager: 4-state changeStatus, mounted & unloaded Apply (binary/add/del/3way/conflict), Create Branch (WIP & userBranch), Discard Snapshot', t => {
  const root = mkdtempSync(join(tmpdir(), 'wt03-mgr-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repoDir = join(root, 'repo');
  initRepo(repoDir);
  writeFileSync(join(repoDir, 'lines.txt'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n');
  writeFileSync(join(repoDir, 'obsolete.txt'), 'to be deleted\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'seed files');

  const worktreeDir = join(root, 'worktrees');
  const controlDir = join(root, 'control');
  mkdirSync(controlDir, { recursive: true });
  const mgr = new LocalWorktreeManager(worktreeDir);
  const project = { id: 'p3', name: 'P3', workspaceDir: repoDir, baseRef: 'HEAD' };
  const makeItem = id => ({ id, projectId: 'p3', template: 'session', workspaceMode: 'worktree' });

  // 1. 四态判定（挂载态 + 卸载态）：clean → dirty → unmerged → merged
  const item1 = makeItem('wt03-states-1');
  const prep1 = mgr.prepareForRun({ workItem: item1, project });
  let rec1 = { ...prep1 };
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: rec1, controlDir }), { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 });

  // 写入未提交改动 → dirty
  writeFileSync(join(prep1.worktree, 'draft.txt'), 'hello\n');
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: rec1, controlDir }), { kind: 'dirty', dirtyFiles: 1, unmergedCommits: 0 });
  // 卸载态仍为 dirty
  const unlDirty = mgr.unloadWorktree({ workItem: item1, project, record: rec1, controlDir, reason: 'manual', externalProcess: false });
  assert.equal(unlDirty.unloaded, true);
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: unlDirty.nextRecord, controlDir }), { kind: 'dirty', dirtyFiles: 1, unmergedCommits: 0 });

  // 复水、提交 → unmerged（挂载态与卸载态）
  rec1 = mgr.rehydrateWorktree({ workItem: item1, project, record: unlDirty.nextRecord, controlDir }).nextRecord;
  git(rec1.worktree, 'add', 'draft.txt');
  git(rec1.worktree, 'commit', '-m', 'add draft');
  const commitSha = git(rec1.worktree, 'rev-parse', 'HEAD');
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: rec1, controlDir }), { kind: 'unmerged', dirtyFiles: 0, unmergedCommits: 1 });
  const unlUnmerged = mgr.unloadWorktree({ workItem: item1, project, record: rec1, controlDir, reason: 'manual', externalProcess: false });
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: unlUnmerged.nextRecord, controlDir }), { kind: 'unmerged', dirtyFiles: 0, unmergedCommits: 1 });

  // 主仓库合并该提交 → 卸载态与复水挂载态均自动感知为 merged
  git(repoDir, 'merge', '--ff-only', commitSha);
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: unlUnmerged.nextRecord, controlDir }), { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 });
  rec1 = mgr.rehydrateWorktree({ workItem: item1, project, record: unlUnmerged.nextRecord, controlDir }).nextRecord;
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: rec1, controlDir }), { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 });
  const unlMerged = mgr.unloadWorktree({ workItem: item1, project, record: rec1, controlDir, reason: 'manual', externalProcess: false });
  assert.equal(unlMerged.snapshotSaved, false);
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item1, project, record: unlMerged.nextRecord, controlDir }), { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 });

  // 2. Apply 回本地（挂载态 + 卸载态）：含二进制、新增嵌套文件、删除文件，且叠加到已有不冲突未提交改动的主仓库
  const item2 = makeItem('wt03-apply-2');
  const prep2 = mgr.prepareForRun({ workItem: item2, project });
  let rec2 = { ...prep2 };
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
  writeFileSync(join(rec2.worktree, 'lines.txt'), 'L1-edited-by-wt\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n');
  mkdirSync(join(rec2.worktree, 'assets'), { recursive: true });
  writeFileSync(join(rec2.worktree, 'assets', 'logo.png'), pngBytes);
  writeFileSync(join(rec2.worktree, 'assets', 'new.txt'), 'added text\n');
  unlinkSync(join(rec2.worktree, 'obsolete.txt'));

  // 主仓库先放一个不冲突的未提交改动（同文件远处行 + 其他未跟踪文件）
  writeFileSync(join(repoDir, 'lines.txt'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10-local-edit\n');
  writeFileSync(join(repoDir, 'main-local-wip.txt'), 'keep me\n');
  const indexBeforeApply = readFileSync(join(repoDir, '.git', 'index'));

  const appliedMounted = mgr.applyToLocal({ workItem: item2, project, record: rec2, controlDir });
  assert.equal(appliedMounted.applied, true);
  assert.ok(appliedMounted.files.includes('lines.txt'));
  assert.ok(appliedMounted.files.includes('assets/logo.png'));
  assert.ok(appliedMounted.files.includes('assets/new.txt'));
  assert.ok(appliedMounted.files.includes('obsolete.txt'));
  assert.equal(readFileSync(join(repoDir, 'lines.txt'), 'utf8'), 'L1-edited-by-wt\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10-local-edit\n');
  assert.deepEqual(readFileSync(join(repoDir, 'assets', 'logo.png')), pngBytes);
  assert.equal(readFileSync(join(repoDir, 'assets', 'new.txt'), 'utf8'), 'added text\n');
  assert.equal(existsSync(join(repoDir, 'obsolete.txt')), false);
  assert.equal(readFileSync(join(repoDir, 'main-local-wip.txt'), 'utf8'), 'keep me\n');
  assert.equal(Buffer.compare(readFileSync(join(repoDir, '.git', 'index')), indexBeforeApply), 0, 'real .git/index stays untouched on apply');
  // Apply 后无新改动时状态切换为 merged (applied: true)
  rec2 = appliedMounted.nextRecord;
  assert.deepEqual(mgr.inspectChangeStatus({ workItem: item2, project, record: rec2, controlDir }), { kind: 'merged', dirtyFiles: 4, unmergedCommits: 0, applied: true });

  // 卸载后再从已卸载快照 Apply（重置主仓库并验证无冲突叠加）
  git(repoDir, 'checkout', '--', '.');
  rmSync(join(repoDir, 'assets'), { recursive: true, force: true });
  unlinkSync(join(repoDir, 'main-local-wip.txt'));
  const unl2 = mgr.unloadWorktree({ workItem: item2, project, record: rec2, controlDir, reason: 'archive', externalProcess: false });
  assert.equal(unl2.unloaded, true);
  assert.equal(unl2.snapshotSaved, true);
  const appliedUnloaded = mgr.applyToLocal({ workItem: item2, project, record: unl2.nextRecord, controlDir });
  assert.equal(appliedUnloaded.applied, true);
  assert.deepEqual(readFileSync(join(repoDir, 'assets', 'logo.png')), pngBytes);
  assert.equal(existsSync(join(repoDir, 'obsolete.txt')), false);

  // 3. 行级冲突：零破坏拒绝，主仓库工作区与 .git/index 字节级保持原样，返回精确冲突文件清单
  git(repoDir, 'checkout', '--', '.');
  rmSync(join(repoDir, 'assets'), { recursive: true, force: true });
  writeFileSync(join(repoDir, 'lines.txt'), 'L1-CONFLICT-IN-MAIN\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n');
  const conflictLinesBefore = readFileSync(join(repoDir, 'lines.txt'));
  const conflictIndexBefore = readFileSync(join(repoDir, '.git', 'index'));
  const conflictStatusBefore = git(repoDir, 'status', '--porcelain');
  const conflictRes = mgr.applyToLocal({ workItem: item2, project, record: unl2.nextRecord, controlDir });
  assert.equal(conflictRes.applied, false);
  assert.equal(conflictRes.conflict, true);
  assert.deepEqual(conflictRes.files, ['lines.txt']);
  assert.equal(Buffer.compare(readFileSync(join(repoDir, 'lines.txt')), conflictLinesBefore), 0, 'main working file byte-for-byte unchanged on conflict');
  assert.equal(Buffer.compare(readFileSync(join(repoDir, '.git', 'index')), conflictIndexBefore), 0, 'main .git/index byte-for-byte unchanged on conflict');
  assert.equal(git(repoDir, 'status', '--porcelain'), conflictStatusBefore);
  assert.equal(existsSync(join(repoDir, 'assets')), false, 'no partial files written on conflict');
  git(repoDir, 'checkout', '--', '.');

  // 4. 创建分支：已卸载含未提交改动 → 自动封装顶部 WIP 提交（不重建磁盘目录）
  assert.throws(() => mgr.createBranch({ workItem: item2, project, record: unl2.nextRecord, branchName: 'bad..branch' }), /不符合 Git 规范/);
  assert.throws(() => mgr.createBranch({ workItem: item2, project, record: unl2.nextRecord, branchName: 'main' }), /已存在/);
  const brUnloaded = mgr.createBranch({ workItem: item2, project, record: unl2.nextRecord, branchName: 'feat/unloaded-wip' });
  assert.equal(brUnloaded.created, true);
  assert.equal(brUnloaded.branch, 'feat/unloaded-wip');
  assert.equal(brUnloaded.wipCommitCreated, true);
  assert.equal(existsSync(rec2.worktree), false, 'creating branch from unloaded snapshot does not recreate disk worktree');
  assert.equal(git(repoDir, 'show', '-s', '--format=%s', 'feat/unloaded-wip'), `wip: snapshot from #${item2.id.slice(0, 6).toUpperCase()}`);
  assert.equal(git(repoDir, 'show', 'feat/unloaded-wip:assets/new.txt'), 'added text');
  assert.equal(brUnloaded.nextRecord.userBranch, 'feat/unloaded-wip');

  // 创建分支（挂载态）：保留未提交改动，随后卸载目录仍保留该具名分支
  const item3 = makeItem('wt03-branch-3');
  const prep3 = mgr.prepareForRun({ workItem: item3, project });
  writeFileSync(join(prep3.worktree, 'keep-dirty.txt'), 'uncommitted\n');
  const brMounted = mgr.createBranch({ workItem: item3, project, record: { ...prep3 }, branchName: 'agent-os/user-named-branch' });
  assert.equal(brMounted.created, true);
  assert.equal(brMounted.wipCommitCreated, false);
  assert.equal(git(prep3.worktree, 'branch', '--show-current'), 'agent-os/user-named-branch');
  assert.equal(readFileSync(join(prep3.worktree, 'keep-dirty.txt'), 'utf8'), 'uncommitted\n');
  const unl3 = mgr.unloadWorktree({ workItem: item3, project, record: brMounted.nextRecord, controlDir, reason: 'archive', externalProcess: false });
  assert.equal(unl3.unloaded, true);
  assert.equal(unl3.branchRemoved, false, 'explicitly created userBranch preserved on unload even under agent-os/ prefix');
  assert.ok(git(repoDir, 'rev-parse', '--verify', 'refs/heads/agent-os/user-named-branch'));

  // 5. 丢弃归档快照：清理 refs/agent-os/archived/<id>
  const discarded = mgr.discardArchivedSnapshot({ workItem: item3, project, record: unl3.nextRecord });
  assert.equal(discarded.discarded, true);
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${item3.id}`));
  assert.equal(discarded.nextRecord.archiveRef, undefined);
});

test('WT-03 HTTP API: GET /cockpit changeStatus, /worktree/apply (200 & 409), /worktree/branch, /worktree/discard-snapshot, and OpenAPI', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt03-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repoDir = join(root, 'repo');
  initRepo(repoDir);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');

  const openApi = buildOpenApiDocument('1.0.0');
  assert.ok(openApi.paths['/api/v1/cockpit/sessions/{id}/worktree/apply']?.post, 'OpenAPI documents /worktree/apply');
  assert.ok(openApi.paths['/api/v1/cockpit/sessions/{id}/worktree/branch']?.post, 'OpenAPI documents /worktree/branch');
  assert.ok(openApi.paths['/api/v1/cockpit/sessions/{id}/worktree/discard-snapshot']?.post, 'OpenAPI documents /worktree/discard-snapshot');
  assert.ok(openApi.components.schemas.WorktreeChangeStatus, 'OpenAPI exports WorktreeChangeStatus');

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    local: { projectId: 'p-wt03', worktreeDir },
    projects: [{ id: 'p-wt03', name: 'WT03 Project', workspaceDir: repoDir }],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'sonnet' }],
  }, root);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const executor = new LocalStageExecutor({ dataDir, worktreeDir });
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    cockpit: { executor, projectId: 'p-wt03', agents: config.agents, dataDir },
  });
  t.after(() => { try { server.closeAllConnections(); server.close(); } catch {} });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  const seed = (title, mode = 'worktree') => {
    const project = config.projects[0];
    const item = store.createWorkItem({ projectId: 'p-wt03', template: 'session', title, goal: title, workspaceMode: mode });
    const [stage] = store.listStageTasks(item.id);
    store.claimStage(stage.id, 'core', 90_000, 'claude');
    const claimed = store.getStageTask(stage.id);
    const prepared = executor.worktrees.prepareForRun({ workItem: item, project });
    const controlDir = join(dataDir, 'control', `${stage.id}-a${claimed.attempts}`);
    mkdirSync(controlDir, { recursive: true });
    writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
      engine: 'claude-code', agentId: 'claude', projectWorkspaceDir: repoDir,
      workspaceMode: prepared.workspaceMode, worktree: prepared.worktree, isGitRepo: prepared.isGitRepo,
      ...(prepared.base ? { base: prepared.base } : {}),
      ...(prepared.worktreeState ? { worktreeState: prepared.worktreeState } : {}),
      controlDir, sessionId: `sid-${item.id}`,
    }));
    store.markNeedsAttention(stage.id, 'core', 'idle');
    return { id: item.id, worktree: prepared.worktree };
  };

  const w1 = seed('apply-flow');
  const wLocal = seed('local-flow', 'local');

  // 初始 clean 状态
  let snap = await req('GET', '/cockpit');
  assert.equal(snap.status, 200);
  assert.deepEqual(snap.body.items.find(i => i.workItem.id === w1.id).session.workspace.changeStatus, { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 });
  assert.equal(snap.body.items.find(i => i.workItem.id === wLocal.id).session.workspace.changeStatus, undefined);

  // Local 模式拒绝 apply / branch / discard-snapshot
  assert.equal((await req('POST', `/cockpit/sessions/${wLocal.id}/worktree/apply`, {})).status, 409);
  assert.equal((await req('POST', `/cockpit/sessions/${wLocal.id}/worktree/branch`, { name: 'feat/nope' })).status, 409);
  assert.equal((await req('POST', `/cockpit/sessions/${wLocal.id}/worktree/discard-snapshot`, {})).status, 409);

  // 写入改动并卸载 → GET /cockpit 立即报告 dirty
  writeFileSync(join(w1.worktree, 'README.md'), 'from worktree\n');
  assert.equal((await req('POST', `/cockpit/sessions/${w1.id}/worktree/unload`, {})).status, 200);
  snap = await req('GET', '/cockpit');
  assert.deepEqual(snap.body.items.find(i => i.workItem.id === w1.id).session.workspace.changeStatus, { kind: 'dirty', dirtyFiles: 1, unmergedCommits: 0 });

  // 主仓库造冲突 → POST /worktree/apply 返回 409 { conflict: true, files: ['README.md'] } 且不改主仓库
  writeFileSync(join(repoDir, 'README.md'), 'conflicting main edit\n');
  const conflictApply = await req('POST', `/cockpit/sessions/${w1.id}/worktree/apply`, {});
  assert.equal(conflictApply.status, 409);
  assert.equal(conflictApply.body.conflict, true);
  assert.deepEqual(conflictApply.body.files, ['README.md']);
  assert.equal(readFileSync(join(repoDir, 'README.md'), 'utf8'), 'conflicting main edit\n');

  // 清理主仓库冲突后重新 Apply → 200 成功应用，changeStatus 更新为 merged (applied: true)
  git(repoDir, 'checkout', '--', 'README.md');
  const okApply = await req('POST', `/cockpit/sessions/${w1.id}/worktree/apply`, {});
  assert.equal(okApply.status, 200);
  assert.equal(okApply.body.applied, true);
  assert.deepEqual(okApply.body.files, ['README.md']);
  assert.equal(readFileSync(join(repoDir, 'README.md'), 'utf8'), 'from worktree\n');
  snap = await req('GET', '/cockpit');
  assert.deepEqual(snap.body.items.find(i => i.workItem.id === w1.id).session.workspace.changeStatus, { kind: 'merged', dirtyFiles: 1, unmergedCommits: 0, applied: true });

  // POST /worktree/branch：非法名 400、重名 409、合法名 200（自动封 WIP 提交）
  assert.equal((await req('POST', `/cockpit/sessions/${w1.id}/worktree/branch`, { name: 'invalid..name' })).status, 400);
  assert.equal((await req('POST', `/cockpit/sessions/${w1.id}/worktree/branch`, { name: 'main' })).status, 409);
  const brRes = await req('POST', `/cockpit/sessions/${w1.id}/worktree/branch`, { name: 'feat/from-http-wip' });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.body.created, true);
  assert.equal(brRes.body.wipCommitCreated, true);
  assert.equal(git(repoDir, 'show', 'feat/from-http-wip:README.md'), 'from worktree');

  // POST /worktree/discard-snapshot：另一个已卸载带快照会话成功丢弃；挂载中返回 409
  const w2 = seed('discard-flow');
  writeFileSync(join(w2.worktree, 'temp.txt'), 'temp\n');
  assert.equal((await req('POST', `/cockpit/sessions/${w2.id}/worktree/discard-snapshot`, {})).status, 409);
  assert.equal((await req('POST', `/cockpit/sessions/${w2.id}/worktree/unload`, {})).status, 200);
  const discRes = await req('POST', `/cockpit/sessions/${w2.id}/worktree/discard-snapshot`, {});
  assert.equal(discRes.status, 200);
  assert.equal(discRes.body.discarded, true);
  assert.throws(() => git(repoDir, 'rev-parse', '--verify', `refs/agent-os/archived/${w2.id}`));
});

test('WT-05: project worktree lifecycle hooks (setupCommand/cleanupCommand, env vars, timeout process-group kill, hookError, zero implicit .env, SetupService)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt05-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repoHooks = join(root, 'repo-hooks');
  const repoPlain = join(root, 'repo-plain');
  initRepo(repoHooks);
  initRepo(repoPlain);
  // 主仓库放一个未提交的 .env，验证未配置钩子的项目绝对不会隐式复制或软链 .env
  writeFileSync(join(repoHooks, '.env'), 'SECRET=from-hooks-project\n');
  writeFileSync(join(repoPlain, '.env'), 'SECRET=from-plain-project\n');

  const hookLog = join(root, 'hook-events.log');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const claudeHome = join(root, 'claude-home');
  mkdirSync(claudeHome, { recursive: true });

  // 1. 直接验证 LocalWorktreeManager.runLifecycleHook：成功传环境变量、非零退出、超时进程组强杀、未配置 no-op
  const mgr = new LocalWorktreeManager(worktreeDir, { setupHookTimeoutMs: 300, cleanupHookTimeoutMs: 300 });
  const noopRes = await mgr.runLifecycleHook({
    kind: 'setup',
    command: undefined,
    worktree: repoPlain,
    projectDir: repoPlain,
    workItemId: 'wi-noop',
  });
  assert.deepEqual(noopRes, { ok: true, skipped: true });

  const failRes = await mgr.runLifecycleHook({
    kind: 'setup',
    command: 'echo "missing .env template" >&2; exit 42',
    worktree: repoHooks,
    projectDir: repoHooks,
    workItemId: 'wi-fail',
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 42);
  assert.match(failRes.error, /setupCommand.*退出码 42.*missing \.env template/);

  // 超时验证：子shell再起后台子进程写 PID 文件，确认超时候整个进程组被干净终止
  const childPidFile = join(root, 'grandchild.pid');
  const t0 = Date.now();
  const timeoutRes = await mgr.runLifecycleHook({
    kind: 'setup',
    command: `node -e 'require("fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); setInterval(() => {}, 1000);' & wait`,
    worktree: repoHooks,
    projectDir: repoHooks,
    workItemId: 'wi-timeout',
    timeoutMs: 350,
  });
  const elapsed = Date.now() - t0;
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.match(timeoutRes.error, /setupCommand.*超时/);
  assert.ok(elapsed < 4000, `timeout hook should terminate promptly, took ${elapsed}ms`);
  await new Promise(r => setTimeout(r, 150));
  if (existsSync(childPidFile)) {
    const grandchildPid = Number(readFileSync(childPidFile, 'utf8').trim());
    let alive = false;
    try { process.kill(grandchildPid, 0); alive = true; } catch { alive = false; }
    assert.equal(alive, false, `grandchild process ${grandchildPid} should be killed with process group`);
  }

  // 2. 全链路验证 LocalStageExecutor：新建 Worktree 触发 setupCommand、卸载前触发 cleanupCommand、复水再次触发 setupCommand、删除前触发 cleanupCommand
  const setupCmd = `printf 'setup|%s|%s|%s\\n' "$AGENT_OS_WORKTREE" "$AGENT_OS_PROJECT_DIR" "$AGENT_OS_WORK_ITEM_ID" >> ${JSON.stringify(hookLog)} && cp "$AGENT_OS_PROJECT_DIR/.env" "$AGENT_OS_WORKTREE/.env"`;
  const cleanupCmd = `printf 'cleanup|%s|%s|%s\\n' "$AGENT_OS_WORKTREE" "$AGENT_OS_PROJECT_DIR" "$AGENT_OS_WORK_ITEM_ID" >> ${JSON.stringify(hookLog)}`;
  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    local: { projectId: 'p-hooks', worktreeDir },
    projects: [
      { id: 'p-hooks', name: 'Hooks Project', workspaceDir: repoHooks, worktree: { setupCommand: setupCmd, cleanupCommand: cleanupCmd } },
      { id: 'p-plain', name: 'Plain Project', workspaceDir: repoPlain },
    ],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'sonnet' }],
  }, root);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, FAKE_CLAUDE_AUTO_REPLY: 'done' };
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: FAKE_CLAUDE_CMD,
    env,
    worktreeSetupTimeoutMs: 5_000,
    worktreeCleanupTimeoutMs: 5_000,
  });

  const runBriefSession = async (projectId, title, projectOverride) => {
    const item = store.createWorkItem({ projectId, template: 'session', title, goal: title, workspaceMode: 'worktree' });
    const [stage] = store.listStageTasks(item.id);
    store.claimStage(stage.id, 'core', 90_000, 'claude');
    const claimed = store.getStageTask(stage.id);
    const project = projectOverride ?? config.projects.find(p => p.id === projectId);
    const ac = new AbortController();
    const runPromise = executor.run({
      workItem: item,
      stage: claimed,
      project,
      agent: config.agents[0],
      approvals: [],
      signal: ac.signal,
    });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const view = executor.session(claimed);
      if (view.worktree && view.rounds.some(r => r.state !== 'running')) break;
      await new Promise(r => setTimeout(r, 40));
    }
    await executor.stopForArchive(claimed);
    ac.abort(new Error('test stop'));
    await runPromise.catch(() => {});
    store.markNeedsAttention(stage.id, 'core', 'idle');
    return { item, stage: store.getStageTask(stage.id), project };
  };

  // 有钩子项目：创建时执行 setupCommand（收到三项环境变量并复制 .env）
  const sHooks = await runBriefSession('p-hooks', 'hooks-session');
  const viewHooks1 = executor.session(sHooks.stage);
  assert.equal(viewHooks1.workspace?.hookError, undefined);
  assert.equal(readFileSync(join(viewHooks1.worktree, '.env'), 'utf8'), 'SECRET=from-hooks-project\n');
  let events = readFileSync(hookLog, 'utf8').trim().split('\n');
  assert.equal(events.length, 1);
  assert.equal(events[0], `setup|${realpathSync(viewHooks1.worktree)}|${realpathSync(repoHooks)}|${sHooks.item.id}`);

  // 卸载前自动执行 cleanupCommand
  const unloadRes = await executor.unloadSessionWorktree(sHooks.item, sHooks.stage, sHooks.project, 'archive', { strictExternal: true });
  assert.equal(unloadRes.unloaded, true);
  assert.equal(unloadRes.hookError, undefined);
  events = readFileSync(hookLog, 'utf8').trim().split('\n');
  assert.equal(events.length, 2);
  assert.equal(events[1], `cleanup|${viewHooks1.worktree}|${realpathSync(repoHooks)}|${sHooks.item.id}`);

  // 原路径复水后再次自动执行 setupCommand
  const rehydrateRes = await executor.rehydrateSessionWorktree(sHooks.item, sHooks.stage, sHooks.project);
  assert.equal(rehydrateRes.rehydrated, true);
  assert.equal(rehydrateRes.hookError, undefined);
  assert.equal(readFileSync(join(rehydrateRes.worktree, '.env'), 'utf8'), 'SECRET=from-hooks-project\n');
  events = readFileSync(hookLog, 'utf8').trim().split('\n');
  assert.equal(events.length, 3);
  assert.equal(events[2], `setup|${rehydrateRes.worktree}|${realpathSync(repoHooks)}|${sHooks.item.id}`);

  // 删除 Worktree 前触发 cleanupCommand
  await executor.cleanupSession(sHooks.item, sHooks.stage, sHooks.project, { removeWorktree: true });
  events = readFileSync(hookLog, 'utf8').trim().split('\n');
  assert.equal(events.length, 4);
  assert.equal(events[3], `cleanup|${rehydrateRes.worktree}|${realpathSync(repoHooks)}|${sHooks.item.id}`);

  // 未配置钩子的项目：不隐式复制 .env，不产生额外错误
  const sPlain = await runBriefSession('p-plain', 'plain-session');
  const viewPlain = executor.session(sPlain.stage);
  assert.equal(existsSync(join(viewPlain.worktree, '.env')), false, 'unconfigured project must never implicitly copy .env');
  assert.equal(viewPlain.workspace?.hookError, undefined);

  // 钩子失败时：写入 local.json.hookError 并在 session.workspace.hookError 暴露，不阻塞会话与后续修复重试
  const brokenProject = { ...config.projects[0], worktree: { setupCommand: 'echo "npm install failed" >&2; exit 7', cleanupCommand: 'echo "cleanup boom" >&2; exit 9' } };
  const sBroken = await runBriefSession('p-hooks', 'broken-hook-session', brokenProject);
  const viewBroken = executor.session(sBroken.stage);
  assert.match(viewBroken.workspace?.hookError ?? '', /setupCommand.*退出码 7.*npm install failed/);
  const brokenUnload = await executor.unloadSessionWorktree(sBroken.item, sBroken.stage, brokenProject, 'manual', { strictExternal: true });
  assert.equal(brokenUnload.unloaded, true, 'cleanupCommand failure still unloads cleanly and surfaces hookError');
  assert.match(brokenUnload.hookError ?? '', /cleanupCommand.*退出码 9.*cleanup boom/);
  assert.match(executor.session(sBroken.stage).workspace?.hookError ?? '', /cleanupCommand.*退出码 9/);
  // 修复配置后复水成功，hookError 自动清除
  const fixedRehydrate = await executor.rehydrateSessionWorktree(sBroken.item, sBroken.stage, config.projects[0]);
  assert.equal(fixedRehydrate.rehydrated, true);
  assert.equal(fixedRehydrate.hookError, undefined);
  assert.equal(executor.session(sBroken.stage).workspace?.hookError, undefined);

  // 3. SetupService 保存、回显与清除 project.worktree 钩子（即使该项目已有历史工作项也允许编辑钩子）
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    executor: 'local',
    dataDir,
    local: { projectId: 'p-hooks', worktreeDir },
    projects: [{ id: 'p-hooks', name: 'Hooks Project', workspaceDir: repoHooks }],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'sonnet' }],
  }, null, 2));
  const setup = new SetupService(configPath, config, store, {});
  const initialView = setup.view();
  assert.equal(initialView.projects[0].worktree, undefined);
  const saved = setup.save({
    kind: 'project',
    mode: 'edit',
    expectedId: 'p-hooks',
    revision: initialView.revision,
    project: {
      id: 'p-hooks',
      name: 'Hooks Project',
      workspaceDir: repoHooks,
      repositoryUrl: '',
      baseBranch: 'main',
      issuesEnabled: false,
      worktreeSetupCommand: 'cp "$AGENT_OS_PROJECT_DIR/.env" .env',
      worktreeCleanupCommand: 'echo bye',
    },
  });
  assert.deepEqual(saved.projects[0].worktree, {
    setupCommand: 'cp "$AGENT_OS_PROJECT_DIR/.env" .env',
    cleanupCommand: 'echo bye',
  });
  const cleared = setup.save({
    kind: 'project',
    mode: 'edit',
    expectedId: 'p-hooks',
    revision: saved.revision,
    project: {
      id: 'p-hooks',
      name: 'Hooks Project',
      workspaceDir: repoHooks,
      repositoryUrl: '',
      baseBranch: 'main',
      issuesEnabled: false,
      worktreeSetupCommand: null,
      worktreeCleanupCommand: null,
    },
  });
  assert.equal(cleared.projects[0].worktree, undefined);
});

test('WT-06: 4-kind inventory, async size estimation, safe & forceDirty batch cleanup, safety boundaries, and HTTP/OpenAPI contract', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt06-inv-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  initRepo(repoA);
  initRepo(repoB);
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  mkdirSync(worktreeDir, { recursive: true });

  const openApi = buildOpenApiDocument('1.0.0');
  assert.ok(openApi.paths['/api/v1/cockpit/worktrees']?.get, 'OpenAPI documents GET /cockpit/worktrees');
  assert.ok(openApi.paths['/api/v1/cockpit/worktrees/cleanup']?.post, 'OpenAPI documents POST /cockpit/worktrees/cleanup');
  assert.ok(openApi.components.schemas.WorktreeInventoryResponse, 'OpenAPI exports WorktreeInventoryResponse');
  assert.ok(openApi.components.schemas.WorktreeCleanupResult, 'OpenAPI exports WorktreeCleanupResult');

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    local: { projectId: 'proj-a', worktreeDir },
    projects: [
      { id: 'proj-a', name: 'Project A', workspaceDir: repoA },
      { id: 'proj-b', name: 'Project B', workspaceDir: repoB },
    ],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'sonnet' }],
  }, root);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const executor = new LocalStageExecutor({ dataDir, worktreeDir });
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    cockpit: { executor, projectId: 'proj-a', agents: config.agents, dataDir },
  });
  t.after(() => { try { server.closeAllConnections(); server.close(); } catch {} });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  const seedSession = (projectId, title, opts = {}) => {
    const project = config.projects.find(p => p.id === projectId);
    const item = store.createWorkItem({ projectId, template: 'session', title, goal: title, workspaceMode: 'worktree' });
    const [stage] = store.listStageTasks(item.id);
    store.claimStage(stage.id, 'core', 90_000, 'claude');
    const claimed = store.getStageTask(stage.id);
    const prepared = executor.worktrees.prepareForRun({ workItem: item, project });
    const controlDir = join(dataDir, 'control', `${stage.id}-a${claimed.attempts}`);
    mkdirSync(controlDir, { recursive: true });
    const record = {
      engine: 'claude-code', agentId: 'claude', projectWorkspaceDir: project.workspaceDir,
      workspaceMode: 'worktree', worktree: prepared.worktree, isGitRepo: true,
      base: prepared.base, worktreeState: 'mounted', controlDir, sessionId: `sid-${item.id}`,
      ...(opts.handedOffAt ? { handedOffAt: opts.handedOffAt } : {}),
      ...(opts.userBranch ? { branch: opts.userBranch, userBranch: opts.userBranch } : {}),
    };
    writeFileSync(join(controlDir, 'local.json'), JSON.stringify(record));
    if (!opts.keepClaimed) store.markNeedsAttention(stage.id, 'core', 'idle');
    if (opts.pinned) store.setWorktreePinned(item.id, true, 'admin');
    return { item, stage: store.getStageTask(stage.id), worktree: prepared.worktree, controlDir };
  };

  // ① active：空闲零改动、运行中（豁免）、外部终端占用（豁免）、用户具名分支（绝不被当作 legacy_branch）
  const activeClean = seedSession('proj-a', 'active-clean');
  const activeLive = seedSession('proj-a', 'active-live', { keepClaimed: true });
  const activeExternal = seedSession('proj-a', 'active-external', { handedOffAt: new Date().toISOString() });
  const activeUserBranch = seedSession('proj-a', 'active-user-branch');
  git(activeUserBranch.worktree, 'switch', '-c', 'agent-os/my-named-feature-123456');
  const ubRec = JSON.parse(readFileSync(join(activeUserBranch.controlDir, 'local.json'), 'utf8'));
  ubRec.branch = 'agent-os/my-named-feature-123456';
  ubRec.userBranch = 'agent-os/my-named-feature-123456';
  writeFileSync(join(activeUserBranch.controlDir, 'local.json'), JSON.stringify(ubRec));
  const activeB = seedSession('proj-b', 'active-b');

  // ② legacy_flat：旧版平铺 <worktreeDir>/<uuid>（零改动 & 有脏改动）
  const flatCleanId = '11111111-1111-4111-8111-111111111111';
  const flatCleanPath = join(worktreeDir, flatCleanId);
  git(repoA, 'worktree', 'add', '--detach', flatCleanPath, 'HEAD');
  const flatDirtyId = '22222222-2222-4222-8222-222222222222';
  const flatDirtyPath = join(worktreeDir, flatDirtyId);
  git(repoA, 'worktree', 'add', '--detach', flatDirtyPath, 'HEAD');
  writeFileSync(join(flatDirtyPath, 'dirty-flat.txt'), 'uncommitted flat work\n');

  // ③ orphan：数据库已无记录的分层目录 <worktreeDir>/proj-a/<orphan-id>（干净 & 脏）
  const orphanCleanPath = join(worktreeDir, 'proj-a', 'orphan-clean-id');
  git(repoA, 'worktree', 'add', '--detach', orphanCleanPath, 'HEAD');
  const orphanDirtyPath = join(worktreeDir, 'proj-b', 'orphan-dirty-id');
  git(repoB, 'worktree', 'add', '--detach', orphanDirtyPath, 'HEAD');
  writeFileSync(join(orphanDirtyPath, 'dirty-orphan.txt'), 'orphan uncommitted\n');

  // ④ legacy_branch：历史 agent-os/<uuid> 分支（clean / merged / unmerged），外加一个用户具名分支（不应出现在 legacy_branch）
  const brClean = 'agent-os/33333333-3333-4333-8333-333333333333';
  const brMerged = 'agent-os/44444444-4444-4444-8444-444444444444';
  const brUnmerged = 'agent-os/55555555-5555-4555-8555-555555555555';
  git(repoA, 'branch', brClean, 'HEAD');
  // 构造 merged 分支：建分支并提交，再合入 main，然后让 main 再往前一步，使 brMerged 成为祖先提交（merged）
  git(repoA, 'checkout', '-b', brMerged);
  writeFileSync(join(repoA, 'merged-file.txt'), 'merged\n');
  git(repoA, 'add', '.');
  git(repoA, 'commit', '-m', 'merged branch work');
  git(repoA, 'checkout', 'main');
  git(repoA, 'merge', '--no-ff', brMerged, '-m', 'merge brMerged');
  // 构造 unmerged 分支：有 1 个未合并提交
  git(repoA, 'checkout', '-b', brUnmerged);
  writeFileSync(join(repoA, 'unmerged-file.txt'), 'unmerged\n');
  git(repoA, 'add', '.');
  git(repoA, 'commit', '-m', 'unmerged branch work');
  git(repoA, 'checkout', 'main');
  // 另造一个用户分支（非 UUID 且记录在 activeUserBranch）
  git(repoA, 'branch', 'feat/user-keep', 'HEAD');

  // 1. GET /api/v1/cockpit 报告 legacyCleanupCount > 0
  const cockpitRes = await req('GET', '/cockpit');
  assert.equal(cockpitRes.status, 200);
  assert.ok(cockpitRes.body.project.legacyCleanupCount >= 6, `expected legacyCleanupCount >= 6, got ${cockpitRes.body.project.legacyCleanupCount}`);

  // 2. GET /api/v1/cockpit/worktrees 跨项目与按项目筛选盘点四类条目
  const allInv = await req('GET', '/cockpit/worktrees');
  assert.equal(allInv.status, 200);
  assert.equal(allInv.body.settings.worktreeDir, worktreeDir);
  assert.ok(allInv.body.settings.mountedCount >= 5);
  const byKind = kind => allInv.body.items.filter(i => i.kind === kind);
  assert.ok(byKind('active').some(i => i.workItemId === activeClean.item.id && i.safeDefault === true));
  assert.ok(byKind('active').some(i => i.workItemId === activeLive.item.id && i.liveProcess === true && i.safeDefault === false));
  assert.ok(byKind('active').some(i => i.workItemId === activeExternal.item.id && i.externalProcess === true && i.safeDefault === false));
  assert.ok(byKind('active').some(i => i.workItemId === activeB.item.id && i.projectId === 'proj-b'));
  assert.ok(byKind('legacy_flat').some(i => i.path === realpathSync(flatCleanPath) && i.safeDefault === true && i.sizeBytes > 0));
  assert.ok(byKind('legacy_flat').some(i => i.path === realpathSync(flatDirtyPath) && i.changeStatus.kind === 'dirty' && i.safeDefault === false));
  assert.ok(byKind('orphan').some(i => i.path === realpathSync(orphanCleanPath) && i.projectId === 'proj-a' && i.safeDefault === true));
  assert.ok(byKind('orphan').some(i => i.path === realpathSync(orphanDirtyPath) && i.projectId === 'proj-b' && i.changeStatus.kind === 'dirty' && i.safeDefault === false));
  assert.ok(byKind('legacy_branch').some(i => i.branch === brClean && i.safeDefault === true));
  assert.ok(byKind('legacy_branch').some(i => i.branch === brMerged && i.changeStatus.kind === 'merged' && i.safeDefault === true));
  assert.ok(byKind('legacy_branch').some(i => i.branch === brUnmerged && i.changeStatus.kind === 'unmerged' && i.safeDefault === false));
  // 用户具名分支（无论是 feat/* 还是 agent-os/my-named-feature-*）绝不出现在 legacy_branch
  assert.equal(byKind('legacy_branch').some(i => i.branch === 'feat/user-keep' || i.branch === 'agent-os/my-named-feature-123456'), false);

  // 按 projectId 过滤仅返回 proj-a
  const projAInv = await req('GET', '/cockpit/worktrees?projectId=proj-a');
  assert.equal(projAInv.status, 200);
  assert.ok(projAInv.body.items.every(i => i.projectId === 'proj-a'));
  assert.equal((await req('GET', '/cockpit/worktrees?projectId=no-such-proj')).status, 404);

  // 3. 安全边界测试：不传 forceDirty 时，同时提交安全项 + 脏项 + 未合并分支 + 运行中 + 外部占用 + 主仓库路径 + 用户分支
  const mixedRes = await req('POST', '/cockpit/worktrees/cleanup', {
    targets: [
      { kind: 'legacy_flat', projectId: 'proj-a', path: flatCleanPath },
      { kind: 'legacy_flat', projectId: 'proj-a', path: flatDirtyPath },
      { kind: 'orphan', projectId: 'proj-a', path: orphanCleanPath },
      { kind: 'legacy_branch', projectId: 'proj-a', branch: brClean },
      { kind: 'legacy_branch', projectId: 'proj-a', branch: brMerged },
      { kind: 'legacy_branch', projectId: 'proj-a', branch: brUnmerged },
      { kind: 'legacy_branch', projectId: 'proj-a', branch: 'agent-os/my-named-feature-123456' },
      { kind: 'active', projectId: 'proj-a', path: activeLive.worktree, workItemId: activeLive.item.id },
      { kind: 'active', projectId: 'proj-a', path: activeExternal.worktree, workItemId: activeExternal.item.id },
      { kind: 'orphan', projectId: 'proj-a', path: repoA },
    ],
    forceDirty: false,
  });
  assert.equal(mixedRes.status, 200);
  assert.equal(mixedRes.body.cleaned.length, 4, 'only flatClean, orphanClean, brClean, brMerged should be cleaned');
  assert.equal(mixedRes.body.skipped.length, 6, 'dirty, unmerged, userBranch, live, external, and repoA must be skipped');
  assert.ok(mixedRes.body.freedBytes > 0);
  assert.equal(existsSync(flatCleanPath), false);
  assert.equal(existsSync(orphanCleanPath), false);
  assert.throws(() => git(repoA, 'rev-parse', '--verify', `refs/heads/${brClean}`));
  assert.throws(() => git(repoA, 'rev-parse', '--verify', `refs/heads/${brMerged}`));
  // 所有受保护项全部完好无损
  assert.equal(existsSync(flatDirtyPath), true);
  assert.equal(existsSync(activeLive.worktree), true);
  assert.equal(existsSync(activeExternal.worktree), true);
  assert.equal(existsSync(repoA), true);
  assert.ok(git(repoA, 'rev-parse', '--verify', `refs/heads/${brUnmerged}`));
  assert.ok(git(repoA, 'rev-parse', '--verify', 'refs/heads/agent-os/my-named-feature-123456'));

  // 4. 显式 forceDirty: true 可清理脏目录与未合并分支（但仍严格拒绝 live / external / outside-root / userBranch）
  const forceRes = await req('POST', '/cockpit/worktrees/cleanup', {
    targets: [
      { kind: 'legacy_flat', projectId: 'proj-a', path: flatDirtyPath },
      { kind: 'orphan', projectId: 'proj-b', path: orphanDirtyPath },
      { kind: 'legacy_branch', projectId: 'proj-a', branch: brUnmerged },
      { kind: 'active', projectId: 'proj-a', path: activeClean.worktree, workItemId: activeClean.item.id },
      { kind: 'active', projectId: 'proj-a', path: activeLive.worktree, workItemId: activeLive.item.id },
    ],
    forceDirty: true,
  });
  assert.equal(forceRes.status, 200);
  assert.equal(forceRes.body.cleaned.length, 4);
  assert.equal(forceRes.body.skipped.length, 1);
  assert.equal(existsSync(flatDirtyPath), false);
  assert.equal(existsSync(orphanDirtyPath), false);
  assert.equal(existsSync(activeClean.worktree), false);
  assert.equal(existsSync(activeLive.worktree), true);
  assert.throws(() => git(repoA, 'rev-parse', '--verify', `refs/heads/${brUnmerged}`));
  // activeClean 清理后其 local.json 同步标记为 unloaded
  const activeCleanRec = JSON.parse(readFileSync(join(activeClean.controlDir, 'local.json'), 'utf8'));
  assert.equal(activeCleanRec.worktreeState, 'unloaded');
  // git worktree list 无 prunable 残留
  assert.doesNotMatch(git(repoA, 'worktree', 'list', '--porcelain'), /prunable/);
});

test('WT-07: Local -> Worktree same-project same-Agent handoff (includeLocalDirty true/false, switch Agent, idempotency, non-Git rejection)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wt07-l2w-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const gitRepo = join(root, 'git-repo');
  const nonGitDir = join(root, 'plain-dir');
  initRepo(gitRepo);
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(nonGitDir, 'notes.txt'), 'plain notes\n');

  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktrees');
  const claudeHome = join(root, 'claude-home');
  mkdirSync(claudeHome, { recursive: true });

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir,
    local: { projectId: 'p-git', worktreeDir },
    projects: [
      { id: 'p-git', name: 'Git Project', workspaceDir: gitRepo },
      { id: 'p-plain', name: 'Plain Project', workspaceDir: nonGitDir },
    ],
    agents: [
      { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'sonnet' },
      { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'gpt-5-codex' },
    ],
  }, root);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    command: FAKE_CLAUDE_CMD,
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, FAKE_CLAUDE_AUTO_REPLY: '方案讨论完毕' },
  });
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    controls: {
      requestedAgentsReason: () => undefined,
      workItemControls: () => undefined,
      retryWorkItem: async () => { throw new Error('unused'); },
      stopWorkItem: async () => { throw new Error('unused'); },
      resumeWorkItem: async () => { throw new Error('unused'); },
      instructWorkItem: async () => { throw new Error('unused'); },
      decideInstruction: async () => { throw new Error('unused'); },
    },
    cockpit: { executor, projectId: 'p-git', agents: config.agents, dataDir },
  });
  t.after(() => { try { server.closeAllConnections(); server.close(); } catch {} });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  // 运行一个真实 Local 会话完成第 1 轮讨论
  const localItem = store.createWorkItem({
    projectId: 'p-git',
    template: 'session',
    title: '讨论重构方案',
    goal: '先在本地讨论重构方案',
    requestedAgents: { develop: 'claude' },
    workspaceMode: 'local',
  });
  const [stage] = store.listStageTasks(localItem.id);
  store.claimStage(stage.id, 'core', 90_000, 'claude');
  const claimed = store.getStageTask(stage.id);
  const ac = new AbortController();
  const runPromise = executor.run({
    workItem: localItem,
    stage: claimed,
    project: config.projects[0],
    agent: config.agents[0],
    approvals: [],
    signal: ac.signal,
  });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const view = executor.session(claimed);
    if (view.rounds.length >= 1 && view.rounds[0].state !== 'running') break;
    await new Promise(r => setTimeout(r, 40));
  }
  await executor.stopForArchive(claimed);
  ac.abort(new Error('done round 1'));
  await runPromise.catch(() => {});
  store.markNeedsAttention(stage.id, 'core', 'idle');

  // 在主仓库制造未提交修改与未跟踪新文件
  writeFileSync(join(gitRepo, 'README.md'), 'local uncommitted edit\n');
  writeFileSync(join(gitRepo, 'draft-local.txt'), 'untracked local draft\n');

  // 1. 普通转交（不带 workspaceMode: 'worktree'）仍然禁止同 Agent
  const plainSameAgent = await req('POST', `/stages/${stage.id}/handoff?attempt=1`, {
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    agentId: 'claude',
    round: 1,
  });
  assert.equal(plainSameAgent.status, 400);

  // 2. Local -> Worktree 同 Agent + includeLocalDirty: true：成功在同项目开出 Worktree 并带入主仓库未提交改动
  const dirtyReqId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dirtyRes = await req('POST', `/stages/${stage.id}/handoff?attempt=1`, {
    requestId: dirtyReqId,
    agentId: 'claude',
    round: 1,
    workspaceMode: 'worktree',
    includeLocalDirty: true,
    allowSameAgent: true,
    note: '带入本地草稿继续改代码',
  });
  assert.equal(dirtyRes.status, 201, JSON.stringify(dirtyRes.body));
  assert.equal(dirtyRes.body.created, true);
  const dirtyWi = dirtyRes.body.workItem;
  assert.equal(dirtyWi.projectId, 'p-git');
  assert.equal(dirtyWi.workspaceMode, 'worktree');
  assert.equal(dirtyWi.requestedAgents.develop, 'claude');
  assert.equal(dirtyWi.sessionSource.workItemId, localItem.id);
  assert.match(dirtyWi.goal, /已将主仓库当时的未提交改动一并冻结带入新工作区/);

  // 幂等重试返回 200 created: false
  const dirtyRetry = await req('POST', `/stages/${stage.id}/handoff?attempt=1`, {
    requestId: dirtyReqId,
    agentId: 'claude',
    round: 1,
    workspaceMode: 'worktree',
    includeLocalDirty: true,
    allowSameAgent: true,
    note: '带入本地草稿继续改代码',
  });
  assert.equal(dirtyRetry.status, 200);
  assert.equal(dirtyRetry.body.created, false);
  assert.equal(dirtyRetry.body.workItem.id, dirtyWi.id);

  // 实际为新会话准备 Worktree，验证新目录包含主仓库当时的未提交修改与新增文件，且主仓库保持不动
  const dirtyPrepared = executor.worktrees.prepareForRun({ workItem: dirtyWi, project: config.projects[0] });
  assert.equal(dirtyPrepared.workspaceMode, 'worktree');
  assert.equal(readFileSync(join(dirtyPrepared.worktree, 'README.md'), 'utf8'), 'local uncommitted edit\n');
  assert.equal(readFileSync(join(dirtyPrepared.worktree, 'draft-local.txt'), 'utf8'), 'untracked local draft\n');
  assert.equal(git(dirtyPrepared.worktree, 'branch', '--show-current'), '', 'Detached HEAD with zero auto branch');

  // 3. Local -> Worktree 同 Agent + includeLocalDirty: false：基于主仓库干净 HEAD，不带入主仓库脏改动
  const cleanRes = await req('POST', `/stages/${stage.id}/handoff?attempt=1`, {
    requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    agentId: 'claude',
    round: 1,
    workspaceMode: 'worktree',
    includeLocalDirty: false,
    allowSameAgent: true,
  });
  assert.equal(cleanRes.status, 201);
  const cleanWi = cleanRes.body.workItem;
  assert.equal(cleanWi.projectId, 'p-git');
  assert.equal(cleanWi.workspaceMode, 'worktree');
  assert.equal(cleanWi.requestedAgents.develop, 'claude');
  assert.match(cleanWi.goal, /基于主仓库干净 HEAD 创建/);
  const cleanPrepared = executor.worktrees.prepareForRun({ workItem: cleanWi, project: config.projects[0] });
  assert.equal(readFileSync(join(cleanPrepared.worktree, 'README.md'), 'utf8'), 'main content\n');
  assert.equal(existsSync(join(cleanPrepared.worktree, 'draft-local.txt')), false);
  // 主仓库自身未提交改动完好无损
  assert.equal(readFileSync(join(gitRepo, 'README.md'), 'utf8'), 'local uncommitted edit\n');
  assert.equal(readFileSync(join(gitRepo, 'draft-local.txt'), 'utf8'), 'untracked local draft\n');

  // 4. Local -> Worktree 同时换 Agent（claude -> codex）
  const switchAgentRes = await req('POST', `/stages/${stage.id}/handoff?attempt=1`, {
    requestId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    agentId: 'codex',
    round: 1,
    workspaceMode: 'worktree',
    includeLocalDirty: false,
  });
  assert.equal(switchAgentRes.status, 201);
  assert.equal(switchAgentRes.body.workItem.requestedAgents.develop, 'codex');

  // 5. 非 Git 项目的 Local 会话拒绝 Local -> Worktree 转出
  const plainItem = store.createWorkItem({ projectId: 'p-plain', template: 'session', title: 'plain-local', goal: 'plain', workspaceMode: 'local' });
  const [plainStage] = store.listStageTasks(plainItem.id);
  store.claimStage(plainStage.id, 'core', 90_000, 'claude');
  const plainClaimed = store.getStageTask(plainStage.id);
  const plainDir = join(dataDir, 'control', `${plainStage.id}-a${plainClaimed.attempts}`);
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, 'local.json'), JSON.stringify({
    engine: 'claude-code', agentId: 'claude', projectWorkspaceDir: nonGitDir,
    workspaceMode: 'local', worktree: nonGitDir, isGitRepo: false,
    controlDir: plainDir, sessionId: 'sid-plain',
  }));
  store.markNeedsAttention(plainStage.id, 'core', 'idle');
  assert.throws(
    () => executor.prepareSessionHandoff(plainItem, store.getStageTask(plainStage.id), config.projects[1], 1, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'claude', '', { workspaceMode: 'worktree', includeLocalDirty: false }),
    /非 Git 目录/,
  );

  // 6. Handoff 幂等校验：修改 includeLocalDirty 或软删除目标后复用同一 requestId 返回 409（不抛 SQLITE_CONSTRAINT_UNIQUE）
  const mismatchRetry = await req('POST', `/stages/${stage.id}/handoff?attempt=1`, {
    requestId: dirtyReqId,
    agentId: 'claude',
    round: 1,
    workspaceMode: 'worktree',
    includeLocalDirty: false,
    allowSameAgent: true,
    note: '带入本地草稿继续改代码',
  });
  assert.equal(mismatchRetry.status, 409);

  store.deleteSessionWorkItem(dirtyWi.id, 'admin');
  const deletedRetry = await req('POST', `/stages/${stage.id}/handoff?attempt=1`, {
    requestId: dirtyReqId,
    agentId: 'claude',
    round: 1,
    workspaceMode: 'worktree',
    includeLocalDirty: true,
    allowSameAgent: true,
    note: '带入本地草稿继续改代码',
  });
  assert.equal(deletedRetry.status, 409);
  assert.match(deletedRetry.body.error ?? '', /已被删除/);
});

test('Code Review P0/P1/P2 regressions: path containment, rehydrate safety, apply git config/subdir, hook secrets, session-files, SetupService, OpenAPI', async t => {
  const { readGitTreeFile, WorktreeFileError } = await import('../src/task-center/session-files.ts');
  const { mergeSetupOverlay } = await import('../src/task-center/setup-overrides.ts');
  const { buildOpenApiDocument } = await import('../src/task-center/api-contract.ts');

  const root = mkdtempSync(join(tmpdir(), 'wt-review-reg-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  // 1. OpenAPI components.schemas 注册了 SessionWorkspace（无悬空 $ref）
  const openApi = buildOpenApiDocument('1.0.0');
  assert.ok(openApi.components.schemas.SessionWorkspace, 'SessionWorkspace schema registered');
  assert.ok(openApi.paths['/api/v1/cockpit/worktrees'].get.responses[404], 'GET /worktrees documents 404');

  // 2. P0 #2: worktreeDir 尚未创建时 resolveDeleteTarget/removeWorktree 绝不绕过 managedRoot 边界
  const repoDir = join(root, 'repo');
  initRepo(repoDir);
  const nonExistentWtRoot = join(root, 'never-created-wt-root');
  const outsideVictim = join(root, 'outside-victim');
  mkdirSync(outsideVictim, { recursive: true });
  writeFileSync(join(outsideVictim, 'keep.txt'), 'precious\n');
  const mgrUncreated = new LocalWorktreeManager(nonExistentWtRoot);
  const proj = { id: 'p-reg', name: 'Reg', workspaceDir: repoDir, maxConcurrency: 1, models: {}, baseRef: 'HEAD', egress: { allow: [] }, delivery: {}, ci: { pollIntervalMs: 15000, timeoutMs: 1800000, noChecksGraceMs: 120000 }, limits: { silentTimeoutMs: 600000, maxDurationMs: 3600000 } };
  const fakeItem = { id: 'wi-outside', projectId: 'p-reg', template: 'session', workspaceMode: 'worktree', title: 't', goal: 'g' };
  const previewOutside = mgrUncreated.inspectDeleteWorktree(fakeItem, proj, { workspaceMode: 'worktree', worktree: outsideVictim }, false);
  assert.equal(previewOutside?.defaultRemove, false);
  assert.throws(() => mgrUncreated.removeWorktree(fakeItem, proj, { workspaceMode: 'worktree', worktree: outsideVictim }), /不在配置/);
  assert.equal(existsSync(join(outsideVictim, 'keep.txt')), true, 'outside directory untouched');

  // 3. P0 #1: cleanupWorktrees 拒绝项目容器目录、worktree 子目录、符号链接与不匹配的 workItemId
  const wtRoot = join(root, 'wt-root');
  const mgr = new LocalWorktreeManager(wtRoot);
  const activeItem = { id: 'wi-active', projectId: 'p-reg', template: 'session', workspaceMode: 'worktree', title: 'active', goal: 'g' };
  const preparedActive = mgr.prepareForRun({ workItem: activeItem, project: proj });
  mkdirSync(join(preparedActive.worktree, 'src'), { recursive: true });
  writeFileSync(join(preparedActive.worktree, 'src', 'app.ts'), 'export const x = 1;\n');
  const orphanDir = join(wtRoot, 'orphan-dir');
  mkdirSync(orphanDir, { recursive: true });
  const localItem = { id: 'wi-local', projectId: 'p-reg', template: 'session', workspaceMode: 'local', title: 'local', goal: 'g' };
  const symLinkPath = join(wtRoot, 'sym-escape');
  const { symlinkSync } = await import('node:fs');
  symlinkSync(outsideVictim, symLinkPath);

  let callbackCalledForLocal = false;
  const cleanupRes = await mgr.cleanupWorktrees({
    projects: [proj],
    sessions: [
      { workItem: activeItem, record: { workspaceMode: 'worktree', worktree: preparedActive.worktree, base: preparedActive.base }, liveProcess: true, externalProcess: false },
      { workItem: localItem, record: { workspaceMode: 'local', worktree: repoDir }, liveProcess: false, externalProcess: false },
    ],
    targets: [
      { kind: 'orphan', path: join(wtRoot, 'p-reg') },
      { kind: 'orphan', path: join(preparedActive.worktree, 'src') },
      { kind: 'orphan', path: symLinkPath },
      { kind: 'orphan', path: orphanDir, workItemId: localItem.id },
    ],
    forceDirty: true,
    onSessionDirectoryRemoved: ({ workItemId }) => {
      if (workItemId === localItem.id) callbackCalledForLocal = true;
    },
  });
  assert.equal(cleanupRes.cleaned.length, 0);
  assert.equal(cleanupRes.skipped.length, 4);
  assert.equal(callbackCalledForLocal, false);
  assert.equal(existsSync(join(preparedActive.worktree, 'src', 'app.ts')), true, 'live worktree subdir preserved');
  assert.equal(existsSync(join(outsideVictim, 'keep.txt')), true, 'symlink target preserved');

  // 4. P0 #4 & #5: userBranch 前进时复水保留 archiveRef；CRLF / .gitattributes 仓库复水不报错
  writeFileSync(join(repoDir, '.gitattributes'), '*.txt text eol=crlf\n');
  writeFileSync(join(repoDir, 'line.txt'), 'a\nb\n');
  git(repoDir, 'add', '.gitattributes', 'line.txt');
  git(repoDir, 'commit', '-q', '-m', 'add gitattributes');
  const crlfItem = { id: 'wi-crlf', projectId: 'p-reg', template: 'session', workspaceMode: 'worktree', title: 'crlf', goal: 'g' };
  const crlfPrep = mgr.prepareForRun({ workItem: crlfItem, project: proj });
  writeFileSync(join(crlfPrep.worktree, 'line.txt'), 'a\r\nchanged\r\n');
  writeFileSync(join(crlfPrep.worktree, 'new.txt'), 'brand new\r\n');
  const crlfCtrl = join(root, 'ctrl-crlf');
  const crlfUnloaded = mgr.unloadWorktree({
    workItem: crlfItem, project: proj, record: { workspaceMode: 'worktree', worktree: crlfPrep.worktree, base: crlfPrep.base },
    controlDir: crlfCtrl, reason: 'manual', externalProcess: false,
  });
  assert.equal(crlfUnloaded.unloaded, true);
  assert.equal(crlfUnloaded.archiveDirty, true);
  const crlfRehydrated = mgr.rehydrateWorktree({
    workItem: crlfItem, project: proj, record: crlfUnloaded.nextRecord, controlDir: crlfCtrl,
  });
  assert.equal(crlfRehydrated.rehydrated, true);
  assert.equal(crlfRehydrated.restoredDirty, true);
  assert.ok(crlfRehydrated.nextRecord.rehydratedAt, 'rehydratedAt recorded');
  assert.equal(readFileSync(join(crlfRehydrated.worktree, 'new.txt'), 'utf8'), 'brand new\r\n');

  // userBranch 前进后复水保留 archiveRef 与 archiveDirty 元数据
  const brCreated = mgr.createBranch({ workItem: crlfItem, project: proj, record: crlfRehydrated.nextRecord, branchName: 'feat/moved' });
  writeFileSync(join(crlfRehydrated.worktree, 'dirty-keep.txt'), 'do not lose me\n');
  const brUnloaded = mgr.unloadWorktree({
    workItem: crlfItem, project: proj, record: brCreated.nextRecord,
    controlDir: crlfCtrl, reason: 'manual', externalProcess: false,
  });
  assert.equal(brUnloaded.archiveDirty, true);
  // 外部在 feat/moved 上追加一笔新提交
  const tmpWt = join(root, 'external-wt');
  git(repoDir, 'worktree', 'add', tmpWt, 'feat/moved');
  writeFileSync(join(tmpWt, 'ext.txt'), 'external commit\n');
  git(tmpWt, 'add', 'ext.txt');
  git(tmpWt, 'commit', '-q', '-m', 'external move');
  git(repoDir, 'worktree', 'remove', '--force', tmpWt);
  const brRehydrated = mgr.rehydrateWorktree({
    workItem: crlfItem, project: proj, record: brUnloaded.nextRecord, controlDir: crlfCtrl,
  });
  assert.equal(brRehydrated.archivePreserved, true);
  assert.ok(brRehydrated.warning);
  assert.equal(brRehydrated.nextRecord.archiveRef, brUnloaded.archiveRef, 'archiveRef metadata preserved');
  assert.ok(git(repoDir, 'rev-parse', '--verify', brUnloaded.archiveRef), 'archiveRef kept in git');

  // 5. P0 #6: diff.noprefix=true + Git 子目录项目 applyToLocal 精准应用不写错路径
  const subRepo = join(root, 'sub-repo');
  initRepo(subRepo);
  git(subRepo, 'config', 'diff.noprefix', 'true');
  const subPkg = join(subRepo, 'packages', 'app');
  mkdirSync(subPkg, { recursive: true });
  writeFileSync(join(subPkg, 'index.ts'), 'export const v = 1;\n');
  git(subRepo, 'add', '.');
  git(subRepo, 'commit', '-q', '-m', 'add pkg');
  const subProj = { ...proj, id: 'p-sub', workspaceDir: subPkg };
  const subItem = { id: 'wi-sub', projectId: 'p-sub', template: 'session', workspaceMode: 'worktree', title: 'sub', goal: 'g' };
  const subPrep = mgr.prepareForRun({ workItem: subItem, project: subProj });
  writeFileSync(join(subPrep.worktree, 'packages', 'app', 'index.ts'), 'export const v = 2;\n');
  writeFileSync(join(subPrep.worktree, 'root-note.md'), 'root level file\n');
  const subApplied = mgr.applyToLocal({
    workItem: subItem, project: subProj,
    record: { workspaceMode: 'worktree', worktree: subPrep.worktree, base: subPrep.base },
    controlDir: join(root, 'ctrl-sub'),
  });
  assert.equal(subApplied.applied, true);
  assert.equal(readFileSync(join(subPkg, 'index.ts'), 'utf8'), 'export const v = 2;\n');
  assert.equal(readFileSync(join(subRepo, 'root-note.md'), 'utf8'), 'root level file\n');
  assert.equal(existsSync(join(subRepo, 'app', 'index.ts')), false, 'noprefix did not misplace file');

  // 6. P1 #9: runLifecycleHook 剥离核心密钥变量、脱敏输出、响应 AbortSignal
  process.env.TASK_CENTER_REVIEW_TEST_SECRET = 'super-secret-value-999';
  t.after(() => { delete process.env.TASK_CENTER_REVIEW_TEST_SECRET; });
  // 假令牌在运行时拼出，仓库里不留像真凭证的字面量
  const fakeToken = ['sk', 'ant', 'fixture', 'x'.repeat(12)].join('-');
  const hookRes = await mgr.runLifecycleHook({
    kind: 'setup',
    command: `echo "secret=$TASK_CENTER_REVIEW_TEST_SECRET Bearer ${fakeToken}" >&2; exit 1`,
    worktree: subPrep.worktree,
    projectDir: subPkg,
    workItemId: subItem.id,
  });
  assert.equal(hookRes.ok, false);
  assert.doesNotMatch(hookRes.error, /super-secret-value-999/);
  assert.equal(hookRes.error.includes(fakeToken), false);
  assert.match(hookRes.error, /\[REDACTED\]/);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);
  const abortRes = await mgr.runLifecycleHook({
    kind: 'setup',
    command: 'sleep 10',
    worktree: subPrep.worktree,
    projectDir: subPkg,
    workItemId: subItem.id,
    signal: ac.signal,
  });
  assert.equal(abortRes.ok, false);
  assert.match(abortRes.error, /取消/);

  // 7. P1 #10: readGitTreeFile 在 Git 子目录生效、>1MB 文本不误判为 binary、非法 SHA 返回 404
  writeFileSync(join(subRepo, 'big.txt'), 'hello-line\n'.repeat(120_000));
  git(subRepo, 'add', 'big.txt');
  git(subRepo, 'commit', '-q', '-m', 'add big text');
  const subHeadTree = git(subRepo, 'rev-parse', 'HEAD^{tree}');
  const bigRead = readGitTreeFile(subPkg, subHeadTree, subPrep.worktree, 'big.txt');
  assert.equal(bigRead.kind, 'text');
  assert.equal(bigRead.truncated, true);
  assert.throws(() => readGitTreeFile(subPkg, 'not-a-sha', subPrep.worktree, 'big.txt'), err => err instanceof WorktreeFileError && err.status === 404);

  // 8. P1 #5: mergeSetupOverlay 不原地修改入参 overlay，且 SetupService 清空 worktree 后再改项目名不会复活基线 hook
  const overlaySample = { revision: 'r1', connections: [], agents: [], projects: [{ id: 'p-new', name: 'N', worktree: null }], secrets: {} };
  mergeSetupOverlay({ projects: [] }, overlaySample);
  assert.equal(overlaySample.projects[0].worktree, null, 'overlay object was not mutated in place');

  const setupDir = join(root, 'setup-test');
  mkdirSync(setupDir, { recursive: true });
  const cfgPath = join(setupDir, 'config.json');
  const setupDataDir = join(setupDir, 'data');
  const rawBaseCfg = {
    dataDir: setupDataDir,
    projects: [{
      id: 'p-setup',
      name: 'Setup Proj',
      workspaceDir: repoDir,
      worktree: { setupCommand: 'echo base-hook' },
    }],
    agents: [{ id: 'claude', role: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'claude-sonnet-4-6', capabilities: ['develop'] }],
  };
  writeFileSync(cfgPath, JSON.stringify(rawBaseCfg, null, 2));
  const parsedSetupCfg = parseTaskCenterConfig(rawBaseCfg, setupDir);
  const setupSvc = new SetupService(cfgPath, parsedSetupCfg, 'disabled', process.env);
  const v1 = setupSvc.view();
  assert.equal(v1.projects[0].worktree?.setupCommand, 'echo base-hook');
  const v2 = setupSvc.save({
    kind: 'project',
    mode: 'edit',
    expectedId: 'p-setup',
    revision: v1.revision,
    project: { id: 'p-setup', name: 'Setup Proj', workspaceDir: repoDir, repositoryUrl: '', baseBranch: 'main', issuesEnabled: false, worktreeSetupCommand: '' },
  });
  assert.equal(v2.projects[0].worktree, undefined);
  const v3 = setupSvc.save({
    kind: 'project',
    mode: 'edit',
    expectedId: 'p-setup',
    revision: v2.revision,
    project: { id: 'p-setup', name: 'Setup Proj Renamed', workspaceDir: repoDir, repositoryUrl: '', baseBranch: 'main', issuesEnabled: false },
  });
  assert.equal(v3.projects[0].worktree, undefined, 'cleared worktree hook must not resurrect');
});
