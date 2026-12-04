import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';
import { AccountAuthManager } from '../src/task-center/account-auth.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import {
  enrichCockpitEngineStatus,
  handleCockpitEnginesRoute,
} from '../src/task-center/cockpit-engines-routes.ts';

function invokeRoute(ctx, method, path, body = undefined) {
  let status = 0;
  let payload = undefined;
  const routeCtx = {
    ...ctx,
    readJsonBody: async () => body ?? {},
    send: (_res, code, data) => {
      status = code;
      payload = data;
    },
  };
  return handleCockpitEnginesRoute({}, {}, path, method, routeCtx).then(handled => ({
    handled,
    status,
    body: payload,
  }));
}

test('AP-03/04: cockpit engine & account HTTP routes cover scan, config, relay CRUD, reorder, activate, cooldown clear, and session switch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ap03-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const hostHome = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(hostHome, { recursive: true });

  const fakeAgy = join(binDir, 'agy');
  writeFileSync(fakeAgy, '#!/bin/sh\necho "1.5.21"\n', { mode: 0o755 });
  chmodSync(fakeAgy, 0o755);

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir, store });
  const cliScanner = new CliScanner({
    env: { PATH: binDir, HOME: hostHome },
    platform: 'linux',
    includeMacAppBundles: false,
    agyAuth: {
      readMetadataFingerprint: async () => '-',
      readActiveAuth: async () => ({ source: 'none', metadataFingerprint: '-' }),
    },
  });
  const authManager = new AccountAuthManager({ dataDir, registry: engineAccounts, env: { PATH: binDir, HOME: hostHome } });
  t.after(() => authManager.stop());
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });

  const reconciledCalls = [];
  const sessionSwitchCalls = [];
  const fakeExecutor = {
    usesAccount: () => false,
    sessionEngine: () => 'codex',
    reconcileAccountChange: (engine, id, label) => {
      reconciledCalls.push({ engine, id, label });
      return 2;
    },
    retireSessionForAccountSwitch: (stage, id, label) => {
      sessionSwitchCalls.push({ stageId: stage.id, id, label });
      return true;
    },
  };

  const ctx = {
    dataDir,
    store,
    executor: fakeExecutor,
    engineAccounts,
    cliScanner,
    authManager,
    accountPool,
  };

  // 1. POST /scan
  const scanRes = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/scan', {});
  assert.equal(scanRes.handled, true);
  assert.equal(scanRes.status, 200);
  const agyView = scanRes.body.engines.find(e => e.engine === 'agy');
  assert.equal(agyView.installed, true);
  assert.equal(agyView.version, '1.5.21');

  // 2. PATCH /engines/agy — ToS guard then enable rotation
  const noTos = await invokeRoute(ctx, 'PATCH', '/api/v1/cockpit/engines/agy', { rotationEnabled: true });
  assert.equal(noTos.status, 400);
  const withTos = await invokeRoute(ctx, 'PATCH', '/api/v1/cockpit/engines/agy', {
    rotationEnabled: true,
    acknowledgeTos: true,
    rotationStrategy: 'priority',
    rotationPreemptPercent: 92,
  });
  assert.equal(withTos.status, 200);
  assert.equal(withTos.body.engine.rotationEnabled, true);
  assert.equal(withTos.body.engine.rotationPreemptPercent, 92);

  // 3. POST /engines/codex/accounts (add relay)
  const relay1 = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/codex/accounts', {
    kind: 'relay',
    label: '中转 A',
    baseUrl: 'http://127.0.0.1:8317/v1',
    apiKey: 'sk-relay-secret-aaa',
    authMode: 'bearer',
  });
  assert.equal(relay1.status, 200);
  assert.equal(relay1.body.account.secretConfigured, true);
  assert.ok(!JSON.stringify(relay1.body).includes('sk-relay-secret-aaa'));

  const relay2 = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/codex/accounts', {
    kind: 'relay',
    label: '中转 B',
    baseUrl: 'http://127.0.0.1:8318/v1',
    apiKey: 'sk-relay-secret-bbb',
  });
  assert.equal(relay2.status, 200);

  // 4. PUT /engines/codex/accounts/order
  const reordered = await invokeRoute(ctx, 'PUT', '/api/v1/cockpit/engines/codex/accounts/order', {
    accountIds: [relay2.body.account.id, relay1.body.account.id],
  });
  assert.equal(reordered.status, 200);
  assert.deepEqual(
    reordered.body.engine.accounts.map(a => a.id),
    [relay2.body.account.id, relay1.body.account.id],
  );

  // 5. POST /engines/codex/accounts/:id/activate -> reconciles active runs!
  const activated = await invokeRoute(ctx, 'POST', `/api/v1/cockpit/engines/codex/accounts/${relay2.body.account.id}/activate`, {});
  assert.equal(activated.status, 200);
  assert.equal(activated.body.retiredSessions, 2);
  assert.equal(reconciledCalls.length, 1);
  assert.equal(reconciledCalls[0].id, relay2.body.account.id);

  // 6. Enrich cockpit engine status includes poolSummary & accountsPreview
  const enriched = enrichCockpitEngineStatus(
    { engine: 'codex', routeKind: 'relay', routeLabel: '中转', quotaState: 'relay', modelCount: 5 },
    { engineAccounts, cliScanner },
  );
  assert.equal(enriched.activeAccountId, relay2.body.account.id);
  assert.equal(enriched.poolSummary.total, 2);
  assert.equal(enriched.accountsPreview.length, 2);

  // 7. Cooldown + clearCooldown & auth_expired recover via PATCH /accounts/:id
  engineAccounts.markAccountCooling(relay1.body.account.id, new Date(Date.now() + 30 * 60_000).toISOString(), '429');
  assert.equal(engineAccounts.requireAccount(relay1.body.account.id).status, 'cooling');
  const cleared = await invokeRoute(ctx, 'PATCH', `/api/v1/cockpit/accounts/${relay1.body.account.id}`, { clearCooldown: true });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.account.status, 'ready');

  engineAccounts.markAccountAuthExpired(relay1.body.account.id, '403 vm2api: api_key_expired');
  assert.equal(engineAccounts.requireAccount(relay1.body.account.id).status, 'auth_expired');
  const recovered = await invokeRoute(ctx, 'PATCH', `/api/v1/cockpit/accounts/${relay1.body.account.id}`, { recover: true });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.account.status, 'ready');
  assert.equal(recovered.body.account.lastError, undefined);

  // 8. POST /sessions/:stageId/switch-account
  const wi = store.createWorkItem({ projectId: 'p1', template: 'session', title: 'S', goal: 'G' });
  const stage = store.listStageTasks(wi.id)[0];
  engineAccounts.setProjectPolicy('p1','codex',{ mode:'pin', allowedAccountIds:[relay2.body.account.id] });
  const denied = await invokeRoute(ctx,'POST',`/api/v1/cockpit/sessions/${stage.id}/switch-account`,{accountId:relay1.body.account.id});
  assert.equal(denied.status,409);
  assert.equal(sessionSwitchCalls.length,0);
  assert.equal(store.getWorkItem(wi.id).accountId,undefined);
  engineAccounts.setProjectPolicy('p1','codex',{mode:'inherit'});
  const switched = await invokeRoute(ctx, 'POST', `/api/v1/cockpit/sessions/${stage.id}/switch-account`, {
    accountId: relay1.body.account.id,
    pinToSession: true,
  });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.retiredActive, true);
  assert.equal(store.getWorkItem(wi.id).accountId, relay1.body.account.id);
  assert.equal(store.getWorkItem(wi.id).accountPinned, true);
  assert.equal(sessionSwitchCalls[0].stageId, stage.id);

  // 9. DELETE /accounts/:id
  const del = await invokeRoute(ctx, 'DELETE', `/api/v1/cockpit/accounts/${relay1.body.account.id}`);
  assert.equal(del.status, 200);
  assert.equal(engineAccounts.getAccount(relay1.body.account.id), undefined);
});

