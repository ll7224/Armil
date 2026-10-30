import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managedSourcePath, parseTaskCenterConfig } from '../src/task-center/config.ts';
import { GitHubAppCodeHost } from '../src/task-center/code-host.ts';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';
import { ManagedSources } from '../src/task-center/repository-source.ts';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** 在仓库里提交一个文件，返回提交 */
function commit(repo, file, content) {
  writeFileSync(join(repo, file), content);
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', file);
  return git(repo, 'rev-parse', 'HEAD');
}

/** 远端仓库（默认分支是 dev，用来确认 HEAD 被改指向项目的目标分支 main）+ 用本地路径扮演 GitHub 的代码平台 */
function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'managed-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream');
  execFileSync('git', ['init', '-q', '-b', 'dev', upstream]);
  commit(upstream, 'dev.txt', 'dev\n');
  git(upstream, 'switch', '-q', '-c', 'main');
  const first = commit(upstream, 'a.txt', 'first\n');
  git(upstream, 'switch', '-q', 'dev');
  const fetches = [];
  const host = {
    async fetchBranches(repo, dir) {
      fetches.push({ repo, dir });
      git(dir, 'fetch', '--quiet', '--prune', upstream, '+refs/heads/*:refs/heads/*');
    },
  };
  const dataDir = join(root, 'data');
  const project = { id: 'p', name: 'p', workspaceDir: managedSourcePath(dataDir, 'p'), managedSource: true, baseRef: 'HEAD',
    repository: { owner: 'acme', repo: 'demo', baseBranch: 'main' } };
  return { root, upstream, first, fetches, host, dataDir, project };
}

test('config: a project without workspaceDir is cloned into the data directory; one without a repository is rejected', () => {
  const config = parseTaskCenterConfig({ dataDir: 'data', projects: [
    { id: 'local', name: 'l', workspaceDir: 'repo' },
    { id: 'cloned', name: 'c', repository: { owner: 'acme', repo: 'demo' } },
  ] }, '/srv');
  assert.equal(config.projects[0].workspaceDir, '/srv/repo');
  assert.equal(config.projects[0].managedSource, undefined);
  assert.equal(config.projects[1].workspaceDir, '/srv/data/sources/cloned.git');
  assert.equal(config.projects[1].managedSource, true);
  assert.throws(() => parseTaskCenterConfig({ projects: [{ id: 'x', name: 'x' }] }, '/srv'), /workspaceDir.*repository/);
});

test('managed source: worker branches start from the latest commit of the target branch, fetched before each attempt', async t => {
  const h = harness(t);
  const sources = new ManagedSources([h.project], h.host);
  const workspaces = new GitWorkspaces(h.dataDir, id => sources.refresh(id));

  const one = await workspaces.prepare('p', h.project.workspaceDir, 'HEAD', 'w1', 'a1');
  assert.equal(one.baseCommit, h.first, 'HEAD resolves to the target branch, not the remote default branch');
  assert.equal(readFileSync(join(one.worktree, 'a.txt'), 'utf8'), 'first\n');
  assert.equal(git(h.project.workspaceDir, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.ok(!/\[remote /.test(readFileSync(join(h.project.workspaceDir, 'config'), 'utf8')), 'no remote or credential is stored in the source');

  git(h.upstream, 'switch', '-q', 'main');
  const second = commit(h.upstream, 'b.txt', 'second\n');
  const two = await workspaces.prepare('p', h.project.workspaceDir, 'HEAD', 'w2', 'a1');
  assert.equal(two.baseCommit, second, 'a new work item starts from the newly fetched commit');
  assert.equal(h.fetches.length, 2);
  assert.deepEqual(h.fetches[0].repo, { owner: 'acme', repo: 'demo' });
});

test('managed source: concurrent refreshes of one project run one at a time', async t => {
  const h = harness(t);
  let running = 0;
  let overlap = false;
  const host = { async fetchBranches(repo, dir) {
    running++;
    if (running > 1) overlap = true;
    await new Promise(resolve => setTimeout(resolve, 20));
    await h.host.fetchBranches(repo, dir);
    running--;
  } };
  const sources = new ManagedSources([h.project], host);
  await Promise.all([sources.refresh('p'), sources.refresh('p'), sources.refresh('p')]);
  assert.equal(overlap, false);
  assert.equal(h.fetches.length, 3);
});

test('managed source: missing target branch, unavailable code host and local projects', async t => {
  const h = harness(t);
  const missing = { ...h.project, repository: { ...h.project.repository, baseBranch: 'release' } };
  await assert.rejects(new ManagedSources([missing], h.host).refresh('p'), /没有目标分支 release/);
  // 失败后再次同步仍然可以进行（不会被上一次的失败卡住）
  await new ManagedSources([h.project], h.host).refresh('p');

  await assert.rejects(new ManagedSources([h.project], '未配置 GitHub App：请在 .env 中设置 GITHUB_APP_ID').refresh('p'), /需要由核心自动克隆仓库，但未配置 GitHub App/);

  const local = { id: 'local', name: 'l', workspaceDir: h.upstream, repository: h.project.repository };
  await new ManagedSources([local], h.host).refresh('local');
  assert.equal(h.fetches.length, 2, 'projects with a local repository are never fetched');
});

test('GitHub App adapter fetches every branch into a bare repository and prunes deleted ones', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const root = mkdtempSync(join(tmpdir(), 'gh-fetch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 本地 file:// 远端扮演 github.com 上的仓库：<gitBaseUrl>/acme/demo.git
  const remote = join(root, 'acme', 'demo.git');
  execFileSync('git', ['init', '-q', '-b', 'main', remote]);
  const head = commit(remote, 'a.txt', 'a\n');
  git(remote, 'branch', 'old');
  const api = createServer((req, res) => {
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.url === '/repos/acme/demo/installation') return json(200, { id: 42 });
    if (req.url === '/app/installations/42/access_tokens') return json(201, { token: 'ghs_installation', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    json(404, { message: 'Not Found' });
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => api.close());
  const host = new GitHubAppCodeHost({ apiBaseUrl: `http://127.0.0.1:${api.address().port}`, gitBaseUrl: `file://${root}`, appId: '1001', privateKey });

  const dir = join(root, 'sources', 'demo.git');
  execFileSync('git', ['init', '-q', '--bare', dir]);
  await host.fetchBranches({ owner: 'acme', repo: 'demo' }, dir);
  assert.equal(git(dir, 'rev-parse', 'refs/heads/main'), head);
  assert.equal(git(dir, 'rev-parse', 'refs/heads/old'), head);

  git(remote, 'branch', '-D', 'old');
  await host.fetchBranches({ owner: 'acme', repo: 'demo' }, dir);
  assert.throws(() => git(dir, 'rev-parse', '--verify', '--quiet', 'refs/heads/old'));
  assert.ok(!readFileSync(join(dir, 'config'), 'utf8').includes('ghs_installation'), 'the token is never written to the repository config');
  assert.ok(existsSync(dir));
});
