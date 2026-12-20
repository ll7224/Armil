import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CliUpdateManager,
  appendNpmLatestTag,
  buildNpmUpgradeCommand,
  compareCliVersion,
  detectInstallOrigin,
  inferVersionSourceFromCommand,
  resolveUpgradePlan,
} from '../src/task-center/cli-updater.ts';
import { getBuiltinAgentSpec } from '../src/task-center/engines/index.ts';

test('detectInstallOrigin accurately classifies Homebrew, npm, uv, App Bundle, script, and custom installs', () => {
  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/opt/homebrew/bin/claude',
      realPath: '/opt/homebrew/Caskroom/claude-code/2.1.332/claude',
      spec: getBuiltinAgentSpec('claude-code'),
    }),
    { origin: 'homebrew-cask', packageName: 'claude-code' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/opt/homebrew/bin/opencode',
      realPath: '/opt/homebrew/Cellar/opencode/2.5.1/bin/opencode',
      spec: getBuiltinAgentSpec('opencode'),
    }),
    { origin: 'homebrew-formula', packageName: 'opencode' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Users/dev/.nvm/versions/node/v24.0.0/bin/omp',
      realPath: '/Users/dev/.nvm/versions/node/v24.0.0/lib/node_modules/@oh-my-pi/pi-coding-agent/bin/omp.js',
      spec: getBuiltinAgentSpec('omp'),
    }),
    { origin: 'npm', packageName: '@oh-my-pi/pi-coding-agent' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Users/dev/.bun/bin/pi',
      realPath: '/Users/dev/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/bin/pi.js',
      spec: getBuiltinAgentSpec('pi'),
    }),
    { origin: 'bun', packageName: '@earendil-works/pi-coding-agent' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Users/dev/Library/pnpm/omp',
      realPath: '/Users/dev/Library/pnpm/global/5/.pnpm/@oh-my-pi+pi-coding-agent@19.7.0/node_modules/@oh-my-pi/pi-coding-agent/bin/omp.js',
      spec: getBuiltinAgentSpec('omp'),
    }),
    { origin: 'pnpm', packageName: '@oh-my-pi/pi-coding-agent' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Users/dev/.local/bin/vibe',
      realPath: '/Users/dev/.local/share/uv/tools/mistral-vibe/bin/vibe',
      spec: getBuiltinAgentSpec('vibe'),
    }),
    { origin: 'uv', packageName: 'mistral-vibe' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Applications/Codex.app/Contents/Resources/codex',
      realPath: '/Applications/Codex.app/Contents/Resources/codex',
      spec: getBuiltinAgentSpec('codex'),
    }),
    { origin: 'app-bundle' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Users/dev/.local/bin/codex',
      realPath: '/Users/dev/.codex/packages/standalone/releases/0.177.4-aarch64-apple-darwin/bin/codex',
      spec: getBuiltinAgentSpec('codex'),
    }),
    { origin: 'standalone' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Users/dev/.local/bin/agy',
      realPath: '/Users/dev/.local/bin/agy',
      spec: getBuiltinAgentSpec('agy'),
    }),
    { origin: 'script' },
  );

  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/usr/local/bin/dsh',
      hasCustomCommand: true,
      spec: getBuiltinAgentSpec('dsh'),
    }),
    { origin: 'custom' },
  );
});

test('compareCliVersion handles SemVer, prereleases, 2-part versions, dates, and Homebrew build suffixes', () => {
  assert.ok(compareCliVersion('1.2.0', '1.2.1') < 0);
  assert.ok(compareCliVersion('1.10.0', '1.2.9') > 0);
  assert.equal(compareCliVersion('v2.1.332', '2.1.332'), 0);
  assert.ok(compareCliVersion('0.3.0-rc.2', '0.3.0') < 0);
  assert.ok(compareCliVersion('0.3.0-rc.2', '0.3.0-rc.10') < 0);
  assert.ok(compareCliVersion('2026.12.11', '2026.12.12') < 0);
  assert.ok(compareCliVersion('4327.4', '4327.5') < 0);
  assert.equal(compareCliVersion('1.2.3,4567', '1.2.3'), 0);
  assert.equal(compareCliVersion('not-a-ver', '1.2.3'), null);
});

