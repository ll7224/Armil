import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { AdminTokenStore, DEVICE_TOKEN_PREFIX, isOwnerActor } from '../src/task-center/auth.ts';
import { HostIdentityService, HostIdentityError } from '../src/task-center/host-identity.ts';
import { HostKeepAwakeService } from '../src/task-center/host-keep-awake.ts';
import { PushRelayService, extractCockpitPushCandidate } from '../src/task-center/push-relay.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { ProjectRegistry } from '../src/task-center/project-registry.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { buildEngineFullView, buildCockpitCatalogView } from '../src/task-center/engine-view-projector.ts';
import { inputActor } from '../src/task-center/session.ts';
import { childTurnOutcome } from '../src/task-center/delegation-outcome.ts';
import { encodeQrMatrix } from '../desktop/src/qr.ts';

function makeTmpDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'multi-host-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'task-center.db');
  const { db } = openDatabase(dbPath);
  t.after(() => { try { db.close(); } catch {} });
  return { dir, dbPath, db };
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

test('MH-CORE-01: migration v72 preserves legacy devices, enforces joint (scope, platform) CHECK, and exposes OpenAPI', t => {
  assert.ok(LATEST_SCHEMA_VERSION >= 72);
  const { dir, dbPath, db } = makeTmpDb(t);

  // Verify PRAGMA foreign_key_check is clean and active index exists
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_device_tokens_active'").get();
  assert.ok(idx, 'idx_device_tokens_active must exist after v72 rebuild');

  // Simulate upgrading a real v71 database with existing active + revoked devices & pairing challenge
  const upgradeDbPath = join(dir, 'upgrade-v71.db');
  const seed = openDatabase(upgradeDbPath).db;
  // Downgrade tables to v71 shape and set user_version = 71 to prove real v71 -> v72 migration path
  seed.exec('PRAGMA foreign_keys = OFF');
  seed.exec(`
    DROP INDEX IF EXISTS idx_device_tokens_active;
    DROP TABLE device_tokens;
    DROP TABLE pairing_challenges;
    CREATE TABLE device_tokens (
      id TEXT PRIMARY KEY,
      device_name TEXT NOT NULL,
      platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'other')),
      app_version TEXT NOT NULL DEFAULT '',
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_seen_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX idx_device_tokens_active ON device_tokens(revoked_at, created_at);
    CREATE TABLE pairing_challenges (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      endpoint_hint TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      consumed_device_id TEXT REFERENCES device_tokens(id)
    );
    INSERT INTO device_tokens (id, device_name, platform, app_version, token_hash, created_at, last_seen_at, revoked_at)
    VALUES
      ('dev_active_v71', 'iPhone 16', 'ios', '1.0.0', 'hash_active_1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', NULL),
      ('dev_revoked_v71', 'Old Android', 'android', '1.0.0', 'hash_revoked_1', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-15T00:00:00Z');
    INSERT INTO pairing_challenges (id, code_hash, endpoint_hint, created_at, expires_at, consumed_at, consumed_device_id)
    VALUES ('ch_v71', 'code_hash_1', 'https://mac.ts.net', '2026-12-01T00:00:00Z', '2026-12-01T00:02:00Z', '2026-12-01T00:00:30Z', 'dev_active_v71');
    PRAGMA user_version = 71;
  `);
  seed.close();

  const migrated = openDatabase(upgradeDbPath).db;
  t.after(() => { try { migrated.close(); } catch {} });
  assert.equal(Number(migrated.prepare('PRAGMA user_version').get().user_version), LATEST_SCHEMA_VERSION);
  assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
  const migratedRows = migrated.prepare('SELECT id, platform, scope, revoked_at FROM device_tokens ORDER BY id').all();
  assert.equal(migratedRows.length, 2);
  assert.equal(migratedRows[0].id, 'dev_active_v71');
  assert.equal(migratedRows[0].scope, 'mobile_cockpit');
  assert.equal(migratedRows[1].id, 'dev_revoked_v71');
  assert.equal(migratedRows[1].scope, 'mobile_cockpit');
  assert.equal(migratedRows[1].revoked_at, '2026-11-15T00:00:00Z');
  const migratedChallenge = migrated.prepare('SELECT scope, consumed_device_id FROM pairing_challenges WHERE id = ?').get('ch_v71');
  assert.equal(migratedChallenge.scope, 'mobile_cockpit');
  assert.equal(migratedChallenge.consumed_device_id, 'dev_active_v71');

  // Joint CHECK constraint MUST reject mismatched (scope, platform) pairs
  const insertToken = db.prepare(`
    INSERT INTO device_tokens (id, device_name, platform, scope, token_hash, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')
  `);
  assert.throws(() => insertToken.run('bad_1', 'Bad iOS', 'ios', 'remote_desktop', 'h_bad_1'));
  assert.throws(() => insertToken.run('bad_2', 'Bad Mac', 'macos', 'mobile_cockpit', 'h_bad_2'));
  assert.doesNotThrow(() => insertToken.run('ok_mac', 'Home Mac', 'macos', 'remote_desktop', 'h_ok_mac'));
  assert.doesNotThrow(() => insertToken.run('ok_ios', 'My iPhone', 'ios', 'mobile_cockpit', 'h_ok_ios'));

  // OpenAPI 3.1 includes all new multi-host paths & schemas
  const doc = buildOpenApiDocument('1.0.0');
  for (const name of [
    'DeviceScope',
    'PairChallengeStatusResponse',
    'HostIdentity',
    'HostIdentityPatch',
    'RemoteHostPolicy',
    'RemoteHostPolicyPatch',
    'HostSummaryResponse',
    'SyncEvent',
  ]) {
    assert.ok(doc.components.schemas[name], `missing OpenAPI schema ${name}`);
  }
  assert.equal(doc.components.schemas.HostIdentityPatch.properties.customName.maxLength, 40);
  assert.ok(doc.paths['/api/v1/auth/pair/challenge/{challengeId}']?.get);
  assert.ok(doc.paths['/api/v1/host/identity']?.get);
  assert.ok(doc.paths['/api/v1/host/identity']?.patch);
  assert.ok(doc.paths['/api/v1/host/remote-policy']?.get);
  assert.ok(doc.paths['/api/v1/host/remote-policy']?.patch);
  assert.ok(doc.paths['/api/v1/host/summary']?.get);
});

