import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  evaluateCoreSyncState,
  hasCoreProcessChanged,
  isLegacyCollabPatchError,
  isLoopbackCoreUrl,
  restartAndWaitForCore,
  stripLegacyCollabV2Fields,
} from '../desktop/src/core-sync.ts';
import { settingsHtml } from '../desktop/src/ui/lobby.ts';
import { CoreClient } from '../desktop/src/api.ts';

const EXPECTED = { desktopVersion: '0.1.0', schemaVersion: 65, buildCommit: 'abc1234' };

function makeHealthy(overrides = {}) {
  return {
    ok: true,
    protocolVersion: 1,
    capabilities: {
      mobilePairing: true,
      keepAwake: true,
      pushRelay: true,
      collaborationV2: true,
      coreRestart: true,
    },
    runtime: {
      coreVersion: '1.0.0',
      schemaVersion: 65,
      buildCommit: 'abc1234',
      startedAt: '2026-12-09T00:00:00.000Z',
      pid: 1001,
      managedBy: 'launchd',
      canSelfRestart: true,
      configRestartRequired: false,
      codeUpdatePending: false,
    },
    ...overrides,
  };
}

function setupJsdom(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:1420/' });
  const keys = ['window', 'document', 'HTMLElement', 'HTMLButtonElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLDialogElement', 'Node', 'Element', 'CustomEvent', 'Event', 'AbortController', 'AbortSignal', 'localStorage', 'fetch', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const originals = new Map();
  for (const key of keys) originals.set(key, globalThis[key]);
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLDialogElement = dom.window.HTMLDialogElement;
  globalThis.Node = dom.window.Node;
  globalThis.Element = dom.window.Element;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.Event = dom.window.Event;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.AbortSignal = dom.window.AbortSignal;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.requestAnimationFrame = fn => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame = id => clearTimeout(id);
  t.after(() => {
    for (const [key, value] of originals) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
  });
  return dom;
}

function makeCockpitSnapshot(sessionState = 'waiting', strategy = 'auto') {
  return {
    available: true,
    projectId: 'p1',
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/tmp/demo', isDefault: true, origin: 'cockpit', activeLocalCount: 0 }],
    agents: [
      { id: 'agy', name: 'Antigravity', engine: 'agy', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
      { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [],
    items: [
      {
        workItem: {
          id: 'wi-1',
          projectId: 'p1',
          title: '核心同步测试会话',
          goal: 'test',
          status: sessionState === 'running' ? 'running' : 'pending',
          template: 'session',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
          requestedAgents: { develop: 'agy' },
        },
        stage: {
          id: 'st-1',
          workItemId: 'wi-1',
          seq: 1,
          stageKey: 'develop',
          capability: 'develop',
          status: 'claimed',
          agentId: 'agy',
          attempts: 1,
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
        session: {
          stageId: 'st-1',
          attempt: 1,
          state: sessionState,
          rounds: [
            {
              number: 1,
              state: sessionState === 'running' ? 'running' : 'review',
              startedAt: '2026-12-09T00:00:00.000Z',
              inputs: [{ seq: 1, text: 'hello', at: '2026-12-09T00:00:00.000Z' }],
              steps: [],
              conclusion: sessionState === 'running' ? '' : 'done',
            },
          ],
          pendingInputs: [],
          permissionMode: 'auto',
          model: { requested: 'default', switchable: true },
          effort: { requested: 'default', switchable: false },
          canAccept: false,
          approvals: [],
          handoffReady: { available: false, reason: 'none' },
          collaboration: {
            policy: {
              enabled: true,
              strategy,
              maxDelegationsPerChain: 6,
              maxParallelReadonly: 3,
              maxDepth: 1,
              longRunRemindMinutes: 30,
            },
            activeChainUsed: 0,
            activeChainLimit: 6,
            waitingForDelegations: false,
            autoResumePaused: false,
            delegations: [],
          },
        },
      },
    ],
    archivedCount: 0,
    processSettings: { idleTimeoutMinutes: 30, delegationLongRunRemindMinutes: 30 },
  };
}

test('CR-02: evaluateCoreSyncState accurately classifies all 5 sync states', () => {
  // 1. ok
  const ok = evaluateCoreSyncState(makeHealthy(), EXPECTED);
  assert.equal(ok.reason, 'ok');
  assert.equal(ok.showBanner, false);
  assert.match(ok.metaLabel, /v1\.0\.0 · schema 65 · abc1234 · launchd 托管/);

  // 2. core_outdated (missing runtime / schema behind / legacy fallback hit)
  const legacyNoRuntime = evaluateCoreSyncState({ ok: true, protocolVersion: 1, capabilities: { mobilePairing: true } }, EXPECTED);
  assert.equal(legacyNoRuntime.reason, 'core_outdated');
  assert.equal(legacyNoRuntime.showBanner, true);
  assert.equal(legacyNoRuntime.showRestartAction, true);

  const schemaBehind = evaluateCoreSyncState(makeHealthy({ runtime: { ...makeHealthy().runtime, schemaVersion: 63 } }), EXPECTED);
  assert.equal(schemaBehind.reason, 'core_outdated');
  assert.equal(schemaBehind.showBanner, true);

  const fallbackHit = evaluateCoreSyncState(makeHealthy(), EXPECTED, { legacyCollabFallbackHit: true });
  assert.equal(fallbackHit.reason, 'core_outdated');
  assert.equal(fallbackHit.showBanner, true);

  // 3. code_updated
  const codeUpdated = evaluateCoreSyncState(
    makeHealthy({ runtime: { ...makeHealthy().runtime, codeUpdatePending: true, diskCommit: 'def5678' } }),
    EXPECTED,
  );
  assert.equal(codeUpdated.reason, 'code_updated');
  assert.equal(codeUpdated.showBanner, true);
  assert.match(codeUpdated.message, /abc1234 → def5678/);

  // 4. config_changed
  const configChanged = evaluateCoreSyncState(
    makeHealthy({ runtime: { ...makeHealthy().runtime, configRestartRequired: true } }),
    EXPECTED,
  );
  assert.equal(configChanged.reason, 'config_changed');
  assert.equal(configChanged.showBanner, true);

  // 5. desktop_outdated (no restart banner!)
  const desktopOutdated = evaluateCoreSyncState(
    makeHealthy({ runtime: { ...makeHealthy().runtime, schemaVersion: 70 } }),
    EXPECTED,
  );
  assert.equal(desktopOutdated.reason, 'desktop_outdated');
  assert.equal(desktopOutdated.showBanner, false);
  assert.equal(desktopOutdated.showRestartAction, false);
  assert.match(desktopOutdated.message, /建议更新桌面端/);
});

test('CR-02 & CR-03: pure helpers and restartAndWaitForCore handle new-PID verification, 409 guards, and 404 loopback vs remote fallback', async () => {
  assert.equal(isLoopbackCoreUrl('http://127.0.0.1:17421'), true);
  assert.equal(isLoopbackCoreUrl('http://localhost:7420'), true);
  assert.equal(isLoopbackCoreUrl('https://mac-studio.tail1234.ts.net'), false);

  const patch = { enabled: true, strategy: 'verify', strategyScope: 'turn', returnAfterTurn: { enabled: true, strategy: 'auto' } };
  assert.equal(isLegacyCollabPatchError(Object.assign(new Error("Unrecognized key(s) in object: 'strategyScope'"), { status: 400 }), patch), true);
  assert.equal(isLegacyCollabPatchError(Object.assign(new Error('server error'), { status: 500 }), patch), false);
  assert.deepEqual(stripLegacyCollabV2Fields(patch), { enabled: true, strategy: 'verify' });

  // Same PID must NOT resolve as restarted; new PID resolves
  assert.equal(hasCoreProcessChanged({ pid: 1001, startedAt: '2026-12-09T00:00:00.000Z' }, makeHealthy()), false);
  assert.equal(hasCoreProcessChanged({ pid: 1001, startedAt: '2026-12-09T00:00:00.000Z' }, makeHealthy({ runtime: { ...makeHealthy().runtime, pid: 2002 } })), true);

  // 1. Standard 202 restart waits past old PID + disconnect until new PID appears
  const healthSeq = [
    makeHealthy(), // stale old PID 1001
    null,          // shutting down / offline
    makeHealthy({ runtime: { ...makeHealthy().runtime, pid: 2002, startedAt: '2026-12-09T00:01:00.000Z' } }),
  ];
  let idx = 0;
  const restartRes = await restartAndWaitForCore({
    client: {
      baseUrl: 'http://127.0.0.1:17421',
      async restartCore() {
        return { restarting: true, previousPid: 1001, previousStartedAt: '2026-12-09T00:00:00.000Z', managedBy: 'launchd' };
      },
      async healthInfo() {
        return healthSeq[Math.min(idx++, healthSeq.length - 1)];
      },
    },
    pollIntervalMs: 5,
    timeoutMs: 1000,
    sleep: async () => {},
  });
  assert.equal(restartRes.outcome, 'restarted');
  assert.equal(restartRes.health.runtime.pid, 2002);
  assert.equal(restartRes.usedLaunchdFallback, false);

  // 2. 404 + loopback + Tauri -> calls invokeLaunchdFallback and waits for new runtime PID
  let launchdCalled = 0;
  let fallbackPoll = 0;
  const fallbackRes = await restartAndWaitForCore({
    client: {
      baseUrl: 'http://127.0.0.1:17421',
      async restartCore() {
        throw Object.assign(new Error('接口不存在'), { status: 404 });
      },
      async healthInfo() {
        fallbackPoll++;
        if (fallbackPoll === 1) return { ok: true, protocolVersion: 1, capabilities: { mobilePairing: true } }; // still old legacy core
        if (fallbackPoll === 2) return null; // restarting
        return makeHealthy({ runtime: { ...makeHealthy().runtime, pid: 3003 } });
      },
    },
    previousHealth: { ok: true, protocolVersion: 1, capabilities: { mobilePairing: true } },
    isTauri: () => true,
    invokeLaunchdFallback: async () => { launchdCalled++; return 'local.agent-os.core'; },
    pollIntervalMs: 5,
    timeoutMs: 1000,
    sleep: async () => {},
  });
  assert.equal(launchdCalled, 1);
  assert.equal(fallbackRes.outcome, 'restarted');
  assert.equal(fallbackRes.usedLaunchdFallback, true);
  assert.equal(fallbackRes.health.runtime.pid, 3003);

  // 3. 404 + remote core (even in Tauri!) -> MUST NOT invoke local launchctl!
  let remoteLaunchdCalled = 0;
  const remoteRes = await restartAndWaitForCore({
    client: {
      baseUrl: 'https://remote-core.example.com',
      async restartCore() {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      },
      async healthInfo() { return null; },
    },
    isTauri: () => true,
    invokeLaunchdFallback: async () => { remoteLaunchdCalled++; return 'nope'; },
    sleep: async () => {},
  });
  assert.equal(remoteLaunchdCalled, 0);
  assert.equal(remoteRes.outcome, 'remote_legacy');
  assert.match(remoteRes.message, /远端核心/);

  // 4. 409 CORE_MANUAL_MANAGED -> manual command hint
  const manualRes = await restartAndWaitForCore({
    client: {
      baseUrl: 'http://127.0.0.1:17421',
      async restartCore() {
        throw Object.assign(new Error('手动启动'), { status: 409, code: 'CORE_MANUAL_MANAGED', managedBy: 'manual' });
      },
      async healthInfo() { return null; },
    },
    sleep: async () => {},
  });
  assert.equal(manualRes.outcome, 'manual_managed');
  assert.equal(manualRes.command, 'pnpm start:center');
});

test('CR-02 JSDOM: CockpitApp banner restart (idle direct, running inline confirm, manual hint) and legacy 400 collab fallback without flicker', async t => {
  const dom = setupJsdom(t);
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');

  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  // ---- Scenario A: Idle core outdated -> direct restart -> new PID reconnects -> banner clears ----
  {
    const snap = makeCockpitSnapshot('waiting', 'auto');
    let currentHealth = makeHealthy({
      runtime: { ...makeHealthy().runtime, pid: 1001, schemaVersion: 63 },
    });
    const restartBodies = [];
    let healthPollsAfterRestart = 0;

    globalThis.fetch = async (url, init = {}) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/v1/health') {
        if (restartBodies.length > 0) {
          healthPollsAfterRestart++;
          if (healthPollsAfterRestart === 1) return json(currentHealth); // old PID still dying
          currentHealth = makeHealthy({ runtime: { ...makeHealthy().runtime, pid: 2002, schemaVersion: 65, startedAt: '2026-12-09T00:05:00.000Z' } });
        }
        return json(currentHealth);
      }
      if (parsed.pathname === '/api/v1/core/restart') {
        restartBodies.push(JSON.parse(String(init.body || '{}')));
        return json({ restarting: true, previousPid: 1001, previousStartedAt: currentHealth.runtime.startedAt, managedBy: 'launchd' }, 202);
      }
      if (parsed.pathname === '/api/v1/cockpit') return json(snap);
      if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
      if (parsed.pathname === '/api/v1/events') {
        return new Response(new ReadableStream({
          start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return json({});
    };

    const root = dom.window.document.getElementById('root');
    const client = new CoreClient('http://127.0.0.1:17421', 'tok');
    const app = new CockpitApp(client, root, () => {}, () => {}, snap, undefined, undefined, {
      coreRestartPollIntervalMs: 5,
      coreRestartTimeoutMs: 2000,
      expectedCoreVersion: EXPECTED,
    });
    try {
      await app.start();
      await new Promise(r => setTimeout(r, 40));

      const banner = root.querySelector('[data-core-sync-banner]');
      assert.equal(banner.hidden, false, 'outdated core must render top sync banner');
      assert.match(banner.textContent, /旧版本/);
      const restartBtn = banner.querySelector('[data-restart-core]');
      assert.ok(restartBtn);

      // Idle session -> click immediately invokes POST /api/v1/core/restart with force: false
      restartBtn.click();
      await new Promise(r => setTimeout(r, 80));

      assert.equal(restartBodies.length, 1);
      assert.equal(restartBodies[0].force, false);
      assert.match(banner.textContent, /核心已重启并就绪/);
      assert.equal(banner.querySelector('[data-restart-core]'), null, 'outdated restart action cleared after upgrade');
    } finally {
      app.stop();
    }
  }

  // ---- Scenario B: Running session -> inline confirmation before force: true ----
  {
    const runningSnap = makeCockpitSnapshot('running', 'auto');
    const restartBodies = [];
    let currentHealth = makeHealthy({
      runtime: { ...makeHealthy().runtime, pid: 4001, codeUpdatePending: true, diskCommit: 'def9999' },
    });

    globalThis.fetch = async (url, init = {}) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/v1/health') {
        if (restartBodies.length > 0) {
          currentHealth = makeHealthy({ runtime: { ...makeHealthy().runtime, pid: 4002, codeUpdatePending: false, buildCommit: 'def9999' } });
        }
        return json(currentHealth);
      }
      if (parsed.pathname === '/api/v1/core/restart') {
        restartBodies.push(JSON.parse(String(init.body || '{}')));
        return json({ restarting: true, previousPid: 4001, previousStartedAt: currentHealth.runtime.startedAt, managedBy: 'launchd' }, 202);
      }
      if (parsed.pathname === '/api/v1/cockpit') return json(runningSnap);
      if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
      if (parsed.pathname === '/api/v1/events') {
        return new Response(new ReadableStream({
          start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return json({});
    };

    const root = dom.window.document.getElementById('root');
    const client = new CoreClient('http://127.0.0.1:17421', 'tok');
    const app = new CockpitApp(client, root, () => {}, () => {}, runningSnap, undefined, undefined, {
      coreRestartPollIntervalMs: 5,
      coreRestartTimeoutMs: 2000,
      expectedCoreVersion: EXPECTED,
    });
    try {
      await app.start();
      await new Promise(r => setTimeout(r, 40));

      const banner = root.querySelector('[data-core-sync-banner]');
      assert.equal(banner.hidden, false);
      assert.match(banner.textContent, /abc1234 → def9999/);

      // First click MUST NOT call restart API — shows inline confirmation
      banner.querySelector('[data-restart-core]').click();
      await new Promise(r => setTimeout(r, 20));
      assert.equal(restartBodies.length, 0, 'must not immediately restart while a session is running');
      assert.ok(banner.querySelector('[data-core-restart-confirm-force]'), 'inline confirm primary button shown');
      assert.match(banner.textContent, /1 个会话正在执行/);

      // Cancel keeps core untouched
      banner.querySelector('[data-core-restart-cancel]').click();
      await new Promise(r => setTimeout(r, 15));
      assert.equal(restartBodies.length, 0);
      assert.ok(banner.querySelector('[data-restart-core]'));

      // Click again and confirm force restart
      banner.querySelector('[data-restart-core]').click();
      banner.querySelector('[data-core-restart-confirm-force]').click();
      await new Promise(r => setTimeout(r, 80));

      assert.equal(restartBodies.length, 1);
      assert.equal(restartBodies[0].force, true);
      assert.match(banner.textContent, /核心已重启并就绪/);
    } finally {
      app.stop();
    }
  }

  // ---- Scenario C1: Real pre-CR-01 /api/v1/health omits collaborationV2 -> proactive strip (zero 400!), honest disabled scope bar ----
  {
    const snap = makeCockpitSnapshot('waiting', 'auto');
    const patchPayloads = [];
    let persistedStrategy = 'auto';

    globalThis.fetch = async (url, init = {}) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/v1/health') {
        // Exact shape returned by live pre-PR-#283 core: collaborationV2 is undefined (NOT false!)
        return json({ ok: true, protocolVersion: 1, capabilities: { mobilePairing: true, keepAwake: true, pushRelay: true } });
      }
      if (parsed.pathname === '/api/v1/stages/st-1/collaboration' && init.method === 'PATCH') {
        const body = JSON.parse(String(init.body || '{}'));
        patchPayloads.push(body);
        if ('strategyScope' in body || 'returnAfterTurn' in body) {
          return json({ error: 'Unrecognized key: "strategyScope"' }, 400);
        }
        persistedStrategy = body.strategy ?? persistedStrategy;
        return json({
          collaboration: {
            policy: {
              enabled: true,
              strategy: persistedStrategy,
              maxDelegationsPerChain: 6,
              maxParallelReadonly: 3,
              maxDepth: 1,
              longRunRemindMinutes: 30,
            },
            activeChainUsed: 0,
            activeChainLimit: 6,
            waitingForDelegations: false,
            autoResumePaused: false,
            delegations: [],
          },
        });
      }
      if (parsed.pathname === '/api/v1/cockpit') return json(snap);
      if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
      if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
      if (parsed.pathname === '/api/v1/events') {
        return new Response(new ReadableStream({
          start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return json({});
    };

    const root = dom.window.document.getElementById('root');
    const client = new CoreClient('http://127.0.0.1:17421', 'tok');
    const app = new CockpitApp(client, root, () => {}, () => {}, snap, undefined, undefined, {
      expectedCoreVersion: EXPECTED,
    });
    try {
      await app.start();
      root.querySelector('[data-session="wi-1"]').click();
      await new Promise(r => setTimeout(r, 40));

      const toggleBtn = root.querySelector('[data-collab-open-popover="session"]');
      assert.ok(toggleBtn, 'collab popover trigger exists');
      toggleBtn.click();
      const verifyBtn = root.querySelector('[data-collab-strategy="verify"][data-collab-scope="session"]');
      assert.ok(verifyBtn, 'verify strategy card exists');
      verifyBtn.click();
      await new Promise(r => setTimeout(r, 60));

      // Proactive strip because /api/v1/health lacked capabilities.collaborationV2 === true -> single clean PATCH, zero 400!
      assert.equal(patchPayloads.length, 1);
      assert.equal('strategyScope' in patchPayloads[0], false);
      assert.equal('returnAfterTurn' in patchPayloads[0], false);
      assert.equal(patchPayloads[0].strategy, 'verify');
      assert.equal(persistedStrategy, 'verify');

      const verifyBtnAfter = root.querySelector('[data-collab-strategy="verify"][data-collab-scope="session"]');
      assert.equal(verifyBtnAfter?.getAttribute('aria-checked'), 'true', 'verify stays selected with zero flicker');

      // Scope toggle is honestly disabled on legacy core and reports session-only note
      const turnScopeBtn = root.querySelector('[data-collab-scope-opt="turn"][data-collab-scope="session"]');
      const sessionScopeBtn = root.querySelector('[data-collab-scope-opt="session"][data-collab-scope="session"]');
      assert.equal(turnScopeBtn?.disabled, true);
      assert.equal(sessionScopeBtn?.disabled, true);
      assert.equal(sessionScopeBtn?.getAttribute('aria-checked'), 'true');
      assert.match(root.querySelector('[data-collab-scope-note]')?.textContent ?? '', /重启核心/);

      // Top sync banner is visible prompting core restart
      const banner = root.querySelector('[data-core-sync-banner]');
      assert.equal(banner.hidden, false);
      assert.match(banner.textContent, /旧版本/);
    } finally {
      app.stop();
    }
  }

  // ---- Scenario C2: Click races ahead of /api/v1/health -> hits zod/v4 400 -> auto-fallback succeeds without flicker ----
  {
    const snap = makeCockpitSnapshot('waiting', 'auto');
    const patchPayloads = [];
    let persistedStrategy = 'auto';

    globalThis.fetch = async (url, init = {}) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/v1/health') {
        // Simulate health endpoint temporarily failing/not returned before first click
        return new Response('unavailable', { status: 503 });
      }
      if (parsed.pathname === '/api/v1/stages/st-1/collaboration' && init.method === 'PATCH') {
        const body = JSON.parse(String(init.body || '{}'));
        patchPayloads.push(body);
        if ('strategyScope' in body || 'returnAfterTurn' in body) {
          return json({ error: 'Unrecognized key: "strategyScope"' }, 400);
        }
        persistedStrategy = body.strategy ?? persistedStrategy;
        return json({
          collaboration: {
            policy: {
              enabled: true,
              strategy: persistedStrategy,
              maxDelegationsPerChain: 6,
              maxParallelReadonly: 3,
              maxDepth: 1,
              longRunRemindMinutes: 30,
            },
            activeChainUsed: 0,
            activeChainLimit: 6,
            waitingForDelegations: false,
            autoResumePaused: false,
            delegations: [],
          },
        });
      }
      if (parsed.pathname === '/api/v1/cockpit') return json(snap);
      if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
      if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
      if (parsed.pathname === '/api/v1/events') {
        return new Response(new ReadableStream({
          start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return json({});
    };

    const root = dom.window.document.getElementById('root');
    const client = new CoreClient('http://127.0.0.1:17421', 'tok');
    const app = new CockpitApp(client, root, () => {}, () => {}, snap, undefined, undefined, {
      expectedCoreVersion: EXPECTED,
    });
    try {
      await app.start();
      root.querySelector('[data-session="wi-1"]').click();
      await new Promise(r => setTimeout(r, 40));

      root.querySelector('[data-collab-open-popover="session"]').click();
      root.querySelector('[data-collab-strategy="dual_review"][data-collab-scope="session"]').click();
      await new Promise(r => setTimeout(r, 60));

      assert.equal(patchPayloads.length, 2);
      assert.equal('strategyScope' in patchPayloads[0], true);
      assert.equal('strategyScope' in patchPayloads[1], false);
      assert.equal(patchPayloads[1].strategy, 'dual_review');
      assert.equal(persistedStrategy, 'dual_review');

      const dualBtnAfter = root.querySelector('[data-collab-strategy="dual_review"][data-collab-scope="session"]');
      assert.equal(dualBtnAfter?.getAttribute('aria-checked'), 'true', 'dual_review stays selected without rollback flicker');
      const banner = root.querySelector('[data-core-sync-banner]');
      assert.equal(banner.hidden, false);
    } finally {
      app.stop();
    }
  }

  // ---- Scenario D: New core stale SSE event arriving right after PATCH confirm MUST NOT bounce back strategy ----
  {
    const snap = makeCockpitSnapshot('waiting', 'auto');
    let sseController;
    const encoder = new TextEncoder();

    globalThis.fetch = async (url, init = {}) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/v1/health') return json(makeHealthy());
      if (parsed.pathname === '/api/v1/stages/st-1/collaboration' && init.method === 'PATCH') {
        const body = JSON.parse(String(init.body || '{}'));
        return json({
          collaboration: {
            policy: {
              enabled: true,
              strategy: body.strategy ?? 'verify',
              strategyScope: body.strategyScope ?? 'turn',
              returnAfterTurn: { enabled: true, strategy: 'auto' },
              maxDelegationsPerChain: 6,
              maxParallelReadonly: 3,
              maxDepth: 1,
              longRunRemindMinutes: 30,
            },
            activeChainUsed: 0,
            activeChainLimit: 6,
            waitingForDelegations: false,
            autoResumePaused: false,
            delegations: [],
          },
        });
      }
      if (parsed.pathname === '/api/v1/cockpit') return json(snap);
      if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 1, workItems: [] });
      if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
      if (parsed.pathname === '/api/v1/events') {
        return new Response(new ReadableStream({
          start(c) {
            sseController = c;
            init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return json({});
    };

    const root = dom.window.document.getElementById('root');
    const client = new CoreClient('http://127.0.0.1:17421', 'tok');
    const app = new CockpitApp(client, root, () => {}, () => {}, snap, undefined, undefined, {
      expectedCoreVersion: EXPECTED,
    });
    try {
      await app.start();
      root.querySelector('[data-session="wi-1"]').click();
      await new Promise(r => setTimeout(r, 40));

      root.querySelector('[data-collab-open-popover="session"]').click();
      root.querySelector('[data-collab-strategy="verify"][data-collab-scope="session"]').click();
      await new Promise(r => setTimeout(r, 50));

      assert.equal(
        root.querySelector('[data-collab-strategy="verify"][data-collab-scope="session"]')?.getAttribute('aria-checked'),
        'true',
      );

      // Push delayed pre-PATCH SSE work_item.updated with stale strategy='auto'
      const staleEvent = {
        seq: 2,
        type: 'work_item.updated',
        at: '2026-12-09T00:00:01.000Z',
        payload: {
          collaborationOnly: true,
          workItem: {
            ...snap.items[0].workItem,
            collaboration: {
              enabled: true,
              strategy: 'auto',
              maxDelegationsPerChain: 6,
              maxParallelReadonly: 3,
              maxDepth: 1,
              longRunRemindMinutes: 30,
            },
          },
        },
      };
      sseController.enqueue(encoder.encode(`id: 2\nevent: work_item.updated\ndata: ${JSON.stringify(staleEvent)}\n\n`));
      await new Promise(r => setTimeout(r, 30));

      // Stale event MUST be ignored -> verify stays lit with zero bounce!
      assert.equal(
        root.querySelector('[data-collab-strategy="verify"][data-collab-scope="session"]')?.getAttribute('aria-checked'),
        'true',
        'delayed pre-PATCH SSE frame must not bounce verify back to auto',
      );

      // Genuine third-party update to dual_review IS accepted immediately!
      const thirdPartyEvent = {
        seq: 3,
        type: 'work_item.updated',
        at: '2026-12-09T00:00:02.000Z',
        payload: {
          collaborationOnly: true,
          workItem: {
            ...snap.items[0].workItem,
            collaboration: {
              enabled: true,
              strategy: 'dual_review',
              strategyScope: 'session',
              maxDelegationsPerChain: 6,
              maxParallelReadonly: 3,
              maxDepth: 1,
              longRunRemindMinutes: 30,
            },
          },
        },
      };
      sseController.enqueue(encoder.encode(`id: 3\nevent: work_item.updated\ndata: ${JSON.stringify(thirdPartyEvent)}\n\n`));
      await new Promise(r => setTimeout(r, 30));

      assert.equal(
        root.querySelector('[data-collab-strategy="dual_review"][data-collab-scope="session"]')?.getAttribute('aria-checked'),
        'true',
        'genuine third-party update is applied immediately',
      );
    } finally {
      app.stop();
    }
  }
});

test('CR-02: factory settingsHtml renders one-click restart button when restartRequired is true', () => {
  const html = settingsHtml('connection', '<div>body</div>', true);
  assert.match(html, /配置已保存，待重启核心生效/);
  assert.match(html, /data-restart-core/);
  assert.match(html, /立即重启核心/);

  const restartingHtml = settingsHtml('connection', '<div>body</div>', true, { restarting: true });
  assert.match(restartingHtml, /核心重启中/);
  assert.doesNotMatch(restartingHtml, /data-restart-core/);
});
