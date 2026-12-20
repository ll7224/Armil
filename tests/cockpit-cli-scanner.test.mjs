import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliScanner } from '../src/task-center/cli-scanner.ts';
import { readCodexBinaryVersion, resolveCodexBinary } from '../src/task-center/codex-bin.ts';
import { buildHostSearchDirs, clearHostSearchDirsCache } from '../src/task-center/probe-env.ts';

function makeFakeBin(dir, name, versionText) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\necho "${versionText}"\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

test('AP-02: CliScanner detects installed CLIs, versions, host auth, and respects engine subset', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ap02-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  const homeDir = join(root, 'home');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  mkdirSync(join(homeDir, '.codex'), { recursive: true });
  mkdirSync(join(homeDir, '.gemini', 'antigravity-cli'), { recursive: true });

  const claudeBin = makeFakeBin(binDir, 'claude', '2.1.311 (Claude Code)');
  const agyBin = makeFakeBin(binDir, 'agy', '1.5.21');
  // codex intentionally absent!

  writeFileSync(join(homeDir, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"tok"}}');
  writeFileSync(join(homeDir, '.codex', 'config.toml'), 'model_provider = "relay"\n[model_providers.relay]\nbase_url = "http://127.0.0.1:8317/v1"\n');
  writeFileSync(join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), '{"access_token":"tok"}');

  const scanner = new CliScanner({
    env: { PATH: binDir, HOME: homeDir },
    platform: 'linux',
    includeMacAppBundles: false,
    agyAuth: {
      readMetadataFingerprint: async () => 'file:1:1',
      readActiveAuth: async () => ({ source: 'file', metadataFingerprint: 'file:1:1' }),
    },
  });

  const all = await scanner.scan();
  assert.equal(all.length, 3);
  const claude = all.find(e => e.engine === 'claude-code');
  const codex = all.find(e => e.engine === 'codex');
  const agy = all.find(e => e.engine === 'agy');

  assert.equal(claude.installed, true);
  assert.equal(claude.selectedPath, claudeBin);
  assert.equal(claude.version, '2.1.311');
  assert.equal(claude.hostAuthDetected, 'oauth');

  assert.equal(codex.installed, false);
  assert.equal(codex.hostAuthDetected, 'relay');
  assert.ok(codex.installHint.command.includes('codex'));

  assert.equal(agy.installed, true);
  assert.equal(agy.selectedPath, agyBin);
  assert.equal(agy.version, '1.5.21');
  assert.deepEqual(agy.suggestedCommand, [agyBin, 'acp']);
  assert.equal(agy.hostAuthDetected, 'oauth');

  // Subset scan only scans requested engines
  const subset = await scanner.scan(['agy'], { force: true });
  assert.deepEqual(subset.map(e => e.engine), ['agy']);

  // Custom command test
  const okRes = await scanner.testCommand('agy', [agyBin, 'acp']);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.version, '1.5.21');
  const failRes = await scanner.testCommand('codex', ['/nonexistent/codex']);
  assert.equal(failRes.ok, false);
});

test('CliScanner discovers user-managed npm-global and bun bin dirs aligned with CliInstallManager', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-scan-userdirs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const npmGlobalBin = join(homeDir, '.npm-global', 'bin');
  const bunBin = join(homeDir, '.bun', 'bin');
  mkdirSync(npmGlobalBin, { recursive: true });
  mkdirSync(bunBin, { recursive: true });

  const ompBin = makeFakeBin(npmGlobalBin, 'omp', '19.7.0');
  const piBin = makeFakeBin(bunBin, 'pi', '1.10.0');

  const scanner = new CliScanner({
    env: { PATH: '', HOME: homeDir },
    platform: 'linux',
    includeMacAppBundles: false,
  });
  const res = await scanner.scan(['omp', 'pi'], { force: true });
  const omp = res.find(e => e.engine === 'omp');
  const pi = res.find(e => e.engine === 'pi');
  assert.equal(omp.installed, true);
  assert.equal(omp.selectedPath, ompBin);
  assert.equal(omp.version, '19.7.0');
  assert.equal(pi.installed, true);
  assert.equal(pi.selectedPath, piBin);
  assert.equal(pi.version, '1.10.0');
});

