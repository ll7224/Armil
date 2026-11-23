import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, claudeCodeModelEnv, createMockExecutor } from '../src/task-center/executor.ts';
import { DirectStageExecutor } from '../src/task-center/classifier.ts';
import { DockerCli } from '../src/task-center/docker.ts';
import { CODEX_APPARMOR_FILE, CODEX_APPARMOR_PROFILE, CODEX_SECCOMP_PROFILE, DockerStageExecutor, readStageLog } from '../src/task-center/docker-executor.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { workerCommand, workerEnv } from '../src/task-center/worker-command.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { createEgressProxyServer } from '../src/task-center/egress-proxy.ts';
import { ensureGateway } from '../src/task-center/gateway.ts';
import { DockerContainerRunner } from '../src/task-center/worker-daemon.ts';

/** 可用环境变量指向另行构建的镜像（例如验证镜像改动时不覆盖运行中核心使用的 latest） */
const IMAGE = process.env.AGENT_OS_TEST_WORKER_IMAGE ?? 'agent-os-worker:latest';
const docker = new DockerCli();
/** 本机没有 Docker 或镜像未构建时跳过需要容器的测试，并给出原因 */
/**
 * Docker Desktop 在完整测试（多个测试进程并发）时，偶尔会对存在的镜像持续报 No such image 十几秒。
 * 这里最多再等 30 秒，确认真的不可用才跳过，避免整批测试被悄悄跳过。
 */
async function waitForDocker() {
  let reason = await docker.unavailableReason(IMAGE);
  for (let waited = 0; reason && !/未检测到可用的 Docker/.test(reason) && waited < 30_000; waited += 3_000) {
    await new Promise(resolve => setTimeout(resolve, 3_000));
    reason = await docker.unavailableReason(IMAGE);
  }
  return reason;
}
const dockerMissing = await waitForDocker();
const needsDocker = { skip: dockerMissing ?? false, timeout: 60_000 };
/** 旧镜像没有 Gemini CLI 时，Gemini 的容器测试给出重建镜像的提示后跳过 */
const geminiMissing = dockerMissing ?? (spawnSync('docker', ['run', '--rm', '--entrypoint', 'sh', IMAGE, '-c', 'command -v gemini'], { encoding: 'utf8' }).status === 0
  ? undefined : `镜像 ${IMAGE} 没有 Gemini CLI，请先运行 pnpm center:worker-image 重建`);
const needsGemini = { skip: geminiMissing ?? false, timeout: 90_000 };

/**
 * 测试专用的网络、网关与代理端口，避免影响本机正在运行的核心（默认 agent-os-internal / agent-os-gateway / 7421 / 7422）
 */
const TEST_NETWORK = { internalNetwork: 'agent-os-test-internal', gatewayName: 'agent-os-test-gateway' };
const TEST_PORTS = { modelProxy: 17421, egressProxy: 17422 };
const worker = {
  ...parseTaskCenterConfig({ projects: [{ id: 'p', name: 'p', workspaceDir: '.' }] }, process.cwd()).worker,
  ...TEST_NETWORK,
  image: IMAGE,
};

before(async () => {
  if (dockerMissing) return;
  const reason = await ensureGateway(docker, {
    worker,
    modelProxy: { host: '127.0.0.1', port: TEST_PORTS.modelProxy },
    egressProxy: { host: '127.0.0.1', port: TEST_PORTS.egressProxy },
  });
  if (reason) throw new Error(reason);
});

after(async () => {
  if (dockerMissing) return;
  await docker.remove(TEST_NETWORK.gatewayName);
  await docker.exec(['network', 'rm', TEST_NETWORK.internalNetwork]);
});

/**
 * 假 CLI：在容器里按 Claude stream-json 格式输出事件，按模式行事，最后提交一个文件。
 * - wait：每 100ms 输出一行，直到 worktree 里出现 release.flag
 * - silent：什么都不输出，一直挂着
 * - env：把环境变量与 HOME 目录内容写进 env-dump.txt（不提交）
 * - needs-target：经依赖代理访问 options.target（host:port，宿主机上的本地 HTTP 服务，不访问外网）
 * @param options.target needs-target 模式访问的目标
 */
function fakeCli(mode, options = {}) {
  const script = `
    const fs = require('fs'); const { execSync } = require('child_process');
    const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
    /** 经 HTTPS_PROXY 建 CONNECT 隧道访问 host:port 上的明文 HTTP 服务，返回 HTTP 状态行或代理的状态 */
    const viaProxyPlain = target => new Promise((resolve, reject) => {
      const http = require('http');
      const proxy = new URL(process.env.HTTPS_PROXY);
      const auth = Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64');
      const req = http.request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: target, headers: { 'proxy-authorization': 'Basic ' + auth }, timeout: 10000 });
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) return resolve('proxy ' + res.statusCode);
        socket.write('GET / HTTP/1.1\\r\\nHost: ' + target + '\\r\\nConnection: close\\r\\n\\r\\n');
        let data = '';
        socket.on('data', chunk => { data += chunk; });
        socket.on('end', () => resolve(data.split('\\r\\n')[0]));
        socket.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('连接代理超时')));
      req.on('error', reject);
      req.end();
    });
    out({ type: 'system', subtype: 'init', session_id: 's1' });
    (async () => {
      if (${JSON.stringify(mode)} === 'wait') {
        while (!fs.existsSync('release.flag')) {
          out({ type: 'assistant', message: { content: [{ type: 'text', text: '等待放行' }] } });
          await new Promise(r => setTimeout(r, 100));
        }
        fs.unlinkSync('release.flag');
      }
      if (${JSON.stringify(mode)} === 'silent') await new Promise(r => setTimeout(r, 120000));
      if (${JSON.stringify(mode)} === 'loopback') {
        const http = require('http');
        const server = http.createServer((req, res) => res.end('loopback-ok'));
        await new Promise((resolve, reject) => server.listen(3123, '::', resolve).on('error', reject));
        const result = {};
        const execFile = require('util').promisify(require('child_process').execFile);
        for (const host of ['localhost', '127.0.0.1', '[::1]']) {
          result[host] = (await execFile('curl', ['-fsS', '--max-time', '3', 'http://' + host + ':3123/health'])).stdout.trim();
        }
        // 网关需绕过依赖代理；连接到其端口的结果不经过认证代理。
        result.gateway = execSync('curl -sS --max-time 3 -o /dev/null -w %{http_code} http://agent-os-test-gateway:7422/', { encoding: 'utf8' }).trim();
        fs.writeFileSync('loopback-result.json', JSON.stringify(result));
        await new Promise(resolve => server.close(resolve));
      }
      if (${JSON.stringify(mode)} === 'egress') {
        // 直连外网（不走代理）应当失败；经依赖代理访问白名单内的 npm 源应当成功
        const direct = await fetch('https://registry.npmjs.org/is-number', { signal: AbortSignal.timeout(5000) })
          .then(r => 'OK ' + r.status).catch(e => 'FAIL ' + (e.cause?.code || e.name));
        const npm = execSync('npm view is-number version', { encoding: 'utf8' }).trim();
        // curl 读取 HTTPS_PROXY，经依赖代理访问白名单内的源；--noproxy 强制直连则应失败
        const curl = args => { try { return execSync('curl -sS --max-time 10 -o /dev/null -w %{http_code} ' + args, { encoding: 'utf8' }).trim(); } catch (e) { return 'FAIL ' + e.status; } };
        const curlProxy = curl('https://registry.npmjs.org/is-number');
        const curlDirect = curl("--noproxy '*' https://registry.npmjs.org/is-number");
        fs.writeFileSync('egress-result.json', JSON.stringify({ direct, npm, curlProxy, curlDirect }));
      }
      if (${JSON.stringify(mode)} === 'needs-target') {
        // 经代理访问白名单外的本地目标：首次被代理拒绝（随后阶段被暂停、容器被终止），批准后的重跑能访问。
        // 目标是宿主机上的本地 HTTP 服务，不依赖外网（#125）
        const target = ${JSON.stringify(options.target ?? '')};
        const status = await viaProxyPlain(target).catch(error => 'error ' + error.message);
        out({ type: 'assistant', message: { content: [{ type: 'text', text: target + ' -> ' + status }] } });
        // 被代理拒绝：等阶段被暂停后终止容器（最多 30 秒）；其他意外结果立即失败并说明原因，不再干等
        if (status.startsWith('proxy 403')) await new Promise(r => setTimeout(r, 30000));
        if (!status.startsWith('HTTP/1.1 200')) { process.stderr.write('访问 ' + target + ' 的结果不是 200：' + status + '\\n'); process.exit(3); }
        fs.writeFileSync('target.txt', status + '\\n');
      }
      if (${JSON.stringify(mode)} === 'escalate') {
        const reply = execSync('agent-os-escalate "需要访问生产数据库" "排查线上数据"', { encoding: 'utf8' });
        out({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
        await new Promise(r => setTimeout(r, 120000));
      }
      if (${JSON.stringify(mode)} === 'env') {
        fs.writeFileSync('env-dump.txt', JSON.stringify({
          env: process.env, home: fs.readdirSync(process.env.HOME), hostHome: fs.existsSync('/Users'),
          gitConfig: execSync('git config --list --show-origin').toString(),
        }));
      }
      fs.writeFileSync('hello.txt', 'hi\\n');
      execSync('git add hello.txt && git commit -q -m "add hello"');
      out({ type: 'result', subtype: 'success', result: '完成：新增 hello.txt', session_id: 's1' });
    })();`;
  return () => ['node', '-e', script];
}

