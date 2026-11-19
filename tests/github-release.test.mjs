import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { CodeHostError, DispatchNotSentError, GitHubAppCodeHost, releaseBranch } from '../src/task-center/code-host.ts';

const repo = { owner: 'owner', repo: 'test' };
const sha = 'a'.repeat(40), branch = releaseBranch(sha);
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
function platform(handler) {
  return new GitHubAppCodeHost({ apiBaseUrl: 'https://github.invalid', gitBaseUrl: '', appId: '1', privateKey,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/installation')) return Response.json({ id: 2 });
      if (path === '/app/installations/2/access_tokens') return Response.json({ token: 'test', expires_at: '2099-01-01' });
      assert.equal(init.headers.authorization, 'Bearer test');
      assert.equal(init.headers['x-github-api-version'], '2022-11-28');
      return handler(new URL(url), init);
    } });
}

test('GitHub opts in to a platform-issued run receipt, treating missing responses as ambiguous', async () => {
  for (const [status, body] of [[200, { workflow_run_id: 42 }], [200, {}], [204, null], [404, {}]]) {
    const host = platform((url, init) => {
      assert.equal(url.pathname, '/repos/owner/test/actions/workflows/release.yml/dispatches');
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { ref: branch, inputs: {}, return_run_details: true });
      return new Response(body ? JSON.stringify(body) : null, { status });
    });
    const request = host.dispatchWorkflow(repo, 'release.yml', branch, {});
    if (body?.workflow_run_id) assert.deepEqual(await request, { runId: 42 });
    else await assert.rejects(request, /未返回派发运行编号|找不到发布工作流/);
  }
});

test('the GitHub pin uses a create-only ref and requires both protections without bypass', async () => {
  for (const mode of ['valid', 'missing-delete', 'bypass', 'hidden-bypass', 'conflict']) {
    const writes = [];
    const host = platform((url, init) => {
      const path = decodeURIComponent(url.pathname.replace('/repos/owner/test', ''));
      if (path === `/rules/branches/${branch}`) return Response.json((mode === 'missing-delete' ? ['update'] : ['update','deletion']).map(type => ({ type, ruleset_id: 7 })));
      if (path === '/rulesets/7') return Response.json(mode === 'hidden-bypass' ? {} : { bypass_actors: mode === 'bypass' ? [{actor_id: 7}] : [] });
      if (path === `/git/ref/heads/${branch}` && mode === 'conflict') return Response.json({ object: { sha: 'b'.repeat(40) } });
      if (path.startsWith('/git/ref/')) return new Response(null, { status: 404 });
      assert.equal(path, '/git/refs');
      assert.equal(init.method, 'POST');
      writes.push(JSON.parse(init.body));
      return Response.json({ object: { sha } }, { status: 201 });
    });
    if (mode === 'valid') {
      assert.equal(await host.pinRelease(repo, sha), branch);
      assert.deepEqual(writes, [{ ref: `refs/heads/${branch}`, sha }]);
    } else {
      await assert.rejects(host.pinRelease(repo, sha));
      assert.deepEqual(writes, []);
    }
  }
});

test('the merge snapshot must match both parents, a strictly protected base, and a complete candidate directory', async () => {
  let strict = true, base = 'base', count = 1;
  const host = platform(url => {
    const path = url.pathname.replace('/repos/owner/test', '');
    if (path === '/git/commits/candidate') return Response.json({ parents: [{ sha: base }, { sha: 'head' }] });
    if (path === '/rules/branches/main') return Response.json([{ type: 'required_status_checks', ruleset_id: 7, parameters: { strict_required_status_checks_policy: strict, required_status_checks: [{}] } }]);
    if (path === '/rulesets/7') return Response.json({ bypass_actors: [] });
    assert.equal(path, '/contents/.github/workflows');
    assert.equal(url.searchParams.get('ref'), 'candidate');
    return Response.json(Array(count).fill({ path: '.github/workflows/new.yml', name: 'new.yml', type: 'file' }));
  });
  const pr = { headSha: 'head', mergeCandidate: { sha: 'candidate', baseSha: 'base', baseBranch: 'main' } };
  assert.equal(await host.verifyMergeCandidate(repo, pr, 'main'), 'candidate');
  assert.equal((await host.listWorkflows(repo, 'candidate'))[0].path, '.github/workflows/new.yml');
  count = 1000; await assert.rejects(host.listWorkflows(repo, 'candidate'), /完整列出/);
  strict = false; await assert.rejects(host.verifyMergeCandidate(repo, pr, 'main'), /严格/);
  base = 'different'; await assert.rejects(host.verifyMergeCandidate(repo, pr, 'main'), /目标和头提交/);
});

