import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import {
  buildOpenApiDocument,
  CoreRestartResponseSchema,
  HealthResponseSchema,
} from '../src/task-center/api-contract.ts';
import {
  createCoreRuntimeInspector,
  detectCoreManagedBy,
  readDiskCodeFingerprint,
} from '../src/task-center/core-runtime.ts';

function makeTmpDir(t, prefix = 'core-runtime-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTmpDb(t) {
  const dir = makeTmpDir(t, 'core-restart-db-');
  const { db } = openDatabase(join(dir, 'task-center.db'));
  t.after(() => { try { db.close(); } catch {} });
  return { dir, db };
}

async function startTestServer(t, deps) {
  const server = createTaskCenterServer(deps);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${port}`;
  const req = async (method, path, { token, body } = {}) => {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, json, text };
  };
  return { baseUrl, req, server };
}

test('CR-01: OpenAPI 3.1 registers core runtime and restart contract', () => {
  const doc = buildOpenApiDocument('1.0.0');
  for (const name of [
    'CoreManagedBy',
    'CoreRuntimeMeta',
    'CoreRestartRequest',
    'CoreRestartResponse',
    'HealthResponse',
  ]) {
    assert.ok(doc.components.schemas[name], `missing OpenAPI schema ${name}`);
  }
  assert.ok(doc.paths['/api/v1/health']?.get);
  assert.ok(doc.paths['/api/v1/core/restart']?.post);
});

test('CR-01: detectCoreManagedBy handles all 5 hosting modes and interactive terminal exclusions', () => {
  assert.equal(detectCoreManagedBy({ ARMIL_MANAGED_BY: 'sidecar' }, { hasDockerEnv: false }), 'sidecar');
  assert.equal(detectCoreManagedBy({ ARMIL_MANAGED_BY: 'launchd' }, { hasDockerEnv: false }), 'launchd');
  assert.equal(detectCoreManagedBy({ ARMIL_MANAGED_BY: 'systemd' }, { hasDockerEnv: false }), 'systemd');
  assert.equal(detectCoreManagedBy({ ARMIL_MANAGED_BY: 'docker' }, { hasDockerEnv: false }), 'docker');
  assert.equal(detectCoreManagedBy({ ARMIL_MANAGED_BY: 'manual', INVOCATION_ID: 'abc' }, { hasDockerEnv: true }), 'manual');

  assert.equal(detectCoreManagedBy({ INVOCATION_ID: 'systemd-unit-1' }, { hasDockerEnv: false }), 'systemd');
  assert.equal(detectCoreManagedBy({ XPC_SERVICE_NAME: 'local.agent-os.core' }, { hasDockerEnv: false }), 'launchd');
  assert.equal(detectCoreManagedBy({ XPC_SERVICE_NAME: '0' }, { hasDockerEnv: false }), 'manual');
  assert.equal(detectCoreManagedBy({ XPC_SERVICE_NAME: 'com.apple.Terminal.1234' }, { hasDockerEnv: false }), 'manual');
  assert.equal(detectCoreManagedBy({ XPC_SERVICE_NAME: 'com.googlecode.iterm2.5678' }, { hasDockerEnv: false }), 'manual');
  assert.equal(detectCoreManagedBy({ XPC_SERVICE_NAME: 'application.com.microsoft.VSCode.1' }, { hasDockerEnv: false }), 'manual');
  assert.equal(detectCoreManagedBy({}, { hasDockerEnv: true }), 'docker');
  assert.equal(detectCoreManagedBy({}, { hasDockerEnv: false }), 'manual');
});

test('CR-01: createCoreRuntimeInspector detects disk git/version updates with TTL caching and worktree support', t => {
  const repoDir = makeTmpDir(t, 'core-repo-');
  mkdirSync(join(repoDir, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
  writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/release\n');
  writeFileSync(join(repoDir, '.git', 'refs', 'heads', 'release'), '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n');

  let fakeNow = 1_700_000_000_000;
  let configDirty = false;
  const inspector = createCoreRuntimeInspector({
    repoRoot: repoDir,
    env: { ARMIL_MANAGED_BY: 'launchd' },
    pid: 4242,
    startedAt: '2026-12-09T00:00:00.000Z',
    ttlMs: 5_000,
    now: () => fakeNow,
    isConfigRestartRequired: () => configDirty,
  });

  const initial = inspector.inspect();
  assert.equal(initial.coreVersion, '1.0.0');
  assert.equal(initial.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(initial.buildCommit, '1111111');
  assert.equal(initial.pid, 4242);
  assert.equal(initial.managedBy, 'launchd');
  assert.equal(initial.canSelfRestart, true);
  assert.equal(initial.codeUpdatePending, false);
  assert.equal(initial.configRestartRequired, false);
  assert.equal(initial.diskCommit, undefined);

  // Update git ref on disk: within TTL should stay cached unless forced
  writeFileSync(join(repoDir, '.git', 'refs', 'heads', 'release'), '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n');
  fakeNow += 1_000;
  assert.equal(inspector.inspect().codeUpdatePending, false);

  // Force refresh detects commit change immediately
  const forced = inspector.inspect(true);
  assert.equal(forced.codeUpdatePending, true);
  assert.equal(forced.diskCommit, '2222222');
  assert.equal(forced.buildCommit, '1111111');

  // Dynamic configRestartRequired
  configDirty = true;
  assert.equal(inspector.inspect().configRestartRequired, true);

  // Worktree gitdir + packed-refs support
  const wtRepo = makeTmpDir(t, 'core-wt-');
  const commonGit = join(wtRepo, 'common-git');
  const wtGit = join(commonGit, 'worktrees', 'wt1');
  const wtDir = join(wtRepo, 'checkout');
  mkdirSync(wtGit, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(wtDir, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGit}\n`);
  writeFileSync(join(wtGit, 'commondir'), '../..\n');
  writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/packed-branch\n');
  writeFileSync(join(commonGit, 'packed-refs'), '# pack-refs\nabcdef9876543210abcdef9876543210abcdef98 refs/heads/packed-branch\n');

  const fp = readDiskCodeFingerprint(wtDir);
  assert.equal(fp.version, '1.2.3');
  assert.equal(fp.commit, 'abcdef9');

  // Bundled app core (no .git): reads buildCommit + builtAt from manifest.json and detects bundle updates
  const bundleDir = makeTmpDir(t, 'core-bundle-');
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({ name: 'armil-core', version: '1.3.8' }));
  writeFileSync(join(bundleDir, 'manifest.json'), JSON.stringify({
    version: '1.3.8',
    buildCommit: 'ea2a79e',
    builtAt: '2026-12-30T14:31:20.000Z',
  }));
  const bundleInspector = createCoreRuntimeInspector({
    repoRoot: bundleDir,
    env: { ARMIL_MANAGED_BY: 'launchd' },
    pid: 5151,
    ttlMs: 5_000,
    now: () => fakeNow,
  });
  const bundleInitial = bundleInspector.inspect();
  assert.equal(bundleInitial.coreVersion, '1.3.8');
  assert.equal(bundleInitial.buildCommit, 'ea2a79e');
  assert.equal(bundleInitial.codeUpdatePending, false);

  // Same version & commit rebuild with newer builtAt still triggers codeUpdatePending
  writeFileSync(join(bundleDir, 'manifest.json'), JSON.stringify({
    version: '1.3.8',
    buildCommit: 'ea2a79e',
    builtAt: '2026-12-30T15:00:00.000Z',
  }));
  assert.equal(bundleInspector.inspect(true).codeUpdatePending, true);

  // New commit triggers codeUpdatePending and exposes diskCommit
  writeFileSync(join(bundleDir, 'manifest.json'), JSON.stringify({
    version: '1.3.8',
    buildCommit: '998877a',
    builtAt: '2026-12-30T15:05:00.000Z',
  }));
  const bundleUpdated = bundleInspector.inspect(true);
  assert.equal(bundleUpdated.codeUpdatePending, true);
  assert.equal(bundleUpdated.diskCommit, '998877a');
});