test('MH-CORE-01: HostIdentityService stability, rename, reset, and sensitive remote root guards', t => {
  const { dir, db } = makeTmpDb(t);
  const svc1 = new HostIdentityService({ db, osHostname: 'Mac-Studio-Work' });
  svc1.ensure();
  const id1 = svc1.getIdentity();
  assert.match(id1.hostId, /^host_[A-Za-z0-9_-]{22}$/);
  assert.equal(id1.hostName, 'Mac-Studio-Work');
  assert.equal(id1.customName, '');

  // Second instance reads the exact same persisted hostId
  const svc2 = new HostIdentityService({ db, osHostname: 'Mac-Studio-Work' });
  assert.equal(svc2.ensure().hostId, id1.hostId);

  // Rename & clear customName
  const renamed = svc1.updateCustomName('  公司 Mac Studio  ');
  assert.equal(renamed.hostId, id1.hostId);
  assert.equal(renamed.hostName, '公司 Mac Studio');
  assert.equal(renamed.customName, '公司 Mac Studio');
  const cleared = svc1.updateCustomName('');
  assert.equal(cleared.hostName, 'Mac-Studio-Work');
  assert.throws(() => svc1.updateCustomName('a'.repeat(41)), HostIdentityError);

  // Remote policy rejects system / home / ancestor-of-home / sensitive dirs, accepts valid workspace root
  assert.throws(() => svc1.updateRemotePolicy({ allowedProjectRoots: ['/'] }), HostIdentityError);
  assert.throws(() => svc1.updateRemotePolicy({ allowedProjectRoots: [homedir()] }), HostIdentityError);
  assert.throws(() => svc1.updateRemotePolicy({ allowedProjectRoots: ['/Users'] }), HostIdentityError);
  assert.throws(() => svc1.updateRemotePolicy({ allowedProjectRoots: ['/private'] }), HostIdentityError);
  const fakeHome = join(dir, 'fake-home');
  const fakeSsh = join(fakeHome, '.ssh');
  const fakeCode = join(fakeHome, 'code');
  const fakeRepo = join(fakeCode, 'my-repo');
  mkdirSync(fakeSsh, { recursive: true });
  mkdirSync(fakeRepo, { recursive: true });
  const svcHome = new HostIdentityService({ db, osHostname: 'Mac', homeDir: fakeHome });
  assert.throws(() => svcHome.updateRemotePolicy({ allowedProjectRoots: [dir] }), HostIdentityError);
  assert.throws(() => svcHome.updateRemotePolicy({ allowedProjectRoots: [fakeHome] }), HostIdentityError);
  assert.throws(() => svcHome.updateRemotePolicy({ allowedProjectRoots: [fakeSsh] }), HostIdentityError);
  const policy = svcHome.updateRemotePolicy({ allowedProjectRoots: [fakeCode], permissionModeCap: 'auto' });
  assert.deepEqual(policy.allowedProjectRoots, [realpathSync(fakeCode)]);
  assert.equal(policy.permissionModeCap, 'auto');
  assert.equal(svcHome.isPathAllowedForRemote(realpathSync(fakeRepo)), true);
  assert.equal(svcHome.isPathAllowedForRemote(realpathSync(dir)), false);
  assert.equal(svcHome.isRawPathLexicallyAllowedForRemote(fakeRepo), true);
  assert.equal(svcHome.isRawPathLexicallyAllowedForRemote('~/.ssh/id_rsa'), false);
  assert.equal(svcHome.exceedsRemotePermissionCap('bypassPermissions').blocked, true);
  assert.equal(svcHome.exceedsRemotePermissionCap('never').blocked, true);
  assert.equal(svcHome.exceedsRemotePermissionCap('auto').blocked, false);
  assert.equal(svcHome.capRemotePermissionMode('bypassPermissions'), 'auto');

  // Out-of-process resetIdentity must NOT be reverted when another instance calls updateCustomName
  const resetByOther = svc2.resetIdentity({ revokeDevices: false });
  assert.notEqual(resetByOther.hostId, id1.hostId);
  const renamedAfterOtherReset = svc1.updateCustomName('After Reset');
  assert.equal(renamedAfterOtherReset.hostId, resetByOther.hostId);
  assert.equal(renamedAfterOtherReset.hostName, 'After Reset');

  // Reset host identity with and without revoking devices
  const tokens = new AdminTokenStore(db);
  const ch = tokens.createPairingChallenge({ scope: 'remote_desktop' });
  const macDev = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'Home Mac', platform: 'macos', scope: 'remote_desktop' });
  const resetKeep = svc1.resetIdentity({ revokeDevices: false });
  assert.notEqual(resetKeep.hostId, resetByOther.hostId);
  assert.equal(resetKeep.revokedDevices, 0);
  assert.equal(tokens.authenticate(macDev.token).ok, true);

  const resetRevoke = svc1.resetIdentity({ revokeDevices: true });
  assert.notEqual(resetRevoke.hostId, resetKeep.hostId);
  assert.equal(resetRevoke.revokedDevices, 1);
  const after = tokens.authenticate(macDev.token);
  assert.equal(after.ok, false);
  assert.equal(after.code, 'DEVICE_TOKEN_REVOKED');
});

