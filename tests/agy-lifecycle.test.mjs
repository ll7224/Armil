import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { processAlive, processStartedAt } from '../src/task-center/process-identity.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema } from '../src/task-center/api-contract.ts';
import {
  agyOAuthTokenPath,
  cleanupAgyIsolatedHome,
  cleanupOrphanAgyProbeHomes,
  createDefaultAgyAuthAdapter,
  decodeKeyringPayload,
  detectAgyUsesApiKey,
  parseStoredTokenIdentity,
  prepareAgyIsolatedHome,
  withAgyIsolatedEnv,
} from '../src/task-center/agy-auth.ts';

function fakeJwt(payload) {
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

function fakeStoredToken({ sub, email, refreshToken = 'rt-1', accessToken = 'at-1' }) {
  return JSON.stringify({
    access_token: accessToken,
    refresh_token: refreshToken,
    id_token: fakeJwt({ ...(sub ? { sub } : {}), ...(email ? { email } : {}) }),
    token_type: 'Bearer',
    expiry: '2026-12-01T00:00:00Z',
  });
}

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(fn, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for agy lifecycle state');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('agy-auth decodes keyring payloads, builds stable account fingerprints, and detects API key vs OAuth mode', t => {
  const rawJson = fakeStoredToken({ sub: 'user-a', email: 'alice@example.com', accessToken: 'at-old', refreshToken: 'rt-a' });
  const goKeyringWrapped = `go-keyring-base64:${Buffer.from(rawJson, 'utf8').toString('base64')}`;
  const hexWrapped = Buffer.from(goKeyringWrapped, 'utf8').toString('hex');

  assert.equal(decodeKeyringPayload(rawJson), rawJson);
  assert.equal(decodeKeyringPayload(goKeyringWrapped), rawJson);
  assert.equal(decodeKeyringPayload(hexWrapped), rawJson);

  const idA1 = parseStoredTokenIdentity(rawJson);
  const idA2 = parseStoredTokenIdentity(fakeStoredToken({ sub: 'user-a', email: 'alice@example.com', accessToken: 'at-new', refreshToken: 'rt-a2' }));
  const idB = parseStoredTokenIdentity(fakeStoredToken({ sub: 'user-b', email: 'bob@example.com', accessToken: 'at-b', refreshToken: 'rt-b' }));

  assert.ok(idA1?.accountKey?.startsWith('sub:'));
  assert.equal(idA1.accountKey, idA2?.accountKey, 'same-account token refresh keeps accountKey stable');
  assert.equal(idA1.accountLabel, 'a***@example.com');
  assert.notEqual(idA1.accountKey, idB?.accountKey, 'different account produces different accountKey');
  assert.equal(idB?.accountLabel, 'b***@example.com');

  const noJwt1 = parseStoredTokenIdentity(JSON.stringify({ access_token: 'a1', refresh_token: 'rt-fixed' }));
  const noJwt2 = parseStoredTokenIdentity(JSON.stringify({ access_token: 'a2', refresh_token: 'rt-fixed' }));
  assert.ok(noJwt1?.accountKey?.startsWith('rt:'));
  assert.equal(noJwt1.accountKey, noJwt2?.accountKey);

  // detectAgyUsesApiKey fixes magpie default OAuth false-positive
  const root = mkdtempSync(join(tmpdir(), 'agy-auth-detect-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const cliDir = join(root, '.gemini', 'antigravity-cli');
  mkdirSync(cliDir, { recursive: true });
  assert.equal(detectAgyUsesApiKey(['/Applications/magpie.app/Contents/MacOS/magpie', 'agy', 'run', 'acp'], { HOME: root }), false);
  assert.equal(detectAgyUsesApiKey(['agy', 'acp'], { HOME: root, GEMINI_API_KEY: 'secret' }), true);
  writeFileSync(join(cliDir, 'settings.json'), JSON.stringify({ modelProvider: 'gemini', model: 'magpie/custom' }));
  assert.equal(detectAgyUsesApiKey(['/Applications/magpie.app/Contents/MacOS/magpie', 'agy', 'run', 'acp'], { HOME: root }), true);
});

test('prepareAgyIsolatedHome isolates tokens/cache/summaries DB while sharing conversations/brain and cleanup never touches real HOME', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-isolated-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const realHome = join(root, 'real-home');
  const controlDir = join(root, 'control-a1');
  const realCli = join(realHome, '.gemini', 'antigravity-cli');
  mkdirSync(join(realCli, 'conversations'), { recursive: true });
  mkdirSync(join(realCli, 'brain'), { recursive: true });
  mkdirSync(join(realCli, 'cache'), { recursive: true });
  mkdirSync(join(realHome, '.gemini', 'config'), { recursive: true });
  mkdirSync(controlDir, { recursive: true });

  writeFileSync(join(realHome, '.gitconfig'), '[user]\nname=Alice\n');
  writeFileSync(join(realHome, '.gemini', 'config', 'AGENTS.md'), 'rules');
  writeFileSync(join(realHome, '.gemini', 'jetski-standalone-oauth-token'), 'REAL-STANDALONE-SECRET');
  writeFileSync(join(realCli, 'antigravity-oauth-token'), 'REAL-CLI-SECRET');
  writeFileSync(join(realCli, 'settings.json'), '{"theme":"dark"}');
  writeFileSync(join(realCli, 'conversation_summaries.db'), 'sqlite-bytes');
  writeFileSync(join(realCli, 'conversations', 'conv-1.db'), 'conv-bytes');
  writeFileSync(join(realCli, 'brain', 'note.txt'), 'brain-bytes');

  const seededToken = fakeStoredToken({ sub: 'u1', email: 'alice@example.com' });
  const targetHome = join(controlDir, 'agy-home');
  const prepared = prepareAgyIsolatedHome({
    realHome,
    targetHome,
    allowedParentDir: controlDir,
    rawTokenJson: seededToken,
  });

  assert.equal(prepared.envOverrides.HOME, targetHome);
  assert.equal(prepared.envOverrides.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.ok(prepared.envOverrides.SSH_CONNECTION);

  // Shared entries are symlinks
  assert.equal(lstatSync(join(targetHome, '.gitconfig')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(targetHome, '.gemini', 'config')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(targetHome, '.gemini', 'antigravity-cli', 'conversations')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(targetHome, '.gemini', 'antigravity-cli', 'brain')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(targetHome, '.gemini', 'antigravity-cli', 'settings.json')).isSymbolicLink(), true);

  // Sensitive / split-brain entries are isolated
  assert.equal(existsSync(join(targetHome, '.gemini', 'jetski-standalone-oauth-token')), false);
  assert.equal(existsSync(join(targetHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db')), false);
  assert.equal(lstatSync(join(targetHome, '.gemini', 'antigravity-cli', 'cache')).isSymbolicLink(), false);

  const tokenStat = lstatSync(prepared.tokenPath);
  assert.equal(tokenStat.isFile(), true);
  assert.equal(tokenStat.isSymbolicLink(), false);
  assert.equal(statSync(prepared.tokenPath).mode & 0o777, 0o600);
  assert.equal(readFileSync(prepared.tokenPath, 'utf8'), seededToken);

  // Guard rejects paths outside allowedParentDir
  assert.throws(() => cleanupAgyIsolatedHome(realHome, controlDir), /拒绝操作/);

  // Cleanup removes isolated tree without touching realHome targets
  cleanupAgyIsolatedHome(targetHome, controlDir);
  assert.equal(existsSync(targetHome), false);
  assert.equal(readFileSync(join(realHome, '.gitconfig'), 'utf8'), '[user]\nname=Alice\n');
  assert.equal(readFileSync(join(realCli, 'conversations', 'conv-1.db'), 'utf8'), 'conv-bytes');
  assert.equal(readFileSync(join(realCli, 'brain', 'note.txt'), 'utf8'), 'brain-bytes');
  assert.equal(readFileSync(join(realCli, 'antigravity-oauth-token'), 'utf8'), 'REAL-CLI-SECRET');
});

test('LocalModelCatalog ignores same-account token refresh and fires immediate callback on real agy account switch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-account-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  let metaVersion = 'mdat=1';
  let secretValue = fakeStoredToken({ sub: 'acct-a', email: 'alice@example.com', accessToken: 'at-1' });
  const adapter = createDefaultAgyAuthAdapter({
    useKeychain: true,
    readKeychainMetadata: async service => (service === 'jetski-cli' ? metaVersion : '-'),
    readKeychainSecret: async service => (service === 'jetski-cli' ? secretValue : undefined),
  });

  const events = [];
  let probeCalls = 0;
  const catalog = new LocalModelCatalog(join(root, 'data'), {
    env: { HOME: root },
    agyAuth: adapter,
    probe: async () => {
      probeCalls++;
      return { options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }], routeKind: 'official', routeLabel: 'Antigravity', quotaState: 'available' };
    },
    onAgyAccountChanged: ev => { events.push(ev); },
  });

  // Initial seed establishes baseline without triggering switch event
  assert.equal(await catalog.checkAgyAccountChange(), false);
  assert.equal(events.length, 0);

  // Same-account access_token refresh changes mdat but NOT accountKey -> no eviction
  metaVersion = 'mdat=2';
  secretValue = fakeStoredToken({ sub: 'acct-a', email: 'alice@example.com', accessToken: 'at-2' });
  assert.equal(await catalog.checkAgyAccountChange(), false);
  assert.equal(events.length, 0);

  // Switch to Account B -> immediately fires onAgyAccountChanged, clears stale alert, updates accountLabel
  catalog.recordRuntimeAlert('agy', '429 rate_limit_exceeded');
  assert.ok(catalog.engineStatus('agy').lastRuntimeAlert);
  metaVersion = 'mdat=3';
  secretValue = fakeStoredToken({ sub: 'acct-b', email: 'bob@example.com', accessToken: 'at-b1' });
  assert.equal(await catalog.checkAgyAccountChange(), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].previousAccountLabel, 'a***@example.com');
  assert.equal(events[0].nextAccountLabel, 'b***@example.com');
  assert.equal(catalog.engineStatus('agy').lastRuntimeAlert, undefined);
  await until(() => probeCalls >= 1);
});

function createEnvInspectorFixture(root) {
  const script = join(root, 'agy-acp-env-fixture.cjs');
  const fixturePath = JSON.stringify(resolve('tests/fixtures/agy-acp.cjs'));
  writeFileSync(script, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const spyFile = process.env.AGY_SPY_FILE;
const tokenFile = path.join(process.env.HOME || '', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
const tokenContent = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8') : null;
if (spyFile) {
  fs.appendFileSync(spyFile, JSON.stringify({
    pid: process.pid,
    home: process.env.HOME,
    forceFile: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
    sshConn: process.env.SSH_CONNECTION,
    tokenContent,
  }) + '\\n');
}
// Intercept initialize to advertise BOTH oauth-personal and gemini-api-key so we can verify authMethod selection.
const origWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const text = String(chunk);
  if (text.includes('"authMethods"')) {
    try {
      const msg = JSON.parse(text.trim());
      if (msg.result && Array.isArray(msg.result.authMethods)) {
        msg.result.authMethods = [
          { id: 'oauth-personal', name: 'OAuth Personal' },
          { id: 'gemini-api-key', name: 'Gemini API Key' },
        ];
        return origWrite(JSON.stringify(msg) + '\\n', ...rest);
      }
    } catch {}
  }
  return origWrite(chunk, ...rest);
};
const origStdin = process.stdin;
const origOn = origStdin.on.bind(origStdin);
if (spyFile) {
  const rl = readline.createInterface({ input: process.stdin });
  // Let the real fixture parse stdin; spy via transform on data event
  rl.close();
  origStdin.on('data', buf => {
    for (const line of String(buf).split('\\n')) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.method === 'authenticate') {
          fs.appendFileSync(spyFile, JSON.stringify({ authMethod: msg.params?.methodId }) + '\\n');
        }
      } catch {}
    }
  });
}
require(${fixturePath});
`);
  return script;
}

/**
 * 各测试环境的临时目录，以及它们收尾时登记在案的会话进程（relay 与 CLI 的 PID + 启动身份），等整个文件跑完再统一核对、删除。
 * - 目录不在测试环境自己的收尾里删：node 按注册顺序执行收尾，测试环境的收尾先于用例自己的；先删了目录，
 *   用例另建的执行器就找不到进程记录，ensureStopped 什么都停不了，relay 和它的假 agy 便漏在系统里（父进程变成 1，永远不退出）。
 * - 核对放在文件级的 after 里，排在所有测试的收尾之后：node 遇到一个收尾出错，同一测试后面的收尾都不再执行，
 *   放在测试自己的收尾里一失败，用例另建的调度器就停不掉，定时器让测试进程卡住不退出。
 */
const harnessRoots = [];
const recordedSessionProcesses = [];

after(() => {
  // 与执行器一样按 PID + 启动身份认进程，PID 被别的进程复用时不会误判、误杀；还活着的先强制停掉，删完目录再报错
  const survivors = recordedSessionProcesses.filter(p => processAlive(p.pid) && processStartedAt(p.pid) === p.identity);
  for (const p of survivors) {
    try { process.kill(p.pid, 'SIGKILL'); } catch { /* 刚好自己退出了 */ }
  }
  for (const root of harnessRoots) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  assert.deepEqual(survivors.map(p => p.label), [], 'every relay / CLI recorded by a harness has exited once the tests are torn down');
});

/** 读出临时目录里每条驾驶舱会话记录登记的 relay 与 CLI */
function sessionProcessesUnder(root, testName) {
  const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
  const found = [];
  for (const dataDir of readdirSync(root)) {
    const controlRoot = join(root, dataDir, 'control');
    if (!existsSync(controlRoot)) continue;
    for (const attempt of readdirSync(controlRoot)) {
      const record = readJson(join(controlRoot, attempt, 'local.json'));
      if (!record) continue;
      const receipt = readJson(join(controlRoot, attempt, 'receipts', 'state.json'));
      const recorded = [['cli', record.cliPid ?? receipt?.pid, record.cliIdentity ?? receipt?.pidIdentity], ['relay', record.relayPid, record.relayIdentity]];
      for (const [role, pid, identity] of recorded) {
        if (pid && identity) found.push({ label: `${testName}: ${dataDir}/control/${attempt} ${role}`, pid, identity });
      }
    }
  }
  return found;
}

async function createHttpHarness(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-lifecycle-e2e-'));
  harnessRoots.push(root);
  const home = join(root, 'home');
  const source = join(root, 'source');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(source, { recursive: true });
  git(source, 'init');
  git(source, 'config', 'user.email', 'test@example.invalid');
  git(source, 'config', 'user.name', 'test');
  writeFileSync(join(source, 'README.md'), 'hello\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'init');

  const spyFile = join(root, 'spy.jsonl');
  const fixtureScript = createEnvInspectorFixture(root);
  const env = { HOME: home, AGY_SPY_FILE: spyFile };

  if (opts.initialToken) {
    writeFileSync(agyOAuthTokenPath(home), opts.initialToken, { mode: 0o600 });
  }

  const config = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(root, 'data'),
    local: {
      agyIdleTimeoutMs: opts.agyIdleTimeoutMs ?? 15 * 60_000,
      agyCredentialIsolation: opts.agyCredentialIsolation ?? true,
    },
    projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 4 }],
    agents: [{ id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'], maxConcurrency: 4 }],
  }, root);

  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const agyAuth = opts.agyAuth ?? createDefaultAgyAuthAdapter({ useKeychain: false });
  const agyCommand = [process.execPath, fixtureScript];
  const modelCatalog = new LocalModelCatalog(config.dataDir, {
    agyCommand,
    env,
    agyAuth,
    agyCredentialIsolation: config.local.agyCredentialIsolation,
    probe: async () => ({ options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }], routeKind: 'official', routeLabel: 'Antigravity', quotaState: 'available' }),
  });
  const local = new LocalStageExecutor({
    dataDir: config.dataDir,
    worktreeDir: join(root, 'worktrees'),
    agyCommand,
    modelCatalog,
    agyIdleTimeoutMs: config.local.agyIdleTimeoutMs,
    agyCredentialIsolation: config.local.agyCredentialIsolation,
    agyAuth,
    env,
  });
  modelCatalog.setAgyAccountChangeHandler(event => { local.reconcileAgyAccountChange(event); });
  const scheduler = new TaskScheduler(store, local, config.projects, {
    owner: 'lifecycle-core',
    agents,
    leaseMs: 30_000,
    pollIntervalMs: 25,
    globalConcurrency: 4,
  });
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: config.projects,
    controls: scheduler,
    liveInput: local,
    cockpit: { executor: local, projectId: 'p', agents: config.agents, modelCatalog },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const api = async (path, init = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${adminToken}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
    });
    const body = await res.json();
    return { status: res.status, body };
  };
  const readSpy = () => existsSync(spyFile)
    ? readFileSync(spyFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];

  t.after(async () => {
    modelCatalog.stop();
    await scheduler.stop();
    server.close();
    server.closeAllConnections?.();
    for (const item of store.listWorkItems()) {
      for (const st of store.listStageTasks(item.id)) {
        await local.ensureStopped(st).catch(() => {});
      }
    }
    db.close();
    recordedSessionProcesses.push(...sessionProcessesUnder(root, t.name));
  });

  return { root, home, config, store, local, modelCatalog, scheduler, api, readSpy };
}

test('agy idle hibernation isolates credentials, wipes agy-home, supports parked accept and transparent wakeup', async t => {
  const tokenA = fakeStoredToken({ sub: 'alice-sub', email: 'alice@example.com', accessToken: 'SECRET-ACCESS-TOKEN-A', refreshToken: 'SECRET-REFRESH-TOKEN-A' });
  const h = await createHttpHarness(t, { agyIdleTimeoutMs: 350, initialToken: tokenA });
  h.scheduler.start();

  // Create session 1 (will hibernate and wake transparently on reply)
  const item1 = h.store.createWorkItem({ projectId: 'p', template: 'session', title: '休眠唤醒', goal: '完成第一轮', requestedAgents: { develop: 'agy' } });
  const stage1Id = h.store.listStageTasks(item1.id)[0].id;

  // Wait until round 1 completes AND then hibernates after idle timeout
  await until(() => {
    const st = h.store.getStageTask(stage1Id);
    const s = h.local.session(st);
    return st.status === 'needs_attention' && s.hibernated?.reason === 'idle';
  });

  const parkedStage1 = h.store.getStageTask(stage1Id);
  const parkedSession1 = h.local.session(parkedStage1);
  assert.equal(parkedSession1.state, 'review', 'hibernated review session preserves review state (no red error)');
  assert.equal(parkedSession1.canAccept, true, 'hibernated review session remains acceptable');
  assert.equal(parkedSession1.resume?.available, true);
  assert.equal(parkedSession1.hibernated?.reason, 'idle');

  // Verify cockpit API schema accepts hibernated session cleanly
  const cockpitRes = await h.api('/api/v1/cockpit');
  assert.equal(cockpitRes.status, 200);
  CockpitSchema.parse(cockpitRes.body);

  // Verify credential isolation + oauth-personal authMethod + no raw secrets persisted + stage-scoped agy-home wiped
  const controlDir1 = join(h.config.dataDir, 'control', `${stage1Id}-a1`);
  const stageAgyHome1 = join(h.config.dataDir, 'control', `agy-home-${stage1Id}`);
  const record1Text = readFileSync(join(controlDir1, 'local.json'), 'utf8');
  const record1 = JSON.parse(record1Text);
  assert.equal(record1.credentialIsolated, true);
  assert.equal(record1.authAccountLabel, 'a***@example.com');
  assert.ok(record1.authAccountKey?.startsWith('sub:'));
  assert.equal(record1Text.includes('SECRET-ACCESS-TOKEN-A'), false, 'never persist raw access token');
  assert.equal(record1Text.includes('SECRET-REFRESH-TOKEN-A'), false, 'never persist raw refresh token');
  assert.equal(existsSync(stageAgyHome1), false, 'isolated stage agy-home is wiped on park');
  assert.equal(existsSync(join(controlDir1, 'agy-home')), false, 'no legacy attempt-scoped agy-home left behind');
  assert.equal(processAlive(record1.relayPid), false, 'parked relay process exited');

  const spy = h.readSpy();
  const spawnInfo = spy.find(entry => entry.home);
  assert.equal(spawnInfo.home, stageAgyHome1);
  assert.equal(spawnInfo.forceFile, 'true');
  assert.ok(spawnInfo.sshConn);
  assert.equal(spawnInfo.tokenContent, tokenA);
  assert.equal(spy.find(entry => entry.authMethod)?.authMethod, 'oauth-personal');

  // Simulate an uploaded image persisted under real brain dir during attempt 1 (referenced via stageAgyHome1 path)
  const uploadedRel = join('.gemini', 'antigravity-cli', 'brain', 'agy-fixture-session', '.user_uploaded', 'uploaded_media_test.png');
  const realUploadedFile = join(h.home, uploadedRel);
  mkdirSync(join(h.home, '.gemini', 'antigravity-cli', 'brain', 'agy-fixture-session', '.user_uploaded'), { recursive: true });
  writeFileSync(realUploadedFile, 'png-bytes');
  const persistedAttempt1MediaPath = join(stageAgyHome1, uploadedRel);

  // Transparently wake up by sending a regular reply via HTTP /input (no manual resume click!)
  const sendRes = await h.api(`/api/v1/stages/${stage1Id}/input`, { method: 'POST', body: JSON.stringify({ body: '休眠后的第二轮' }) });
  assert.equal(sendRes.status, 202);

  await until(() => {
    const st = h.store.getStageTask(stage1Id);
    const s = h.local.session(st);
    return st.attempts === 2 && s.rounds.length === 2 && s.rounds[1].state === 'review';
  });
  const wokenSession = h.local.session(h.store.getStageTask(stage1Id));
  assert.equal(wokenSession.rounds[1].inputs[0].text, '休眠后的第二轮');
  assert.equal(wokenSession.sessionId, 'agy-fixture-session');
  // Attempt 2 reuses the exact same stage-scoped HOME path, so Attempt 1's persisted media path resolves without ENOENT
  const attempt2Spawns = h.readSpy().filter(entry => entry.home);
  assert.equal(attempt2Spawns.at(-1).home, stageAgyHome1, 'attempt 2 must keep the same stage-scoped agy-home path');
  assert.equal(readFileSync(persistedAttempt1MediaPath, 'utf8'), 'png-bytes', 'persisted attempt-1 media path remains readable during attempt 2');

  // Wait for attempt 2 to hibernate again, then test parked /compact command wakeup
  await until(() => h.store.getStageTask(stage1Id).status === 'needs_attention' && h.local.isParked(h.store.getStageTask(stage1Id)));
  const cmdRes = await h.api(`/api/v1/stages/${stage1Id}/command?attempt=2`, { method: 'POST', body: JSON.stringify({ name: 'compact' }) });
  assert.equal(cmdRes.status, 202);
  assert.equal(cmdRes.body.accepted, true);
  assert.equal(cmdRes.body.isMaintenanceCommand, true);
  await until(() => {
    const st = h.store.getStageTask(stage1Id);
    const s = h.local.session(st);
    return st.attempts === 3 && s.systemEvents?.some(ev => ev.command === 'compact' && ev.status === 'ok');
  });

  // Wait for attempt 3 to hibernate again, then test direct accept while parked (without launching attempt 4!)
  await until(() => h.store.getStageTask(stage1Id).status === 'needs_attention' && h.local.isParked(h.store.getStageTask(stage1Id)));
  const acceptRes = await h.api(`/api/v1/stages/${stage1Id}/accept?attempt=3`, { method: 'POST' });
  assert.equal(acceptRes.status, 202);
  assert.equal(h.store.getStageTask(stage1Id).status, 'completed');
  assert.equal(h.store.getStageTask(stage1Id).attempts, 3, 'accepting a parked session does not spawn a new attempt');
  assert.equal(h.store.getWorkItem(item1.id).status, 'completed');
});

test('agy idle hibernation does not interrupt active turns or pending tool approvals', async t => {
  const tokenA = fakeStoredToken({ sub: 'alice-sub', email: 'alice@example.com' });
  const h = await createHttpHarness(t, { agyIdleTimeoutMs: 300, initialToken: tokenA });
  h.scheduler.start();

  const item = h.store.createWorkItem({ projectId: 'p', template: 'session', title: '审批保护', goal: '审批写文件', permissionMode: 'default', requestedAgents: { develop: 'agy' } });
  const stageId = h.store.listStageTasks(item.id)[0].id;
  await until(() => h.local.session(h.store.getStageTask(stageId)).approvals.some(a => a.status === 'pending'));

  // Wait well beyond agyIdleTimeoutMs while approval is pending
  await new Promise(resolve => setTimeout(resolve, 650));
  const stillPendingStage = h.store.getStageTask(stageId);
  assert.equal(stillPendingStage.status, 'claimed', 'must NOT hibernate while a tool approval is pending');
  assert.equal(h.local.isParked(stillPendingStage), false);

  // Approve it; after round settles, it should then hibernate cleanly
  const approval = h.local.session(stillPendingStage).approvals[0];
  await h.local.decide(stillPendingStage, approval.id, true, 'admin');
  await until(() => h.store.getStageTask(stageId).status === 'needs_attention' && h.local.session(h.store.getStageTask(stageId)).hibernated?.reason === 'idle');
});

test('agy account switch immediately evicts idle workers, defers running workers via retireAfterTurn, and wakes up under the new account', async t => {
  const tokenA = fakeStoredToken({ sub: 'acct-a', email: 'alice@example.com', accessToken: 'at-a' });
  const tokenB = fakeStoredToken({ sub: 'acct-b', email: 'bob@example.com', accessToken: 'at-b' });
  const h = await createHttpHarness(t, { agyIdleTimeoutMs: 60_000, initialToken: tokenA });
  await h.modelCatalog.checkAgyAccountChange(); // baseline = Account A
  h.scheduler.start();

  // Session 1: finishes round 1 quickly (becomes idle)
  const itemIdle = h.store.createWorkItem({ projectId: 'p', template: 'session', title: '空闲会话', goal: '完成第一轮', requestedAgents: { develop: 'agy' } });
  const stageIdleId = h.store.listStageTasks(itemIdle.id)[0].id;
  await until(() => h.local.session(h.store.getStageTask(stageIdleId)).state === 'review');

  // Session 2: starts a long running turn under Account A (wait until round 1 is genuinely running!)
  const itemBusy = h.store.createWorkItem({ projectId: 'p', template: 'session', title: '运行中会话', goal: '长任务：切号保护', requestedAgents: { develop: 'agy' } });
  const stageBusyId = h.store.listStageTasks(itemBusy.id)[0].id;
  await until(() => {
    const st = h.store.getStageTask(stageBusyId);
    const s = h.local.session(st);
    return st.status === 'claimed' && st.attempts === 1 && s.sessionId && s.rounds.at(-1)?.state === 'running';
  });
  const busyRecordBefore = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${stageBusyId}-a1`, 'local.json'), 'utf8'));
  assert.equal(busyRecordBefore.authAccountLabel, 'a***@example.com');

  // Switch active account from A -> B in token file & trigger detection
  writeFileSync(agyOAuthTokenPath(h.home), tokenB, { mode: 0o600 });
  const changed = await h.modelCatalog.checkAgyAccountChange();
  assert.equal(changed, true);

  // Idle session 1 is evicted immediately!
  await until(() => {
    const st = h.store.getStageTask(stageIdleId);
    return st.status === 'needs_attention' && h.local.session(st).hibernated?.reason === 'account_changed';
  });
  const idleRecord1 = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${stageIdleId}-a1`, 'local.json'), 'utf8'));
  assert.equal(processAlive(idleRecord1.relayPid), false);
  assert.equal(existsSync(join(h.config.dataDir, 'control', `agy-home-${stageIdleId}`)), false);

  // Busy session 2 is NOT killed mid-turn, instead surfaces retireAfterTurn = true
  await until(() => h.local.session(h.store.getStageTask(stageBusyId)).retireAfterTurn === true);
  assert.equal(h.store.getStageTask(stageBusyId).status, 'claimed');

  // Interrupt/complete busy session 2's turn -> it retires immediately right after turn settles
  await h.local.interrupt(h.store.getStageTask(stageBusyId), 'admin');
  await until(() => {
    const st = h.store.getStageTask(stageBusyId);
    return st.status === 'needs_attention' && h.local.session(st).hibernated?.reason === 'account_changed';
  });
  assert.equal(existsSync(join(h.config.dataDir, 'control', `agy-home-${stageBusyId}`)), false);

  // Sending a message to evicted session 1 wakes it up transparently under Account B's isolated token!
  const wakeRes = await h.api(`/api/v1/stages/${stageIdleId}/input`, { method: 'POST', body: JSON.stringify({ body: '用新账号继续' }) });
  assert.equal(wakeRes.status, 202);
  await until(() => {
    const st = h.store.getStageTask(stageIdleId);
    const s = h.local.session(st);
    return st.attempts === 2 && s.rounds.length === 2 && s.rounds[1].state === 'review';
  });
  const idleRecord2 = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${stageIdleId}-a2`, 'local.json'), 'utf8'));
  assert.equal(idleRecord2.authAccountLabel, 'b***@example.com');
  assert.equal(idleRecord2.credentialIsolated, true);
  const spawns = h.readSpy().filter(entry => entry.home);
  assert.equal(spawns.at(-1).tokenContent, tokenB, 'woken agy worker received Account B isolated token');
});

