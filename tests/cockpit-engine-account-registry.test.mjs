import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import {
  EngineAccountRegistry,
  EngineAccountError,
  extractLocalCommandsFromConfig,
  hostDefaultAccountId,
} from '../src/task-center/engine-account-registry.ts';
import { accountSecretsPath, readAccountSecrets } from '../src/task-center/account-secrets.ts';

function setup(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-os-ap01-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({
    db,
    dataDir: dir,
    staticAgents: opts.staticAgents ?? [],
    defaultConcurrency: opts.defaultConcurrency ?? 6,
    store,
    now: opts.now,
  });
  return { dir, db, store, registry };
}

test('AP-01: SQLite v58 migration creates engine/account/policy tables and work_item columns', t => {
  assert.ok(LATEST_SCHEMA_VERSION >= 58);
  const { db, store } = setup(t);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  assert.ok(tables.includes('local_engines'));
  assert.ok(tables.includes('local_accounts'));
  assert.ok(tables.includes('local_project_account_policies'));

  const item = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 't',
    goal: 'g',
    accountId: 'agy-1',
    accountPinned: true,
  });
  assert.equal(item.accountId, 'agy-1');
  assert.equal(item.accountPinned, true);

  const updated = store.updateWorkItemAccount(item.id, 'agy-2', false);
  assert.equal(updated.accountId, 'agy-2');
  assert.equal(updated.accountPinned, undefined);
});

test('AP-01: zero-config cold start synthesizes cockpit agents and hot-reloads AgentRegistry', t => {
  const cfg = parseTaskCenterConfig({ executor: 'local', projects: [], agents: [] }, process.cwd());
  assert.equal(cfg.agents.length, 0);
  assert.equal(cfg.projects.length, 0);

  const { registry } = setup(t, { staticAgents: [] });
  assert.deepEqual(registry.enabledEngines(), ['claude-code', 'codex', 'agy']);
  assert.equal(registry.cockpitAgents().length, 3);

  const agentRegistry = new AgentRegistry(() => registry.synthesizedAgents(), [
    { id: 'p1', name: 'P1', workspaceDir: '/tmp/p1', maxConcurrency: 6, models: {}, baseRef: 'HEAD', egress: { allow: [] }, delivery: {}, ci: { pollIntervalMs: 15000, timeoutMs: 1800000, noChecksGraceMs: 120000 }, limits: { silentTimeoutMs: 600000, maxDurationMs: 3600000 }, origin: 'cockpit' },
  ], [], process.env, true);

  assert.equal(agentRegistry.eligible('develop', 'p1').length, 3);

  registry.updateEngine('codex', { enabled: false });
  assert.deepEqual(registry.enabledEngines(), ['claude-code', 'agy']);
  assert.equal(agentRegistry.eligible('develop', 'p1').length, 2);

  // Re-enable with custom command & env
  const updated = registry.updateEngine('codex', {
    enabled: true,
    customCommand: ['/opt/custom/codex', 'app-server'],
    customEnv: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
  });
  assert.deepEqual(updated.customCommand, ['/opt/custom/codex', 'app-server']);
  assert.deepEqual(updated.customEnv, { HTTPS_PROXY: 'http://127.0.0.1:7890' });
  assert.deepEqual(registry.effectiveCommand('codex'), ['/opt/custom/codex', 'app-server']);
  assert.equal(agentRegistry.eligible('develop', 'p1').length, 3);
});

test('AP-01: rotation requires ToS acknowledgement and validates preempt threshold', t => {
  const { registry } = setup(t);
  assert.throws(
    () => registry.updateEngine('agy', { rotationEnabled: true }),
    err => err instanceof EngineAccountError && err.status === 400,
  );
  const ok = registry.updateEngine('agy', {
    rotationEnabled: true,
    acknowledgeTos: true,
    rotationStrategy: 'quota',
    rotationPreemptPercent: 95,
  });
  assert.equal(ok.rotationEnabled, true);
  assert.equal(ok.rotationStrategy, 'quota');
  assert.equal(ok.rotationPreemptPercent, 95);
  assert.ok(ok.tosAcknowledgedAt);

  assert.throws(
    () => registry.updateEngine('agy', { rotationPreemptPercent: 30 }),
    err => err instanceof EngineAccountError && err.status === 400,
  );
});

