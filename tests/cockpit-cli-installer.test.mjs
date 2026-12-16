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
import { CliUpdateManager } from '../src/task-center/cli-updater.ts';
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
  let dshVersion = '0.9.1';
  let codexInstalled = true;
  let codexStandaloneVersion = null;
  const retiredCalls = [];
  const cliScanner = new CliScanner({
    catalog: engineAccounts.catalog,
    env: { HOME: root, PATH: '' },
  });
  const dshRealPath = '/Users/dev/.nvm/versions/node/v24/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js';
  const origScan = cliScanner.scan.bind(cliScanner);
  cliScanner.scan = async (engines, opts) => {
    const base = await origScan(engines, opts);
    return base.map(entry => {
      if (entry.engine === 'dsh' && dshInstalled) {
        return {
          ...entry,
          installed: true,
          selectedPath: '/usr/local/bin/dsh',
          candidates: [{ path: '/usr/local/bin/dsh', realPath: dshRealPath, source: 'path', version: dshVersion }],
          version: dshVersion,
          hostAuthDetected: 'oauth',
        };
      }
      if (entry.engine === 'codex' && codexInstalled) {
        if (codexStandaloneVersion) {
          return {
            ...entry,
            installed: true,
            selectedPath: '/Users/dev/.nvm/versions/node/v24/bin/codex',
            candidates: [
              { path: '/Users/dev/.nvm/versions/node/v24/bin/codex', realPath: '/Users/dev/.nvm/versions/node/v24/lib/node_modules/@openai/codex/bin/codex.js', source: 'path', version: codexStandaloneVersion },
              { path: '/Applications/Codex.app/Contents/Resources/codex', realPath: '/Applications/Codex.app/Contents/Resources/codex', source: 'app-bundle', version: '0.170.0' },
            ],
            version: codexStandaloneVersion,
            hostAuthDetected: 'oauth',
          };
        }
        return {
          ...entry,
          installed: true,
          selectedPath: '/Applications/Codex.app/Contents/Resources/codex',
          candidates: [{ path: '/Applications/Codex.app/Contents/Resources/codex', realPath: '/Applications/Codex.app/Contents/Resources/codex', source: 'app-bundle', version: '0.170.0' }],
          version: '0.170.0',
          hostAuthDetected: 'oauth',
        };
      }
      return entry;
    });
  };
  const origGetCached = cliScanner.getCached.bind(cliScanner);
  cliScanner.getCached = engine => {
    if (engine === 'dsh' && dshInstalled) {
      return {
        engine: 'dsh',
        installed: true,
        selectedPath: '/usr/local/bin/dsh',
        candidates: [{ path: '/usr/local/bin/dsh', realPath: dshRealPath, source: 'path', version: dshVersion }],
        version: dshVersion,
        hostAuthDetected: 'oauth',
        installHint: engineAccounts.catalog.get('dsh').meta.installHint,
        scannedAt: new Date().toISOString(),
      };
    }
    if (engine === 'codex' && codexInstalled) {
      if (codexStandaloneVersion) {
        return {
          engine: 'codex',
          installed: true,
          selectedPath: '/Users/dev/.nvm/versions/node/v24/bin/codex',
          candidates: [
            { path: '/Users/dev/.nvm/versions/node/v24/bin/codex', realPath: '/Users/dev/.nvm/versions/node/v24/lib/node_modules/@openai/codex/bin/codex.js', source: 'path', version: codexStandaloneVersion },
            { path: '/Applications/Codex.app/Contents/Resources/codex', realPath: '/Applications/Codex.app/Contents/Resources/codex', source: 'app-bundle', version: '0.170.0' },
          ],
          version: codexStandaloneVersion,
          hostAuthDetected: 'oauth',
          installHint: engineAccounts.catalog.get('codex').meta.installHint,
          scannedAt: new Date().toISOString(),
        };
      }
      return {
        engine: 'codex',
        installed: true,
        selectedPath: '/Applications/Codex.app/Contents/Resources/codex',
        candidates: [{ path: '/Applications/Codex.app/Contents/Resources/codex', realPath: '/Applications/Codex.app/Contents/Resources/codex', source: 'app-bundle', version: '0.170.0' }],
        version: '0.170.0',
        hostAuthDetected: 'oauth',
        installHint: engineAccounts.catalog.get('codex').meta.installHint,
        scannedAt: new Date().toISOString(),
      };
    }
    return origGetCached(engine);
  };

  const authManager = new AccountAuthManager({ dataDir, registry: engineAccounts });
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });
  const controlled = createControlledSpawn();
  const cliInstaller = new CliInstallManager({
    catalog: engineAccounts.catalog,
    env: { HOME: root, PATH: '' },
    spawnRunner: controlled.spawnRunner,
  });
  const cliUpdater = new CliUpdateManager({
    catalog: engineAccounts.catalog,
    env: { HOME: root, PATH: process.env.PATH },
    fetchFn: async url => {
      const s = String(url);
      if (s.includes('@deepseek-ai%2Fdsh/latest')) {
        return new Response(JSON.stringify({ version: '1.0.0' }), { status: 200 });
      }
      if (s.includes('@openai%2Fcodex/latest')) {
        return new Response(JSON.stringify({ version: '0.178.0' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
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
        reconcileEngineVersionChange: (eng, ver) => {
          retiredCalls.push({ eng, ver });
          return 2;
        },
      },
      projectId: 'p',
      dataDir,
      agents: [],
      engineAccounts,
      cliScanner,
      authManager,
      accountPool,
      cliInstaller,
      cliUpdater,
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

  // 1. Mobile device token is strictly blocked (403 DESKTOP_ONLY) for install, upgrade, and update checks
  const mobileInstallRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/dsh/install`, {
    method: 'POST',
    headers: mobileHeaders,
    body: '{}',
  });
  assert.equal(mobileInstallRes.status, 403);
  assert.equal((await mobileInstallRes.json()).code, 'DESKTOP_ONLY');

  const mobileCheckRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/check-updates`, {
    method: 'POST',
    headers: mobileHeaders,
    body: '{}',
  });
  assert.equal(mobileCheckRes.status, 403);
  assert.equal((await mobileCheckRes.json()).code, 'DESKTOP_ONLY');

  const mobileUpgradeRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/dsh/upgrade`, {
    method: 'POST',
    headers: mobileHeaders,
    body: '{}',
  });
  assert.equal(mobileUpgradeRes.status, 403);
  assert.equal((await mobileUpgradeRes.json()).code, 'DESKTOP_ONLY');

  // manualOnly built-in presets (zcode / trae) reject one-click install with 400
  const manualRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/zcode/install`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(manualRes.status, 400);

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

  // 7. Check updates reports update-available for installed dsh and app-bundle guard for codex
  const checkRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/check-updates`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ engines: ['dsh', 'codex'], force: true }),
  });
  assert.equal(checkRes.status, 200);
  const checkBody = await checkRes.json();
  const dshUpd = checkBody.updates.find(u => u.engine === 'dsh');
  assert.equal(dshUpd.status, 'update-available');
  assert.equal(dshUpd.installedVersion, '0.9.1');
  assert.equal(dshUpd.latestVersion, '1.0.0');
  assert.equal(dshUpd.upgradeCommand, 'npm install -g @deepseek-ai/dsh@latest');

  const codexUpd = checkBody.updates.find(u => u.engine === 'codex');
  assert.equal(codexUpd.status, 'update-available');
  assert.equal(codexUpd.installOrigin, 'app-bundle');
  assert.equal(codexUpd.canUpgradeInApp, false);

  // L3: mobile GET /engines strips upgradeCommand and activeInstall from response
  const mobileEngRes = await fetch(`${baseUrl}/api/v1/cockpit/engines`, { headers: mobileHeaders });
  assert.equal(mobileEngRes.status, 200);
  const mobileEngBody = await mobileEngRes.json();
  const mobileDsh = mobileEngBody.engines.find(e => e.engine === 'dsh');
  assert.equal(mobileDsh.updateInfo?.upgradeCommand, undefined);
  assert.equal(mobileDsh.updateInfo?.canUpgradeInApp, false);
  assert.equal(mobileDsh.activeInstall, undefined);

  // App-bundle codex upgrade is refused with 409
  const blockedUpgrade = await fetch(`${baseUrl}/api/v1/cockpit/engines/codex/upgrade`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(blockedUpgrade.status, 409);

  // 8. Upgrade dsh -> runs whitelisted @latest command, rescans new version, retires old resident sessions, refreshes updateInfo
  const upgRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/dsh/upgrade`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(upgRes.status, 202);
  const { install: upgSession } = await upgRes.json();
  assert.equal(upgSession.action, 'upgrade');
  assert.equal(upgSession.command, 'npm install -g @deepseek-ai/dsh@latest');
  assert.equal(upgSession.previousVersion, '0.9.1');
  assert.equal(upgSession.targetVersion, '1.0.0');

  dshVersion = '1.0.0';
  controlled.handles[3].emitData('upgraded @deepseek-ai/dsh to 1.0.0\n');
  controlled.handles[3].emitExit(0);
  let upgFinal;
  for (let i = 0; i < 30; i++) {
    upgFinal = await (await fetch(`${baseUrl}/api/v1/cockpit/installs/${upgSession.installId}`, { headers: adminHeaders })).json();
    if (upgFinal.install.status === 'succeeded') break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(upgFinal.install.status, 'succeeded');
  assert.equal(upgFinal.install.installedVersion, '1.0.0');
  assert.equal(upgFinal.install.retiredSessions, 2);
  assert.match(upgFinal.install.stage, /v0\.9\.1.*v1\.0\.0/);
  assert.deepEqual(retiredCalls, [{ eng: 'dsh', ver: '1.0.0' }]);
  const upgradedDsh = upgFinal.engines.find(e => e.engine === 'dsh');
  assert.equal(upgradedDsh.version, '1.0.0');
  assert.equal(upgradedDsh.updateInfo?.status, 'up-to-date');

  // M5: no-op upgrade where version does not change must NOT retire active sessions
  const noopRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/dsh/upgrade`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(noopRes.status, 202);
  const { install: noopSession } = await noopRes.json();
  controlled.handles[4].emitExit(0);
  let noopFinal;
  for (let i = 0; i < 30; i++) {
    noopFinal = await (await fetch(`${baseUrl}/api/v1/cockpit/installs/${noopSession.installId}`, { headers: adminHeaders })).json();
    if (noopFinal.install.status === 'succeeded') break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(noopFinal.install.status, 'succeeded');
  assert.equal(noopFinal.install.retiredSessions, 0);
  assert.equal(retiredCalls.length, 1, 'unchanged version must not call reconcileEngineVersionChange again');

  // M4: brew upgrade must NOT force HOMEBREW_NO_AUTO_UPDATE=1
  const brewUpgrade = cliInstaller.startUpgrade('goose', {
    command: 'brew upgrade block-goose-cli',
    verifiedBrewPackage: 'block-goose-cli',
  });
  assert.equal(brewUpgrade.status, 'running');
  assert.equal(controlled.handles[5].input.env.HOMEBREW_NO_AUTO_UPDATE, undefined);
  cliInstaller.cancelInstall(brewUpgrade.installId);

  // L7: brew upgrade targeting an unverified/mismatched formula is rejected with 400
  assert.throws(
    () => cliInstaller.startUpgrade('dsh', { command: 'brew upgrade arbitrary-formula' }),
    err => err.status === 400,
  );

  // Codex standalone upgrade requires verifiedStandaloneBinary matching packages/standalone layout and executes directly without shell
  assert.throws(
    () => cliInstaller.startUpgrade('codex', { command: 'codex update' }),
    err => err.status === 400,
  );
  assert.throws(
    () => cliInstaller.startUpgrade('codex', {
      command: '/tmp/evil update',
      verifiedStandaloneBinary: '/tmp/evil',
    }),
    err => err.status === 400,
  );
  const standaloneBin = '/Users/dev/.codex/packages/standalone/releases/0.177.4-aarch64-apple-darwin/bin/codex';
  const codexStandaloneUpgrade = cliInstaller.startUpgrade('codex', {
    command: 'codex update',
    verifiedStandaloneBinary: standaloneBin,
  });
  assert.equal(codexStandaloneUpgrade.status, 'running');
  const codexHandle = controlled.handles[controlled.handles.length - 1];
  assert.equal(codexHandle.input.useShell, false);
  assert.equal(codexHandle.input.binary, standaloneBin);
  assert.deepEqual(codexHandle.input.args, ['update']);
  cliInstaller.cancelInstall(codexStandaloneUpgrade.installId);

  // 9. Explicit standalone install on an already-installed app-bundle Codex switches to newer npm version, retires sessions, and refreshes updateInfo
  const standaloneRes = await fetch(`${baseUrl}/api/v1/cockpit/engines/codex/install`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(standaloneRes.status, 202);
  const { install: standaloneSess } = await standaloneRes.json();
  codexStandaloneVersion = '0.178.0';
  controlled.handles[controlled.handles.length - 1].emitExit(0);
  let standaloneFinal;
  for (let i = 0; i < 30; i++) {
    standaloneFinal = await (await fetch(`${baseUrl}/api/v1/cockpit/installs/${standaloneSess.installId}`, { headers: adminHeaders })).json();
    if (standaloneFinal.install.status === 'succeeded') break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(standaloneFinal.install.status, 'succeeded');
  assert.equal(standaloneFinal.install.installedVersion, '0.178.0');
  assert.match(standaloneFinal.install.stage, /已安装独立版.*v0\.170\.0.*v0\.178\.0/);
  assert.equal(retiredCalls.length, 2);
  assert.deepEqual(retiredCalls[1], { eng: 'codex', ver: '0.178.0' });
  const switchedCodex = standaloneFinal.engines.find(e => e.engine === 'codex');
  assert.equal(switchedCodex.version, '0.178.0');
  assert.equal(switchedCodex.updateInfo?.status, 'up-to-date');
  assert.equal(switchedCodex.updateInfo?.installOrigin, 'npm');
});