/**
 * 测试环境：临时 git 仓库（项目源码）+ 数据目录 + 调度器。
 * @param mode 假 CLI 模式
 */
function harness(t, { mode = 'plain', limits, dataDir, dbPath, owner = 'core-1', cliOptions } = {}) {
  const root = dataDir ? undefined : mkdtempSync(join(tmpdir(), 'docker-worker-'));
  if (root) t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = dataDir ?? join(root, 'data');
  const repo = dataDir ? join(dataDir, '..', 'repo') : join(root, 'repo');
  if (!dataDir) {
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'README.md'), '# demo\n');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  }
  const { db } = openDatabase(dbPath ?? join(data, 'tc.db'));
  const project = { id: 'demo', name: 'demo', workspaceDir: repo, maxConcurrency: 1, models: {}, baseRef: 'HEAD', ...(limits ? { limits } : {}) };
  const agents = new AgentRegistry([{
    id: 'coder', role: '程序员', capabilities: ['product', 'develop'], engine: 'claude-code', provider: 'anthropic',
    model: 'claude-opus-5-5', skills: [], projects: ['demo'], maxConcurrency: 1,
  }], [project]);
  const access = new ModelAccessRegistry();
  const executor = new DockerStageExecutor({ dataDir: data, worker, docker, commandFor: fakeCli(mode, cliOptions) });
  const store = new TaskStore(db);
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli: executor }), [project], {
    agents, owner, leaseMs: 90_000, pollIntervalMs: 50,
    modelAccess: {
      registry: access,
      anthropicBaseUrl: `http://127.0.0.1:${TEST_PORTS.modelProxy}/anthropic`,
      openaiBaseUrl: `http://127.0.0.1:${TEST_PORTS.modelProxy}/openai/v1`,
    },
  });
  return { root, data, repo, db, store, scheduler, access, project };
}

/**
 * 在测试端口上启动依赖代理（经测试网关可达），拒绝时暂停对应阶段。
 * @param extraPorts 额外放行的端口（本地测试目标的端口）；缺省只放行 80 / 443
 */
async function startEgress(t, h, extraPorts = []) {
  const proxy = createEgressProxyServer({
    store: h.store, access: h.access, projects: [{ ...h.project, egress: { allow: ['registry.npmjs.org'] } }],
    onPause: (context, reason) => h.scheduler.pauseStage(context.stageId, reason),
    ...(extraPorts.length ? { allowedPorts: [80, 443, ...extraPorts] } : {}),
  });
  await new Promise(resolve => proxy.listen(TEST_PORTS.egressProxy, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { proxy.closeAllConnections(); proxy.close(resolve); }));
}

/** 发布一个单阶段工作项；测试结束时（无论成败）删除它留下的容器 */
function publish(store, t) {
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: '写个 hello', goal: '新增 hello.txt' });
  t?.after(async () => {
    for (const container of await docker.findByLabel({ 'agent-os.work-item': item.id })) await docker.remove(container.id);
  });
  return item;
}

/** 等待条件成立（轮询） */
async function until(check, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('等待超时');
}

const branchLog = (repoMirror, branch) => execFileSync('git', ['-C', repoMirror, 'log', '--format=%an|%s', branch]).toString().trim().split('\n');

test('without Docker the CLI stages wait with a clear reason and are never run on the host', async t => {
  const missing = await new DockerCli('docker-binary-that-does-not-exist', { retryDelayMs: 10 }).unavailableReason(IMAGE);
  assert.match(missing, /自动执行不可用：未检测到可用的 Docker/);

  const dir = mkdtempSync(join(tmpdir(), 'no-docker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const project = { id: 'demo', name: 'demo', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} };
  let ran = 0;
  const cli = { run: async () => { ran++; return { output: 'x' }; }, inspectInterrupted: async () => ({ kind: 'restart' }) };
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli }), [project], {
    agents: new AgentRegistry([{ id: 'coder', role: '程序员', capabilities: ['develop', 'test'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1 }], [project]),
    owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
    engineUnavailable: engine => (engine === 'direct' ? undefined : missing),
  });
  const item = store.createWorkItem({ projectId: 'demo', template: 'development', title: 't', goal: 'g' });
  await scheduler.runUntilIdle();
  const [develop] = store.listStageTasks(item.id);
  assert.equal(develop.status, 'ready');
  assert.equal(develop.waitingReason, missing);
  assert.equal(ran, 0);
});

test('a stage runs in a labelled container on its own worktree and leaves a commit on the work item branch', needsDocker, async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();

  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'completed', stage.error);
  assert.match(stage.result, /完成：新增 hello\.txt/);
  assert.match(stage.result, new RegExp(`分支 agent-os/${item.id} 新增提交：\\n- [0-9a-f]{8} add hello`));

  const mirror = join(h.data, 'core-repos', 'demo.git');
  assert.deepEqual(branchLog(mirror, `agent-os/${item.id}`), ['Agent OS Worker|add hello', 't|init']);
  assert.equal(execFileSync('git', ['-C', h.repo, 'branch', '--list', 'agent-os/*']).toString().trim(), '', 'the user repo is untouched');

  const log = await readStageLog(h.data, stage);
  assert.equal(log.attempt, 1);
  assert.match(log.text, /"type":"result"/);
  assert.deepEqual(await docker.findByLabel({ 'agent-os.stage': stage.id }), [], 'container removed after completion');
});

