import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';
import { CliUpdateManager } from '../src/task-center/cli-updater.ts';
import { CliInstallManager } from '../src/task-center/cli-installer.ts';
import { EngineLifecycleCoordinator } from '../src/task-center/engine-lifecycle-coordinator.ts';
import { AccountAuthManager } from '../src/task-center/account-auth.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { handleCockpitEnginesRoute } from '../src/task-center/cockpit-engines-routes.ts';
import { buildProbeEnv } from '../src/task-center/probe-env.ts';
import { readCodexBinaryVersionAsync } from '../src/task-center/codex-bin.ts';

import { EnginesStore } from '../desktop/src/ui/engines-store.ts';
import { EnginesSync } from '../desktop/src/ui/engines-sync.ts';
import { EnginesAccountsController } from '../desktop/src/ui/engines-accounts-controller.ts';

function invokeRoute(ctx, method, path, body = undefined) {
  let status = 0;
  let payload = undefined;
  const routeCtx = {
    ...ctx,
    readJsonBody: async () => body ?? {},
    send: (_res, code, data) => {
      status = code;
      payload = data;
    },
  };
  return handleCockpitEnginesRoute({}, {}, path, method, routeCtx).then(handled => ({
    handled,
    status,
    body: payload,
  }));
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function subscribeStoreEvents(store, handler) {
  let cursor = store.latestEventSeq();
  return store.onEvents(() => {
    const rows = store.listEventsAfter(cursor);
    for (const ev of rows) {
      cursor = Math.max(cursor, ev.seq);
      handler(ev);
    }
  });
}

test('Invariant 1: Backend CQRS read-only & check-updates produce zero DB writes and zero SSE events even with failing/unversioned binaries', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-inv1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const hostHome = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(hostHome, { recursive: true });

  const probeLog = join(root, 'probe.log');
  // Working enabled binary
  writeExecutable(join(binDir, 'claude'), '#!/bin/sh\necho "2.1.100 (Claude Code)"\n');
  // Failing disabled binaries (mirrors real-world omp exit 127 & hermes failing --version)
  writeExecutable(join(binDir, 'omp'), `#!/bin/sh\necho "omp" >> "${probeLog}"\nexit 127\n`);
  writeExecutable(join(binDir, 'hermes'), `#!/bin/sh\necho "hermes" >> "${probeLog}"\necho "no semver here"\nexit 1\n`);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir, store });
  const cliScanner = new CliScanner({
    env: { PATH: binDir, HOME: hostHome },
    platform: 'linux',
    includeMacAppBundles: false,
    agyAuth: {
      readMetadataFingerprint: async () => '-',
      readActiveAuth: async () => ({ source: 'none', metadataFingerprint: '-' }),
    },
  });
  const cliUpdater = new CliUpdateManager({
    fetchFn: async () => new Response(JSON.stringify({ version: '2.1.105' }), { status: 200 }),
  });
  const cliInstaller = new CliInstallManager({ dataDir, env: { PATH: binDir, HOME: hostHome } });
  const authManager = new AccountAuthManager({ dataDir, registry: engineAccounts, env: { PATH: binDir, HOME: hostHome } });
  t.after(() => authManager.stop());
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });

  const coordinator = new EngineLifecycleCoordinator({
    engineAccounts,
    cliScanner,
    cliUpdater,
    cliInstaller,
    store,
    backgroundUpdateIntervalMs: 0,
    warmUpdatesOnStart: false,
  });
  t.after(() => coordinator.stop());

  const ctx = {
    dataDir,
    store,
    engineAccounts,
    cliScanner,
    cliUpdater,
    cliInstaller,
    engineCoordinator: coordinator,
    authManager,
    accountPool,
  };

  // Explicit initial scan registers installed presets; disable omp & hermes explicitly
  const scanRes = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/scan', { engines: ['claude-code', 'omp', 'hermes'] });
  assert.equal(scanRes.status, 200);
  const p1 = await invokeRoute(ctx, 'PATCH', '/api/v1/cockpit/engines/omp', { enabled: false });
  assert.equal(p1.status, 200);
  const p2 = await invokeRoute(ctx, 'PATCH', '/api/v1/cockpit/engines/hermes', { enabled: false });
  assert.equal(p2.status, 200);

  const seqBefore = store.latestEventSeq();
  const updatedAtBefore = db.prepare('SELECT engine, updated_at FROM local_engines ORDER BY engine').all();
  const probeLinesBefore = readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean).length;

  // Repeated GET /engines, GET /catalog, POST /check-updates (both force:false & force:true)
  for (let i = 0; i < 3; i++) {
    const g = await invokeRoute(ctx, 'GET', '/api/v1/cockpit/engines');
    assert.equal(g.status, 200);
    assert.equal(g.body.asOfSeq, seqBefore);
    const c = await invokeRoute(ctx, 'GET', '/api/v1/cockpit/catalog');
    assert.equal(c.status, 200);
    const u1 = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/check-updates', { force: false });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.asOfSeq, seqBefore);
    assert.ok(u1.body.checkedAt, 'check-updates returns checkedAt');
    const u2 = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/check-updates', { force: true });
    assert.equal(u2.status, 200);
    assert.equal(u2.body.asOfSeq, seqBefore);
  }

  assert.equal(store.latestEventSeq(), seqBefore, 'read-only GETs and POST check-updates must emit 0 SSE events');
  const updatedAtAfter = db.prepare('SELECT engine, updated_at FROM local_engines ORDER BY engine').all();
  assert.deepEqual(updatedAtAfter, updatedAtBefore, 'read-only GETs and POST check-updates must perform 0 DB writes');

  // Failing disabled binaries must NOT be re-probed during check-updates
  const probeLinesAfter = readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(probeLinesAfter, probeLinesBefore, 'disabled failing binaries must not be re-probed by check-updates');
});

