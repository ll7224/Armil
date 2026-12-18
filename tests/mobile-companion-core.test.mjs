import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { AdminTokenStore, DEVICE_TOKEN_PREFIX, PairingError } from '../src/task-center/auth.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { HostKeepAwakeService, parseAcPowerFromPmset } from '../src/task-center/host-keep-awake.ts';
import { extractCockpitPushCandidate, isPublicIpAddress, PushRelayService, validatePushRelayUrl } from '../src/task-center/push-relay.ts';
import { probeTailscaleServe } from '../src/task-center/tailscale-probe.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { buildOpenApiDocument, CollaborationRoutesResponseSchema, DelegationDetailResponseSchema, TaskEventSchema } from '../src/task-center/api-contract.ts';
import { createCockpitDelegationCoordinator } from '../src/task-center/delegation-runtime.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';

function makeTmpDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-core-'));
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

test('M-CORE-05: OpenAPI 3.1 includes all mobile companion schemas and endpoints', () => {
  const doc = buildOpenApiDocument('1.0.0');
  for (const name of [
    'HealthResponse',
    'AuthWhoAmI',
    'PairChallengeRequest',
    'PairChallengeResponse',
    'PairRedeemRequest',
    'PairRedeemResponse',
    'DeviceTokenView',
    'DeviceListResponse',
    'HostKeepAwakeStatus',
    'HostKeepAwakePatch',
    'PushRelaySettings',
    'PushRelayPatch',
    'PushRelayTestResult',
    'DesktopActivityRequest',
  ]) {
    assert.ok(doc.components.schemas[name], `missing OpenAPI schema ${name}`);
  }
  assert.ok(doc.paths['/api/v1/health']?.get);
  assert.ok(doc.paths['/api/v1/auth/pair/challenge']?.post);
  assert.ok(doc.paths['/api/v1/auth/pair']?.post);
  assert.ok(doc.paths['/api/v1/auth/whoami']?.get);
  assert.ok(doc.paths['/api/v1/auth/devices']?.get);
  assert.ok(doc.paths['/api/v1/auth/devices/me']?.delete);
  assert.ok(doc.paths['/api/v1/auth/devices/{deviceId}']?.delete);
  assert.ok(doc.paths['/api/v1/desktop/activity']?.post);
  assert.ok(doc.paths['/api/v1/host/keep-awake']?.get);
  assert.ok(doc.paths['/api/v1/host/keep-awake']?.patch);
  assert.ok(doc.paths['/api/v1/notifications/push']?.get);
  assert.ok(doc.paths['/api/v1/notifications/push']?.patch);
  assert.ok(doc.paths['/api/v1/notifications/push/test']?.post);
});

test('M-CORE-01: migration v62 idempotency and admin rotate isolation vs --all', t => {
  const { dbPath, db } = makeTmpDb(t);
  assert.ok(LATEST_SCHEMA_VERSION >= 62);
  const tokens = new AdminTokenStore(db);
  const admin1 = tokens.issue();
  const ch = tokens.createPairingChallenge({ endpointHint: 'https://mac.ts.net' });
  const dev = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone 16 Pro', platform: 'ios', appVersion: '0.1.0' });
  assert.ok(dev.token.startsWith(DEVICE_TOKEN_PREFIX));
  assert.equal(dev.actor, `mobile:${dev.deviceId}`);

  // Default rotate MUST rotate admin token ONLY and preserve paired mobile devices
  const admin2 = tokens.issue();
  assert.equal(tokens.authenticate(admin1).ok, false);
  assert.equal(tokens.authenticate(admin2).ok, true);
  const devAuth = tokens.authenticate(dev.token);
  assert.equal(devAuth.ok, true);
  assert.equal(devAuth.identity.kind, 'device');
  assert.equal(devAuth.identity.actor, dev.actor);

  // Rotate with { revokeDevices: true } revokes both admin and all mobile devices
  const admin3 = tokens.issue({ revokeDevices: true });
  assert.equal(tokens.authenticate(admin3).ok, true);
  const revokedAuth = tokens.authenticate(dev.token);
  assert.equal(revokedAuth.ok, false);
  assert.equal(revokedAuth.code, 'DEVICE_TOKEN_REVOKED');

  // Reopening DB at v62 is idempotent
  const reopened = openDatabase(dbPath, { currentOnly: true });
  reopened.db.close();
});

test('M-CORE-02: pairing challenge, redeem, single-use replay, expiry, rate limiting, and device revocation over HTTP', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [],
    ledger,
    mobile: {
      hostName: 'mac-studio-test',
      listenPort: 7420,
      probeTailscale: () => ({ installed: true, dnsName: 'mac-studio.tail1234.ts.net', serveUrl: 'https://mac-studio.tail1234.ts.net' }),
    },
  });

  // 1. Health capabilities (unauthenticated)
  const health = await req('GET', '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.protocolVersion, 1);
  assert.deepEqual(health.json.capabilities, {
    mobilePairing: true,
    keepAwake: true,
    pushRelay: true,
    multiHost: true,
    remoteDesktopPairing: true,
    collaborationV2: true,
    coreRestart: true,
    dynamicEngines: true,
    mcpCollaboration: true,
  });

  // 2. Mint first challenge, then mint second -> first becomes expired immediately
  const ch1 = await req('POST', '/api/v1/auth/pair/challenge', { token: adminToken });
  assert.equal(ch1.status, 201);
  assert.match(ch1.json.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.equal(ch1.json.endpoint, 'https://mac-studio.tail1234.ts.net');
  const qr = JSON.parse(ch1.json.qrPayload);
  assert.equal(qr.code, ch1.json.code);
  assert.equal(qr.endpoint, 'https://mac-studio.tail1234.ts.net');

  const ch2 = await req('POST', '/api/v1/auth/pair/challenge', { token: adminToken });
  assert.equal(ch2.status, 201);

  // Old superseded challenge fails with 409 PAIRING_CODE_EXPIRED
  const staleRes = await req('POST', '/api/v1/auth/pair', {
    body: { code: ch1.json.code, deviceName: 'Old Phone', platform: 'ios' },
  });
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.json.code, 'PAIRING_CODE_EXPIRED');

  // 3. Redeem active challenge (lowercase & without dash should normalize cleanly)
  const normalizedInput = ch2.json.code.replace('-', '').toLowerCase();
  const paired = await req('POST', '/api/v1/auth/pair', {
    body: { code: normalizedInput, deviceName: 'iPhone 16 Pro', platform: 'ios', appVersion: '0.1.0' },
  });
  assert.equal(paired.status, 201);
  assert.ok(paired.json.token.startsWith(DEVICE_TOKEN_PREFIX));
  assert.equal(paired.json.actor, `mobile:${paired.json.deviceId}`);
  const devToken = paired.json.token;

  // Replay of consumed code fails with 409 PAIRING_CODE_USED
  const replay = await req('POST', '/api/v1/auth/pair', {
    body: { code: ch2.json.code, deviceName: 'Attacker', platform: 'ios' },
  });
  assert.equal(replay.status, 409);
  assert.equal(replay.json.code, 'PAIRING_CODE_USED');

  // 4. WhoAmI for admin and device
  const adminWho = await req('GET', '/api/v1/auth/whoami', { token: adminToken });
  assert.equal(adminWho.status, 200);
  assert.equal(adminWho.json.kind, 'admin');
  assert.equal(adminWho.json.actor, 'admin');
  assert.equal(adminWho.json.hostName, 'mac-studio-test');

  const devWho = await req('GET', '/api/v1/auth/whoami', { token: devToken });
  assert.equal(devWho.status, 200);
  assert.equal(devWho.json.kind, 'device');
  assert.equal(devWho.json.deviceId, paired.json.deviceId);
  assert.equal(devWho.json.deviceName, 'iPhone 16 Pro');
  assert.equal(devWho.json.actor, paired.json.actor);

  // 5. Admin lists devices (no token_hash leaked) & revokes device -> next mobile request gets 401 DEVICE_TOKEN_REVOKED
  const list = await req('GET', '/api/v1/auth/devices', { token: adminToken });
  assert.equal(list.status, 200);
  assert.equal(list.json.devices.length, 1);
  assert.equal(list.json.devices[0].deviceId, paired.json.deviceId);
  assert.equal('token_hash' in list.json.devices[0], false);

  const revoke = await req('DELETE', `/api/v1/auth/devices/${paired.json.deviceId}`, { token: adminToken });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.ok, true);

  const afterRevoke = await req('GET', '/api/v1/auth/whoami', { token: devToken });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.json.code, 'DEVICE_TOKEN_REVOKED');

  // 6. Self-unpair (`DELETE /api/v1/auth/devices/me`)
  const ch3 = await req('POST', '/api/v1/auth/pair/challenge', { token: adminToken });
  const paired2 = await req('POST', '/api/v1/auth/pair', {
    body: { code: ch3.json.code, deviceName: 'iPad mini', platform: 'ios' },
  });
  assert.equal(paired2.status, 201);
  const adminSelfUnpair = await req('DELETE', '/api/v1/auth/devices/me', { token: adminToken });
  assert.equal(adminSelfUnpair.status, 403);
  const selfUnpair = await req('DELETE', '/api/v1/auth/devices/me', { token: paired2.json.token });
  assert.equal(selfUnpair.status, 200);
  assert.equal(selfUnpair.json.deviceId, paired2.json.deviceId);
  assert.equal((await req('GET', '/api/v1/auth/whoami', { token: paired2.json.token })).status, 401);

  // 7. Rate limit: 5 failed pair attempts -> 6th returns 429 RATE_LIMITED
  for (let i = 0; i < 5; i += 1) {
    const bad = await req('POST', '/api/v1/auth/pair', {
      body: { code: 'ZZZZ-9999', deviceName: 'Brute', platform: 'ios' },
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.json.code, 'PAIRING_CODE_INVALID');
  }
  const limited = await req('POST', '/api/v1/auth/pair', {
    body: { code: 'ZZZZ-9999', deviceName: 'Brute', platform: 'ios' },
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.code, 'RATE_LIMITED');
});

