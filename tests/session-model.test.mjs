import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalModelCatalog,
  adaptServiceTierForModel,
  classifyRuntimeAlert,
  extractSafeHost,
  maskEmail,
  mergeAgentModelCatalog,
  normalizeRequestedModel,
  normalizeRequestedServiceTier,
  parseAgyConfigOptions,
  parseAgyCreditsOutput,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  parseClaudeModelsPayload,
  parseCodexModelsPayload,
  parseCodexRateLimits,
  redactAlertSummary,
  supportsAgyPrintUsage,
  validateSessionModel,
  validateSessionServiceTier,
  watchedFilesForEngine,
  codexConfigWatchFiles,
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
  assert.throws(() => validateSessionModel('agy', 'claude-unknown', ['gemini-4-neon', 'gemini-4-argon']), /(?:Antigravity|agy) ACP 当前不支持模型/);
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

test('agy print usage/credits parsers, version gating, watched files, and throttled post-turn refresh work end-to-end', async t => {
  assert.equal(supportsAgyPrintUsage('1.1.10'), false);
  assert.equal(supportsAgyPrintUsage('1.0.99'), false);
  assert.equal(supportsAgyPrintUsage('1.1.11'), true);
  assert.equal(supportsAgyPrintUsage('1.5.17'), true);
  assert.equal(supportsAgyPrintUsage('2.0.0-beta.1'), true);
  assert.equal(supportsAgyPrintUsage(undefined), false);
  assert.equal(supportsAgyPrintUsage('invalid'), false);

  const realUsageJson = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9641, reset_time: '2026-12-01T03:17:28Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9558, reset_time: '2026-11-25T11:55:12Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  const parsed = parseAgyUsageOutput(`noise line before json\n${realUsageJson}\n`);
  assert.deepEqual(parsed, {
    windows: [
      { label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 4, resetsAt: '2026-11-25T11:55:12.000Z' },
      { label: 'Gemini · 7d', windowMinutes: 10080, usedPercent: 4, resetsAt: '2026-12-01T03:17:28.000Z' },
      { label: 'Claude/GPT · 5h', windowMinutes: 300, usedPercent: 0 },
      { label: 'Claude/GPT · 7d', windowMinutes: 10080, usedPercent: 0 },
    ],
  });
  assert.equal(parseAgyUsageOutput('{"status":"ERROR"}'), undefined);

  assert.deepEqual(
    parseAgyCreditsOutput('{"status":"SUCCESS","command":{"name":"credits","data":{"remaining_credits":0}}}'),
    { remainingCredits: 0 },
  );
  assert.deepEqual(
    parseAgyCreditsOutput('{"status":"SUCCESS","command":{"name":"credits","data":{"remaining_credits":250}}}'),
    { remainingCredits: 250, creditsSummary: 'AI Credits 余额 250' },
  );

  const root = mkdtempSync(join(tmpdir(), 'agy-quota-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  assert.ok(watchedFilesForEngine('agy', { HOME: root }).includes(join(root, '.gemini', 'antigravity-cli', 'settings.json')));

  // End-to-end fake agy subprocess covering models + acp + -p /usage + -p /credits + exit-code-2 API key downgrade
  const fakeAgy = join(root, 'fake-agy.cjs');
  const invocationLog = join(root, 'invocations.jsonl');
  writeFileSync(fakeAgy, `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(args) + '\\n');
const version = process.env.FAKE_AGY_VERSION || '1.5.17';
const mode = process.env.FAKE_AGY_MODE || 'oauth';
if (args[0] === 'models') {
  process.stdout.write('gemini-4-neon-high   Gemini 4 Neon (High)\\ngemini-4-neon-low    Gemini 4 Neon (Low)\\n');
  process.exit(0);
}
if (args[0] === '-p' && args[1] === '/usage') {
  if (mode === 'apikey') process.exit(2);
  const rem = Number(process.env.FAKE_AGY_REM || '0.72');
  process.stdout.write(JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-01T03:17:28Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: rem, reset_time: '2026-11-25T11:55:12Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  }) + '\\n');
  process.exit(0);
}
if (args[0] === '-p' && args[1] === '/credits') {
  if (mode === 'apikey') process.exit(2);
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'credits', data: { remaining_credits: Number(process.env.FAKE_AGY_CREDITS || '120') } },
  }) + '\\n');
  process.exit(0);
}
if (args[0] === 'acp') {
  let buf = '';
  process.stdin.on('data', d => {
    buf += String(d);
    let nl;
    while ((nl = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { version }, authMethods: [{ id: 'oauth-personal' }] } }) + '\\n');
      } else if (msg.method === 'authenticate') {
        const meta = mode === 'apikey' ? {} : { antigravity: { tier: { name: 'Google AI Ultra' } } };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { _meta: meta } }) + '\\n');
      }
    }
  });
}
`);

  const env = { HOME: root, FAKE_AGY_VERSION: '1.5.17', FAKE_AGY_MODE: 'oauth', FAKE_AGY_REM: '0.72', FAKE_AGY_CREDITS: '120' };
  const catalog = new LocalModelCatalog(join(root, 'data'), {
    agyCommand: [process.execPath, fakeAgy, 'acp'],
    env,
    agyQuotaCooldownMs: 60_000,
    periodicRefreshMs: 0,
    watchIntervalMs: 0,
  });
  await catalog.warm(['agy']);
  const status = catalog.engineStatus('agy');
  assert.equal(status.version, '1.5.17');
  assert.equal(status.routeKind, 'official');
  assert.equal(status.routeLabel, 'Google AI Ultra');
  assert.equal(status.quotaState, 'available');
  assert.equal(status.quota?.windows.length, 4);
  assert.equal(status.quota?.windows[0].label, 'Gemini · 5h');
  assert.equal(status.quota?.windows[0].usedPercent, 28);
  assert.equal(status.quota?.windows[2].label, 'Claude/GPT · 5h');
  assert.equal(status.quota?.windows[2].resetsAt, undefined);
  assert.equal(status.quota?.creditsSummary, 'AI Credits 余额 120');

  // Post-turn refresh respects cooldown unless forced, and preserves creditsSummary on lightweight /usage-only refresh
  const countBeforeCooldown = readFileSync(invocationLog, 'utf8').trim().split('\n').length;
  assert.equal(catalog.scheduleAgyQuotaRefresh(), undefined, 'cooldown suppresses immediate re-probe');
  assert.equal(readFileSync(invocationLog, 'utf8').trim().split('\n').length, countBeforeCooldown);

  env.FAKE_AGY_REM = '0.55';
  await catalog.scheduleAgyQuotaRefresh({ force: true });
  const afterForce = catalog.engineStatus('agy');
  assert.equal(afterForce.quota?.windows[0].usedPercent, 45);
  assert.equal(afterForce.quota?.creditsSummary, 'AI Credits 余额 120', 'lightweight refresh preserves creditsSummary when not exhausted');
  const callsAfterForce = readFileSync(invocationLog, 'utf8').trim().split('\n').slice(countBeforeCooldown).map(l => JSON.parse(l));
  assert.deepEqual(callsAfterForce, [['-p', '/usage', '--output-format', 'json']], 'post-turn refresh spawns only /usage when not at 100%');

  // When a bucket reaches 100%, post-turn refresh also checks /credits on demand
  const countBeforeExhausted = readFileSync(invocationLog, 'utf8').trim().split('\n').length;
  env.FAKE_AGY_REM = '0';
  env.FAKE_AGY_CREDITS = '95';
  await catalog.scheduleAgyQuotaRefresh({ force: true });
  const afterExhausted = catalog.engineStatus('agy');
  assert.equal(afterExhausted.quota?.windows[0].usedPercent, 100);
  assert.equal(afterExhausted.quota?.creditsSummary, 'AI Credits 余额 95');
  const callsAfterExhausted = readFileSync(invocationLog, 'utf8').trim().split('\n').slice(countBeforeExhausted).map(l => JSON.parse(l));
  assert.deepEqual(callsAfterExhausted, [
    ['-p', '/usage', '--output-format', 'json'],
    ['-p', '/credits', '--output-format', 'json'],
  ]);

  // Exit code 2 from -p /usage downgrades cleanly to relay/api-key and clears stale quota
  env.FAKE_AGY_MODE = 'apikey';
  await catalog.refresh(['agy']);
  const apiKeyStatus = catalog.engineStatus('agy');
  assert.equal(apiKeyStatus.routeKind, 'api-key');
  assert.equal(apiKeyStatus.quotaState, 'relay');
  assert.equal(apiKeyStatus.quota, undefined);

  // Older agy (< 1.1.11) never invokes -p /usage and reports unsupported
  const oldLogStart = readFileSync(invocationLog, 'utf8').trim().split('\n').length;
  const oldCatalog = new LocalModelCatalog(join(root, 'data-old'), {
    agyCommand: [process.execPath, fakeAgy, 'acp'],
    env: { HOME: root, FAKE_AGY_VERSION: '1.1.10', FAKE_AGY_MODE: 'oauth' },
    periodicRefreshMs: 0,
    watchIntervalMs: 0,
  });
  await oldCatalog.warm(['agy']);
  assert.equal(oldCatalog.engineStatus('agy').quotaState, 'unsupported');
  const oldCalls = readFileSync(invocationLog, 'utf8').trim().split('\n').slice(oldLogStart).map(l => JSON.parse(l));
  assert.equal(oldCalls.some(args => args[0] === '-p'), false, 'old agy never calls -p /usage');
  assert.equal(oldCatalog.scheduleAgyQuotaRefresh({ force: true }), undefined, 'old agy skips post-turn quota probe');
});

test('agy quota probe aborts interactive OAuth stderr immediately and preserves valid same-account quota on transient failure', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-quota-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const fakeAgy = join(root, 'fake-agy-guard.cjs');
  writeFileSync(fakeAgy, `
const args = process.argv.slice(2);
const mode = process.env.FAKE_GUARD_MODE || 'ok';
if (args[0] === 'models') {
  process.stdout.write('gemini-4-neon-high   Gemini 4 Neon (High)\\n');
  process.exit(0);
}
if (args[0] === 'acp') {
  let buf = '';
  process.stdin.on('data', d => {
    buf += String(d);
    let nl;
    while ((nl = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { version: '1.5.20' }, authMethods: [{ id: 'oauth-personal' }] } }) + '\\n');
      } else if (msg.method === 'authenticate') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { _meta: { antigravity: { tier: { name: 'Google AI Pro' } } } } }) + '\\n');
      }
    }
  });
  return;
}
if (args[0] === '-p' && args[1] === '/usage') {
  if (mode === 'oauth_hang') {
    process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?client_id=test\\n');
    setTimeout(() => process.exit(1), 60_000);
    return;
  }
  if (mode === 'transient_error') {
    process.stderr.write('error: Eligibility check failed: EOF\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.8, reset_time: '2026-12-01T00:00:00Z' }],
        }],
      },
    },
  }) + '\\n');
  process.exit(0);
}
if (args[0] === '-p' && args[1] === '/credits') {
  if (mode === 'oauth_hang') {
    process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?client_id=test\\n');
    setTimeout(() => process.exit(1), 60_000);
    return;
  }
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 0 } } }) + '\\n');
  process.exit(0);
}
`);

  const env = { HOME: root, FAKE_GUARD_MODE: 'ok' };
  const catalog = new LocalModelCatalog(join(root, 'data'), {
    agyCommand: [process.execPath, fakeAgy, 'acp'],
    env,
    timeoutMs: 5_000,
    periodicRefreshMs: 0,
    watchIntervalMs: 0,
  });

  // Initial refresh populates quota
  await catalog.refresh(['agy']);
  assert.equal(catalog.engineStatus('agy').quotaState, 'available');
  assert.equal(catalog.engineStatus('agy').quota?.windows[0].usedPercent, 20);

  // Interactive OAuth prompt on stderr must abort quickly (well below 5s timeout) and preserve previous same-account quota
  env.FAKE_GUARD_MODE = 'oauth_hang';
  const t0 = Date.now();
  await catalog.refresh(['agy']);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2_500, `interactive OAuth stderr should abort quickly, took ${elapsed}ms`);
  assert.equal(catalog.engineStatus('agy').quotaState, 'available', 'transient probe failure preserves same-account quota');
  assert.equal(catalog.engineStatus('agy').quota?.windows[0].usedPercent, 20);

  // Transient EOF error also preserves same-account quota
  env.FAKE_GUARD_MODE = 'transient_error';
  await catalog.refresh(['agy']);
  assert.equal(catalog.engineStatus('agy').quotaState, 'available');
  assert.equal(catalog.engineStatus('agy').quota?.windows[0].usedPercent, 20);
});

