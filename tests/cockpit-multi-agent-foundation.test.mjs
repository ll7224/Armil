import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { accountIsolationDir, prepareAccountEnvironment } from '../src/task-center/account-isolation.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';
import { AccountAuthManager } from '../src/task-center/account-auth.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { createTaskCenterHandler } from '../src/task-center/http.ts';
import { buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import {
  ALL_BUILTIN_AGENT_SPECS,
  applyModelPreferences,
  isValidEngineId,
  probeAcpHandshake,
  resolveEnvTemplate,
} from '../src/task-center/engines/index.ts';

function invokeHandler(handler, method, url, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const req = Readable.from(payload.length ? [payload] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      writeHead(code, headers) {
        this.statusCode = code;
        if (headers) for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
        return this;
      },
      write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: this.statusCode, json, text });
      },
      on() { return this; },
      once() { return this; },
      emit() { return false; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test('MA-01: built-in 33 presets, env templates, and model preference projection obey invariants', () => {
  assert.ok(ALL_BUILTIN_AGENT_SPECS.length >= 33, `expected >= 33 built-in specs, got ${ALL_BUILTIN_AGENT_SPECS.length}`);
  const ids = new Set();
  for (const spec of ALL_BUILTIN_AGENT_SPECS) {
    assert.ok(isValidEngineId(spec.id), `invalid engine id: ${spec.id}`);
    assert.ok(!ids.has(spec.id), `duplicate engine id: ${spec.id}`);
    ids.add(spec.id);
    assert.ok(spec.meta.displayName.length > 0);
    assert.ok(spec.meta.shortName.length > 0);
    assert.ok(spec.detect.binaries.length > 0);
    assert.ok(['claude-stream', 'codex-rpc', 'acp', 'pi-rpc'].includes(spec.protocol));
    assert.ok(['L1-sandbox', 'L2-host-gate', 'L3-snapshot'].includes(spec.capabilities.collaboration.safetyTier));
  }
  for (const required of ['claude-code', 'codex', 'agy', 'dsh', 'codebuddy', 'mcode', 'zcode', 'qoder', 'qwen-code', 'kimi', 'mimo', 'iflow', 'trae', 'omp', 'pi', 'gemini-cli', 'opencode', 'cursor', 'copilot']) {
    assert.ok(ids.has(required), `missing required preset ${required}`);
  }

  // Env template expansion
  const expanded = resolveEnvTemplate(
    { DEEPSEEK_API_KEY: '${env:DS_KEY}', BASE: 'https://example.com', EMPTY: '${MISSING_VAR}' },
    { DS_KEY: 'sk-live-secret' },
  );
  assert.equal(expanded.DEEPSEEK_API_KEY, 'sk-live-secret');
  assert.equal(expanded.BASE, 'https://example.com');
  assert.equal('EMPTY' in expanded, false);

  // Model preferences projection
  const projected = applyModelPreferences(
    [
      { value: 'default', label: '默认' },
      { value: 'm-a', label: 'Model A' },
      { value: 'm-b', label: 'Model B' },
      { value: 'm-c', label: 'Model C' },
    ],
    {
      defaultModel: 'm-b',
      hiddenModels: ['m-a', 'm-b', 'default'],
      customModels: ['m-custom'],
      modelOrder: ['m-custom', 'm-c', 'm-b'],
    },
  );
  assert.equal(projected.defaultModel, 'm-b');
  assert.deepEqual(
    projected.options.map(o => o.value),
    ['default', 'm-custom', 'm-c', 'm-b'],
  );
});

test('MA-01: SQLite v67 migration and open EngineAccountRegistry CRUD, presets, ordering, modelPrefs, env_profile', t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ma01-reg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());

  assert.ok(LATEST_SCHEMA_VERSION >= 67);
  const presetTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_presets'").get();
  assert.ok(presetTable, 'collaboration_presets table must exist in v67');

  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, dataDir, store });

  // Materialize and enable a built-in preset (DSH) + Pi-RPC preset (OMP)
  const dsh = registry.ensurePresetEngine('dsh', { enabled: true, detectedPath: '/usr/local/bin/dsh' });
  assert.equal(dsh.protocol, 'acp');
  assert.equal(dsh.enabled, true);
  assert.deepEqual(registry.effectiveCommand('dsh'), ['/usr/local/bin/dsh', '--profile', 'acp']);

  const omp = registry.ensurePresetEngine('omp', { enabled: true, detectedPath: '/opt/homebrew/bin/omp' });
  assert.equal(omp.protocol, 'pi-rpc');
  assert.deepEqual(registry.effectiveCommand('omp'), ['/opt/homebrew/bin/omp', '--mode', 'rpc']);

  // Env template reference allowed in env_profile; literal API key still rejected!
  const profile = registry.createAccount({
    engine: 'dsh',
    kind: 'env_profile',
    label: '个人 DeepSeek',
    config: { extraEnv: { DEEPSEEK_API_KEY: '${env:DEEPSEEK_API_KEY}' } },
  });
  assert.equal(profile.kind, 'env_profile');
  assert.throws(
    () => registry.createAccount({
      engine: 'dsh',
      kind: 'env_profile',
      label: '错误明文',
      config: { extraEnv: { DEEPSEEK_API_KEY: 'sk-plaintext-nope' } },
    }),
    /账号密钥字段/,
  );

  // Model preferences
  const withPrefs = registry.updateModelPrefs('dsh', {
    defaultModel: 'deepseek-reasoner',
    customModels: ['deepseek-r2-preview'],
    hiddenModels: ['deepseek-coder-v3'],
    modelOrder: ['deepseek-reasoner', 'deepseek-r2-preview'],
  });
  assert.equal(withPrefs.modelPrefs?.defaultModel, 'deepseek-reasoner');
  assert.deepEqual(withPrefs.modelPrefs?.customModels, ['deepseek-r2-preview']);

  // Custom engine create / reorder / delete (and native deletion blocked)
  const custom = registry.createCustomEngine({
    displayName: '团队自研 ACP',
    protocol: 'acp',
    command: ['/usr/local/bin/corp-agent', '--acp'],
    env: { CORP_TOKEN: '${env:CORP_TOKEN}' },
  });
  assert.ok(custom.engine.startsWith('custom:'));
  assert.ok(registry.catalog.has(custom.engine));
  assert.deepEqual(registry.runtimeEngineEnv(custom.engine, { CORP_TOKEN: 'tok-xyz' }), { CORP_TOKEN: 'tok-xyz' });

  // Dynamic AgentRegistry eligibility across local cockpit projects
  const projects = [{
    id: 'local-proj',
    origin: 'cockpit',
    repository: 'local/local-proj',
    workspaceDir: root,
    models: {},
    issuePolling: { enabled: false, intervalMs: 60_000, labels: [] },
    trustedAuthors: [],
    shadowMode: { enabled: false, minCandidates: 0, minDays: 0 },
    scoreThreshold: 100,
    maxConcurrency: 2,
    defaultTemplate: 'develop',
    pipeline: { baseBranch: 'main', ciChecks: [] },
  }];
  const agentReg = new AgentRegistry(() => registry.synthesizedAgents(), () => projects, [], {}, true);
  const eligibleEngines = new Set(agentReg.eligible('develop', 'local-proj').map(a => a.engine));
  assert.ok(eligibleEngines.has('dsh'));
  assert.ok(eligibleEngines.has('omp'));
  assert.ok(eligibleEngines.has(custom.engine));

  // Static Docker factory gemini-cli develop agent must NOT leak into cockpitAgents when gemini-cli is not enabled in local_engines
  const regWithFactoryGemini = new EngineAccountRegistry({
    db,
    dataDir,
    store,
    staticAgents: [
      {
        id: 'factory-gemini',
        role: 'Factory Gemini',
        capabilities: ['develop'],
        engine: 'gemini-cli',
        provider: 'google',
        model: 'gemini-2.5-pro',
        connectionId: 'google-proxy',
        permissionMode: 'auto',
        skills: [],
        maxConcurrency: 2,
      },
    ],
  });
  assert.equal(
    regWithFactoryGemini.cockpitAgents().some(a => a.id === 'factory-gemini'),
    false,
    'unregistered factory gemini-cli develop agent must not leak into cockpitAgents',
  );

  // Non-native env_profile account must NOT hijack HOME or inject AGY_* vars; must expand ${env:VAR} and inject 0600 apiKey into named env var
  const dshProfile = registry.createAccount({
    engine: 'dsh',
    kind: 'env_profile',
    label: 'DeepSeek 独立 Profile',
    apiKey: 'sk-ds-secret-123',
    config: { extraEnv: { CUSTOM_FLAG: 'on', REF_TOKEN: '${env:HOST_DS_REF}' } },
  });
  const preparedDsh = prepareAccountEnvironment({
    dataDir,
    account: dshProfile,
    secret: registry.readAccountSecret(dshProfile.id),
    hostEnv: { HOME: '/real/home', HOST_DS_REF: 'expanded-from-host' },
  });
  assert.equal(preparedDsh.isolated, false);
  assert.equal('HOME' in preparedDsh.envOverrides, false, 'non-native env_profile must not override HOME');
  assert.equal('AGY_CLI_FORCE_FILE_TOKEN_STORAGE' in preparedDsh.envOverrides, false);
  assert.equal(preparedDsh.unsetEnvKeys.includes('GEMINI_API_KEY'), false);
  assert.equal(preparedDsh.envOverrides.CUSTOM_FLAG, 'on');
  assert.equal(preparedDsh.envOverrides.REF_TOKEN, 'expanded-from-host');
  assert.equal(preparedDsh.envOverrides.DEEPSEEK_API_KEY, 'sk-ds-secret-123');

  // Reorder engines
  const reordered = registry.reorderEngines(['dsh', 'omp', custom.engine, 'claude-code']);
  assert.deepEqual(reordered.slice(0, 3).map(e => e.engine), ['dsh', 'omp', custom.engine]);

  // Cannot delete native or built-in preset
  assert.throws(() => registry.deleteCustomEngine('claude-code'), /内置引擎不能删除/);
  assert.throws(() => registry.deleteCustomEngine('dsh'), /内置引擎不能删除/);

  // Can delete custom engine
  const del = registry.deleteCustomEngine(custom.engine);
  assert.equal(del.deleted, true);
  assert.equal(registry.hasEngine(custom.engine), false);
});