test('AP-01: account CRUD, 0600 secret storage, ordering, activation, cooldown & SSE events', t => {
  let clock = Date.parse('2026-12-02T00:00:00.000Z');
  const { dir, store, registry } = setup(t, { now: () => clock });

  const host = registry.ensureHostDefaultAccount('codex', {
    accountKey: 'sub:host1',
    accountLabel: 'h***@example.com',
    routeKind: 'official',
    routeLabel: 'ChatGPT Pro',
  });
  assert.equal(host.id, hostDefaultAccountId('codex'));
  assert.equal(registry.getEngine('codex').activeAccountId, host.id);

  const relay = registry.createAccount({
    engine: 'codex',
    kind: 'relay',
    label: '本地中转',
    baseUrl: 'http://127.0.0.1:8317/v1/',
    apiKey: 'sk-super-secret-value-123456',
    authMode: 'bearer',
  });
  assert.equal(relay.baseUrl, 'http://127.0.0.1:8317/v1');
  assert.equal(relay.secretConfigured, true);
  // Secret never leaks in serialized record
  assert.ok(!JSON.stringify(relay).includes('sk-super-secret-value-123456'));
  // Stored in 0600 file
  const mode = statSync(accountSecretsPath(dir)).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(registry.readAccountSecret(relay.id)?.apiKey, 'sk-super-secret-value-123456');

  // Official oauth account sorts before relay by default
  const oauth = registry.createAccount({
    engine: 'codex',
    kind: 'oauth',
    label: '备用号',
    accountKey: 'sub:backup',
    accountLabel: 'b***@example.com',
    status: 'ready',
  });
  assert.deepEqual(registry.listAccounts('codex').map(a => a.id), [host.id, oauth.id, relay.id]);

  // Reorder & activate
  registry.reorderAccounts('codex', [relay.id, host.id, oauth.id]);
  assert.deepEqual(registry.listAccounts('codex').map(a => a.id), [relay.id, host.id, oauth.id]);
  registry.activateAccount('codex', oauth.id);
  assert.equal(registry.getEngine('codex').activeAccountId, oauth.id);

  // Cooldown auto-resets after expiry
  registry.markAccountCooling(oauth.id, '2026-12-02T00:15:00.000Z', '429 rate limited');
  assert.equal(registry.requireAccount(oauth.id).status, 'cooling');
  clock = Date.parse('2026-12-02T00:16:00.000Z');
  assert.equal(registry.requireAccount(oauth.id).status, 'ready');

  // Host default cannot be deleted, only disabled
  assert.throws(() => registry.deleteAccount(host.id), err => err instanceof EngineAccountError && err.status === 400);

  // Deleting relay cleans its secret from file
  registry.deleteAccount(relay.id);
  assert.equal(Object.keys(readAccountSecrets(dir)).length, 0);

  // SSE events recorded
  const events = store.listEventsAfter(0);
  assert.ok(events.some(e => e.type === 'cockpit.accounts.updated'));
});

test('AP-01: project account policies enforce validation and cleanup on account deletion', t => {
  const { registry } = setup(t);
  const a1 = registry.createAccount({ engine: 'agy', kind: 'oauth', label: '工作号', accountKey: 'sub:work', status: 'ready' });
  const a2 = registry.createAccount({ engine: 'agy', kind: 'oauth', label: '个人号', accountKey: 'sub:me', status: 'ready' });

  const policy = registry.setProjectPolicy('corp-repo', 'agy', {
    mode: 'pin',
    allowedAccountIds: [a1.id],
    blockRelays: true,
  });
  assert.equal(policy.mode, 'pin');
  assert.deepEqual(policy.allowedAccountIds, [a1.id]);
  assert.equal(policy.blockRelays, true);

  assert.throws(
    () => registry.setProjectPolicy('corp-repo', 'agy', { mode: 'pin', allowedAccountIds: [a1.id, a2.id] }),
    err => err instanceof EngineAccountError && err.status === 400,
  );

  assert.throws(() => registry.deleteAccount(a1.id), /corp-repo/);
  assert.deepEqual(registry.getProjectPolicy('corp-repo', 'agy'), policy);
  assert.ok(registry.getAccount(a1.id));
  registry.setProjectPolicy('corp-repo', 'agy', { mode: 'pin', allowedAccountIds: [a2.id] });
  registry.deleteAccount(a1.id);
});

