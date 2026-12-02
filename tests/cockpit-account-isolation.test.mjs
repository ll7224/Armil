import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyAccountEnvironment,
  cleanupAccountIsolationDir,
  prepareAccountEnvironment,
} from '../src/task-center/account-isolation.ts';

function baseAccount(overrides) {
  return {
    id: 'acct-1',
    engine: 'claude-code',
    kind: 'oauth',
    label: '测试账号',
    sortOrder: 0,
    enabled: true,
    routeKind: 'official',
    secretConfigured: false,
    status: 'ready',
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  };
}

test('AP-02: three-engine isolated homes share local sessions & skills while isolating credentials, and safe cleanup preserves host', t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ap02-iso-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostHome = join(root, 'host-home');

  // Seed host directories with sessions, skills, and host secrets
  mkdirSync(join(hostHome, '.claude', 'projects', 'p1'), { recursive: true });
  mkdirSync(join(hostHome, '.claude', 'skills'), { recursive: true });
  writeFileSync(join(hostHome, '.claude', 'projects', 'p1', 'sess-1.jsonl'), '{"type":"user"}\n');
  writeFileSync(join(hostHome, '.claude', 'settings.json'), JSON.stringify({
    theme: 'dark',
    env: { ANTHROPIC_BASE_URL: 'https://host-relay.example', ANTHROPIC_API_KEY: 'host-key', CUSTOM_OK: '1' },
  }));
  writeFileSync(join(hostHome, '.claude', '.credentials.json'), '{"host":"cred"}');

  mkdirSync(join(hostHome, '.codex', 'sessions', '2026'), { recursive: true });
  mkdirSync(join(hostHome, '.codex', 'skills'), { recursive: true });
  writeFileSync(join(hostHome, '.codex', 'sessions', '2026', 'rollout-t1.jsonl'), '{"type":"msg"}\n');
  writeFileSync(join(hostHome, '.codex', 'auth.json'), '{"host":"codex-auth"}');

  mkdirSync(join(hostHome, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  mkdirSync(join(hostHome, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
  writeFileSync(join(hostHome, '.gemini', 'antigravity-cli', 'conversations', 'c1.db'), 'keep-agy');
  writeFileSync(join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), '{"host":"agy-token"}');

  const hostEnv = { HOME: hostHome, ANTHROPIC_API_KEY: 'env-host-key', OPENAI_API_KEY: 'env-openai', GEMINI_API_KEY: 'env-gemini' };

  // 1. Claude relay account
  const claudePrep = prepareAccountEnvironment({
    dataDir,
    hostEnv,
    account: baseAccount({
      id: 'claude-relay',
      engine: 'claude-code',
      kind: 'relay',
      baseUrl: 'https://relay.example.com',
      authMode: 'bearer',
      config: { defaultModel: 'claude-sonnet-4' },
    }),
    secret: { apiKey: 'sk-relay-secret' },
  });
  assert.equal(claudePrep.isolated, true);
  assert.ok(lstatSync(join(claudePrep.accountDir, 'projects')).isSymbolicLink());
  assert.equal(existsSync(join(claudePrep.accountDir, '.credentials.json')), false);
  const isolatedClaudeSettings = JSON.parse(readFileSync(join(claudePrep.accountDir, 'settings.json'), 'utf8'));
  assert.equal(isolatedClaudeSettings.theme, 'dark');
  assert.equal(isolatedClaudeSettings.model, 'claude-sonnet-4');
  assert.equal(isolatedClaudeSettings.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(isolatedClaudeSettings.env.CUSTOM_OK, '1');
  const mergedClaudeEnv = applyAccountEnvironment(hostEnv, claudePrep);
  assert.equal(mergedClaudeEnv.ANTHROPIC_BASE_URL, 'https://relay.example.com');
  assert.equal(mergedClaudeEnv.ANTHROPIC_AUTH_TOKEN, 'sk-relay-secret');
  assert.equal(mergedClaudeEnv.ANTHROPIC_API_KEY, undefined);

  // 2. Codex relay account
  const codexPrep = prepareAccountEnvironment({
    dataDir,
    hostEnv,
    account: baseAccount({
      id: 'codex-relay',
      engine: 'codex',
      kind: 'relay',
      baseUrl: 'http://127.0.0.1:8317/v1',
      config: { defaultModel: 'gpt-5.2-codex' },
    }),
    secret: { apiKey: 'codex-relay-key' },
  });
  assert.ok(lstatSync(join(codexPrep.accountDir, 'sessions')).isSymbolicLink());
  assert.equal(existsSync(join(codexPrep.accountDir, 'auth.json')), false);
  const codexToml = readFileSync(join(codexPrep.accountDir, 'config.toml'), 'utf8');
  assert.ok(codexToml.includes('base_url = "http://127.0.0.1:8317/v1"'));
  assert.ok(!codexToml.includes('codex-relay-key'));
  const mergedCodexEnv = applyAccountEnvironment(hostEnv, codexPrep);
  assert.equal(mergedCodexEnv.AGENT_OS_CODEX_API_KEY, 'codex-relay-key');
  assert.equal(mergedCodexEnv.OPENAI_API_KEY, undefined);

  // 3. agy OAuth account (runtime vs login mode)
  const agyRuntime = prepareAccountEnvironment({
    dataDir,
    hostEnv,
    mode: 'runtime',
    account: baseAccount({ id: 'agy-work', engine: 'agy', kind: 'oauth' }),
  });
  assert.equal(agyRuntime.envOverrides.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.ok(agyRuntime.envOverrides.SSH_CONNECTION);
  assert.ok(lstatSync(join(agyRuntime.accountDir, '.gemini', 'antigravity-cli', 'conversations')).isSymbolicLink());
  assert.equal(existsSync(join(agyRuntime.accountDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), false);

  const agyLogin = prepareAccountEnvironment({
    dataDir,
    hostEnv,
    mode: 'login',
    account: baseAccount({ id: 'agy-work', engine: 'agy', kind: 'oauth' }),
  });
  assert.equal(agyLogin.envOverrides.SSH_CONNECTION, undefined);
  assert.ok(agyLogin.unsetEnvKeys.includes('SSH_CONNECTION'));

  // 4. Safe cleanup deletes isolated dirs WITHOUT touching host files behind symlinks
  cleanupAccountIsolationDir(dataDir, 'claude-code', 'claude-relay');
  cleanupAccountIsolationDir(dataDir, 'codex', 'codex-relay');
  cleanupAccountIsolationDir(dataDir, 'agy', 'agy-work');

  assert.equal(existsSync(claudePrep.accountDir), false);
  assert.equal(existsSync(codexPrep.accountDir), false);
  assert.equal(existsSync(agyRuntime.accountDir), false);

  assert.equal(readFileSync(join(hostHome, '.claude', 'projects', 'p1', 'sess-1.jsonl'), 'utf8'), '{"type":"user"}\n');
  assert.equal(readFileSync(join(hostHome, '.codex', 'sessions', '2026', 'rollout-t1.jsonl'), 'utf8'), '{"type":"msg"}\n');
  assert.equal(readFileSync(join(hostHome, '.gemini', 'antigravity-cli', 'conversations', 'c1.db'), 'utf8'), 'keep-agy');
});
