/**
 * AP-05 / AP-06：桌面端引擎扫描与账号池 UI、左侧浮层快切、独立「引擎与账号管理」视图、
 * ToS 门控自动轮换、官方 OAuth + PTY 兜底 / 中转添加弹窗、会话内原地切号与项目级账号策略。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const at = '2026-12-02T00:00:00.000Z';

function makeProject(id, name, workspaceDir, extra = {}) {
  return {
    id,
    name,
    workspaceDir,
    pathExists: true,
    isGitRepo: true,
    branches: ['main'],
    currentBranch: 'main',
    headSha: 'abcdef1234567',
    origin: 'cockpit',
    activeLocalCount: 0,
    worktreeCount: 0,
    legacyCleanupCount: 0,
    ...extra,
  };
}

function makeEngineFull(engine, overrides = {}) {
  const displayName = engine === 'claude-code' ? 'Claude Code' : engine === 'codex' ? 'Codex' : 'Antigravity';
  return {
    engine,
    kind: 'builtin',
    displayName,
    enabled: true,
    installed: true,
    selectedPath: `/usr/local/bin/${engine === 'claude-code' ? 'claude' : engine}`,
    version: '1.5.21',
    activeAccountId: `${engine}-host`,
    rotationEnabled: false,
    rotationStrategy: 'priority',
    candidates: [{ path: `/usr/local/bin/${engine}`, realPath: `/usr/local/bin/${engine}`, source: 'PATH', version: '1.5.21' }],
    installHint: { command: `npm i -g ${engine}`, docsUrl: 'https://example.com/docs', note: '安装后点击重新扫描' },
    poolSummary: {
      total: 2,
      enabled: 2,
      ready: 2,
      cooling: 0,
      authExpired: 0,
      unauthenticated: 0,
      rotationEnabled: false,
      rotationStrategy: 'priority',
    },
    accounts: [
      {
        id: `${engine}-host`,
        engine,
        kind: 'host_default',
        label: '本机默认',
        accountLabel: 'alice@example.com',
        sortOrder: 0,
        enabled: true,
        active: true,
        routeKind: 'official',
        routeLabel: '官方订阅',
        secretConfigured: false,
        status: 'ready',
        createdAt: at,
        updatedAt: at,
      },
      {
        id: `${engine}-acc-2`,
        engine,
        kind: 'oauth',
        label: '备用号 B',
        accountLabel: 'bob@example.com',
        sortOrder: 1,
        enabled: true,
        active: false,
        routeKind: 'official',
        routeLabel: '官方订阅',
        secretConfigured: false,
        status: 'ready',
        createdAt: at,
        updatedAt: at,
      },
    ],
    ...overrides,
  };
}

function makeEngineStatus(engine, overrides = {}) {
  return {
    engine,
    version: '1.5.21',
    routeKind: 'official',
    routeLabel: 'Google AI Ultra',
    accountLabel: 'alice@example.com',
    quotaState: 'available',
    quota: { windows: [{ label: 'Gemini · 5h', usedPercent: 12 }] },
    modelCount: 8,
    probedAt: at,
    skillCount: 12,
    skillErrorCount: 0,
    activeAccountId: `${engine}-host`,
    poolSummary: {
      total: 2,
      enabled: 2,
      ready: 2,
      cooling: 0,
      authExpired: 0,
      unauthenticated: 0,
      rotationEnabled: false,
      rotationStrategy: 'priority',
    },
    accountsPreview: [
      { id: `${engine}-host`, label: '本机默认', kind: 'host_default', enabled: true, active: true, routeKind: 'official', status: 'ready' },
      { id: `${engine}-acc-2`, label: '备用号 B', kind: 'oauth', enabled: true, active: false, routeKind: 'official', status: 'ready' },
    ],
    ...overrides,
  };
}

function makeSessionItem(id, projectId, overrides = {}) {
  return {
    workItem: {
      id,
      projectId,
      template: 'session',
      title: '排查接口超时',
      goal: '排查接口超时',
      status: 'running',
      workspaceMode: 'local',
      requestedAgents: { develop: 'local-agy' },
      createdAt: at,
      updatedAt: at,
    },
    stage: {
      id: `stage-${id}`,
      workItemId: id,
      seq: 0,
      stageKey: 'session',
      capability: 'develop',
      agentId: 'local-agy',
      status: 'claimed',
      attempts: 1,
      updatedAt: at,
    },
    session: {
      stageId: `stage-${id}`,
      attempt: 1,
      state: 'review',
      worktree: `/repos/${projectId}`,
      workspace: { mode: 'local', isGitRepo: true },
      permissionMode: 'auto',
      canAccept: true,
      approvals: [],
      pendingInputs: [],
      rounds: [],
      account: { id: 'agy-host', label: '本机默认', accountLabel: 'alice@example.com', routeLabel: 'Google AI Ultra' },
      ...overrides,
    },
  };
}

async function mountCockpit(t, { baseUrl = 'http://127.0.0.1:17429', snapshot, routes, opener }) {
  const dom = new JSDOM('<div id="app"></div>', { url: `${baseUrl}/` });
  const originals = new Map(
    ['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage', 'requestAnimationFrame', 'Event', 'MouseEvent']
      .map(key => [key, globalThis[key]]),
  );
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: undefined,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
  });
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = options.method ?? 'GET';
    if (path === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit' && method === 'GET') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ method, path, body });
    const routed = await routes?.(method, path, body);
    if (routed) return routed;
    throw new Error(`Unexpected fetch: ${method} ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const stubOpener = {
    canOpenPaths: true,
    url: async () => {},
    path: async () => 'opened',
    pickFolders: async () => [],
    ...opener,
  };
  const app = new CockpitApp(
    new CoreClient(baseUrl, 'test-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 5000, minRetryMs: 50, maxRetryMs: 100 },
    stubOpener,
  );
  t.after(() => {
    app.stop();
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });
  await app.start();
  const until = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error('timed out waiting for UI condition');
      await new Promise(r => setTimeout(r, 10));
    }
  };
  return { dom, app, requests, until };
}

test('AP-05 DOM: left-rail popover quick-switch, engines view, ToS gate, OAuth + Relay modals', async t => {
  const openedUrls = [];
  const enginesData = [makeEngineFull('claude-code'), makeEngineFull('codex'), makeEngineFull('agy')];
  const snapshot = {
    available: true,
    projects: [makeProject('p1', 'demo', '/repos/demo')],
    agents: [{ id: 'local-agy', name: 'agy', engine: 'agy', permissionMode: 'auto' }],
    engines: [makeEngineStatus('agy')],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  };

  let loginPollCount = 0;
  const routes = async (method, path, body) => {
    if (method === 'GET' && path === '/api/v1/cockpit/engines') {
      return Response.json({ engines: enginesData });
    }
    if (method === 'POST' && path === '/api/v1/cockpit/engines/scan') {
      return Response.json({ engines: enginesData, scanned: ['claude-code', 'codex', 'agy'] });
    }
    if (method === 'POST' && path === '/api/v1/cockpit/engines/agy/accounts/agy-acc-2/activate') {
      snapshot.engines[0].activeAccountId = 'agy-acc-2';
      return Response.json({ engine: enginesData[2] });
    }
    if (method === 'PATCH' && path === '/api/v1/cockpit/engines/agy') {
      if (body.rotationEnabled && body.acknowledgeTos) {
        enginesData[2].rotationEnabled = true;
        enginesData[2].tosAcknowledgedAt = at;
        enginesData[2].poolSummary.rotationEnabled = true;
      }
      return Response.json({ engine: enginesData[2], engines: enginesData });
    }
    if (method === 'POST' && path === '/api/v1/cockpit/engines/agy/accounts') {
      if (body.dryRun) return Response.json({ ok: true, message: '中转连通正常 (HTTP 200)' });
      const created = {
        id: 'agy-relay-1',
        engine: 'agy',
        kind: body.kind,
        label: body.label,
        sortOrder: 2,
        enabled: true,
        active: false,
        routeKind: 'relay',
        routeLabel: '中转 · relay.example.com',
        baseUrl: body.baseUrl,
        secretConfigured: true,
        status: 'ready',
        createdAt: at,
        updatedAt: at,
      };
      enginesData[2].accounts.push(created);
      enginesData[2].poolSummary.total += 1;
      enginesData[2].poolSummary.ready += 1;
      return Response.json({ account: created, engine: enginesData[2] });
    }
    if (method === 'POST' && path === '/api/v1/cockpit/engines/agy/accounts/login/start') {
      return Response.json({
        login: {
          loginId: 'login-1',
          engine: 'agy',
          accountId: 'agy-oauth-3',
          isNewAccount: true,
          status: 'waiting_browser',
          authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=xyz',
          outputTail: 'Opening browser...',
          ptySupported: true,
          startedAt: at,
        },
      });
    }
    if (method === 'GET' && path === '/api/v1/cockpit/login/login-1') {
      loginPollCount += 1;
      return Response.json({
        login: {
          loginId: 'login-1',
          engine: 'agy',
          accountId: 'agy-oauth-3',
          isNewAccount: true,
          status: loginPollCount >= 1 ? 'succeeded' : 'waiting_browser',
          authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=xyz',
          outputTail: 'Login succeeded',
          ptySupported: true,
          startedAt: at,
          finishedAt: at,
        },
      });
    }
    return undefined;
  };

  const { requests, until } = await mountCockpit(t, {
    snapshot,
    routes,
    opener: { url: async u => { openedUrls.push(u); } },
  });

  // 1. 打开左侧引擎浮层：验证快切下拉、池摘要与「管理账号 →」入口
  document.querySelector('[data-rail-popover-toggle="engines"]').click();
  await until(() => document.querySelector('[data-quick-switch-account="agy"]'));
  assert.match(document.querySelector('[data-rail-popover="engines"]').textContent, /池内 2\/2 可用/);
  assert.match(document.querySelector('[data-rail-popover="engines"]').textContent, /管理账号 →/);

  const quickSelect = document.querySelector('[data-quick-switch-account="agy"]');
  quickSelect.value = 'agy-acc-2';
  quickSelect.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => requests.some(r => r.path === '/api/v1/cockpit/engines/agy/accounts/agy-acc-2/activate'));

  // 2. 点击「管理账号 →」切到独立引擎与账号管理视图
  document.querySelector('[data-open-engines-view="agy"]').click();
  await until(() => document.querySelector('[data-ea-scan]') && document.querySelector('[data-ea-rotation-toggle]'));
  assert.ok(document.querySelector('[data-cockpit-body]').classList.contains('is-engines-view'));

  // 3. 首次勾选自动轮换 → 弹出 ToS 确认弹窗 → 确认后发 PATCH + acknowledgeTos: true
  const rotToggle = document.querySelector('[data-ea-rotation-toggle]');
  rotToggle.checked = true;
  rotToggle.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => document.querySelector('[data-ea-tos-confirm]'));
  document.querySelector('[data-ea-tos-confirm]').click();
  await until(() => !document.querySelector('[data-ea-tos-confirm]') && requests.some(r => r.method === 'PATCH' && r.path === '/api/v1/cockpit/engines/agy' && r.body?.acknowledgeTos === true));

  // 4. 添加账号弹窗：中转 Tab 连通测试 + 保存
  document.querySelector('[data-ea-open-add]').click();
  await until(() => document.querySelector('[data-ea-modal-tab="relay"]'));
  document.querySelector('[data-ea-modal-tab="relay"]').click();
  await until(() => document.querySelector('[data-ea-field="baseUrl"]'));
  const urlInput = document.querySelector('[data-ea-field="baseUrl"]');
  urlInput.value = 'https://relay.example.com/v1';
  urlInput.dispatchEvent(new Event('input', { bubbles: true }));
  const keyInput = document.querySelector('[data-ea-field="apiKey"]');
  keyInput.value = 'sk-test-12345';
  keyInput.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('[data-ea-test-relay]').click();
  await until(() => document.querySelector('.ea-ok'));
  document.querySelector('[data-ea-save-relay]').click();
  await until(() => !document.querySelector('[data-ea-save-relay]') && requests.some(r => r.method === 'POST' && r.path === '/api/v1/cockpit/engines/agy/accounts' && !r.body?.dryRun));

  // 5. 添加账号弹窗：本机核心下官方 OAuth 不重复自动拉起浏览器（由原生 CLI 拉起），仍显示手动打开按钮
  document.querySelector('[data-ea-open-add]').click();
  await until(() => document.querySelector('[data-ea-start-oauth]'));
  document.querySelector('[data-ea-start-oauth]').click();
  await until(() => document.querySelector('[data-ea-open-auth-url]'));
  assert.equal(openedUrls.length, 0, 'local core must not double-open browser URL already opened by native CLI');
  document.querySelector('[data-ea-open-auth-url]').click();
  await until(() => openedUrls.length === 1 && openedUrls[0].includes('accounts.google.com'));
});

test('AP-05 & AP-06 DOM: in-session account switch, rotation banner, 0-engine cold start, and project account policies', async t => {
  const proj = makeProject('p1', 'work-repo', '/repos/work-repo', {
    accountPolicies: {
      codex: { projectId: 'p1', engine: 'codex', mode: 'allowlist', allowedAccountIds: ['work-a','work-b'], blockRelays: true, updatedAt: at },
      agy: { projectId: 'p1', engine: 'agy', mode: 'pin', allowedAccountIds: ['agy-acc-2'], blockRelays: true, updatedAt: at },
    },
  });
  const item = makeSessionItem('w1', 'p1', {
    rotationNotice: {
      fromAccount: '本机默认',
      reason: '当前账号额度耗尽且本轮已有文件编辑，请确认后再切号继续',
      hadSideEffects: true,
    },
  });
  const snapshot = {
    available: true,
    projects: [proj],
    agents: [{ id: 'local-agy', name: 'agy', engine: 'agy', permissionMode: 'auto' }],
    engines: [makeEngineStatus('agy')],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [item],
  };

  const routes = async (method, path, body) => {
    if (method === 'POST' && path === '/api/v1/cockpit/sessions/stage-w1/switch-account') {
      item.session.account = { id: body.accountId, label: '备用号 B', pinned: true };
      item.session.rotationNotice = undefined;
      return Response.json({ switched: true, workItemId: 'w1', stageId: 'stage-w1', retiredActive: true });
    }
    if (method === 'PATCH' && path === '/api/v1/cockpit/projects/p1') {
      assert.deepEqual(Object.keys(body.accountPolicies), ['agy']);
      proj.accountPolicies = { ...proj.accountPolicies,
        agy: {
          projectId: 'p1',
          engine: 'agy',
          mode: body.accountPolicies.agy.mode,
          allowedAccountIds: body.accountPolicies.agy.allowedAccountIds ?? [],
          blockRelays: Boolean(body.accountPolicies.agy.blockRelays),
          updatedAt: at,
        },
      };
      return Response.json({ project: proj, projects: [proj] });
    }
    return undefined;
  };

  const { requests, until } = await mountCockpit(t, { snapshot, routes });

  // 1. 打开会话 → 验证会话头原地切号下拉 & 副作用轮换确认条
  await until(() => document.querySelector('[data-session="w1"]'));
  document.querySelector('[data-session="w1"]').click();
  await until(() => document.querySelector('[data-session-account-select="stage-w1"]'));
  assert.ok(document.querySelector('[data-session-rotation-banner]'), 'rotation confirmation banner rendered');
  const sessionSelect = document.querySelector('[data-session-account-select="stage-w1"]');
  sessionSelect.value = 'agy-acc-2';
  sessionSelect.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => !document.querySelector('[data-session-rotation-banner]') && requests.some(r => r.path === '/api/v1/cockpit/sessions/stage-w1/switch-account' && r.body?.accountId === 'agy-acc-2' && r.body?.pinToSession === false));

  // 2. 打开项目设置弹窗 → 验证「账号策略（可选）」回填与热保存
  document.querySelector('[data-project-menu-toggle="p1"]').click();
  await until(() => {
    const btn = document.querySelector('[data-project-menu-action="settings"]');
    return btn && !btn.disabled;
  });
  document.querySelector('[data-project-menu-action="settings"]').click();
  await until(() => document.querySelector('[data-project-policies-details]'));

  const agyModeSelect = document.querySelector('[data-project-policy-mode="agy"]');
  const agyBlockRelays = document.querySelector('[data-project-policy-block-relays="agy"]');
  assert.equal(agyModeSelect.value, 'pin');
  assert.equal(agyBlockRelays.checked, true);

  // 切回 inherit 并取消禁用中转 → 提交保存
  agyModeSelect.value = 'inherit';
  agyModeSelect.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => document.querySelector('[data-project-policy-mode="agy"]').value === 'inherit');
  const agyBlockRelaysAfter = document.querySelector('[data-project-policy-block-relays="agy"]');
  agyBlockRelaysAfter.checked = false;
  agyBlockRelaysAfter.dispatchEvent(new Event('change', { bubbles: true }));

  document.querySelector('[data-project-settings-form]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await until(() => requests.some(r => r.method === 'PATCH' && r.path === '/api/v1/cockpit/projects/p1' && r.body?.accountPolicies?.agy?.mode === 'inherit'));
});

test('AP-06 DOM: 0-engine cold start shows scan CTA on new session screen', async t => {
  const snapshot = {
    available: true,
    projects: [makeProject('p1', 'demo', '/repos/demo')],
    agents: [],
    engines: [],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  };
  const { until } = await mountCockpit(t, { snapshot });
  await until(() => document.querySelector('[data-new-agent-empty] [data-open-engines-view]'));
  assert.match(document.querySelector('[data-new-agent-empty]').textContent, /扫描 \/ 添加本机 CLI/);
});

test('AP-05 DOM: picking a Magpie candidate fills "agy run acp" and pinning same account keeps friendly notice', async t => {
  const agyFull = makeEngineFull('agy', {
    candidates: [
      { path: '/usr/local/bin/agy', realPath: '/usr/local/bin/agy', source: 'path', version: '1.5.21' },
      { path: '/Applications/magpie.app/Contents/MacOS/magpie', realPath: '/Applications/magpie.app/Contents/MacOS/magpie', source: 'app-bundle', version: '1.5.21', wrapper: 'magpie' },
    ],
  });
  const item = makeSessionItem('w1', 'p1');
  const snapshot = {
    available: true,
    projects: [makeProject('p1', 'demo', '/repos/demo')],
    agents: [{ id: 'local-agy', name: 'agy', engine: 'agy', permissionMode: 'auto' }],
    engines: [makeEngineStatus('agy')],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [item],
  };
  const routes = async (method, path, body) => {
    if (method === 'GET' && path === '/api/v1/cockpit/engines') return Response.json({ engines: [agyFull] });
    if (method === 'POST' && path === '/api/v1/cockpit/sessions/stage-w1/switch-account') {
      item.workItem.accountId = body.accountId;
      item.workItem.accountPinned = body.pinToSession;
      return Response.json({ switched: true, workItemId: 'w1', stageId: 'stage-w1', account: { id: body.accountId, label: '本机默认', pinned: body.pinToSession }, retiredActive: false });
    }
    return undefined;
  };
  const { until } = await mountCockpit(t, { snapshot, routes });

  // 1. 同账号勾选锁定 → 提示为「已锁定本会话账号」，而非误导性的「已切换到」
  await until(() => document.querySelector('[data-session="w1"]'));
  document.querySelector('[data-session="w1"]').click();
  await until(() => document.querySelector('[data-session-account-pin="stage-w1"]'));
  const pinBox = document.querySelector('[data-session-account-pin="stage-w1"]');
  pinBox.checked = true;
  pinBox.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => document.querySelector('[data-worktree-notice]')?.textContent?.includes('已锁定本会话账号'));

  // 2. 打开引擎管理页点击 Magpie 候选路径 → 填入 "agy run acp"
  document.querySelector('[data-rail-popover-toggle="engines"]').click();
  await until(() => document.querySelector('[data-open-engines-view="agy"]'));
  document.querySelector('[data-open-engines-view="agy"]').click();
  await until(() => document.querySelector('[data-ea-pick-candidate="/Applications/magpie.app/Contents/MacOS/magpie"]'));
  document.querySelector('[data-ea-pick-candidate="/Applications/magpie.app/Contents/MacOS/magpie"]').click();
  await until(() => document.querySelector('[data-ea-cmd-input]')?.value === '/Applications/magpie.app/Contents/MacOS/magpie agy run acp');
});

test('AP-05 DOM: local agy login auto-opens browser once and keeps modal DOM stable across polls; local claude CLI does not double-open; remote core auto-opens once', async t => {
  const agyFull = makeEngineFull('agy');
  const claudeFull = makeEngineFull('claude-code');
  const makeSnap = () => ({
    available: true,
    projects: [makeProject('p1', 'demo', '/repos/demo')],
    agents: [
      { id: 'local-agy', name: 'agy', engine: 'agy', permissionMode: 'auto' },
      { id: 'local-claude', name: 'claude', engine: 'claude-code', permissionMode: 'auto' },
    ],
    engines: [makeEngineStatus('agy'), makeEngineStatus('claude-code')],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  });
  const agyLoginPayload = {
    loginId: 'login-agy-paste',
    engine: 'agy',
    accountId: 'agy-oauth-new',
    isNewAccount: true,
    status: 'waiting_browser',
    authUrl: 'https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc',
    outputTail: 'Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:',
    ptySupported: true,
    startedAt: at,
  };
  const claudeLoginPayload = {
    loginId: 'login-claude-browser',
    engine: 'claude-code',
    accountId: 'claude-oauth-new',
    isNewAccount: true,
    status: 'waiting_browser',
    authUrl: 'https://claude.com/cai/oauth/authorize?code=true&state=xyz',
    outputTail: 'Opening browser to sign in…\nIf the browser didn\'t open, visit: https://claude.com/cai/oauth/authorize?code=true&state=xyz\nPaste code here if prompted > ',
    ptySupported: true,
    startedAt: at,
  };
  const makeRoutes = () => async (method, path) => {
    if (method === 'GET' && path === '/api/v1/cockpit/engines') return Response.json({ engines: [agyFull, claudeFull] });
    if (method === 'POST' && path === '/api/v1/cockpit/engines/agy/accounts/login/start') return Response.json({ login: agyLoginPayload });
    if (method === 'GET' && path === '/api/v1/cockpit/login/login-agy-paste') return Response.json({ login: agyLoginPayload });
    if (method === 'POST' && path === '/api/v1/cockpit/login/login-agy-paste/cancel') return Response.json({ login: { ...agyLoginPayload, status: 'cancelled' } });
    if (method === 'POST' && path === '/api/v1/cockpit/engines/claude-code/accounts/login/start') return Response.json({ login: claudeLoginPayload });
    if (method === 'GET' && path === '/api/v1/cockpit/login/login-claude-browser') return Response.json({ login: claudeLoginPayload });
    if (method === 'POST' && path === '/api/v1/cockpit/login/login-claude-browser/cancel') return Response.json({ login: { ...claudeLoginPayload, status: 'cancelled' } });
    return undefined;
  };

  // Case A: 本机核心 + agy（原生 agy acp --login 不会自拉浏览器）→ 自动调用 opener.url 一次、展开粘贴区、无变化轮询不重建按钮 DOM、手动打开失败时显式报错
  const localOpened = [];
  let failManualOpen = false;
  {
    const { until } = await mountCockpit(t, {
      baseUrl: 'http://127.0.0.1:17429',
      snapshot: makeSnap(),
      routes: makeRoutes(),
      opener: {
        url: async u => {
          localOpened.push(u);
          if (failManualOpen) throw '系统没能打开：LaunchServices failed';
        },
      },
    });
    document.querySelector('[data-rail-popover-toggle="engines"]').click();
    await until(() => document.querySelector('[data-open-engines-view="agy"]'));
    document.querySelector('[data-open-engines-view="agy"]').click();
    await until(() => document.querySelector('[data-ea-open-add]'));
    document.querySelector('[data-ea-open-add]').click();
    await until(() => document.querySelector('[data-ea-start-oauth]'));
    document.querySelector('[data-ea-start-oauth]').click();
    await until(() => document.querySelector('[data-ea-open-auth-url]') && localOpened.length === 1);
    assert.equal(localOpened[0], agyLoginPayload.authUrl, 'local agy login must auto-open browser once since agy acp --login does not open browser');
    assert.equal(document.querySelector('.ea-pty-box')?.hasAttribute('open'), true, 'paste-code flow auto-expands PTY input drawer');
    await until(() => document.querySelector('[data-ea-open-url-feedback]'));

    // 确认按钮 DOM 节点在未变化刷新下保持原引用，不会被 innerHTML 整页重写吞掉点击
    const btnBefore = document.querySelector('[data-ea-open-auth-url]');
    await new Promise(resolve => setTimeout(resolve, 900));
    const btnAfter = document.querySelector('[data-ea-open-auth-url]');
    assert.equal(btnBefore, btnAfter, 'unchanged login poll must not recreate auth button DOM node');

    // 手动点击失败时不再静默吞错，应展示失败原因与复制引导
    failManualOpen = true;
    btnAfter.click();
    await until(() => document.querySelector('[data-ea-open-url-feedback]')?.textContent?.includes('LaunchServices failed'));
    assert.equal(localOpened.length, 2);
  }

  // Case B: 本机核心 + Claude Code（CLI 明确打印 Opening browser to sign in…）→ 不重复自动拉起，仍允许手动点按钮打开
  const claudeLocalOpened = [];
  {
    const { until } = await mountCockpit(t, {
      baseUrl: 'http://127.0.0.1:17429',
      snapshot: makeSnap(),
      routes: makeRoutes(),
      opener: { url: async u => { claudeLocalOpened.push(u); } },
    });
    document.querySelector('[data-rail-popover-toggle="engines"]').click();
    await until(() => document.querySelector('[data-open-engines-view="claude-code"]'));
    document.querySelector('[data-open-engines-view="claude-code"]').click();
    await until(() => document.querySelector('[data-ea-open-add]'));
    document.querySelector('[data-ea-open-add]').click();
    await until(() => document.querySelector('[data-ea-start-oauth]'));
    document.querySelector('[data-ea-start-oauth]').click();
    await until(() => document.querySelector('[data-ea-open-auth-url]'));
    assert.equal(claudeLocalOpened.length, 0, 'local core must not double-open when CLI already opens browser');
    document.querySelector('[data-ea-open-auth-url]').click();
    await until(() => claudeLocalOpened.length === 1 && claudeLocalOpened[0] === claudeLoginPayload.authUrl);
  }

  // Case C: 远端核心 + Claude Code — 即便 CLI 打印 Opening browser，远端机器无本地浏览器，桌面端仍须自动打开一次
  const remoteOpened = [];
  {
    const { until } = await mountCockpit(t, {
      baseUrl: 'https://remote-core.example.com',
      snapshot: makeSnap(),
      routes: makeRoutes(),
      opener: { url: async u => { remoteOpened.push(u); } },
    });
    document.querySelector('[data-rail-popover-toggle="engines"]').click();
    await until(() => document.querySelector('[data-open-engines-view="claude-code"]'));
    document.querySelector('[data-open-engines-view="claude-code"]').click();
    await until(() => document.querySelector('[data-ea-open-add]'));
    document.querySelector('[data-ea-open-add]').click();
    await until(() => document.querySelector('[data-ea-start-oauth]'));
    document.querySelector('[data-ea-start-oauth]').click();
    await until(() => remoteOpened.length === 1);
    assert.equal(remoteOpened[0], claudeLoginPayload.authUrl);
  }
});

test('DOM: host_default & relay auth_expired accounts render recover CTA (not broken OAuth relogin) and recover via PATCH', async t => {
  const hostClaude = {
    id: 'host-claude-code',
    engine: 'claude-code',
    kind: 'host_default',
    label: '本机默认',
    enabled: true,
    active: true,
    status: 'auth_expired',
    routeKind: 'relay',
    routeLabel: '中转 · vm2api',
    lastError: 'Failed to authenticate. API Error: 403 vm2api: API key has expired',
    sortOrder: 0,
    secretConfigured: false,
    createdAt: at,
    updatedAt: at,
  };
  const oauthExpired = {
    id: 'claude-oauth-exp',
    engine: 'claude-code',
    kind: 'oauth',
    label: 'Claude OAuth',
    enabled: true,
    active: false,
    status: 'auth_expired',
    routeKind: 'official',
    routeLabel: 'Claude Max',
    lastError: '401 unauthorized',
    sortOrder: 100,
    secretConfigured: false,
    createdAt: at,
    updatedAt: at,
  };
  const claudeFull = makeEngineFull('claude-code', {
    activeAccountId: 'host-claude-code',
    poolSummary: { total: 2, ready: 0, cooling: 0, authExpired: 2, rotationEnabled: false, rotationStrategy: 'priority' },
    accounts: [hostClaude, oauthExpired],
  });
  const snap = {
    available: true,
    projects: [makeProject('p1', 'demo', '/repos/demo')],
    agents: [{ id: 'local-claude', name: 'Claude Code', engine: 'claude-code', permissionMode: 'auto' }],
    engines: [makeEngineStatus('claude-code', { routeKind: 'relay', routeLabel: '中转 · vm2api', activeAccountId: 'host-claude-code' })],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  };
  const patchPayloads = [];
  let staleCoreMode = true;
  let releasePatch;
  const { until } = await mountCockpit(t, {
    snapshot: snap,
    routes: async (method, path, body) => {
      if (method === 'GET' && path === '/api/v1/cockpit/engines') return Response.json({ engines: [claudeFull] });
      if (method === 'PATCH' && path === '/api/v1/cockpit/accounts/host-claude-code') {
        patchPayloads.push(body);
        if (releasePatch) await new Promise(r => { const done = releasePatch; releasePatch = null; done(r); });
        if (staleCoreMode) {
          // 模拟旧核心忽略 recover 字段，返回 HTTP 200 但 status 仍为 auth_expired
          return Response.json({ account: hostClaude, engine: claudeFull });
        }
        hostClaude.status = 'ready';
        delete hostClaude.lastError;
        claudeFull.poolSummary.ready = 1;
        claudeFull.poolSummary.authExpired = 0;
        return Response.json({ account: hostClaude, engine: claudeFull });
      }
      return undefined;
    },
  });

  document.querySelector('[data-rail-popover-toggle="engines"]').click();
  await until(() => document.querySelector('[data-open-engines-view="claude-code"]'));
  document.querySelector('[data-open-engines-view="claude-code"]').click();
  await until(() => document.querySelector('[data-ea-account="host-claude-code"]'));

  // host_default relay must NOT show broken data-ea-relogin; must show data-ea-recover
  assert.equal(document.querySelector('[data-ea-relogin="host-claude-code"]'), null);
  const recoverBtn = document.querySelector('[data-ea-recover="host-claude-code"]');
  assert.ok(recoverBtn, 'expected 恢复就绪 CTA button for host_default auth_expired');
  // managed oauth account still keeps OAuth relogin CTA
  assert.ok(document.querySelector('[data-ea-relogin="claude-oauth-exp"]'), 'expected 重新登录 CTA for managed oauth');

  // 1. In-flight busy state + stale core mismatch shows explicit red alert inside the card
  let resumeFirst;
  releasePatch = r => { resumeFirst = r; };
  recoverBtn.click();
  await until(() => document.querySelector('[data-ea-recover="host-claude-code"]')?.textContent?.includes('恢复中'));
  assert.equal(document.querySelector('[data-ea-recover="host-claude-code"]')?.disabled, true);
  assert.match(document.querySelector('[data-ea-account-feedback="host-claude-code"]')?.textContent ?? '', /正在恢复就绪/);
  resumeFirst();
  await until(() => document.querySelector('[data-ea-account-feedback="host-claude-code"].is-error'));
  assert.match(document.querySelector('[data-ea-account-feedback="host-claude-code"]')?.textContent ?? '', /恢复未生效.*重启本机核心/);

  // 2. After core restarts, clicking 恢复就绪 succeeds and renders inline green confirmation on the card
  staleCoreMode = false;
  document.querySelector('[data-ea-recover="host-claude-code"]').click();
  await until(() => patchPayloads.length === 2);
  assert.deepEqual(patchPayloads[1], { recover: true });
  await until(() => document.querySelector('[data-ea-account="host-claude-code"] .ea-status-tag')?.textContent?.includes('当前激活'));
  assert.equal(document.querySelector('[data-ea-recover="host-claude-code"]'), null);
  assert.match(document.querySelector('[data-ea-account-feedback="host-claude-code"].is-ok')?.textContent ?? '', /已恢复.*就绪状态/);
});