test('Invariant 2: Registry syncScanResults is idempotent, coalesces events, protects cooling/auth_expired, and commits atomically', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-inv2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, dataDir, store });

  const sseEvents = [];
  const unsub = subscribeStoreEvents(store, ev => sseEvents.push(ev));
  t.after(() => unsub());

  const scanEntries = [
    {
      engine: 'claude-code',
      installed: true,
      selectedPath: '/usr/local/bin/claude',
      version: '2.1.100',
      versionProbe: 'ok',
      candidates: [{ path: '/usr/local/bin/claude', version: '2.1.100', versionProbe: 'ok', source: 'path' }],
      scannedAt: '2026-12-16T10:00:00Z',
    },
    {
      engine: 'codex',
      installed: true,
      selectedPath: '/usr/local/bin/codex',
      version: '0.178.0',
      versionProbe: 'ok',
      candidates: [{ path: '/usr/local/bin/codex', version: '0.178.0', versionProbe: 'ok', source: 'path' }],
      scannedAt: '2026-12-16T10:00:00Z',
    },
    {
      engine: 'agy',
      installed: true,
      selectedPath: '/usr/local/bin/agy',
      version: '1.5.21',
      versionProbe: 'ok',
      candidates: [{ path: '/usr/local/bin/agy', version: '1.5.21', versionProbe: 'ok', source: 'path' }],
      scannedAt: '2026-12-16T10:00:00Z',
    },
  ];

  // First scan of 3 engines: at most 1 engines event + 1 accounts event (NOT 6!)
  sseEvents.length = 0;
  const r1 = registry.syncScanResults(scanEntries);
  assert.equal(r1.changedEngines.length, 3);
  const engEvents1 = sseEvents.filter(e => e.type === 'cockpit.engines.updated');
  const acctEvents1 = sseEvents.filter(e => e.type === 'cockpit.accounts.updated');
  assert.ok(engEvents1.length <= 1, `expected <= 1 engines event, got ${engEvents1.length}`);
  assert.ok(acctEvents1.length <= 1, `expected <= 1 accounts event, got ${acctEvents1.length}`);

  // Second identical scan (even with newer scannedAt): 0 DB writes, 0 SSE events!
  sseEvents.length = 0;
  const seqBeforeSecond = store.latestEventSeq();
  const updatedBefore = db.prepare('SELECT engine, updated_at FROM local_engines ORDER BY engine').all();
  const r2 = registry.syncScanResults(scanEntries.map(e => ({ ...e, scannedAt: '2026-12-16T10:05:00Z' })));
  assert.equal(r2.changedEngines.length, 0);
  assert.equal(r2.changedAccountIds.length, 0);
  assert.equal(store.latestEventSeq(), seqBeforeSecond, 'idempotent scan must emit 0 events');
  assert.equal(sseEvents.length, 0, 'idempotent scan must not notify SSE listeners');
  assert.deepEqual(
    db.prepare('SELECT engine, updated_at FROM local_engines ORDER BY engine').all(),
    updatedBefore,
    'idempotent scan must not rewrite updated_at',
  );

  // Runtime-owned cooling / auth_expired must NEVER be overwritten by scan ready OR unauthenticated
  const claudeHost = registry.ensureHostDefaultAccount('claude-code', { status: 'ready' });
  const codexHost = registry.ensureHostDefaultAccount('codex', { status: 'ready' });
  registry.markAccountCooling(claudeHost.id, new Date(Date.now() + 600_000).toISOString(), '429 rate limit');
  registry.markAccountAuthExpired(codexHost.id, 'token revoked');

  registry.ensureHostDefaultAccount('claude-code', { status: 'unauthenticated' });
  registry.ensureHostDefaultAccount('codex', { status: 'unauthenticated' });
  registry.ensureHostDefaultAccount('claude-code', { status: 'ready' });
  registry.ensureHostDefaultAccount('codex', { status: 'ready' });

  assert.equal(registry.getAccount(claudeHost.id)?.status, 'cooling', 'scan must not overwrite cooling');
  assert.equal(registry.getAccount(codexHost.id)?.status, 'auth_expired', 'scan must not overwrite auth_expired');

  // Transaction atomicity: thrown error inside runInTransaction rolls back BOTH state and event
  sseEvents.length = 0;
  const seqBeforeRollback = store.latestEventSeq();
  assert.throws(() => {
    store.runInTransaction(() => {
      registry.updateEngine('claude-code', { enabled: false });
      throw new Error('simulated crash mid-transaction');
    });
  }, /simulated crash/);
  assert.equal(registry.getEngine('claude-code')?.enabled, true, 'engine state must roll back');
  assert.equal(store.latestEventSeq(), seqBeforeRollback, 'event insert must roll back with state');
  assert.equal(sseEvents.length, 0, 'rolled-back transaction must not broadcast SSE');
});