test('GitHub checks every page and commit status context, and distinguishes unavailable from empty', async () => {
  let scenario = 'many';
  const visited = [];
  const host = platform(url => {
    const page = Number(url.searchParams.get('page'));
    const path = url.pathname.split('/').at(-1);
    visited.push([path, page]);
    if (path === 'check-runs') {
      if (scenario === 'unavailable') return new Response(null, { status: 404 });
      const n = scenario === 'many' ? (page === 1 ? 100 : 1) : 0;
      return Response.json({ total_count: scenario === 'many' ? 101 : 0, check_runs: Array.from({ length: n }, (_, i) => ({
        id: (page - 1) * 100 + i + 1, name: `check ${i}`, status: 'completed', conclusion: page === 2 ? 'failure' : 'success',
      })) });
    }
    assert.equal(path, 'statuses');
    return Response.json(scenario === 'status' ? [{ id: 5, context: 'integration', state: 'failure' }, { id: 1, context: 'integration', state: 'success' }] : []);
  });
  const many = await host.ciStatus(repo, sha);
  assert.equal(many.state, 'failure');
  assert.equal(many.checks.at(-1).id, '101');
  assert.deepEqual(visited, [['check-runs', 1], ['check-runs', 2], ['statuses', 1]]);
  scenario = 'status';
  const status = await host.ciStatus(repo, sha);
  assert.deepEqual([status.state, status.checks.length, status.checks[0].id], ['failure', 1, '5']);
  scenario = 'empty';
  assert.equal((await host.ciStatus(repo, sha)).state, 'none');
  scenario = 'unavailable';
  await assert.rejects(host.ciStatus(repo, sha), error => error.status === 503);
});

test('deployment success must be for the requested environment and the current run attempt', async () => {
  const run = { id: 42, attempt: 2, headSha: sha, url: 'https://github.example/owner/test/actions/runs/42' };
  const good = { state: 'success', environment: 'production', log_url: `${run.url}/job/92` };
  let current = { ...good, log_url: `${run.url}/attempts/1` };
  const host = platform(url => {
    const path = url.pathname.replace('/repos/owner/test', '');
    if (path === '/deployments') {
      assert.equal(url.searchParams.get('sha'), sha);
      assert.equal(url.searchParams.get('environment'), 'production');
      return Response.json([{ id: 8, sha, environment: 'production' }]);
    }
    if (path === '/deployments/8/statuses') return Response.json([current]);
    assert.equal(path, '/actions/runs/42/attempts/2/jobs');
    return Response.json({ jobs: [{ id: 92, run_attempt: 2, run_id: 42, conclusion: 'success', html_url: good.log_url }] });
  });
  assert.equal(await host.deploymentReceipt(repo, run, 'production'), undefined);
  current = { ...good, environment: 'staging' };
  assert.equal(await host.deploymentReceipt(repo, run, 'production'), undefined);
  current = { ...good, state: 'pending' };
  assert.equal(await host.deploymentReceipt(repo, run, 'production'), undefined);
  current = good;
  assert.equal(await host.deploymentReceipt(repo, run, 'production'), 8);
});