test('AP-04: LocalModelCatalog standby probes run serially (concurrency=1) and respect standbyCacheTtlMs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-os-ap04-throttle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let concurrent = 0;
  let maxConcurrent = 0;
  let calls = 0;
  const catalog = new LocalModelCatalog(dir, {
    standbyCacheTtlMs: 60_000,
    probe: async () => {
      calls++;
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await delay(30);
      concurrent--;
      return {
        options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
        routeKind: 'official',
        routeLabel: 'Google AI Ultra',
        quotaState: 'available',
        quota: { windows: [{ label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 12 }] },
        probedAt: new Date().toISOString(),
      };
    },
  });
  t.after(() => catalog.stop());

  await Promise.all([
    catalog.refreshAccount('agy', 'a1', { force: true }),
    catalog.refreshAccount('agy', 'a2', { force: true }),
    catalog.refreshAccount('agy', 'a3', { force: true }),
  ]);
  assert.equal(maxConcurrent, 1);
  assert.equal(calls, 3);
  assert.equal(catalog.accountQuota('agy', 'a2')?.windows[0]?.usedPercent, 12);

  // Second call within TTL uses cache without invoking probe
  await catalog.refreshAccount('agy', 'a2', { force: false });
  assert.equal(calls, 3);
});

test('quota updates belong to the running account and drive the real selector',t=>{
  const dir=mkdtempSync(join(tmpdir(),'account-quota-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {db}=openDatabase(':memory:');t.after(()=>db.close());
  const registry=new EngineAccountRegistry({db,dataDir:dir});
  const a=registry.createAccount({engine:'codex',kind:'oauth',label:'A',status:'ready'});
  const b=registry.createAccount({engine:'codex',kind:'oauth',label:'B',status:'ready'});
  const catalog=new LocalModelCatalog(dir,{activeAccountId:e=>registry.getActiveAccount(e)?.id});
  const pool=new AccountPoolSelector({registry,getQuota:(e,id)=>catalog.accountQuota(e,id)});
  registry.updateEngine('codex',{rotationEnabled:true,acknowledgeTos:true,rotationPreemptPercent:95});
  for (const [id,usedPercent] of [[a.id,98],[b.id,23]]) catalog.recordCodexRateLimits({primary:{windowDurationMins:300,usedPercent}},id);
  assert.equal(catalog.engineStatus('codex').quota.windows[0].usedPercent,98);
  assert.equal(catalog.accountQuota('codex',b.id).windows[0].usedPercent,23);
  assert.equal(pool.pickAccount({engine:'codex'}).account.id,b.id);
});

test('OpenAPI exposes scan, login, management, switch and continuation with path and body contracts', async()=>{
  const {buildOpenApiDocument}=await import('../src/task-center/api-contract.ts');
  const {paths}=buildOpenApiDocument('test');
  for (const [path,verb] of [['engines','get'],['engines/scan','post'],['engines/{engine}','patch'],['engines/{engine}/test','post'],['engines/{engine}/accounts','post'],['engines/{engine}/accounts/login/start','post'],['login/{loginId}','get'],['login/{loginId}/input','post'],['login/{loginId}/cancel','post'],['accounts/{accountId}','patch'],['accounts/{accountId}','delete'],['engines/{engine}/accounts/order','put'],['engines/{engine}/accounts/{accountId}/activate','post'],['engines/{engine}/accounts/refresh','post'],['sessions/{stageId}/switch-account','post'],['sessions/{stageId}/confirm-rotation','post']]) {
    const op=paths['/api/v1/cockpit/'+path]?.[verb]; assert.ok(op,path);assert.equal(op.parameters.length,(path.match(/\{/g)??[]).length);
    assert.ok(op.responses[path.endsWith('confirm-rotation')?202:200].content['application/json'].schema);
  }
});

test('HTTP routes validate testCommand, dryRun relay URL/headers, and block deleting an account mid-login', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-os-ap-http-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const engineAccounts = new EngineAccountRegistry({ db, dataDir: dir, store });
  const cliScanner = new CliScanner({ env: { PATH: '', HOME: dir }, includeMacAppBundles: false });
  const oauthAcct = engineAccounts.createAccount({ engine: 'agy', kind: 'oauth', label: 'OAuth A', status: 'ready' });
  const authManager = new AccountAuthManager({ dataDir: dir, registry: engineAccounts, env: { PATH: '', HOME: dir } });
  authManager.listActiveLogins = () => [{
    loginId: 'login-live',
    engine: 'agy',
    accountId: oauthAcct.id,
    isNewAccount: false,
    status: 'waiting_browser',
    outputTail: '',
    ptySupported: true,
    startedAt: new Date().toISOString(),
  }];
  const accountPool = new AccountPoolSelector({ registry: engineAccounts });
  const ctx = {
    dataDir: dir,
    store,
    executor: {
      usesAccount: () => false,
      sessionEngine: () => 'agy',
      reconcileAccountChange: () => 0,
      retireSessionForAccountSwitch: () => false,
    },
    engineAccounts,
    cliScanner,
    authManager,
    accountPool,
    readJsonBody: async () => ({}),
    send: () => {},
  };

  // Invalid customCommand and sensitive customEnv rejected on /test
  const badCmd = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/codex/test', { customCommand: ['bad\ncmd'] });
  assert.equal(badCmd.status, 400);
  const badEnv = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/codex/test', { customEnv: { OPENAI_API_KEY: 'sk-leak' } });
  assert.equal(badEnv.status, 400);

  // dryRun relay rejects query/hash URLs and invalid header names consistently with validateSafeBaseUrl
  const badQuery = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/codex/accounts', {
    kind: 'relay',
    baseUrl: 'https://relay.example.com/v1?token=abc',
    dryRun: true,
  });
  assert.equal(badQuery.status, 200);
  assert.equal(badQuery.body.ok, false);
  const badHdr = await invokeRoute(ctx, 'POST', '/api/v1/cockpit/engines/codex/accounts', {
    kind: 'relay',
    baseUrl: 'https://relay.example.com/v1',
    headers: { 'Bad Header': 'val' },
    dryRun: true,
  });
  assert.equal(badHdr.status, 200);
  assert.equal(badHdr.body.ok, false);

  // Deleting an account with an active OAuth login returns 409
  const delBusy = await invokeRoute(ctx, 'DELETE', `/api/v1/cockpit/accounts/${oauthAcct.id}`);
  assert.equal(delBusy.status, 409);
  assert.ok(engineAccounts.getAccount(oauthAcct.id));
});