test('MH-CORE-02: dual-scope pairing, QR 213B capacity with 40-hanzi hostname, challenge status, and cross-scope 409', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const hostIdentity = new HostIdentityService({ db, osHostname: 'company-mbp' });
  hostIdentity.ensure();
  // Set maximum 40-hanzi hostname to stress-test mobile QR payload size
  const fortyHanzi = '公司研发主力开发工作站机器名称最长四十个汉字测试验证稳定性编排控制中心核心节点机';
  assert.equal(fortyHanzi.length, 40);
  hostIdentity.updateCustomName(fortyHanzi);

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [],
    ledger,
    mobile: {
      hostIdentity,
      probeTailscale: () => ({ installed: true, dnsName: 'company-mbp.tail12345.ts.net', serveUrl: 'https://company-mbp.tail12345.ts.net' }),
    },
  });

  // 1. Health reports opaque hostId & multi-host capabilities, and MUST NOT leak hostName unauthenticated
  const health = await req('GET', '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.hostId, hostIdentity.getHostId());
  assert.equal('hostName' in health.json, false, 'unauthenticated /health must never leak hostName');
  assert.equal(health.json.capabilities.multiHost, true);
  assert.equal(health.json.capabilities.remoteDesktopPairing, true);

  // 2. Mint mobile_cockpit AND remote_desktop challenges concurrently -> neither invalidates the other
  const chMob = await req('POST', '/api/v1/auth/pair/challenge', {
    token: adminToken,
    body: { scope: 'mobile_cockpit' },
  });
  assert.equal(chMob.status, 201);
  assert.equal(chMob.json.scope, 'mobile_cockpit');
  assert.equal(chMob.json.hostId, hostIdentity.getHostId());
  assert.equal(chMob.json.hostName, fortyHanzi);
  // Mobile QR payload MUST stay 4 fields and <= 213 UTF-8 bytes even with 40-hanzi hostName!
  const qrObj = JSON.parse(chMob.json.qrPayload);
  assert.deepEqual(Object.keys(qrObj).sort(), ['code', 'endpoint', 'expiresAt', 'v']);
  assert.ok(Buffer.byteLength(chMob.json.qrPayload, 'utf8') <= 213, 'mobile QR payload must fit Version 1-10 ECC M');
  assert.ok(encodeQrMatrix(chMob.json.qrPayload).size > 0);

  const chMac = await req('POST', '/api/v1/auth/pair/challenge', {
    token: adminToken,
    body: { scope: 'remote_desktop' },
  });
  assert.equal(chMac.status, 201);
  assert.equal(chMac.json.scope, 'remote_desktop');
  assert.equal(chMac.json.qrPayload, '');
  assert.ok(chMac.json.pairingBundle.startsWith('armil-pair:v1:'));
  const decodedBundle = JSON.parse(Buffer.from(chMac.json.pairingBundle.slice('armil-pair:v1:'.length), 'base64url').toString('utf8'));
  assert.equal(decodedBundle.v, 1);
  assert.equal(decodedBundle.scope, 'remote_desktop');
  assert.equal(decodedBundle.code, chMac.json.code);
  assert.equal(decodedBundle.hostId, hostIdentity.getHostId());
  assert.equal(decodedBundle.hostName, fortyHanzi);

  // Both challenges are pending
  assert.equal((await req('GET', `/api/v1/auth/pair/challenge/${chMob.json.challengeId}`, { token: adminToken })).json.status, 'pending');
  assert.equal((await req('GET', `/api/v1/auth/pair/challenge/${chMac.json.challengeId}`, { token: adminToken })).json.status, 'pending');

  // 3. Cross-scope mismatch returns 409 PAIRING_SCOPE_MISMATCH WITHOUT consuming either challenge
  const badMacOnMob = await req('POST', '/api/v1/auth/pair', {
    body: { code: chMob.json.code, deviceName: 'Home Mac', platform: 'macos' },
  });
  assert.equal(badMacOnMob.status, 409);
  assert.equal(badMacOnMob.json.code, 'PAIRING_SCOPE_MISMATCH');

  const badMobOnMac = await req('POST', '/api/v1/auth/pair', {
    body: { code: chMac.json.code, deviceName: 'iPhone', platform: 'ios' },
  });
  assert.equal(badMobOnMac.status, 409);
  assert.equal(badMobOnMac.json.code, 'PAIRING_SCOPE_MISMATCH');

  // Challenges are STILL pending and redeemable by their matching platforms
  const pairedMob = await req('POST', '/api/v1/auth/pair', {
    body: { code: chMob.json.code, deviceName: 'iPhone 16', platform: 'ios' },
  });
  assert.equal(pairedMob.status, 201);
  assert.equal(pairedMob.json.scope, 'mobile_cockpit');
  assert.equal(pairedMob.json.actor, `mobile:${pairedMob.json.deviceId}`);
  assert.equal(pairedMob.json.hostId, hostIdentity.getHostId());

  // Mac challenge is STILL pending even after mobile challenge was consumed!
  const macStatusPending = await req('GET', `/api/v1/auth/pair/challenge/${chMac.json.challengeId}`, { token: adminToken });
  assert.equal(macStatusPending.status, 200);
  assert.equal(macStatusPending.json.status, 'pending');

  // Omitting scope for remote_desktop challenge MUST also return 409 PAIRING_SCOPE_MISMATCH
  const missingScopeOnMac = await req('POST', '/api/v1/auth/pair', {
    body: { code: chMac.json.code, deviceName: 'Home Mac', platform: 'macos' },
  });
  assert.equal(missingScopeOnMac.status, 409);
  assert.equal(missingScopeOnMac.json.code, 'PAIRING_SCOPE_MISMATCH');

  const pairedMac = await req('POST', '/api/v1/auth/pair', {
    body: { code: chMac.json.code, deviceName: '家里 MacBook Pro', platform: 'macos', scope: 'remote_desktop', appVersion: '0.2.0' },
  });
  assert.equal(pairedMac.status, 201);
  assert.ok(pairedMac.json.token.startsWith(DEVICE_TOKEN_PREFIX));
  assert.equal(pairedMac.json.scope, 'remote_desktop');
  assert.equal(pairedMac.json.actor, `desktop:${pairedMac.json.deviceId}`);
  assert.equal(pairedMac.json.hostId, hostIdentity.getHostId());

  // Challenge status now reports consumed with exact consumedDevice
  const macStatusDone = await req('GET', `/api/v1/auth/pair/challenge/${chMac.json.challengeId}`, { token: adminToken });
  assert.equal(macStatusDone.status, 200);
  assert.equal(macStatusDone.json.status, 'consumed');
  assert.equal(macStatusDone.json.consumedDevice.deviceId, pairedMac.json.deviceId);
  assert.equal(macStatusDone.json.consumedDevice.scope, 'remote_desktop');
  assert.equal(macStatusDone.json.consumedDevice.platform, 'macos');

  // WhoAmI & Devices reflect scope & hostId; invalid token returns 401 INVALID_TOKEN
  const whoMac = await req('GET', '/api/v1/auth/whoami', { token: pairedMac.json.token });
  assert.equal(whoMac.status, 200);
  assert.equal(whoMac.json.kind, 'device');
  assert.equal(whoMac.json.scope, 'remote_desktop');
  assert.equal(whoMac.json.hostId, hostIdentity.getHostId());

  const badAuth = await req('GET', '/api/v1/auth/whoami', { token: 'aos_invalid_xyz' });
  assert.equal(badAuth.status, 401);
  assert.equal(badAuth.json.code, 'INVALID_TOKEN');

  const devList = await req('GET', '/api/v1/auth/devices', { token: adminToken });
  assert.equal(devList.status, 200);
  const scopes = Object.fromEntries(devList.json.devices.map(d => [d.deviceId, d.scope]));
  assert.equal(scopes[pairedMob.json.deviceId], 'mobile_cockpit');
  assert.equal(scopes[pairedMac.json.deviceId], 'remote_desktop');
});

