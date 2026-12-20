import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CliInstallManager,
  classifyInstallCommand,
  detectInstallPrereq,
  formatInstallOutputTail,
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

  // M4: brew upgrade must NOT force HOMEBREW_NO_AUTO_UPDATE=1 and sets HOMEBREW_DOWNLOAD_CONCURRENCY=1 by default
  const brewUpgrade = cliInstaller.startUpgrade('goose', {
    command: 'brew upgrade block-goose-cli',
    verifiedBrewPackage: 'block-goose-cli',
  });
  assert.equal(brewUpgrade.status, 'running');
  assert.equal(controlled.handles[5].input.env.HOMEBREW_NO_AUTO_UPDATE, undefined);
  assert.equal(controlled.handles[5].input.env.HOMEBREW_DOWNLOAD_CONCURRENCY, '1');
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

test('CliInstallManager collapses carriage-return spinner frames, surfaces proxy/TLS brew diagnostics, and binds preferredBinDir on npm upgrades', () => {
  const collapsed = formatInstallOutputTail(
    '$ brew upgrade --cask claude-code\r\n\x1b[34m⠋\x1b[0m Cask claude-code Downloading 10KB\r\x1b[34m⠙\x1b[0m Cask claude-code Downloading 192.8KB\r\x1b[31m✘\x1b[0m Cask claude-code Downloading 192.8KB\nError: Download failed on Cask \'claude-code\'\n',
  );
  const lines = collapsed.split('\n');
  assert.equal(lines.length, 3, `spinner frames must collapse into one line, got:\n${collapsed}`);
  assert.match(lines[1], /^✘ Cask claude-code Downloading 192\.8KB$/);

  const controlled = createControlledSpawn();
  const mgr = new CliInstallManager({
    env: { PATH: '' },
    spawnRunner: controlled.spawnRunner,
  });

  // 1. Brew TLS failure surfaces actionable proxy/resume diagnostic
  const brewSess = mgr.startUpgrade('claude-code', {
    command: 'brew upgrade --cask claude-code',
    verifiedBrewPackage: 'claude-code',
  });
  assert.equal(controlled.handles[0].input.env.HOMEBREW_DOWNLOAD_CONCURRENCY, '1');
  controlled.handles[0].emitData('curl: (35) LibreSSL SSL_connect: SSL_ERROR_SYSCALL in connection to downloads.claude.ai:443\nError: Download failed on Cask \'claude-code\'\n');
  controlled.handles[0].emitExit(1);
  const failedBrew = mgr.getSession(brewSess.installId);
  assert.equal(failedBrew.status, 'failed');
  assert.match(failedBrew.error, /代理节点/);
  assert.match(failedBrew.error, /断点续传/);

  // 2. preferredBinDir is prepended to PATH and locks resolved npm binary to that exact directory
  const fnmBinDir = '/Users/dev/Library/Application Support/fnm/node-versions/v22.14.0/installation/bin';
  const npmSess = mgr.startUpgrade('gemini-cli', {
    command: 'npm install -g @google/gemini-cli@latest',
    preferredBinDir: fnmBinDir,
  });
  const npmPath = controlled.handles[1].input.env.PATH;
  assert.equal(npmPath.split(':')[0], fnmBinDir);
  assert.equal(controlled.handles[1].input.binary, `${fnmBinDir}/npm`);
  mgr.cancelInstall(npmSess.installId);

  // 3. P2-2: Brew HTTP 404 / 503 / timeout / generic cask errors must not be misdiagnosed as TLS/proxy handshake errors
  const brew404 = mgr.startUpgrade('claude-code', {
    command: 'brew upgrade --cask claude-code',
    verifiedBrewPackage: 'claude-code',
  });
  controlled.handles[2].emitData('curl: (22) The requested URL returned error: 404\nError: Download failed on Cask \'claude-code\' with message: Download failed: https://example.com/claude\n');
  controlled.handles[2].emitExit(1);
  const failed404 = mgr.getSession(brew404.installId);
  assert.match(failed404.error, /HTTP 404/);
  assert.doesNotMatch(failed404.error, /TLS|切换代理/);

  const brew503 = mgr.startUpgrade('claude-code', {
    command: 'brew upgrade --cask claude-code',
    verifiedBrewPackage: 'claude-code',
  });
  controlled.handles[3].emitData('curl: (22) The requested URL returned error: 503\nError: Download failed on Cask \'claude-code\'\n');
  controlled.handles[3].emitExit(1);
  assert.match(mgr.getSession(brew503.installId).error, /HTTP 503/);

  const brewGeneric = mgr.startUpgrade('claude-code', {
    command: 'brew upgrade --cask claude-code',
    verifiedBrewPackage: 'claude-code',
  });
  controlled.handles[4].emitData('Error: Download failed on Cask \'claude-code\' with message: Download failed: https://example.com/claude\n');
  controlled.handles[4].emitExit(1);
  const failedGeneric = mgr.getSession(brewGeneric.installId);
  assert.match(failedGeneric.error, /安装包下载失败/);
  assert.doesNotMatch(failedGeneric.error, /TLS/);
});