test('M-CORE-01: mechanical HTTP RBAC (403 DESKTOP_ONLY) & takeover compatibility with mobile:<deviceId> audit', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const ch = tokens.createPairingChallenge();
  const dev = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone Air', platform: 'ios' });

  // Create a local cockpit session stage taken over by 'admin' AND a factory work item
  const project = {
    id: 'proj-local',
    name: 'Local Repo',
    workspaceDir: '/tmp/local-repo',
    baseRef: 'main',
    concurrency: 1,
    issues: { enabled: false, labels: [], threshold: 70 },
  };
  const sessionItem = store.createWorkItem({
    projectId: project.id,
    title: 'Fix auth race',
    goal: 'Fix auth race',
    template: 'session',
    workspaceMode: 'local',
    requestedAgents: { develop: 'local-claude' },
  });
  const rawSessionStage = store.listStageTasks(sessionItem.id)[0];
  const sessionStage = store.claimStage(rawSessionStage.id, 'core-test', 60_000, 'local-claude');
  store.takeOver(sessionStage.id, sessionStage.attempts, 'admin');

  const factoryItem = store.createWorkItem({
    projectId: project.id,
    title: 'Factory build',
    goal: 'Factory build',
    template: 'development',
  });
  const rawFactoryStage = store.listStageTasks(factoryItem.id)[0];
  const factoryStage = store.claimStage(rawFactoryStage.id, 'core-test', 60_000, 'local-claude');
  store.takeOver(factoryStage.id, factoryStage.attempts, 'admin');

  const recordedCalls = [];
  const fakeExecutor = {
    session: () => ({
      state: 'running',
      permissionMode: 'auto',
      approvals: [],
      rounds: [],
      canAccept: false,
    }),
    isParked: () => false,
    notifySessionChange: () => {},
  };
  const fakeLiveInput = {
    liveState: async () => ({ available: true, inputs: [], approvals: [] }),
    sendInput: async (_stage, body, actor) => {
      recordedCalls.push({ kind: 'input', body, actor });
      return 1;
    },
    interrupt: async (_stage, actor) => {
      recordedCalls.push({ kind: 'interrupt', actor });
      return 2;
    },
    decide: async (_stage, requestId, allowed, actor, message) => {
      recordedCalls.push({ kind: 'decide', requestId, allowed, actor, message });
      return {
        seq: 3,
        request: { id: requestId, tool: 'Bash', detail: 'npm test', scope: 'once', status: allowed ? 'approved' : 'denied' },
      };
    },
    takeOver: async () => {},
    handBack: async () => ({ summary: 'done' }),
    resumeState: async () => ({ available: false }),
  };

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [project],
    ledger,
    liveInput: fakeLiveInput,
    cockpit: {
      executor: fakeExecutor,
      projectId: project.id,
      projectIds: [project.id],
      agents: [{ id: 'local-claude', role: 'develop', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5', maxConcurrency: 1 }],
    },
  });

  // Forbidden desktop-only endpoints MUST return 403 DESKTOP_ONLY for mobile token
  for (const [method, path, body] of [
    ['POST', '/api/v1/gates/gate_1/approve', { note: 'nope' }],
    ['GET', '/api/v1/setup', undefined],
    ['POST', '/api/v1/auth/pair/challenge', undefined],
    ['GET', '/api/v1/auth/devices', undefined],
    ['DELETE', `/api/v1/auth/devices/${dev.deviceId}`, undefined],
    ['POST', '/api/v1/desktop/activity', { active: true }],
    ['POST', '/api/v1/cockpit/engines/claude-code/accounts', { label: 'x' }],
    ['POST', '/api/v1/work-items', { projectId: project.id, title: 'Factory', goal: 'Factory', template: 'development' }],
    ['POST', `/api/v1/stages/${factoryStage.id}/input?attempt=${factoryStage.attempts}`, { body: 'hi' }],
    ['POST', `/api/v1/stages/${factoryStage.id}/interrupt?attempt=${factoryStage.attempts}`, undefined],
    ['POST', `/api/v1/stages/${factoryStage.id}/approvals/req_1?attempt=${factoryStage.attempts}`, { decision: 'allow' }],
  ]) {
    const res = await req(method, path, { token: dev.token, body });
    assert.equal(res.status, 403, `expected 403 for ${method} ${path}, got ${res.status} (${res.text})`);
    assert.equal(res.json.code, 'DESKTOP_ONLY');
  }

  // Allowed cockpit session actions MUST pass takeover check (despite takeover.by === 'admin') AND record mobile:<deviceId>
  const inputRes = await req('POST', `/api/v1/stages/${sessionStage.id}/input?attempt=${sessionStage.attempts}`, {
    token: dev.token,
    body: { body: 'Please add unit tests' },
  });
  assert.equal(inputRes.status, 202);

  const approveRes = await req('POST', `/api/v1/stages/${sessionStage.id}/approvals/req_01?attempt=${sessionStage.attempts}`, {
    token: dev.token,
    body: { decision: 'allow' },
  });
  assert.equal(approveRes.status, 202);

  const interruptRes = await req('POST', `/api/v1/stages/${sessionStage.id}/interrupt?attempt=${sessionStage.attempts}`, {
    token: dev.token,
  });
  assert.equal(interruptRes.status, 202);

  assert.deepEqual(recordedCalls.map(c => [c.kind, c.actor]), [
    ['input', dev.actor],
    ['decide', dev.actor],
    ['interrupt', dev.actor],
  ]);

  const interventions = store.listInterventions({ workItemId: sessionItem.id });
  assert.equal(interventions.length, 3);
  for (const iv of interventions) {
    assert.equal(iv.actor, dev.actor);
  }
  // Ensure admin token still works on desktop-only endpoints (sanity check)
  assert.equal((await req('GET', '/api/v1/auth/devices', { token: adminToken })).status, 200);
});