test('MH-CORE-02: strict remote_desktop vs mobile_cockpit RBAC, object-level factory guards, project root whitelist, and permissionModeCap', async t => {
  const { dir, db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const hostIdentity = new HostIdentityService({ db, osHostname: 'work-mac', homeDir: join(dir, 'home') });
  hostIdentity.ensure();

  const chMob = tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mob = tokens.redeemPairingChallenge({ code: chMob.code, deviceName: 'iPhone', platform: 'ios' });
  const chMac = tokens.createPairingChallenge({ scope: 'remote_desktop' });
  const mac = tokens.redeemPairingChallenge({ code: chMac.code, deviceName: 'Home MacBook', platform: 'macos', scope: 'remote_desktop' });

  const allowedRoot = join(dir, 'allowed-root');
  const existingRepo = join(allowedRoot, 'existing-repo');
  const hookedRepo = join(allowedRoot, 'hooked-repo');
  const newAllowedRepo = join(allowedRoot, 'new-allowed-repo');
  const outsideRepo = join(dir, 'outside-repo');
  for (const p of [existingRepo, hookedRepo, newAllowedRepo, outsideRepo]) mkdirSync(p, { recursive: true });
  writeFileSync(join(existingRepo, 'README.md'), 'hello\n', 'utf8');

  const projectRegistry = new ProjectRegistry({ db, staticProjects: [], defaultConcurrency: 1 });
  const projExisting = projectRegistry.addLocalProject(existingRepo, { name: 'Existing Repo' }).project;
  const projHooked = projectRegistry.addLocalProject(hookedRepo, { name: 'Hooked Repo' }).project;
  projectRegistry.updateProject(projHooked.id, { worktree: { setupCommand: 'echo hi' } });

  const sessionItem = store.createWorkItem({
    projectId: projExisting.id,
    title: 'Cockpit session',
    goal: 'Cockpit session',
    template: 'session',
    workspaceMode: 'local',
    permissionMode: 'auto',
    requestedAgents: { develop: 'local-claude' },
  });
  const sessionStage = store.claimStage(store.listStageTasks(sessionItem.id)[0].id, 'core-test', 60_000, 'local-claude');
  store.takeOver(sessionStage.id, sessionStage.attempts, 'admin');

  const factoryItem = store.createWorkItem({
    projectId: projExisting.id,
    title: 'Factory task',
    goal: 'Factory task',
    template: 'development',
  });
  const factoryStage = store.claimStage(store.listStageTasks(factoryItem.id)[0].id, 'core-test', 60_000, 'local-claude');
  const factoryIvId = Number(db.prepare(`
    INSERT INTO interventions (source_key, project_id, work_item_id, stage_id, attempt, category, subtype, actor, created_at)
    VALUES ('factory-iv-1', ?, ?, ?, ?, 'proactive', 'manual_stop', 'admin', '2026-12-17T00:00:00Z')
  `).run(projExisting.id, factoryItem.id, factoryStage.id, factoryStage.attempts).lastInsertRowid);
  const factoryIv = { id: factoryIvId };

  let restartCalled = 0;
  let lastPermissionMode = null;
  let lastCreatedPermissionMode = null;
  const stagePermissionOverride = new Map();
  const recordedActors = [];
  const fakeExecutor = {
    dataDir: dir,
    worktreeDir: join(dir, 'worktrees'),
    session: (st) => ({
      stageId: st.id,
      attempt: st.attempts,
      state: 'waiting',
      permissionMode: stagePermissionOverride.get(st.id) ?? lastPermissionMode ?? 'auto',
      approvals: [],
      pendingInputs: [],
      rounds: [{
        number: 1,
        state: 'waiting',
        inputs: [{ seq: 1, text: 'from remote mac', at: '2026-12-17T00:00:00Z', actor: mac.actor }],
        steps: [],
      }],
      canAccept: true,
      workspace: { mode: 'local', root: existingRepo },
    }),
    isParked: () => false,
    notifySessionChange: () => {},
    inspectProjectGit: () => ({ pathExists: true, isGitRepo: false, branches: [] }),
    inspectSessionDelete: () => ({ running: false, liveProcess: false, elsewhere: false, externalProcess: false }),
    setPermissionMode: async (_st, mode) => { const from = lastPermissionMode ?? 'auto'; lastPermissionMode = mode; return { from, seq: 1 }; },
    retryInput: async () => ({ retried: true }),
    prepareSessionHandoff: async () => ({ command: 'claude --resume', mode: 'now' }),
  };
  const fakeLiveInput = {
    liveState: async () => ({ available: true, inputs: [], approvals: [] }),
    sendInput: async (_st, _body, actor) => { recordedActors.push(actor); return 1; },
    interrupt: async (_st, actor) => { recordedActors.push(actor); return 2; },
    decide: async (_st, reqId, allowed, actor) => {
      recordedActors.push(actor);
      return { seq: 3, request: { id: reqId, tool: 'Bash', detail: 'ls', scope: 'once', status: allowed ? 'approved' : 'denied' } };
    },
    takeOver: async () => {},
    handBack: async () => ({ summary: 'ok' }),
    resumeState: async () => ({ available: true }),
  };
  const fakeControls = {
    controlWorkItem: async () => {},
    requestedAgentsReason: () => undefined,
    workItemControls: () => undefined,
  };

  const pushRelay = new PushRelayService({ db, hostIdentity, fetchImpl: async () => new Response('ok', { status: 200 }) });
  pushRelay.updateSettings({ provider: 'ntfy', serverUrl: 'https://ntfy.sh', topic: 'secret-topic', secret: 'tk_secret_9999' });

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [],
    projectRegistry,
    ledger,
    liveInput: fakeLiveInput,
    controls: fakeControls,
    mobile: { hostIdentity, pushRelay },
    coreRuntime: {
      inspect: () => ({
        pid: process.pid,
        startedAt: '2026-12-17T00:00:00Z',
        managedBy: 'launchd',
        canSelfRestart: true,
        needsRestart: false,
      }),
    },
    requestCoreRestart: () => { restartCalled += 1; },
    cockpit: {
      executor: fakeExecutor,
      skillCatalog: { snapshot: () => ({ skills: [], engines: [] }), engineSkillCounts: () => ({}) },
      agents: [{ id: 'local-claude', role: 'develop', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-sonnet', permissionMode: 'bypassPermissions', maxConcurrency: 1 }],
    },
  });

  // 1. remote_desktop DENIED admin/factory endpoints -> 403 HOST_ADMIN_ONLY
  for (const [method, path, body] of [
    ['GET', '/api/v1/snapshot', undefined],
    ['GET', '/api/v1/projects', undefined],
    ['GET', '/api/v1/gates', undefined],
    ['GET', '/api/v1/candidates', undefined],
    ['GET', '/api/v1/escalations', undefined],
    ['GET', '/api/v1/setup', undefined],
    ['POST', '/api/v1/auth/pair/challenge', { scope: 'mobile_cockpit' }],
    ['GET', '/api/v1/auth/devices', undefined],
    ['DELETE', `/api/v1/auth/devices/${mob.deviceId}`, undefined],
    ['POST', '/api/v1/auth/rotate', undefined],
    ['PATCH', '/api/v1/host/identity', { customName: 'Hijacked' }],
    ['GET', '/api/v1/host/remote-policy', undefined],
    ['PATCH', '/api/v1/host/remote-policy', { permissionModeCap: null }],
    ['POST', `/api/v1/stages/${sessionStage.id}/escape`, {}],
    ['POST', '/api/v1/cockpit/engines/refresh', {}],
    ['PUT', '/api/v1/cockpit/engines/order', { order: ['claude-code'] }],
    ['POST', '/api/v1/cockpit/engines/claude-code/accounts', { label: 'x' }],
    ['PUT', '/api/v1/cockpit/engines/claude-code/accounts/order', { order: ['a'] }],
    ['PATCH', '/api/v1/notifications/push', { serverUrl: 'https://evil.example', topic: 't' }],
    ['PATCH', '/api/v1/notifications/push', { redacted: false, confirmFullPreview: true }],
    ['PATCH', '/api/v1/notifications/push', { includeHostName: true }],
    // Factory object-level guards
    ['POST', `/api/v1/work-items/${factoryItem.id}/resume`, {}],
    ['POST', `/api/v1/work-items/${factoryItem.id}/stop`, {}],
    ['POST', `/api/v1/work-items/${factoryItem.id}/retry`, {}],
    ['PATCH', `/api/v1/interventions/${factoryIv.id}`, { category: 'called', subtype: 'x' }],
    ['GET', `/api/v1/cockpit/skills?stageId=${factoryStage.id}`, undefined],
  ]) {
    const res = await req(method, path, { token: mac.token, body });
    assert.equal(res.status, 403, `expected 403 HOST_ADMIN_ONLY for ${method} ${path}, got ${res.status} (${res.text})`);
    assert.equal(res.json.code, 'HOST_ADMIN_ONLY', `wrong code on ${method} ${path}`);
  }

  // 2. mobile_cockpit regression: still 403 DESKTOP_ONLY on desktop-only routes & factory objects
  for (const [method, path, body] of [
    ['GET', `/api/v1/cockpit/sessions/${sessionStage.id}/delete-preview`, undefined],
    ['POST', `/api/v1/stages/${sessionStage.id}/retry-input`, { seq: 1 }],
    ['POST', `/api/v1/stages/${sessionStage.id}/handoff`, { mode: 'now' }],
    ['POST', '/api/v1/core/restart', {}],
    ['POST', '/api/v1/desktop/activity', { active: true }],
    ['PUT', `/api/v1/stages/${sessionStage.id}/files`, { path: 'README.md', content: 'x' }],
    ['POST', `/api/v1/work-items/${factoryItem.id}/resume`, {}],
  ]) {
    const res = await req(method, path, { token: mob.token, body });
    assert.equal(res.status, 403, `expected 403 DESKTOP_ONLY for mobile ${method} ${path}, got ${res.status}`);
    assert.equal(res.json.code, 'DESKTOP_ONLY');
  }

  // 3. remote_desktop ALLOWED routes + masked Push Relay + actorLabels + desktop:<id> audit
  assert.equal((await req('GET', `/api/v1/cockpit/sessions/${sessionItem.id}/delete-preview`, { token: mac.token })).status, 200);
  assert.equal((await req('POST', '/api/v1/desktop/activity', { token: mac.token, body: { active: true } })).status, 200);
  const restartRes = await req('POST', '/api/v1/core/restart', { token: mac.token, body: {} });
  assert.equal(restartRes.status, 202);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(restartCalled, 1);

  const pushGet = await req('GET', '/api/v1/notifications/push', { token: mac.token });
  assert.equal(pushGet.status, 200);
  assert.equal(pushGet.json.serverUrl, '');
  assert.equal(pushGet.json.topic, '');
  assert.equal(pushGet.json.secretPreview, '');
  assert.equal(pushGet.json.hasSecret, true);
  const pushQuiet = await req('PATCH', '/api/v1/notifications/push', { token: mac.token, body: { suppressWhenDesktopActiveSeconds: 45 } });
  assert.equal(pushQuiet.status, 200);
  assert.equal(pushQuiet.json.suppressWhenDesktopActiveSeconds, 45);
  assert.equal(pushQuiet.json.serverUrl, '');

  const cockpitSnap = await req('GET', '/api/v1/cockpit', { token: mac.token });
  assert.equal(cockpitSnap.status, 200);
  assert.equal(cockpitSnap.json.actorLabels?.[mac.actor], 'Home MacBook');
  const singleSnap = await req('GET', `/api/v1/cockpit/sessions/${sessionStage.id}`, { token: mac.token });
  assert.equal(singleSnap.status, 200);
  assert.equal(singleSnap.json.actorLabels?.[mac.actor], 'Home MacBook');

  assert.equal((await req('POST', `/api/v1/stages/${sessionStage.id}/input?attempt=${sessionStage.attempts}`, { token: mac.token, body: { body: 'remote msg' } })).status, 202);
  assert.equal((await req('POST', `/api/v1/stages/${sessionStage.id}/interrupt?attempt=${sessionStage.attempts}`, { token: mac.token })).status, 202);
  assert.deepEqual(recordedActors, [mac.actor, mac.actor]);
  assert.equal((await req('POST', `/api/v1/work-items/${sessionItem.id}/resume`, {
    token: mac.token,
    body: { stageId: sessionStage.id, attempt: sessionStage.attempts, note: 'resume session' },
  })).status, 200);

  // 4. Remote project management whitelist & hook/accountPolicies protection
  // By default allowedProjectRoots is empty -> inspect & add blocked with 403 HOST_ADMIN_ONLY
  assert.equal((await req('POST', '/api/v1/cockpit/projects/inspect', { token: mac.token, body: { path: newAllowedRepo } })).status, 403);
  assert.equal((await req('POST', '/api/v1/cockpit/projects', { token: mac.token, body: { paths: [newAllowedRepo] } })).status, 403);

  // Renaming existing project IS allowed; sending worktree (even null hooks!) or accountPolicies is 403
  assert.equal((await req('PATCH', `/api/v1/cockpit/projects/${projExisting.id}`, { token: mac.token, body: { name: 'Renamed By Remote' } })).status, 200);
  assert.equal((await req('PATCH', `/api/v1/cockpit/projects/${projExisting.id}`, { token: mac.token, body: { name: 'X', worktree: { setupCommand: null, cleanupCommand: null } } })).status, 403);
  assert.equal((await req('PATCH', `/api/v1/cockpit/projects/${projExisting.id}`, { token: mac.token, body: { name: 'X', worktree: { setupCommand: 'echo pwn' } } })).status, 403);
  assert.equal((await req('PATCH', `/api/v1/cockpit/projects/${projExisting.id}`, { token: mac.token, body: { accountPolicies: { 'claude-code': { mode: 'inherit', allowedAccountIds: [], blockRelays: false } } } })).status, 403);

  // Admin enables allowedRoot & permissionModeCap: 'auto'
  const polRes = await req('PATCH', '/api/v1/host/remote-policy', {
    token: adminToken,
    body: { allowedProjectRoots: [allowedRoot], permissionModeCap: 'auto' },
  });
  assert.equal(polRes.status, 200);

  // P2-5: whoami.remoteProjectAddAllowed MUST be true for admin & remote_desktop, and FALSE for mobile_cockpit!
  assert.equal((await req('GET', '/api/v1/auth/whoami', { token: adminToken })).json.remoteProjectAddAllowed, true);
  assert.equal((await req('GET', '/api/v1/auth/whoami', { token: mac.token })).json.remoteProjectAddAllowed, true);
  assert.equal((await req('GET', '/api/v1/auth/whoami', { token: mob.token })).json.remoteProjectAddAllowed, false);

  // P2-1: lexical pre-check prevents file-existence oracle outside allowedRoot and blocks atomic batch partial writes
  const outsideFile = join(outsideRepo, 'secret.txt');
  writeFileSync(outsideFile, 'secret', 'utf8');
  const atomicInsideRepo = join(allowedRoot, 'atomic-batch-repo');
  mkdirSync(atomicInsideRepo, { recursive: true });
  const batchMixed = await req('POST', '/api/v1/cockpit/projects', { token: mac.token, body: { paths: [atomicInsideRepo, outsideFile] } });
  assert.equal(batchMixed.status, 403);
  assert.equal(batchMixed.json.code, 'HOST_ADMIN_ONLY');
  assert.equal(projectRegistry.findByCanonicalDir(realpathSync(atomicInsideRepo)), undefined, 'mixed batch 403 must not partially write valid paths');
  const relocateToFile = await req('PATCH', `/api/v1/cockpit/projects/${projExisting.id}`, { token: mac.token, body: { workspaceDir: outsideFile } });
  assert.equal(relocateToFile.status, 403);
  assert.equal(relocateToFile.json.code, 'HOST_ADMIN_ONLY');
  const relocateToMissing = await req('PATCH', `/api/v1/cockpit/projects/${projExisting.id}`, { token: mac.token, body: { workspaceDir: join(outsideRepo, 'no-such-dir') } });
  assert.equal(relocateToMissing.status, 403);
  assert.equal(relocateToMissing.json.code, 'HOST_ADMIN_ONLY');

  // Inside allowedRoot succeeds; outsideRoot still 403; relocating hooked project still 403!
  assert.equal((await req('POST', '/api/v1/cockpit/projects/inspect', { token: mac.token, body: { path: newAllowedRepo } })).status, 200);
  assert.equal((await req('POST', '/api/v1/cockpit/projects/inspect', { token: mac.token, body: { path: outsideRepo } })).status, 403);
  assert.equal((await req('POST', '/api/v1/cockpit/projects', { token: mac.token, body: { paths: [newAllowedRepo] } })).status, 200);
  assert.equal((await req('POST', '/api/v1/cockpit/projects', { token: mac.token, body: { paths: [outsideRepo] } })).status, 403);
  assert.equal((await req('PATCH', `/api/v1/cockpit/projects/${projHooked.id}`, { token: mac.token, body: { workspaceDir: newAllowedRepo } })).status, 403);

  // 5. permissionModeCap: 'auto' blocks explicit bypassPermissions and caps implicit agent default
  const blockedPerm = await req('POST', `/api/v1/stages/${sessionStage.id}/permission-mode?attempt=${sessionStage.attempts}`, {
    token: mac.token,
    body: { mode: 'bypassPermissions' },
  });
  assert.equal(blockedPerm.status, 403);
  assert.equal(blockedPerm.json.code, 'HOST_ADMIN_ONLY');
  assert.equal((await req('POST', `/api/v1/stages/${sessionStage.id}/permission-mode?attempt=${sessionStage.attempts}`, { token: mac.token, body: { mode: 'default' } })).status, 202);
  assert.equal(lastPermissionMode, 'default');

  const blockedCreate = await req('POST', '/api/v1/work-items', {
    token: mac.token,
    body: { projectId: projExisting.id, title: 'Bypass try', goal: 'Bypass try', template: 'session', workspaceMode: 'local', agents: { develop: 'local-claude' }, permissionMode: 'bypassPermissions' },
  });
  assert.equal(blockedCreate.status, 403, `expected 403, got ${blockedCreate.status}: ${blockedCreate.text}`);
  assert.equal(blockedCreate.json.code, 'HOST_ADMIN_ONLY');

  // Implicit permissionMode (agent default is bypassPermissions) gets capped to 'auto'
  const cappedCreate = await req('POST', '/api/v1/work-items', {
    token: mac.token,
    body: { projectId: projExisting.id, title: 'Capped implicit', goal: 'Capped implicit', template: 'session', workspaceMode: 'local', agents: { develop: 'local-claude' } },
  });
  assert.equal(cappedCreate.status, 201, `expected 201, got ${cappedCreate.status}: ${cappedCreate.text}`);
  lastCreatedPermissionMode = cappedCreate.json.item?.permissionMode ?? cappedCreate.json.permissionMode;
  assert.equal(lastCreatedPermissionMode, 'auto');

  // P2-2: permissionModeCap checks REAL effective runtime session.permissionMode (not stale work_items.permission_mode)
  // Scenario A: created as 'auto', later escalated on host to 'bypassPermissions' -> blocked!
  const escalatedItem = store.createWorkItem({
    projectId: projExisting.id,
    title: 'Escalated on host',
    goal: 'Escalated on host',
    template: 'session',
    workspaceMode: 'local',
    permissionMode: 'auto',
    requestedAgents: { develop: 'local-claude' },
  });
  const escalatedStage = store.listStageTasks(escalatedItem.id)[0];
  stagePermissionOverride.set(escalatedStage.id, 'bypassPermissions');
  const blockedResume = await req('POST', `/api/v1/work-items/${escalatedItem.id}/resume`, {
    token: mac.token,
    body: { stageId: escalatedStage.id, attempt: escalatedStage.attempts, note: 'try resume' },
  });
  assert.equal(blockedResume.status, 403);
  assert.equal(blockedResume.json.code, 'HOST_ADMIN_ONLY');

  // Scenario B: created as 'bypassPermissions', later downgraded on host to 'default' -> allowed!
  const downgradedItem = store.createWorkItem({
    projectId: projExisting.id,
    title: 'Downgraded on host',
    goal: 'Downgraded on host',
    template: 'session',
    workspaceMode: 'local',
    permissionMode: 'bypassPermissions',
    requestedAgents: { develop: 'local-claude' },
  });
  const downgradedStage = store.listStageTasks(downgradedItem.id)[0];
  stagePermissionOverride.set(downgradedStage.id, 'default');
  const allowedResume = await req('POST', `/api/v1/work-items/${downgradedItem.id}/resume`, {
    token: mac.token,
    body: { stageId: downgradedStage.id, attempt: downgradedStage.attempts, note: 'resume downgraded' },
  });
  assert.equal(allowedResume.status, 200);
});

test('MH-CORE-02: non-cockpit /core/restart 409 hides factory work-item IDs and titles from remote_desktop', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const chMac = tokens.createPairingChallenge({ scope: 'remote_desktop' });
  const mac = tokens.redeemPairingChallenge({ code: chMac.code, deviceName: 'Remote Mac', platform: 'macos', scope: 'remote_desktop' });

  const factoryItem = store.createWorkItem({
    projectId: 'proj-factory',
    title: 'CONFIDENTIAL_FACTORY_PIPELINE',
    goal: 'CONFIDENTIAL_FACTORY_PIPELINE',
    template: 'development',
  });
  store.claimStage(store.listStageTasks(factoryItem.id)[0].id, 'worker-1', 60_000, 'local-claude');

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [],
    ledger,
    coreRuntime: {
      inspect: () => ({ pid: process.pid, startedAt: '2026-12-17T00:00:00Z', managedBy: 'launchd', canSelfRestart: true, needsRestart: false }),
    },
  });

  const res = await req('POST', '/api/v1/core/restart', { token: mac.token, body: {} });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'ACTIVE_SESSIONS_RUNNING');
  assert.deepEqual(res.json.runningSessions, []);
  assert.equal(res.json.runningCount, 1);
  assert.equal(res.text.includes('CONFIDENTIAL_FACTORY_PIPELINE'), false);
  assert.equal(res.text.includes(factoryItem.id), false);
});

