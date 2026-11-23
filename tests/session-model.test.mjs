import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalModelCatalog,
  classifyRuntimeAlert,
  extractSafeHost,
  maskEmail,
  mergeAgentModelCatalog,
  normalizeRequestedModel,
  parseAgyConfigOptions,
  parseAgyModelsOutput,
  parseClaudeModelsPayload,
  parseCodexModelsPayload,
  parseCodexRateLimits,
  redactAlertSummary,
  validateSessionModel,
} from '../src/task-center/session-model.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';

test('model catalog merges default hint, agent config, CLI cache, and builtins with deduplication', t => {
  const root = mkdtempSync(join(tmpdir(), 'model-catalog-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const claudeDir = join(root, 'claude');
  const codexDir = join(root, 'codex');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ model: 'claude-opus-5-5' }));
  writeFileSync(join(codexDir, 'config.toml'), '# comment\nmodel = "gpt-6.2-astra"\n[features]\nmodel = "ignored-section"\n');

  const env = { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, HOME: root };
  const claude = mergeAgentModelCatalog({
    engine: 'claude-code',
    agentModel: 'sonnet',
    agentModels: ['sonnet', 'opus', 'custom-team-model'],
    cliEntry: { options: [{ value: 'opus', label: 'Opus (dup)' }, { value: 'fable', label: 'Fable (claude-fable-5-1)' }], detectedDefault: 'claude-sonnet-5-5' },
    env,
  });
  assert.equal(claude.defaultModel, 'sonnet');
  assert.equal(claude.allowCustom, true);
  assert.equal(claude.options[0].value, 'default');
  assert.match(claude.options[0].label, /claude-opus-5-5/);
  assert.deepEqual(claude.options.slice(1).map(o => [o.value, o.source]), [
    ['sonnet', 'config'],
    ['opus', 'config'],
    ['custom-team-model', 'config'],
    ['fable', 'cli'],
    ['haiku', 'builtin'],
  ]);

  const codex = mergeAgentModelCatalog({
    engine: 'codex',
    agentModel: 'default',
    cliEntry: parseCodexModelsPayload([
      { id: 'hidden-m', model: 'hidden-m', hidden: true },
      { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', isDefault: true },
      { id: 'gpt-6.2-astra', model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra' },
    ]),
    env,
  });
  assert.equal(codex.allowCustom, true);
  assert.match(codex.options[0].label, /gpt-6\.2-astra/);
  assert.deepEqual(codex.options.slice(1).map(o => o.value), ['gpt-6.2-sol', 'gpt-6.2-astra']);

  const agyBuiltin = mergeAgentModelCatalog({ engine: 'agy', agentModel: 'default', env });
  assert.equal(agyBuiltin.allowCustom, false);
  assert.deepEqual(agyBuiltin.options.slice(1).map(o => o.value), ['gemini-4-neon', 'gemini-4-argon', 'gemini-3.8-flash']);

  const agyCached = mergeAgentModelCatalog({
    engine: 'agy',
    cliEntry: { options: [{ value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' }] },
    env,
  });
  assert.deepEqual(agyCached.options.slice(1).map(o => o.value), ['gemini-4-hydrogen'], 'cached ACP options suppress guessing builtins');
});

test('model validation enforces safe pattern and agy ACP enumeration', () => {
  assert.equal(normalizeRequestedModel(undefined), 'default');
  assert.equal(normalizeRequestedModel('  '), 'default');
  assert.equal(validateSessionModel('claude-code', ' claude-opus-5-5[1m] '), 'claude-opus-5-5[1m]');
  assert.throws(() => validateSessionModel('claude-code', 'bad model'), /格式无效/);
  assert.throws(() => validateSessionModel('codex', 'x\n'), /格式无效/);
  assert.throws(() => validateSessionModel('claude-code', 'a'.repeat(161)), /格式无效/);
  assert.throws(() => validateSessionModel('agy', 'claude-unknown', ['gemini-4-neon', 'gemini-4-argon']), /agy ACP 当前不支持模型/);
  assert.equal(validateSessionModel('agy', 'gemini-4-argon', ['gemini-4-neon', 'gemini-4-argon']), 'gemini-4-argon');
  assert.equal(validateSessionModel('agy', 'default', ['gemini-4-neon']), 'default');
});

test('payload parsers extract Claude models, Codex models, and ACP configOptions arrays', () => {
  const claude = parseClaudeModelsPayload([
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus' },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
  ]);
  assert.equal(claude.detectedDefault, 'claude-opus-5-5');
  assert.deepEqual(claude.options, [
    { value: 'opus', label: 'Opus (claude-opus-5-5)' },
    { value: 'sonnet', label: 'Sonnet 5.5 (claude-sonnet-5-5)' },
  ]);

  const parsedAgy = parseAgyConfigOptions([
    {
      id: 'model', category: 'model', currentValue: 'gemini-4-neon',
      options: [
        { group: 'Gemini', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
        { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      ],
    },
    { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
  ]);
  assert.equal(parsedAgy.configId, 'model');
  assert.equal(parsedAgy.currentValue, 'gemini-4-neon');
  assert.deepEqual(parsedAgy.options, [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  ]);
});

test('LocalModelCatalog persists warmed caches, handles probe timeouts gracefully, and parses AgentSchema.models', async t => {
  const root = mkdtempSync(join(tmpdir(), 'local-catalog-persist-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const dataDir = join(root, 'data');
  const timeoutCatalog = new LocalModelCatalog(dataDir, {
    env: { HOME: root },
    timeoutMs: 80,
    probe: async engine => {
      if (engine === 'claude-code') throw new Error('cli missing');
      await new Promise(resolve => setTimeout(resolve, 250));
      return { options: [{ value: 'late', label: 'Late' }] };
    },
  });
  await timeoutCatalog.warm(['claude-code', 'codex', 'agy']);
  // Degrades cleanly to builtin when probe fails or returns late without overwriting bad data
  const fallback = timeoutCatalog.catalogForAgent({ engine: 'claude-code', model: 'default' });
  assert.deepEqual(fallback.options.slice(1).map(o => o.value), ['opus', 'sonnet', 'haiku']);

  const catalog = new LocalModelCatalog(dataDir, {
    env: { HOME: root },
    probe: async engine => engine === 'codex'
      ? { options: [{ value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }], detectedDefault: 'gpt-6.2-sol', probedAt: '2026-11-23T00:00:00Z' }
      : { options: [{ value: 'opus', label: 'Opus' }], detectedDefault: 'claude-opus-5-5', probedAt: '2026-11-23T00:00:00Z' },
  });
  await catalog.warm(['claude-code', 'codex']);
  catalog.recordRuntimeOptions('agy', [{ value: 'gemini-4-argon', name: 'Gemini 4 Argon' }], 'gemini-4-argon');
  assert.equal(existsSync(join(dataDir, 'local-model-catalog.json')), true);

  const reopened = new LocalModelCatalog(dataDir, { env: { HOME: root } });
  assert.deepEqual(reopened.knownAgyModelValues(), ['gemini-4-argon']);
  assert.deepEqual(reopened.catalogForAgent({ engine: 'codex' }).options.map(o => o.value), ['default', 'gpt-6.2-sol']);
  assert.match(reopened.catalogForAgent({ engine: 'codex' }).options[0].label, /gpt-6\.2-sol/);

  const parsedConfig = parseTaskCenterConfig({
    executor: 'local',
    projects: [{ id: 'p', name: 'P', workspaceDir: repo }],
    agents: [{
      id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic',
      model: 'sonnet', models: ['opus', 'claude-opus-5-5[1m]'], projects: ['p'],
    }],
  }, root);
  assert.deepEqual(parsedConfig.agents[0].models, ['opus', 'claude-opus-5-5[1m]']);
});

test('parseAgyModelsOutput groups multi-effort models, preserves single-effort ids, and extracts efforts across all 3 engines', () => {
  const agyOutput = [
    '\r\x1b[2K⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
    'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
    'gemini-4-neon-low              Gemini 4 Neon (Low)',
    'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
    'gpt-oss-120b-medium            GPT-OSS 120B (Medium)',
  ].join('\n');
  const agy = parseAgyModelsOutput(agyOutput);
  assert.equal(agy.detectedDefault, 'gemini-4-neon');
  assert.deepEqual(agy.options, [
    { value: 'gemini-4-neon', label: 'Gemini 4 Neon', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B', supportedEfforts: ['medium'], defaultEffort: 'medium' },
  ]);

  const claude = parseClaudeModelsPayload([
    { value: 'default', resolvedModel: 'vm2api/claude-opus-5-5', supportsEffort: true, supportedEffortLevels: ['max', 'low', 'high', 'medium', 'xhigh'] },
    { value: 'auto/gpt-5.6-luna[1m]', displayName: 'GPT-5.6 Luna', description: 'via magpie', supportsEffort: true, supportedEffortLevels: ['high', 'low'] },
  ]);
  assert.equal(claude.relayPrefix, 'vm2api');
  assert.deepEqual(claude.defaultSupportedEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(claude.defaultEffort, 'high');
  assert.deepEqual(claude.options[0].supportedEfforts, ['low', 'high']);

  const codex = parseCodexModelsPayload([
    {
      id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }],
      defaultReasoningEffort: 'high',
    },
  ]);
  assert.deepEqual(codex.defaultSupportedEfforts, ['low', 'high', 'ultra']);
  assert.equal(codex.defaultEffort, 'high');
});

test('redaction, rate limit parsing, runtime alerts, and mtime-driven auto refresh work cleanly', async t => {
  assert.equal(maskEmail('alice.wang@example.com'), 'a***@example.com');
  assert.equal(extractSafeHost('https://user:pass@relay.example.com:8443/v1?token=secret'), 'relay.example.com');
  const alert = classifyRuntimeAlert('HTTP 403 vm2api: api_key_expired Bearer secret_token_12345 sk-ant-api03-abcdef123456');
  assert.equal(alert?.code, 'auth_expired');
  assert.doesNotMatch(alert?.summary ?? '', /secret_token_12345|sk-ant-api03/);
  assert.equal(redactAlertSummary('api_key=mysecretvalue12345'), 'api_key=***');

  const quota = parseCodexRateLimits({
    ordinaryUsageAllowed: true,
    spendControlReached: false,
    rateLimits: {
      primary: { usedPercent: 22.4, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 45, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
    },
  });
  assert.equal(quota?.windows.length, 2);
  assert.equal(quota?.windows[0].label, '5h');
  assert.equal(quota?.windows[0].usedPercent, 22);
  assert.equal(quota?.windows[1].label, '7d');
  assert.equal(quota?.creditsSummary, 'Credits 余额 12.50');

  const root = mkdtempSync(join(tmpdir(), 'local-catalog-monitor-'));
  const codexHome = join(root, 'codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'auth.json'), '{"v":1}');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  let probeCount = 0;
  const catalog = new LocalModelCatalog(join(root, 'data'), {
    env: { HOME: root, CODEX_HOME: codexHome },
    watchIntervalMs: 30,
    watchDebounceMs: 40,
    periodicRefreshMs: 0,
    probe: async engine => {
      if (engine !== 'codex') return undefined;
      probeCount++;
      return {
        options: [{ value: `gpt-5.${probeCount}`, label: `GPT-5.${probeCount}` }],
        version: '0.171.0',
        routeKind: 'official',
        routeLabel: 'ChatGPT Plus',
        accountLabel: 'a***@example.com',
        quotaState: 'available',
        quota,
        probedAt: new Date().toISOString(),
      };
    },
  });
  t.after(() => catalog.stop());

  catalog.recordRuntimeAlert('codex', '429 rate_limit exceeded');
  assert.equal(catalog.engineStatus('codex').lastRuntimeAlert?.code, 'rate_limited');
  catalog.recordRuntimeHealthy('codex');
  assert.equal(catalog.engineStatus('codex').lastRuntimeAlert, undefined);

  catalog.recordRuntimeAlert('codex', '403 api_key_expired');
  const refreshed = await catalog.refresh(['codex']);
  assert.equal(refreshed[0].routeLabel, 'ChatGPT Plus');
  assert.equal(refreshed[0].lastRuntimeAlert, undefined, 'explicit successful refresh clears stale alert');
  assert.equal(probeCount, 1);

  catalog.startMonitoring(['codex']);
  await new Promise(resolve => setTimeout(resolve, 50));
  writeFileSync(join(codexHome, 'auth.json'), '{"v":2,"relogged":true}');
  const deadline = Date.now() + 1500;
  while (probeCount < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(probeCount, 2, 'changing auth.json triggers debounced auto-reprobe');
  assert.equal(catalog.engineStatus('codex').modelCount, 1);
});