test('buildNpmUpgradeCommand and inferVersionSourceFromCommand preserve scoped packages and multi-package presets', () => {
  assert.equal(appendNpmLatestTag('@oh-my-pi/pi-coding-agent'), '@oh-my-pi/pi-coding-agent@latest');
  assert.equal(appendNpmLatestTag('cline@1.0.0'), 'cline@1.0.0');
  assert.equal(
    buildNpmUpgradeCommand('npm install -g @ampcode/cli amp-acp'),
    'npm install -g @ampcode/cli@latest amp-acp@latest',
  );
  assert.deepEqual(
    inferVersionSourceFromCommand(getBuiltinAgentSpec('omp').meta.installHint),
    { kind: 'npm', package: '@oh-my-pi/pi-coding-agent' },
  );
  assert.deepEqual(
    inferVersionSourceFromCommand(getBuiltinAgentSpec('amp').meta.installHint),
    { kind: 'npm', package: '@ampcode/cli' },
  );
  assert.deepEqual(
    inferVersionSourceFromCommand(getBuiltinAgentSpec('goose').meta.installHint),
    { kind: 'brew-formula', name: 'block-goose-cli' },
  );
  assert.deepEqual(
    inferVersionSourceFromCommand(getBuiltinAgentSpec('devin').meta.installHint),
    { kind: 'brew-cask', name: 'devin-cli' },
  );
  assert.deepEqual(
    inferVersionSourceFromCommand(getBuiltinAgentSpec('vibe').meta.installHint),
    { kind: 'pypi', package: 'mistral-vibe' },
  );
  assert.deepEqual(
    inferVersionSourceFromCommand(getBuiltinAgentSpec('zcode').meta.installHint),
    { kind: 'unsupported' },
  );
  assert.deepEqual(
    inferVersionSourceFromCommand(getBuiltinAgentSpec('trae').meta.installHint),
    { kind: 'unsupported' },
  );
});