test('cockpit DOM keeps composer enabled with calm status for hibernated sessions and shows retireAfterTurn hint', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-hibernated.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-11-26T00:00:00.000Z';
  const requests = [];
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [{ id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', defaultModel: 'default' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w-parked', projectId: 'p', template: 'session', title: '休眠中会话', goal: '完成排查', status: 'needs_attention', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-parked', workItemId: 'w-parked', stageKey: 'session', agentId: 'agy', status: 'needs_attention', attempts: 1, attentionReason: '会话空闲已休眠，下次发消息将自动恢复', updatedAt: at },
        session: {
          stageId: 's-parked', attempt: 1, state: 'review', permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [],
          hibernated: { at, reason: 'account_changed', message: '检测到 agy 已切换账号（b***@example.com），旧账号进程已回收' },
          resume: { available: true },
          model: { requested: 'default', value: 'gemini-4-neon', source: 'acp', switchable: true, options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'cli' }] },
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '完成排查', at, delivered: true }], steps: [], state: 'review', conclusion: '已完成方案。', durationMs: 400 }],
        },
      },
      {
        workItem: { id: 'w-retiring', projectId: 'p', template: 'session', title: '切号收尾中', goal: '跑测试', status: 'running', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
        stage: { id: 's-retiring', workItemId: 'w-retiring', stageKey: 'session', agentId: 'agy', status: 'claimed', attempts: 1, updatedAt: at },
        session: {
          stageId: 's-retiring', attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [],
          retireAfterTurn: true,
          rounds: [{ number: 1, inputs: [{ seq: 1, text: '跑测试', at, delivered: true }], steps: [], state: 'running' }],
        },
      },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'agy', skills: [], commands: [], catalogVersion: '1' });
    if (path.endsWith('/input')) { requests.push({ path, input: JSON.parse(options.body) }); return Response.json({ seq: 0 }, { status: 202 }); }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { sessionStatusDot } = await import('../desktop/src/cockpit.ts');
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');

  assert.equal(sessionStatusDot(snapshot.items[0]), 'done', 'hibernated review session shows calm done dot, not error');

  const app = new CockpitApp(new CoreClient('http://cockpit-hibernated.invalid', 'test-token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  await app.start();
  app.select('w-parked');
  await until(() => document.querySelector('[data-session-compose]'));

  assert.equal(document.querySelector('.session-recovery'), null, 'no alarming interrupted recovery banner for parked session');
  assert.equal(document.querySelector('[name="input"]').disabled, false, 'reply composer remains enabled while parked');
  // 圆形按钮（#236）没内容时是灰色禁用；休眠不能把它锁住，写了字就能发
  const primary = document.querySelector('[data-session-primary]');
  assert.equal(primary.dataset.replyDisabled, 'false', 'parking never locks the send button');
  assert.equal(primary.dataset.mode, 'idle');
  assert.ok(document.querySelector('[data-session-accept]'), 'accept button stays available while parked');
  assert.match(document.querySelector('[data-session-compose-hints]').textContent, /已随 Antigravity 切号回收旧账号进程/);

  const compose = document.querySelector('[name="input"]');
  compose.value = '继续下一步';
  compose.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(primary.dataset.mode, 'send');
  assert.equal(primary.disabled, false, 'typing enables sending to wake the parked session');
  document.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => requests.some(r => r.path === '/api/v1/stages/s-parked/input'));
  assert.equal(requests[0].input.body, '继续下一步');

  // Switch to retiring running session and confirm retireAfterTurn hint renders
  app.select('w-retiring');
  await until(() => document.querySelector('[data-session-compose-hints]')?.textContent?.includes('当前轮结束后将自动回收旧账号进程'));
});