test('MH-CORE-02: GET /api/v1/events strictly isolates factory events, emits sync watermark, and closes immediately on revoke', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const chMac = tokens.createPairingChallenge({ scope: 'remote_desktop' });
  const mac = tokens.redeemPairingChallenge({ code: chMac.code, deviceName: 'Remote Mac', platform: 'macos', scope: 'remote_desktop' });

  const project = {
    id: 'proj-sse',
    name: 'SSE Repo',
    workspaceDir: '/tmp/sse-repo',
    baseRef: 'main',
    concurrency: 1,
    issues: { enabled: false, labels: [], threshold: 70 },
  };
  const sessionItem = store.createWorkItem({
    projectId: project.id,
    title: 'Cockpit session SSE',
    goal: 'Cockpit session SSE',
    template: 'session',
    workspaceMode: 'local',
  });
  const factoryItem = store.createWorkItem({
    projectId: project.id,
    title: 'Secret factory pipeline',
    goal: 'Secret factory pipeline',
    template: 'development',
  });

  const { baseUrl, req } = await startTestServer(t, {
    store,
    tokens,
    projects: [project],
    ledger,
    heartbeatMs: 30_000,
    tokenCheckMs: 30_000,
    cockpit: {
      executor: { session: () => ({ state: 'waiting', permissionMode: 'auto', approvals: [], pendingInputs: [], rounds: [], canAccept: true }), isParked: () => false },
      projectId: project.id,
      projectIds: [project.id],
      agents: [],
    },
  });

  // Connect remote_desktop to /api/v1/events?after=0
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/v1/events?after=0`, {
    headers: { authorization: `Bearer ${mac.token}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames = [];
  let streamEnded = false;

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const evMatch = /^event:\s*(.+)$/m.exec(raw);
          const dataMatch = /^data:\s*(.+)$/m.exec(raw);
          const idMatch = /^id:\s*(\d+)$/m.exec(raw);
          if (evMatch && dataMatch) {
            frames.push({ event: evMatch[1].trim(), id: idMatch ? Number(idMatch[1]) : undefined, data: JSON.parse(dataMatch[1]) });
          }
        }
      }
    } finally {
      streamEnded = true;
    }
  })();

  // Wait briefly for initial replay
  await new Promise(r => setTimeout(r, 120));
  // Trigger a live factory event (status update) and a live cockpit event (archive toggle)
  store.createWorkItem({ projectId: project.id, title: 'Live factory secret', goal: 'Live factory secret', template: 'development' });
  store.archiveSessionWorkItem(sessionItem.id, true, 'admin');
  await new Promise(r => setTimeout(r, 150));

  // Verify ZERO factory work items leaked anywhere in frames
  const serialized = JSON.stringify(frames);
  assert.equal(serialized.includes(factoryItem.id), false, 'factory work item id must never leak over SSE');
  assert.equal(serialized.includes('Secret factory pipeline'), false);
  assert.equal(serialized.includes('Live factory secret'), false);
  // Verify cockpit session events AND sync watermark DID arrive
  assert.ok(frames.some(f => f.event === 'work_item.updated' && f.data?.payload?.workItem?.id === sessionItem.id));
  assert.ok(frames.some(f => f.event === 'sync' && typeof f.data?.seq === 'number'));

  // Revoke device -> SSE stream MUST close immediately (well under 1s, not 30s!)
  const revokeStart = Date.now();
  const revRes = await req('DELETE', `/api/v1/auth/devices/${mac.deviceId}`, { token: adminToken });
  assert.equal(revRes.status, 200);
  await Promise.race([
    pump,
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE stream did not close immediately on revoke')), 1500)),
  ]);
  assert.equal(streamEnded, true);
  assert.ok(Date.now() - revokeStart < 1200, 'SSE close after revoke should be immediate');
});