test('Invariant 3: ProbeEnv unifies PATH (~/.bun/bin), ProbeService caches by binary fingerprint, single-flights, and backs off failures', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-inv3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostHome = join(root, 'home');
  const bunBin = join(hostHome, '.bun', 'bin');
  const localBin = join(hostHome, '.local', 'bin');
  mkdirSync(bunBin, { recursive: true });
  mkdirSync(localBin, { recursive: true });

  // Fake bun runtime in ~/.bun/bin + omp using `#!/usr/bin/env bun`
  writeExecutable(join(bunBin, 'bun'), '#!/bin/sh\necho "omp 0.9.4"\n');
  writeExecutable(join(localBin, 'omp'), '#!/usr/bin/env bun\nconsole.log("0.9.4");\n');

  // With minimal PATH (like launchd without ~/.bun/bin), ProbeEnv must still resolve bun!
  const probeEnv = buildProbeEnv({ PATH: '/usr/bin:/bin', HOME: hostHome }, 'linux');
  assert.ok(probeEnv.PATH.includes(bunBin), 'buildProbeEnv must include ~/.bun/bin in PATH');

  const scanner = new CliScanner({
    env: { PATH: '/usr/bin:/bin', HOME: hostHome },
    platform: 'linux',
    includeMacAppBundles: false,
    cacheTtlMs: 1, // tiny TTL so we specifically prove fingerprint cache avoids re-spawning!
  });

  const ompRes = await scanner.scanOne('omp', { force: true });
  assert.equal(ompRes.installed, true);
  assert.equal(ompRes.version, '0.9.4', 'omp with #!/usr/bin/env bun must succeed under minimal launchd PATH');
  assert.equal(ompRes.versionProbe, 'ok');

  // Fingerprint caching + single-flight proof
  const countFile = join(root, 'spawn-count.txt');
  const claudePath = join(localBin, 'claude');
  writeExecutable(
    claudePath,
    `#!/bin/sh\nprintf "1\\n" >> "${countFile}"\nsleep 0.05\necho "2.1.100"\n`,
  );

  // 3 concurrent scanOne calls -> 1 single-flight spawn
  const [c1, c2, c3] = await Promise.all([
    scanner.scanOne('claude-code'),
    scanner.scanOne('claude-code'),
    scanner.scanOne('claude-code'),
  ]);
  assert.equal(c1.version, '2.1.100');
  assert.equal(c2.version, '2.1.100');
  assert.equal(c3.version, '2.1.100');
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1, 'concurrent scans must single-flight into 1 spawn');

  // Wait past 1ms TTL; unchanged binary fingerprint -> STILL 1 spawn!
  await delay(10);
  const c4 = await scanner.scanOne('claude-code');
  assert.equal(c4.version, '2.1.100');
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1, 'unchanged binary fingerprint must not re-spawn --version');

  // Update binary file (new mtime/size) -> fingerprint changes -> re-probes and detects v2.1.200
  await delay(20);
  writeExecutable(
    claudePath,
    `#!/bin/sh\nprintf "1\\n" >> "${countFile}"\necho "2.1.200 (upgraded)"\n`,
  );
  const c5 = await scanner.scanOne('claude-code', { force: true });
  assert.equal(c5.version, '2.1.200');
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 2, 'changed binary fingerprint must trigger fresh probe');

  // Failed probe negative backoff
  const failCountFile = join(root, 'fail-count.txt');
  writeExecutable(
    join(localBin, 'hermes'),
    `#!/bin/sh\nprintf "1\\n" >> "${failCountFile}"\nexit 1\n`,
  );
  const f1 = await scanner.scanOne('hermes');
  assert.equal(f1.versionProbe, 'failed');
  assert.equal(readFileSync(failCountFile, 'utf8').trim().split('\n').length, 1);
  await delay(10);
  const f2 = await scanner.scanOne('hermes');
  assert.equal(f2.versionProbe, 'failed');
  assert.equal(readFileSync(failCountFile, 'utf8').trim().split('\n').length, 1, 'failed probe must honor negative backoff instead of re-spawning');
});

test('Invariant 4: RemoteVersionCache single-flights remote fetches and projectCached computes local upgrade plan live', async () => {
  let fetchCalls = 0;
  const manager = new CliUpdateManager({
    fetchFn: async () => {
      fetchCalls++;
      await delay(20);
      return new Response(JSON.stringify({ version: '0.180.0' }), { status: 200 });
    },
    cacheTtlMs: 15 * 60_000,
  });
  const targetAppBundle = {
    engine: 'codex',
    installed: true,
    installedVersion: '0.178.0',
    selectedPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    realPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  };

  // 3 concurrent checkOne calls -> 1 remote HTTP fetch
  const [u1, u2, u3] = await Promise.all([
    manager.checkOne(targetAppBundle),
    manager.checkOne(targetAppBundle),
    manager.checkOne(targetAppBundle),
  ]);
  assert.equal(fetchCalls, 1, 'concurrent remote version fetches must single-flight');
  assert.equal(u1.status, 'update-available');
  assert.equal(u1.canUpgradeInApp, false, 'app-bundle cannot upgrade in-app');
  assert.equal(u2.latestVersion, '0.180.0');
  assert.equal(u3.latestVersion, '0.180.0');

  // Switch local install origin to npm: projectCached reflects canUpgradeInApp=true IMMEDIATELY with 0 extra fetches!
  const projectedNpm = manager.projectCached({
    engine: 'codex',
    installed: true,
    installedVersion: '0.178.0',
    selectedPath: '/usr/local/bin/codex',
    realPath: '/usr/local/lib/node_modules/@openai/codex/bin/codex',
  });
  assert.ok(projectedNpm);
  assert.equal(projectedNpm.status, 'update-available');
  assert.equal(projectedNpm.installOrigin, 'npm');
  assert.equal(projectedNpm.canUpgradeInApp, true, 'switching local channel must take effect immediately without 15m stale cache');
  assert.equal(fetchCalls, 1, 'projectCached must use cached remote fact without extra network fetch');
});