test('transient macOS Keychain lock/error never triggers false-positive eviction, and metadata short-circuits on primary service', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-keychain-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  let metaState = { kind: 'ok', value: 'mdat=1' };
  let secretState = { kind: 'ok', value: fakeStoredToken({ sub: 'acct-a', email: 'alice@example.com' }) };
  const queriedMetaEntries = [];
  const adapter = createDefaultAgyAuthAdapter({
    useKeychain: true,
    readKeychainMetadata: async (service, account) => {
      queriedMetaEntries.push(`${service}/${account}`);
      return service === 'gemini' && account === 'antigravity' ? metaState : { kind: 'not_found' };
    },
    readKeychainSecret: async (service, account) => (service === 'gemini' && account === 'antigravity' ? secretState : { kind: 'not_found' }),
  });

  const events = [];
  const catalog = new LocalModelCatalog(join(root, 'data'), {
    env: { HOME: root },
    agyAuth: adapter,
    probe: async () => ({ options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }], routeKind: 'official', routeLabel: 'Antigravity', quotaState: 'available' }),
    onAgyAccountChanged: ev => { events.push(ev); },
  });

  // Initial seed establishes baseline and only queries primary slot gemini/antigravity
  assert.equal(await catalog.checkAgyAccountChange(), false);
  assert.deepEqual(queriedMetaEntries, ['gemini/antigravity'], 'short-circuits without querying fallback Keychain entries');
  assert.equal(catalog.currentAgyAccount().accountLabel, 'a***@example.com');

  // Simulate Mac screen lock (Keychain locked / timeout -> error, NOT not_found)
  metaState = { kind: 'error', message: 'User interaction is not allowed (exit 36)' };
  secretState = { kind: 'error', message: 'User interaction is not allowed (exit 36)' };
  assert.equal(await catalog.checkAgyAccountChange(), false, 'locked keychain must NOT trigger account switch');
  assert.equal(await catalog.checkAgyAccountChange({ forceReadAuth: true }), false, 'forced refresh under locked keychain must NOT evict');
  assert.equal(events.length, 0);
  assert.equal(catalog.currentAgyAccount().accountLabel, 'a***@example.com', 'preserves known account label during lock');

  // Unlock screen -> same account restored, still zero spurious switch events
  metaState = { kind: 'ok', value: 'mdat=1' };
  secretState = { kind: 'ok', value: fakeStoredToken({ sub: 'acct-a', email: 'alice@example.com' }) };
  assert.equal(await catalog.checkAgyAccountChange(), false);
  assert.equal(events.length, 0);
});