test('CliScanner and resolveCodexBinary discover CLIs under fnm (macOS space path, multi-version, and fnm_multishells normalization)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-scan-fnm-'));
  t.after(() => {
    clearHostSearchDirsCache();
    rmSync(root, { recursive: true, force: true });
  });
  const homeDir = join(root, 'home');
  const fnmRoot = join(homeDir, 'Library', 'Application Support', 'fnm');
  const v20Install = join(fnmRoot, 'node-versions', 'v20.18.0', 'installation');
  const v20Bin = join(v20Install, 'bin');
  const v22Install = join(fnmRoot, 'node-versions', 'v22.14.0', 'installation');
  const v22Bin = join(v22Install, 'bin');
  const aliasesDir = join(fnmRoot, 'aliases');
  const multishellDir = join(root, 'tmp', 'fnm_multishells');

  mkdirSync(v20Bin, { recursive: true });
  mkdirSync(v22Bin, { recursive: true });
  mkdirSync(aliasesDir, { recursive: true });
  mkdirSync(multishellDir, { recursive: true });

  // default -> v20, while gemini & codex are installed under v22 (non-default) and claude under v20 (default)
  symlinkSync(v20Install, join(aliasesDir, 'default'));
  const multishellLink = join(multishellDir, '43210_1700000000000');
  symlinkSync(v20Install, multishellLink);

  // Fake node in v22/bin that outputs version when invoked via `#!/usr/bin/env node`
  const v22Node = join(v22Bin, 'node');
  writeFileSync(v22Node, '#!/bin/sh\necho "0.18.5"\n', { mode: 0o755 });
  chmodSync(v22Node, 0o755);

  const v20Claude = makeFakeBin(v20Bin, 'claude', '2.1.352 (Claude Code)');
  const v22Gemini = join(v22Bin, 'gemini');
  writeFileSync(v22Gemini, '#!/usr/bin/env node\nconsole.log("0.18.5");\n', { mode: 0o755 });
  chmodSync(v22Gemini, 0o755);
  const v22Codex = makeFakeBin(v22Bin, 'codex', 'codex-cli 0.179.0');

  // 1. Empty PATH (simulates packaged Armil.app where zsh -lc skipped ~/.zshrc)
  const scannerEmptyPath = new CliScanner({
    env: { PATH: '', HOME: homeDir },
    platform: 'darwin',
    includeMacAppBundles: false,
    includeExecDir: false,
  });
  const res = await scannerEmptyPath.scan(['claude-code', 'gemini-cli', 'codex'], { force: true });
  const claude = res.find(e => e.engine === 'claude-code');
  const gemini = res.find(e => e.engine === 'gemini-cli');
  const codex = res.find(e => e.engine === 'codex');

  assert.equal(claude.installed, true);
  assert.equal(realpathSync(claude.selectedPath), realpathSync(v20Claude));
  assert.equal(claude.version, '2.1.352');

  assert.equal(gemini.installed, true);
  assert.equal(realpathSync(gemini.selectedPath), realpathSync(v22Gemini));
  assert.equal(gemini.version, '0.18.5', '#!/usr/bin/env node must resolve sibling v22 node even when PATH is empty');

  assert.equal(codex.installed, true);
  assert.equal(realpathSync(codex.selectedPath), realpathSync(v22Codex));
  assert.equal(codex.version, '0.179.0');

  // resolveCodexBinary also discovers codex under fnm with empty PATH
  const resolvedCodex = resolveCodexBinary({ PATH: '', HOME: homeDir }, { platform: 'darwin', includeMacAppBundles: false });
  assert.equal(realpathSync(resolvedCodex), realpathSync(v22Codex));

  // 2. Ephemeral fnm_multishells path in PATH must be normalized to durable installation/bin path
  const scannerWithMultishell = new CliScanner({
    env: { PATH: join(multishellLink, 'bin'), HOME: homeDir },
    platform: 'darwin',
    includeMacAppBundles: false,
    includeExecDir: false,
  });
  const msEntry = await scannerWithMultishell.scanOne('claude-code', { force: true });
  assert.equal(msEntry.installed, true);
  assert.ok(!msEntry.selectedPath.includes('fnm_multishells'), `selectedPath must not persist fnm_multishells: ${msEntry.selectedPath}`);
  assert.equal(realpathSync(msEntry.selectedPath), realpathSync(v20Claude));
});

