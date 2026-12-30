import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { processAlive } from '../src/task-center/process-identity.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';
import { AccountAuthManager } from '../src/task-center/account-auth.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(check, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for idle park state');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * 隔离的核心 + HTTP：Claude 用 cockpit-cli 假 CLI，Codex 用 codex-app-server 假 app-server，空闲时限压到几百毫秒。
 * @param engine 'claude-code' | 'codex'
 */
async function harness(t, engine, { idleTimeoutMs = 400, executor = {}, accounts = false, writes = false, goal = '完成第一轮' } = {}) {
  const root = mkdtempSync(join(tmpdir(), `cockpit-idle-${engine}-`));
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Idle probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  const home = join(root, 'home'); const codexHome = join(home, '.codex'); mkdirSync(codexHome, { recursive: true });
  const agent = engine === 'codex'
    ? { id: 'agent', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'] }
    : engine === 'agy' ? { id:'agent', role:'agy', capabilities:['develop'], engine, provider:'google', model:'default', projects:['p'] }
    : { id: 'agent', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] };
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 1 }], agents: [agent] }, root);
  const { db } = openDatabase(join(root, 'core.db')); const store = new TaskStore(db);
  const engineAccounts = new EngineAccountRegistry({db, dataDir:config.dataDir});
  const accountPool = new AccountPoolSelector({registry:engineAccounts});
  if (accounts) {
    engineAccounts.createAccount({ id:'acct-a', engine, kind:'oauth', label:'A', status:'ready' });
    engineAccounts.createAccount({ id:'acct-b', engine, kind:'oauth', label:'B', status:'ready' });
    engineAccounts.updateEngine(engine,{rotationEnabled:true, acknowledgeTos:true});
  }
  const local = new LocalStageExecutor({
    ...(accounts ? {engineAccounts, accountPool} : {}),
    dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), idleTimeoutMs,
    agyCommand:[process.execPath, resolve('tests/fixtures/agy-acp.cjs')], agyIdleTimeoutMs:idleTimeoutMs,
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')],
    env: { HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: join(root, 'claude-home') },
    ...executor,
  });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'idle-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: '空闲休眠', goal: writes ? '写操作后遇到限额' : goal, requestedAgents: { develop: 'agent' } });
  const stageId = store.listStageTasks(item.id)[0].id;
  const token = new AdminTokenStore(db).issue();
  const server = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: config.projects, controls: scheduler,
    liveInput: local, cockpit: { executor: local, projectId: 'p', agents: config.agents, ...(accounts ? {dataDir:config.dataDir, engineAccounts,accountPool,cliScanner:new CliScanner(),authManager:new AccountAuthManager({dataDir:config.dataDir,registry:engineAccounts})} : {}) } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await scheduler.stop();
    for (const workItem of store.listWorkItems({ includeChildren: true })) {
      for (const stage of store.listStageTasks(workItem.id)) await local.ensureStopped(stage).catch(() => {});
    }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const stage = () => store.getStageTask(stageId);
  const receipt = attempt => JSON.parse(readFileSync(join(config.dataDir, 'control', `${stageId}-a${attempt}`, 'receipts', 'state.json'), 'utf8'));
  const inboxMethods = attempt => { const dir = join(config.dataDir, 'control', `${stageId}-a${attempt}`, 'inbox'); return readdirSync(dir).filter(name => /^\d+\.json$/.test(name)).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8'))); };
  return { engineAccounts, store, local, scheduler, stageId, item, inboxMethods, codexHome, stage, session: () => local.session(stage()), api, receipt, parked: () => stage().status === 'needs_attention' && local.isParked(stage()) };
}

