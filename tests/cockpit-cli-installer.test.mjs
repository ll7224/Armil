import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CliInstallManager,
  classifyInstallCommand,
  detectInstallPrereq,
} from '../src/task-center/cli-installer.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { AccountAuthManager } from '../src/task-center/account-auth.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';

function createControlledSpawn() {
  const handles = [];
  const spawnRunner = input => {
    let dataCb = () => {};
    let exitCb = () => {};
    let killed = false;
    const ctl = {
      input,
      get killed() { return killed; },
      emitData: chunk => dataCb(chunk),
      emitExit: code => exitCb(code),
    };
    handles.push(ctl);
    return {
      onData: cb => { dataCb = cb; },
      onExit: cb => { exitCb = cb; },
      kill: () => { killed = true; },
    };
  };
  return { spawnRunner, handles };
}

test('classifyInstallCommand & detectInstallPrereq accurately classify official install commands', () => {
  assert.deepEqual(classifyInstallCommand('npm install -g @deepseek-ai/dsh'), { manager: 'npm', binary: 'npm' });
  assert.deepEqual(classifyInstallCommand('brew install opencode'), { manager: 'brew', binary: 'brew' });
  assert.deepEqual(classifyInstallCommand('uv tool install kimi-cli'), { manager: 'uv', binary: 'uv' });
  assert.deepEqual(classifyInstallCommand('curl -fsSL https://qoder.com/install.sh | sh'), { manager: 'sh', binary: 'curl' });

  const missing = detectInstallPrereq('__definitely_missing_pkg_mgr__ install foo', { PATH: '' });
  assert.equal(missing.available, false);
  assert.match(missing.detail, /未检测到/);
});