test('CliScanner discovers nvm (recursive lts alias), mise, asdf, nodenv, pnpm (Library/pnpm), and custom ~/.npmrc prefix, and defers bundled App runtime', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-scan-vm-matrix-'));
  t.after(() => {
    clearHostSearchDirsCache();
    rmSync(root, { recursive: true, force: true });
  });
  const homeDir = join(root, 'home');

  // nvm with recursive alias: default -> lts/* -> lts/jod -> v22.14.0
  const nvmRoot = join(homeDir, '.nvm');
  const nvmV22Bin = join(nvmRoot, 'versions', 'node', 'v22.14.0', 'bin');
  const nvmV24Bin = join(nvmRoot, 'versions', 'node', 'v24.1.0', 'bin');
  mkdirSync(join(nvmRoot, 'alias', 'lts'), { recursive: true });
  mkdirSync(nvmV22Bin, { recursive: true });
  mkdirSync(nvmV24Bin, { recursive: true });
  writeFileSync(join(nvmRoot, 'alias', 'default'), 'lts/*\n');
  writeFileSync(join(nvmRoot, 'alias', 'lts', '*'), 'lts/jod\n');
  writeFileSync(join(nvmRoot, 'alias', 'lts', 'jod'), 'v22.14.0\n');
  const nvmClaudeDefault = makeFakeBin(nvmV22Bin, 'claude', '2.1.300');
  makeFakeBin(nvmV24Bin, 'claude', '2.1.350');

  // mise shims
  const miseShims = join(homeDir, '.local', 'share', 'mise', 'shims');
  mkdirSync(miseShims, { recursive: true });
  const miseQwen = makeFakeBin(miseShims, 'qwen', '0.9.4');

  // asdf shims
  const asdfShims = join(homeDir, '.asdf', 'shims');
  mkdirSync(asdfShims, { recursive: true });
  const asdfKimi = makeFakeBin(asdfShims, 'kimi', '1.2.3');

  // nodenv shims
  const nodenvShims = join(homeDir, '.nodenv', 'shims');
  mkdirSync(nodenvShims, { recursive: true });
  const nodenvCline = makeFakeBin(nodenvShims, 'cline', '3.4.5');

  // pnpm macOS Library/pnpm
  const pnpmDir = join(homeDir, 'Library', 'pnpm');
  mkdirSync(pnpmDir, { recursive: true });
  const pnpmOmp = makeFakeBin(pnpmDir, 'omp', '19.8.0');

  // custom ~/.npmrc prefix
  const customNpmPrefix = join(root, 'custom-npm');
  mkdirSync(join(customNpmPrefix, 'bin'), { recursive: true });
  writeFileSync(join(homeDir, '.npmrc'), `prefix="${customNpmPrefix}"\n`);
  const npmrcPi = makeFakeBin(join(customNpmPrefix, 'bin'), 'pi', '1.12.0');

  // Bundled app dir in PATH must be ordered AFTER user version managers
  const bundledDir = '/Applications/Armil.app/Contents/Resources/core/bin';
  const dirs = buildHostSearchDirs(
    { PATH: `${bundledDir}:/usr/bin`, HOME: homeDir },
    { platform: 'darwin', includeSystemFallback: true, bypassCache: true },
  );
  assert.ok(dirs.indexOf(nvmV22Bin) >= 0 && dirs.indexOf(nvmV22Bin) < dirs.indexOf(nvmV24Bin), 'nvm alias/default should precede other nvm versions');
  assert.ok(dirs.indexOf(nvmV22Bin) < dirs.indexOf(bundledDir), 'user nvm dir must precede bundled Armil.app runtime');

  const scanner = new CliScanner({
    env: { PATH: '', HOME: homeDir },
    platform: 'darwin',
    includeMacAppBundles: false,
    includeExecDir: false,
  });
  const res = await scanner.scan(['claude-code', 'qwen', 'kimi', 'cline', 'omp', 'pi'], { force: true });
  assert.equal(res.find(e => e.engine === 'claude-code').selectedPath, nvmClaudeDefault);
  assert.equal(res.find(e => e.engine === 'qwen').selectedPath, miseQwen);
  assert.equal(res.find(e => e.engine === 'kimi').selectedPath, asdfKimi);
  assert.equal(res.find(e => e.engine === 'cline').selectedPath, nodenvCline);
  assert.equal(res.find(e => e.engine === 'omp').selectedPath, pnpmOmp);
  assert.equal(res.find(e => e.engine === 'pi').selectedPath, npmrcPi);
});