test('a successful deployment later marked inactive by newer deploys stays verifiable; a later failure does not', async () => {
  const run = { id: 42, attempt: 1, headSha: sha, url: 'https://github.example/owner/test/actions/runs/42' };
  const success = { state: 'success', environment: 'staging', log_url: run.url };
  const inactive = { state: 'inactive', environment: 'staging', log_url: '' };
  let statuses = [];
  const pages = [];
  const host = platform(url => {
    const path = url.pathname.replace('/repos/owner/test', '');
    if (path === '/deployments') return Response.json([{ id: 8, sha, environment: 'staging' }]);
    if (path === '/actions/runs/42/attempts/1/jobs') return Response.json({ jobs: [] });
    assert.equal(path, '/deployments/8/statuses');
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    assert.equal(url.searchParams.get('per_page'), '100');
    return Response.json(statuses.slice((page - 1) * 100, page * 100));
  });
  // 状态按时间倒序：之后的部署把它标成了 inactive
  statuses = [inactive, success, { state: 'in_progress', environment: 'staging' }];
  assert.equal(await host.deploymentReceipt(repo, run, 'staging'), 8);
  // 超过一页的 inactive 也继续往下翻
  statuses = [...Array(150).fill(inactive), success];
  pages.length = 0;
  assert.equal(await host.deploymentReceipt(repo, run, 'staging'), 8);
  assert.deepEqual(pages, [1, 2]);
  // 成功之后又失败：最近一次实际结果不是成功
  statuses = [inactive, { state: 'failure', environment: 'staging', log_url: run.url }, success];
  assert.equal(await host.deploymentReceipt(repo, run, 'staging'), undefined);
  // 来自另一次运行尝试的成功不算
  statuses = [inactive, { ...success, log_url: `${run.url}/attempts/2` }];
  assert.equal(await host.deploymentReceipt(repo, run, 'staging'), undefined);
  // 全是 inactive 且超过上限：不能完整核对
  statuses = Array(1001).fill(inactive);
  await assert.rejects(host.deploymentReceipt(repo, run, 'staging'), /无法完整核对/);
});

test('dispatch reports "not sent" only when the request certainly never left', async () => {
  const connectError = code => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
  const cases = [
    ['token', () => { throw connectError('ECONNRESET'); }, true],
    ['refused', () => { throw connectError('ECONNREFUSED'); }, true],
    ['dns', () => { throw connectError('ENOTFOUND'); }, true],
    ['multi-address', () => { throw Object.assign(new TypeError('fetch failed'), { cause: new AggregateError([Object.assign(new Error('a'), { code: 'ECONNREFUSED' }), Object.assign(new Error('b'), { code: 'ECONNREFUSED' })]) }); }, true],
    ['reset', () => { throw connectError('ECONNRESET'); }, false],
    ['timeout', () => { throw new DOMException('aborted', 'TimeoutError'); }, false],
    ['5xx', () => new Response('{"message":"bad gateway"}', { status: 502 }), false],
    ['garbled', () => new Response('<html>', { status: 200 }), false],
  ];
  for (const [name, dispatch, notSent] of cases) {
    const host = new GitHubAppCodeHost({ apiBaseUrl: 'https://github.invalid', gitBaseUrl: '', appId: '1', privateKey,
      fetchImpl: async url => {
        const path = new URL(url).pathname;
        if (path.endsWith('/installation')) {
          if (name === 'token') throw connectError('ECONNRESET');
          return Response.json({ id: 2 });
        }
        if (path === '/app/installations/2/access_tokens') return Response.json({ token: 'test', expires_at: '2099-01-01' });
        return dispatch();
      } });
    await assert.rejects(host.dispatchWorkflow(repo, 'release.yml', branch, {}), error => {
      assert.equal(error instanceof DispatchNotSentError, notSent, `${name}: ${error.message}`);
      if (name === '5xx') assert.ok(error instanceof CodeHostError && error.status === 502);
      return true;
    });
  }
});

test('GitHub issue intake reads past ten PR-only pages, including a single updated_at boundary', async () => {
  const watermark = '2026-11-19T08:00:00Z';
  let collected = 0;
  const host = platform(url => {
    assert.equal(url.pathname, '/repos/owner/test/issues');
    const page = Number(url.searchParams.get('page'));
    collected++;
    const row = { updated_at: watermark, labels: [], body: '', title: '修复界面', state: 'open', user: { login: 'fixture' } };
    return Response.json(page > 10 ? [{ ...row, number: 1001, html_url: 'https://github.example/owner/test/issues/1001' }]
      : Array.from({ length: 100 }, (_, i) => ({ ...row, number: 100 * (page - 1) + i + 1, pull_request: {} })));
  });
  const batch = await host.listIssuesUpdatedSince(repo, watermark);
  assert.equal(batch.watermark, watermark);
  assert.deepEqual(batch.issues.map(i => i.number), [1001]);
  assert.equal(collected, 11);
});
