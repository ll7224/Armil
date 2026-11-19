import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';

test('retry preserves staged, unstaged, untracked and ignored files outside normal cleanup', async t => {
  const dir=mkdtempSync(join(tmpdir(),'workspace-recovery-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),data=join(dir,'data');
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
  git('init','-q','-b','main',repo);
  writeFileSync(join(repo,'tracked'),'base\n');writeFileSync(join(repo,'.gitignore'),'ignored\n');
  git('-C',repo,'add','.');git('-C',repo,'-c','user.name=t','-c','user.email=t@t','commit','-qm','initial');
  const workspaces=new GitWorkspaces(data);
  const first=await workspaces.prepare('p',repo,'HEAD','item','first');
  writeFileSync(join(first.worktree,'tracked'),'staged\n');git('-C',first.worktree,'add','tracked');
  writeFileSync(join(first.worktree,'tracked'),'unstaged\n');writeFileSync(join(first.worktree,'untracked'),'untracked');writeFileSync(join(first.worktree,'ignored'),'ignored');
  const second=await workspaces.prepare('p',repo,'HEAD','item','second');
  assert.equal(second.baseCommit,first.baseCommit);assert.equal(second.recoveryPaths.length,1);
  const recovered=second.recoveryPaths[0];
  assert.equal(readFileSync(join(recovered,'tracked'),'utf8'),'unstaged\n');
  assert.equal(git('-C',recovered,'show',':tracked'),'staged\n');
  assert.equal(readFileSync(join(recovered,'untracked'),'utf8'),'untracked');assert.equal(readFileSync(join(recovered,'ignored'),'utf8'),'ignored');
  assert.equal(JSON.parse(readFileSync(join(dirname(recovered),'recovery.json'),'utf8')).baseCommit,first.baseCommit);
  assert.equal(readFileSync(join(second.worktree,'tracked'),'utf8'),'base\n');
  const recoveredAfterRestart=await workspaces.recoveryWorktrees('item');assert.deepEqual(recoveredAfterRestart,[recovered]);
  assert.ok(await workspaces.recoverySize()>0);
  await workspaces.removeWorkItemWorktrees('p','item');
  assert.equal(readFileSync(join(recovered,'tracked'),'utf8'),'unstaged\n');
  const afterRestart=await workspaces.prepare('p',repo,'HEAD','item','third');
  assert.deepEqual(afterRestart.recoveryPaths,[recovered]);
});

test('a detached recovery worktree created before a crash is reattached to later attempt evidence', async t => {
  const dir=mkdtempSync(join(tmpdir(),'workspace-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),data=join(dir,'data'),git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
  git('init','-q','-b','main',repo);writeFileSync(join(repo,'tracked'),'base');git('-C',repo,'add','.');
  git('-C',repo,'-c','user.name=t','-c','user.email=t@t','commit','-qm','initial');
  const workspaces=new GitWorkspaces(data);const first=await workspaces.prepare('p',repo,'HEAD','item','first');
  writeFileSync(join(first.worktree,'tracked'),'not committed');
  const recovery=join(data,'worktree-recovery','item','interrupted');mkdirSync(recovery,{recursive:true});
  const preserved=join(recovery,'worktree');writeFileSync(join(recovery,'recovery.json'),JSON.stringify({baseCommit:first.baseCommit,preservedWorktree:preserved}));
  git('-C',first.mirror,'worktree','move',first.worktree,preserved);git('-C',preserved,'switch','--detach');
  const resumed=await workspaces.prepare('p',repo,'HEAD','item','second');
  assert.deepEqual(resumed.recoveryPaths,[preserved]);assert.equal(readFileSync(join(preserved,'tracked'),'utf8'),'not committed');
});

test('modified files list staged, unstaged and deleted tracked files, but not untracked or ignored ones', async t => {
  const { fixtureGitReader } = await import('./helpers/worker-git.mjs');
  const dir=mkdtempSync(join(tmpdir(),'workspace-modified-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
  git('init','-q','-b','main',repo);
  for (const name of ['staged.js','edited.js','gone.js','中文.md']) writeFileSync(join(repo,name),'base\n');
  writeFileSync(join(repo,'.gitignore'),'dist/\n');
  git('-C',repo,'add','.');git('-C',repo,'-c','user.name=t','-c','user.email=t@t','commit','-qm','initial');
  const workspaces=new GitWorkspaces(join(dir,'data'), undefined, fixtureGitReader);
  const ws=await workspaces.prepareWorker('p',repo,'HEAD','item','a1');
  assert.deepEqual((await workspaces.inspectWorker(ws, false)).modified,[]);
  writeFileSync(join(ws.worktree,'staged.js'),'x\n');git('-C',ws.worktree,'add','staged.js');
  writeFileSync(join(ws.worktree,'edited.js'),'x\n');writeFileSync(join(ws.worktree,'中文.md'),'x\n');
  rmSync(join(ws.worktree,'gone.js'));
  writeFileSync(join(ws.worktree,'scratch.js'),'x\n');mkdirSync(join(ws.worktree,'dist'));writeFileSync(join(ws.worktree,'dist','out.js'),'x\n');
  assert.deepEqual((await workspaces.inspectWorker(ws, false)).modified.sort(),['edited.js','gone.js','staged.js','中文.md'].sort());
});

test('isolated attempts publish only a fast-forward HEAD and recover staged and dirty state across restart', async t => {
  const { fixtureGitReader } = await import('./helpers/worker-git.mjs');
  const { existsSync, lstatSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'isolated-attempt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  const data = join(dir, 'data');
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=w', '-c', 'user.email=w@test', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(source); git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, 'a'), 'base\n'); writeFileSync(join(source, '.gitignore'), 'ignored\n');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  let workspaces = new GitWorkspaces(data, undefined, fixtureGitReader);
  const ws = await workspaces.prepareWorker('p', source, 'HEAD', 'item', 'a1');
  assert.ok(lstatSync(join(ws.worktree, '.git')).isDirectory());
  assert.equal(git(ws.worktree, 'remote'), '');
  assert.equal(existsSync(join(ws.worktree, '.git/objects/info/alternates')), false);
  git(ws.worktree, 'config', 'attempt.marker', 'isolated');
  writeFileSync(join(ws.worktree, 'feature'), 'ok\n'); git(ws.worktree, 'add', '.'); git(ws.worktree, 'commit', '-qm', 'feature');
  const head = git(ws.worktree, 'rev-parse', 'HEAD');
  assert.equal((await workspaces.deliveryRange('p', 'item')).head, ws.baseCommit);
  writeFileSync(join(ws.worktree, 'a'), 'staged\n'); git(ws.worktree, 'add', 'a');
  writeFileSync(join(ws.worktree, 'a'), 'edited\n'); writeFileSync(join(ws.worktree, 'ignored'), 'saved');
  const handback = await workspaces.inspectWorker(ws, false);
  assert.deepEqual([handback.containsBase, handback.head, handback.modified], [true, head, ['a']]);
  assert.equal((await workspaces.deliveryRange('p', 'item')).head, ws.baseCommit);
  assert.throws(() => git(ws.mirror, 'config', '--get', 'attempt.marker'));
  // 上一个核心在收取结果之前停止。下一次准备恢复提交，并将索引和工作目录一起移出留存清理范围。
  workspaces = new GitWorkspaces(data, undefined, fixtureGitReader);
  const next = await workspaces.prepareWorker('p', source, 'HEAD', 'item', 'a2');
  assert.equal(next.baseCommit, head);
  assert.equal(git(next.worktree, 'status', '--porcelain'), '');
  const [recovery] = next.recoveryPaths;
  assert.equal(git(recovery, 'show', ':a'), 'staged');
  assert.equal(readFileSync(join(recovery, 'a'), 'utf8'), 'edited\n');
  assert.equal(readFileSync(join(recovery, 'ignored'), 'utf8'), 'saved');
  git(next.worktree, 'checkout', '-q', '--orphan', 'other'); git(next.worktree, 'commit', '-qm', 'unrelated');
  assert.equal((await workspaces.inspectWorker(next, false)).containsBase, false);
  await assert.rejects(workspaces.inspectWorker(next, true), /不能.*快进/);
  assert.throws(() => git(ws.mirror, 'cat-file', '-e', git(next.worktree, 'rev-parse', 'HEAD')), 'rejected objects stay outside the core mirror');
  await workspaces.removeWorkItemWorktrees('p', 'item');
  assert.equal((await workspaces.deliveryRange('p', 'item')).head, head);
  // 保留期清理不把最后一次尝试移进恢复目录：只剩 a1 留下的现场
  assert.deepEqual(await workspaces.recoveryWorktrees('item'), [recovery]);
  assert.equal(existsSync(next.worktree), false);
});

test('a worker repo that cannot be verified is moved aside with its reason instead of blocking later attempts', async t => {
  const { fixtureGitReader } = await import('./helpers/worker-git.mjs');
  const { existsSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'isolated-broken-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=w', '-c', 'user.email=w@test', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(source); git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, 'a'), 'base\n'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  const workspaces = new GitWorkspaces(join(dir, 'data'), undefined, fixtureGitReader);
  const ws = await workspaces.prepareWorker('p', source, 'HEAD', 'item', 'a1');
  // Worker 造一个通不过 fsck 的提交（时区越界）并把 HEAD 指过去
  const tree = git(ws.worktree, 'rev-parse', 'HEAD^{tree}');
  const bad = `tree ${tree}\nparent ${ws.baseCommit}\nauthor w <w@test> 1 +99999\ncommitter w <w@test> 1 +99999\n\nbroken\n`;
  const sha = execFileSync('git', ['-C', ws.worktree, 'hash-object', '--literally', '-t', 'commit', '-w', '--stdin'], { input: bad, encoding: 'utf8' }).trim();
  git(ws.worktree, 'update-ref', 'HEAD', sha);
  const next = await workspaces.prepareWorker('p', source, 'HEAD', 'item', 'a2');
  assert.equal(next.baseCommit, ws.baseCommit, 'the rejected commit never reaches the work item branch');
  assert.equal(next.recoveryPaths.length, 1);
  assert.match(JSON.parse(readFileSync(join(dirname(next.recoveryPaths[0]), 'recovery.json'), 'utf8')).reason, /提交包未通过核对/);
  assert.throws(() => git(next.mirror, 'cat-file', '-e', sha), 'the broken object stays outside the core mirror');
  // 保留期清理同样不会被它卡住
  assert.equal(await workspaces.removeWorkItemWorktrees('p', 'item'), true);
  assert.equal(existsSync(workspaces.worktreeDir('item')), false);
});

test('ignored files alone do not keep a finished attempt; retention salvages commits and frees the disk', async t => {
  const { fixtureGitReader } = await import('./helpers/worker-git.mjs');
  const { existsSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'isolated-ignored-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=w', '-c', 'user.email=w@test', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(source); git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, '.gitignore'), 'node_modules/\n'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  const workspaces = new GitWorkspaces(join(dir, 'data'), undefined, fixtureGitReader);
  const ws = await workspaces.prepareWorker('p', source, 'HEAD', 'item', 'a1');
  mkdirSync(join(ws.worktree, 'node_modules')); writeFileSync(join(ws.worktree, 'node_modules', 'dep.js'), 'x');
  const next = await workspaces.prepareWorker('p', source, 'HEAD', 'item', 'a2');
  assert.deepEqual([next.recoveryPaths, existsSync(ws.worktree)], [[], false]);
  // 最后一次尝试留下提交与未提交的改动后任务结束：清理导入提交、删除仓库，不占用恢复目录
  writeFileSync(join(next.worktree, 'feature'), 'ok\n'); git(next.worktree, 'add', '.'); git(next.worktree, 'commit', '-qm', 'feature');
  const head = git(next.worktree, 'rev-parse', 'HEAD');
  writeFileSync(join(next.worktree, 'feature'), 'uncommitted\n');
  await workspaces.removeWorkItemWorktrees('p', 'item');
  assert.equal((await workspaces.deliveryRange('p', 'item')).head, head);
  assert.deepEqual([await workspaces.recoveryWorktrees('item'), await workspaces.recoverySize(), await workspaces.worktreesSize()], [[], 0, 0]);
});

test('the Docker reader tells Worker data errors apart from Docker itself failing', async () => {
  const { dockerGitReader, WorkerGitError } = await import('../src/task-center/worker-git.ts');
  const read = result => dockerGitReader({ exec: async args => args[0] === 'run' ? result : { code: 1, stdout: '', stderr: 'No such container' } }, 'image')('/repo', 'base', '');
  await assert.rejects(read({ code: 125, stdout: '', stderr: 'daemon error' }), error => !(error instanceof WorkerGitError) && /无法启动/.test(error.message));
  await assert.rejects(read({ code: 1, stdout: '', stderr: 'fatal: bad HEAD' }), WorkerGitError);
  await assert.rejects(read({ code: 0, stdout: 'not json', stderr: '' }), WorkerGitError);
  await assert.rejects(read({ code: 0, stdout: JSON.stringify({ head: 'x', dirty: false, preserve: false, modified: [] }), stderr: '' }), WorkerGitError);
});

test('a failed or timed-out read force-removes its uniquely named container without masking the original error', async () => {
  const { dockerGitReader, WorkerGitError, GIT_INSPECT_LABEL } = await import('../src/task-center/worker-git.ts');
  const calls = [];
  const docker = { async exec(args) {
    calls.push(args);
    if (args[0] === 'run') return { code: 1, stdout: '', stderr: 'Command failed: timeout' }; // execFile 超时杀掉 docker 客户端
    throw new Error('docker rm 本身也失败了');
  } };
  const reader = dockerGitReader(docker, 'image');
  await assert.rejects(reader('/repo', 'base', ''), error => error instanceof WorkerGitError && /timeout/.test(error.message));
  await assert.rejects(reader('/repo', 'base', ''), WorkerGitError);
  const runs = calls.filter(args => args[0] === 'run');
  const names = runs.map(args => args[args.indexOf('--name') + 1]);
  assert.equal(new Set(names).size, 2, 'each read gets its own container name');
  assert.ok(runs.every(args => args.includes(`${GIT_INSPECT_LABEL}=true`)));
  assert.deepEqual(calls.filter(args => args[0] === 'rm'), names.map(name => ['rm', '--force', name]));
  // 成功的读取由 --rm 自己删除，不再多发一条 rm
  calls.length = 0;
  docker.exec = async args => { calls.push(args); return { code: 0, stdout: JSON.stringify({ head: 'a'.repeat(40), dirty: false, preserve: false, modified: [] }), stderr: '' }; };
  await dockerGitReader(docker, 'image')('/repo', 'base', '');
  assert.deepEqual(calls.map(args => args[0]), ['run']);
});

test('quarantine and inspection temp dirs live in the core-only git-tmp; leftovers from crashed processes are swept', async t => {
  const { fixtureGitReader } = await import('./helpers/worker-git.mjs');
  const { existsSync, readdirSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'git-tmp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'), data = join(dir, 'data');
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=w', '-c', 'user.email=w@test', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(source); git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, 'a'), 'base\n'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  // 崩溃留下的：已退出进程的、本进程 pid 被复用前的、旧版本建在镜像与工作项目录旁的；仍在运行的父进程的保留
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const tmp = join(data, 'git-tmp');
  for (const name of [`${deadPid}-import-x`, `${process.pid}-inspect-y`, `${process.ppid}-import-live`]) mkdirSync(join(tmp, name, 'objects'), { recursive: true });
  mkdirSync(join(data, 'core-repos', '.git-import-old'), { recursive: true });
  mkdirSync(join(data, 'worktrees-v2', 'item', '.git-import-old'), { recursive: true });
  const workspaces = new GitWorkspaces(data, undefined, fixtureGitReader);
  const ws = await workspaces.prepareWorker('p', source, 'HEAD', 'item', 'a1');
  writeFileSync(join(ws.worktree, 'b'), 'x\n'); git(ws.worktree, 'add', '.'); git(ws.worktree, 'commit', '-qm', 'feature');
  const state = await workspaces.inspectWorker(ws, true);
  assert.equal(state.commits.length, 1);
  assert.deepEqual(readdirSync(tmp), [`${process.ppid}-import-live`]);
  assert.equal(existsSync(join(data, 'core-repos', '.git-import-old')), false);
  assert.deepEqual(readdirSync(workspaces.worktreeDir('item')).filter(name => name.startsWith('.')), ['.worker-attempt.json']);
});

test('legacy migration flags branches whose recorded start disagrees with the earliest core attempt record, and import needs explicit acknowledgement', async t => {
  const { crossCheckBases, assertAcknowledged } = await import('../src/task-center/legacy-mirror.ts');
  const dir = mkdtempSync(join(tmpdir(), 'legacy-crosscheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = c => c.repeat(40);
  const record = (kind, stage, n, body) => {
    mkdirSync(join(dir, kind, stage), { recursive: true });
    writeFileSync(join(dir, kind, stage, `attempt-${n}.json`), typeof body === 'string' ? body : JSON.stringify(body));
  };
  // ok：最早的记录（第 1 次尝试）与起点一致，后来的尝试从更新的提交开始
  record('attempts', 's-ok', 1, { branch: 'agent-os/ok', baseCommit: sha('a'), startedAt: '2026-10-01T00:00:00.000Z' });
  record('attempts', 's-ok', 2, { branch: 'agent-os/ok', baseCommit: sha('b'), startedAt: '2026-10-02T00:00:00.000Z' });
  // moved：起点被改成了别的提交；最早的记录在远端尝试里
  record('remote-attempts', 's-moved', 1, { branch: 'agent-os/moved', baseCommit: sha('c'), startedAt: '2026-10-01T00:00:00.000Z', machineId: 'm' });
  record('attempts', 's-moved', 2, { branch: 'agent-os/moved', baseCommit: sha('d'), startedAt: '2026-10-03T00:00:00.000Z' });
  record('attempts', 's-bad', 1, '{not json');
  const refs = {
    'refs/heads/agent-os/ok': sha('e'), 'refs/agent-os-base/ok': sha('a'),
    'refs/heads/agent-os/moved': sha('f'), 'refs/agent-os-base/moved': sha('d'),
    'refs/heads/agent-os/orphan': sha('1'), 'refs/agent-os-base/orphan': sha('2'),
  };
  const { flagged, unreadableRecords } = await crossCheckBases(dir, refs);
  assert.deepEqual(Object.keys(flagged).sort(), ['moved', 'orphan']);
  assert.match(flagged.moved, new RegExp(`${sha('d')} 与最早的尝试记录.*${sha('c')} 不符`));
  assert.match(flagged.orphan, /没有核心写下的尝试记录/);
  assert.deepEqual(unreadableRecords, [join(dir, 'attempts', 's-bad', 'attempt-1.json')]);
  assert.throws(() => assertAcknowledged(flagged, []), /moved：.*\n- orphan/s);
  assert.throws(() => assertAcknowledged(flagged, ['moved']), error => /orphan/.test(error.message) && !/- moved/.test(error.message));
  assert.throws(() => assertAcknowledged(flagged, undefined), /acknowledged/);
  assertAcknowledged(flagged, ['orphan', 'moved']);
  assertAcknowledged({}, []);
});