test('P1-3, P1-4, P2-1, P2-3, P2-4 regressions: codex sync/async parity, broken shim fallback, shared dispatcher cache, >24 nvm versions, and third-party .app PATH priority', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-scan-regressions-'));
  t.after(() => {
    clearHostSearchDirsCache();
    rmSync(root, { recursive: true, force: true });
  });

  // --- P1-3: Sync resolveCodexBinary vs async CliScanner.scanOne parity under GUI minimal PATH ---
  {
    const home = join(root, 'p1-3-home');
    const pathBin = join(root, 'p1-3-path-bin');
    const fnmBin = join(home, 'Library', 'Application Support', 'fnm', 'node-versions', 'v22.14.0', 'installation', 'bin');
    mkdirSync(pathBin, { recursive: true });
    mkdirSync(fnmBin, { recursive: true });

    // Older standalone binary in PATH (29.0.0)
    makeFakeBin(pathBin, 'codex', 'codex-cli 29.0.0');
    // Newer shebang binary in fnm (30.0.0) that REQUIRES sibling fnm `node` in PATH to succeed
    writeFileSync(join(fnmBin, 'node'), '#!/bin/sh\necho "codex-cli 30.0.0"\n', { mode: 0o755 });
    chmodSync(join(fnmBin, 'node'), 0o755);
    const fnmCodex = join(fnmBin, 'codex');
    writeFileSync(fnmCodex, '#!/usr/bin/env node\nconsole.log("codex-cli 30.0.0");\n', { mode: 0o755 });
    chmodSync(fnmCodex, 0o755);

    // Transient failure before node exists must not permanently poison sync spawnVersionCache
    const transientBin = join(root, 'p1-3-transient', 'codex');
    mkdirSync(join(root, 'p1-3-transient'), { recursive: true });
    writeFileSync(transientBin, '#!/usr/bin/env __missing_interp_xyz__\n', { mode: 0o755 });
    chmodSync(transientBin, 0o755);
    assert.equal(readCodexBinaryVersion(transientBin, { env: { PATH: '/usr/bin:/bin', HOME: home }, platform: 'darwin' }), undefined);

    const env = { PATH: `${pathBin}:/usr/bin:/bin`, HOME: home };
    const scanner = new CliScanner({
      env,
      platform: 'darwin',
      includeMacAppBundles: false,
      includeExecDir: false,
    });
    const scanned = await scanner.scanOne('codex', { force: true });
    const resolved = resolveCodexBinary(env, { platform: 'darwin', includeMacAppBundles: false });

    assert.equal(scanned.version, '30.0.0');
    assert.equal(realpathSync(scanned.selectedPath), realpathSync(fnmCodex));
    assert.equal(realpathSync(resolved), realpathSync(fnmCodex), 'sync resolveCodexBinary must match async CliScanner');
  }

  // --- P1-4: Broken unactivated mise shim must lose to working direct node install binary ---
  {
    const home = join(root, 'p1-4-home');
    const miseShims = join(home, '.local', 'share', 'mise', 'shims');
    const miseNodeBin = join(home, '.local', 'share', 'mise', 'installs', 'node', '22.0.0', 'bin');
    mkdirSync(miseShims, { recursive: true });
    mkdirSync(miseNodeBin, { recursive: true });

    const brokenShim = join(miseShims, 'gemini');
    writeFileSync(brokenShim, '#!/bin/sh\necho "mise ERROR: No version set" >&2\nexit 1\n', { mode: 0o755 });
    chmodSync(brokenShim, 0o755);
    const workingGemini = makeFakeBin(miseNodeBin, 'gemini', '7.8.9');

    const scanner = new CliScanner({
      env: { PATH: '/usr/bin:/bin', HOME: home },
      platform: 'darwin',
      includeMacAppBundles: false,
      includeExecDir: false,
    });
    const entry = await scanner.scanOne('gemini-cli', { force: true });
    assert.equal(entry.installed, true);
    assert.equal(entry.selectedPath, workingGemini);
    assert.equal(entry.version, '7.8.9');
    assert.equal(entry.versionProbe, 'ok');
  }

  // --- P2-1: Different CLIs pointing to the same shared shim dispatcher must not share cached versions ---
  {
    const home = join(root, 'p2-1-home');
    const voltaBin = join(home, '.volta', 'bin');
    const dispatcherDir = join(root, 'p2-1-dispatcher');
    mkdirSync(voltaBin, { recursive: true });
    mkdirSync(dispatcherDir, { recursive: true });

    const dispatcher = join(dispatcherDir, 'volta-shim');
    writeFileSync(
      dispatcher,
      '#!/bin/sh\ncase "$(basename "$0")" in\n  claude) echo "1.1.0" ;;\n  gemini) echo "23.0.0" ;;\n  *) exit 1 ;;\nesac\n',
      { mode: 0o755 },
    );
    chmodSync(dispatcher, 0o755);
    symlinkSync(dispatcher, join(voltaBin, 'claude'));
    symlinkSync(dispatcher, join(voltaBin, 'gemini'));

    const scanner = new CliScanner({
      env: { PATH: '/usr/bin:/bin', HOME: home },
      platform: 'darwin',
      includeMacAppBundles: false,
      includeExecDir: false,
    });
    const claude = await scanner.scanOne('claude-code', { force: true });
    const gemini = await scanner.scanOne('gemini-cli', { force: true });
    assert.equal(claude.version, '1.1.0');
    assert.equal(gemini.version, '23.0.0', 'gemini must not inherit cached version 1.1.0 from shared dispatcher realPath');
  }

  // --- P2-3: >24 nvm Node versions with alias/default pointing to the oldest version ---
  {
    const home = join(root, 'p2-3-home');
    const nvmRoot = join(home, '.nvm');
    mkdirSync(join(nvmRoot, 'alias'), { recursive: true });
    const oldestBin = join(nvmRoot, 'versions', 'node', 'v18.20.0', 'bin');
    mkdirSync(oldestBin, { recursive: true });
    for (let minor = 0; minor < 25; minor++) {
      mkdirSync(join(nvmRoot, 'versions', 'node', `v20.${minor}.0`, 'bin'), { recursive: true });
    }
    writeFileSync(join(nvmRoot, 'alias', 'default'), 'v18.20.0\n');
    const oldestClaude = makeFakeBin(oldestBin, 'claude', '2.1.352');

    const scanner = new CliScanner({
      env: { PATH: '', HOME: home },
      platform: 'darwin',
      includeMacAppBundles: false,
      includeExecDir: false,
    });
    const entry = await scanner.scanOne('claude-code', { force: true });
    assert.equal(entry.installed, true);
    assert.equal(entry.selectedPath, oldestClaude);
    assert.equal(entry.version, '2.1.352');
  }

  // --- P2-4: Explicit third-party .app/Contents/Resources/... in PATH must keep priority over fnm ---
  {
    const home = join(root, 'p2-4-home');
    const otherAppBin = join(root, 'Applications', 'CustomSuite.app', 'Contents', 'Resources', 'bin');
    const armilBundledBin = join(root, 'Applications', 'Armil.app', 'Contents', 'Resources', 'core', 'bin');
    const fnmBin = join(home, 'Library', 'Application Support', 'fnm', 'node-versions', 'v22.0.0', 'installation', 'bin');
    mkdirSync(otherAppBin, { recursive: true });
    mkdirSync(armilBundledBin, { recursive: true });
    mkdirSync(fnmBin, { recursive: true });

    const appGemini = makeFakeBin(otherAppBin, 'gemini', '3.2.1');
    makeFakeBin(fnmBin, 'gemini', '2.0.0');

    const dirs = buildHostSearchDirs(
      { PATH: `${armilBundledBin}:${otherAppBin}:/usr/bin`, HOME: home },
      { platform: 'darwin', bypassCache: true },
    );
    assert.ok(dirs.indexOf(otherAppBin) < dirs.indexOf(fnmBin), 'third-party .app dir in PATH must stay ahead of fnm');
    assert.ok(dirs.indexOf(fnmBin) < dirs.indexOf(armilBundledBin), 'Armil own bundled runtime must stay behind fnm');

    const scanner = new CliScanner({
      env: { PATH: `${armilBundledBin}:${otherAppBin}:/usr/bin`, HOME: home },
      platform: 'darwin',
      includeMacAppBundles: false,
      includeExecDir: false,
    });
    const entry = await scanner.scanOne('gemini-cli', { force: true });
    assert.equal(entry.selectedPath, appGemini);
    assert.equal(entry.version, '3.2.1');
  }
});