test('LocalModelCatalog disables background polling by default, supports maxAgeMs lazy refresh, and skips host Keychain for isolated agy accounts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'local-catalog-lazy-'));
  const codexHome = join(root, 'codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'auth.json'), '{"v":1}');
  writeFileSync(join(root, '.claude.json'), '{"tips":1}');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const probedEngines = [];
  let metadataReads = 0;
  let secretReads = 0;
  let agyIsolated = true;
  let useInitialProbedAt = true;
  const nowIso = () => new Date().toISOString();
  const staleIso = new Date(Date.now() - 15 * 60_000).toISOString();
  const initialProbedAt = {
    'claude-code': nowIso(),
    codex: staleIso,
    agy: nowIso(),
  };

  const catalog = new LocalModelCatalog(join(root, 'data'), {
    env: { HOME: root, CODEX_HOME: codexHome },
    agyAuth: {
      readMetadataFingerprint: async () => {
        metadataReads++;
        return 'fp-1';
      },
      readActiveAuth: async () => {
        secretReads++;
        return { source: 'file', accountKey: 'sub:acct-1', accountLabel: 'a***@example.com', metadataFingerprint: 'fp-1' };
      },
    },
    resolveAccountContext: engine => (engine === 'agy' ? { accountId: 'agy-managed', isolated: agyIsolated } : undefined),
    activeAccountId: engine => (engine === 'agy' ? 'agy-managed' : undefined),
    probe: async engine => {
      probedEngines.push(engine);
      return {
        options: [{ value: `${engine}-m1`, label: `${engine} M1` }],
        routeKind: 'official',
        routeLabel: engine,
        quotaState: 'unavailable',
        probedAt: useInitialProbedAt ? initialProbedAt[engine] : nowIso(),
      };
    },
  });
  t.after(() => catalog.stop());

  // Default startMonitoring must NOT start background file/Keychain watch or periodic timers
  catalog.startMonitoring(['claude-code', 'codex', 'agy']);
  writeFileSync(join(root, '.claude.json'), '{"tips":2}');
  writeFileSync(join(codexHome, 'auth.json'), '{"v":2}');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(metadataReads, 0, 'default startMonitoring must not poll agy Keychain/metadata');
  assert.equal(secretReads, 0, 'default startMonitoring must not read agy secret');
  assert.equal(probedEngines.length, 0, 'default startMonitoring must not auto-probe on file writes');

  // Seed initial cache: claude-code & agy fresh, codex stale (15m ago)
  await catalog.warm(['claude-code', 'codex', 'agy']);
  assert.deepEqual(probedEngines.slice().sort(), ['agy', 'claude-code', 'codex']);
  useInitialProbedAt = false;
  probedEngines.length = 0;

  // Lazy refresh with maxAgeMs=5m re-probes ONLY stale codex and returns all 3 statuses
  const lazy1 = await catalog.refresh(['claude-code', 'codex', 'agy'], { maxAgeMs: 5 * 60_000 });
  assert.equal(lazy1.length, 3);
  assert.deepEqual(probedEngines, ['codex']);
  assert.equal(secretReads, 0);

  // Immediately calling lazy refresh again skips all engines (0 probes)
  probedEngines.length = 0;
  const lazy2 = await catalog.refresh(['claude-code', 'codex', 'agy'], { maxAgeMs: 5 * 60_000 });
  assert.equal(lazy2.length, 3);
  assert.deepEqual(probedEngines, []);

  // Updating magpie-desktop-models.json invalidates Codex cache for on-demand lazy refresh immediately
  await new Promise(resolve => setTimeout(resolve, 15));
  writeFileSync(join(codexHome, 'magpie-desktop-models.json'), '{"models":["new-magpie-model"]}');
  const lazyAfterMagpie = await catalog.refresh(['claude-code', 'codex', 'agy'], { maxAgeMs: 5 * 60_000 });
  assert.equal(lazyAfterMagpie.length, 3);
  assert.deepEqual(probedEngines, ['codex'], 'lazy refresh re-probes Codex when magpie-desktop-models.json is newer than probedAt');

  // Explicit manual refresh on isolated managed agy skips host Keychain/auth read
  probedEngines.length = 0;
  await catalog.refresh(['agy']);
  assert.deepEqual(probedEngines, ['agy']);
  assert.equal(secretReads, 0, 'isolated managed agy account must not touch host Keychain on manual refresh');

  // Non-isolated host agy still reads host auth on explicit manual refresh
  agyIsolated = false;
  probedEngines.length = 0;
  await catalog.refresh(['agy']);
  assert.deepEqual(probedEngines, ['agy']);
  assert.equal(secretReads, 1, 'host default agy still checks host auth on manual refresh');
});

