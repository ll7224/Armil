import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import {
  LocalWorktreeManager,
  expandHomePath,
  parseScrubbedRemoteLabel,
  validateLocalProjectPath,
} from '../src/task-center/local-worktrees.ts';

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempRoot(t, prefix = 'cockpit-lp02-boundary-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return root;
}

function initGitRepo(dir, files = { 'README.md': 'hello\n' }) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'lp02@example.invalid');
  git(dir, 'config', 'user.name', 'LP02 Tester');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'initial');
  return dir;
}

test('parseScrubbedRemoteLabel strips credentials, query strings, fragments, and rejects local paths', () => {
  assert.equal(parseScrubbedRemoteLabel('https://ghp_secret123@github.com/org/repo.git'), 'github.com/org/repo');
  assert.equal(
    parseScrubbedRemoteLabel('https://user:pass@gitlab.example.com:8443/team/sub/app.git?token=xyz#top'),
    'gitlab.example.com:8443/team/sub/app',
  );
  assert.equal(parseScrubbedRemoteLabel('git@github.com:org/repo.git'), 'github.com/org/repo');
  assert.equal(parseScrubbedRemoteLabel('git@gitlab.example.com:team/sub/app.git'), 'gitlab.example.com/team/sub/app');
  assert.equal(parseScrubbedRemoteLabel('ssh://git@bitbucket.org/acme/service.git'), 'bitbucket.org/acme/service');
  assert.equal(parseScrubbedRemoteLabel('user:secret@git.internal:core/repo.git'), 'git.internal/core/repo');
  assert.equal(parseScrubbedRemoteLabel('/Users/dev/repos/local-bare.git'), undefined);
  assert.equal(parseScrubbedRemoteLabel('file:///tmp/repo.git'), undefined);
  assert.equal(parseScrubbedRemoteLabel(''), undefined);
  assert.equal(parseScrubbedRemoteLabel('https://github.com/org/../escape.git'), undefined);
  assert.equal(parseScrubbedRemoteLabel('https://github.com/org/%2e%2e/escape.git'), undefined);
});

test('validateLocalProjectPath expands ~/, rejects invalid/file/missing paths, and blocks managed worktreeDir overlap', t => {
  const root = tempRoot(t);
  const fakeHome = join(root, 'home');
  const appDir = join(fakeHome, 'code', 'my-app');
  const filePath = join(root, 'README.md');
  const worktreeRoot = join(root, 'managed-worktrees');
  const worktreeChild = join(worktreeRoot, 'proj-a', 'wi-1');
  mkdirSync(appDir, { recursive: true });
  mkdirSync(worktreeChild, { recursive: true });
  writeFileSync(filePath, 'plain file\n');

  assert.equal(expandHomePath('~/code/my-app', fakeHome), appDir);

  const okHome = validateLocalProjectPath('~/code/my-app', worktreeRoot, fakeHome);
  assert.equal(okHome.ok, true);
  assert.equal(okHome.canonicalDir, realpathSync(appDir));
  assert.equal(okHome.suggestedName, 'my-app');

  const relErr = validateLocalProjectPath('relative/dir', worktreeRoot, fakeHome);
  assert.equal(relErr.ok, false);
  assert.match(relErr.error, /绝对路径/);

  const missingErr = validateLocalProjectPath(join(root, 'does-not-exist'), worktreeRoot, fakeHome);
  assert.equal(missingErr.ok, false);
  assert.equal(missingErr.exists, false);

  const fileErr = validateLocalProjectPath(filePath, worktreeRoot, fakeHome);
  assert.equal(fileErr.ok, false);
  assert.equal(fileErr.exists, true);
  assert.equal(fileErr.isDirectory, false);

  // 拒绝托管 worktreeDir 自身、内部子目录及包含它的父目录
  for (const blocked of [worktreeRoot, worktreeChild, root]) {
    const res = validateLocalProjectPath(blocked, worktreeRoot, fakeHome);
    assert.equal(res.ok, false, `expected ${blocked} to be rejected`);
    assert.match(res.error, /托管的 Worktree 目录/);
  }
});