test('M-CORE-04: HostKeepAwakeService lifecycle, persistence, AC power parsing, and non-darwin fallback', async t => {
  const { db } = makeTmpDb(t);
  assert.equal(parseAcPowerFromPmset("Now drawing from 'AC Power'\n -InternalBattery-0\t100%; charged"), true);
  assert.equal(parseAcPowerFromPmset("Now drawing from 'Battery Power'\n -InternalBattery-0\t76%; discharging"), false);
  assert.equal(parseAcPowerFromPmset(null), null);

  let spawnedPid = 0;
  let killedSignals = [];
  const makeFakeChild = () => {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      pid: 42000 + (++spawnedPid),
      kill(sig) {
        killedSignals.push(sig);
        emitter.emit('exit', 0, sig);
        return true;
      },
    });
  };

  let batteryText = "Now drawing from 'AC Power'";
  const svc = new HostKeepAwakeService({
    db,
    platform: 'darwin',
    parentPid: 9999,
    spawnKeepAwake: () => makeFakeChild(),
    readBatteryText: () => batteryText,
  });

  assert.deepEqual(svc.status(), { supported: true, enabled: false, active: false, acPower: true });
  const on = svc.setEnabled(true);
  assert.equal(on.enabled, true);
  assert.equal(on.active, true);
  assert.equal(on.pid, 42001);

  // Stop cleans child process without changing persisted preference
  svc.stop();
  assert.deepEqual(killedSignals, ['SIGTERM']);
  assert.equal(svc.status().active, false);

  // New instance restores persisted enabled=true
  batteryText = "Now drawing from 'Battery Power'";
  const restored = new HostKeepAwakeService({
    db,
    platform: 'darwin',
    parentPid: 9999,
    spawnKeepAwake: () => makeFakeChild(),
    readBatteryText: () => batteryText,
  });
  const st = restored.restore();
  assert.equal(st.enabled, true);
  assert.equal(st.active, true);
  assert.equal(st.acPower, false);
  restored.setEnabled(false);
  assert.equal(restored.status().active, false);

  // Non-macOS gracefully unsupported
  const linuxSvc = new HostKeepAwakeService({ db, platform: 'linux' });
  assert.deepEqual(linuxSvc.status(), { supported: false, enabled: false, active: false, acPower: null });
  assert.equal(linuxSvc.setEnabled(true).supported, false);
});

test('M-CORE-04: PushRelayService URL guard, redaction, 60s desktop suppression, dedup, and HTTP endpoints', async t => {
  const { db } = makeTmpDb(t);
  let clock = 1_700_000_000_000;
  const deliveries = [];
  const fakeFetch = async (url, init) => {
    deliveries.push({ url: String(url), headers: init.headers, body: init.body, redirect: init.redirect });
    return new Response('ok', { status: 200 });
  };

  const pushRelay = new PushRelayService({ db, fetchImpl: fakeFetch, now: () => clock });
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const ch = tokens.createPairingChallenge();
  const dev = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone', platform: 'ios' });

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [],
    ledger,
    mobile: { pushRelay },
  });

  // Reject insecure http:// URL and credentials in URL
  const badUrl = await req('PATCH', '/api/v1/notifications/push', {
    token: dev.token,
    body: { provider: 'ntfy', serverUrl: 'http://evil.example', topic: 'armil-1' },
  });
  assert.equal(badUrl.status, 400);

  const credUrl = await req('PATCH', '/api/v1/notifications/push', {
    token: dev.token,
    body: { provider: 'ntfy', serverUrl: 'https://user:pass@ntfy.sh', topic: 'armil-1' },
  });
  assert.equal(credUrl.status, 400);

  // Reject disabling redaction without confirmFullPreview: true
  const unconfirmed = await req('PATCH', '/api/v1/notifications/push', {
    token: dev.token,
    body: { redacted: false },
  });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.json.code, 'CONFIRM_FULL_PREVIEW_REQUIRED');

  // Save valid ntfy config with secret -> GET masks secret
  const saved = await req('PATCH', '/api/v1/notifications/push', {
    token: dev.token,
    body: { provider: 'ntfy', serverUrl: 'https://ntfy.sh', topic: 'armil-home', secret: 'tk_supersecret9876' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.hasSecret, true);
  assert.equal(saved.json.secretPreview, '••••9876');
  assert.equal(saved.text.includes('supersecret'), false);
  assert.equal(saved.json.redacted, true);

  // Redacted push NEVER leaks command text, embeds armil:// deep link, and deduplicates
  const ev1 = extractCockpitPushCandidate({
    workItemId: 'wi-0000-e7b3',
    attempt: 2,
    sessionState: 'running',
    pendingApproval: { id: 'req_1', tool: 'Bash', detail: 'rm -rf /top-secret-password' },
  });
  assert.ok(ev1);
  const sent1 = await pushRelay.dispatchEvent(ev1);
  assert.equal(sent1.outcome, 'sent');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].url, 'https://ntfy.sh');
  assert.equal(deliveries[0].redirect, 'error');
  const ntfyPayload1 = JSON.parse(deliveries[0].body);
  assert.equal(ntfyPayload1.topic, 'armil-home');
  assert.equal(ntfyPayload1.title, 'Armil · #e7b3');
  assert.equal(ntfyPayload1.click, 'armil://session/wi-0000-e7b3?event=approval');
  assert.equal(ntfyPayload1.message, 'Approval needed');
  assert.equal(deliveries[0].body.includes('top-secret'), false);

  // Duplicate event is skipped
  const dup = await pushRelay.dispatchEvent(ev1);
  assert.equal(dup.outcome, 'duplicate');
  assert.equal(deliveries.length, 1);

  // Desktop activity heartbeat suppresses push for 60 seconds
  const hb = await req('POST', '/api/v1/desktop/activity', { token: adminToken, body: { active: true } });
  assert.equal(hb.status, 200);
  clock += 30_000;
  const suppressed = await pushRelay.dispatchEvent({
    key: 'wi-0000-91c4:1:question:q1',
    workItemId: 'wi-0000-91c4',
    kind: 'question',
    summary: 'Pick DB engine',
  });
  assert.equal(suppressed.outcome, 'suppressed_desktop_active');
  assert.equal(deliveries.length, 1);

  // Explicit test push works even during desktop active suppression
  const testRes = await req('POST', '/api/v1/notifications/push/test', { token: dev.token });
  assert.equal(testRes.status, 200);
  assert.equal(testRes.json.ok, true);
  assert.equal(deliveries.length, 2);

  // After 61s desktop inactivity, next push delivers
  clock += 31_000; // total 61s since heartbeat
  const afterIdle = await pushRelay.dispatchEvent({
    key: 'wi-0000-8d02:1:review:r3',
    workItemId: 'wi-0000-8d02',
    kind: 'review',
  });
  assert.equal(afterIdle.outcome, 'sent');
  assert.equal(deliveries.length, 3);
});

