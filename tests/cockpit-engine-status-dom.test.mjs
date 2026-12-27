import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { CockpitEngineRefreshResponseSchema, CockpitSchema } from '../src/task-center/api-contract.ts';

test('cockpit API exposes engines in /cockpit and supports POST /cockpit/engines/refresh', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-engines-api-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const { db, lock } = openDatabase(join(dataDir, 'center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();

  let refreshes = 0;
  const modelCatalog = new LocalModelCatalog(dataDir, {
    env: { HOME: root },
    probe: async engine => {
      refreshes++;
      if (engine === 'codex') {
        return {
          options: [{ value: 'gpt-5.4', label: 'GPT-5.4', supportedEfforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' }],
          version: '0.171.0',
          routeKind: 'official',
          routeLabel: 'ChatGPT Plus',
          accountLabel: 'w***@example.com',
          quotaState: 'available',
          quota: { windows: [{ label: '5h', windowMinutes: 300, usedPercent: 18, resetsAt: '2026-11-24T00:00:00.000Z' }] },
          probedAt: new Date().toISOString(),
        };
      }
      if (engine === 'agy') {
        return {
          options: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
          version: '1.5.17',
          routeKind: 'official',
          routeLabel: 'Google AI Ultra',
          quotaState: 'available',
          quota: {
            windows: [
              { label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 4, resetsAt: '2026-11-25T11:55:12.000Z' },
              { label: 'Gemini · 7d', windowMinutes: 10080, usedPercent: 4, resetsAt: '2026-12-01T03:17:28.000Z' },
              { label: 'Claude/GPT · 5h', windowMinutes: 300, usedPercent: 0 },
              { label: 'Claude/GPT · 7d', windowMinutes: 10080, usedPercent: 0 },
            ],
            creditsSummary: 'AI Credits 余额 50',
          },
          probedAt: new Date().toISOString(),
        };
      }
      return {
        options: [{ value: 'opus', label: 'Opus', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' }],
        version: '2.1.311',
        routeKind: 'relay',
        routeLabel: '中转 · vm2api',
        quotaState: 'relay',
        probedAt: new Date().toISOString(),
      };
    },
  });
  await modelCatalog.warm(['claude-code', 'codex', 'agy']);
  modelCatalog.recordRuntimeAlert('claude-code', 'HTTP 403 vm2api: api_key_expired');

  const fakeExecutor = {
    session: () => { throw new Error('unused'); },
    diff: () => ({ rounds: [] }),
  };
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: [{ id: 'p', name: '偃师', workspaceDir: root }],
    cockpit: {
      executor: fakeExecutor,
      projectId: 'p',
      modelCatalog,
      agents: [
        { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', projects: ['p'] },
        { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', projects: ['p'] },
        { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', projects: ['p'] },
      ],
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    modelCatalog.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    lock?.release();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const initialRes = await fetch(`${baseUrl}/api/v1/cockpit`, { headers: authHeaders });
  assert.equal(initialRes.status, 200);
  const initialBody = CockpitSchema.parse(await initialRes.json());
  assert.equal(initialBody.engines?.length, 3);
  const claudeStatus = initialBody.engines.find(e => e.engine === 'claude-code');
  const codexStatus = initialBody.engines.find(e => e.engine === 'codex');
  const agyStatus = initialBody.engines.find(e => e.engine === 'agy');
  assert.equal(claudeStatus?.routeLabel, '中转 · vm2api');
  assert.equal(claudeStatus?.lastRuntimeAlert?.code, 'auth_expired');
  assert.equal(codexStatus?.quota?.windows[0].usedPercent, 18);
  assert.equal(agyStatus?.routeLabel, 'Google AI Ultra');
  assert.equal(agyStatus?.quotaState, 'available');
  assert.equal(agyStatus?.quota?.windows.length, 4);
  assert.equal(agyStatus?.quota?.windows[0].label, 'Gemini · 5h');
  assert.equal(agyStatus?.quota?.creditsSummary, 'AI Credits 余额 50');
  assert.deepEqual(initialBody.agents.find(a => a.id === 'agy')?.models?.find(m => m.value === 'gemini-4-neon')?.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);

  const refreshOne = await fetch(`${baseUrl}/api/v1/cockpit/engines/refresh`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ engine: 'claude-code' }),
  });
  assert.equal(refreshOne.status, 200);
  const refreshBody = CockpitEngineRefreshResponseSchema.parse(await refreshOne.json());
  assert.equal(refreshBody.engines.length, 1);
  assert.equal(refreshBody.engines[0].engine, 'claude-code');
  assert.equal(refreshBody.engines[0].lastRuntimeAlert, undefined, 'manual refresh clears stale alert');

  const emptyRefresh = await fetch(`${baseUrl}/api/v1/cockpit/engines/refresh`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(emptyRefresh.status, 200);
  assert.equal((await emptyRefresh.json()).engines.length, 3);
  assert.ok(refreshes >= 7);

  // Lazy refresh with maxAgeMs skips fresh engines and validates bounds
  const beforeLazy = refreshes;
  const lazyRefresh = await fetch(`${baseUrl}/api/v1/cockpit/engines/refresh`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ maxAgeMs: 60_000 }),
  });
  assert.equal(lazyRefresh.status, 200);
  const lazyBody = CockpitEngineRefreshResponseSchema.parse(await lazyRefresh.json());
  assert.equal(lazyBody.engines.length, 3);
  assert.equal(refreshes, beforeLazy, 'maxAgeMs skips fresh engines over HTTP');

  const badMaxAge = await fetch(`${baseUrl}/api/v1/cockpit/engines/refresh`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ maxAgeMs: 100 }),
  });
  assert.equal(badMaxAge.status, 400);

  const badJson = await fetch(`${baseUrl}/api/v1/cockpit/engines/refresh`, {
    method: 'POST',
    headers: authHeaders,
    body: '{invalid',
  });
  assert.equal(badJson.status, 400);

  const badEngine = await fetch(`${baseUrl}/api/v1/cockpit/engines/refresh`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ engine: 'unknown-cli' }),
  });
  assert.equal(badEngine.status, 400);
});