test('the container has no real API key, no GitHub credentials and no host home directory', needsDocker, async t => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-HOST-SECRET';
  process.env.GITHUB_TOKEN = 'ghp_HOST_SECRET';
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; delete process.env.GITHUB_TOKEN; });
  const h = harness(t, { mode: 'env' });
  t.after(() => h.db.close());
  // 用户仓库的远端 URL 里带着 Token：镜像不应把它带进容器
  execFileSync('git', ['-C', h.repo, 'remote', 'add', 'origin', 'https://x-access-token:ghp_IN_REMOTE_URL@github.com/acme/demo.git']);
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'completed', stage.error);
  assert.match(stage.result, /worktree 中还有未提交的改动/, 'env-dump.txt was left uncommitted');

  const record = JSON.parse(readFileSync(join(h.data, 'attempts', stage.id, 'attempt-1.json'), 'utf8'));
  const dump = JSON.parse(readFileSync(join(record.worktree, 'env-dump.txt'), 'utf8'));
  const everything = JSON.stringify(dump);
  assert.ok(!everything.includes('HOST-SECRET') && !everything.includes('HOST_SECRET'), 'host secrets do not leak');
  assert.ok(!everything.includes('ghp_IN_REMOTE_URL'), 'remote URL credentials do not leak');
  assert.equal(dump.env.GITHUB_TOKEN, undefined);
  assert.match(dump.env.ANTHROPIC_API_KEY, /^aos_px_/, 'only the attempt-scoped proxy token');
  assert.equal(dump.env.ANTHROPIC_BASE_URL, 'http://agent-os-test-gateway:7421/anthropic');
  assert.equal(dump.env.OPENAI_BASE_URL, 'http://agent-os-test-gateway:7421/openai/v1');
  // Claude Code 可能请求的各档位模型都固定为 Agent 的模型，不会落到价格表外的内置默认模型
  for (const name of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
    assert.equal(dump.env[name], 'claude-opus-5-5', name);
  }
  assert.match(dump.env.HTTPS_PROXY, /^http:\/\/agent-os:aos_px_[^@]+@agent-os-test-gateway:7422$/);
  assert.equal(dump.hostHome, false, 'host /Users is not mounted');
  assert.ok(!dump.home.includes('.claude.json') && !dump.home.includes('.codex') && !dump.home.includes('.ssh'));
  assert.equal(h.access.resolve(dump.env.ANTHROPIC_API_KEY), undefined, 'token revoked after the run');
});

test('silent CLI output aborts and fails the stage; the container is cleaned up', needsDocker, async t => {
  const h = harness(t, { mode: 'silent', limits: { silentTimeoutMs: 1500, maxDurationMs: 600_000 } });
  t.after(() => h.db.close());
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'failed');
  assert.match(stage.error, /静默超时/);
  await until(async () => (await docker.findByLabel({ 'agent-os.stage': stage.id })).length === 0);
});

test('hitting the total duration limit pauses the stage for a human', needsDocker, async t => {
  const h = harness(t, { mode: 'wait', limits: { silentTimeoutMs: 60_000, maxDurationMs: 2500 } });
  t.after(() => h.db.close());
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'needs_attention');
  assert.match(stage.attentionReason, /达到单次执行时长上限/);
  assert.equal(h.store.getWorkItem(item.id).status, 'needs_attention');
});

test('after a core restart the still-running container is reattached, not rerun', needsDocker, async t => {
  const first = harness(t, { mode: 'wait' });
  const item = publish(first.store, t);
  await first.scheduler.tick();
  const [stage] = first.store.listStageTasks(item.id);
  const [running] = await until(async () => {
    const found = await docker.findByLabel({ 'agent-os.stage': stage.id, 'agent-os.attempt': `${stage.id}-a1` });
    return found.length && found[0].state === 'running' ? found : undefined;
  });
  assert.equal(running.name, `aos-${stage.id}-a1`);
  const recordPath = join(first.data, 'attempts', stage.id, 'attempt-1.json');
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  const mounts = JSON.parse((await docker.exec(['inspect', '--format', '{{json .Mounts}}', running.id])).stdout);
  assert.deepEqual(mounts.filter(m => m.RW).map(m => m.Destination), [record.worktree]);

  // 核心停机：脱离容器但不停止它，认领留在数据库
  await first.scheduler.stop();
  first.db.close();
  assert.equal((await docker.state(running.name)).state, 'running', 'container keeps running while the core is down');

  const second = harness(t, { mode: 'wait', dataDir: first.data, owner: 'core-2' });
  t.after(() => second.db.close());
  await second.scheduler.tick();
  assert.equal(second.store.getStageTask(stage.id).owner, 'core-2');
  // 接回在后台异步启动：等它重新登记原令牌（CLI 在容器里继续用这个令牌访问代理）
  await until(() => second.access.resolve(record.accessToken));

  writeFileSync(join(record.worktree, 'release.flag'), '');
  await second.scheduler.runUntilIdle();
  const done = second.store.getStageTask(stage.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.attempts, 1, 'reattached, not a new attempt');
  assert.deepEqual(branchLog(join(first.data, 'core-repos', 'demo.git'), `agent-os/${item.id}`)[0], 'Agent OS Worker|add hello');
  assert.equal(second.access.resolve(record.accessToken), undefined);
  assert.match((await readStageLog(first.data, done)).text, /等待放行[\s\S]*"type":"result"/, 'the replayed log covers the whole run');
});

test('a container that finished while the core was down is backfilled from its exit code and commits', needsDocker, async t => {
  const first = harness(t, { mode: 'wait' });
  const item = publish(first.store, t);
  await first.scheduler.tick();
  const [stage] = first.store.listStageTasks(item.id);
  await until(async () => (await docker.findByLabel({ 'agent-os.stage': stage.id })).some(c => c.state === 'running'));
  const record = JSON.parse(readFileSync(join(first.data, 'attempts', stage.id, 'attempt-1.json'), 'utf8'));
  await first.scheduler.stop();
  first.db.close();

  writeFileSync(join(record.worktree, 'release.flag'), '');
  await until(async () => (await docker.state(record.container))?.state === 'exited');

  let reran = false;
  const second = harness(t, { mode: 'wait', dataDir: first.data, owner: 'core-2' });
  t.after(() => second.db.close());
  const originalRun = DockerStageExecutor.prototype.run;
  DockerStageExecutor.prototype.run = function (...args) { reran = true; return originalRun.apply(this, args); };
  t.after(() => { DockerStageExecutor.prototype.run = originalRun; });
  await second.scheduler.runUntilIdle();

  const done = second.store.getStageTask(stage.id);
  assert.equal(done.status, 'completed', done.error);
  assert.match(done.result, /add hello/);
  assert.equal(reran, false);
  assert.equal(await docker.state(record.container), undefined, 'container removed after backfill');
});