test('Invariant 5: EngineLifecycleCoordinator cold start skips disabled engines and background refresh emits updates_checked only on transition', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-inv5-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const hostHome = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(hostHome, { recursive: true });

  const disabledProbeLog = join(root, 'disabled.log');
  writeExecutable(join(binDir, 'claude'), '#!/bin/sh\necho "2.1.100"\n');
  writeExecutable(join(binDir, 'omp'), `#!/bin/sh\necho "probed" >> "${disabledProbeLog}"\necho "0.1.0"\n`);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, dataDir, store });
  // Pre-register claude-code (enabled) and omp (disabled)
  registry.ensurePresetEngine('claude-code', { enabled: true });
  registry.ensurePresetEngine('omp', { enabled: false });
  // Mark claude as scanned once so cold start knows registry is initialized
  registry.recordScanResult('claude-code', {
    installed: true,
    selectedPath: join(binDir, 'claude'),
    version: '2.1.100',
    scannedAt: '2026-12-16T09:00:00Z',
  });

  let remoteVersion = '2.1.100';
  let fakeNow = Date.parse('2026-12-16T10:00:00Z');
  const scanner = new CliScanner({
    env: { PATH: binDir, HOME: hostHome },
    platform: 'linux',
    includeMacAppBundles: false,
  });
  const updater = new CliUpdateManager({
    fetchFn: async () => new Response(JSON.stringify({ version: remoteVersion }), { status: 200 }),
    cacheTtlMs: 60_000,
    now: () => fakeNow,
  });
  const installer = new CliInstallManager({ dataDir, env: { PATH: binDir, HOME: hostHome } });
  const coordinator = new EngineLifecycleCoordinator({
    engineAccounts: registry,
    cliScanner: scanner,
    cliUpdater: updater,
    cliInstaller: installer,
    store,
    backgroundUpdateIntervalMs: 0,
    warmUpdatesOnStart: false,
  });
  t.after(() => coordinator.stop());

  // Cold start skips disabled omp
  await coordinator.start({ autoToggleIfUnconfigured: true });
  let disabledProbed = false;
  try { disabledProbed = readFileSync(disabledProbeLog, 'utf8').trim().length > 0; } catch { disabledProbed = false; }
  assert.equal(disabledProbed, false, 'cold start scan must skip disabled (enabled=0) engines');

  // Background refresh #1: remote == installed (up-to-date) -> 0 events
  const events = [];
  const unsub = subscribeStoreEvents(store, ev => events.push(ev));
  t.after(() => unsub());

  await coordinator.refreshRemoteUpdatesBackground();
  assert.equal(events.length, 0, 'steady up-to-date refresh must emit 0 SSE events');

  // Background refresh #2: TTL expires and remote advances to 2.1.120 -> exactly 1 coalesced updates_checked event!
  fakeNow += 120_000;
  remoteVersion = '2.1.120';
  await coordinator.refreshRemoteUpdatesBackground();
  assert.equal(events.length, 1, 'transition to update-available must emit exactly 1 SSE event');
  assert.equal(events[0].type, 'cockpit.engines.updated');
  assert.equal(events[0].payload.action, 'updates_checked');
  assert.deepEqual(events[0].payload.engines, ['claude-code']);

  // Background refresh #3: TTL expires again, still 2.1.120 (no transition) -> 0 events!
  fakeNow += 120_000;
  events.length = 0;
  await coordinator.refreshRemoteUpdatesBackground();
  assert.equal(events.length, 0, 'repeated steady update-available refresh must emit 0 SSE events');
});

test('Invariant 6: EnginesStore enforces monotonic asOfSeq, preserves dirty drafts with conflict signal, and protects against stale checkUpdates', () => {
  const store = new EnginesStore();
  const makeEng = (overrides = {}) => ({
    engine: 'claude-code',
    kind: 'native',
    displayName: 'Claude Code',
    shortName: 'Claude',
    iconKey: 'claude',
    protocol: 'claude-stream',
    category: 'native',
    safetyTier: 'L1-sandbox',
    enabled: true,
    installed: true,
    version: '2.1.100',
    rotationEnabled: false,
    rotationStrategy: 'priority',
    candidates: [],
    installHint: { command: 'npm i -g @anthropic-ai/claude-code', docsUrl: '', note: '' },
    poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
    accounts: [],
    ...overrides,
  });

  // Initial projection at seq 10
  assert.equal(store.applyEnginesProjection([makeEng({ customCommand: ['/usr/bin/claude'] })], { asOfSeq: 10 }), true);
  assert.equal(store.asOfSeq, 10);
  assert.equal(store.getDraft('claude-code').commandValue, '/usr/bin/claude');

  // Stale projection at seq 8 is rejected
  assert.equal(store.applyEnginesProjection([makeEng({ enabled: false })], { asOfSeq: 8 }), false);
  assert.equal(store.engines[0].enabled, true, 'stale asOfSeq must not overwrite newer projection');

  // User starts editing command draft -> dirty
  store.setCommandDraft('claude-code', '/custom/my-claude --flag');
  assert.equal(store.getDraft('claude-code').dirtyCommand, true);
  assert.equal(store.getDraft('claude-code').externalConflict, false);

  // Background SSE at seq 11 updates something else -> dirty draft preserved, no conflict
  store.applyEnginesProjection([makeEng({ customCommand: ['/usr/bin/claude'], version: '2.1.101' })], { asOfSeq: 11 });
  assert.equal(store.getDraft('claude-code').commandValue, '/custom/my-claude --flag');
  assert.equal(store.getDraft('claude-code').externalConflict, false);

  // Background SSE at seq 12 changes customCommand externally -> dirty draft STILL preserved, externalConflict=true
  store.applyEnginesProjection([makeEng({ customCommand: ['/opt/other/claude'] })], { asOfSeq: 12 });
  assert.equal(store.getDraft('claude-code').commandValue, '/custom/my-claude --flag', 'dirty draft must never be silently clobbered');
  assert.equal(store.getDraft('claude-code').externalConflict, true, 'external drift on dirty field must set conflict flag');

  // User clicks "载入最新"
  store.resetDraftToServer('claude-code');
  assert.equal(store.getDraft('claude-code').commandValue, '/opt/other/claude');
  assert.equal(store.getDraft('claude-code').dirtyCommand, false);
  assert.equal(store.getDraft('claude-code').externalConflict, false);

  // User toggles engine disabled at seq 15, then a slow check-updates response from seq 12 returns
  store.applyEnginesProjection([makeEng({ enabled: false, version: '2.1.101' })], { asOfSeq: 15 });
  const staleUpdateInfo = {
    engine: 'claude-code',
    status: 'update-available',
    installedVersion: '2.1.101',
    latestVersion: '2.1.120',
    installOrigin: 'npm',
    canUpgradeInApp: true,
    checkedAt: '2026-12-16T10:15:00Z',
  };
  store.applyUpdatesResult({
    asOfSeq: 12,
    engines: [makeEng({ enabled: true, version: '2.1.101', updateInfo: staleUpdateInfo })],
    updates: [staleUpdateInfo],
  });
  assert.equal(store.engines[0].enabled, false, 'stale checkUpdates response must NOT roll back user mutation');
  assert.equal(store.engines[0].updateInfo?.latestVersion, '2.1.120', 'matching updateInfo still merges safely');

  // Background syncing never marks explicit user commands busy
  store.setSyncing(true);
  assert.equal(store.isCommandBusy('checkUpdates'), false);
  assert.equal(store.isCommandBusy('scan'), false);
});