test('resolveUpgradePlan prevents cross-channel dual installs and respects Homebrew / App Bundle / manualOnly boundaries', () => {
  // Homebrew Cask claude-code uses brew upgrade --cask claude-code instead of npm
  const brewClaude = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('claude-code'),
    selectedPath: '/opt/homebrew/bin/claude',
    realPath: '/opt/homebrew/Caskroom/claude-code/2.1.332/claude',
    env: { PATH: '' },
  });
  assert.equal(brewClaude.installOrigin, 'homebrew-cask');
  assert.equal(brewClaude.originPackage, 'claude-code');
  assert.equal(brewClaude.upgradeCommand, 'brew upgrade --cask claude-code');
  assert.deepEqual(brewClaude.versionSource, { kind: 'brew-cask', name: 'claude-code' });

  // App Bundle Codex cannot be overwritten in-app when no package-managed candidate exists
  const appCodex = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('codex'),
    selectedPath: '/Applications/Codex.app/Contents/Resources/codex',
    realPath: '/Applications/Codex.app/Contents/Resources/codex',
    env: { PATH: '' },
  });
  assert.equal(appCodex.installOrigin, 'app-bundle');
  assert.equal(appCodex.canUpgradeInApp, false);
  assert.match(appCodex.reason, /Codex\.app/);
  assert.match(appCodex.reason, /桌面应用/);

  // Multi-candidate Codex (ChatGPT.app selected for newer alpha + existing npm/brew candidate) upgrades the existing package cleanly
  const multiCandCodex = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('codex'),
    selectedPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    realPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    candidates: [
      {
        path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        realPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        version: '0.178.0-alpha.5',
      },
      {
        path: '/Users/dev/.nvm/versions/node/v24/bin/codex',
        realPath: '/Users/dev/.nvm/versions/node/v24/lib/node_modules/@openai/codex/bin/codex.js',
        version: '0.177.0',
      },
    ],
    env: { PATH: process.env.PATH },
  });
  assert.equal(multiCandCodex.installOrigin, 'npm');
  assert.equal(multiCandCodex.canUpgradeInApp, true);
  assert.equal(multiCandCodex.upgradeCommand, 'npm install -g @openai/codex@latest');

  // Multi-candidate Codex (ChatGPT.app alpha + official standalone ~/.codex/packages/standalone) upgrades via codex update
  const standaloneReal = '/Users/dev/.codex/packages/standalone/releases/0.177.4-aarch64-apple-darwin/bin/codex';
  const standaloneCandCodex = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('codex'),
    selectedPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    realPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    candidates: [
      {
        path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        realPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        version: '0.178.0-alpha.5',
      },
      {
        path: '/Users/dev/.local/bin/codex',
        realPath: standaloneReal,
        version: '0.177.4',
      },
    ],
    env: { PATH: '' },
  });
  assert.equal(standaloneCandCodex.installOrigin, 'standalone');
  assert.equal(standaloneCandCodex.canUpgradeInApp, true);
  assert.equal(standaloneCandCodex.verifiedStandaloneBinary, standaloneReal);
  assert.equal(standaloneCandCodex.upgradeCommand, `${standaloneReal} update`);

  // Legacy uv Kimi CLI blocks cross-channel overwrite against new npm preset
  const legacyUvKimi = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('kimi'),
    selectedPath: '/Users/dev/.local/bin/kimi',
    realPath: '/Users/dev/.local/share/uv/tools/kimi-cli/bin/kimi',
    env: { PATH: '' },
  });
  assert.equal(legacyUvKimi.installOrigin, 'uv');
  assert.equal(legacyUvKimi.canUpgradeInApp, false);
  assert.match(legacyUvKimi.reason, /旧版 uv/);

  // manualOnly preset (zcode) cannot upgrade in-app
  const manualZcode = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('zcode'),
    selectedPath: '/usr/local/bin/zcode',
    realPath: '/usr/local/bin/zcode',
    env: { PATH: '' },
  });
  assert.equal(manualZcode.canUpgradeInApp, false);
  assert.match(manualZcode.reason, /手动更新/);

  // M1: unknown origin (e.g. Claude native binary) must NOT overwrite via npm, but exposes claude update for manual copy
  const nativeClaude = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('claude-code'),
    selectedPath: '/Users/dev/.local/bin/claude',
    realPath: '/Users/dev/.local/share/claude/versions/2.1.332',
    env: { PATH: process.env.PATH },
  });
  assert.equal(nativeClaude.installOrigin, 'unknown');
  assert.equal(nativeClaude.canUpgradeInApp, false);
  assert.equal(nativeClaude.upgradeCommand, 'claude update');
  assert.match(nativeClaude.reason, /claude update/);

  // M2: migrated npm package (legacy @mariozechner/pi-coding-agent vs new @earendil-works/pi-coding-agent) blocks upgrade & version mismatch
  const migratedPi = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('pi'),
    selectedPath: '/Users/dev/.nvm/versions/node/v24/bin/pi',
    realPath: '/Users/dev/.nvm/versions/node/v24/lib/node_modules/@mariozechner/pi-coding-agent/bin/pi.js',
    env: { PATH: process.env.PATH },
  });
  assert.equal(migratedPi.installOrigin, 'npm');
  assert.equal(migratedPi.originPackage, '@mariozechner/pi-coding-agent');
  assert.equal(migratedPi.canUpgradeInApp, false);
  assert.deepEqual(migratedPi.versionSource, { kind: 'unsupported' });
  assert.match(migratedPi.reason, /迁移/);

  // M3: third-party Homebrew tap formula does NOT query homebrew-core API
  const tapGoose = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('goose'),
    selectedPath: '/opt/homebrew/bin/goose',
    realPath: '/opt/homebrew/Cellar/goose/1.0.0/bin/goose',
    env: { PATH: process.env.PATH },
    readBrewTap: () => 'block/tap',
  });
  assert.equal(tapGoose.installOrigin, 'homebrew-formula');
  assert.equal(tapGoose.canUpgradeInApp, false);
  assert.deepEqual(tapGoose.versionSource, { kind: 'unsupported' });
  assert.match(tapGoose.reason, /block\/tap/);

  // L2: bun / pnpm global install must NOT upgrade via npm, but exposes same-manager manual command for copy
  const bunPi = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('pi'),
    selectedPath: '/Users/dev/.bun/bin/pi',
    realPath: '/Users/dev/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/bin/pi.js',
    env: { PATH: process.env.PATH },
  });
  assert.equal(bunPi.installOrigin, 'bun');
  assert.equal(bunPi.canUpgradeInApp, false);
  assert.equal(bunPi.upgradeCommand, 'bun add -g @earendil-works/pi-coding-agent@latest');
  assert.match(bunPi.reason, /bun/);
});