test('codexConfigWatchFiles tracks Magpie model_catalog_json and fires onCodexConfigChanged without misfiring on auth.json refresh', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-magpie-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const codexHome = join(root, '.codex');
  const customCatalog = join(root, 'custom-magpie-models.json');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'auth.json'), '{"access_token":"tok-1"}\n');
  writeFileSync(join(codexHome, 'config.toml'), 'model_catalog_json = "~/custom-magpie-models.json"\n');
  writeFileSync(customCatalog, '{"models":["m1"]}\n');

  const env = { HOME: root, CODEX_HOME: codexHome };
  const cfgFiles = codexConfigWatchFiles(env);
  assert.ok(cfgFiles.includes(join(codexHome, 'config.toml')));
  assert.ok(cfgFiles.includes(customCatalog), 'resolves ~/ model_catalog_json from config.toml');
  assert.ok(cfgFiles.includes(join(codexHome, 'magpie-desktop-models.json')), 'includes default magpie-desktop-models.json');
  assert.ok(!cfgFiles.includes(join(codexHome, 'auth.json')), 'excludes auth.json from config drift files');
  assert.ok(watchedFilesForEngine('codex', env).includes(customCatalog));

  const configEvents = [];
  let probeCalls = 0;
  const catalog = new LocalModelCatalog(join(root, 'data'), {
    env,
    watchIntervalMs: 30,
    watchDebounceMs: 20,
    periodicRefreshMs: 0,
    onCodexConfigChanged: ev => { configEvents.push(ev); },
    probe: async engine => {
      if (engine !== 'codex') return undefined;
      probeCalls += 1;
      return {
        options: [{ value: `model-${probeCalls}`, label: `Model ${probeCalls}` }],
        version: '0.173.0',
        routeKind: 'relay',
        routeLabel: 'Magpie',
        quotaState: 'relay',
        probedAt: new Date().toISOString(),
      };
    },
  });
  t.after(() => catalog.stop());
  catalog.startMonitoring(['codex']);

  // 1) Updating auth.json (OAuth token refresh) refreshes catalog but MUST NOT fire onCodexConfigChanged
  await new Promise(r => setTimeout(r, 50));
  writeFileSync(join(codexHome, 'auth.json'), '{"access_token":"tok-refreshed-longer"}\n');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(configEvents.length, 0, 'OAuth auth.json refresh must not trigger Codex config-drift retirement');
  assert.ok(probeCalls >= 1, 'auth.json change still refreshes model catalog');

  // 2) Updating custom model_catalog_json (Magpie model toggle without touching config.toml) immediately fires onCodexConfigChanged
  const probesBefore = probeCalls;
  writeFileSync(customCatalog, '{"models":["m1","m2-added"]}\n');
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && (configEvents.length === 0 || probeCalls <= probesBefore)) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(configEvents.length, 1, 'updating model_catalog_json fires onCodexConfigChanged');
  assert.ok(configEvents[0].files.includes(customCatalog));
  assert.ok(probeCalls > probesBefore, 'updating model_catalog_json also re-probes Codex catalog');
});