test('inspectProjectGit reports pathExists, scrubbed remoteLabel, fallback remote, non-Git, and Monorepo relativeSubdir', t => {
  const root = tempRoot(t);
  const manager = new LocalWorktreeManager(join(root, 'worktrees'));

  const missing = manager.inspectProjectGit(join(root, 'missing'));
  assert.deepEqual(missing, { pathExists: false, isGitRepo: false, branches: [] });

  const nonGitDir = join(root, 'notes');
  mkdirSync(nonGitDir, { recursive: true });
  assert.deepEqual(manager.inspectProjectGit(nonGitDir), { pathExists: true, isGitRepo: false, branches: [] });

  const repoDir = initGitRepo(join(root, 'monorepo'), {
    'README.md': 'root\n',
    'packages/web/index.ts': 'export const web = 1;\n',
  });
  git(repoDir, 'remote', 'add', 'origin', 'https://ghp_super_secret@github.com/acme/monorepo.git');

  const rootInfo = manager.inspectProjectGit(repoDir);
  assert.equal(rootInfo.pathExists, true);
  assert.equal(rootInfo.isGitRepo, true);
  assert.equal(rootInfo.gitRoot, realpathSync(repoDir));
  assert.equal(rootInfo.relativeSubdir, undefined);
  assert.equal(rootInfo.remoteLabel, 'github.com/acme/monorepo');

  const subInfo = manager.inspectProjectGit(join(repoDir, 'packages', 'web'));
  assert.equal(subInfo.pathExists, true);
  assert.equal(subInfo.isGitRepo, true);
  assert.equal(subInfo.gitRoot, realpathSync(repoDir));
  assert.equal(subInfo.relativeSubdir, 'packages/web');
  assert.equal(subInfo.remoteLabel, 'github.com/acme/monorepo');

  // 无 origin 时回退读取第一个 remote
  const altRepo = initGitRepo(join(root, 'alt-repo'));
  git(altRepo, 'remote', 'add', 'upstream', 'git@gitlab.example.com:team/sub/alt.git');
  const altInfo = manager.inspectProjectGit(altRepo);
  assert.equal(altInfo.remoteLabel, 'gitlab.example.com/team/sub/alt');
});

test('terminal cwd is a normalized strict subdirectory in both cold sidebar and full session views', t => {
  const root = tempRoot(t);
  const worktree = join(root, 'mono');
  const dataDir = join(root, 'data');
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees'), env: { HOME: root } });
  mkdirSync(join(worktree, 'packages', 'web 中文 '), { recursive: true });
  const cases = [
    [`${worktree}/packages/./web 中文 /`, 'packages/web 中文 '],
    [worktree, undefined],
    [`${worktree}/packages/..`, undefined],
    [undefined, undefined],
    [join(root, 'mono-other', 'web'), undefined],
    [root, undefined],
    ['packages/web', undefined],
    [`${worktree}/bad\0path`, undefined],
  ];
  for (const [index, [sessionCwd, expected]] of cases.entries()) {
    const stage = { id: `terminal-cwd-${index}`, attempts: 1, status: 'claimed', updatedAt: '2026-12-23T10:00:00Z' };
    const controlDir = join(dataDir, 'control', `${stage.id}-a1`);
    mkdirSync(controlDir, { recursive: true });
    writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
      engine: 'claude-code', controlDir, worktree, sessionCwd, startedAt: stage.updatedAt,
      // Local 模式可保留仓库内的 relativeSubdir；不能拿它替代实际 cwd。
      relativeSubdir: 'ignored/project/path', workspaceMode: sessionCwd === worktree ? 'local' : 'worktree',
    }));
    for (const view of [local.sessionSidebarSummary(stage), local.session(stage), local.sessionSidebarSummary(stage)]) {
      assert.equal(view.worktree, worktree);
      assert.equal(view.cwdRelativeToWorktree, expected, `case ${index}`);
      assert.equal(Object.hasOwn(view, 'cwdRelativeToWorktree'), expected !== undefined);
      assert.equal(Object.hasOwn(view, 'sessionCwd'), false);
    }
  }
});