test('P1-2 regression: CliInstallManager strictly locks npm upgrade to owning Node installation and refuses cross-version fallback', t => {
  const root = mkdtempSync(join(tmpdir(), 'cli-installer-strict-npm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hostNvmBin = join(root, '.nvm', 'versions', 'node', 'v24.14.0', 'bin');
  const fnmV20Bin = join(root, 'fnm', 'node-versions', 'v20.0.0', 'installation', 'bin');
  const fnmV22Install = join(root, 'fnm', 'node-versions', 'v22.0.0', 'installation');
  const fnmV22Bin = join(fnmV22Install, 'bin');
  const fnmV22Mod = join(fnmV22Install, 'lib', 'node_modules', '@google', 'gemini-cli', 'dist');
  const localBin = join(root, '.local', 'bin');

  mkdirSync(hostNvmBin, { recursive: true });
  mkdirSync(fnmV20Bin, { recursive: true });
  mkdirSync(fnmV22Bin, { recursive: true });
  mkdirSync(fnmV22Mod, { recursive: true });
  mkdirSync(localBin, { recursive: true });

  // Host nvm has npm, localBin ALSO has an unrelated npm, fnm v22 has its own npm, fnm v20 is MISSING npm
  for (const p of [join(hostNvmBin, 'npm'), join(localBin, 'npm'), join(fnmV22Bin, 'npm'), join(fnmV22Bin, 'node'), join(fnmV20Bin, 'node')]) {
    writeFileSync(p, '#!/bin/sh\necho 10.9.0\n', { mode: 0o755 });
    chmodSync(p, 0o755);
  }
  const realGeminiEntry = join(fnmV22Mod, 'index.js');
  writeFileSync(realGeminiEntry, '#!/usr/bin/env node\n', { mode: 0o755 });
  chmodSync(realGeminiEntry, 0o755);
  const localGeminiSymlink = join(localBin, 'gemini');
  symlinkSync(realGeminiEntry, localGeminiSymlink);

  const updater = new CliUpdateManager({
    env: { HOME: root, PATH: `${localBin}:${hostNvmBin}` },
  });
  const controlled = createControlledSpawn();
  const installer = new CliInstallManager({
    env: { HOME: root, PATH: `${localBin}:${hostNvmBin}` },
    spawnRunner: controlled.spawnRunner,
  });

  // Scenario A: ~/.local/bin/gemini -> fnm v22 package, while ~/.local/bin/npm also exists -> must select fnm v22 npm, NOT ~/.local/bin/npm
  const planA = updater.resolvePlanForTarget({
    engine: 'gemini-cli',
    installed: true,
    selectedPath: localGeminiSymlink,
    realPath: realGeminiEntry,
  });
  assert.equal(planA.canUpgradeInApp, true);
  assert.equal(planA.preferredBinDir, fnmV22Bin);
  assert.equal(planA.verifiedNpmBinary, join(fnmV22Bin, 'npm'));

  const sessA = installer.startUpgrade('gemini-cli', {
    command: planA.upgradeCommand,
    preferredBinDir: planA.preferredBinDir,
    verifiedNpmBinary: planA.verifiedNpmBinary,
  });
  assert.equal(controlled.handles[0].input.binary, join(fnmV22Bin, 'npm'));
  assert.equal(controlled.handles[0].input.env.npm_config_prefix, fnmV22Install);
  installer.cancelInstall(sessA.installId);

  // Scenario B: CLI in fnm v20 where v20/bin/npm is missing -> plan refuses upgrade AND installer throws 409 instead of falling back to host nvm v24 npm
  const v20Gemini = join(fnmV20Bin, 'gemini');
  writeFileSync(v20Gemini, '#!/usr/bin/env node\n', { mode: 0o755 });
  chmodSync(v20Gemini, 0o755);
  const planB = updater.resolvePlanForTarget({
    engine: 'gemini-cli',
    installed: true,
    selectedPath: v20Gemini,
    realPath: v20Gemini,
  });
  assert.equal(planB.canUpgradeInApp, false);
  assert.match(planB.reason, /缺少可执行 npm/);

  assert.throws(
    () => installer.startUpgrade('gemini-cli', {
      command: 'npm install -g @google/gemini-cli@latest',
      preferredBinDir: fnmV20Bin,
    }),
    err => err.status === 409 && /缺少可执行 npm/.test(err.message),
  );
  assert.equal(controlled.handles.length, 1, 'must never spawn fallback nvm v24 npm');
});