test('MA-01: Two-tier CliScanner scanFast (<100ms, zero spawn) and ACP v2->v1 fallback handshake probe', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ma01-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  const homeDir = join(root, 'home');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(homeDir, '.omp'), { recursive: true });
  writeFileSync(join(homeDir, '.omp', 'settings.json'), '{}');

  // Create fake binaries for dsh and omp
  writeFileSync(join(binDir, 'dsh'), '#!/bin/sh\necho "dsh 0.4.2"\n', { mode: 0o755 });
  chmodSync(join(binDir, 'dsh'), 0o755);
  writeFileSync(join(binDir, 'omp'), '#!/bin/sh\necho "omp 0.28.1"\n', { mode: 0o755 });
  chmodSync(join(binDir, 'omp'), 0o755);

  const scanner = new CliScanner({
    env: { PATH: binDir, HOME: homeDir, DEEPSEEK_API_KEY: 'sk-test' },
    platform: 'linux',
    includeMacAppBundles: false,
  });

  const t0 = performance.now();
  const fast = scanner.scanFast();
  const elapsedMs = performance.now() - t0;
  assert.ok(fast.length >= 33);
  assert.ok(elapsedMs < 500, `Tier 1 scanFast should be near-instant, took ${elapsedMs}ms`);

  const dshFast = fast.find(x => x.engine === 'dsh');
  assert.equal(dshFast?.installed, true);
  assert.equal(dshFast?.hostAuthDetected, 'api-key');
  assert.deepEqual(dshFast?.suggestedCommand, [join(binDir, 'dsh'), '--profile', 'acp']);

  const ompFast = fast.find(x => x.engine === 'omp');
  assert.equal(ompFast?.installed, true);
  assert.equal(ompFast?.hostAuthDetected, 'api-key');
  assert.deepEqual(ompFast?.suggestedCommand, [join(binDir, 'omp'), '--mode', 'rpc']);

  // Empty config is not evidence of sign-in. Exercise the explicit local auth hint without a credential.
  const empty = new CliScanner({ env: { PATH: binDir, HOME: homeDir }, platform: 'linux', includeMacAppBundles: false });
  assert.equal(empty.scanFast().find(x => x.engine === 'omp')?.hostAuthDetected, 'none');
  writeFileSync(join(homeDir, '.omp', 'settings.json'), JSON.stringify({ authenticated: true }));
  const configOnlyScanner = new CliScanner({
    env: { PATH: binDir, HOME: homeDir },
    platform: 'linux',
    includeMacAppBundles: false,
  });
  assert.equal(configOnlyScanner.scanFast().find(x => x.engine === 'omp')?.hostAuthDetected, 'oauth');

  // Tier 2 scanOne on dsh gets version
  const dshFull = await scanner.scanOne('dsh', { force: true });
  assert.equal(dshFull.installed, true);
  assert.equal(dshFull.version, '0.4.2');

  // Mock ACP v1-only server (rejects v2, succeeds on v1 fallback)
  const mockAcp = join(binDir, 'mock-acp-v1.mjs');
  writeFileSync(mockAcp, `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    if (msg.params?.protocolVersion === 2) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'v2 unsupported' } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'MockV1Agent', version: '1.2.3' }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { stdio: true } } } }) + '\\n');
    }
  }
});
`, { mode: 0o755 });
  chmodSync(mockAcp, 0o755);

  const probe = await probeAcpHandshake({ command: [process.execPath, mockAcp], timeoutMs: 4000 });
  assert.equal(probe.ok, true);
  assert.equal(probe.protocolVersion, 'v1');
  assert.equal(probe.agentName, 'MockV1Agent');
  assert.equal(probe.agentVersion, '1.2.3');
  assert.equal(probe.supportsImages, true);
});