test('M-CORE-02: probeTailscaleServe detects https://*.ts.net or degrades cleanly', () => {
  const ok = probeTailscaleServe(7420, args => {
    if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: 'mac-studio.tail99.ts.net.' } });
    if (args[0] === 'serve') {
      return JSON.stringify({
        Web: {
          'mac-studio.tail99.ts.net:443': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:7420' } },
          },
        },
      });
    }
    return null;
  });
  assert.equal(ok.installed, true);
  assert.equal(ok.serveUrl, 'https://mac-studio.tail99.ts.net');

  const noServe = probeTailscaleServe(7420, args => (
    args[0] === 'status' ? JSON.stringify({ Self: { DNSName: 'mac-studio.tail99.ts.net.' } }) : '{}'
  ));
  assert.equal(noServe.installed, true);
  assert.equal(noServe.serveUrl, undefined);
  assert.ok(noServe.warning?.includes('tailscale serve --bg http://127.0.0.1:7420'));

  const missing = probeTailscaleServe(7420, () => null);
  assert.equal(missing.installed, false);
  assert.ok(missing.warning);

  // P2-1: Proxy to a different local port (3000 != 7420) MUST NOT match Core
  const wrongPort = probeTailscaleServe(7420, args => {
    if (args[0] === 'serve') {
      return JSON.stringify({
        Web: { 'mac-studio.tail99.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
      });
    }
    if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: 'mac-studio.tail99.ts.net.' } });
    return null;
  });
  assert.equal(wrongPort.installed, true);
  assert.equal(wrongPort.serveUrl, undefined);

  // P2-1: Non-root mount path is preserved accurately
  const mounted = probeTailscaleServe(7420, args => {
    if (args[0] === 'serve') {
      return JSON.stringify({
        Web: { 'mac-studio.tail99.ts.net:443': { Handlers: { '/armil/': { Proxy: 'http://127.0.0.1:7420' } } } },
      });
    }
    return null;
  });
  assert.equal(mounted.installed, true);
  assert.equal(mounted.serveUrl, 'https://mac-studio.tail99.ts.net/armil');
});