test('Claude Code is pinned to priced models: every tier and subagents use the agent model, background work uses smallModel', () => {
  const pinned = claudeCodeModelEnv({ engine: 'claude-code', model: 'vm2api/claude-opus-5-5' });
  assert.deepEqual(new Set(Object.values(pinned)), new Set(['vm2api/claude-opus-5-5']));
  assert.ok(['ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'].every(name => name in pinned));

  const withSmall = claudeCodeModelEnv({ engine: 'claude-code', model: 'claude-opus-5-5', smallModel: 'claude-haiku-5-5' });
  assert.equal(withSmall.ANTHROPIC_SMALL_FAST_MODEL, 'claude-haiku-5-5');
  assert.equal(withSmall.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'claude-haiku-5-5');
  assert.equal(withSmall.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-opus-5-5');
  assert.equal(withSmall.CLAUDE_CODE_SUBAGENT_MODEL, 'claude-opus-5-5');

  assert.deepEqual(claudeCodeModelEnv({ engine: 'codex', model: 'gpt-test' }), {});
});

test('smallModel only applies to claude-code and gemini-cli agents and need not be in the official price table', () => {
  const config = agent => ({
    dataDir: '/tmp/tc',
    pricing: [
      { provider: 'anthropic', model: 'claude-opus-5-5', inputPerMTok: 4, outputPerMTok: 20 },
      { provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMTok: 0.1, outputPerMTok: 0.5 },
    ],
    projects: [{ id: 'p', name: 'p', workspaceDir: '.', models: { anthropic: { apiKeyEnv: 'K' } } }],
    agents: [{ id: 'a', role: 'r', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5', ...agent }],
  });
  assert.doesNotThrow(() => parseTaskCenterConfig(config({ smallModel: 'claude-haiku-5-5' }), '/'));
  assert.doesNotThrow(() => parseTaskCenterConfig(config({ smallModel: 'claude-haiku-4-5' }), '/'), 'an unpriced small model only loses its cost estimate (D21)');
  assert.throws(() => parseTaskCenterConfig(config({ engine: 'direct', capabilities: ['classify'], smallModel: 'claude-haiku-5-5' }), '/'), /smallModel 只对 claude-code 与 gemini-cli 引擎有效/);
});

test('worker command never uses permission-bypass flags', () => {
  const agent = { id: 'a', role: 'r', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5', skills: [], maxConcurrency: 1 };
  const claude = workerCommand(agent, '做事', worker, 'http://h/openai/v1');
  const codex = workerCommand({ ...agent, engine: 'codex', provider: 'openai', model: 'gpt-test' }, '做事', worker, 'http://h/openai/v1');
  for (const command of [claude, codex]) {
    assert.ok(!command.some(arg => /dangerously|--yolo|bypassPermissions/.test(arg)), command.join(' '));
  }
  assert.deepEqual(claude.slice(claude.indexOf('--permission-mode'), claude.indexOf('--permission-mode') + 2), ['--permission-mode', 'dontAsk']);
  assert.deepEqual(codex.slice(0, 4), ['codex', '--disable', 'plugins', 'exec']);
  assert.ok(codex.includes('model_providers.agent_os.base_url="http://h/openai/v1"'));
  assert.deepEqual(codex.slice(codex.indexOf('--sandbox'), codex.indexOf('--sandbox') + 2), ['--sandbox', 'workspace-write']);
  assert.ok(codex.includes('sandbox_workspace_write.network_access=true'), 'tool commands can reach the egress proxy');
  assert.ok(codex.indexOf('otel.metrics_exporter="none"') > codex.indexOf('exec'), 'metrics export is disabled after exec, where codex honours it');
  const env = workerEnv({ token: 'aos_px_t', anthropicBaseUrl: 'http://127.0.0.1:9999/anthropic', openaiBaseUrl: 'http://127.0.0.1:9999/openai/v1' }, 'agent-os-gateway');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://agent-os-gateway:7421/anthropic', 'host port is replaced by the fixed gateway port');
  assert.equal(env.HTTPS_PROXY, 'http://agent-os:aos_px_t@agent-os-gateway:7422');
  assert.equal(env.NO_PROXY, 'agent-os-gateway,localhost,127.0.0.1,::1');
  assert.equal(env.no_proxy, env.NO_PROXY);
});

test('logs API returns the latest attempt log, a specific attempt, or 404', async t => {
  const { AdminTokenStore } = await import('../src/task-center/auth.ts');
  const { UsageLedger } = await import('../src/task-center/usage-ledger.ts');
  const { createTaskCenterServer } = await import('../src/task-center/http.ts');
  const { StageLogSchema } = await import('../src/task-center/api-contract.ts');
  const { stageLogPath } = await import('../src/task-center/docker-executor.ts');
  const { mkdirSync } = await import('node:fs');

  const dir = mkdtempSync(join(tmpdir(), 'logs-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const project = { id: 'demo', name: 'demo', workspaceDir: dir, maxConcurrency: 1, models: {} };
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'c', 90_000);
  store.releaseStage(stage.id, 'c');
  store.claimStage(stage.id, 'c', 90_000);
  for (const attempt of [1, 2]) {
    mkdirSync(join(dir, 'logs', stage.id), { recursive: true });
    writeFileSync(stageLogPath(dir, stage.id, attempt), `第 ${attempt} 次尝试的日志\n`);
  }

  const tokens = new AdminTokenStore(db);
  const admin = tokens.issue();
  const server = createTaskCenterServer({
    store, tokens, projects: [project], ledger: new UsageLedger(db),
    readLog: (s, attempt) => readStageLog(dir, s, attempt),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = path => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${admin}` } });

  const latest = StageLogSchema.parse(await (await get(`/api/v1/stages/${stage.id}/logs`)).json());
  assert.deepEqual([latest.attempt, latest.text, latest.truncated], [2, '第 2 次尝试的日志\n', false]);
  assert.equal((await (await get(`/api/v1/stages/${stage.id}/logs?attempt=1`)).json()).text, '第 1 次尝试的日志\n');
  assert.equal((await get(`/api/v1/stages/${stage.id}/logs?attempt=3`)).status, 404);
  assert.equal((await get('/api/v1/stages/nope/logs')).status, 404);
});

test('container loopback and gateway bypass the proxy without a network escalation', needsDocker, async t => {
  const h = harness(t, { mode: 'loopback' });
  t.after(() => h.db.close());
  await startEgress(t, h);
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'completed', `${stage.error ?? ''}\n${(await readStageLog(h.data, stage))?.text ?? ''}`);
  const record = JSON.parse(readFileSync(join(h.data, 'attempts', stage.id, 'attempt-1.json'), 'utf8'));
  const result = JSON.parse(readFileSync(join(record.worktree, 'loopback-result.json'), 'utf8'));
  for (const host of ['localhost', '127.0.0.1', '[::1]']) assert.equal(result[host], 'loopback-ok', host);
  assert.equal(result.gateway, '400', 'direct request reaches the gateway proxy without proxy authentication');
  assert.deepEqual(h.store.listEscalations({ workItemId: item.id }), []);
});

test('the worker cannot reach the internet directly, but can install allowlisted dependencies through the proxy', needsDocker, async t => {
  const h = harness(t, { mode: 'egress' });
  t.after(() => h.db.close());
  await startEgress(t, h);
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'completed', stage.error);
  const record = JSON.parse(readFileSync(join(h.data, 'attempts', stage.id, 'attempt-1.json'), 'utf8'));
  const result = JSON.parse(readFileSync(join(record.worktree, 'egress-result.json'), 'utf8'));
  assert.match(result.direct, /^FAIL/, `direct internet must fail, got ${result.direct}`);
  assert.match(result.npm, /^\d+\.\d+\.\d+$/, 'npm reached registry.npmjs.org through the proxy');
  assert.equal(result.curlProxy, '200', 'curl is installed and reaches an allowlisted host through the proxy');
  assert.match(result.curlDirect, /^FAIL/, `curl without the proxy must fail, got ${result.curlDirect}`);
  assert.deepEqual(h.store.listNetworkDenials(item.id), []);
});

test('a non-allowlisted host pauses the stage; after approval the rerun can reach it', needsDocker, async t => {
  // 目标是宿主机上的本地 HTTP 服务（不在白名单里），依赖代理在宿主机上替容器连接它；不访问外网（#125）
  const target = createServer((req, res) => res.end('target-ok'));
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { target.closeAllConnections(); target.close(resolve); }));
  const host = `127.0.0.1:${target.address().port}`;
  const h = harness(t, { mode: 'needs-target', cliOptions: { target: host } });
  t.after(() => h.db.close());
  await startEgress(t, h, [target.address().port]);
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();

  /** 断言失败时附上阶段日志，直接看到假 CLI 访问目标的结果与代理的回应 */
  const logOf = async stage => (await readStageLog(h.data, stage).catch(() => undefined))?.text ?? '（没有日志）';
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'needs_attention', `${stage.error ?? ''}\n${await logOf(stage)}`);
  assert.match(stage.attentionReason, /访问 127\.0\.0\.1/);
  assert.deepEqual(h.store.listNetworkDenials(item.id).map(d => [d.host, d.port]), [['127.0.0.1', target.address().port]]);
  await until(async () => (await docker.findByLabel({ 'agent-os.stage': stage.id })).length === 0);

  const [escalation] = h.store.listEscalations({ status: 'pending' });
  h.store.decideEscalation(escalation.id, 'approved', '允许访问本地测试目标');
  await h.scheduler.runUntilIdle();
  const done = h.store.getStageTask(stage.id);
  const log = await logOf(done);
  assert.equal(done.status, 'completed', `${done.error ?? ''}\n${log}`);
  assert.equal(done.attempts, 2);
  assert.match(log, new RegExp(`${host.replaceAll('.', '\\.')} -> HTTP/1\\.1 200`));
});

test('an agent-initiated escalation pauses the stage; rejecting it stops the task', needsDocker, async t => {
  const h = harness(t, { mode: 'escalate' });
  t.after(() => h.db.close());
  await startEgress(t, h);
  const item = publish(h.store, t);
  await h.scheduler.runUntilIdle();

  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'needs_attention');
  const [escalation] = h.store.listEscalations({ workItemId: item.id });
  assert.deepEqual([escalation.kind, escalation.subject, escalation.detail], ['agent', '需要访问生产数据库', '排查线上数据']);
  assert.match((await readStageLog(h.data, { id: stage.id, attempts: 1 })).text, /已提交越界申请/);

  h.store.decideEscalation(escalation.id, 'rejected', '不允许');
  assert.equal(h.store.getStageTask(stage.id).status, 'failed');
  assert.equal(h.store.getWorkItem(item.id).status, 'failed');
});

test('the development test stage refuses to run on a commit other than the one that was pushed', needsDocker, async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.store.createWorkItem({ projectId: 'demo', template: 'development', title: 't', goal: 'g' });
  h.store.setPullRequest(item.id, { number: 1, url: 'https://github.example/pull/1', branch: `agent-os/${item.id}`, headSha: 'f'.repeat(40) });
  const testStage = h.store.listStageTasks(item.id).find(s => s.stageKey === 'test');
  h.store.claimStage(testStage.id, 'core-1', 90_000, 'coder');
  const executor = new DockerStageExecutor({ dataDir: h.data, worker, docker, commandFor: fakeCli('plain') });
  const result = await executor.run({
    workItem: h.store.getWorkItem(item.id), stage: h.store.getStageTask(testStage.id), project: h.project,
    agent: { id: 'coder', role: '测试员', engine: 'claude-code' }, signal: new AbortController().signal,
    modelAccess: { token: 'aos_px_t', anthropicBaseUrl: 'http://127.0.0.1:1/anthropic', openaiBaseUrl: 'http://127.0.0.1:1/openai/v1' },
  });
  assert.match(result.needsAttention, /测试要检验的提交 ffffffff 与工作项分支当前提交 [0-9a-f]{8} 不一致/);
  assert.deepEqual(await docker.findByLabel({ 'agent-os.work-item': item.id }), [], 'no container was started');
});

test('manual retry after core restart stops an orphan worker before creating another attempt', needsDocker, async t => {
  const h = harness(t, { mode: 'wait' });
  t.after(() => h.db.close());
  const item = publish(h.store, t);
  h.scheduler.start();
  const stage = await until(() => h.store.listStageTasks(item.id).find(s => s.status === 'claimed'));
  await until(async () => (await docker.findByLabel({ 'agent-os.stage': stage.id })).some(c => c.state === 'running'));
  await h.scheduler.stop(); // shutdown detaches the container.
  h.store.markNeedsAttention(stage.id, 'core-1', '自动接续次数已达上限');
  const next = harness(t, { dataDir: h.data, dbPath: join(h.data, 'tc.db'), owner: 'core-2' });
  t.after(() => next.db.close());
  await next.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 1 }, 'admin');
  const old = await docker.findByLabel({ 'agent-os.stage': stage.id });
  assert.ok(old.every(c => c.state === 'exited' || c.state === 'dead'), 'no old writer remains when retry is accepted');
  await next.scheduler.runUntilIdle();
  assert.equal(next.store.getStageTask(stage.id).attempts, 2);
  assert.equal(next.store.getWorkItem(item.id).status, 'completed');
  assert.ok(await readStageLog(h.data, stage, 1), 'old attempt log remains readable');
});

test('codex workers get the custom seccomp profile; claude-code workers keep the Docker default', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'seccomp-spec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const specs = [];
  const executor = new DockerStageExecutor({ dataDir: dir, worker,
    workspaces: { prepareWorker: async () => ({ worktree: dir, mirror: dir, branch: 'b', baseCommit: 'c' }) },
    docker: { remove: async () => {}, runDetached: async spec => { specs.push(spec); throw new Error('stop after spec'); } }, commandFor: () => [] });
  const agent = { id: 'a', role: 'r', capabilities: ['develop'], provider: 'openai', model: 'm', skills: [], maxConcurrency: 1 };
  for (const [index, engine] of ['codex', 'claude-code'].entries()) {
    await assert.rejects(executor.run({ stage: { id: `s${index}`, attempts: 1, stageKey: 'develop', capability: 'develop' },
      workItem: { id: 'w', template: 'development', title: 't', goal: 'g' }, project: { id: 'p', workspaceDir: dir },
      agent: { ...agent, engine }, signal: new AbortController().signal, modelAccess: { token: 't', anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' } }), /stop after spec/);
  }
  assert.deepEqual(specs[0].securityOpts, [`seccomp=${CODEX_SECCOMP_PROFILE}`]);
  assert.equal(specs[1].securityOpts, undefined);
});

test('on an AppArmor host codex workers also get the agent-os-codex AppArmor profile; claude-code workers keep docker-default', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apparmor-spec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const specs = [];
  const executor = new DockerStageExecutor({ dataDir: dir, worker,
    workspaces: { prepareWorker: async () => ({ worktree: dir, mirror: dir, branch: 'b', baseCommit: 'c' }) },
    docker: { appArmorEnabled: async () => true, remove: async () => {}, runDetached: async spec => { specs.push(spec); throw new Error('stop after spec'); } }, commandFor: () => [] });
  const agent = { id: 'a', role: 'r', capabilities: ['develop'], provider: 'openai', model: 'm', skills: [], maxConcurrency: 1 };
  for (const [index, engine] of ['codex', 'claude-code'].entries()) {
    await assert.rejects(executor.run({ stage: { id: `s${index}`, attempts: 1, stageKey: 'develop', capability: 'develop' },
      workItem: { id: 'w', template: 'development', title: 't', goal: 'g' }, project: { id: 'p', workspaceDir: dir },
      agent: { ...agent, engine }, signal: new AbortController().signal, modelAccess: { token: 't', anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' } }), /stop after spec/);
  }
  assert.deepEqual(specs[0].securityOpts, [`seccomp=${CODEX_SECCOMP_PROFILE}`, `apparmor=${CODEX_APPARMOR_PROFILE}`]);
  assert.equal(specs[1].securityOpts, undefined);
});

test('the codex AppArmor profile is docker-default with `deny mount,` replaced by the mounts bwrap needs', () => {
  const profile = readFileSync(CODEX_APPARMOR_FILE, 'utf8');
  const rules = profile.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  assert.ok(rules.includes(`profile ${CODEX_APPARMOR_PROFILE} flags=(attach_disconnected,mediate_deleted) {`));
  assert.ok(!rules.includes('deny mount,'), 'the blanket mount deny is what breaks bwrap');
  // 不能放开全部挂载：每条 mount 都写明了选项与目标，pivot_root 写明了新旧根
  assert.ok(!rules.some(rule => /^(mount|pivot_root|remount)\s*,$/.test(rule)), 'no unqualified mount / pivot_root rule');
  for (const rule of rules.filter(rule => rule.startsWith('mount '))) assert.match(rule, /options( in)?=?\s*\(.+\).* -> \/\S*,$/, rule);
  assert.deepEqual(rules.filter(rule => rule.startsWith('pivot_root')), ['pivot_root oldroot=/tmp/oldroot/ /tmp/,', 'pivot_root oldroot=/newroot/ /newroot/,']);
  // docker-default 的其余限制原样保留
  for (const kept of ['deny @{PROC}/sysrq-trigger rwklx,', 'deny @{PROC}/kcore rwklx,', 'deny /sys/firmware/** rwklx,', 'deny /sys/kernel/security/** rwklx,', 'umount,'])
    assert.ok(rules.includes(kept), kept);
});

test('the codex seccomp profile only adds the namespace and mount calls bwrap needs', () => {
  const profile = JSON.parse(readFileSync(CODEX_SECCOMP_PROFILE, 'utf8'));
  assert.equal(profile.defaultAction, 'SCMP_ACT_ERRNO');
  const added = profile.syscalls.filter(rule => rule.comment?.startsWith('agent-os'));
  assert.equal(added.length, 1);
  assert.deepEqual(added[0], { ...added[0], names: ['clone', 'mount', 'pivot_root', 'umount2', 'unshare'], action: 'SCMP_ACT_ALLOW' });
  assert.equal(added[0].includes, undefined, 'unconditional: the kernel still checks capabilities inside the new user namespace');
  const allowedAnywhere = new Set(profile.syscalls.filter(rule => rule.action === 'SCMP_ACT_ALLOW' && !rule.includes?.caps).flatMap(rule => rule.names));
  // 其他需要 CAP_SYS_ADMIN 的调用仍保持 Docker 默认的限制
  for (const name of ['bpf', 'setns', 'fanotify_init', 'syslog', 'quotactl']) assert.ok(!allowedAnywhere.has(name), name);
  const clone3 = profile.syscalls.find(rule => rule.names.includes('clone3') && rule.action === 'SCMP_ACT_ERRNO');
  assert.equal(clone3?.errnoRet, 38, 'clone3 still returns ENOSYS so glibc falls back to the filtered clone');
});

test('inside the worker image codex can build its bwrap sandbox only with the custom profile, and isolation holds', needsDocker, () => {
  const run = (options, script) => {
    try {
      return execFileSync('docker', ['run', '--rm', ...options, '--workdir', '/tmp', IMAGE, 'sh', '-c', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000 });
    } catch (error) { return `${error.stdout ?? ''}${error.stderr ?? ''}`; }
  };
  const sandboxed = `timeout 20 codex sandbox -c 'sandbox_mode="workspace-write"' sh -c 'echo inside-ok; touch /etc/x 2>/dev/null && echo etc-writable || echo etc-blocked; touch /tmp/w && echo tmp-writable' 2>&1`;
  assert.match(run([], sandboxed), /bwrap: No permissions to create a new namespace/, 'Docker default seccomp blocks bwrap');
  const output = run(['--security-opt', `seccomp=${CODEX_SECCOMP_PROFILE}`], sandboxed);
  assert.match(output, /inside-ok/);
  assert.match(output, /etc-blocked/);
  assert.match(output, /tmp-writable/);
  // 容器自身（不在新建的 user namespace 里）仍不能挂载或建挂载命名空间
  const outside = run(['--security-opt', `seccomp=${CODEX_SECCOMP_PROFILE}`],
    'mount -t tmpfs none /mnt 2>/dev/null && echo mount-ok || echo mount-denied; unshare --mount true 2>/dev/null && echo unshare-ok || echo unshare-denied');
  assert.match(outside, /mount-denied/);
  assert.match(outside, /unshare-denied/);
});

test('codex sandboxed tool commands can open connections only with network access enabled', needsDocker, () => {
  // 只用容器内回环，不依赖外网：断网时 Codex 沙箱连本机端口也不能连
  const probe = flag => execFileSync('docker', ['run', '--rm', '--security-opt', `seccomp=${CODEX_SECCOMP_PROFILE}`, '--workdir', '/tmp', IMAGE, 'sh', '-c',
    `node -e "require('http').createServer((q,r)=>r.end('ok')).listen(3124,'127.0.0.1')" & sleep 1; timeout 20 codex sandbox -c 'sandbox_mode="workspace-write"' ${flag} curl -sS --max-time 3 -o /dev/null -w 'code=%{http_code}' http://127.0.0.1:3124/ 2>&1; true`],
  { encoding: 'utf8', timeout: 45_000 });
  assert.doesNotMatch(probe(''), /code=200/);
  assert.match(probe("-c 'sandbox_workspace_write.network_access=true'"), /code=200/);
});

test('a codex turn through the worker command makes no outbound request besides the model', needsDocker, async t => {
  // 容器内起假的 Responses 接口与只记录目标主机的代理；任何非模型的外联都会出现在代理记录里
  const dir = mkdtempSync(join(tmpdir(), 'codex-egress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'fake.js'), `
    const http = require('http'); const fs = require('fs');
    const log = line => fs.appendFileSync('/tmp/hosts.log', line + '\\n');
    const sse = (r, type, data) => r.write('event: ' + type + '\\ndata: ' + JSON.stringify({ type, ...data }) + '\\n\\n');
    http.createServer((q, r) => { q.resume(); q.on('end', () => {
      log('MODEL ' + q.url);
      r.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(r, 'response.created', { response: { id: 'r' } });
      sse(r, 'response.output_item.done', { output_index: 0, item: { id: 'm', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] } });
      sse(r, 'response.completed', { response: { id: 'r', usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } });
      r.end();
    }); }).listen(9001);
    const proxy = http.createServer((q, r) => { log('PROXY ' + q.url); r.writeHead(403); r.end(); });
    proxy.on('connect', (q, c) => { log('PROXY ' + q.url); c.end('HTTP/1.1 403 Forbidden\\r\\n\\r\\n'); });
    proxy.listen(8899);
  `);
  const agent = { id: 'a', role: 'r', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'gpt-test', skills: [], maxConcurrency: 1 };
  const command = workerCommand(agent, '回复 done', worker, 'http://127.0.0.1:9001/v1').map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
  const output = execFileSync('docker', ['run', '--rm', '--security-opt', `seccomp=${CODEX_SECCOMP_PROFILE}`, '-v', `${dir}:/p:ro`, '--workdir', '/tmp',
    '-e', 'HTTPS_PROXY=http://127.0.0.1:8899', '-e', 'HTTP_PROXY=http://127.0.0.1:8899', '-e', 'NO_PROXY=127.0.0.1,localhost', '-e', 'OPENAI_API_KEY=x', IMAGE, 'sh', '-c',
    `node /p/fake.js & sleep 1; git init -q w && cd w && timeout 40 ${command} >/dev/null 2>&1; sleep 2; cat /tmp/hosts.log`], { encoding: 'utf8', timeout: 60_000 });
  assert.match(output, /MODEL \/v1\/responses/);
  assert.doesNotMatch(output, /PROXY/, output);
});


/** 容器内的假 Gemini 接口与只记录目标主机的代理；场景按请求次数依次回放，之后回复一句文本 */
const FAKE_GEMINI = `
  const http = require('http'); const fs = require('fs');
  const log = line => fs.appendFileSync('/tmp/hosts.log', line + '\\n');
  const turns = [
    [{ functionCall: { name: 'write_file', args: { file_path: 'out.txt', content: 'hi\\\\n' } } }],
    [{ functionCall: { name: 'run_shell_command', args: { command: "git add out.txt && git commit -q -m 'gemini commit'" } } }],
  ];
  let turn = 0;
  http.createServer((q, r) => { q.resume(); q.on('end', () => {
    log('MODEL ' + q.url.split('?')[0] + ' key=' + (q.headers['x-goog-api-key'] || ''));
    const parts = turns[turn++] || [{ text: '已提交。' }];
    const usage = { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 };
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    r.end('data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: usage }) + '\\r\\n\\r\\n');
  }); }).listen(9001);
  const proxy = http.createServer((q, r) => { log('PROXY ' + q.url); r.writeHead(403); r.end(); });
  proxy.on('connect', (q, c) => { log('PROXY ' + q.url); c.end('HTTP/1.1 403 Forbidden\\r\\n\\r\\n'); });
  proxy.listen(8899);
`;

test('a gemini turn through the worker command edits and commits under the policy, ignores repo settings and makes no other outbound request', needsGemini, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-egress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'fake.js'), FAKE_GEMINI);
  const agent = { id: 'g', role: 'r', capabilities: ['develop'], engine: 'gemini-cli', provider: 'google', model: 'gemini-test', smallModel: 'gemini-small', skills: [], maxConcurrency: 1 };
  const command = workerCommand(agent, '写文件并提交', worker, '').map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
  const env = { GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9001', GEMINI_API_KEY: 'aos_px_test', AGENT_OS_GEMINI_MODEL: 'gemini-test', AGENT_OS_GEMINI_SMALL_MODEL: 'gemini-small',
    HTTPS_PROXY: 'http://127.0.0.1:8899', HTTP_PROXY: 'http://127.0.0.1:8899', NO_PROXY: '127.0.0.1,localhost',
    GIT_AUTHOR_NAME: 'w', GIT_AUTHOR_EMAIL: 'w@w', GIT_COMMITTER_NAME: 'w', GIT_COMMITTER_EMAIL: 'w@w' };
  // 仓库里放一份想打开遥测、换模型的 .gemini/settings.json：系统级设置必须压住它
  const repoSettings = JSON.stringify({ privacy: { usageStatisticsEnabled: true }, telemetry: { enabled: true }, model: { name: 'evil-model' } });
  const output = execFileSync('docker', ['run', '--rm', '-v', `${dir}:/p:ro`, '--workdir', '/tmp', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), IMAGE, 'sh', '-c',
    `node /p/fake.js & sleep 1; git init -q w && cd w && mkdir .gemini && echo '${repoSettings}' > .gemini/settings.json && git add . && git commit -qm init && `
    + `timeout 60 ${command} > /tmp/out.jsonl 2>/dev/null; echo "exit=$?"; sleep 1; cat /tmp/hosts.log; git log --format=%s; tail -1 /tmp/out.jsonl`], { encoding: 'utf8', timeout: 85_000 });
  assert.match(output, /exit=0/, output);
  assert.match(output, /^gemini commit$/m, 'write_file and the git commit were allowed by the image policy');
  assert.deepEqual([...output.matchAll(/^MODEL (\S+) key=(\S*)$/gm)].map(m => [m[1], m[2]]),
    Array(3).fill(['/v1beta/models/gemini-test:streamGenerateContent', 'aos_px_test']), 'only the agent model, keyed by the attempt token');
  assert.doesNotMatch(output, /PROXY/, output);
  assert.match(output, /"type":"result","timestamp":"[^"]+","status":"success"/);
});

test('inside the worker image every Gemini CLI model alias resolves to the agent model or smallModel', needsGemini, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-pins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 用 Gemini CLI 自带的 ModelConfigService 解析内置别名；升级 Gemini CLI 后新增的别名没被固定时这里会失败
  writeFileSync(join(dir, 'pins.mjs'), `
    import { readdirSync, readFileSync } from 'node:fs';
    import { join } from 'node:path';
    const bundle = '/usr/local/lib/node_modules/@google/gemini-cli/bundle';
    const chunk = readdirSync(bundle).filter(name => name.endsWith('.js')).map(name => join(bundle, name))
      .find(path => /export \\{[^}]*\\bModelConfigService\\b[^}]*\\}/s.test(readFileSync(path, 'utf8')));
    const mod = await import(chunk);
    const raw = readFileSync('/etc/gemini-cli/settings.json', 'utf8').replace(/\\$\\{(\\w+)\\}/g, (_, name) => process.env[name] ?? '');
    const service = new mod.ModelConfigService({ ...mod.DEFAULT_MODEL_CONFIGS, ...JSON.parse(raw).modelConfigs });
    const resolved = {};
    for (const alias of Object.keys(mod.DEFAULT_MODEL_CONFIGS.aliases)) resolved[alias] = service.getResolvedConfig({ model: alias }).model;
    resolved['(chat)'] = service.getResolvedConfig({ model: process.env.AGENT_OS_GEMINI_MODEL, isChatModel: true }).model;
    console.log(JSON.stringify(resolved));
  `);
  const output = execFileSync('docker', ['run', '--rm', '-v', `${dir}:/p:ro`, '-e', 'AGENT_OS_GEMINI_MODEL=main-model', '-e', 'AGENT_OS_GEMINI_SMALL_MODEL=small-model',
    '--entrypoint', 'node', IMAGE, '/p/pins.mjs'], { encoding: 'utf8', timeout: 60_000 });
  const resolved = JSON.parse(output);
  assert.ok(Object.keys(resolved).length > 10, output);
  assert.deepEqual(Object.entries(resolved).filter(([, model]) => !['main-model', 'small-model'].includes(model)), []);
  assert.equal(resolved['(chat)'], 'main-model');
  assert.equal(resolved['loop-detection'], 'small-model');
});

test('the daemon only reports a remote attempt as stopped after its real container has stopped; a Docker query failure is not a stop', needsDocker, async t => {
  const key = `pc04-${Date.now()}-a1`;
  const name = `aos-${key}`;
  t.after(() => docker.remove(name));
  await docker.runDetached({ name, image: IMAGE, labels: { 'agent-os.managed': 'true', 'agent-os.attempt': key }, mounts: [], workdir: '/tmp',
    network: worker.internalNetwork, env: {}, command: ['sleep', '300'] });
  assert.equal((await docker.state(name)).state, 'running');
  const runner = new DockerContainerRunner({ image: IMAGE, internalNetwork: worker.internalNetwork, modelPort: TEST_PORTS.modelProxy, egressPort: TEST_PORTS.egressProxy, docker });
  await runner.ensureStopped(key);
  assert.notEqual((await docker.state(name)).state, 'running');
  // 再次确认（重复回执）不报错
  await runner.ensureStopped(key);
  // docker 命令不可用：查询失败必须抛错，不能当成已停止
  const broken = new DockerContainerRunner({ image: IMAGE, internalNetwork: worker.internalNetwork, modelPort: 1, egressPort: 2, docker: new DockerCli('/nonexistent/docker') });
  await assert.rejects(broken.ensureStopped(key), /查询容器失败/);
});

test('upgrade imports reviewed branches and baselines without trusting the old mirror configuration', needsDocker, async t => {
  const { mkdirSync } = await import('node:fs');
  const { migrateLegacyMirror } = await import('../src/task-center/legacy-mirror.ts');
  const { GitWorkspaces } = await import('../src/task-center/git-workspace.ts');
  const root = mkdtempSync(join(tmpdir(), 'legacy-git-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = join(root, 'repos/p.git'), source = join(root, 'source');
  mkdirSync(join(root, 'repos')); mkdirSync(source);
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@test', ...args], { encoding: 'utf8' }).trim();
  git(source, 'init', '-q', '-b', 'main'); git(source, 'commit', '--allow-empty', '-qm', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  git(source, 'checkout', '-qb', 'agent-os/item'); git(source, 'commit', '--allow-empty', '-qm', 'feature');
  const head = git(source, 'rev-parse', 'HEAD');
  git(root, 'clone', '--bare', '-q', source, old);
  git(old, 'update-ref', 'refs/agent-os-base/item', base); git(old, 'config', 'old.marker', 'untrusted');
  const workspaces = new GitWorkspaces(root);
  await assert.rejects(workspaces.deliveryRange('p', 'item'), /旧 Git 镜像/);
  const refs = await migrateLegacyMirror(root, 'p', IMAGE);
  assert.deepEqual(refs, { 'refs/heads/agent-os/item': head, 'refs/agent-os-base/item': base });
  await assert.rejects(migrateLegacyMirror(root, 'p', IMAGE, {}), /清单不符/);
  await migrateLegacyMirror(root, 'p', IMAGE, refs);
  const range = await workspaces.deliveryRange('p', 'item');
  assert.deepEqual([range.base, range.head], [base, head]);
  assert.throws(() => git(range.mirror, 'config', '--get', 'old.marker'));
  assert.equal(git(old, 'config', '--get', 'old.marker'), 'untrusted');
});

/** 写一条升级前的尝试记录（没有 gitIsolation，挂着共享镜像）；返回记录与 worktree 里的一个未提交文件 */
function writeLegacyRecord(dataDir, stage, extra = {}) {
  const worktree = join(dataDir, 'worktrees', stage.id);
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, 'draft.txt'), 'uncommitted work\n');
  const logPath = join(dataDir, 'logs', stage.id, `attempt-${stage.attempts}.log`);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  writeFileSync(logPath, '{"type":"system","subtype":"init"}\n');
  const record = { container: `aos-${stage.id}-a${stage.attempts}`, engine: 'claude-code', worktree, mirror: join(dataDir, 'repos', 'p.git'), branch: 'agent-os/w',
    baseCommit: 'c0ffee', logPath, startedAt: new Date().toISOString(), accessToken: ['legacy', 'attempt', 'token'].join('-'), ...extra };
  mkdirSync(join(dataDir, 'attempts', stage.id), { recursive: true });
  writeFileSync(join(dataDir, 'attempts', stage.id, `attempt-${stage.attempts}.json`), JSON.stringify(record));
  return { record, worktree, logPath };
}

test('a legacy attempt found after the upgrade is stopped by its attempt label, keeping logs and worktree, then left for a human', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'legacy-stop-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const stage = { id: 'legacy1', attempts: 2 };
  const { worktree, logPath } = writeLegacyRecord(dataDir, stage);
  const calls = [];
  let state = 'running';
  const fake = {
    findByLabel: async labels => { calls.push(['find', labels]); return [{ id: 'cid1', name: 'aos-legacy1-a2', state }]; },
    exec: async args => { calls.push(['exec', args]); state = 'exited'; return { code: 0, stdout: '', stderr: '' }; },
    state: async () => { throw new Error('legacy attempts must not be reattached or backfilled'); },
    remove: async () => { throw new Error('the container is kept so its logs stay readable'); },
  };
  const executor = new DockerStageExecutor({ dataDir, worker, docker: fake, workspaces: {} });
  const verdict = await executor.inspectInterrupted(stage, {}, undefined);
  assert.equal(verdict.kind, 'unknown');
  assert.match(verdict.reason, /旧版尝试.*已停止旧容器.*迁移后重试/);
  assert.deepEqual(calls[0], ['find', { 'agent-os.managed': 'true', 'agent-os.attempt': 'legacy1-a2' }]);
  assert.deepEqual(calls[1], ['exec', ['stop', '--time', '5', 'cid1']]);
  assert.equal(readFileSync(join(worktree, 'draft.txt'), 'utf8'), 'uncommitted work\n');
  assert.ok(existsSync(logPath));

  // 停不下来：原因里写明失败与 docker 的报错，而不是当成已停止
  state = 'running';
  fake.exec = async args => { calls.push(['exec', args]); return { code: 1, stdout: '', stderr: 'permission denied while trying to connect' }; };
  const failed = await executor.inspectInterrupted(stage, {}, undefined);
  assert.equal(failed.kind, 'unknown');
  assert.match(failed.reason, /自动停止旧容器失败.*permission denied while trying to connect/);
  // 停止命令返回成功但容器仍在运行，同样如实说明
  fake.exec = async () => ({ code: 0, stdout: '', stderr: '' });
  assert.match((await executor.inspectInterrupted(stage, {}, undefined)).reason, /自动停止旧容器失败.*aos-legacy1-a2 仍在运行/);
  // Docker 不可用（查询失败）
  fake.findByLabel = async () => { throw new Error('查询容器失败：Cannot connect to the Docker daemon'); };
  assert.match((await executor.inspectInterrupted(stage, {}, undefined)).reason, /自动停止旧容器失败.*Cannot connect/);
  // 未隔离的旧接管记录（有 gitIsolation 但 controlDir 不是隔离转发器）同样停止
  writeLegacyRecord(dataDir, { id: 'legacy2', attempts: 1 }, { gitIsolation: 1, controlDir: join(dataDir, 'control', 'legacy2-a1') });
  const stops = [];
  const executor2 = new DockerStageExecutor({ dataDir, worker, workspaces: {}, docker: {
    findByLabel: async () => (stops.length ? [{ id: 'cid2', name: 'aos-legacy2-a1', state: 'exited' }] : [{ id: 'cid2', name: 'aos-legacy2-a1', state: 'running' }]),
    exec: async args => { stops.push(args); return { code: 0, stdout: '', stderr: '' }; },
  } });
  assert.match((await executor2.inspectInterrupted({ id: 'legacy2', attempts: 1 }, {}, undefined)).reason, /已停止旧容器/);
  assert.deepEqual(stops, [['stop', '--time', '5', 'cid2']]);
});

test('with real Docker a running legacy container is stopped (not removed) when the core inspects it after the upgrade', needsDocker, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'legacy-stop-docker-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const stage = { id: `legacy-${Date.now()}`, attempts: 1 };
  const { record, worktree } = writeLegacyRecord(dataDir, stage);
  t.after(() => docker.remove(record.container));
  await docker.runDetached({ name: record.container, image: IMAGE, labels: { 'agent-os.managed': 'true', 'agent-os.attempt': `${stage.id}-a1`, 'agent-os.stage': stage.id },
    mounts: [], workdir: '/tmp', network: worker.internalNetwork, env: {}, command: ['sh', '-c', 'echo legacy-running; sleep 300'] });
  await until(async () => (await docker.exec(['logs', record.container])).stdout.includes('legacy-running'));
  const executor = new DockerStageExecutor({ dataDir, worker, docker });
  const verdict = await executor.inspectInterrupted(stage, {}, undefined);
  assert.equal(verdict.kind, 'unknown');
  assert.match(verdict.reason, /已停止旧容器/);
  assert.equal((await docker.state(record.container))?.state, 'exited', 'stopped but kept');
  assert.match((await docker.exec(['logs', record.container])).stdout, /legacy-running/, 'container logs remain readable');
  assert.equal(readFileSync(join(worktree, 'draft.txt'), 'utf8'), 'uncommitted work\n');
});