test('Monorepo subdirectory project supports Local cwd, Worktree checkout with relative sessionCwd, hook env, unload/rehydrate, and applyToLocal', async t => {
  const root = tempRoot(t);
  const repoDir = initGitRepo(join(root, 'mono'), {
    'README.md': 'mono root\n',
    'packages/web/index.ts': 'export const value = 1;\n',
  });
  const subDir = join(repoDir, 'packages', 'web');
  const subSymlink = join(root, 'web-link');
  symlinkSync(subDir, subSymlink);

  const worktreeDir = join(root, 'worktrees');
  const controlDir = join(root, 'control', 'wi-mono');
  const manager = new LocalWorktreeManager(worktreeDir);
  const project = { id: 'mono-web', name: 'web', workspaceDir: subSymlink, baseRef: 'HEAD' };

  // 1. Local 模式：cwd 直接落在选中的子目录
  const localPrep = manager.prepareForRun({
    workItem: { id: 'wi-local', workspaceMode: 'local' },
    project,
  });
  assert.equal(localPrep.workspaceMode, 'local');
  assert.equal(localPrep.worktree, realpathSync(subDir));
  assert.equal(localPrep.sessionCwd, realpathSync(subDir));
  assert.equal(localPrep.relativeSubdir, 'packages/web');

  // 2. Worktree 模式：从仓库根检出，同时把 sessionCwd 定位到 <worktree>/packages/web
  const workItem = { id: 'wi-wt', workspaceMode: 'worktree' };
  const wtPrep = manager.prepareForRun({ workItem, project });
  assert.equal(wtPrep.workspaceMode, 'worktree');
  assert.equal(wtPrep.isGitRepo, true);
  assert.equal(wtPrep.relativeSubdir, 'packages/web');
  assert.equal(wtPrep.sessionCwd, join(wtPrep.worktree, 'packages', 'web'));
  assert.ok(existsSync(join(wtPrep.sessionCwd, 'index.ts')));

  // 3. Worktree setupCommand 钩子默认工作目录落在 sessionCwd，同时收到 AGENT_OS_WORKTREE 与 AGENT_OS_WORKTREE_CWD
  const hookOut = join(root, 'hook-env.txt');
  const hookRes = await manager.runLifecycleHook({
    kind: 'setup',
    command: `printf '%s\\n%s\\n%s\\n%s\\n' "$(pwd -P)" "$AGENT_OS_WORKTREE" "$AGENT_OS_WORKTREE_CWD" "$AGENT_OS_PROJECT_DIR" > '${hookOut}'`,
    worktree: wtPrep.worktree,
    sessionCwd: wtPrep.sessionCwd,
    projectDir: project.workspaceDir,
    workItemId: workItem.id,
  });
  assert.equal(hookRes.ok, true);
  const hookLines = readFileSync(hookOut, 'utf8').trim().split('\n');
  assert.equal(hookLines[0], wtPrep.sessionCwd);
  assert.equal(hookLines[1], wtPrep.worktree);
  assert.equal(hookLines[2], wtPrep.sessionCwd);
  assert.equal(hookLines[3], realpathSync(subDir));

  // 4. 在子目录中改代码 → 冻结卸载 → 校验卸载态 dirty → 复水保留 sessionCwd → Apply 回主仓库
  writeFileSync(join(wtPrep.sessionCwd, 'index.ts'), 'export const value = 42;\n');
  const record = {
    workspaceMode: 'worktree',
    worktree: wtPrep.worktree,
    sessionCwd: wtPrep.sessionCwd,
    relativeSubdir: wtPrep.relativeSubdir,
    isGitRepo: true,
    base: wtPrep.base,
    worktreeState: 'mounted',
  };

  const unloaded = manager.unloadWorktree({
    workItem,
    project,
    record,
    controlDir,
    reason: 'manual',
    externalProcess: false,
  });
  assert.equal(unloaded.unloaded, true);
  assert.equal(unloaded.snapshotSaved, true);
  assert.equal(existsSync(wtPrep.worktree), false);

  const unloadedStatus = manager.inspectChangeStatus({ workItem, project, record: unloaded.nextRecord, controlDir });
  assert.equal(unloadedStatus?.kind, 'dirty');
  assert.equal(unloadedStatus?.dirtyFiles, 1);

  const rehydrated = manager.rehydrateWorktree({ workItem, project, record: unloaded.nextRecord, controlDir });
  assert.equal(rehydrated.rehydrated, true);
  assert.equal(rehydrated.restoredDirty, true);
  assert.equal(rehydrated.nextRecord.sessionCwd, join(wtPrep.worktree, 'packages', 'web'));
  assert.equal(readFileSync(join(rehydrated.nextRecord.sessionCwd, 'index.ts'), 'utf8'), 'export const value = 42;\n');

  const applied = manager.applyToLocal({ workItem, project, record: rehydrated.nextRecord, controlDir });
  assert.equal(applied.applied, true);
  assert.equal(readFileSync(join(subDir, 'index.ts'), 'utf8'), 'export const value = 42;\n');
});
