import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, createMockExecutor } from '../src/task-center/executor.ts';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';
import { DeliveryExecutor, noCommitsReason, operationKey } from '../src/task-center/delivery.ts';
import { checkDelivery, maskSecrets, pathMatches } from '../src/task-center/delivery-checks.ts';
import { GitHubAppCodeHost, githubCodeHostFromEnv } from '../src/task-center/code-host.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/**
 * 假代码平台：远端是一个本地裸仓库，PR 存在内存里；记录每类调用次数，可注入「推送后崩溃」。
 */
function fakeCodeHost(remote) {
  const calls = { push: 0, create: 0, update: 0 };
  const pulls = [];
  let crashAfterPush = false;
  return {
    calls, pulls,
    crashOnceAfterPush() { crashAfterPush = true; },
    async branchHead(_repo, branch) {
      try { return git(remote, 'rev-parse', '--verify', `refs/heads/${branch}`); } catch { return undefined; }
    },
    async pushBranch(_repo, mirror, branch, head) {
      calls.push++;
      git(mirror, 'push', '--quiet', remote, `${head ?? `refs/heads/${branch}`}:refs/heads/${branch}`);
      if (crashAfterPush) {
        crashAfterPush = false;
        throw new Error('模拟：推送完成后核心崩溃');
      }
    },
    async findOpenPullRequest(_repo, branch) {
      const pr = pulls.find(p => p.branch === branch && p.state === 'open');
      return pr && { number: pr.number, url: pr.url };
    },
    async createDraftPullRequest(_repo, input) {
      calls.create++;
      const pr = { ...input, number: pulls.length + 1, url: `https://github.example/acme/demo/pull/${pulls.length + 1}`, draft: true, state: 'open' };
      pulls.push(pr);
      return { number: pr.number, url: pr.url };
    },
    async updatePullRequest(_repo, number, input) {
      calls.update++;
      Object.assign(pulls.find(p => p.number === number), input);
      return { number, url: `https://github.example/acme/demo/pull/${number}` };
    },
  };
}

/**
 * 测试环境：用户仓库、远端裸仓库、数据目录、调度器。
 * 「研发」阶段由一个模拟 Worker 执行：在工作项 worktree 里写入 files 并提交；files 为空时什么都不提交。
 * 返回的 worker.files 可在测试中途替换，模拟下一次研发尝试的产出。
 */
