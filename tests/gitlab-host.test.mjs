import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultProtectedPaths, parseTaskCenterConfig, codeHostEnvironment, loadTaskCenterConfig } from '../src/task-center/config.ts';
import { CodeHostError, CodeHostRouter, codeHostUnavailable, repoRefOf, withCodeHostAttention } from '../src/task-center/code-host.ts';
import { GitLabCodeHost, gitlabHostsFromConfig } from '../src/task-center/gitlab-host.ts';
import { GitLabTokenAlerts, daysUntil, reminderStage } from '../src/task-center/gitlab-token-alerts.ts';
import { parseRepository, SetupChangeSchema, SetupService } from '../src/task-center/setup.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';
import { DeliveryExecutor } from '../src/task-center/delivery.ts';

const TOKEN = '{{SECRET_uvdo4xld}}';
const PROJECT = 'team/sub/demo';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('config: GitLab repositories need a token; GitHub ones reject GitLab fields; intake and release wait for #101 / #102', () => {
  const base = repository => ({ dataDir: 'data', projects: [{ id: 'p', name: 'p', workspaceDir: '.', repository }] });
  const gitlab = { platform: 'gitlab', owner: 'team/sub', repo: 'demo', host: 'git.example.com', tokenEnv: 'GL_TOKEN', caFile: 'certs/ca.pem' };
  const parsed = parseTaskCenterConfig(base(gitlab), '/srv').projects[0].repository;
  assert.deepEqual([parsed.platform, parsed.caFile, parsed.baseBranch], ['gitlab', '/srv/certs/ca.pem', 'main']);
  assert.equal(parseTaskCenterConfig(base({ owner: 'o', repo: 'r' }), '/').projects[0].repository.platform, 'github');
  assert.throws(() => parseTaskCenterConfig(base({ ...gitlab, tokenEnv: undefined }), '/'), /需要配置项目访问令牌/);
  assert.throws(() => parseTaskCenterConfig(base({ owner: 'o', repo: 'r', tokenEnv: 'X' }), '/'), /只对 GitLab 有效/);
  assert.throws(() => parseTaskCenterConfig({ ...base(gitlab), projects: [{ ...base(gitlab).projects[0], issues: {} }] }, '/'), /#102/);
  assert.throws(() => parseTaskCenterConfig({ ...base(gitlab), projects: [{ ...base(gitlab).projects[0], release: { workflow: '.gitlab-ci.yml', environment: 'prod' } }] }, '/'), /#101/);
  assert.deepEqual(defaultProtectedPaths('gitlab'), ['.gitlab-ci.yml', '.gitlab/**']);
  assert.deepEqual(defaultProtectedPaths(undefined), ['.github/workflows/**', '.github/actions/**']);
});

test('repository URLs: github.com is GitHub; any other host is GitLab, with subgroups and ports; credentials and odd paths are refused', () => {
  assert.deepEqual(parseRepository('https://github.com/acme/demo.git'), { owner: 'acme', repo: 'demo' });
  assert.deepEqual(parseRepository('https://gitlab.com/team/sub/demo'), { platform: 'gitlab', host: 'gitlab.com', owner: 'team/sub', repo: 'demo' });
  assert.deepEqual(parseRepository('https://Git.Example.com:8443/team/demo/'), { platform: 'gitlab', host: 'git.example.com:8443', owner: 'team', repo: 'demo' });
  for (const bad of ['http://gitlab.com/a/b', 'https://u:p@gitlab.com/a/b', 'https://gitlab.com/a', 'https://gitlab.com/a/../b', 'https://github.com/a/b/c', 'https://gitlab.com/a/b/-/tree/main'])
    assert.throws(() => parseRepository(bad), undefined, bad);
  assert.deepEqual(repoRefOf({ platform: 'gitlab', owner: 'team', repo: 'demo' }), { owner: 'team', repo: 'demo', platform: 'gitlab', host: 'gitlab.com' });
});

/** 假 GitLab：接口在内存里，分支读本地远端仓库；记录请求以核对令牌只在请求头里出现 */
async function fakeGitLab(t, remote, { role = 40, scopes = ['api', 'write_repository'], expiresAt = '2026-12-01', selfStatus = 200 } = {}) {
  const requests = [];
  const mrs = [];
  const projectPath = `/api/v4/projects/${encodeURIComponent(PROJECT)}`;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, token: req.headers['private-token'], body });
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.headers['private-token'] !== TOKEN) return json(401, { message: '401 Unauthorized' });
    const url = req.url;
    if (url === '/api/v4/personal_access_tokens/self') return selfStatus === 404 ? json(404, {}) : json(200, { active: true, scopes, expires_at: expiresAt, user_id: 7 });
    if (url === projectPath) return json(200, { id: 42 });
    if (url === `${projectPath}/members/all/7`) return role ? json(200, { access_level: role }) : json(404, {});
    const branch = /\/repository\/branches\/(.+)$/.exec(url);
    if (branch && req.method === 'GET') {
      try { return json(200, { commit: { id: git(remote, 'rev-parse', '--verify', `refs/heads/${decodeURIComponent(branch[1])}`) } }); } catch { return json(404, {}); }
    }
    if (branch && req.method === 'DELETE') {
      try { git(remote, 'branch', '-D', decodeURIComponent(branch[1])); return json(204, {}); } catch { return json(404, {}); }
    }
    if (url.startsWith(`${projectPath}/merge_requests?`)) {
      const source = new URL(url, 'http://x').searchParams.get('source_branch');
      return json(200, mrs.filter(mr => mr.state === 'opened' && mr.source_branch === source));
    }
    if (url === `${projectPath}/merge_requests` && req.method === 'POST') {
      const input = JSON.parse(body);
      const mr = { iid: mrs.length + 1, web_url: `https://gitlab.example/${PROJECT}/-/merge_requests/${mrs.length + 1}`, state: 'opened', ...input,
        draft: input.title.startsWith('Draft: '), sha: git(remote, 'rev-parse', `refs/heads/${input.source_branch}`), notes: [] };
      mrs.push(mr);
      return json(201, mr);
    }
    const one = /\/merge_requests\/(\d+)(\/notes)?$/.exec(url);
    if (one) {
      const mr = mrs.find(item => item.iid === Number(one[1]));
      if (!mr) return json(404, {});
      if (one[2]) { mr.notes.push(JSON.parse(body).body); return json(201, {}); }
      if (req.method === 'PUT') {
        const input = JSON.parse(body);
        if (input.state_event === 'close') mr.state = 'closed';
        if (input.title) { mr.title = input.title; mr.draft = input.title.startsWith('Draft: '); }
        if (input.description) mr.description = input.description;
      }
      return json(200, mr);
    }
    json(404, { message: `unexpected ${req.method} ${url}` });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, mrs, apiBaseUrl: `http://127.0.0.1:${server.address().port}/api/v4` };
}