// 项目、Agent 与全局上限都是 1；idleTimeoutMs: 0 关掉定时休眠，会话只能靠「空闲不占名额」让位
for (const [engine, goal] of [['claude-code', '后台 跑起来'], ['codex', '完成第一轮'], ['agy', '完成第一轮']]) {
  test(`${engine} session waiting for review stays alive without blocking a new session`, async t => {
    const h = await harness(t, engine, { idleTimeoutMs: 0, goal });
    h.local.options.env.CODEX_FIXTURE_UNIQUE_THREAD = '1';
    const add = title => {
      const item = h.store.createWorkItem({ projectId: 'p', template: 'session', title, goal: '完成第一轮', requestedAgents: { develop: 'agent' } });
      return () => h.store.listStageTasks(item.id)[0];
    };
    h.scheduler.start();
    await until(() => h.session().state === 'review');
    const pid = h.receipt(1).pid;

    const second = add('第二个会话');
    await until(() => second().status === 'claimed' && h.local.session(second()).state === 'review');
    assert.equal(h.stage().status, 'claimed', '空闲会话仍由核心持有');
    assert.equal(processAlive(pid), true, '没有靠休眠腾名额');
    await until(() => h.scheduler.activeRuns.length === 0);

    // 空闲会话收到消息后重新占名额，新会话等它这一轮结束
    const sent = await h.api(`/stages/${h.stageId}/input?attempt=1`, { body: '慢任务' });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await until(() => h.scheduler.activeRuns.length === 1);
    const third = add('第三个会话');
    let overlapped = false;
    await until(() => {
      if (third().status === 'claimed' && h.session().state === 'running') overlapped = true;
      return third().status === 'claimed';
    });
    assert.equal(overlapped, false, '重新开始干活的会话计入名额');
    assert.equal(h.session().rounds.length, 2);
  });
}

for (const engine of ['claude-code', 'codex']) {
  test(`${engine} parks after idle, frees its process and wakes the same native session on the next message`, async t => {
    const h = await harness(t, engine);
    h.scheduler.start();
    await until(() => h.session().state === 'review');
    const firstPid = h.receipt(1).pid;
    const firstSession = h.session().sessionId;
    assert.ok(firstSession);

    await until(h.parked);
    assert.equal(processAlive(firstPid), false, '休眠后进程已退出');
    assert.equal(h.session().hibernated?.reason, 'idle');

    const sent = await h.api(`/stages/${h.stageId}/input?attempt=1`, { body: '休眠后的第二轮' });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await until(() => h.stage().attempts === 2 && h.session().rounds.length === 2 && h.session().state === 'review');
    const woken = h.session();
    assert.equal(woken.sessionId, firstSession, '接回同一个原生会话');
    assert.equal(woken.rounds[1].inputs[0].text, '休眠后的第二轮');
    assert.equal(h.stage().resumedFrom, 1);
  });
}

test('claude-code does not park while a background Bash task may still be running', async t => {
  const h = await harness(t, 'claude-code', { idleTimeoutMs: 200 });
  h.scheduler.start();
  await until(() => h.session().state === 'review');
  // 假 CLI 对含「后台」的输入给出一次 run_in_background 的 Bash 调用
  await h.local.sendInput(h.stage(), '后台启动开发服务器', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().state === 'review');
  assert.ok(h.session().rounds[1].steps.some(step => step.input?.run_in_background === true));
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(h.parked(), false, '用过后台 Bash 的会话不休眠');
  assert.equal(h.stage().status, 'claimed');
});

for (const engine of ['claude-code', 'codex']) {
  test(`${engine} fork-summary starts a fresh native session for the same agent in the same worktree with a summary briefing`, async t => {
    const h = await harness(t, engine, { idleTimeoutMs: 0 });
    h.scheduler.start();
    await until(() => h.session().state === 'review');
    const before = h.session();
    const rejected = await h.api(`/stages/${h.stageId}/switch?attempt=1`, { requestId: '00000000-0000-4000-8000-000000000001', agentId: 'agent' });
    assert.equal(rejected.status, 409, '普通交接仍不能交给自己');
    const forked = await h.api(`/stages/${h.stageId}/fork-summary?attempt=1`, { requestId: '00000000-0000-4000-8000-000000000002', note: '只保留结论' });
    assert.equal(forked.status, 202, JSON.stringify(forked.body));
    await until(() => h.stage().attempts === 2 && h.session().state === 'review' && h.session().rounds.length === 2);
    const after = h.session();
    assert.equal(after.worktree, before.worktree, '同一个 worktree');
    assert.equal(h.store.getWorkItem(h.item.id).requestedAgents.develop, 'agent');
    const handoff = after.rounds[1].handoff;
    assert.equal(handoff.fresh, true);
    assert.equal(handoff.toAgentId, 'agent');
    assert.equal(handoff.resumedNative, undefined, '不接回旧原生会话');
    const first = h.inboxMethods(2).find(entry => entry.kind === 'prompt');
    assert.equal(first.text, '只保留结论');
    if (engine === 'claude-code') {
      assert.notEqual(after.sessionId, before.sessionId, 'Claude 开了新会话');
      assert.match(first.line, /换一个干净的上下文接着做/);
    } else {
      assert.ok(h.inboxMethods(2).some(entry => entry.method === 'thread/start'), 'Codex 开新线程');
      assert.ok(!h.inboxMethods(2).some(entry => entry.method === 'thread/resume'));
    }
    const counts = h.store.cockpitTodayInterventionCounts('p');
    assert.equal(counts.handoff, 0, '换上下文不计入人工介入');
  });
}