test('Invariant 7: EnginesSync coalesces bursts, single-flights with trailing rerun, suppresses self-echo, and aborts on deactivate', async () => {
  let active = true;
  let currentSeq = 10;
  let fetches = 0;
  let abortedCount = 0;
  const pendingResolvers = [];

  const sync = new EnginesSync({
    debounceMs: 30,
    isOnline: () => true,
    isActiveView: () => active,
    getCurrentSeq: () => currentSeq,
    fetchSnapshot: (signal) => {
      fetches++;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          abortedCount++;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
        pendingResolvers.push(() => {
          currentSeq = Math.max(currentSeq, 20 + fetches);
          resolve();
        });
      });
    },
  });

  // 1) Self-echo suppression: seq <= currentSeq (10) -> 0 fetches
  assert.equal(sync.notifyEvent({ seq: 9, type: 'cockpit.engines.updated' }), false);
  assert.equal(sync.notifyEvent({ seq: 10, type: 'cockpit.accounts.updated' }), false);
  await delay(50);
  assert.equal(fetches, 0, 'self-echoed events with seq <= asOfSeq must trigger 0 GETs');

  // 2) Burst coalescing: 4 events in 10ms -> 1 GET
  sync.notifyEvent({ seq: 11, type: 'cockpit.engines.updated' });
  sync.notifyEvent({ seq: 12, type: 'cockpit.accounts.updated' });
  sync.notifyEvent({ seq: 13, type: 'cockpit.engines.updated' });
  sync.notifyEvent({ seq: 14, type: 'cockpit.accounts.updated' });
  await delay(50);
  assert.equal(fetches, 1, '4 burst SSE events must coalesce into 1 GET');

  // 3) In-flight event -> 1 trailing GET (never parallel!)
  sync.notifyEvent({ seq: 30, type: 'cockpit.engines.updated' });
  assert.equal(fetches, 1, 'must not start overlapping GET while one is in-flight');
  pendingResolvers.shift()();
  await delay(15);
  assert.equal(fetches, 2, 'in-flight event triggers 1 trailing GET upon completion');
  pendingResolvers.shift()();
  await delay(10);

  // 4) Hidden view suppression: 5 events while hidden -> 0 GETs, stale=true
  active = false;
  for (let s = 40; s < 45; s++) {
    sync.notifyEvent({ seq: s, type: 'cockpit.engines.updated' });
  }
  await delay(50);
  assert.equal(fetches, 2, 'hidden view must make 0 GETs on SSE');
  assert.equal(sync.isStale, true);

  // 5) activate() while visible -> 1 GET; deactivate() mid-flight aborts it!
  active = true;
  const actPromise = sync.activate();
  assert.equal(fetches, 3);
  sync.deactivate();
  await actPromise;
  assert.equal(abortedCount, 1, 'deactivate() must abort in-flight GET');
  assert.equal(sync.isStale, true);
  sync.destroy();
});