test('service tier parsing, validation, model adaptation, and config.toml propagation across engines', t => {
  const root = mkdtempSync(join(tmpdir(), 'service-tier-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const codexDir = join(root, 'codex');
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, 'config.toml'), 'model = "gpt-6.2-sol"\nservice_tier = "fast"\n');

  const codexParsed = parseCodexModelsPayload([
    {
      id: 'xingchi/gpt-6.1-sol',
      model: 'xingchi/gpt-6.1-sol',
      displayName: 'xingchi/gpt-6.1-sol',
      serviceTiers: [
        { id: 'ultrafast', name: 'Ultrafast', description: '' },
        { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
      ],
    },
    {
      id: 'gpt-6.2-sol',
      model: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      isDefault: true,
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
    },
    {
      id: 'gpt-6.3-sol',
      model: 'gpt-6.3-sol',
      displayName: 'GPT-6.3-Sol',
      defaultServiceTier: 'priority',
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
    },
    {
      id: 'legacy-codex',
      model: 'legacy-codex',
      displayName: 'Legacy Codex',
      additionalSpeedTiers: ['fast'],
    },
    {
      id: 'gpt-image-2',
      model: 'gpt-image-2',
      displayName: 'GPT Image 2',
      serviceTiers: [],
    },
  ]);

  const multi = codexParsed.options.find(o => o.value === 'xingchi/gpt-6.1-sol');
  assert.deepEqual(multi?.serviceTiers?.map(st => st.id), ['priority', 'ultrafast'], 'canonical ordering places Fast before Ultrafast');
  assert.equal(codexParsed.options.find(o => o.value === 'gpt-6.3-sol')?.defaultServiceTier, 'priority');
  assert.deepEqual(codexParsed.options.find(o => o.value === 'legacy-codex')?.serviceTiers, [
    { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
  ]);
  assert.equal(codexParsed.options.find(o => o.value === 'gpt-image-2')?.serviceTiers, undefined);

  const mergedCodex = mergeAgentModelCatalog({
    engine: 'codex',
    agentModel: 'default',
    cliEntry: codexParsed,
    env: { HOME: root, CODEX_HOME: codexDir },
  });
  assert.equal(mergedCodex.options[0].defaultServiceTier, undefined, 'config.toml service_tier must not override a standard model catalog defaultServiceTier');
  assert.deepEqual(mergedCodex.options[0].serviceTiers?.map(st => st.id), ['priority']);
  assert.equal(mergedCodex.options.find(o => o.value === 'gpt-6.3-sol')?.defaultServiceTier, 'priority', 'model-inherent defaultServiceTier is preserved');

  const claudeParsed = parseClaudeModelsPayload([
    { value: 'default', resolvedModel: 'claude-opus-5-5', supportsFastMode: true },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', supportsFastMode: true },
    { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku', supportsFastMode: false },
  ]);
  assert.deepEqual(claudeParsed.defaultServiceTiers?.map(st => st.id), ['fast']);
  assert.deepEqual(claudeParsed.options.find(o => o.value === 'opus')?.serviceTiers?.map(st => st.id), ['fast']);
  assert.equal(claudeParsed.options.find(o => o.value === 'haiku')?.serviceTiers, undefined);

  // Validation & alias normalization
  assert.equal(normalizeRequestedServiceTier('standard'), 'default');
  assert.equal(validateSessionServiceTier('fast', multi.serviceTiers, { engine: 'codex', knownModel: true }), 'priority');
  assert.equal(validateSessionServiceTier('priority', claudeParsed.defaultServiceTiers, { engine: 'claude-code', knownModel: true }), 'fast');
  assert.equal(validateSessionServiceTier('ultrafast', multi.serviceTiers, { engine: 'codex', knownModel: true }), 'ultrafast');
  assert.throws(() => validateSessionServiceTier('ultrafast', codexParsed.defaultServiceTiers, { engine: 'codex', knownModel: true }), /不支持速度档位/);
  assert.throws(() => validateSessionServiceTier('fast', undefined, { engine: 'agy', knownModel: true }), /Antigravity/);
  assert.throws(() => validateSessionServiceTier('bad tier', undefined, { engine: 'codex' }), /格式无效/);

  // Adaptation on model switch
  assert.deepEqual(adaptServiceTierForModel('ultrafast', codexParsed.defaultServiceTiers), {
    requested: 'priority', adapted: true, from: 'ultrafast', to: 'priority',
  });
  assert.deepEqual(adaptServiceTierForModel('priority', undefined), {
    requested: 'default', adapted: true, from: 'priority', to: 'default',
  });
  assert.deepEqual(adaptServiceTierForModel('default', multi.serviceTiers), {
    requested: 'default', adapted: false,
  });
});