function harness(t, { files = { 'src/hello.js': 'export const hello = "hi";\n' }, delivery } = {}) {
  const worker = { files };
  const root = mkdtempSync(join(tmpdir(), 'delivery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const remote = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(repo, 'push', '--quiet', remote, 'main');

  const { db } = openDatabase(join(root, 'data', 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const workspaces = new GitWorkspaces(join(root, 'data'));
  const host = fakeCodeHost(remote);
  const project = {
    id: 'demo', name: 'demo', workspaceDir: repo, maxConcurrency: 1, models: {}, baseRef: 'HEAD',
    repository: { owner: 'acme', repo: 'demo', baseBranch: 'main' },
    delivery: { protectedPaths: ['.github/workflows/**'], ...delivery },
  };
  const agents = new AgentRegistry([{
    id: 'coder', role: '程序员', capabilities: ['develop', 'test'], engine: 'claude-code', provider: 'anthropic',
    model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1,
  }], [project]);

  /** 模拟 Worker：研发阶段提交 files；测试阶段什么都不改 */
  const cli = {
    async run({ stage, workItem }) {
      if (stage.stageKey !== 'develop') return { output: '测试通过\nTEST_RESULT: PASS' };
      const ws = await workspaces.prepare('demo', repo, 'HEAD', workItem.id, `${stage.id}-a${stage.attempts}`);
      if (Object.keys(worker.files).length === 0) return { output: '看过了，不需要改动' };
      for (const [path, content] of Object.entries(worker.files)) {
        mkdirSync(dirname(join(ws.worktree, path)), { recursive: true });
        writeFileSync(join(ws.worktree, path), content);
      }
      git(ws.worktree, 'add', '-A');
      git(ws.worktree, '-c', 'user.name=Agent OS Worker', '-c', 'user.email=w@w', 'commit', '-q', '-m', '实现需求');
      return { output: '研发完成' };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const deliveryExecutor = new DeliveryExecutor({ store, workspaces, codeHost: host });
  /** 这组测试只关心交付；CI 核对用一个直接通过的替身 */
  const passingCi = { run: async () => ({ output: 'CI 通过（测试替身）' }), inspectInterrupted: async () => ({ kind: 'restart' }) };
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli, core: { deliver: deliveryExecutor, ci: passingCi, merge: passingCi, release: passingCi } }), [project], {
    agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
  });
  const publish = () => store.createWorkItem({ projectId: 'demo', template: 'development', title: '加一个 hello 模块', goal: '导出 hello 常量' });
  return { root, repo, remote, db, store, workspaces, host, project, scheduler, deliveryExecutor, publish, worker };
}

const stageOf = (store, item, key) => store.listStageTasks(item.id).find(s => s.stageKey === key);

test('path patterns: ** spans directories, * stays within one segment', () => {
  assert.equal(pathMatches('.github/workflows/ci.yml', '.github/workflows/**'), true);
  assert.equal(pathMatches('.github/workflows/nested/x.yml', '.github/workflows/**'), true);
  assert.equal(pathMatches('.github/workflow.yml', '.github/workflows/**'), false);
  assert.equal(pathMatches('src/a.ts', 'src/*.ts'), true);
  assert.equal(pathMatches('src/x/a.ts', 'src/*.ts'), false);
  assert.equal(pathMatches('src/x/a.ts', 'src/**/*.ts'), true);
  assert.equal(pathMatches('src/a.ts', 'src/**/*.ts'), true, '**/ also matches zero directories');
});

test('delivery checks flag CI changes, paths outside the allowlist, sensitive files and secrets', () => {
  const files = [
    { status: 'M', path: '.github/workflows/ci.yml' },
    { status: 'A', path: 'scripts/deploy.sh' },
    { status: 'A', path: '.env' },
    { status: 'A', path: '.env.example' },
    { status: 'A', path: 'src/config.js' },
  ];
  const added = [
    { path: 'src/config.js', line: 3, text: 'const token = "ghp_' + 'a'.repeat(36) + '";' },
    { path: 'src/config.js', line: 4, text: 'const key = process.env.API_KEY; // 正常读取环境变量' },
    { path: 'src/keys.pem', line: 1, text: '-----BEGIN PRIVATE KEY-----' },
  ];
  const findings = checkDelivery(files, added, { allowedPaths: ['src/**', '.github/**', '.env*'], protectedPaths: ['.github/workflows/**'] });
  assert.deepEqual(findings.map(f => f.subject), [
    '改动 CI 配置：.github/workflows/ci.yml',
    '路径越界：scripts/deploy.sh',
    '敏感文件：.env',
    '疑似密钥：src/config.js:3（GitHub Token）',
    '疑似密钥：src/keys.pem:1（私钥）',
  ]);
  assert.ok(!findings.some(f => f.detail.includes('a'.repeat(36))), 'the secret itself is never echoed');
  assert.match(maskSecrets('token=ghp_' + 'b'.repeat(36)), /ghp_\*\*\*\*/);

  const approved = new Set(['改动 CI 配置：.github/workflows/ci.yml']);
  assert.ok(!checkDelivery(files, added, { protectedPaths: ['.github/workflows/**'] }, approved).some(f => f.kind === 'protected-path'));
});

test('a clean change is pushed by the core and gets a draft PR; the test stage then runs', async t => {
  const h = harness(t);
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  assert.deepEqual(h.store.listStageTasks(item.id).map(s => `${s.stageKey}:${s.status}`), ['develop:completed', 'deliver:completed', 'ci:completed', 'test:completed', 'merge:completed', 'release:completed']);
  assert.equal(stageOf(h.store, item, 'deliver').agentId, 'core-delivery');
  const branch = `agent-os/${item.id}`;
  const localHead = git(h.workspaces.mirrorPath('demo'), 'rev-parse', branch);
  assert.equal(git(h.remote, 'rev-parse', branch), localHead, 'the branch reached the remote');

  const [pr] = h.host.pulls;
  assert.deepEqual([pr.draft, pr.base, pr.branch, pr.title], [true, 'main', branch, '加一个 hello 模块']);
  assert.match(pr.body, /## 提交\n\n- [0-9a-f]{8} 实现需求/);
  assert.deepEqual(h.store.getWorkItem(item.id).pullRequest, { number: 1, url: pr.url, branch, headSha: localHead });
  assert.match(stageOf(h.store, item, 'deliver').result, /创建草稿 PR #1/);

  const deliver = stageOf(h.store, item, 'deliver');
  const workItem = h.store.getWorkItem(item.id);
  assert.equal(h.store.getOperation(operationKey(workItem, deliver, 'push')).status, 'done');
  assert.deepEqual(h.store.getOperation(operationKey(workItem, deliver, 'pull_request')).result, { number: 1, url: pr.url, created: true });
});

test('diff size counts added and removed lines on the work item branch (the low-risk merge rule reads it)', async t => {
  const h = harness(t, { files: { 'src/a.js': 'one\ntwo\nthree\n', 'README.md': '# demo\nmore\n' } });
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const size = await h.workspaces.diffSize('demo', item.id);
  assert.deepEqual({ files: size.files, lines: size.lines, binary: size.binary }, { files: 2, lines: 4, binary: false }, '3 lines added in a new file + 1 added line in README');
  assert.equal(size.headSha, (await h.workspaces.deliveryRange('demo', item.id)).head);
  assert.equal(await h.workspaces.diffSize('demo', 'no-such-item'), undefined);
});

test('development without any commit waits for a human instead of completing the task', async t => {
  const h = harness(t, { files: {} });
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  const deliver = stageOf(h.store, item, 'deliver');
  assert.equal(deliver.status, 'needs_attention');
  assert.equal(deliver.attentionReason, noCommitsReason(`agent-os/${item.id}`));
  assert.deepEqual(h.host.calls, { push: 0, create: 0, update: 0 });
  assert.equal(h.host.pulls.length, 0);
  assert.equal(stageOf(h.store, item, 'test').status, 'blocked');
  assert.notEqual(h.store.getWorkItem(item.id).status, 'completed');

  // 追加执行要求退回研发；这次研发有了提交，任务照常交付并走完
  h.worker.files = { 'src/hello.js': 'export const hello = "hi";\n' };
  h.scheduler.instructWorkItem(item.id, { clientKey: 'redo', expectedControlVersion: 1, body: '按目标新增 hello 模块并提交', mode: 'constraint' }, 'admin');
  await h.scheduler.instructionsIdle();
  await h.scheduler.runUntilIdle();
  assert.equal(stageOf(h.store, item, 'develop').attempts, 2);
  assert.equal(stageOf(h.store, item, 'deliver').status, 'completed');
  assert.equal(h.host.pulls.length, 1);
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
});

test('changing CI config pauses delivery until a human approves; nothing is pushed before that', async t => {
  const h = harness(t, { files: { '.github/workflows/ci.yml': 'on: push\n', 'src/a.js': 'export {};\n' } });
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  const deliver = stageOf(h.store, item, 'deliver');
  assert.equal(deliver.status, 'needs_attention');
  assert.match(deliver.attentionReason, /交付检查未通过，1 项需要人工批准：改动 CI 配置：\.github\/workflows\/ci\.yml/);
  assert.equal(h.host.calls.push, 0);
  assert.equal(stageOf(h.store, item, 'test').status, 'blocked');

  const [escalation] = h.store.listEscalations({ status: 'pending' });
  assert.deepEqual([escalation.kind, escalation.subject], ['delivery', '改动 CI 配置：.github/workflows/ci.yml']);
  h.store.decideEscalation(escalation.id, 'approved', '审过了，只加了 lint 步骤');
  await h.scheduler.runUntilIdle();

  assert.equal(stageOf(h.store, item, 'deliver').status, 'completed');
  assert.equal(stageOf(h.store, item, 'develop').attempts, 1, 'approving delivery does not rerun development');
  assert.equal(h.host.calls.push, 1);
  assert.equal(h.host.pulls.length, 1);
});

test('delivery sees protected history even when a later commit removes it; unicode paths retain their meaning', async t => {
  const h = harness(t, { files: {}, delivery: { allowedPaths: ['docs/**', '.github/workflows/**'] } });
  const item = h.publish();
  const workspace = await h.workspaces.prepare('demo', h.repo, 'HEAD', item.id, 'seed');
  const path = '.github/workflows/临时.yml';
  mkdirSync(join(workspace.worktree, dirname(path)), { recursive: true });
  mkdirSync(join(workspace.worktree, 'docs'), { recursive: true });
  writeFileSync(join(workspace.worktree, path), 'name: example\n');
  writeFileSync(join(workspace.worktree, 'docs/说明.md'), '第一行\n++ 这一行仍是文本\n');
  git(workspace.worktree, 'add', '-A');
  git(workspace.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', '草稿');
  const first = git(workspace.worktree, 'rev-parse', 'HEAD');
  git(workspace.worktree, 'rm', path);
  git(workspace.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', '移除草稿');
  const range = await h.workspaces.deliveryRange('demo', item.id);
  assert.deepEqual((await h.workspaces.addedLines(range)).map(l => [l.path, l.line, l.text]), [['docs/说明.md', 1, '第一行'], ['docs/说明.md', 2, '++ 这一行仍是文本']]);
  await h.scheduler.runUntilIdle();
  const pending = h.store.listEscalations({ workItemId: item.id, status: 'pending' });
  assert.deepEqual(pending.map(e => e.subject), [`改动 CI 配置：${path}`]);
  assert.ok(pending[0].detail.includes(first));
  assert.equal(h.host.calls.push, 0);
});

test('approval for one version of a protected file is not reused when the file changes again', async t => {
  const path = '.github/workflows/ci.yml';
  const h = harness(t, { files: { [path]: 'name: first\n' } });
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const [first] = h.store.listEscalations({ workItemId: item.id, status: 'pending' });
  h.store.decideEscalation(first.id, 'approved', '只批准这一版');
  const next = await h.workspaces.prepare('demo', h.repo, 'HEAD', item.id, 'rework');
  writeFileSync(join(next.worktree, path), 'name: second\n');
  git(next.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', '返工');
  await h.scheduler.runUntilIdle();
  const [second] = h.store.listEscalations({ workItemId: item.id, status: 'pending' });
  assert.equal(first.subject, second.subject);
  assert.notEqual(first.detail, second.detail);
  assert.equal(h.host.calls.push, 0);
});

test('a commit with a suspected secret is stopped; rejecting it stops the task', async t => {
  const h = harness(t, { files: { 'src/config.js': `export const token = "${'sk-ant-' + 'x'.repeat(40)}";\n` } });
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  const [escalation] = h.store.listEscalations({ workItemId: item.id });
  assert.equal(escalation.subject, '疑似密钥：src/config.js:1（Anthropic API Key）');
  assert.ok(!escalation.detail.includes('x'.repeat(40)));
  assert.equal(h.host.calls.push, 0);
  assert.throws(() => git(h.remote, 'rev-parse', '--verify', `agent-os/${item.id}`), 'the branch never reached the remote');

  h.store.decideEscalation(escalation.id, 'rejected', '把密钥移到环境变量');
  assert.equal(stageOf(h.store, item, 'deliver').status, 'failed');
  assert.equal(h.store.getWorkItem(item.id).status, 'failed');
});

test('a crash after pushing but before bookkeeping neither pushes twice nor opens a second PR', async t => {
  const h = harness(t);
  const item = h.publish();
  h.host.crashOnceAfterPush();
  await h.scheduler.runUntilIdle();

  // 第一次：推送已到远端，但核心在记账前「崩溃」→ 阶段失败、没有 PR
  const deliver = stageOf(h.store, item, 'deliver');
  assert.equal(deliver.status, 'failed');
  assert.equal(h.host.calls.push, 1);
  assert.equal(h.host.pulls.length, 0);

  // 重启后重新执行交付（管理员重试 / 核心重跑同一步骤）
  const workItem = h.store.getWorkItem(item.id);
  const project = h.project;
  h.store.controlWorkItem(item.id, 'retry', { stageId: deliver.id, attempt: deliver.attempts }, 'admin');
  const retry = h.store.claimStage(deliver.id, 'core', 90_000);
  const first = await h.deliveryExecutor.run({ workItem, stage: retry, project, agent: undefined, signal: new AbortController().signal });
  assert.match(first.output, /创建草稿 PR #1/);
  assert.equal(h.host.calls.push, 1, 'the remote already had this commit, so no second push');
  assert.equal(h.host.calls.create, 1);
  // #43：被中断的第 1 次尝试留下的待确认推送，由第 2 次尝试的确认了结，并指明被谁取代
  const pushes = h.store.listOperations(item.id, 'push');
  assert.deepEqual(pushes.filter(op => op.status === 'pending'), [], 'no push stays pending after the retry confirmed the remote');
  const stale = pushes.find(op => op.key.endsWith(':1:push'));
  assert.equal(stale.result.supersededBy, pushes.find(op => op.key.endsWith(':2:push')).key);
  assert.ok(stale.result.headSha, 'the original result is kept');

  // 再崩一次、再跑一次：既不推送也不新建 PR，只更新已有 PR
  h.store.releaseStage(retry, 'core');
  const third = h.store.claimStage(deliver.id, 'core', 90_000);
  const again = await h.deliveryExecutor.run({ workItem: h.store.getWorkItem(item.id), stage: third, project, agent: undefined, signal: new AbortController().signal });
  assert.match(again.output, /更新草稿 PR #1/);
  assert.deepEqual(h.host.calls, { push: 1, create: 1, update: 1 });
});

test('without a repository or a GitHub App the delivery stage waits for a human with the reason', async t => {
  const h = harness(t);
  const item = h.publish();
  const noApp = new DeliveryExecutor({ store: h.store, workspaces: h.workspaces, codeHost: '未配置 GitHub App：请在 .env 中设置 GITHUB_APP_ID 与 GITHUB_APP_PRIVATE_KEY_PATH' });
  const stage = { ...h.store.listStageTasks(item.id)[1] };
  const result = await noApp.run({ workItem: item, stage, project: h.project, signal: new AbortController().signal });
  assert.match(result.needsAttention, /未配置 GitHub App/);
  const noRepo = await h.deliveryExecutor.run({ workItem: item, stage, project: { ...h.project, repository: undefined }, signal: new AbortController().signal });
  assert.match(noRepo.needsAttention, /未配置 repository/);
  assert.deepEqual(githubCodeHostFromEnv(parseTaskCenterConfig({ projects: [{ id: 'p', name: 'p', workspaceDir: '.' }] }, '/').github, {}),
    { unavailable: '未配置 GitHub App：请在 .env 中设置 GITHUB_APP_ID 与 GITHUB_APP_PRIVATE_KEY_PATH' });
});

test('GitHub App adapter: signs a valid JWT, exchanges it for a repo-scoped token, pushes and manages draft PRs', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const root = mkdtempSync(join(tmpdir(), 'gh-app-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 本地 file:// 远端扮演 github.com 上的仓库：<gitBaseUrl>/acme/demo.git
  const remote = join(root, 'acme', 'demo.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const source = join(root, 'src');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  writeFileSync(join(source, 'a.txt'), 'a\n');
  git(source, 'add', '.');
  git(source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'a');
  git(source, 'branch', 'agent-os/x');

  const seen = [];
  const pulls = [];
  const api = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.url === '/repos/acme/demo/installation') return json(200, { id: 42 });
    if (req.url === '/app/installations/42/access_tokens') return json(201, { token: 'ghs_installation', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (req.url === '/repos/acme/demo/git/ref/heads/agent-os/x') {
      try { return json(200, { object: { sha: git(remote, 'rev-parse', 'refs/heads/agent-os/x') } }); } catch { return json(404, { message: 'Not Found' }); }
    }
    if (req.url.startsWith('/repos/acme/demo/pulls?')) return json(200, pulls.map(p => ({ number: p.number, html_url: p.url })));
    if (req.url === '/repos/acme/demo/pulls' && req.method === 'POST') {
      const pr = { number: 7, url: 'https://github.com/acme/demo/pull/7', ...JSON.parse(body) };
      pulls.push(pr);
      return json(201, { number: pr.number, html_url: pr.url });
    }
    if (req.url === '/repos/acme/demo/pulls/7' && req.method === 'PATCH') return json(200, { number: 7, html_url: 'https://github.com/acme/demo/pull/7' });
    json(404, { message: `unexpected ${req.method} ${req.url}` });
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => api.close());

  const host = new GitHubAppCodeHost({ apiBaseUrl: `http://127.0.0.1:${api.address().port}`, gitBaseUrl: `file://${root}`, appId: '1001', privateKey });
  const repo = { owner: 'acme', repo: 'demo' };

  // JWT：RS256 签名可用 App 公钥验证，iss 为 App ID，有效期不超过 10 分钟
  const [header, payload, signature] = host.appJwt(1_000_000).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { iat: 999_940, exp: 1_000_540, iss: '1001' });
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(createPublicKey(publicKey), Buffer.from(signature, 'base64url')));

  assert.equal(await host.branchHead(repo, 'agent-os/x'), undefined);
  await host.pushBranch(repo, source, 'agent-os/x');
  assert.equal(await host.branchHead(repo, 'agent-os/x'), git(source, 'rev-parse', 'agent-os/x'));
  assert.equal(await host.findOpenPullRequest(repo, 'agent-os/x'), undefined);
  assert.deepEqual(await host.createDraftPullRequest(repo, { branch: 'agent-os/x', base: 'main', title: 'T', body: 'B' }), { number: 7, url: 'https://github.com/acme/demo/pull/7' });
  assert.deepEqual(await host.findOpenPullRequest(repo, 'agent-os/x'), { number: 7, url: 'https://github.com/acme/demo/pull/7' });
  await host.updatePullRequest(repo, 7, { title: 'T2', body: 'B2' });

  assert.equal(pulls[0].draft, true);
  assert.deepEqual(seen.find(r => r.url === '/app/installations/42/access_tokens').body, { repositories: ['demo'] });
  assert.equal(seen.filter(r => r.url === '/repos/acme/demo/installation').length, 1, 'the installation token is cached');
  assert.ok(seen.filter(r => r.url.startsWith('/repos/acme/demo/') && !r.url.endsWith('/installation')).every(r => r.auth === 'Bearer ghs_installation'));
  assert.ok(seen.filter(r => r.url.endsWith('/installation') || r.url.includes('access_tokens')).every(r => r.auth.startsWith('Bearer ey')), 'app endpoints use the JWT');
});

test('config: agents cannot use the core engine or declare built-in capabilities', () => {
  const base = { projects: [{ id: 'p', name: 'p', workspaceDir: '.', models: { anthropic: { apiKeyEnv: 'K' } } }], pricing: [{ provider: 'anthropic', model: 'm', inputPerMTok: 1, outputPerMTok: 1 }] };
  const agent = { id: 'a', role: 'r', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm' };
  assert.throws(() => parseTaskCenterConfig({ ...base, agents: [{ ...agent, engine: 'core' }] }, '/'), /不能使用 core 引擎/);
  assert.throws(() => parseTaskCenterConfig({ ...base, agents: [{ ...agent, capabilities: ['deliver'] }] }, '/'), /由核心内置执行/);
});

test('superseding only touches pending records of the same work item, stage and kind (#43)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'supersede-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const a = store.createWorkItem({ projectId: 'p', template: 'development', title: 'a', goal: 'g' });
  const b = store.createWorkItem({ projectId: 'p', template: 'development', title: 'b', goal: 'g' });
  const record = (key, workItemId, kind, status, result) => store.recordOperation({ key, workItemId, kind, status, ...(result ? { result } : {}) });
  record(`${a.id}:s1:1:push`, a.id, 'push', 'pending', { headSha: 'h1' });
  record(`${a.id}:s1:2:push`, a.id, 'push', 'done', { headSha: 'h1' });
  record(`${a.id}:s1:1:pull_request`, a.id, 'pull_request', 'pending');
  record(`${a.id}:s2:1:push`, a.id, 'push', 'pending', { headSha: 'other-stage' });
  record(`${b.id}:s1:1:push`, b.id, 'push', 'pending', { headSha: 'other-item' });

  const changed = store.supersedeOperations({ workItemId: a.id, kind: 'push', keyPrefix: `${a.id}:s1:`, by: `${a.id}:s1:3:push` });
  assert.equal(changed, 1, 'only the stale push of the same item and stage');
  assert.deepEqual(store.getOperation(`${a.id}:s1:1:push`).result, { headSha: 'h1', supersededBy: `${a.id}:s1:3:push` });
  assert.equal(store.getOperation(`${a.id}:s1:1:push`).status, 'done');
  assert.equal(store.getOperation(`${a.id}:s1:2:push`).result.supersededBy, undefined, 'already done records are left alone');
  assert.equal(store.getOperation(`${a.id}:s1:1:pull_request`).status, 'pending', 'other kinds are left alone');
  assert.equal(store.getOperation(`${a.id}:s2:1:push`).status, 'pending', 'other stages are left alone');
  assert.equal(store.getOperation(`${b.id}:s1:1:push`).status, 'pending', 'other work items are left alone');
  // 没有 result 的待确认记录也能补上 supersededBy
  store.supersedeOperations({ workItemId: a.id, kind: 'pull_request', keyPrefix: `${a.id}:s1:`, by: `${a.id}:s1:3:pull_request` });
  assert.deepEqual(store.getOperation(`${a.id}:s1:1:pull_request`).result, { supersededBy: `${a.id}:s1:3:pull_request` });
});

for (const exists of [false, true]) test(`correction during PR lookup blocks ${exists ? 'update' : 'create'}`, async t => {
  const h = harness(t);
  const item = h.publish();
  h.host.crashOnceAfterPush();
  await h.scheduler.runUntilIdle();
  const failed = stageOf(h.store, item, 'deliver');
  h.store.controlWorkItem(item.id, 'retry', { stageId: failed.id, attempt: failed.attempts }, 'admin');
  const stage = h.store.claimStage(failed.id, 'core', 90_000);
  h.host.findOpenPullRequest = async () => {
    h.store.receiveInstruction(item.id, { clientKey: 'during-lookup', expectedControlVersion: 1, body: '不要修改数据库', mode: 'constraint' }, 'admin');
    return exists ? { number: 7, url: 'https://example.test/pull/7' } : undefined;
  };
  await assert.rejects(h.deliveryExecutor.run({ workItem: h.store.getWorkItem(item.id), stage, project: h.project }), /取代/);
  assert.equal(h.host.calls.create, 0);
  assert.equal(h.host.calls.update, 0);
  assert.ok(h.store.getWorkItem(item.id).pausedByInstruction);
});