test('MA-01: HTTP catalog/custom/order/model-prefs routes, iOS additive metadata, mobile 403 isolation & OpenAPI', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ma01-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const homeDir = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(binDir, 'dsh'), '#!/bin/sh\necho "0.4.2"\n', { mode: 0o755 });
  chmodSync(join(binDir, 'dsh'), 0o755);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const challenge = tokens.createPairingChallenge({ endpointHint: 'https://mac.ts.net' });
  const device = tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios', appVersion: '1.0.0' });
  const deviceToken = device.token;

  const engineAccounts = new EngineAccountRegistry({ db, dataDir, store });
  const cliScanner = new CliScanner({
    env: { PATH: binDir, HOME: homeDir, DEEPSEEK_API_KEY: 'sk-test' },
    platform: 'linux',
    includeMacAppBundles: false,
    catalog: engineAccounts.catalog,
  });
  const authManager = new AccountAuthManager({ dataDir, registry: engineAccounts, env: { PATH: binDir, HOME: homeDir } });
  t.after(() => authManager.stop());
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });
  const modelCatalog = new LocalModelCatalog(dataDir, { env: { PATH: binDir, HOME: homeDir } });
  t.after(() => modelCatalog.stop());

  let runningCustomEngine = false;
  const fakeExecutor = {
    dataDir,
    usesAccount: () => false,
    usesEngine: eng => runningCustomEngine && eng.startsWith('custom:'),
    inspectProjectGit: () => ({ isGit: false }),
    countActiveSessionsByAccount: () => new Map(),
    reconcileAccountChange: () => 0,
    retireSessionForAccountSwitch: () => false,
    listWorktrees: () => [],
  };
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [],
    cockpit: {
      dataDir,
      get projects() { return []; },
      get agents() { return engineAccounts.cockpitAgents(); },
      executor: fakeExecutor,
      engineAccounts,
      cliScanner,
      authManager,
      accountPool,
      modelCatalog,
    },
  });

  // 1. /health reports dynamicEngines capability
  const health = await invokeHandler(handler, 'GET', '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.capabilities.dynamicEngines, true);

  // 2. Desktop admin reads /catalog (Tier 1 fast scan)
  const catalogRes = await invokeHandler(handler, 'GET', '/api/v1/cockpit/catalog', { token: adminToken });
  assert.equal(catalogRes.status, 200);
  assert.ok(catalogRes.json.items.length >= 33);
  const dshItem = catalogRes.json.items.find(i => i.engine === 'dsh');
  assert.equal(dshItem.installed, true);
  assert.equal(dshItem.enabled, false);

  // 3. Desktop admin enables built-in preset dsh + saves model preferences
  const enableDsh = await invokeHandler(handler, 'PATCH', '/api/v1/cockpit/engines/dsh', {
    token: adminToken,
    body: { enabled: true },
  });
  assert.equal(enableDsh.status, 200);
  assert.equal(enableDsh.json.engine.engine, 'dsh');
  assert.equal(enableDsh.json.engine.protocol, 'acp');
  assert.equal(enableDsh.json.engine.safetyTier, 'L2-host-gate');

  const prefsRes = await invokeHandler(handler, 'PATCH', '/api/v1/cockpit/engines/dsh/model-prefs', {
    token: adminToken,
    body: { defaultModel: 'deepseek-reasoner', customModels: ['deepseek-reasoner', 'deepseek-chat'] },
  });
  assert.equal(prefsRes.status, 200);
  assert.equal(prefsRes.json.engine.modelPrefs.defaultModel, 'deepseek-reasoner');

  // 4. Desktop admin registers a custom engine with defaultModel and reorders
  const customRes = await invokeHandler(handler, 'POST', '/api/v1/cockpit/engines/custom', {
    token: adminToken,
    body: {
      displayName: 'Internal Agent',
      protocol: 'acp',
      command: [join(binDir, 'dsh'), '--profile', 'acp'],
      defaultModel: 'corp-model-v2',
    },
  });
  assert.equal(customRes.status, 201);
  const customId = customRes.json.engine.engine;
  assert.ok(customId.startsWith('custom:'));
  assert.equal(customRes.json.engine.modelPrefs?.defaultModel, 'corp-model-v2', 'POST /engines/custom must persist defaultModel');

  const orderRes = await invokeHandler(handler, 'PUT', '/api/v1/cockpit/engines/order', {
    token: adminToken,
    body: { engineIds: ['dsh', customId, 'claude-code'] },
  });
  assert.equal(orderRes.status, 200);
  assert.equal(orderRes.json.engines[0].engine, 'dsh');

  // 5. Mobile device token CAN read /cockpit & /cockpit/engines with additive capabilities
  const mobileCockpit = await invokeHandler(handler, 'GET', '/api/v1/cockpit', { token: deviceToken });
  assert.equal(mobileCockpit.status, 200);
  const dshAgent = mobileCockpit.json.agents.find(a => a.engine === 'dsh');
  assert.ok(dshAgent, 'dsh should be synthesized into /api/v1/cockpit agents');
  assert.equal(dshAgent.displayName, 'DeepSeek DSH');
  assert.equal(dshAgent.shortName, 'DSH');
  assert.equal(dshAgent.protocol, 'acp');
  assert.equal(dshAgent.safetyTier, 'L2-host-gate');
  assert.equal(dshAgent.capabilities.collaboration.asParent, 'mcp');
  assert.equal(dshAgent.defaultModel, 'deepseek-reasoner');

  const mobileEngines = await invokeHandler(handler, 'GET', '/api/v1/cockpit/engines', { token: deviceToken });
  assert.equal(mobileEngines.status, 200);
  assert.ok(mobileEngines.json.engines.some(e => e.engine === 'dsh'));

  // 6. Mobile device token is mechanically blocked (403 DESKTOP_ONLY) on all catalog & engine mutation routes
  for (const [m, p, b] of [
    ['GET', '/api/v1/cockpit/catalog', undefined],
    ['POST', '/api/v1/cockpit/engines/custom', { displayName: 'X', protocol: 'acp', command: ['/bin/true'] }],
    ['PUT', '/api/v1/cockpit/engines/order', { engineIds: ['dsh'] }],
    ['PATCH', '/api/v1/cockpit/engines/dsh/model-prefs', { defaultModel: 'x' }],
    ['DELETE', `/api/v1/cockpit/engines/${encodeURIComponent(customId)}`, undefined],
  ]) {
    const blocked = await invokeHandler(handler, m, p, { token: deviceToken, body: b });
    assert.equal(blocked.status, 403, `mobile must be blocked on ${m} ${p}`);
    assert.equal(blocked.json.code, 'DESKTOP_ONLY');
  }

  // 7. DELETE /engines/:engine refuses when running (409) and cleans isolation dir when idle
  const customAcct = engineAccounts.createAccount({
    engine: customId,
    kind: 'env_profile',
    label: 'Custom Profile',
  });
  const isoDir = accountIsolationDir(dataDir, customId, customAcct.id);
  mkdirSync(isoDir, { recursive: true });
  runningCustomEngine = true;
  const delBusy = await invokeHandler(handler, 'DELETE', `/api/v1/cockpit/engines/${encodeURIComponent(customId)}`, { token: adminToken });
  assert.equal(delBusy.status, 409, 'cannot delete custom engine with active sessions');
  runningCustomEngine = false;
  const delRes = await invokeHandler(handler, 'DELETE', `/api/v1/cockpit/engines/${encodeURIComponent(customId)}`, { token: adminToken });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted, true);
  assert.equal(existsSync(isoDir), false, 'deleting custom engine cleans up account isolation dir');

  // 8. OpenAPI exposes all new MA-01 paths
  const doc = buildOpenApiDocument('test');
  for (const [p, verb] of [
    ['/api/v1/cockpit/catalog', 'get'],
    ['/api/v1/cockpit/engines/order', 'put'],
    ['/api/v1/cockpit/engines/custom', 'post'],
    ['/api/v1/cockpit/engines/probe-custom', 'post'],
    ['/api/v1/cockpit/engines/{engine}', 'delete'],
    ['/api/v1/cockpit/engines/{engine}/model-prefs', 'patch'],
  ]) {
    assert.ok(doc.paths[p]?.[verb], `OpenAPI missing ${verb.toUpperCase()} ${p}`);
  }
});
