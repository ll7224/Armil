import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliScanner } from '../src/task-center/cli-scanner.ts';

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