test('CliUpdateManager checks npm, Homebrew Cask, PyPI, curl scripts with TTL cache and graceful errors', async () => {
  let fetchCount = 0;
  let nowMs = 1_700_000_000_000;
  const fakeFetch = async url => {
    fetchCount++;
    const s = String(url);
    if (s.includes('registry.npmjs.org/@oh-my-pi%2Fpi-coding-agent/latest')) {
      return new Response(JSON.stringify({ version: '19.7.0' }), { status: 200 });
    }
    if (s.includes('formulae.brew.sh/api/cask/claude-code.json')) {
      return new Response(JSON.stringify({ version: '2.1.348' }), { status: 200 });
    }
    if (s.includes('pypi.org/pypi/mistral-vibe/json')) {
      return new Response(JSON.stringify({ info: { version: '3.2.4' } }), { status: 200 });
    }
    if (s.includes('registry.npmjs.org/@deepseek-ai%2Fdsh/latest')) {
      return new Response('upstream error', { status: 503 });
    }
    return new Response('not found', { status: 404 });
  };

  const updater = new CliUpdateManager({
    fetchFn: fakeFetch,
    now: () => nowMs,
    cacheTtlMs: 15 * 60_000,
  });

  const targets = [
    {
      engine: 'omp',
      installed: true,
      installedVersion: '19.5.0',
      selectedPath: '/Users/dev/.nvm/versions/node/v24/bin/omp',
      realPath: '/Users/dev/.nvm/versions/node/v24/lib/node_modules/@oh-my-pi/pi-coding-agent/bin/omp.js',
    },
    {
      engine: 'claude-code',
      installed: true,
      installedVersion: '2.1.332',
      selectedPath: '/opt/homebrew/bin/claude',
      realPath: '/opt/homebrew/Caskroom/claude-code/2.1.332/claude',
    },
    {
      engine: 'vibe',
      installed: true,
      installedVersion: '3.2.4',
      selectedPath: '/Users/dev/.local/bin/vibe',
      realPath: '/Users/dev/.local/share/uv/tools/mistral-vibe/bin/vibe',
    },
    {
      engine: 'agy',
      installed: true,
      installedVersion: '1.5.21',
      selectedPath: '/Users/dev/.local/bin/agy',
      realPath: '/Users/dev/.local/bin/agy',
    },
    {
      engine: 'dsh',
      installed: true,
      installedVersion: '0.3.0-rc.1',
      selectedPath: '/Users/dev/.nvm/versions/node/v24/bin/dsh',
      realPath: '/Users/dev/.nvm/versions/node/v24/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js',
    },
  ];

  const first = await updater.checkMany(targets);
  assert.equal(fetchCount, 4, 'curl script engine must not trigger HTTP version lookup');

  const omp = first.find(r => r.engine === 'omp');
  assert.equal(omp.status, 'update-available');
  assert.equal(omp.latestVersion, '19.7.0');
  assert.equal(omp.upgradeCommand, 'npm install -g @oh-my-pi/pi-coding-agent@latest');

  const claude = first.find(r => r.engine === 'claude-code');
  assert.equal(claude.status, 'update-available');
  assert.equal(claude.installOrigin, 'homebrew-cask');
  assert.equal(claude.upgradeCommand, 'brew upgrade --cask claude-code');

  const vibe = first.find(r => r.engine === 'vibe');
  assert.equal(vibe.status, 'up-to-date');

  const agy = first.find(r => r.engine === 'agy');
  assert.equal(agy.status, 'unsupported');
  assert.equal(agy.upgradeCommand, 'curl -fsSL https://antigravity.google/install.sh | bash');

  const dsh = first.find(r => r.engine === 'dsh');
  assert.equal(dsh.status, 'error');
  assert.match(dsh.reason, /503/);

  // Within TTL: repeated checkMany hits cache without re-fetching
  await updater.checkMany(targets);
  assert.equal(fetchCount, 4, 'cached results must not re-fetch within TTL');

  // L5: getCached returns undefined when local version changed or customCommand toggled
  assert.ok(updater.getCached('omp', { installedVersion: '19.5.0', hasCustomCommand: false }));
  assert.equal(updater.getCached('omp', { installedVersion: '19.7.0', hasCustomCommand: false }), undefined);
  assert.equal(updater.getCached('omp', { installedVersion: '19.5.0', hasCustomCommand: true }), undefined);

  // Force refresh bypasses TTL
  await updater.checkOne(targets[0], { force: true });
  assert.equal(fetchCount, 5);

  // After TTL expires, cache misses and refreshes
  nowMs += 16 * 60_000;
  await updater.checkOne(targets[0]);
  assert.equal(fetchCount, 6);
});

