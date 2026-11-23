import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalModelCatalog,
  mergeAgentModelCatalog,
  normalizeRequestedModel,
  parseAgyConfigOptions,
  parseClaudeModelsPayload,
  parseCodexModelsPayload,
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