test('P1-1 & P2-7: Push Relay SSRF/IP/DNS guard blocks private targets and clears secret on host/provider change', async t => {
  for (const blocked of [
    'https://127.0.0.1:7420',
    'https://192.168.1.10',
    'https://10.0.0.1',
    'https://172.16.0.5',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1',
    'https://[::1]',
    'https://[::ffff:127.0.0.1]',
    'https://[::ffff:7f00:1]',
    'https://[fc00::1]',
    'https://[fe80::1]',
    'https://localhost',
    'https://localhost.',
    'https://sub.localhost',
    'https://nas.local',
    'https://intranet',
  ]) {
    assert.throws(() => validatePushRelayUrl(blocked, false), err => err.code === 'PUSH_SSRF_BLOCKED', `should block ${blocked}`);
  }
  assert.equal(isPublicIpAddress('1.1.1.1'), true);
  assert.equal(isPublicIpAddress('2606:4700:4700::1111'), true);
  assert.equal(isPublicIpAddress('::ffff:127.0.0.1'), false);
  assert.equal(isPublicIpAddress('100.64.0.1'), false);

  const { db } = makeTmpDb(t);
  let fetchCalls = 0;
  let lastHeaders = null;
  const relay = new PushRelayService({
    db,
    resolveHost: async host => {
      if (host === 'rebind.example.com') return [{ address: '127.0.0.1', family: 4 }];
      if (host === 'v6mapped.example.com') return [{ address: '::ffff:192.168.1.1', family: 6 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
    fetchImpl: async (_url, init) => {
      fetchCalls += 1;
      lastHeaders = init.headers;
      return new Response('ok', { status: 200 });
    },
  });
  t.after(() => relay.stop());

  relay.updateSettings({ provider: 'webhook', serverUrl: 'https://rebind.example.com/hook', secret: 'tok_a' });
  const blockedDns = await relay.sendTest();
  assert.equal(blockedDns.ok, false);
  assert.match(blockedDns.error ?? '', /拦截/);
  assert.equal(fetchCalls, 0);

  relay.updateSettings({ provider: 'webhook', serverUrl: 'https://v6mapped.example.com/hook', secret: 'tok_a' });
  const blockedV6 = await relay.sendTest();
  assert.equal(blockedV6.ok, false);
  assert.equal(fetchCalls, 0);

  // P2-7: Changing serverUrl or provider clears old secret so it is never sent to the new server
  const pub1 = relay.updateSettings({ provider: 'ntfy', serverUrl: 'https://ntfy.sh', topic: 'armil-1', secret: 'old_provider_secret' });
  assert.equal(pub1.hasSecret, true);
  const pub2 = relay.updateSettings({ provider: 'ntfy', serverUrl: 'https://push.example.com', topic: 'armil-1' });
  assert.equal(pub2.hasSecret, false);
  const sent = await relay.sendTest();
  assert.equal(sent.ok, true);
  assert.equal(fetchCalls, 1);
  assert.equal(lastHeaders.authorization, undefined);
});

test('P1-4, P1-5 & P1-6: Push Relay concurrent dedup, real Goal status enums, and deferred flush after desktop quiet window', async t => {
  const { db } = makeTmpDb(t);
  let clock = 2_000_000;
  let deliverCount = 0;
  let failNext = false;
  const actionable = new Set(['ev_still_waiting']);

  const relay = new PushRelayService({
    db,
    now: () => clock,
    isStillActionable: ev => actionable.has(ev.key),
    fetchImpl: async () => {
      await new Promise(r => setTimeout(r, 30));
      deliverCount += 1;
      if (failNext) {
        failNext = false;
        return new Response('err', { status: 500 });
      }
      return new Response('ok', { status: 200 });
    },
  });
  t.after(() => relay.stop());
  relay.updateSettings({ provider: 'ntfy', serverUrl: 'https://ntfy.sh', topic: 'armil-t' });

  // P1-4: 3 concurrent identical dispatches send only ONCE
  const ev = { key: 'ev_concurrent', workItemId: 'wi-1', kind: 'approval' };
  const [r1, r2, r3] = await Promise.all([relay.dispatchEvent(ev), relay.dispatchEvent(ev), relay.dispatchEvent(ev)]);
  assert.equal(deliverCount, 1);
  assert.equal([r1, r2, r3].filter(r => r.outcome === 'sent').length, 1);
  assert.equal([r1, r2, r3].filter(r => r.outcome === 'duplicate').length, 2);

  // P1-4: Failed delivery releases in-flight lock for retry
  failNext = true;
  const evRetry = { key: 'ev_retry', workItemId: 'wi-1', kind: 'question' };
  const failed = await relay.dispatchEvent(evRetry);
  assert.equal(failed.outcome, 'failed');
  const retried = await relay.dispatchEvent(evRetry);
  assert.equal(retried.outcome, 'sent');
  assert.equal(deliverCount, 3);

  // P1-5: Real SessionGoalStatus enum triggers goal_attention with stable key
  for (const status of ['blocked', 'usageLimited', 'budgetLimited']) {
    const c = extractCockpitPushCandidate({
      workItemId: 'wi-goal',
      attempt: 2,
      sessionState: 'waiting',
      goal: { status, objective: 'Ship release', statusDetail: `hit ${status}`, updatedAt: '2026-12-08T01:00:00Z' },
    });
    assert.ok(c, `status ${status} should produce goal_attention`);
    assert.equal(c.kind, 'goal_attention');
    assert.equal(c.key, `wi-goal:2:goal:${status}:2026-12-08T01:00:00Z`);
    assert.equal(c.summary, `hit ${status}`);
  }
  assert.equal(extractCockpitPushCandidate({
    workItemId: 'wi-goal',
    attempt: 2,
    sessionState: 'running',
    goal: { status: 'active', objective: 'Working', updatedAt: '2026-12-08T01:00:00Z' },
  }), undefined);

  // P1-6: Events suppressed during desktop active window are deferred, NOT permanently swallowed
  relay.recordDesktopActivity(clock);
  clock += 10_000;
  const sup1 = await relay.dispatchEvent({ key: 'ev_still_waiting', workItemId: 'wi-2', kind: 'approval' });
  const sup2 = await relay.dispatchEvent({ key: 'ev_resolved_on_mac', workItemId: 'wi-3', kind: 'question' });
  assert.equal(sup1.outcome, 'suppressed_desktop_active');
  assert.equal(sup2.outcome, 'suppressed_desktop_active');
  assert.equal(deliverCount, 3);

  // Advance past 60s window and flush deferred: still-waiting delivers once, resolved is dropped
  clock += 51_000;
  const flushed = await relay.flushDeferred();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].outcome, 'sent');
  assert.equal(deliverCount, 4);
  // Subsequent dispatch of the same key is now deduplicated
  const dupAfterFlush = await relay.dispatchEvent({ key: 'ev_still_waiting', workItemId: 'wi-2', kind: 'approval' });
  assert.equal(dupAfterFlush.outcome, 'duplicate');
  assert.equal(deliverCount, 4);
});

test('P1-2, P1-3, P1-7 & P2-3: concurrent pair rate-limit, factory activity 403, workItemId/stageId & history contract, audit actor', async t => {
  const { db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const ch = tokens.createPairingChallenge();
  const dev = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone', platform: 'ios' });

  const cockpitProject = { id: 'p-local', name: 'Armil', workspaceDir: '/tmp', baseRef: 'main', maxConcurrency: 2, models: {} };
  const factoryItem = store.createWorkItem({ projectId: 'p-local', title: 'Factory build', goal: 'Run CI', template: 'development' });
  const factoryStage = store.listStageTasks(factoryItem.id)[0];

  const sessionItem = store.createWorkItem({
    projectId: 'p-local',
    title: 'Local chat',
    goal: 'Fix bug',
    template: 'session',
    agents: { develop: 'codex' },
  });
  const sessionStage = store.listStageTasks(sessionItem.id)[0];
  store.db.prepare('UPDATE stage_tasks SET attempts = 1 WHERE id = ?').run(sessionStage.id);
  const freshStage = store.getStageTask(sessionStage.id);

  // Stub minimal cockpit executor for single-session, stream, and session-history verification
  const rounds = [
    { number: 1, inputs: [{ seq: 1, text: 'R1', at: '2026-12-08T00:00:00Z', delivered: true, actor: dev.actor }], steps: [], state: 'review', conclusion: 'Done 1' },
    { number: 2, inputs: [{ seq: 2, text: 'R2', at: '2026-12-08T00:01:00Z', delivered: true }], steps: [], state: 'review', conclusion: 'Done 2' },
    { number: 3, inputs: [{ seq: 3, text: 'R3', at: '2026-12-08T00:02:00Z', delivered: true }], steps: [], state: 'review', conclusion: 'Done 3' },
  ];
  const fakeExecutor = {
    session: () => ({
      stageId: freshStage.id,
      attempt: 1,
      state: 'review',
      permissionMode: 'auto',
      canAccept: true,
      approvals: [],
      pendingInputs: [],
      rounds,
    }),
    subscribeSession: () => () => {},
    hasLiveCollaborationEnv: () => ({ live: false, hasEnv: false }),
  };

  const { baseUrl, req } = await startTestServer(t, {
    store,
    tokens,
    projects: [cockpitProject],
    ledger,
    cockpit: {
      executor: fakeExecutor,
      projectId: 'p-local',
      projectIds: ['p-local'],
      agents: [{ id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' }],
    },
  });

  // P1-2: 12 concurrent invalid pairing attempts MUST hit 429 RATE_LIMITED (at most 5 get 401)
  const burst = await Promise.all(
    Array.from({ length: 12 }, (_, idx) => req('POST', '/api/v1/auth/pair', {
      body: { code: `BAD0-00${String(idx).padStart(2, '0')}`, deviceName: 'Attacker', platform: 'ios' },
    })),
  );
  const status401 = burst.filter(r => r.status === 401).length;
  const status429 = burst.filter(r => r.status === 429 && r.json?.code === 'RATE_LIMITED').length;
  assert.equal(status401, 5, `expected 5 401s, got ${status401}`);
  assert.equal(status429, 7, `expected 7 429s, got ${status429}`);

  // P1-3: Device token blocked with 403 DESKTOP_ONLY on factory stage activity; admin allowed
  const devAct = await req('GET', `/api/v1/stages/${factoryStage.id}/activity`, { token: dev.token });
  assert.equal(devAct.status, 403);
  assert.equal(devAct.json.code, 'DESKTOP_ONLY');
  const adminAct = await req('GET', `/api/v1/stages/${factoryStage.id}/activity`, { token: adminToken });
  assert.equal(adminAct.status, 200);

  // P1-7: Single-session GET accepts BOTH workItemId and stageId
  const byWorkItem = await req('GET', `/api/v1/cockpit/sessions/${sessionItem.id}`, { token: dev.token });
  assert.equal(byWorkItem.status, 200);
  assert.equal(byWorkItem.json.workItem.id, sessionItem.id);
  assert.equal(byWorkItem.json.stage.id, freshStage.id);
  const byStage = await req('GET', `/api/v1/cockpit/sessions/${freshStage.id}`, { token: dev.token });
  assert.equal(byStage.status, 200);
  assert.equal(byStage.json.workItem.id, sessionItem.id);

  // P1-7: Session SSE stream accepts workItemId and emits session.snapshot
  const ac = new AbortController();
  const streamRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${sessionItem.id}/stream`, {
    headers: { authorization: `Bearer ${dev.token}` },
    signal: ac.signal,
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.getReader();
  const firstChunk = new TextDecoder().decode((await reader.read()).value);
  ac.abort();
  assert.match(firstChunk, /event: session\.snapshot|retry:/);

  // P1-7: session-history works WITHOUT attempt (defaults to current attempt) and rejects stale attempt with 409
  const histNoAttempt = await req('GET', `/api/v1/stages/${freshStage.id}/session-history?beforeRound=3`, { token: dev.token });
  assert.equal(histNoAttempt.status, 200);
  assert.equal(histNoAttempt.json.attempt, 1);
  assert.equal(histNoAttempt.json.rounds.length, 2);
  const histBadAttempt = await req('GET', `/api/v1/stages/${freshStage.id}/session-history?attempt=99&beforeRound=3`, { token: dev.token });
  assert.equal(histBadAttempt.status, 409);

  // P2-3: Collaboration patch and account update record actor in stored events AND survive TaskEventSchema.parse
  store.patchWorkItemCollaboration(sessionItem.id, { enabled: true }, dev.actor);
  store.updateWorkItemAccount(sessionItem.id, 'acct_codex_1', true, dev.actor);
  const events = store.listWorkItemEvents(sessionItem.id);
  const mobileEvents = events.filter(e => e.type === 'work_item.updated' && e.payload?.actor === dev.actor);
  assert.ok(mobileEvents.length >= 2, 'collaboration and account events should preserve mobile actor');
  for (const ev of mobileEvents) {
    const parsed = TaskEventSchema.parse(ev);
    assert.equal(parsed.type, 'work_item.updated');
    assert.equal(parsed.payload.actor, dev.actor, 'TaskEventSchema must preserve payload.actor');
  }
});

test('P1-1 production pinned-IP transport sends via verified IP, blocks 3xx redirects, and enforces unified deadline across DNS + HTTP', async t => {
  const { default: http } = await import('node:http');
  let mode = 'ok';
  let receivedHost = '';
  let receivedBody = '';
  const targetServer = http.createServer((req, res) => {
    receivedHost = req.headers.host ?? '';
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      if (mode === 'redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:9999/internal' });
        res.end();
        return;
      }
      if (mode === 'hang') {
        // Keep connection open indefinitely without responding
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve));
  const { port } = targetServer.address();
  t.after(() => new Promise(resolve => {
    targetServer.closeAllConnections?.();
    targetServer.close(resolve);
  }));

  const { db } = makeTmpDb(t);
  // No fetchImpl -> exercises real postWithPinnedIp production transport!
  const relay = new PushRelayService({ db, allowLoopbackHttp: true, requestTimeoutMs: 120 });
  t.after(() => relay.stop());
  relay.updateSettings({ provider: 'ntfy', serverUrl: `http://127.0.0.1:${port}`, topic: 'armil-pin' });

  const okRes = await relay.sendTest();
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 200);
  assert.equal(receivedHost, `127.0.0.1:${port}`);
  assert.match(receivedBody, /Push Relay connected/);

  mode = 'redirect';
  const redirRes = await relay.sendTest();
  assert.equal(redirRes.ok, false);
  assert.match(redirRes.error ?? '', /重定向/);

  // Hanging HTTP server is terminated by unified deadline
  mode = 'hang';
  const t0 = Date.now();
  const hangRes = await relay.sendTest();
  assert.equal(hangRes.ok, false);
  assert.match(hangRes.error ?? '', /超时/);
  assert.ok(Date.now() - t0 < 1000, 'hanging HTTP should abort promptly at deadline');

  // Hanging DNS resolution is ALSO terminated by unified deadline and late resolve does not trigger fetch
  let releaseDns;
  let fetchCalledAfterDnsTimeout = 0;
  const dnsRelay = new PushRelayService({
    db,
    requestTimeoutMs: 100,
    resolveHost: () => new Promise(resolve => { releaseDns = resolve; }),
    fetchImpl: async () => {
      fetchCalledAfterDnsTimeout += 1;
      return new Response('ok', { status: 200 });
    },
  });
  t.after(() => dnsRelay.stop());
  dnsRelay.updateSettings({ provider: 'ntfy', serverUrl: 'https://slow-dns.example.com', topic: 'armil-dns' });
  const dnsStart = Date.now();
  const dnsTimeoutRes = await dnsRelay.sendTest();
  assert.equal(dnsTimeoutRes.ok, false);
  assert.match(dnsTimeoutRes.error ?? '', /超时/);
  assert.ok(Date.now() - dnsStart < 800, 'hanging DNS should abort within deadline');
  releaseDns?.([{ address: '93.184.216.34', family: 4 }]);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(fetchCalledAfterDnsTimeout, 0, 'late DNS result must not trigger outbound fetch');
});

test('mobile device switch + collaboration APIs enforce strict contract and push immediate SSE updates', async t => {
  const { dir, db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const ch = tokens.createPairingChallenge();
  const dev = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone 16 Pro', platform: 'ios' });

  const project = { id: 'p-mobile', name: 'Armil', workspaceDir: dir, baseRef: 'main', maxConcurrency: 2, models: {} };
  const sessionItem = store.createWorkItem({
    projectId: project.id,
    title: 'Mobile handoff & collab',
    goal: 'Verify switch and collaboration SSE',
    template: 'session',
    workspaceMode: 'local',
    requestedAgents: { develop: 'local-claude' },
  });
  const rawStage = store.listStageTasks(sessionItem.id)[0];
  const stage = store.claimStage(rawStage.id, 'core-test', 60_000, 'local-claude');

  const listeners = new Set();
  let pendingSwitch;
  const fakeExecutor = {
    dataDir: dir,
    workspaceContextForWorkItem: () => ({ worktree: dir, branch: 'main', baseRef: 'main', mode: 'local' }),
    session: () => ({
      stageId: stage.id,
      attempt: stage.attempts,
      state: 'running',
      permissionMode: 'auto',
      canAccept: false,
      approvals: [],
      pendingInputs: [],
      ...(pendingSwitch ? { pendingSwitch } : {}),
      rounds: [{ number: 1, inputs: [{ seq: 1, text: 'Run task', at: '2026-12-08T00:00:00Z', delivered: true }], steps: [], state: 'running' }],
    }),
    isParked: () => false,
    hasLiveCollaborationEnv: () => ({ live: true, hasEnv: true, idle: false }),
    subscribeSession: (_stageId, listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notifySessionChange: () => {
      for (const listener of [...listeners]) listener();
    },
    requestSwitch: (_stage, request) => {
      pendingSwitch = {
        requestId: request.requestId,
        agentId: request.agentId,
        fromAgentId: 'local-claude',
        ...(request.note ? { note: request.note } : {}),
        requestedAt: request.requestedAt,
      };
      return { pending: true };
    },
    cancelSwitch: (_stage, requestId) => {
      if (!pendingSwitch) return false;
      if (requestId && pendingSwitch.requestId !== requestId) throw new Error('交接请求已变化');
      pendingSwitch = undefined;
      return true;
    },
  };

  const { baseUrl, req, server } = await startTestServer(t, {
    store,
    tokens,
    projects: [project],
    ledger,
    sessionStreamThrottleMs: 10,
    cockpit: {
      executor: fakeExecutor,
      projectId: project.id,
      projectIds: [project.id],
      dataDir: dir,
      agents: [
        { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' },
        { id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' },
      ],
    },
  });

  // Subscribe to session SSE stream via workItemId using mobile device token
  const ac = new AbortController();
  t.after(() => {
    ac.abort();
    server.closeAllConnections?.();
  });
  const streamRes = await fetch(`${baseUrl}/api/v1/cockpit/sessions/${sessionItem.id}/stream`, {
    headers: { authorization: `Bearer ${dev.token}` },
    signal: ac.signal,
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const frames = [];
  const nextFrame = async (predicate, label) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const idx = frames.findIndex(predicate);
      if (idx >= 0) return frames.splice(idx, 1)[0];
      const readRes = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for SSE frame: ${label}`)), Math.max(50, deadline - Date.now()))),
      ]);
      if (readRes.done) throw new Error(`SSE stream closed while waiting for: ${label}`);
      sseBuffer += decoder.decode(readRes.value, { stream: true });
      for (;;) {
        const sep = sseBuffer.indexOf('\n\n');
        if (sep < 0) break;
        const block = sseBuffer.slice(0, sep);
        sseBuffer = sseBuffer.slice(sep + 2);
        let event = 'message';
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          frames.push({ event, data: JSON.parse(dataLines.join('\n')) });
        }
      }
    }
    throw new Error(`Timed out waiting for SSE frame: ${label}`);
  };

  // Initial snapshot arrives without pendingSwitch or collaboration
  const initial = await nextFrame(f => f.event === 'session.snapshot', 'initial snapshot');
  assert.equal(initial.data.item.session.pendingSwitch, undefined);
  assert.equal(initial.data.item.session.collaboration, undefined);

  // Strict schema rejects unknown keys on /switch and /collaboration
  const badSwitch = await req('POST', `/api/v1/stages/${stage.id}/switch?attempt=${stage.attempts}`, {
    token: dev.token,
    body: { requestId: randomUUID(), agentId: 'local-codex', permissionMode: 'auto' },
  });
  assert.equal(badSwitch.status, 400);
  const badCollab = await req('PATCH', `/api/v1/stages/${stage.id}/collaboration`, {
    token: dev.token,
    body: { collaborationEnabled: true },
  });
  assert.equal(badCollab.status, 400);

  // Queue handoff switch via mobile token -> immediate SSE snapshot carries session.pendingSwitch
  const switchRequestId = randomUUID();
  const switchRes = await req('POST', `/api/v1/stages/${stage.id}/switch?attempt=${stage.attempts}`, {
    token: dev.token,
    body: { requestId: switchRequestId, agentId: 'local-codex', note: '请 Codex 接手排查' },
  });
  assert.equal(switchRes.status, 202);
  assert.deepEqual(switchRes.json, { accepted: true, pending: true });
  const queuedFrame = await nextFrame(
    f => f.event === 'session.snapshot' && f.data.item?.session?.pendingSwitch?.requestId === switchRequestId,
    'queued pendingSwitch snapshot',
  );
  assert.equal(queuedFrame.data.item.session.pendingSwitch.agentId, 'local-codex');
  assert.equal(queuedFrame.data.item.session.pendingSwitch.fromAgentId, 'local-claude');
  assert.equal(queuedFrame.data.item.session.pendingSwitch.note, '请 Codex 接手排查');

  // Cancel queued switch via mobile token -> immediate SSE snapshot clears pendingSwitch
  const cancelRes = await req('DELETE', `/api/v1/stages/${stage.id}/switch?attempt=${stage.attempts}&requestId=${switchRequestId}`, {
    token: dev.token,
  });
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(cancelRes.json, { cancelled: true });
  const clearedFrame = await nextFrame(
    f => f.event === 'session.snapshot' && f.data.item?.session?.pendingSwitch === undefined,
    'cleared pendingSwitch snapshot',
  );
  assert.equal(clearedFrame.data.item.session.pendingSwitch, undefined);

  // Toggle collaboration on/off via mobile token -> returns nested { collaboration: { policy: { enabled } } } & pushes SSE
  const collabOn = await req('PATCH', `/api/v1/stages/${stage.id}/collaboration`, {
    token: dev.token,
    body: { enabled: true },
  });
  assert.equal(collabOn.status, 200);
  assert.equal(collabOn.json.collaboration?.policy?.enabled, true);
  const collabOnFrame = await nextFrame(
    f => (f.event === 'session.patch' && f.data.collaboration?.policy?.enabled === true)
      || (f.event === 'session.snapshot' && f.data.item?.session?.collaboration?.policy?.enabled === true),
    'collaboration enabled SSE push',
  );
  assert.ok(collabOnFrame);

  const collabOff = await req('PATCH', `/api/v1/stages/${stage.id}/collaboration`, {
    token: dev.token,
    body: { enabled: false },
  });
  assert.equal(collabOff.status, 200);
  assert.equal(collabOff.json.collaboration?.policy?.enabled, false);
  const collabOffFrame = await nextFrame(
    f => (f.event === 'session.patch' && f.data.collaboration?.policy?.enabled === false)
      || (f.event === 'session.snapshot' && f.data.item?.session?.collaboration?.policy?.enabled === false),
    'collaboration disabled SSE push',
  );
  assert.ok(collabOffFrame);
  ac.abort();
});

test('mobile device token supports V3 collaboration routes, versioned control, child supplement, and preserves DESKTOP_ONLY account boundary', async t => {
  const { dir, db } = makeTmpDb(t);
  const store = new TaskStore(db);
  const ledger = new UsageLedger(db);
  const tokens = new AdminTokenStore(db);
  const ch = tokens.createPairingChallenge();
  const dev = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone 16 Pro', platform: 'ios' });
  const mobileActor = dev.actor;

  const project = { id: 'p-mobile-v3', name: 'Armil', workspaceDir: dir, baseRef: 'main', maxConcurrency: 2, models: {} };
  const sessionItem = store.createWorkItem({
    projectId: project.id,
    title: 'Mobile V3 Collab',
    goal: '排查边界并核对状态',
    template: 'session',
    workspaceMode: 'local',
    requestedAgents: { develop: 'local-claude' },
    collaboration: { enabled: true, version: 3, revision: 1, processEnabled: true, confirmation: 'always' },
  });
  const rawStage = store.listStageTasks(sessionItem.id)[0];
  const stage = store.claimStage(rawStage.id, 'core-test', 60_000, 'local-claude');

  const routes = [
    { id: 'local-codex|official', agentId: 'local-codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-5', accountId: 'acc-1', accountLabel: '开发主号', routeLabel: 'OpenAI 官方', channel: 'native' },
    { id: 'local-claude|official', agentId: 'local-claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'claude-sonnet-4', accountId: 'acc-2', accountLabel: '工作账号', routeLabel: 'Anthropic 官方', channel: 'native' },
  ];
  const sentInputs = [];
  const fakeExecutor = {
    dataDir: dir,
    setDelegationHooks: () => {},
    workspaceContextForWorkItem: () => ({ worktree: dir, branch: 'main', baseRef: 'main', mode: 'local' }),
    captureWorktreeTree: () => 'tree-v1',
    diffWorktreeTrees: () => [],
    diffWorktreeTreesStrict: () => [],
    liveState: async () => ({ available: true }),
    ensureStopped: async () => {},
    delegationStopConfirmed: () => true,
    sendInput: async (targetStage, text, actor, _atts, _skills, clientMessageId) => {
      sentInputs.push({ stageId: targetStage.id, text, actor, clientMessageId });
      return sentInputs.length;
    },
    collaborationRoutes: a => routes.filter(r => r.agentId === a.id),
    processSettings: () => ({ delegationLongRunRemindMinutes: 30 }),
    session: targetStage => ({
      stageId: targetStage.id,
      attempt: targetStage.attempts,
      state: 'running',
      permissionMode: 'auto',
      canAccept: false,
      approvals: [],
      pendingInputs: [],
      rounds: [{ number: 1, inputs: [{ seq: 1, text: 'Run task', at: '2026-12-14T00:00:00Z', delivered: true }], steps: [], state: 'running' }],
    }),
    isParked: () => false,
    hasLiveCollaborationEnv: () => ({ live: true, hasEnv: true, idle: false }),
    subscribeSession: () => () => {},
    notifySessionChange: () => {},
  };

  const agents = [
    { id: 'local-claude', role: 'Claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' },
    { id: 'local-codex', role: 'Codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' },
  ];
  const delegationCoordinator = createCockpitDelegationCoordinator({
    store,
    executor: fakeExecutor,
    agents,
    resolveAgentProjectIds: () => [project.id],
    dataDir: dir,
  });
  t.after(() => delegationCoordinator.stop());

  const { req } = await startTestServer(t, {
    store,
    tokens,
    projects: [project],
    ledger,
    liveInput: fakeExecutor,
    cockpit: {
      executor: fakeExecutor,
      delegationCoordinator,
      projectId: project.id,
      projectIds: [project.id],
      dataDir: dir,
      agents,
    },
  });

  // 1. Health reports collaborationV3 capability
  const health = await req('GET', '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.capabilities?.collaborationV3, true);

  // 2. Mobile token can read sanitized collaboration routes, while engine account CRUD stays 403 DESKTOP_ONLY
  const routesRes = await req('GET', `/api/v1/collaboration/routes?stageId=${stage.id}`, { token: dev.token });
  assert.equal(routesRes.status, 200, routesRes.text);
  const parsedRoutes = CollaborationRoutesResponseSchema.parse(routesRes.json);
  assert.equal(parsedRoutes.routes.length, 2);
  const blockedAcct = await req('POST', '/api/v1/cockpit/engines/codex/accounts', {
    token: dev.token,
    body: { label: 'evil', authMode: 'api-key', apiKey: 'sk-test' },
  });
  assert.equal(blockedAcct.status, 403);
  assert.equal(blockedAcct.json?.code, 'DESKTOP_ONLY');

  // 3. Mobile V3 collaboration PATCH requires version: 3 + current revision; legacy patch rejected with 409
  const legacyPatch = await req('PATCH', `/api/v1/stages/${stage.id}/collaboration`, {
    token: dev.token,
    body: { enabled: false },
  });
  assert.equal(legacyPatch.status, 409);
  const v3Patch = await req('PATCH', `/api/v1/stages/${stage.id}/collaboration`, {
    token: dev.token,
    body: { version: 3, revision: 1, processEnabled: true, confirmation: 'always', maxRecoveries: 2 },
  });
  assert.equal(v3Patch.status, 200, v3Patch.text);
  assert.equal(v3Patch.json.collaboration.policy.revision, 2);

  // 4. Create a pending V3 delegation -> legacy /cancel returns 409; mobile /control approve succeeds & audits mobile:<deviceId>
  const { collabDir, nonce } = delegationCoordinator.attachParentSession(sessionItem.id, stage.id, 1);
  const ipc = { dir: collabDir, nonce, stageId: stage.id, timeoutMs: 2000, pollMs: 5 };
  delegationCoordinator.beginUserChain(sessionItem.id, '排查边界并核对状态');
  const created = await sendFileBoxRequest(ipc, 'delegate', { to: 'local-codex', intent: '验证', task: '独立检查边界' });
  assert.equal(created.ok, true, created.error);
  const d0 = store.getDelegation(created.data.delegationId);
  assert.equal(d0.status, 'waiting_approval');
  assert.equal(d0.startApprovalStatus, 'pending');

  const legacyCancel = await req('POST', `/api/v1/delegations/${d0.id}/cancel`, { token: dev.token, body: {} });
  assert.equal(legacyCancel.status, 409);

  const approveRes = await req('POST', `/api/v1/delegations/${d0.id}/control`, {
    token: dev.token,
    body: { requestId: `m-approve-${d0.id}`, revision: d0.task.revision, runNo: d0.task.runNo, attemptNo: d0.task.attemptNo, action: 'approve' },
  });
  assert.equal(approveRes.status, 200, approveRes.text);
  const d1 = approveRes.json.delegation;
  assert.equal(d1.status, 'running');
  store.claimStage(d1.childStageId, 'core-test', 60_000, 'local-codex');

  // 5. Mobile takeover + stale revision 409 + versioned child supplement
  const takeoverRes = await req('POST', `/api/v1/delegations/${d1.id}/control`, {
    token: dev.token,
    body: { requestId: `m-takeover-${d1.id}`, revision: d1.task.revision, runNo: d1.task.runNo, attemptNo: d1.task.attemptNo, action: 'takeover' },
  });
  assert.equal(takeoverRes.status, 200, takeoverRes.text);
  const d2 = takeoverRes.json.delegation;
  assert.equal(d2.task.owner, 'user');

  const staleControl = await req('POST', `/api/v1/delegations/${d1.id}/control`, {
    token: dev.token,
    body: { requestId: `m-stale-${d1.id}`, revision: d1.task.revision, runNo: d1.task.runNo, attemptNo: d1.task.attemptNo, action: 'stop-relay' },
  });
  assert.equal(staleControl.status, 409);

  const unversionedInput = await req('POST', `/api/v1/stages/${d2.childStageId}/input`, {
    token: dev.token,
    body: { body: '缺少版本号的补充' },
  });
  assert.equal(unversionedInput.status, 409);

  const versionedInput = await req('POST', `/api/v1/stages/${d2.childStageId}/input`, {
    token: dev.token,
    body: {
      body: '请补充边界回归检查',
      clientMessageId: 'mob-msg-1',
      delegation: { revision: d2.task.revision, runNo: d2.task.runNo, attemptNo: d2.task.attemptNo },
    },
  });
  assert.equal(versionedInput.status, 202, versionedInput.text);
  assert.equal(sentInputs.at(-1)?.actor, mobileActor);

  // 6. Detail response validates against schema and preserves mobile:<deviceId> actor audit trail + chainSummary
  const detailRes = await req('GET', `/api/v1/delegations/${d2.id}`, { token: dev.token });
  assert.equal(detailRes.status, 200, detailRes.text);
  const detail = DelegationDetailResponseSchema.parse(detailRes.json);
  assert.ok(detail.controls?.some(c => c.actor === mobileActor && c.command.action === 'approve'));
  assert.ok(detail.controls?.some(c => c.actor === mobileActor && c.command.action === 'takeover'));
  assert.equal(detail.chainSummary?.chainId, d2.chainId);

  // 7. Mobile cancel closes the running task cleanly
  const latest = store.getDelegation(d2.id);
  const cancelRes = await req('POST', `/api/v1/delegations/${d2.id}/control`, {
    token: dev.token,
    body: { requestId: `m-cancel-${d2.id}`, revision: latest.task.revision, runNo: latest.task.runNo, attemptNo: latest.task.attemptNo, action: 'cancel', reason: '手机端终止' },
  });
  assert.equal(cancelRes.status, 200, cancelRes.text);
  assert.equal(cancelRes.json.delegation.status, 'cancelled');
});