test('detectInstallOrigin and resolveUpgradePlan support fnm (with preferredBinDir) and safely guard mise/asdf shims', t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-updater-fnm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fnmBinDir = join(root, 'Library', 'Application Support', 'fnm', 'node-versions', 'v22.14.0', 'installation', 'bin');
  const fnmPkgBin = join(root, 'Library', 'Application Support', 'fnm', 'node-versions', 'v22.14.0', 'installation', 'lib', 'node_modules', '@google', 'gemini-cli', 'dist', 'index.js');
  mkdirSync(fnmBinDir, { recursive: true });
  writeFileSync(join(fnmBinDir, 'npm'), '#!/bin/sh\necho 10.9.0\n', { mode: 0o755 });
  chmodSync(join(fnmBinDir, 'npm'), 0o755);

  const fnmSelected = join(fnmBinDir, 'gemini');
  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: fnmSelected,
      realPath: fnmPkgBin,
      spec: getBuiltinAgentSpec('gemini-cli'),
    }),
    { origin: 'npm', packageName: '@google/gemini-cli' },
  );

  // Even when PATH is empty, preferredBinDir lets detectInstallPrereq find sibling npm in the same fnm Node version
  const fnmPlan = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('gemini-cli'),
    selectedPath: fnmSelected,
    realPath: fnmPkgBin,
    env: { PATH: '', HOME: root },
  });
  assert.equal(fnmPlan.installOrigin, 'npm');
  assert.equal(fnmPlan.originPackage, '@google/gemini-cli');
  assert.equal(fnmPlan.preferredBinDir, fnmBinDir);
  assert.equal(fnmPlan.canUpgradeInApp, true);
  assert.equal(fnmPlan.upgradeCommand, 'npm install -g @google/gemini-cli@latest');

  // mise shim not pointing to node_modules is safely blocked with an explicit shim reason
  const miseShimPlan = resolveUpgradePlan({
    spec: getBuiltinAgentSpec('claude-code'),
    selectedPath: '/Users/dev/.local/share/mise/shims/claude',
    realPath: '/Users/dev/.local/share/mise/shims/claude',
    env: { PATH: '', HOME: root },
  });
  assert.equal(miseShimPlan.installOrigin, 'unknown');
  assert.equal(miseShimPlan.canUpgradeInApp, false);
  assert.match(miseShimPlan.reason, /mise shim/);
});

test('a shim pointing to the manager itself never authorizes upgrading the dispatcher', t => {
  const home = mkdtempSync(join(tmpdir(), 'agent-os-mise-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const shims = join(home, '.local/share/mise/shims');
  const cellar = join(home, 'opt/homebrew/Cellar/mise/2026.12.1/bin');
  mkdirSync(shims, { recursive: true });
  mkdirSync(cellar, { recursive: true });
  writeFileSync(join(cellar, 'mise'), '#!/bin/sh\n', { mode: 0o755 });
  const selectedPath = join(shims, 'claude');
  symlinkSync(join(cellar, 'mise'), selectedPath);
  const spec = getBuiltinAgentSpec('claude-code');
  assert.deepEqual(detectInstallOrigin({ selectedPath, spec }), { origin: 'unknown', shimManager: 'mise' });
  for (const [id, entry, realPath] of [
    ['claude-code', selectedPath, realpathSync(selectedPath)],
    ['claude-code', '/Users/dev/.volta/bin/claude', '/opt/homebrew/Cellar/volta/2.0.2/bin/volta-shim'],
    ['gemini-cli', '/home/dev/.asdf/shims/gemini', '/usr/local/lib/node_modules/asdf/bin/asdf'],
    ['agy', '/home/dev/.proto/shims/agy', '/usr/local/bin/proto'],
  ]) {
    const plan = resolveUpgradePlan({ spec: getBuiltinAgentSpec(id), selectedPath: entry, realPath });
    assert.equal(plan.canUpgradeInApp, false);
    assert.equal(plan.verifiedBrewPackage, undefined);
    assert.equal(plan.upgradeCommand, undefined);
    assert.match(plan.reason, /shim/);
  }

  // Counter-example: an npm package whose internal script lives under `node_modules/<pkg>/shims/cli.js` is NOT a version-manager shim
  assert.deepEqual(
    detectInstallOrigin({
      selectedPath: '/Users/dev/.nvm/versions/node/v22.0.0/bin/gemini',
      realPath: '/Users/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@google/gemini-cli/shims/cli.js',
      spec: getBuiltinAgentSpec('gemini-cli'),
    }),
    { origin: 'npm', packageName: '@google/gemini-cli' },
  );
});