/** 本地远端（扮演 gitlab 上的 team/sub/demo.git）与用户仓库 */
function repos(t) {
  const root = mkdtempSync(join(tmpdir(), 'gitlab-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote', 'team', 'sub', 'demo.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const source = join(root, 'source');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  writeFileSync(join(source, 'README.md'), '# demo\n');
  git(source, 'add', '.');
  git(source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  git(source, 'push', '-q', remote, 'main');
  return { root, remote, source };
}

const repo = { platform: 'gitlab', host: 'gitlab.example', owner: 'team/sub', repo: 'demo' };

test('GitLab adapter: project id, branches, draft MRs that stay draft on update, notes, close and delete; the token only travels in a header', async t => {
  const { root, remote, source } = repos(t);
  const api = await fakeGitLab(t, remote);
  const host = new GitLabCodeHost({ host: 'gitlab.example', apiBaseUrl: api.apiBaseUrl, gitBaseUrl: `file://${join(root, 'remote')}`, token: TOKEN });

  assert.equal(await host.repositoryId(repo), '42');
  assert.equal(await host.branchHead(repo, 'agent-os/x'), undefined);
  git(source, 'branch', 'agent-os/x');
  await host.pushBranch(repo, source, 'agent-os/x');
  assert.equal(await host.branchHead(repo, 'agent-os/x'), git(source, 'rev-parse', 'agent-os/x'));

  assert.equal(await host.findOpenPullRequest(repo, 'agent-os/x'), undefined);
  const created = await host.createDraftPullRequest(repo, { branch: 'agent-os/x', base: 'main', title: '导出', body: 'B' });
  assert.deepEqual(created, { number: 1, url: `https://gitlab.example/${PROJECT}/-/merge_requests/1` });
  assert.equal(api.mrs[0].title, 'Draft: 导出');
  assert.deepEqual(await host.findOpenPullRequest(repo, 'agent-os/x'), created);
  await host.updatePullRequest(repo, 1, { title: '导出 v2', body: 'B2' });
  assert.equal(api.mrs[0].title, 'Draft: 导出 v2', 'still a draft: the prefix is kept');
  api.mrs[0].draft = false;
  await host.updatePullRequest(repo, 1, { title: '导出 v3', body: 'B3' });
  assert.equal(api.mrs[0].title, '导出 v3', 'already ready for review: no prefix is added back');
  assert.deepEqual(await host.getPullRequest(repo, 1), { number: 1, url: created.url, state: 'open', merged: false, draft: false, headSha: api.mrs[0].sha });

  await host.commentOnPullRequest(repo, 1, '任务已停止');
  await host.closePullRequest(repo, 1);
  assert.deepEqual([api.mrs[0].state, api.mrs[0].notes], ['closed', ['任务已停止']]);
  await host.deleteBranch(repo, 'agent-os/x');
  await host.deleteBranch(repo, 'agent-os/x');
  assert.equal(await host.branchHead(repo, 'agent-os/x'), undefined, 'deleting twice is fine');

  // 拉取（自动克隆用）
  const bare = join(root, 'clone.git');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  await host.fetchBranches(repo, bare);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), git(source, 'rev-parse', 'main'));

  assert.ok(api.requests.every(request => request.token === TOKEN && !request.url.includes(TOKEN) && !request.body.includes(TOKEN)));
  assert.ok(!readFileSync(join(bare, 'config'), 'utf8').includes(TOKEN));
});

test('GitLab adapter: bad tokens and unsupported steps fail with readable reasons that turn into needs-attention', async t => {
  const { remote } = repos(t);
  const api = await fakeGitLab(t, remote);
  const host = new GitLabCodeHost({ host: 'gitlab.example', apiBaseUrl: api.apiBaseUrl, token: 'wrong' });
  await assert.rejects(host.repositoryId(repo), error => error instanceof CodeHostError && error.status === 401 && /令牌无效或已过期/.test(error.message) && !error.message.includes('wrong'));
  await assert.rejects(host.ciStatus(repo, 'abc'), /GitLab 尚未支持CI 核对（见 #100）/);
  await assert.rejects(host.mergePullRequest(repo, 1, 'abc', 'squash'), /#100/);
  assert.deepEqual(await withCodeHostAttention(() => host.repositoryId(repo)), { output: '', needsAttention: 'GitLab 令牌无效或已过期（gitlab.example）' });
  await assert.rejects(withCodeHostAttention(async () => { throw new CodeHostError(422, 'other'); }), /other/, 'other platform errors still fail the stage');
});

test('check access: role, scopes, target branch and expiry are reported; reading the token is optional', async t => {
  const { remote } = repos(t);
  const check = async options => {
    const api = await fakeGitLab(t, remote, options);
    return new GitLabCodeHost({ host: 'gitlab.example', apiBaseUrl: api.apiBaseUrl, token: TOKEN }).inspectAccess(repo, 'main');
  };
  assert.deepEqual(await check({}), { ok: true, message: '可以访问 GitLab 项目 team/sub/demo，令牌 2026-12-01 到期', expiresAt: '2026-12-01' });
  assert.match((await check({ role: 30 })).message, /角色为 Developer，需要 Maintainer/);
  assert.match((await check({ scopes: ['read_api'] })).message, /缺少权限范围 api、write_repository/);
  assert.match((await check({ selfStatus: 404 })).message, /读不到令牌信息，请在接入页填写到期日/);
  const api = await fakeGitLab(t, remote);
  assert.match((await new GitLabCodeHost({ host: 'gitlab.example', apiBaseUrl: api.apiBaseUrl, token: TOKEN }).inspectAccess(repo, 'release')).message, /目标分支 release 不存在/);
});

test('router: each repository goes to its platform; a missing GitLab token only blocks that project', async t => {
  const github = { repositoryId: async () => 'gh-1' };
  const hosts = gitlabHostsFromConfig([
    { id: 'ok', repository: { platform: 'gitlab', host: 'gitlab.example', owner: 'team/sub', repo: 'demo', tokenEnv: 'GL_OK' } },
    { id: 'missing', repository: { platform: 'gitlab', host: 'gitlab.example', owner: 'team', repo: 'other', tokenEnv: 'GL_MISSING' } },
    { id: 'ca', repository: { platform: 'gitlab', host: 'gitlab.example', owner: 'team', repo: 'ca', tokenEnv: 'GL_OK', caFile: '/nope/ca.pem' } },
  ], { GL_OK: TOKEN });
  const router = new CodeHostRouter(github, hosts);
  assert.equal(await router.repositoryId({ owner: 'acme', repo: 'demo' }), 'gh-1');
  assert.ok(router.forRepo(repo) instanceof GitLabCodeHost);
  assert.equal(codeHostUnavailable(router, { ...repo, owner: 'team', repo: 'other' }),'GitLab 令牌未设置：项目 missing 的环境变量 GL_MISSING');
  assert.match(codeHostUnavailable(router, { ...repo, owner: 'team', repo: 'ca' }), /CA 证书文件读不出/);
  assert.equal(codeHostUnavailable(router, { owner: 'acme', repo: 'demo' }), undefined);
  assert.equal(codeHostUnavailable(new CodeHostRouter('未配置 GitHub App', hosts), { owner: 'acme', repo: 'demo' }), '未配置 GitHub App');
  await assert.rejects(router.repositoryId({ ...repo, owner: 'team', repo: 'other' }),error => error.status === 503);
});

test('delivery to GitLab: pushes the branch, opens one draft MR, reruns update it, and .gitlab-ci.yml changes need approval', async t => {
  const { root, remote, source } = repos(t);
  const api = await fakeGitLab(t, remote);
  const { db } = openDatabase(join(root, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const workspaces = new GitWorkspaces(join(root, 'data'));
  const project = { id: 'demo', name: 'demo', workspaceDir: source, maxConcurrency: 1, models: {}, baseRef: 'HEAD',
    repository: { platform: 'gitlab', host: 'gitlab.example', owner: 'team/sub', repo: 'demo', baseBranch: 'main', mergeMethod: 'squash', tokenEnv: 'GL' } };
  const hosts = gitlabHostsFromConfig([project], { GL: TOKEN });
  // 测试里的适配器指向假接口与本地远端
  const host = new GitLabCodeHost({ host: 'gitlab.example', apiBaseUrl: api.apiBaseUrl, gitBaseUrl: `file://${join(root, 'remote')}`, token: TOKEN });
  const router = new CodeHostRouter('未配置 GitHub App', r => (r.platform === 'gitlab' ? host : hosts(r)));
  const delivery = new DeliveryExecutor({ store, workspaces, codeHost: router });

  const deliver = async files => {
    const item = store.createWorkItem({ projectId: 'demo', template: 'development', title: '加导出', goal: 'g' });
    const work = await workspaces.prepare('demo', source, 'HEAD', item.id, 'a1');
    for (const [path, content] of Object.entries(files)) writeFileSync(join(work.worktree, path), content);
    git(work.worktree, 'add', '.');
    git(work.worktree, '-c', 'user.name=w', '-c', 'user.email=w@w', 'commit', '-q', '-m', 'work');
    const stage = store.listStageTasks(item.id).find(s => s.stageKey === 'deliver');
    return { item, stage, run: () => delivery.run({ workItem: store.getWorkItem(item.id), stage: store.getStageTask(stage.id), project }) };
  };

  const clean = await deliver({ 'export.js': 'export const x = 1;\n' });
  const first = await clean.run();
  assert.match(first.output, /草稿 PR #1/);
  assert.equal(api.mrs.length, 1);
  assert.equal(api.mrs[0].title, 'Draft: 加导出');
  assert.equal(git(remote, 'rev-parse', `refs/heads/agent-os/${clean.item.id}`), store.getWorkItem(clean.item.id).pullRequest.headSha);
  await clean.run();
  assert.equal(api.mrs.length, 1, 'a rerun updates the open MR instead of opening another');

  const ci = await deliver({ '.gitlab-ci.yml': 'deploy:\n  script: ./deploy\n' });
  const paused = await ci.run();
  assert.match(paused.needsAttention, /交付检查未通过/);
  assert.match(store.listEscalations({ workItemId: ci.item.id })[0].subject, /\.gitlab-ci\.yml/);
  assert.equal(api.mrs.length, 1, 'nothing is pushed before approval');
});

test('token reminders: 30 days, 7 days and expired each notify once per token; the config date is the fallback', async t => {
  assert.equal(daysUntil('2026-11-30', Date.parse('2026-10-31T12:00:00Z')), 30);
  assert.deepEqual([40, 30, 8, 7, 1, 0, -3].map(reminderStage), [undefined, '30', '30', '7', '7', 'expired', 'expired']);
  const dir = mkdtempSync(join(tmpdir(), 'gitlab-alerts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const clock = { now: Date.parse('2026-11-01T00:00:00Z') };
  const projects = [
    { id: 'read', name: '读得到', repository: { platform: 'gitlab', owner: 'a', repo: 'b', tokenEnv: 'X', tokenExpiresAt: '2027-01-01' } },
    { id: 'fallback', name: '读不到', repository: { platform: 'gitlab', owner: 'c', repo: 'd', tokenEnv: 'Y', tokenExpiresAt: '2026-11-05' } },
    { id: 'gh', name: 'GitHub', repository: { owner: 'e', repo: 'f' } },
  ];
  const alerts = new GitLabTokenAlerts({ store, projects, now: () => clock.now,
    hostFor: r => (r.repo === 'b' ? { tokenExpiry: async () => '2026-11-20' } : 'GitLab 令牌未设置') });
  assert.deepEqual(await alerts.check(), { read: '2026-11-20', fallback: '2026-11-05' });
  await alerts.check();
  const keys = store.listNotifications().map(n => n.key).sort();
  assert.deepEqual(keys, ['gitlab-token:fallback:2026-11-05:7', 'gitlab-token:read:2026-11-20:30'], 'one per stage, no repeats');
  assert.match(store.getNotification('gitlab-token:fallback:2026-11-05:7').title, /4 天后到期/);
  clock.now = Date.parse('2026-11-06T00:00:00Z');
  await alerts.check();
  assert.match(store.getNotification('gitlab-token:fallback:2026-11-05:expired').body, /已于 2026-11-05 过期/);
});

test('desktop setup: a GitLab project keeps its token as a managed secret, reports only whether it is set, and rejects GitLab intake', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gitlab-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = { dataDir: join(dir, 'data'), projects: [{ id: 'p', name: 'p', workspaceDir: dir }] };
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(source));
  const setup = new SetupService(path, parseTaskCenterConfig(source, process.cwd()), 'disabled', {}, undefined, () => false);
  const save = project => setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'create', revision: setup.view().revision,
    project: { id: 'gl', name: 'GitLab 项目', workspaceDir: dir, repositoryUrl: 'https://git.example.com/team/sub/demo', baseBranch: 'main', ...project } }));
  assert.throws(() => save({}), /请填写 GitLab 项目访问令牌/);
  assert.throws(() => save({ gitlabToken: TOKEN, issuesEnabled: true }), /#102/);
  const saved = save({ gitlabToken: TOKEN, gitlabCaFile: '/etc/ssl/internal.pem', gitlabTokenExpiresAt: '2027-01-01' });
  const view = saved.projects.find(project => project.id === 'gl');
  assert.deepEqual([view.repository.platform, view.repository.host, view.repository.owner, view.gitlabTokenConfigured, view.gitlabTokenSource], ['gitlab', 'git.example.com', 'team/sub', true, 'managed']);
  assert.ok(!JSON.stringify(saved).includes(TOKEN), 'the token is never returned');
  const config = await loadTaskCenterConfig(path);
  const repository = config.projects.find(project => project.id === 'gl').repository;
  assert.equal(repository.tokenEnv, 'AGENT_OS_GITLAB_GL_TOKEN');
  assert.equal(codeHostEnvironment(config, {})[repository.tokenEnv], TOKEN);
  assert.equal(process.env[repository.tokenEnv], undefined, 'not injected into the process environment');
  assert.ok(existsSync(join(dir, 'data', 'desktop-setup.json')));

  // 改用环境变量后，托管令牌被删除；清除 CA 文件
  setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'gl', revision: setup.view().revision,
    project: { id: 'gl', name: 'GitLab 项目', workspaceDir: dir, repositoryUrl: 'https://git.example.com/team/sub/demo', baseBranch: 'main', gitlabTokenEnv: 'GL_TOKEN', gitlabCaFile: null } }));
  const after = (await loadTaskCenterConfig(path)).projects.find(project => project.id === 'gl').repository;
  assert.deepEqual([after.tokenEnv, after.caFile, after.tokenExpiresAt], ['GL_TOKEN', undefined, '2027-01-01']);
  assert.ok(!readFileSync(join(dir, 'data', 'desktop-setup.json'), 'utf8').includes(TOKEN));
});

test('desktop: GitLab URLs show the GitLab fields, and the project list shows how many days the token has left', async () => {
  const { isGitlabUrl, projectSummary } = await import('../desktop/src/ui/setup.ts');
  assert.deepEqual(['https://gitlab.com/a/b', 'https://git.example.com/a/b/c', 'https://github.com/a/b', 'not a url', ''].map(isGitlabUrl), [true, true, false, false, false]);
  const now = Date.parse('2026-10-31T08:00:00Z');
  const gitlab = tokenExpiresAt => ({ id: 'p', name: 'p', repository: { platform: 'gitlab', host: 'gitlab.com', owner: 'team/sub', repo: 'demo', baseBranch: 'main', ...(tokenExpiresAt ? { tokenExpiresAt } : {}) } });
  assert.equal(projectSummary(gitlab('2026-11-30'), now), 'GitLab · team/sub/demo · 令牌剩 30 天');
  assert.equal(projectSummary(gitlab('2026-10-31'), now), 'GitLab · team/sub/demo · 令牌已过期');
  assert.equal(projectSummary(gitlab(), now), 'GitLab · team/sub/demo');
  assert.equal(projectSummary({ id: 'g', name: 'g', repository: { owner: 'a', repo: 'b', baseBranch: 'main' } }), 'a/b');
  assert.equal(projectSummary({ id: 'n', name: 'n', repository: null }), '尚未配置仓库');
});