test('cockpit DOM: integrated sidebar hosts popovers, collapses nav, displays relay/quota states, and refreshes engines', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-rail.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });

  let refreshedCount = 0;
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '跟随 CLI 默认', source: 'default' }] },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '跟随 CLI 默认', source: 'default' }] },
      { id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', models: [{ value: 'default', label: '跟随 CLI 默认', source: 'default' }] },
    ],
    todayInterventions: { called: 1, proactive: 2, acceptance: 0, handoff: 0, escape: 0 },
    engines: [
      {
        engine: 'codex',
        version: '0.171.0',
        routeKind: 'official',
        routeLabel: 'ChatGPT Plus',
        accountLabel: 'w***@example.com',
        quotaState: 'available',
        quota: { windows: [{ label: '5h', windowMinutes: 300, usedPercent: 24, resetsAt: new Date(Date.now() + 90 * 60_000).toISOString() }] },
        usageSummary: {
          window5h: { tokens: 9_600_000, inputTokens: 400_000, outputTokens: 120_000, cacheReadTokens: 9_080_000, cacheWriteTokens: 0, costUsd: 3.18 },
          window7d: { tokens: 112_400_000, inputTokens: 3_000_000, outputTokens: 1_200_000, cacheReadTokens: 108_200_000, cacheWriteTokens: 0, costUsd: 42.8, unpricedTokens: 10_000 },
          total: { tokens: 548_000_000, inputTokens: 15_000_000, outputTokens: 6_000_000, cacheReadTokens: 527_000_000, cacheWriteTokens: 0, costUsd: 218.5 },
          cacheHitRate: 0.94,
          activeSessions: 1,
        },
        modelCount: 35,
        probedAt: new Date().toISOString(),
      },
      {
        engine: 'agy',
        version: '1.5.17',
        routeKind: 'official',
        routeLabel: 'Google AI Ultra',
        quotaState: 'available',
        quota: {
          windows: [
            { label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 12, resetsAt: new Date(Date.now() + 75 * 60_000).toISOString() },
            { label: 'Gemini · 7d', windowMinutes: 10080, usedPercent: 6, resetsAt: new Date(Date.now() + 5 * 24 * 3600_000).toISOString() },
            { label: 'Claude/GPT · 5h', windowMinutes: 300, usedPercent: 0, resetsAt: '1970-01-01T00:00:00Z' },
            { label: 'Claude/GPT · 7d', windowMinutes: 10080, usedPercent: 0 },
          ],
          creditsSummary: 'AI Credits 余额 50',
        },
        usageSummary: {
          window5h: { tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unmeterableCalls: 1 },
          window7d: { tokens: 80_000, inputTokens: 60_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unpricedTokens: 80_000 },
          total: { tokens: 80_000, inputTokens: 60_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unpricedTokens: 80_000 },
          activeSessions: 0,
        },
        modelCount: 11,
        probedAt: new Date().toISOString(),
      },
      {
        engine: 'claude-code',
        version: '2.1.311',
        routeKind: 'relay',
        routeLabel: '中转 · vm2api',
        quotaState: 'relay',
        modelCount: 30,
        lastRuntimeAlert: { code: 'auth_expired', summary: '403 vm2api: api_key_expired', at: new Date().toISOString() },
        probedAt: new Date().toISOString(),
      },
    ],
    items: [],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/engines') {
      return Response.json({
        engines: snapshot.engines.map(e => ({
          engine: e.engine,
          kind: 'native',
          displayName: e.engine === 'agy' ? 'Antigravity' : e.engine === 'codex' ? 'Codex' : 'Claude Code',
          enabled: true,
          installed: true,
          version: e.version,
          rotationEnabled: false,
          rotationStrategy: 'priority',
          candidates: [],
          installHint: { command: e.engine, docsUrl: 'https://example.com', note: '' },
          poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
          accounts: [{
            id: `host_${e.engine}`,
            engine: e.engine,
            kind: 'host_default',
            label: '本机默认',
            accountLabel: e.accountLabel,
            sortOrder: 0,
            enabled: true,
            active: true,
            routeKind: e.routeKind,
            routeLabel: e.routeLabel,
            secretConfigured: false,
            status: 'ready',
            quota: e.quota,
            usageSummary: e.usageSummary,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
          }],
          status: e,
        })),
      });
    }
    if (path === '/api/v1/cockpit/catalog') {
      return Response.json({ items: [], scannedAt: new Date().toISOString() });
    }
    if (path === '/api/v1/cockpit/engines/refresh') {
      refreshedCount++;
      delete snapshot.engines[2].lastRuntimeAlert;
      snapshot.engines[2].routeLabel = '中转 · vm2api';
      return Response.json({ engines: snapshot.engines });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-rail.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 60, minRetryMs: 20, maxRetryMs: 60 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  const until = async (pred, timeoutMs = 2000) => {
    const end = Date.now() + timeoutMs;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM assertion timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-cockpit-connection]').textContent === '核心已连接');

  // Global controls share the sidebar with (but live outside) the replaceable list
  assert.equal(document.querySelector('header.top'), null);
  assert.ok(document.querySelector('aside.cockpit-sidebar > [data-cockpit-nav]'));
  assert.equal(document.querySelector('aside.cockpit-rail'), null);

  // Toggle nav collapse via rail chat icon
  const navToggle = document.querySelector('[data-rail-toggle-nav]');
  navToggle.click();
  assert.equal(document.querySelector('[data-cockpit-body]').classList.contains('is-nav-collapsed'), true);
  navToggle.click();
  assert.equal(document.querySelector('[data-cockpit-body]').classList.contains('is-nav-collapsed'), false);

  // The stable footer opens Agent Center directly, even when the sidebar is collapsed.
  const tools = document.querySelector('aside.cockpit-sidebar > .cockpit-rail');
  const enginesBtn = document.querySelector('[data-rail-engines]');
  assert.ok(tools.contains(enginesBtn));
  assert.ok(tools.contains(document.querySelector('[data-rail-popover-toggle="core"]')));
  assert.equal(document.querySelector('[data-rail-popover="engines"]'), null, 'legacy engine status popover must be retired');
  assert.equal(enginesBtn.classList.contains('has-alert'), true);

  // Clicking engine icon directly enters Agent Center full-page view
  enginesBtn.click();
  await until(() => !document.querySelector('[data-cockpit-engines-host]').hidden && document.querySelector('[data-ea-view]'));
  assert.equal(enginesBtn.classList.contains('is-active'), true);
  assert.equal(refreshedCount, 0, 'opening Agent Center when all engines are fresh must NOT trigger refresh');
  const enginesHost = document.querySelector('[data-cockpit-engines-host]');
  assert.match(enginesHost.textContent, /Antigravity/);
  assert.match(enginesHost.textContent, /\$42\.80\+/);
  assert.match(enginesHost.textContent, /Cache 94%/);
  assert.match(enginesHost.textContent, /403 vm2api: api_key_expired/);
  assert.match(enginesHost.textContent, /进程治理/);

  // Clicking engine icon again returns to sessions view
  enginesBtn.click();
  await until(() => document.querySelector('[data-cockpit-engines-host]').hidden);

  // New session strip hides engine summary line while keeping refresh action
  const strip = document.querySelector('[data-new-engine-strip]');
  assert.equal(strip.hidden, false);
  assert.doesNotMatch(strip.textContent, /Claude · 中转 · vm2api/);
  assert.match(strip.textContent, /重新检测本机模型与状态/);
  const pickAgent = id => {
    document.querySelector('[data-session-new] [data-agent-toggle]').click();
    document.querySelector(`[data-agent-popover] [data-agent-pick="${id}"]`).click();
  };
  pickAgent('codex');
  assert.doesNotMatch(strip.textContent, /ChatGPT Plus/);
  pickAgent('agy');
  assert.doesNotMatch(strip.textContent, /Google AI Ultra/);

  // Clicking refresh button in new session strip clears alert on rail badge
  strip.querySelector('[data-cockpit-engines-refresh]').click();
  await until(() => refreshedCount === 1 && !enginesBtn.classList.contains('has-alert'));

  // Theme popover updates document theme
  document.querySelector('[data-rail-popover-toggle="theme"]').click();
  assert.equal(document.querySelector('[data-rail-popover="theme"]').hidden, false);
  document.querySelector('[data-theme-choice="dark"]').click();
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(document.querySelector('[data-rail-popover="theme"]').hidden, true);

  // Core popover opens and closes on Escape
  document.querySelector('[data-rail-popover-toggle="core"]').click();
  assert.equal(document.querySelector('[data-rail-popover="core"]').hidden, false);
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.querySelector('[data-rail-popover="core"]').hidden, true);
});