test('fork-summary uses the configured handoff summarizer (method B) and falls back to rules when it fails', async t => {
  const calls = [];
  const summarizer = { summarize: async request => { calls.push(request); if (calls.length > 1) throw new Error('模型不可用'); return 'MODEL-SUMMARY：第一轮已完成。'; } };
  const h = await harness(t, 'claude-code', { idleTimeoutMs: 0, executor: { handoffSummary: { enabled: true, timeoutMs: 2_000 }, handoffSummarizer: summarizer } });
  h.scheduler.start();
  await until(() => h.session().state === 'review');
  assert.equal((await h.api(`/stages/${h.stageId}/fork-summary?attempt=1`, { requestId: '00000000-0000-4000-8000-000000000003' })).status, 202);
  await until(() => h.stage().attempts === 2 && h.session().state === 'review' && h.session().rounds.length === 2);
  const viaModel = h.inboxMethods(2).find(entry => entry.kind === 'prompt').line;
  assert.match(viaModel, /最近对话记录（摘要）/); assert.match(viaModel, /MODEL-SUMMARY/);
  assert.equal(calls.length, 1); assert.match(calls[0].conversation, /### 第 1 轮/);

  assert.equal((await h.api(`/stages/${h.stageId}/fork-summary?attempt=2`, { requestId: '00000000-0000-4000-8000-000000000004' })).status, 202);
  await until(() => h.stage().attempts === 3 && h.session().state === 'review' && h.session().rounds.length === 3);
  const viaRules = JSON.parse(h.inboxMethods(3).find(entry => entry.kind === 'prompt').line).message.content[0].text;
  // 假 CLI 会把上一条输入原样写进结论，所以只看第一个对话小节的标题
  assert.equal(viaRules.match(/## 最近对话记录(（摘要）)?\n/)[1], undefined, '模型失败时回退方式 A');
  assert.match(viaRules, /### 第 2 轮/);
  assert.equal(calls.length, 2);
});

test('a Codex wake-up message stays visible as undelivered when thread/resume is refused', async t => {
  const h = await harness(t, 'codex');
  h.scheduler.start();
  await until(() => h.session().state === 'review');
  await until(h.parked);
  // 预检都通过、但 Codex 拒绝 thread/resume（例如线程在检查之后被别处接走）：让假 app-server 拒绝接回
  h.local.options.env.CODEX_FIXTURE_REJECT_RESUME = '1';
  const sent = await h.api(`/stages/${h.stageId}/input?attempt=1`, { body: '休眠后发的这条不能丢' });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await until(() => h.stage().attempts === 2 && h.stage().status !== 'claimed' && h.stage().status !== 'ready');
  const view = h.session();
  const failedRound = view.rounds.at(-1);
  assert.equal(failedRound?.state, 'interrupted');
  assert.deepEqual(failedRound?.inputs.map(input => [input.text, input.delivered]), [['休眠后发的这条不能丢', false]]);
  assert.equal(failedRound?.error?.retryable, true);
  assert.equal(view.pendingInputs.length, 0, 'failed wakeup is materialized as a failed round without duplicating in pendingInputs');
  assert.equal(view.canAccept, false, '还有没送达的消息时不能验收');
});

test('codex does not park while a command it left running in the background is still alive', async t => {
  const h = await harness(t, 'codex', { idleTimeoutMs: 200 });
  const pidFile = join(h.codexHome, 'bg.pid');
  h.local.options.env.CODEX_FIXTURE_BG_PID_FILE = pidFile;
  h.scheduler.start();
  await until(() => h.session().state === 'review');
  await h.local.sendInput(h.stage(), '后台命令：启动开发服务器', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().state === 'review');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(h.parked(), false, '后台命令还在跑时不休眠');
  process.kill(pid, 'SIGKILL');
  await until(h.parked);
});

for (const writes of [false, true]) {
  test(`account rotation ${writes ? 'requires confirmation after a write' : 'resends the original input once'}`, async t => {
    const h = await harness(t, 'claude-code', {idleTimeoutMs:0, accounts:true, writes});
    h.local.options.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT = 'acct-a';
    h.scheduler.start();
    if (writes) {
      await until(() => h.stage().status === 'needs_attention');
      assert.equal(h.stage().attempts, 1);
      assert.equal(h.session().rotationNotice?.targetAccountId, 'acct-b');
      const reply = await h.api(`/cockpit/sessions/${h.stageId}/confirm-rotation`,{attempt:1});
      assert.equal(reply.status,202,JSON.stringify(reply));
    }
    await until(() => h.stage().attempts === 2 && h.session().state === 'review');
    assert.equal(h.session().account.id,'acct-b');
    const inputs = h.inboxMethods(2).filter(e => e.kind === 'prompt');
    assert.equal(inputs.length,1);
    if (writes) assert.match(inputs[0].text,/不要重做/); else assert.equal(inputs[0].text,h.item.goal);
    assert.equal(h.stage().resumedFrom,1);
  });
}

for (const engine of ['codex','claude-code','agy']) test(`${engine} cross-account resume rejection opens one fresh thread with the queued input on the same stage`, async t => {
  const h = await harness(t,engine,{accounts:true}); h.scheduler.start();
  await until(h.parked); const tree = h.session().worktree;
  h.local.options.env[engine === 'codex' ? 'CODEX_FIXTURE_REJECT_RESUME' : 'FIXTURE_REJECT_NATIVE_LOAD'] = '1';
  const switched = await h.api(`/cockpit/sessions/${h.stageId}/switch-account`,{accountId:'acct-b'});
  assert.equal(switched.status,200,JSON.stringify(switched));
  assert.equal((await h.api(`/stages/${h.stageId}/input?attempt=1`,{body:'接着检查第二项'})).status,202);
  await until(() => h.stage().attempts === 3 && h.session().rounds.at(-1)?.inputs.some(i => i.text === '接着检查第二项') && h.session().state === 'review');
  assert.equal(h.session().worktree,tree);assert.equal(h.session().account.id,'acct-b');
  if (engine !== 'claude-code') {
    assert.ok(h.inboxMethods(2).some(e=>e.method===(engine==='codex'?'thread/resume':'session/load')));
    assert.ok(h.inboxMethods(3).some(e=>e.method===(engine==='codex'?'thread/start':'session/new')));
  }
  assert.match(h.inboxMethods(3).find(e=>e.kind==='prompt').line,/接着检查第二项/);
});

for (const engine of ['codex','agy']) test(`${engine} quota error retries on the standby account`, async t=>{
  const h=await harness(t,engine,{accounts:true,idleTimeoutMs:0});
  h.local.options.env.COCKPIT_FIXTURE_LIMIT_ACCOUNT='acct-a'; h.scheduler.start();
  await until(()=>h.stage().attempts===2 && h.session().rounds.at(-1)?.state === 'review' && h.inboxMethods(2).some(e=>e.kind==='prompt'));
  assert.equal(h.session().account.id,'acct-b');assert.equal(h.inboxMethods(2).filter(e=>e.kind==='prompt').length,1);
});

test('pinning the same running account keeps the active process alive and shields it from global switch', async t => {
  const h = await harness(t, 'claude-code', { idleTimeoutMs: 0, accounts: true });
  h.scheduler.start();
  await until(() => h.session().state === 'review' && h.session().account?.id === 'acct-a');
  const pidBefore = h.receipt(1).pid;

  // 仅勾选「锁定账号」（不换号）：不应回收/杀掉运行中进程
  const pinned = await h.api(`/cockpit/sessions/${h.stageId}/switch-account`, { accountId: 'acct-a', pinToSession: true });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.equal(pinned.body.retiredActive, false);
  assert.equal(processAlive(pidBefore), true);

  // 此时全局切换引擎主号到 acct-b，已锁定的会话不受影响
  const activated = await h.api('/cockpit/engines/claude-code/accounts/acct-b/activate', {});
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  assert.equal(activated.body.retiredSessions, 0);
  assert.equal(processAlive(pidBefore), true);
  assert.equal(h.stage().status, 'claimed');
});