test('Invariant 8: End-to-end zero-loop, zero-flicker, draft/focus/IME-safe convergence over real TaskStore + route + DOM', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-inv8-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const hostHome = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(hostHome, { recursive: true });

  writeExecutable(join(binDir, 'claude'), '#!/bin/sh\necho "2.1.100"\n');
  writeExecutable(join(binDir, 'omp'), '#!/bin/sh\nexit 127\n');

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir, store });
  const cliScanner = new CliScanner({
    env: { PATH: binDir, HOME: hostHome },
    platform: 'linux',
    includeMacAppBundles: false,
    agyAuth: {
      readMetadataFingerprint: async () => '-',
      readActiveAuth: async () => ({ source: 'none', metadataFingerprint: '-' }),
    },
  });
  const cliUpdater = new CliUpdateManager({
    fetchFn: async () => new Response(JSON.stringify({ version: '2.1.100' }), { status: 200 }),
  });
  const cliInstaller = new CliInstallManager({ dataDir, env: { PATH: binDir, HOME: hostHome } });
  const authManager = new AccountAuthManager({ dataDir, registry: engineAccounts, env: { PATH: binDir, HOME: hostHome } });
  t.after(() => authManager.stop());
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });
  const coordinator = new EngineLifecycleCoordinator({
    engineAccounts,
    cliScanner,
    cliUpdater,
    cliInstaller,
    store,
    backgroundUpdateIntervalMs: 0,
    warmUpdatesOnStart: false,
  });
  t.after(() => coordinator.stop());

  const routeCtx = {
    dataDir,
    store,
    engineAccounts,
    cliScanner,
    cliUpdater,
    cliInstaller,
    engineCoordinator: coordinator,
    authManager,
    accountPool,
  };

  await invokeRoute(routeCtx, 'POST', '/api/v1/cockpit/engines/scan', { engines: ['claude-code', 'omp'] });
  await invokeRoute(routeCtx, 'PATCH', '/api/v1/cockpit/engines/omp', { enabled: false });

  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHtmlEl = globalThis.HTMLElement;
  const prevInput = globalThis.HTMLInputElement;
  const prevSelect = globalThis.HTMLSelectElement;
  const prevTextarea = globalThis.HTMLTextAreaElement;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLElement = prevHtmlEl;
    globalThis.HTMLInputElement = prevInput;
    globalThis.HTMLSelectElement = prevSelect;
    globalThis.HTMLTextAreaElement = prevTextarea;
  });

  let getEnginesCalls = 0;
  let checkUpdatesCalls = 0;
  const client = {
    baseUrl: 'http://127.0.0.1:7420',
    cockpitEngines: async () => {
      getEnginesCalls++;
      return (await invokeRoute(routeCtx, 'GET', '/api/v1/cockpit/engines')).body;
    },
    cockpitCatalog: async () => (await invokeRoute(routeCtx, 'GET', '/api/v1/cockpit/catalog')).body,
    checkCockpitEngineUpdates: async opts => {
      checkUpdatesCalls++;
      return (await invokeRoute(routeCtx, 'POST', '/api/v1/cockpit/engines/check-updates', opts ?? {})).body;
    },
    updateCockpitEngine: async (eng, patch) => (await invokeRoute(routeCtx, 'PATCH', `/api/v1/cockpit/engines/${encodeURIComponent(eng)}`, patch)).body,
  };

  const host = dom.window.document.getElementById('host');
  const ctrl = new EnginesAccountsController({
    host: () => host,
    client,
    opener: {},
    isOnline: () => true,
    syncDebounceMs: 25,
    onClose: () => {},
    onMutated: () => {},
  });
  t.after(() => ctrl.destroy());

  // Bridge real TaskStore SSE directly into controller
  const unsub = subscribeStoreEvents(store, ev => ctrl.notifyEvent(ev));
  t.after(() => unsub());

  const seqAtOpen = store.latestEventSeq();
  await ctrl.open('claude-code');

  // Observe header slot for ANY flicker on [data-ea-check-updates]
  const headerSlot = host.querySelector('[data-ea-header-slot]');
  let checkBtnMutations = 0;
  const obs = new dom.window.MutationObserver(() => {
    checkBtnMutations++;
  });
  obs.observe(headerSlot, { childList: true, subtree: true, attributes: true, characterData: true });
  t.after(() => obs.disconnect());

  await delay(150);
  assert.equal(checkUpdatesCalls, 0, 'opening Agent Center must make 0 automatic POST check-updates calls');
  assert.equal(getEnginesCalls, 1, 'opening Agent Center must make exactly 1 GET /engines');
  assert.equal(store.latestEventSeq(), seqAtOpen, 'opening Agent Center must generate 0 SSE events');
  assert.equal(checkBtnMutations, 0, 'header check-updates button must have 0 DOM flicker after open');
  assert.equal(host.querySelector('[data-ea-check-updates]').disabled, false);

  // User opens CLI drawer, focuses command input, types unsaved draft + sets cursor position
  const drawer = host.querySelector('.ea-cli-drawer');
  drawer.open = true;
  const cmdInput = host.querySelector('[data-ea-cmd-input]');
  cmdInput.focus();
  cmdInput.value = '/my/unsaved/claude --debug';
  cmdInput.setSelectionRange(5, 12);
  cmdInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  // External SSE arrives (another engine updated in DB) -> triggers coalesced sync
  engineAccounts.updateEngine('codex', { enabled: false });
  await delay(80);
  assert.equal(getEnginesCalls, 2, 'external SSE event triggers 1 coalesced GET');
  const cmdAfterSse = host.querySelector('[data-ea-cmd-input]');
  assert.equal(cmdAfterSse.value, '/my/unsaved/claude --debug', 'SSE reload must preserve unsaved command draft');
  assert.equal(dom.window.document.activeElement, cmdAfterSse, 'SSE reload must preserve focus on command input');
  assert.equal(cmdAfterSse.selectionStart, 5, 'SSE reload must preserve selectionStart');
  assert.equal(cmdAfterSse.selectionEnd, 12, 'SSE reload must preserve selectionEnd');

  // IME composition guard: detail slot must NOT rebuild mid-composition, then flushes on compositionend
  const detailSlot = host.querySelector('[data-ea-detail-slot]');
  cmdAfterSse.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
  const nodeBeforeIme = host.querySelector('[data-ea-cmd-input]');
  engineAccounts.updateEngine('claude-code', { customCommand: ['/external/override/claude'] });
  await delay(80);
  assert.equal(host.querySelector('[data-ea-cmd-input]'), nodeBeforeIme, 'detail slot must not rebuild DOM while IME is composing');
  assert.equal(host.querySelector('[data-ea-draft-conflict]'), null, 'conflict banner waits until IME composition ends');

  nodeBeforeIme.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  assert.ok(host.querySelector('[data-ea-draft-conflict]'), 'deferred detail render flushes on compositionend and shows conflict banner');
  assert.equal(host.querySelector('[data-ea-cmd-input]').value, '/my/unsaved/claude --debug', 'unsaved draft still preserved after external conflict');

  // Explicit click on "检查更新": runs once with force:true, emits 0 SSE events, converges cleanly
  const seqBeforeManualCheck = store.latestEventSeq();
  const getsBeforeManualCheck = getEnginesCalls;
  host.querySelector('[data-ea-check-updates]').click();
  await delay(80);
  assert.equal(checkUpdatesCalls, 1, 'explicit click triggers exactly 1 POST check-updates');
  assert.equal(store.latestEventSeq(), seqBeforeManualCheck, 'explicit check-updates emits 0 SSE events');
  assert.equal(getEnginesCalls, getsBeforeManualCheck, 'explicit check-updates triggers 0 follow-up SSE GETs');
  assert.equal(host.querySelector('[data-ea-check-updates]').disabled, false, 'button cleanly returns to idle');
});