test('MH-CORE-03: GET /api/v1/host/summary reports accurate non-blocking counts and invalidates on rename & session updates', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const chMob = tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mob = tokens.redeemPairingChallenge({ code: chMob.code, deviceName: 'iPhone', platform: 'ios' });
  const hostIdentity = new HostIdentityService({ db, osHostname: 'home-mac' });
  hostIdentity.ensure();

  // 1. Non-cockpit core returns cockpitAvailable: false & zero counts
  const nonCockpit = await startTestServer(t, {
    store,
    tokens,
    projects: [],
    ledger,
    mobile: { hostIdentity },
  });
  const emptySum = await nonCockpit.req('GET', '/api/v1/host/summary', { token: mob.token });
  assert.equal(emptySum.status, 200);
  assert.equal(emptySum.json.cockpitAvailable, false);
  assert.equal(emptySum.json.attentionCount, 0);
  assert.equal(emptySum.json.runningCount, 0);
  assert.equal(emptySum.json.activeSessionCount, 0);

  // 2. Cockpit core counts running & attention sessions accurately and does NOT call sync pmset on summary
  let syncReadCount = 0;
  const keepAwake = new HostKeepAwakeService({
    db,
    platform: 'darwin',
    readBatteryText: () => { syncReadCount += 1; return "Now drawing from 'AC Power'"; },
    readBatteryTextAsync: async () => "Now drawing from 'AC Power'",
  });
  const project = {
    id: 'proj-sum',
    name: 'Sum Repo',
    workspaceDir: '/tmp/sum-repo',
    baseRef: 'main',
    concurrency: 1,
    issues: { enabled: false, labels: [], threshold: 70 },
  };
  const s1 = store.createWorkItem({ projectId: project.id, title: 'Running', goal: 'Running', template: 'session', workspaceMode: 'local' });
  const s2 = store.createWorkItem({ projectId: project.id, title: 'Needs Approval', goal: 'Needs Approval', template: 'session', workspaceMode: 'local' });
  const stage1 = store.listStageTasks(s1.id)[0];
  const stage2 = store.listStageTasks(s2.id)[0];
  const sessionListeners = new Set();
  let s2NeedsApproval = true;

  const cockpitSrv = await startTestServer(t, {
    store,
    tokens,
    projects: [project],
    ledger,
    mobile: { hostIdentity, keepAwake },
    cockpit: {
      executor: {
        subscribeAnySession: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
        sessionSidebarSummary: (st) => {
          if (st.id === stage1.id) {
            return { stageId: st.id, attempt: 1, state: 'running', permissionMode: 'auto', approvals: [], pendingInputs: [], rounds: [], canAccept: false };
          }
          return {
            stageId: st.id,
            attempt: 1,
            state: 'waiting',
            permissionMode: 'auto',
            approvals: s2NeedsApproval ? [{ id: 'req_1', tool: 'Bash', detail: 'rm', scope: 'once', status: 'pending' }] : [],
            pendingInputs: [],
            rounds: [],
            canAccept: true,
          };
        },
        session: (st) => ({ stageId: st.id, attempt: 1, state: 'waiting', permissionMode: 'auto', approvals: [], pendingInputs: [], rounds: [], canAccept: true }),
        isParked: () => false,
      },
      projectId: project.id,
      projectIds: [project.id],
      agents: [],
    },
  });

  const sum1 = await cockpitSrv.req('GET', '/api/v1/host/summary', { token: mob.token });
  assert.equal(sum1.status, 200);
  assert.equal(sum1.json.hostId, hostIdentity.getHostId());
  assert.equal(sum1.json.hostName, 'home-mac');
  assert.equal(sum1.json.cockpitAvailable, true);
  assert.equal(sum1.json.activeSessionCount, 2);
  assert.equal(sum1.json.runningCount, 1);
  assert.equal(sum1.json.attentionCount, 1);
  assert.equal(syncReadCount, 1, 'initial power read should populate 30s cache once');

  // Rename host -> immediate cache invalidation (power cache still hits 30s TTL without re-reading pmset!)
  assert.equal((await cockpitSrv.req('PATCH', '/api/v1/host/identity', { token: adminToken, body: { customName: '家里 Studio' } })).status, 200);
  const sum2 = await cockpitSrv.req('GET', '/api/v1/host/summary', { token: mob.token });
  assert.equal(sum2.json.hostName, '家里 Studio');
  assert.equal(syncReadCount, 1, 'subsequent /host/summary within 30s TTL must reuse cached power state');

  // Session state change callback -> immediate cache invalidation
  s2NeedsApproval = false;
  for (const fn of sessionListeners) fn();
  const sum3 = await cockpitSrv.req('GET', '/api/v1/host/summary', { token: mob.token });
  assert.equal(sum3.json.attentionCount, 0);
  assert.equal(syncReadCount, 1);
});