test('CR-01: /api/v1/health exposes runtime meta and POST /api/v1/core/restart enforces auth, managedBy, running guard, and idempotency', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const challenge = tokens.createPairingChallenge({ endpointHint: 'http://127.0.0.1:7420' });
  const device = tokens.redeemPairingChallenge({
    code: challenge.code,
    deviceName: 'iPhone Test',
    platform: 'ios',
  });

  // Create one cockpit session whose mock executor can toggle between 'running' and 'waiting'
  const projDir = makeTmpDir(t, 'core-proj-');
  const workItem = store.createWorkItem({
    projectId: 'p1',
    title: '正在执行的测试会话',
    goal: 'verify restart guard',
    template: 'session',
    requestedAgents: { develop: 'local-codex' },
  });
  const stage = store.listStageTasks(workItem.id)[0];
  assert.ok(stage, 'expected initial stage task');

  let sessionState = 'running';
  let managedByMode = 'manual';
  const restartReasons = [];

  const mockExecutor = {
    sessionSidebarSummary() {
      return {
        stageId: stage.id,
        attempt: 1,
        state: sessionState,
        rounds: [],
        pendingInputs: [],
        permissionMode: 'auto',
        model: { requested: 'default', switchable: false },
        effort: { requested: 'default', switchable: false },
        canAccept: false,
        approvals: [],
        handoffReady: { available: false, reason: 'none' },
        summaryOnly: true,
      };
    },
    session() {
      return this.sessionSidebarSummary();
    },
  };

  const mockRuntime = {
    inspect() {
      return {
        coreVersion: '1.0.0',
        schemaVersion: LATEST_SCHEMA_VERSION,
        buildCommit: 'abc1234',
        startedAt: '2026-12-09T00:00:00.000Z',
        pid: 99123,
        managedBy: managedByMode,
        canSelfRestart: managedByMode !== 'manual',
        configRestartRequired: false,
        codeUpdatePending: true,
        diskCommit: 'def5678',
      };
    },
  };

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: projDir, baseRef: 'main', worktree: false }],
    cockpit: {
      executor: mockExecutor,
      projectId: 'p1',
      projectIds: ['p1'],
      agents: [{ id: 'local-codex', role: 'developer', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', maxConcurrency: 1 }],
    },
    coreRuntime: mockRuntime,
    requestCoreRestart: reason => {
      restartReasons.push(reason);
    },
  });

  // 1. /api/v1/health exposes capabilities + runtime
  const health = await req('GET', '/api/v1/health');
  assert.equal(health.status, 200);
  const parsedHealth = HealthResponseSchema.parse(health.json);
  assert.equal(parsedHealth.ok, true);
  assert.equal(parsedHealth.capabilities.collaborationV2, true);
  assert.equal(parsedHealth.capabilities.coreRestart, true);
  assert.equal(parsedHealth.runtime?.pid, 99123);
  assert.equal(parsedHealth.runtime?.codeUpdatePending, true);
  assert.equal(parsedHealth.runtime?.diskCommit, 'def5678');

  // 2. Unauthenticated -> 401
  const unauth = await req('POST', '/api/v1/core/restart', { body: {} });
  assert.equal(unauth.status, 401);

  // 3. Mobile device token -> 403 DESKTOP_ONLY
  const mobileDeny = await req('POST', '/api/v1/core/restart', { token: device.token, body: {} });
  assert.equal(mobileDeny.status, 403);
  assert.equal(mobileDeny.json?.code, 'DESKTOP_ONLY');

  // 4. Manual managed mode -> 409 CORE_MANUAL_MANAGED
  const manualDeny = await req('POST', '/api/v1/core/restart', { token: adminToken, body: {} });
  assert.equal(manualDeny.status, 409);
  assert.equal(manualDeny.json?.code, 'CORE_MANUAL_MANAGED');
  assert.equal(manualDeny.json?.managedBy, 'manual');
  assert.equal(restartReasons.length, 0);

  // 5. Switch to launchd, with running session & force omitted -> 409 ACTIVE_SESSIONS_RUNNING
  managedByMode = 'launchd';
  const activeGuard = await req('POST', '/api/v1/core/restart', { token: adminToken });
  assert.equal(activeGuard.status, 409);
  assert.equal(activeGuard.json?.code, 'ACTIVE_SESSIONS_RUNNING');
  assert.equal(activeGuard.json?.runningSessions?.length, 1);
  assert.equal(activeGuard.json?.runningSessions?.[0]?.workItemId, workItem.id);
  assert.equal(restartReasons.length, 0);

  // 6. Force restart -> 202 Accepted & calls requestCoreRestart once
  const forced = await req('POST', '/api/v1/core/restart', {
    token: adminToken,
    body: { force: true, reason: 'USER_CLICKED' },
  });
  assert.equal(forced.status, 202);
  const parsedRestart = CoreRestartResponseSchema.parse(forced.json);
  assert.equal(parsedRestart.restarting, true);
  assert.equal(parsedRestart.previousPid, 99123);
  assert.equal(parsedRestart.managedBy, 'launchd');

  // 7. Second concurrent call returns 202 idempotently without re-invoking callback
  sessionState = 'waiting';
  const duplicate = await req('POST', '/api/v1/core/restart', { token: adminToken, body: {} });
  assert.equal(duplicate.status, 202);

  await new Promise(resolve => setTimeout(resolve, 160));
  assert.deepEqual(restartReasons, ['USER_CLICKED']);
});