test('Invariant 9 (P1-1 & P2-3): Single-engine/catalog responses never swallow other engines SSE events, and rapid deactivate->activate preserves single-flight', async () => {
  const store = new EnginesStore();
  const makeEng = (engine, overrides = {}) => ({
    engine,
    kind: 'native',
    displayName: engine,
    shortName: engine,
    iconKey: engine,
    protocol: engine === 'codex' ? 'codex-rpc' : 'claude-stream',
    category: 'native',
    safetyTier: 'L1-sandbox',
    enabled: true,
    installed: true,
    version: '1.0.0',
    rotationEnabled: false,
    rotationStrategy: 'priority',
    candidates: [],
    installHint: { command: 'npm i -g x', docsUrl: '', note: '' },
    poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
    accounts: [],
    ...overrides,
  });

  // Full snapshot at seq 10
  store.applyEnginesProjection([makeEng('claude-code'), makeEng('codex')], { asOfSeq: 10 });
  assert.equal(store.asOfSeq, 10);

  // Single-engine Codex mutation returns at seq 20; parallel catalog returns at seq 25
  store.applySingleEngineProjection(makeEng('codex', { version: '1.1.0' }), { asOfSeq: 20 });
  store.applyCatalogProjection([], undefined, { asOfSeq: 25 });
  assert.equal(store.asOfSeq, 10, 'single-engine & catalog projections must NOT advance global coverage watermark');
  assert.equal(store.engineSeq('codex'), 20);
  assert.equal(store.engineSeq('claude-code'), 10);

  // Codex self-echo at seq 20 IS covered; Claude concurrent cooling event at seq 19 is NOT covered!
  assert.equal(store.isEventCovered({ seq: 20, payload: { engines: ['codex'] } }), true);
  assert.equal(store.isEventCovered({ seq: 19, payload: { engines: ['claude-code'] } }), false);
  assert.equal(store.isEventCovered({ seq: 19, payload: { engines: ['codex', 'claude-code'] } }), false);

  // Stale full GET at seq 15 updates Claude without rolling back Codex (seq 20)
  store.applyEnginesProjection([makeEng('claude-code', { version: '2.0.0' }), makeEng('codex', { version: '1.0.0' })], { asOfSeq: 15 });
  assert.equal(store.engines.find(e => e.engine === 'codex').version, '1.1.0', 'older full GET must not roll back newer single-engine state');
  assert.equal(store.engines.find(e => e.engine === 'claude-code').version, '2.0.0', 'other engines still update from full GET');

  // Verify EnginesSync does NOT swallow Claude seq 19 after Codex seq 20
  let fetched = 0;
  const sync = new EnginesSync({
    debounceMs: 10,
    isOnline: () => true,
    isActiveView: () => true,
    getCurrentSeq: () => store.asOfSeq,
    isEventCovered: ev => store.isEventCovered(ev),
    fetchSnapshot: async () => { fetched++; },
  });
  assert.equal(sync.notifyEvent({ seq: 20, type: 'cockpit.accounts.updated', payload: { engines: ['codex'] } }), false);
  assert.equal(sync.notifyEvent({ seq: 19, type: 'cockpit.accounts.updated', payload: { engines: ['claude-code'] } }), true);
  await delay(30);
  assert.equal(fetched, 1, 'Claude seq 19 event must trigger sync despite Codex single-engine seq 20');
  sync.destroy();

  // P2-3: Rapid deactivate() -> activate(): aborted old fetch delayed finally must NOT clear new fetch's inFlightPromise
  let runCount = 0;
  let resolveSecond;
  const sync2 = new EnginesSync({
    debounceMs: 0,
    isOnline: () => true,
    isActiveView: () => true,
    getCurrentSeq: () => 0,
    fetchSnapshot: (signal) => {
      const id = ++runCount;
      if (id === 1) {
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            // Delay resolution after abort so finally runs AFTER run #2 has started!
            setTimeout(resolve, 25);
          }, { once: true });
        });
      }
      return new Promise(resolve => { resolveSecond = resolve; });
    },
  });
  const pFirst = sync2.activate();
  assert.equal(runCount, 1);
  sync2.deactivate();
  const pSecond = sync2.activate();
  assert.equal(runCount, 2);
  await pFirst; // old run's finally has now executed
  assert.equal(sync2.isInFlight, true, 'aborted old run finally must not clobber new active inFlightPromise');
  // An event arriving while run #2 is in-flight must NOT start run #3 concurrently
  sync2.notifyEvent({ seq: 1, type: 'cockpit.engines.updated', payload: { engines: ['codex'] } });
  assert.equal(runCount, 2, 'single-flight must stay intact after old run finally');
  resolveSecond();
  await pSecond;
  sync2.destroy();
});

test('Invariant 10 (P1-2 & P2-5): Returning to Agent Center reconciles installs completed while away, and focusout unfreezes IME slot', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHtmlEl = globalThis.HTMLElement;
  const prevInput = globalThis.HTMLInputElement;
  const prevSelect = globalThis.HTMLSelectElement;
  const prevTextarea = globalThis.HTMLTextAreaElement;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLElement = prevHtmlEl;
    globalThis.HTMLInputElement = prevInput;
    globalThis.HTMLSelectElement = prevSelect;
    globalThis.HTMLTextAreaElement = prevTextarea;
  });

  let activeView = true;
  let version = '2.1.100';
  let upgradeDone = false;
  let installPollCalls = 0;

  const makeClaude = () => ({
    engine: 'claude-code', kind: 'native', displayName: 'Claude Code', shortName: 'Claude', iconKey: 'claude',
    protocol: 'claude-stream', category: 'native', safetyTier: 'L1-sandbox',
    enabled: true, installed: true, selectedPath: '/opt/homebrew/bin/claude', version,
    rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
    installHint: { command: 'npm i -g @anthropic-ai/claude-code', docsUrl: '', note: '' },
    poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
    accounts: [],
    updateInfo: version === '2.1.120'
      ? { engine: 'claude-code', status: 'up-to-date', installedVersion: '2.1.120', latestVersion: '2.1.120', installOrigin: 'npm', canUpgradeInApp: true, checkedAt: '2026-12-16T10:05:00Z' }
      : { engine: 'claude-code', status: 'update-available', installedVersion: '2.1.100', latestVersion: '2.1.120', installOrigin: 'npm', canUpgradeInApp: true, upgradeCommand: 'npm i -g @anthropic-ai/claude-code@latest', checkedAt: '2026-12-16T10:00:00Z' },
  });

  const client = {
    baseUrl: 'http://127.0.0.1:7420',
    cockpitEngines: async () => ({ engines: [makeClaude()], asOfSeq: upgradeDone ? 5 : 1 }),
    cockpitCatalog: async () => ({ items: [] }),
    upgradeCockpitEngine: async () => ({
      install: {
        installId: 'upg_away_1', engine: 'claude-code', displayName: 'Claude Code', action: 'upgrade',
        command: 'npm i -g @anthropic-ai/claude-code@latest', manager: 'npm',
        status: 'running', stage: '正在升级 Claude Code…', outputTail: '', startedAt: '2026-12-16T10:00:00Z',
      },
    }),
    getCockpitInstall: async (installId) => {
      installPollCalls++;
      version = '2.1.120';
      return {
        install: {
          installId, engine: 'claude-code', displayName: 'Claude Code', action: 'upgrade',
          command: 'npm i -g @anthropic-ai/claude-code@latest', manager: 'npm',
          status: 'succeeded', stage: '已从 v2.1.100 升级至 v2.1.120', outputTail: 'ok',
          installedVersion: '2.1.120', startedAt: '2026-12-16T10:00:00Z', finishedAt: '2026-12-16T10:00:10Z',
        },
        engines: [makeClaude()],
        asOfSeq: 6,
      };
    },
  };

  const host = dom.window.document.getElementById('host');
  const ctrl = new EnginesAccountsController({
    host: () => host,
    client,
    opener: {},
    isOnline: () => true,
    isActiveView: () => activeView,
    onClose: () => {},
    onMutated: () => {},
  });
  t.after(() => ctrl.destroy());

  await ctrl.open('claude-code');
  host.querySelector('[data-ea-start-upgrade="claude-code"]').click();
  await delay(20);
  assert.ok(host.querySelector('[data-ea-upgrade-panel="claude-code"]'), 'upgrade panel shown while running');

  // Leave Agent Center before poll fires; upgrade completes in background (server no longer returns activeInstall)
  activeView = false;
  ctrl.deactivate();
  upgradeDone = true;
  version = '2.1.120';

  // Return to Agent Center: must immediately poll terminal status and auto-hide panel instead of sticking in "running"
  activeView = true;
  await ctrl.open('claude-code');
  await delay(40);
  assert.equal(installPollCalls, 1, 'returning to view must reconcile finished install via getCockpitInstall');
  assert.equal(host.querySelector('[data-ea-upgrade-panel="claude-code"]'), null, 'upgrade panel must not stay stuck in running');
  assert.match(host.querySelector('.ea-notice')?.textContent ?? '', /已从 v2\.1\.100 升级至 v2\.1\.120/);

  // P2-5: IME compositionstart followed by focusout (without compositionend) must unfreeze deferred slot
  const drawer = host.querySelector('.ea-cli-drawer');
  drawer.open = true;
  const cmdInput = host.querySelector('[data-ea-cmd-input]');
  cmdInput.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
  ctrl.store.testResultByEngine.set('claude-code', { ok: true, message: 'IME 期间到达的结果' });
  ctrl.render();
  assert.doesNotMatch(host.textContent, /IME 期间到达的结果/, 'deferred while composing');
  cmdInput.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
  assert.match(host.textContent, /IME 期间到达的结果/, 'focusout unfreezes slot and flushes deferred render');
});