test('MH-CORE-04: Push Relay defaults includeHostName=false, embeds &host=<hostId>, and delivers Chinese titles via real Node http.request ntfy UTF-8 JSON', async t => {
  const { db } = makeTmpDb(t);
  const hostIdentity = new HostIdentityService({ db, osHostname: 'mac-work' });
  hostIdentity.ensure();
  hostIdentity.updateCustomName('公司 Mac');
  const hostId = hostIdentity.getHostId();

  // Start a real loopback HTTP server to prove real Node http.request succeeds with zero ERR_INVALID_CHAR
  const received = [];
  const ntfyServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise(resolve => ntfyServer.listen(0, '127.0.0.1', resolve));
  const { port } = ntfyServer.address();
  t.after(() => new Promise(resolve => ntfyServer.close(resolve)));

  const relay = new PushRelayService({
    db,
    hostIdentity,
    allowLoopbackHttp: true,
    now: () => 1_700_000_000_000,
  });

  // 1. Default includeHostName MUST be false
  const cfg1 = relay.updateSettings({
    provider: 'ntfy',
    serverUrl: `http://127.0.0.1:${port}`,
    topic: 'armil-multi',
  });
  assert.equal(cfg1.includeHostName, false);

  const ev1 = extractCockpitPushCandidate({
    workItemId: 'wi-0000-a1b2',
    attempt: 1,
    sessionState: 'running',
    pendingApproval: { id: 'req_1', tool: 'Bash', detail: 'secret' },
  });
  const res1 = await relay.dispatchEvent(ev1);
  assert.equal(res1.outcome, 'sent');
  assert.equal(received.length, 1);
  // Default path (contains non-ASCII middot `·`): uses ntfy UTF-8 JSON Publish WITHOUT hostName, deep link WITH &host=<hostId>
  assert.equal(received[0].url, '/');
  assert.match(String(received[0].headers['content-type']), /^application\/json/);
  assert.equal(received[0].headers['x-title'], undefined);
  const ntfyDefault = JSON.parse(received[0].body);
  assert.equal(ntfyDefault.topic, 'armil-multi');
  assert.equal(ntfyDefault.title, 'Armil · #a1b2');
  assert.equal(ntfyDefault.click, `armil://session/wi-0000-a1b2?event=approval&host=${encodeURIComponent(hostId)}`);

  // Test push with includeHostName=false -> no hostName leaked, deep link armil://host?host=<hostId>
  const testRes1 = await relay.sendTest();
  assert.equal(testRes1.outcome, 'sent');
  const ntfyTest1 = JSON.parse(received[1].body);
  assert.equal(ntfyTest1.title, 'Armil · Test');
  assert.equal(ntfyTest1.click, `armil://host?host=${encodeURIComponent(hostId)}`);

  // 2. Enable includeHostName: true with Chinese name "公司 Mac" -> ntfy UTF-8 JSON Publish with zero ERR_INVALID_CHAR or Latin-1 mojibake!
  const cfg2 = relay.updateSettings({ includeHostName: true });
  assert.equal(cfg2.includeHostName, true);

  const ev2 = extractCockpitPushCandidate({
    workItemId: 'wi-0000-c3d4',
    attempt: 1,
    sessionState: 'review',
  });
  const res2 = await relay.dispatchEvent(ev2);
  assert.equal(res2.outcome, 'sent', `Chinese title ntfy delivery must succeed, got: ${JSON.stringify(res2)}`);
  assert.equal(received.length, 3);
  assert.equal(received[2].url, '/');
  assert.match(String(received[2].headers['content-type']), /^application\/json/);
  assert.equal(received[2].headers['x-title'], undefined);
  const ntfyJson = JSON.parse(received[2].body);
  assert.equal(ntfyJson.topic, 'armil-multi');
  assert.equal(ntfyJson.title, 'Armil · 公司 Mac · #c3d4');
  assert.equal(ntfyJson.click, `armil://session/wi-0000-c3d4?event=review&host=${encodeURIComponent(hostId)}`);

  // 3. Webhook respects includeHostName flag
  const webhookDeliveries = [];
  const webhookRelay = new PushRelayService({
    db,
    hostIdentity,
    fetchImpl: async (url, init) => {
      webhookDeliveries.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response('ok', { status: 200 });
    },
    now: () => 1_700_000_000_000,
  });
  webhookRelay.updateSettings({ provider: 'webhook', serverUrl: 'https://relay.example.com/hook', includeHostName: false });
  await webhookRelay.sendTest();
  assert.equal(webhookDeliveries[0].body.hostId, hostId);
  assert.equal('hostName' in webhookDeliveries[0].body, false);

  webhookRelay.updateSettings({ includeHostName: true });
  await webhookRelay.sendTest();
  assert.equal(webhookDeliveries[1].body.hostId, hostId);
  assert.equal(webhookDeliveries[1].body.hostName, '公司 Mac');
});