test('reconcileOrphans sweeps crashed agy-probe-homes without touching real HOME', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-probe-orphan-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const realHome = join(root, 'real-home');
  const dataDir = join(root, 'data');
  mkdirSync(join(realHome, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  writeFileSync(join(realHome, '.gemini', 'antigravity-cli', 'conversations', 'keep.db'), 'keep-me');
  const probesRoot = join(dataDir, 'agy-probe-homes');
  mkdirSync(probesRoot, { recursive: true });
  const staleProbe = join(probesRoot, 'agy-home-99999-stale');
  prepareAgyIsolatedHome({
    realHome,
    targetHome: staleProbe,
    allowedParentDir: probesRoot,
    rawTokenJson: fakeStoredToken({ sub: 'stale', email: 'stale@example.com' }),
  });
  assert.equal(existsSync(staleProbe), true);
  assert.equal(cleanupOrphanAgyProbeHomes(dataDir), 1);
  assert.equal(existsSync(staleProbe), false);
  assert.equal(readFileSync(join(realHome, '.gemini', 'antigravity-cli', 'conversations', 'keep.db'), 'utf8'), 'keep-me');
});

test('reconcileOrphans preserves active stage-scoped agy-home while sweeping orphaned stage-scoped agy-home', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-stage-orphan-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const realHome = join(root, 'real-home');
  const dataDir = join(root, 'data');
  const controlRoot = join(dataDir, 'control');
  mkdirSync(join(realHome, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  mkdirSync(controlRoot, { recursive: true });

  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const wi = store.createWorkItem({ projectId: 'p', template: 'session', title: '活跃会话', goal: '运行中', requestedAgents: { develop: 'agy' } });
  const activeStage = store.listStageTasks(wi.id)[0];
  // Advance stage to claimed attempt 2 so attempt 1 dir is historical while stage is still active
  db.prepare("UPDATE stage_tasks SET attempts = 2, status = 'claimed' WHERE id = ?").run(activeStage.id);

  // Historical attempt-1 dir + active stage-scoped agy-home
  mkdirSync(join(controlRoot, `${activeStage.id}-a1`), { recursive: true });
  const activeStageHome = join(controlRoot, `agy-home-${activeStage.id}`);
  prepareAgyIsolatedHome({
    realHome,
    targetHome: activeStageHome,
    allowedParentDir: controlRoot,
    rawTokenJson: fakeStoredToken({ sub: 'active', email: 'active@example.com' }),
  });

  // Orphaned dead stage-scoped agy-home
  const orphanStageHome = join(controlRoot, 'agy-home-dead-stage-1');
  prepareAgyIsolatedHome({
    realHome,
    targetHome: orphanStageHome,
    allowedParentDir: controlRoot,
    rawTokenJson: fakeStoredToken({ sub: 'orphan', email: 'orphan@example.com' }),
  });

  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees'), env: { HOME: realHome } });
  await local.reconcileOrphans(store);

  assert.equal(existsSync(activeStageHome), true, 'reconcileOrphans must NOT wipe active stage agy-home when sweeping historical -a1 attempt dir');
  assert.equal(existsSync(orphanStageHome), false, 'reconcileOrphans must sweep orphaned stage-scoped agy-home');

  // Symlinked agy-home-<id> pointing to realHome must NEVER unlink realHome's OAuth token
  const realTokenPath = agyOAuthTokenPath(realHome);
  mkdirSync(join(realHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(realTokenPath, 'REAL-HOST-TOKEN-KEEP', { mode: 0o600 });
  const symlinkedHome = join(controlRoot, 'agy-home-symlink-escape');
  symlinkSync(realHome, symlinkedHome);
  cleanupAgyIsolatedHome(symlinkedHome, controlRoot);
  assert.equal(existsSync(symlinkedHome), false, 'symlink entry itself should be unlinked');
  assert.equal(readFileSync(realTokenPath, 'utf8'), 'REAL-HOST-TOKEN-KEEP', 'cleanupAgyIsolatedHome must never traverse symlinked agy-home to delete real host token');

  // Attempt ownership guard: stale or missing owner marker must NOT delete when expectedAttempt is specified
  const hostOwnerSentinel = join(realHome, '.agent-os-agy-home-owner.json');
  writeFileSync(hostOwnerSentinel, 'HOST-OWNER-SENTINEL', { mode: 0o600 });
  const guardedHome = join(controlRoot, 'agy-home-stage-guard');
  prepareAgyIsolatedHome({
    realHome,
    targetHome: guardedHome,
    allowedParentDir: controlRoot,
    rawTokenJson: fakeStoredToken({ sub: 'a2', email: 'a2@example.com' }),
  });
  assert.equal(existsSync(join(guardedHome, '.agent-os-agy-home-owner.json')), false, 'prepareAgyIsolatedHome must never symlink reserved owner file from real HOME');
  // Missing owner marker -> expectedAttempt cleanup refuses to delete
  local.cleanupAgyHome(join(controlRoot, 'stage-guard-a1'), 'stage-guard', 1);
  assert.equal(existsSync(guardedHome), true, 'missing owner marker must not be deleted by attempt-scoped cleanup');
  local.writeStageAgyHomeOwner('stage-guard', 2);
  assert.equal(readFileSync(hostOwnerSentinel, 'utf8'), 'HOST-OWNER-SENTINEL', 'writing stage owner marker must never modify host file');
  local.cleanupAgyHome(join(controlRoot, 'stage-guard-a1'), 'stage-guard', 1);
  assert.equal(existsSync(guardedHome), true, 'stale attempt 1 cleanup must not delete attempt 2 agy-home');
  local.cleanupAgyHome(join(controlRoot, 'stage-guard-a2'), 'stage-guard', 2);
  assert.equal(existsSync(guardedHome), false, 'matching attempt 2 cleanup deletes its own agy-home');
});

test('start() failure between prepareAgyIsolatedHome and spawn cleans up raw OAuth token', async t => {
  const tokenA = fakeStoredToken({ sub: 'fail-sub', email: 'fail@example.com', accessToken: 'SECRET-FAIL-TOKEN' });
  const h = await createHttpHarness(t, { agyIdleTimeoutMs: 60_000, initialToken: tokenA });
  const item = h.store.createWorkItem({
    projectId: 'p',
    template: 'session',
    title: '启动前异常清理令牌',
    goal: '测试清理',
    requestedAgents: { develop: 'agy' },
    collaboration: { enabled: true, mode: 'autonomous' },
  });
  const stage = h.store.listStageTasks(item.id)[0];
  h.local.setDelegationHooks({
    attachParentSession: () => { throw new Error('simulated pre-local-json failure'); },
    detachParentSession: () => {},
    onChildRoundSettled: () => {},
    onChildApprovalChanged: () => {},
  });
  const agent = h.config.agents[0];
  const project = h.config.projects[0];
  await assert.rejects(
    () => h.local.run({ workItem: item, stage: { ...stage, attempts: 1, status: 'claimed' }, agent, project }, new AbortController().signal),
    /simulated pre-local-json failure/,
  );
  const stageAgyHome = join(h.config.dataDir, 'control', `agy-home-${stage.id}`);
  assert.equal(existsSync(stageAgyHome), false, 'raw OAuth token dir must be wiped when start fails before local.json/spawn');
});

test('archived parked sessions cannot be woken or accepted, API-key sessions ignore OAuth switches, and failed wakeup preserves pending prompt', async t => {
  const tokenA = fakeStoredToken({ sub: 'acct-a', email: 'alice@example.com' });
  const h = await createHttpHarness(t, { agyIdleTimeoutMs: 350, initialToken: tokenA });
  h.scheduler.start();

  const item = h.store.createWorkItem({ projectId: 'p', template: 'session', title: '归档与失败唤醒', goal: '完成第一轮', requestedAgents: { develop: 'agy' } });
  const stageId = h.store.listStageTasks(item.id)[0].id;
  await until(() => h.store.getStageTask(stageId).status === 'needs_attention' && h.local.isParked(h.store.getStageTask(stageId)));

  // Archive while parked -> stops/clears parked state and rejects /input, /command, /accept with 409
  const archRes = await h.api(`/api/v1/cockpit/sessions/${item.id}/archive`, { method: 'POST', body: JSON.stringify({ archived: true }) });
  assert.equal(archRes.status, 200);
  assert.equal(h.local.isParked(h.store.getStageTask(stageId)), false);
  const inputArchived = await h.api(`/api/v1/stages/${stageId}/input`, { method: 'POST', body: JSON.stringify({ body: '不应唤醒已归档' }) });
  assert.equal(inputArchived.status, 409);
  const acceptArchived = await h.api(`/api/v1/stages/${stageId}/accept?attempt=1`, { method: 'POST' });
  assert.equal(acceptArchived.status, 409);
  assert.equal(h.store.acceptParkedSession(stageId, 1, 'x'), false, 'store refuses accepting archived work item');

  // Verify unsent wakeupPromptText remains visible in pendingInputs when stage enters needs_attention (e.g. cross-account session/load failure)
  const dir1 = join(h.config.dataDir, 'control', `${stageId}-a1`);
  const agyJsonPath = join(dir1, 'agy.json');
  const agyJson = JSON.parse(readFileSync(agyJsonPath, 'utf8'));
  writeFileSync(agyJsonPath, JSON.stringify({
    ...agyJson,
    wakeupPromptText: '这是未送达的长提示词\n\n状态行',
    wakeupPromptLabel: '这是未送达的长提示词',
    wakeupPromptKind: 'prompt',
  }));
  // Remove inbox prompt entries on a synthetic failed attempt to simulate session/load error before queueInitialPrompt
  const stage2 = { ...h.store.getStageTask(stageId), attempts: 2, status: 'needs_attention' };
  const dir2 = join(h.config.dataDir, 'control', `${stageId}-a2`);
  mkdirSync(dir2, { recursive: true });
  const rec1 = JSON.parse(readFileSync(join(dir1, 'local.json'), 'utf8'));
  writeFileSync(join(dir2, 'local.json'), JSON.stringify({ ...rec1, controlDir: dir2, resumedFrom: 1, authMode: 'api-key' }));
  writeFileSync(join(dir2, 'agy.json'), JSON.stringify({
    cwd: rec1.worktree,
    permissionMode: 'auto',
    resumeSessionId: rec1.sessionId,
    wakeupPromptText: '跨账号失败后仍应保留的用户消息',
    wakeupPromptLabel: '跨账号失败后仍应保留的用户消息',
    wakeupPromptKind: 'prompt',
    failure: 'session/load 失败：permission denied',
  }));
  const failedWakeupView = h.local.session(stage2);
  assert.equal(failedWakeupView.state, 'interrupted');
  const undelivered = failedWakeupView.rounds.at(-1);
  assert.equal(undelivered.state, 'interrupted');
  assert.equal(undelivered.error.retrySource.kind, 'wakeup');
  assert.equal(undelivered.error.retrySource.attempt, 2);
  assert.equal(undelivered.error.retryable, true);
  assert.equal(undelivered.inputs[0].text, '跨账号失败后仍应保留的用户消息');
  assert.equal(undelivered.inputs[0].delivered, false);
  assert.equal(failedWakeupView.pendingInputs.length, 0, '失败输入已进入重试卡，不重复显示为待发送');
});

test('Magpie API-key agy sessions do not bind OAuth accountKey and are not evicted by OAuth account switch', async t => {
  const tokenA = fakeStoredToken({ sub: 'acct-a', email: 'alice@example.com' });
  const tokenB = fakeStoredToken({ sub: 'acct-b', email: 'bob@example.com' });
  const h = await createHttpHarness(t, { agyIdleTimeoutMs: 60_000, initialToken: tokenA });
  // Put agy settings into Magpie gemini API-key mode & pass GEMINI_API_KEY via settings + magpie-named command?
  // Simpler: verify via LocalStageExecutor with GEMINI_API_KEY env -> authMode === 'api-key' & reconcileAgyAccountChange returns 0
  const apiKeyLocal = new LocalStageExecutor({
    dataDir: join(h.root, 'data-apikey'),
    worktreeDir: join(h.root, 'worktrees-apikey'),
    agyCommand: [process.execPath, resolve('tests/fixtures/agy-acp.cjs')],
    agyIdleTimeoutMs: 60_000,
    env: { HOME: h.home, GEMINI_API_KEY: 'fake-gemini-key' },
  });
  const config2 = parseTaskCenterConfig({
    executor: 'local',
    dataDir: join(h.root, 'data-apikey'),
    projects: [{ id: 'p', name: 'P', workspaceDir: h.config.projects[0].workspaceDir, maxConcurrency: 2 }],
    agents: [{ id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'], maxConcurrency: 2 }],
  }, h.root);
  const { db: db2 } = openDatabase(join(h.root, 'core-apikey.db'));
  const store2 = new TaskStore(db2);
  const agents2 = new AgentRegistry(config2.agents, config2.projects, [], { GEMINI_API_KEY: 'fake-gemini-key' }, true);
  const sched2 = new TaskScheduler(store2, apiKeyLocal, config2.projects, { owner: 'apikey-core', agents: agents2, leaseMs: 30_000, pollIntervalMs: 25, globalConcurrency: 2 });
  t.after(async () => {
    await sched2.stop();
    for (const wi of store2.listWorkItems()) {
      for (const st of store2.listStageTasks(wi.id)) await apiKeyLocal.ensureStopped(st).catch(() => {});
    }
    db2.close();
  });
  sched2.start();
  const wi = store2.createWorkItem({ projectId: 'p', template: 'session', title: 'API Key 会话', goal: '完成一轮', requestedAgents: { develop: 'agy' } });
  const stId = store2.listStageTasks(wi.id)[0].id;
  await until(() => apiKeyLocal.session(store2.getStageTask(stId)).state === 'review');
  const rec = JSON.parse(readFileSync(join(config2.dataDir, 'control', `${stId}-a1`, 'local.json'), 'utf8'));
  assert.equal(rec.authMode, 'api-key');
  assert.equal(rec.authAccountKey, undefined);
  assert.equal(rec.credentialIsolated, undefined);

  // Switch OAuth token A -> B and signal account change -> API-key session MUST NOT be evicted!
  writeFileSync(agyOAuthTokenPath(h.home), tokenB, { mode: 0o600 });
  const signaled = apiKeyLocal.reconcileAgyAccountChange({
    previousAccountKey: 'sub:old',
    nextAccountKey: 'sub:new',
    nextAccountLabel: 'b***@example.com',
    source: 'file',
    at: new Date().toISOString(),
  });
  assert.equal(signaled, 0, 'OAuth account change must not evict API-key sessions');
  assert.equal(store2.getStageTask(stId).status, 'claimed');
});

test('agy-auth supports agy 1.5+ nested StoredToken, gemini/antigravity Keychain slot, and headless SSH_CONNECTION guard when logged out', async t => {
  const nestedA1 = JSON.stringify({
    token: {
      access_token: 'at-nested-1',
      token_type: 'Bearer',
      refresh_token: 'rt-nested-1',
      expiry: '2026-12-01T00:00:00Z',
      expires_in: 3599,
    },
    auth_method: 'consumer',
    id_token_email: 'UserOne@Gmail.com',
    writer_id: 'cli-1',
  });
  const nestedA2 = JSON.stringify({
    token: {
      access_token: 'at-nested-2',
      token_type: 'Bearer',
      refresh_token: 'rt-nested-2',
      expiry: '2026-12-02T00:00:00Z',
      expires_in: 3599,
    },
    auth_method: 'consumer',
    id_token_email: 'userone@gmail.com',
    writer_id: 'cli-2',
  });
  const wrapped = `go-keyring-base64:${Buffer.from(nestedA1, 'utf8').toString('base64')}`;

  const parsed1 = parseStoredTokenIdentity(wrapped);
  const parsed2 = parseStoredTokenIdentity(nestedA2);
  assert.ok(parsed1?.accountKey?.startsWith('email:'));
  assert.equal(parsed1?.accountKey, parsed2?.accountKey, 'same id_token_email stays stable across token refresh');
  assert.equal(parsed1?.accountLabel, 'U***@Gmail.com');
  assert.equal(parsed1?.normalizedJson, nestedA1);
  assert.equal(parseStoredTokenIdentity(JSON.stringify({ id_token_email: 'x@y.com', token: {} })), undefined);

  const queriedPairs = [];
  const adapter = createDefaultAgyAuthAdapter({
    useKeychain: true,
    readKeychainMetadata: async (service, account) => {
      queriedPairs.push(`meta:${service}/${account}`);
      return service === 'gemini' && account === 'antigravity' ? 'mdat=20261129' : '-';
    },
    readKeychainSecret: async (service, account) => {
      queriedPairs.push(`secret:${service}/${account}`);
      return service === 'gemini' && account === 'antigravity' ? wrapped : undefined;
    },
  });

  const root = mkdtempSync(join(tmpdir(), 'agy-keychain-slot-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const snap = await adapter.readActiveAuth({ env: { HOME: root }, includeRawToken: true });
  assert.equal(snap.source, 'keychain');
  assert.equal(snap.origin, 'keychain:gemini/antigravity');
  assert.equal(snap.accountLabel, 'U***@Gmail.com');
  assert.equal(snap.rawTokenJson, nestedA1);
  assert.deepEqual(queriedPairs, ['meta:gemini/antigravity', 'secret:gemini/antigravity'], 'hits gemini/antigravity on first Keychain query without extra spawns');

  // When logged out (source: 'none'), withAgyIsolatedEnv still injects SSH_CONNECTION so probes never open a browser
  const emptyAdapter = createDefaultAgyAuthAdapter({ useKeychain: false });
  let seenEnv;
  let seenAuth;
  await withAgyIsolatedEnv({
    baseDir: join(root, 'data'),
    command: ['agy', 'acp'],
    env: { HOME: root },
    adapter: emptyAdapter,
    enabled: true,
    run: async (probeEnv, auth) => {
      seenEnv = probeEnv;
      seenAuth = auth;
    },
  });
  assert.equal(seenAuth.source, 'none');
  assert.ok(seenEnv.SSH_CONNECTION, 'logged-out agy probe must still set SSH_CONNECTION to suppress browser OAuth popup');
});