test('Invariant 11 (P2-1, P2-2, P2-6): Nested SAVEPOINT rollback, force scan generation isolation, and Codex transient probe recovery', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-inv11-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const hostHome = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(hostHome, { recursive: true });

  // P2-6: Nested SAVEPOINT rollback inside outer runInTransaction
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, dataDir, store });
  const events = [];
  const unsub = subscribeStoreEvents(store, ev => events.push(ev));
  t.after(() => unsub());

  store.runInTransaction(() => {
    registry.updateEngine('claude-code', { enabled: false });
    try {
      store.runInTransaction(() => {
        registry.updateEngine('codex', { enabled: false });
        throw new Error('inner rollback only');
      });
    } catch { /* outer catches and continues */ }
  });
  assert.equal(registry.getEngine('claude-code')?.enabled, false, 'outer transaction write must commit');
  assert.equal(registry.getEngine('codex')?.enabled, true, 'inner SAVEPOINT write must roll back cleanly');
  assert.equal(events.filter(e => e.payload?.engines?.includes('codex')).length, 0, 'rolled-back inner savepoint must not leak codex event');

  // P2-2: readCodexBinaryVersionAsync must NOT permanently cache transient failure
  const codexBin = join(binDir, 'codex');
  const flagFile = join(root, 'codex-ready.flag');
  writeExecutable(
    codexBin,
    `#!/bin/sh\nif [ -f "${flagFile}" ]; then echo "codex-cli 0.181.0"; exit 0; else exit 1; fi\n`,
  );
  const firstFail = await readCodexBinaryVersionAsync(codexBin, { env: { PATH: binDir, HOME: hostHome }, platform: 'linux' });
  assert.equal(firstFail.status, 'failed');
  writeFileSync(flagFile, 'ok');
  // Same binary file (identical mtime/size), transient failure now gone -> must NOT stay permanently failed!
  const recovered = await readCodexBinaryVersionAsync(codexBin, { env: { PATH: binDir, HOME: hostHome }, platform: 'linux' });
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.version, '0.181.0', 'transient codex failure must not be permanently cached as null');

  // P2-1: CliScanner force:true never joins an older in-flight force scan
  const claudeBin = join(binDir, 'claude');
  const verFile = join(root, 'claude-ver.txt');
  const oldProbeReady = join(root, 'old-probe-ready');
  const releaseOldProbe = join(root, 'release-old-probe');
  writeFileSync(verFile, '2.1.100');
  writeExecutable(
    claudeBin,
    `#!/bin/sh
VER=$(cat "${verFile}")
if [ "$VER" = "2.1.100" ]; then
  : > "${oldProbeReady}"
  while [ ! -f "${releaseOldProbe}" ]; do sleep 0.01; done
fi
echo "$VER"
`,
  );
  const scanner = new CliScanner({
    env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: hostHome },
    platform: 'linux',
    includeMacAppBundles: false,
  });
  const slowOldForce = scanner.scanOne('claude-code', { force: true });
  let newEntry;
  try {
    const deadline = Date.now() + 2000;
    while (!existsSync(oldProbeReady) && Date.now() < deadline) await delay(5);
    assert.ok(existsSync(oldProbeReady), 'older probe did not read the pre-upgrade version');
    writeFileSync(verFile, '2.1.200');
    newEntry = await scanner.scanOne('claude-code', { force: true });
  } finally {
    writeFileSync(releaseOldProbe, '');
  }
  const oldEntry = await slowOldForce;
  assert.equal(oldEntry.version, '2.1.100');
  assert.equal(newEntry.version, '2.1.200', 'post-upgrade force:true must start fresh generation instead of joining older in-flight force scan');
  assert.equal(scanner.getCached('claude-code')?.version, '2.1.200', 'older slow scan must not overwrite newer generation cache');
});