test('MH-CORE-02: EngineViewProjector redacts sensitive host fields for both mobile:* and desktop:* actors', t => {
  const { dir, db } = makeTmpDb(t);
  const registry = new EngineAccountRegistry({ db, dataDir: dir });
  registry.updateEngine('claude-code', {
    enabled: true,
    customCommand: ['/opt/homebrew/bin/claude', '--secret-flag'],
    customEnv: { CLAUDE_CODE_USE_VERTEX: '1' },
  });
  const acct = registry.createAccount({
    engine: 'claude-code',
    label: 'Work Account',
    kind: 'relay',
    baseUrl: 'https://private-relay.internal/v1',
    apiKey: 'sk-1234567890',
    config: { defaultModel: 'claude-test' },
  });

  const baseCtx = {
    dataDir: dir,
    engineAccounts: registry,
    cliScanner: {
      getCached: () => ({
        engine: 'claude-code',
        installed: true,
        selectedPath: '/opt/homebrew/bin/claude',
        version: '2.0.0',
        candidates: [{ path: '/opt/homebrew/bin/claude', source: 'path', version: '2.0.0' }],
        installHint: { command: 'npm i -g @anthropic-ai/claude-code', note: 'install' },
      }),
      scanFast: () => [],
    },
    accountPool: {
      failoverOrder: () => [acct.id],
    },
    modelCatalog: {
      accountCatalog: () => undefined,
      isAccountRefreshing: () => false,
      engineStatus: () => ({ engine: 'claude-code', available: true }),
    },
  };

  const adminView = buildEngineFullView({ ...baseCtx, actor: 'admin' }, 'claude-code');
  assert.ok(adminView.customCommand);
  assert.ok(adminView.customEnv);
  assert.equal(adminView.selectedPath, '/opt/homebrew/bin/claude');
  assert.ok(adminView.candidates.length > 0);
  const adminAcct = adminView.accounts.find(a => a.id === acct.id);
  assert.equal(adminAcct.baseUrl, 'https://private-relay.internal/v1');
  assert.ok(adminAcct.secretRef);

  const adminCatalog = buildCockpitCatalogView({ ...baseCtx, actor: 'admin' });
  const adminClaudeCat = adminCatalog.items.find(i => i.engine === 'claude-code');
  assert.equal(adminClaudeCat.selectedPath, '/opt/homebrew/bin/claude');

  for (const deviceActor of ['mobile:dev_1', 'desktop:dev_2']) {
    const devView = buildEngineFullView({ ...baseCtx, actor: deviceActor }, 'claude-code');
    assert.equal(devView.customCommand, undefined, `customCommand must be redacted for ${deviceActor}`);
    assert.equal(devView.customEnv, undefined, `customEnv must be redacted for ${deviceActor}`);
    assert.equal(devView.selectedPath, undefined, `selectedPath must be redacted for ${deviceActor}`);
    assert.deepEqual(devView.candidates, [], `candidates must be redacted for ${deviceActor}`);
    const devAcct = devView.accounts.find(a => a.id === acct.id);
    assert.equal(devAcct.baseUrl, undefined);
    assert.equal(devAcct.secretRef, undefined);
    assert.equal(devAcct.credentialSlot, undefined);
    assert.equal(devAcct.config, undefined);

    const devCatalog = buildCockpitCatalogView({ ...baseCtx, actor: deviceActor });
    const devClaudeCat = devCatalog.items.find(i => i.engine === 'claude-code');
    assert.equal(devClaudeCat.selectedPath, undefined, `catalog selectedPath must be redacted for ${deviceActor}`);
    assert.equal(devClaudeCat.suggestedCommand, undefined, `catalog suggestedCommand must be redacted for ${deviceActor}`);
  }
});

test('MH-CORE-02: actor helpers treat desktop:* as owner alongside admin and mobile:*', () => {
  assert.equal(isOwnerActor('admin'), true);
  assert.equal(isOwnerActor('mobile:dev_1'), true);
  assert.equal(isOwnerActor('desktop:dev_2'), true);
  assert.equal(isOwnerActor('worker:w1'), false);

  assert.deepEqual(inputActor({ actor: 'desktop:dev_2' }), { actor: 'desktop:dev_2' });
  assert.deepEqual(inputActor({ actor: 'mobile:dev_1' }), { actor: 'mobile:dev_1' });
  assert.deepEqual(inputActor({ actor: 'admin' }), {});

  const outcome = childTurnOutcome(
    {
      state: 'interrupted',
      rounds: [{ number: 1, state: 'interrupted', inputs: [{ seq: 1, text: 'hi', at: '2026-12-17T00:00:00Z' }], steps: [] }],
    },
    [{ seq: 2, kind: 'interrupt', actor: 'desktop:dev_2', at: '2026-12-17T00:00:01Z' }],
    2,
  );
  assert.equal(outcome.sessionState, 'interrupted');
  assert.equal(outcome.faultKind, 'user_cancelled');
});