test('CliInstallManager enforces built-in whitelist, redacts output, supports cancel, and auto-enables on exit 0 over HTTP (desktop-only)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cli-installer-http-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const { db, lock } = openDatabase(join(dataDir, 'center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const pairingChallenge = tokens.createPairingChallenge({ endpointHint: 'http://127.0.0.1' });
  const deviceIssued = tokens.redeemPairingChallenge({
    code: pairingChallenge.code,
    deviceName: 'Test iPhone',
    platform: 'ios',
  });

  const engineAccounts = new EngineAccountRegistry({ db, dataDir });
  let dshInstalled = false;
  const cliScanner = new CliScanner({
    catalog: engineAccounts.catalog,
    env: { HOME: root, PATH: '' },
  });
  const origScan = cliScanner.scan.bind(cliScanner);
  cliScanner.scan = async (engines, opts) => {
    const base = await origScan(engines, opts);
    return base.map(entry => entry.engine === 'dsh' && dshInstalled
      ? { ...entry, installed: true, selectedPath: '/usr/local/bin/dsh', version: '0.9.1', hostAuthDetected: 'oauth' }
      : entry);
  };

  const authManager = new AccountAuthManager({ dataDir, registry: engineAccounts });
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });
  const controlled = createControlledSpawn();
  const cliInstaller = new CliInstallManager({
    catalog: engineAccounts.catalog,
    env: { HOME: root, PATH: '' },
    spawnRunner: controlled.spawnRunner,
  });

  const server = createTaskCenterServer({
    store,
    tokens,
    projects: [{ id: 'p', name: 'Test', workspaceDir: root }],
    cockpit: {
      executor: {
        session: () => { throw new Error('unused'); },
        diff: () => ({ rounds: [] }),
        usesAccount: () => false,
        countActiveSessionsByAccount: () => new Map(),
      },
      projectId: 'p',
      dataDir,
      agents: [],
      engineAccounts,
      cliScanner,
      authManager,
      accountPool,
      cliInstaller,
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    cliInstaller.stopAll();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    lock?.release();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const adminHeaders = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };
  const mobileHeaders = { authorization: `Bearer ${deviceIssued.token}`, 'content-type': 'application/json' };

  // 1. Mobile device token is strictly blocked (403 DESKTOP_ONLY)
  const mobileInstallRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/dsh/install`, {
    method: 'POST',
    headers: mobileHeaders,
    body: '{}',
  });
  assert.equal(mobileInstallRes.status, 403);
  assert.equal((await mobileInstallRes.json()).code, 'DESKTOP_ONLY');

  // 2. Catalog exposes installPrereq metadata
  const catRes = await fetch(`${baseUrl}/api/v1/cockpit/catalog`, { headers: adminHeaders });
  assert.equal(catRes.status, 200);
  const catBody = await catRes.json();
  const dshCatalog = catBody.items.find(i => i.engine === 'dsh');
  assert.ok(dshCatalog?.installPrereq, 'catalog entry must include installPrereq');
  assert.equal(dshCatalog.installPrereq.manager, 'npm');

  // 3. Reject unknown / custom engine IDs
  const unknownRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/custom:evil/install`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(unknownRes.status, 404);

  // 4. Start whitelisted install for dsh -> idempotent on duplicate start
  const startRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/dsh/install`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(startRes.status, 202);
  const { install } = await startRes.json();
  assert.equal(install.engine, 'dsh');
  assert.equal(install.status, 'running');
  assert.equal(controlled.handles.length, 1);
  assert.equal(controlled.handles[0].input.command, 'npm install -g @deepseek-ai/dsh');
  assert.equal(controlled.handles[0].input.useShell, false);

  const dupRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/dsh/install`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(dupRes.status, 202);
  assert.equal((await dupRes.json()).install.installId, install.installId);
  assert.equal(controlled.handles.length, 1, 'duplicate start must reuse active session');

  // Stream output containing ANSI and secret token -> stripped & redacted
  controlled.handles[0].emitData('\x1b[32mDownloading...\x1b[0m token=npm_secret1234567890\n');
  const pollRunning = await (await fetch(`${baseUrl}/api/v1/cockpit/installs/${install.installId}`, { headers: adminHeaders })).json();
  assert.equal(pollRunning.install.status, 'running');
  assert.match(pollRunning.install.outputTail, /Downloading\.\.\./);
  assert.doesNotMatch(pollRunning.install.outputTail, /npm_secret1234567890/);

  // Complete install with exit code 0 -> auto-scan & auto-enable dsh
  dshInstalled = true;
  controlled.handles[0].emitExit(0);
  let finalBody;
  for (let i = 0; i < 30; i++) {
    finalBody = await (await fetch(`${baseUrl}/api/v1/cockpit/installs/${install.installId}`, { headers: adminHeaders })).json();
    if (finalBody.install.status === 'succeeded') break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(finalBody.install.status, 'succeeded');
  assert.equal(finalBody.install.installedVersion, '0.9.1');
  assert.equal(finalBody.install.selectedPath, '/usr/local/bin/dsh');
  const dshEngine = finalBody.engines?.find(e => e.engine === 'dsh');
  assert.ok(dshEngine, 'succeeded install poll must return refreshed engines containing dsh');
  assert.equal(dshEngine.enabled, true, 'dsh must be auto-enabled after install');
  assert.equal(dshEngine.installed, true);

  // 5. Cancel flow kills spawned handle and transitions to cancelled
  const startKimi = await (await fetch(`${baseUrl}/api/v1/cockpit/engines/kimi/install`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  })).json();
  assert.equal(startKimi.install.status, 'running');
  const cancelRes = await fetch(`${baseUrl}/api/v1/cockpit/installs/${startKimi.install.installId}/cancel`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(cancelRes.status, 200);
  const cancelBody = await cancelRes.json();
  assert.equal(cancelBody.install.status, 'cancelled');
  assert.equal(controlled.handles[1].killed, true);

  // 6. Non-zero exit transitions cleanly to failed
  const startGoose = await (await fetch(`${baseUrl}/api/v1/cockpit/engines/goose/install`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  })).json();
  controlled.handles[2].emitData('brew: network unreachable\n');
  controlled.handles[2].emitExit(1);
  const failedBody = await (await fetch(`${baseUrl}/api/v1/cockpit/installs/${startGoose.install.installId}`, { headers: adminHeaders })).json();
  assert.equal(failedBody.install.status, 'failed');
  assert.equal(failedBody.install.exitCode, 1);
  assert.match(failedBody.install.error, /exit 1/);
});