test('cockpit DOM: entering Agent Center lazily refreshes stale engines with cooldown', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-lazy.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });

  const staleAt = new Date(Date.now() - 12 * 60_000).toISOString();
  const freshAt = new Date().toISOString();
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '跟随 CLI 默认', source: 'default' }] },
      { id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', models: [{ value: 'default', label: '跟随 CLI 默认', source: 'default' }] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [
      {
        engine: 'codex',
        version: '0.171.0',
        routeKind: 'official',
        routeLabel: 'ChatGPT Plus',
        accountLabel: 'w***@example.com',
        quotaState: 'available',
        quota: { windows: [{ label: '5h', windowMinutes: 300, usedPercent: 10 }] },
        modelCount: 10,
        probedAt: freshAt,
      },
      {
        engine: 'agy',
        version: '1.5.21',
        routeKind: 'official',
        routeLabel: 'Google AI Ultra',
        accountLabel: 'a***@example.com',
        quotaState: 'available',
        quota: { windows: [{ label: 'Gemini · 5h', windowMinutes: 300, usedPercent: 20 }] },
        modelCount: 8,
        probedAt: staleAt,
        activeAccountId: 'agy-1',
        accountsPreview: [
          { id: 'agy-1', label: '主号 A', kind: 'oauth', enabled: true, active: true, routeKind: 'official', status: 'ready' },
          { id: 'agy-2', label: '备用 B', kind: 'oauth', enabled: true, active: false, routeKind: 'official', status: 'ready' },
        ],
      },
    ],
    items: [],
  };

  const refreshCalls = [];
  let gate = null;
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/engines') return Response.json({ engines: [] });
    if (path === '/api/v1/cockpit/catalog') return Response.json({ items: [], scannedAt: new Date().toISOString() });
    if (path === '/api/v1/cockpit/engines/refresh') {
      const body = options.body ? JSON.parse(options.body) : {};
      refreshCalls.push(body);
      await new Promise(resolve => { gate = resolve; });
      snapshot.engines[1].probedAt = new Date().toISOString();
      return Response.json({ engines: [snapshot.engines[1]] });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-lazy.invalid', 'token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    {
      pollIntervalMs: 50,
      minRetryMs: 20,
      maxRetryMs: 60,
      engineLazyRefreshMaxAgeMs: 5 * 60_000,
      engineLazyRefreshCooldownMs: 60_000,
    },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  const until = async (pred, timeoutMs = 2000) => {
    const end = Date.now() + timeoutMs;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM assertion timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-cockpit-connection]').textContent === '核心已连接');

  // Before clicking engine rail icon -> zero lazy refresh calls
  const enginesBtn = document.querySelector('[data-rail-engines]');
  assert.equal(document.querySelector('[data-cockpit-engines-host]').hidden, true);
  assert.equal(refreshCalls.length, 0);

  // Clicking engine icon opens Agent Center and triggers lazy refresh for ONLY the stale engine ('agy')
  enginesBtn.click();
  await until(() => refreshCalls.length === 1 && typeof gate === 'function');
  assert.deepEqual(refreshCalls[0], { engine: 'agy', maxAgeMs: 5 * 60_000 });
  gate();
  await until(() => !document.querySelector('[data-cockpit-engines-host]').hidden);

  // Leaving and immediately re-entering Agent Center respects cooldown
  snapshot.engines[1].probedAt = staleAt;
  enginesBtn.click();
  assert.equal(document.querySelector('[data-cockpit-engines-host]').hidden, true);
  enginesBtn.click();
  assert.equal(document.querySelector('[data-cockpit-engines-host]').hidden, false);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(refreshCalls.length, 1, 're-entering Agent Center within cooldown must not trigger another lazy refresh');
});