test('auto-detected absolute CLI path is used unless an explicit custom command was supplied', t => {
  const {dir, db} = setup(t);
  for (const supplied of [undefined, ['claude'], ['/tools/wrapper','--profile','work']]) {
    const cfg = parseTaskCenterConfig({executor:'local', local:{claudeCommand:supplied, codexCommand:['codex'], agyCommand:['agy']}},dir);
    const settings = extractLocalCommandsFromConfig(cfg);
    const registry = new EngineAccountRegistry({dataDir:dir,db,localCommands:settings});
    registry.recordScanResult('claude-code',{installed:true,selectedPath:'/custom path/claude'});
    assert.deepEqual(registry.effectiveCommand('claude-code'), supplied ?? ['/custom path/claude']);
  }
});

test('public config rejects credential fields; previous preview settings move to the protected store', t => {
  const {dir,db,registry} = setup(t);
  const data = {kind:'relay',engine:'codex',label:'R',baseUrl:'https://relay.example'};
  assert.throws(() => registry.createAccount({...data,config:{headers:{Authorization:'credential fixture'}}}), /secretHeaders/);
  assert.throws(() => registry.updateEngine('codex',{customEnv:{OPENAI_API_KEY:'credential fixture'}}), /密钥/);
  const a = registry.createAccount(data);
  db.prepare('UPDATE local_accounts SET config_json=? WHERE id=?').run(JSON.stringify({headers:{Authorization:'historical test value','X-Trace':'ok'}}),a.id);
  const loaded = new EngineAccountRegistry({dataDir:dir,db});
  assert.deepEqual(loaded.getAccount(a.id).config.headers,{'X-Trace':'ok'});
  assert.equal(loaded.readAccountSecret(a.id).headers.Authorization,'historical test value');
  assert.doesNotMatch(db.prepare('SELECT config_json FROM local_accounts WHERE id=?').get(a.id).config_json,/historical/);
});

test('deleting an account clears unpinned work_items.account_id without touching pinned sessions', t => {
  const { store, registry } = setup(t);
  const a1 = registry.createAccount({ engine: 'codex', kind: 'oauth', label: 'A1', status: 'ready' });
  const unpinned = store.createWorkItem({ projectId: 'p1', template: 'session', title: '未锁定', goal: 'g1', accountId: a1.id, accountPinned: false });
  const pinned = store.createWorkItem({ projectId: 'p1', template: 'session', title: '已锁定', goal: 'g2', accountId: a1.id, accountPinned: true });

  registry.deleteAccount(a1.id);
  assert.equal(store.getWorkItem(unpinned.id).accountId, undefined);
  assert.equal(store.getWorkItem(pinned.id).accountId, a1.id);
  assert.equal(store.getWorkItem(pinned.id).accountPinned, true);
});

test('auth_expired accounts recover via recover flag, credential update, and markAccountReady', t => {
  const { registry } = setup(t);
  const host = registry.ensureHostDefaultAccount('claude-code', { routeKind: 'relay', status: 'ready' });
  registry.markAccountAuthExpired(host.id, '403 vm2api: api_key_expired');
  assert.equal(registry.requireAccount(host.id).status, 'auth_expired');

  const recovered = registry.updateAccount(host.id, { recover: true });
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.lastError, undefined);

  registry.markAccountAuthExpired(host.id, '403 again');
  const readied = registry.markAccountReady(host.id);
  assert.equal(readied?.status, 'ready');
  assert.equal(readied?.lastError, undefined);

  const relay = registry.createAccount({ engine: 'claude-code', kind: 'relay', label: '中转', baseUrl: 'https://r.example.com', apiKey: 'old-key' });
  registry.markAccountAuthExpired(relay.id, '403 api_key_expired');
  const rotated = registry.updateAccount(relay.id, { apiKey: 'new-key' });
  assert.equal(rotated.status, 'ready');
  assert.equal(rotated.lastError, undefined);
});