test('CR-01: POST /api/v1/core/restart succeeds immediately without force when no sessions are running', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const projDir = makeTmpDir(t, 'core-idle-proj-');
  const workItem = store.createWorkItem({
    projectId: 'p-idle',
    title: '空闲等待会话',
    goal: 'idle session',
    template: 'session',
    requestedAgents: { develop: 'local-codex' },
  });
  const stage = store.listStageTasks(workItem.id)[0];

  const restartReasons = [];
  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [{ id: 'p-idle', name: 'Idle', workspaceDir: projDir, baseRef: 'main', worktree: false }],
    cockpit: {
      executor: {
        sessionSidebarSummary: () => ({
          stageId: stage.id,
          attempt: 1,
          state: 'waiting',
          rounds: [],
          pendingInputs: [],
          permissionMode: 'auto',
          model: { requested: 'default', switchable: false },
          effort: { requested: 'default', switchable: false },
          canAccept: false,
          approvals: [],
          handoffReady: { available: false, reason: 'none' },
          summaryOnly: true,
        }),
        session() { return this.sessionSidebarSummary(); },
      },
      projectId: 'p-idle',
      projectIds: ['p-idle'],
      agents: [{ id: 'local-codex', role: 'developer', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', maxConcurrency: 1 }],
    },
    coreRuntime: {
      inspect: () => ({
        coreVersion: '1.0.0',
        schemaVersion: LATEST_SCHEMA_VERSION,
        startedAt: '2026-12-09T01:00:00.000Z',
        pid: 55123,
        managedBy: 'systemd',
        canSelfRestart: true,
        configRestartRequired: true,
        codeUpdatePending: false,
      }),
    },
    requestCoreRestart: reason => restartReasons.push(reason),
  });

  const res = await req('POST', '/api/v1/core/restart', { token: adminToken });
  assert.equal(res.status, 202);
  assert.equal(res.json?.restarting, true);
  assert.equal(res.json?.managedBy, 'systemd');
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.deepEqual(restartReasons, ['API_RESTART']);
});
