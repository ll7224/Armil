/**
 * 桌面端多主机切换与跨 Mac 远端控制综合单测（MH-DESK-01 ~ MH-DESK-04）。
 *
 * 覆盖：
 * 1. CSP 对齐的端点校验、配对串解析、本机/远端/非默认端口隧道判定；
 * 2. HostRegistry 存量零摩擦迁移、credentialRevision 并发防误删、身份冲突检测、hostIdMismatch 防护、能力位探测；
 * 3. redeemRemoteDesktopPairing 独立无 Bearer 兑换、能力门槛防降级；
 * 4. LiveBoard cockpit 引导模式（零 /snapshot 调用、event: sync 水位推进、reset 重拉 /cockpit、AuthError.code 透传）；
 * 5. scopedOpener / scopedSessionTerminal / restartAndWaitForCore 双层本机外壳收口与 desktop:* 操作者显示；
 * 6. HostSwitcherController / openAddRemoteHostDialog / MobileSettingsController / 远端只读 CockpitApp & EnginesAccountsController；
 * 7. parseTaskLinkTarget 多主机深链解析与 CockpitNotificationTracker 按 hostId 隔离去重。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';

import {
  DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  DEFAULT_REMOTE_PROBE_TIMEOUT_MS,
  HostRegistry,
  isLocalHostContext,
  newKeychainAccount,
  normalizeEndpoint,
  parsePairingBundle,
  redeemRemoteDesktopPairing,
  shouldRevokeCredentialFor401,
} from '../desktop/src/hosts.ts';
import { createDesktopRuntime } from '../desktop/src/main.ts';
import { loadPreference, savePreference, setActiveHostPreferenceScope } from '../desktop/src/credentials.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { LiveBoard } from '../desktop/src/live-board.ts';
import { scopedOpener } from '../desktop/src/native-open.ts';
import { scopedSessionTerminal } from '../desktop/src/session-terminal.ts';
import { restartAndWaitForCore } from '../desktop/src/core-sync.ts';
import { formatMobileActor, hasMobileActor } from '../desktop/src/timeline.ts';
import { parseTaskLink, parseTaskLinkTarget } from '../desktop/src/deep-link.ts';
import {
  CockpitNotificationTracker,
  hasInvalidNotificationHostId,
  listenCockpitNotificationActionsWith,
  sendCockpitNotification,
} from '../desktop/src/notifications.ts';
import { renderConnect } from '../desktop/src/ui/connect.ts';
import { HostSwitcherController, openAddRemoteHostDialog } from '../desktop/src/ui/host-switcher.ts';
import { MobileSettingsController } from '../desktop/src/ui/mobile-settings.ts';
import { EnginesAccountsController } from '../desktop/src/ui/engines-accounts-controller.ts';
import { CockpitApp } from '../desktop/src/ui/cockpit.ts';

function memoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    _map: map,
  };
}

function memoryKeychain(seed = {}) {
  const tokens = new Map(Object.entries(seed));
  return {
    tokens,
    saveToken: async (account, token) => { tokens.set(account, token); },
    loadToken: async account => tokens.get(account),
    deleteToken: async account => { tokens.delete(account); },
  };
}

function encodePairingBundle(obj) {
  return `armil-pair:v1:${Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')}`;
}

function makeDomEnv(t, url = 'https://desktop-test.invalid/') {
  const dom = new JSDOM('<div id="app"></div>', { url });
  const keys = ['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage', 'requestAnimationFrame', 'HTMLElement', 'Event', 'MouseEvent', 'KeyboardEvent'];
  const originals = new Map(keys.map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: undefined,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
  });
  t.after(() => {
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });
  return dom;
}

test('MH-DESK-01: normalizeEndpoint aligns with Tauri CSP, parsePairingBundle parses v1 bundle, isLocalHostContext guards tunnels', () => {
  assert.equal(normalizeEndpoint('https://company-mac.ts.net/'), 'https://company-mac.ts.net');
  assert.equal(normalizeEndpoint('https://company-mac.ts.net/armil/'), 'https://company-mac.ts.net/armil');
  assert.equal(normalizeEndpoint('http://127.0.0.1:7420/'), 'http://127.0.0.1:7420');
  assert.equal(normalizeEndpoint('http://localhost:17420'), 'http://localhost:17420');
  assert.throws(() => normalizeEndpoint('http://[::1]:7420'), /HTTPS|127\.0\.0\.1/, 'aligns with Tauri CSP connect-src');

  assert.throws(() => normalizeEndpoint('http://company-mac.ts.net'), /HTTPS|127\.0\.0\.1/);
  assert.throws(() => normalizeEndpoint('http://100.64.0.1:7420'), /HTTPS|127\.0\.0\.1/);
  assert.throws(() => normalizeEndpoint('https://user:pass@company-mac.ts.net'), /用户名|凭据/);
  assert.throws(() => normalizeEndpoint('https://company-mac.ts.net?foo=1'), /查询参数|片段/);
  assert.throws(() => normalizeEndpoint('javascript:alert(1)'), /协议|地址/);

  const validBundle = encodePairingBundle({
    v: 1,
    scope: 'remote_desktop',
    endpoint: 'https://company-mac.ts.net/',
    code: 'ABCD-EFGH',
    expiresAt: '2026-12-18T00:05:00.000Z',
    hostId: 'host_company',
    hostName: '公司 Mac',
  });
  const parsed = parsePairingBundle(validBundle);
  assert.deepEqual(parsed, {
    v: 1,
    scope: 'remote_desktop',
    endpoint: 'https://company-mac.ts.net',
    code: 'ABCD-EFGH',
    expiresAt: '2026-12-18T00:05:00.000Z',
    hostId: 'host_company',
    hostName: '公司 Mac',
  });
  const evilBundle = encodePairingBundle({
    v: 1,
    scope: 'remote_desktop',
    endpoint: 'http://evil.example.com',
    code: 'ABCD-EFGH',
    expiresAt: '2026-12-18T00:05:00.000Z',
  });
  assert.equal(parsePairingBundle(evilBundle), null);
  assert.equal(parsePairingBundle('not-a-bundle'), null);

  assert.equal(isLocalHostContext('http://127.0.0.1:7420', { kind: 'admin' }), true);
  assert.equal(isLocalHostContext('http://127.0.0.1:17420', { kind: 'admin' }), false, 'non-default loopback port defaults to remote');
  assert.equal(isLocalHostContext({ baseUrl: 'http://127.0.0.1:17420', authKind: 'admin', localHostConfirmed: true }), true);
  assert.equal(isLocalHostContext({ baseUrl: 'http://127.0.0.1:7420', authKind: 'admin', forceRemote: true }), false);
  assert.equal(isLocalHostContext({ baseUrl: 'http://127.0.0.1:7420', authKind: 'device', localHostConfirmed: true }), false, 'device auth is never local host');
  assert.equal(isLocalHostContext({ baseUrl: 'https://company-mac.ts.net', authKind: 'admin' }), false);
});

test('MH-DESK-01: HostRegistry handles legacy migration, revision-guarded revocation, conflicts, hostIdMismatch and capability-gated probing', async () => {
  const storage = memoryStorage({ 'agent-os.coreUrl': 'http://127.0.0.1:7420' });
  const kc = memoryKeychain({ 'http://127.0.0.1:7420': 'aos_legacy_secret' });
  const probeCalls = [];

  const registry = new HostRegistry({
    storage,
    ...kc,
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(String(url));
      probeCalls.push({ host: parsed.host, path: parsed.pathname, auth: init.headers?.authorization });
      if (parsed.host === 'new-mac.ts.net' && parsed.pathname === '/api/v1/host/summary') {
        return Response.json({
          hostId: 'host_new',
          hostName: '公司 Mac',
          runningCount: 1,
          attentionCount: 3,
          keepAwake: { enabled: true, active: true },
        });
      }
      if (parsed.host === 'legacy-mac.ts.net' && parsed.pathname === '/api/v1/health') {
        return Response.json({ ok: true, capabilities: { mobilePairing: true } });
      }
      throw new Error(`Unexpected probe call: ${url}`);
    },
  });

  const migrated = registry.ensureMigrated();
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].id, 'legacy-primary');
  assert.equal(migrated[0].keychainAccount, 'http://127.0.0.1:7420', 'legacy migration reuses exact old Keychain account');
  assert.equal(await registry.loadProfileCredential('legacy-primary'), 'aos_legacy_secret');

  const remoteNew = registry.upsertProfile({
    baseUrl: 'https://new-mac.ts.net',
    hostId: 'host_new',
    hostName: '公司 Mac',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_1',
    capabilities: { multiHost: true, remoteDesktopPairing: true },
    keychainAccount: newKeychainAccount('device', 'https://new-mac.ts.net', 'dev_1'),
  });
  const savedV1 = await registry.saveProfileCredential(remoteNew.id, 'dev_tok_v1');
  const savedV2 = await registry.saveProfileCredential(remoteNew.id, 'dev_tok_v2');
  assert.equal(savedV2.credentialRevision, savedV1.credentialRevision + 1);

  // Stale 401 with old revision must NOT delete new token
  assert.equal(await registry.revokeProfileCredential(remoteNew.id, savedV1.credentialRevision), false);
  assert.equal(await registry.loadProfileCredential(remoteNew.id), 'dev_tok_v2');
  assert.equal(registry.get(remoteNew.id).revoked, false);

  // Conflict detection
  assert.equal(
    registry.detectConflict({ baseUrl: 'https://other-url.ts.net', hostId: 'host_new', authKind: 'device' }).kind,
    'same_host_different_endpoint',
  );
  assert.equal(
    registry.detectConflict({ baseUrl: 'https://new-mac.ts.net', hostId: 'host_different', authKind: 'device' }).kind,
    'same_endpoint_different_host',
  );
  assert.equal(
    registry.detectConflict({ baseUrl: 'https://new-mac.ts.net', hostId: 'host_new', authKind: 'admin' }).kind,
    'same_host_different_auth_kind',
  );

  // hostIdMismatch guard
  const mismatch = registry.syncMetadataFromServer(remoteNew.id, {
    kind: 'device',
    actor: 'desktop:dev_1',
    hostId: 'host_impostor',
    hostName: 'Impostor',
  });
  assert.ok(mismatch.hostIdMismatch);
  assert.equal(registry.get(remoteNew.id).hostId, 'host_new', 'mismatched hostId must not overwrite stored hostId');

  // Legacy remote host (multiHost !== true)
  const remoteLegacy = registry.upsertProfile({
    baseUrl: 'https://legacy-mac.ts.net',
    authKind: 'admin',
    capabilities: { multiHost: false },
    keychainAccount: newKeychainAccount('admin', 'https://legacy-mac.ts.net'),
  });
  await registry.saveProfileCredential(remoteLegacy.id, 'aos_legacy_remote');

  // Probe other hosts while legacy-primary is active
  const probes = await registry.probeOtherHosts('legacy-primary', { timeoutMs: 1000 });
  assert.equal(probes.get(remoteNew.id)?.status, 'online');
  assert.equal(probes.get(remoteNew.id)?.summary?.attentionCount, 3);
  assert.equal(probes.get(remoteLegacy.id)?.status, 'online');
  assert.equal(
    probeCalls.some(c => c.host === 'legacy-mac.ts.net' && c.path === '/api/v1/host/summary'),
    false,
    'must never call /host/summary on legacy Core without capabilities.multiHost',
  );
});

test('MH-DESK-01: redeemRemoteDesktopPairing uses no-Bearer request and refuses legacy Core without remoteDesktopPairing capability', async () => {
  const seenAuth = [];
  await assert.rejects(
    () => redeemRemoteDesktopPairing(
      { endpoint: 'https://old-core.ts.net', code: 'ABCD-1234', deviceName: 'Home Mac' },
      {
        fetchImpl: async (url, init = {}) => {
          seenAuth.push(init.headers?.authorization ?? null);
          assert.equal(init.redirect, 'error');
          if (String(url).endsWith('/api/v1/health')) {
            return Response.json({ ok: true, capabilities: { mobilePairing: true } });
          }
          throw new Error('Should not call redeem on legacy Core');
        },
      },
    ),
    /升级|不支持/,
  );
  assert.deepEqual(seenAuth, [null]);

  const redeemed = await redeemRemoteDesktopPairing(
    { endpoint: 'https://new-core.ts.net', code: 'ABCD-1234', deviceName: 'Home Mac' },
    {
      fetchImpl: async (url, init = {}) => {
        assert.equal(init.headers?.authorization, undefined, 'redeem must never send Authorization');
        assert.equal(init.redirect, 'error');
        if (String(url).endsWith('/api/v1/health')) {
          return Response.json({ ok: true, hostId: 'host_company_1', capabilities: { multiHost: true, remoteDesktopPairing: true } });
        }
        if (String(url).endsWith('/api/v1/auth/pair')) {
          const body = JSON.parse(String(init.body));
          assert.equal(body.platform, 'macos');
          assert.equal(body.scope, 'remote_desktop');
          return Response.json({
            token: 'aos_dev_new_tok',
            deviceId: 'dev_home_1',
            deviceName: 'Home Mac',
            platform: 'macos',
            scope: 'remote_desktop',
            hostId: 'host_company_1',
            hostName: '公司 Mac',
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(redeemed.hostId, 'host_company_1');
  assert.equal(redeemed.scope, 'remote_desktop');
  assert.equal(redeemed.token, 'aos_dev_new_tok');
});

test('MH-DESK-01: LiveBoard cockpit bootstrap connects without /snapshot, tracks event: sync watermark, resets via /cockpit, preserves AuthError.code', async t => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  const requestedPaths = [];
  const lastEventIds = [];
  let streamCount = 0;
  let cockpitRefreshCount = 0;

  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    requestedPaths.push(`${parsed.pathname}${parsed.search}`);
    if (parsed.pathname === '/api/v1/snapshot') {
      return Response.json({ code: 'HOST_ADMIN_ONLY', error: 'forbidden' }, { status: 403 });
    }
    if (parsed.pathname === '/api/v1/cockpit') {
      return Response.json({
        available: true,
        latestEventSeq: streamCount === 0 ? 10 : 50,
        agents: [],
        items: [],
        todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
      });
    }
    if (parsed.pathname === '/api/v1/events') {
      streamCount++;
      lastEventIds.push(init.headers?.['last-event-id']);
      if (streamCount === 1) {
        const encoder = new TextEncoder();
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('event: sync\ndata: {"seq":25}\n\n'));
            controller.enqueue(encoder.encode('event: reset\ndata: {"reason":"gap"}\n\n'));
            controller.close();
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (streamCount === 2) {
        return Response.json({ code: 'DEVICE_TOKEN_REVOKED', error: 'revoked' }, { status: 401 });
      }
      return Response.json({ code: 'DEVICE_TOKEN_REVOKED', error: 'stop' }, { status: 401 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const states = [];
  const client = new CoreClient('https://company-mac.ts.net', 'dev_tok');
  const board = new LiveBoard(client, {
    bootstrapMode: 'cockpit',
    initialSeq: 10,
    allowLegacySnapshotFallback: false,
    minRetryMs: 10,
    maxRetryMs: 20,
    onBoard: () => {},
    onCockpitRefresh: () => { cockpitRefreshCount++; },
    onState: s => { states.push(s); },
  });

  await board.start();
  assert.deepEqual(lastEventIds, ['10', '50'], 'initial seq and post-reset seq sent via Last-Event-Id');
  assert.equal(requestedPaths.some(p => p.startsWith('/api/v1/snapshot')), false, 'must never hit /api/v1/snapshot');
  assert.equal(cockpitRefreshCount, 1, 'SSE reset must reload /cockpit');
  assert.ok(states.some(s => s.kind === 'live'), 'entered live state');
  const unauth = states.find(s => s.kind === 'unauthorized');
  assert.ok(unauth);
  assert.equal(unauth.code, 'DEVICE_TOKEN_REVOKED', 'AuthError code must propagate through LiveBoard');
});

test('MH-DESK-03: dual-layer local-shell guards (scopedOpener, scopedSessionTerminal, restartAndWaitForCore, desktop:* actor)', async () => {
  let local = false;
  let urlOpened = '';
  const opener = scopedOpener({
    canOpenPaths: true,
    url: async u => { urlOpened = u; },
    path: async () => 'opened',
    openWithApp: async () => 'opened',
    availableApps: async () => ['finder', 'vscode'],
    revealSkillPath: async () => 'revealed',
    pickFolders: async () => ['/tmp'],
    openProjectInFinder: async () => {},
    openProjectInTerminal: async () => {},
  }, () => local);

  assert.equal(opener.canOpenPaths, false);
  assert.deepEqual(await opener.availableApps(), []);
  await assert.rejects(() => opener.path('/wt', 'a.ts', true), /远端主机/);
  await assert.rejects(() => opener.openWithApp('/wt', 'a.ts', 'vscode'), /远端主机/);
  await assert.rejects(() => opener.revealSkillPath('/root', '/root/SKILL.md'), /远端主机/);
  await assert.rejects(() => opener.pickFolders(), /远端主机/);
  await assert.rejects(() => opener.openProjectInFinder('/wt'), /远端主机/);
  await assert.rejects(() => opener.openProjectInTerminal('/wt'), /远端主机/);
  await opener.url('https://example.com');
  assert.equal(urlOpened, 'https://example.com', 'web URLs still open locally');

  local = true;
  assert.equal(opener.canOpenPaths, true);
  assert.deepEqual(await opener.availableApps(), ['finder', 'vscode']);

  local = false;
  const term = scopedSessionTerminal({ available: true, open: async () => {} }, () => local);
  assert.equal(term.available, false);
  await assert.rejects(() => term.open({ engine: 'codex', worktree: '/wt', sessionId: 's1' }), /远端主机/);

  let launchdCalled = false;
  const restartOutcome = await restartAndWaitForCore({
    client: {
      baseUrl: 'http://127.0.0.1:17420',
      healthInfo: async () => null,
      restartCore: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
    },
    isTauri: () => true,
    isLocalCore: () => false,
    invokeLaunchdFallback: async () => { launchdCalled = true; return 'ok'; },
  });
  assert.equal(launchdCalled, false, 'non-local loopback tunnel must never invoke local launchd');
  assert.equal(restartOutcome.outcome, 'remote_legacy');

  const names = new Map([['desktop:mac1', '公司 Mac'], ['mobile:ios1', 'iPhone 16']]);
  assert.equal(formatMobileActor('desktop:mac1', names), '来自 公司 Mac');
  assert.equal(formatMobileActor('mobile:ios1', names), '来自 iPhone 16');
  assert.equal(hasMobileActor([{ seq: 1, type: 'stage_task.input', createdAt: '2026-12-18T00:00:00Z', payload: { actor: 'desktop:mac1' } }]), true);
});

test('MH-DESK-02 & MH-DESK-03: HostSwitcher, AddRemoteHostDialog, MobileSettingsController & Remote CockpitApp enforce scope isolation', async t => {
  const dom = makeDomEnv(t, 'https://company-mac.ts.net/');
  const storage = memoryStorage();
  const kc = memoryKeychain();

  const registry = new HostRegistry({
    storage,
    ...kc,
    fetchImpl: async url => {
      if (String(url).includes('home-mac.ts.net') && String(url).endsWith('/api/v1/host/summary')) {
        return Response.json({ hostId: 'host_home', hostName: '家里 Mac', runningCount: 0, attentionCount: 2 });
      }
      return Response.json({ ok: true });
    },
  });
  const pCompany = registry.upsertProfile({
    baseUrl: 'https://company-mac.ts.net',
    hostId: 'host_company',
    hostName: '公司 Mac',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_1',
    capabilities: { multiHost: true, remoteDesktopPairing: true },
    keychainAccount: newKeychainAccount('device', 'https://company-mac.ts.net', 'dev_1'),
  });
  await registry.saveProfileCredential(pCompany.id, 'tok_company');
  const pHome = registry.upsertProfile({
    baseUrl: 'https://home-mac.ts.net',
    hostId: 'host_home',
    hostName: '家里 Mac',
    authKind: 'admin',
    capabilities: { multiHost: true },
    keychainAccount: newKeychainAccount('admin', 'https://home-mac.ts.net'),
  });
  await registry.saveProfileCredential(pHome.id, 'tok_home');

  // 1) HostSwitcherController probes & renders attention badge + inline confirm
  const switcherHost = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(switcherHost);
  let selectedProfile;
  const switcher = new HostSwitcherController({
    container: switcherHost,
    registry,
    activeProfileId: pCompany.id,
    onSelectHost: p => { selectedProfile = p; },
    onOpenAddRemote: () => {},
  });
  switcher.onPopoverOpen();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(switcherHost.querySelector('[data-host-attention]')?.textContent, '2');
  switcherHost.querySelector(`[data-hs-act="select"][data-host-id="${pHome.id}"]`).click();
  assert.equal(selectedProfile?.id, pHome.id);
  switcher.destroy();

  // 2) openAddRemoteHostDialog bundle auto-split & redeem
  let connectedProfile;
  const { dialog, close } = openAddRemoteHostDialog({
    registry,
    fetchImpl: async (url, init = {}) => {
      assert.equal(init.headers?.authorization, undefined);
      if (String(url).endsWith('/api/v1/health')) {
        return Response.json({ ok: true, capabilities: { multiHost: true, remoteDesktopPairing: true } });
      }
      return Response.json({
        token: 'dev_lab_tok',
        deviceId: 'dev_lab',
        deviceName: 'Mac 桌面端',
        platform: 'macos',
        scope: 'remote_desktop',
        hostId: 'host_lab',
        hostName: '实验室 Mac',
      });
    },
    onConnected: p => { connectedProfile = p; },
  });
  const bundleInput = dialog.querySelector('input[name="bundle"]');
  bundleInput.value = encodePairingBundle({
    v: 1,
    scope: 'remote_desktop',
    endpoint: 'https://lab-mac.ts.net',
    code: 'WXYZ-5678',
    expiresAt: '2026-12-18T00:05:00.000Z',
    hostId: 'host_lab',
    hostName: '实验室 Mac',
  });
  bundleInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(dialog.querySelector('input[name="endpoint"]').value, 'https://lab-mac.ts.net');
  assert.equal(dialog.querySelector('input[name="code"]').value, 'WXYZ-5678');
  dialog.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(connectedProfile?.hostId, 'host_lab');
  close();

  // 3) MobileSettingsController in remote_desktop mode never calls mobileDevices()
  let mobileDevicesCalls = 0;
  let unpairCalled = false;
  const mobContainer = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(mobContainer);
  const mobCtrl = new MobileSettingsController({
    container: mobContainer,
    mode: 'dialog',
    authKind: 'device',
    capabilities: { multiHost: true, remoteDesktopPairing: true },
    client: {
      createPairingChallenge: async () => { throw new Error('must not be called'); },
      mobileDevices: async () => { mobileDevicesCalls++; throw new Error('403 HOST_ADMIN_ONLY'); },
      revokeMobileDevice: async () => {},
      hostIdentity: async () => ({ hostId: 'host_company', hostName: '公司 Mac', osHostname: 'mbp', customName: '公司 Mac' }),
      hostKeepAwake: async () => ({ enabled: true, active: true, supported: true, platform: 'darwin' }),
      setHostKeepAwake: async () => ({ enabled: true, active: true, supported: true, platform: 'darwin' }),
      pushRelaySettings: async () => ({ enabled: true, provider: 'ntfy', serverUrl: 'https://ntfy.sh', topic: 'armil', redacted: true, includeHostName: false, suppressWhenDesktopActiveSeconds: 120, secretConfigured: false }),
      updatePushRelaySettings: async () => ({ enabled: true, provider: 'ntfy', serverUrl: 'https://ntfy.sh', topic: 'armil', redacted: true, includeHostName: false, suppressWhenDesktopActiveSeconds: 120, secretConfigured: false }),
      testPushRelay: async () => ({ ok: true, provider: 'ntfy', outcome: 'sent' }),
      unpairSelf: async () => { unpairCalled = true; return { revoked: true }; },
    },
  });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(mobileDevicesCalls, 0, 'remote_desktop must never call /auth/devices');
  assert.ok(mobContainer.querySelector('[data-mob-act="arm-self-unpair"]'), 'renders self-unpair action');
  mobContainer.querySelector('[data-mob-act="arm-self-unpair"]').click();
  mobContainer.querySelector('[data-mob-act="confirm-self-unpair"]').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(unpairCalled, true);
  mobCtrl.destroy();

  // 4) Remote CockpitApp: zero /snapshot, zero /auth/devices, desktop:* actorLabels, read-only project-settings & engines, no factory fallback
  const at = '2026-12-18T00:00:00Z';
  const fetched = [];
  const projectPatches = [];
  const snapshot = {
    available: true,
    latestEventSeq: 7,
    actorLabels: { 'desktop:dev_1': '我的家里 Mac' },
    project: { id: 'p1', name: 'Demo', workspaceDir: '/Users/co/code/demo', pathExists: true, isGitRepo: true, worktree: { setupCommand: 'npm ci' } },
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/Users/co/code/demo', pathExists: true, isGitRepo: true, worktree: { setupCommand: 'npm ci' } }],
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{
      workItem: { id: 'w-remote-1', projectId: 'p1', title: '远端开发', template: 'session', status: 'running', createdAt: at, updatedAt: at },
      stage: { id: 'st-remote-1', workItemId: 'w-remote-1', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
      session: {
        stageId: 'st-remote-1', attempt: 1, state: 'waiting', permissionMode: 'auto', canAccept: false,
        approvals: [], pendingInputs: [], worktree: '/Users/co/code/demo', sessionId: 'sess-1',
        rounds: [{ number: 1, state: 'waiting', inputs: [{ seq: 1, text: '修一下测试', at, delivered: true, actor: 'desktop:dev_1' }], steps: [], conclusion: '已修复' }],
      },
    }],
  };

  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    fetched.push(`${init.method ?? 'GET'} ${parsed.pathname}`);
    if (parsed.pathname === '/api/v1/snapshot' || parsed.pathname === '/api/v1/auth/devices') {
      return Response.json({ code: 'HOST_ADMIN_ONLY', error: 'forbidden' }, { status: 403 });
    }
    if (parsed.pathname === '/api/v1/health') {
      return Response.json({ ok: true, capabilities: { multiHost: true, remoteDesktopPairing: true } });
    }
    if (parsed.pathname === '/api/v1/cockpit') return Response.json(snapshot);
    if (parsed.pathname === '/api/v1/cockpit/sessions/st-remote-1') return Response.json(snapshot.items[0]);
    if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    if (parsed.pathname === '/api/v1/cockpit/projects/p1' && init.method === 'PATCH') {
      projectPatches.push(JSON.parse(String(init.body)));
      return Response.json({ projects: snapshot.projects });
    }
    if (parsed.pathname === '/api/v1/events' || parsed.pathname.endsWith('/stream')) {
      return new Response(new ReadableStream({
        start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({});
  };

  let factoryInvoked = false;
  const root = dom.window.document.querySelector('#app');
  const app = new CockpitApp(
    new CoreClient('https://company-mac.ts.net', 'tok_company'),
    root,
    () => {},
    () => { factoryInvoked = true; },
    snapshot,
    { available: true, open: async () => { throw new Error('should not open local terminal'); } },
    undefined,
    { pollIntervalMs: 60_000 },
    { canOpenPaths: true, url: async () => {}, path: async () => 'opened', pickFolders: async () => ['/tmp'], openProjectInFinder: async () => {}, openProjectInTerminal: async () => {} },
    undefined,
    {
      profile: pCompany,
      authKind: 'device',
      remoteProjectAddAllowed: false,
      registry,
      capabilities: { multiHost: true, remoteDesktopPairing: true },
    },
  );
  t.after(() => app.stop());

  await app.start();
  await new Promise(r => setTimeout(r, 40));

  assert.equal(fetched.some(f => f.includes('/api/v1/snapshot')), false, 'remote CockpitApp must never request /snapshot');
  assert.equal(fetched.some(f => f.includes('/api/v1/auth/devices')), false, 'remote CockpitApp must never request /auth/devices');
  assert.equal(root.querySelector('[data-factory]')?.hidden, true, 'factory button hidden for remote_desktop');
  assert.equal(root.querySelector('[data-add-project]'), null, 'add project button hidden when remoteProjectAddAllowed=false');

  // Focus existing session -> renders desktop:* actorLabels & hides escape
  app.focusTask('w-remote-1');
  await new Promise(r => setTimeout(r, 40));
  assert.match(root.querySelector('[data-mobile-actor="desktop:dev_1"]')?.textContent ?? '', /来自 我的家里 Mac/);
  assert.equal(root.querySelector('[data-session-escape], [data-session-escape-mode]'), null, 'escape hidden on remote host');

  // Focus unknown task -> must NEVER jump to factory
  app.focusTask('w-unknown-factory-id');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(factoryInvoked, false, 'remote_desktop must never fall back to factory');

  // Open project menu -> hides Finder/Terminal/Relocate; open project-settings -> read-only, zero PATCH
  root.querySelector('[data-project-menu-toggle="p1"]').click();
  assert.equal(root.querySelector('[data-project-menu-action="reveal"]'), null);
  assert.equal(root.querySelector('[data-project-menu-action="terminal"]'), null);
  assert.equal(root.querySelector('[data-project-menu-action="relocate"]'), null);
  root.querySelector('[data-project-menu-action="settings"]').click();
  assert.ok(root.querySelector('[data-project-settings-readonly]'));
  assert.equal(root.querySelector('[data-project-settings-submit]'), null);
  root.querySelector('[data-project-settings-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(projectPatches.length, 0, 'remote project-settings must never PATCH worktree/accountPolicies');

  // 5) EnginesAccountsController readOnly mode
  const eaHost = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(eaHost);
  let scanCalled = false;
  const eaCtrl = new EnginesAccountsController({
    host: () => eaHost,
    client: {
      baseUrl: 'https://company-mac.ts.net',
      cockpitEngines: async () => ({
        asOfSeq: 1,
        engines: [{
          engine: 'codex', displayName: 'Codex', shortName: 'Codex', protocol: 'app-server', safetyTier: 'isolated',
          installed: true, enabled: true, candidates: [], accounts: [],
          poolSummary: { total: 0, ready: 0, cooling: 0, authExpired: 0 },
          rotationEnabled: false, rotationStrategy: 'priority',
        }],
      }),
      cockpitCatalog: async () => ({ entries: [] }),
      scanCockpitEngines: async () => { scanCalled = true; return { engines: [] }; },
    },
    opener: { canOpenPaths: false, url: async () => {}, path: async () => 'opened' },
    isOnline: () => true,
    onClose: () => {},
    onMutated: () => {},
    readOnly: true,
    isLocalCore: () => false,
  });
  await eaCtrl.open('codex');
  assert.ok(eaHost.querySelector('[data-ea-readonly-badge]'));
  assert.equal(eaHost.querySelector('[data-ea-scan]'), null);
  assert.equal(eaHost.querySelector('[data-ea-open-add]'), null);
  assert.equal(scanCalled, false);
  eaCtrl.destroy();
});

test('MH-DESK-04: parseTaskLinkTarget parses host-scoped deep links and CockpitNotificationTracker buckets & tags hostId', async () => {
  assert.deepEqual(
    parseTaskLinkTarget('armil://session/wi-123?host=host_company&delegation=d_99'),
    { kind: 'session', workItemId: 'wi-123', hostId: 'host_company', delegationId: 'd_99' },
  );
  assert.deepEqual(parseTaskLinkTarget('armil://host?host=host_company'), { kind: 'host', hostId: 'host_company' });
  assert.deepEqual(parseTaskLinkTarget('armil://host/host_home'), { kind: 'host', hostId: 'host_home' });
  assert.equal(parseTaskLink('agent-os://task/wi-abc'), 'wi-abc');
  assert.equal(parseTaskLinkTarget('armil://session/wi-123?host=../evil'), undefined, 'rejects invalid host param');
  assert.equal(parseTaskLinkTarget('armil://host'), undefined, 'host link requires hostId');

  const store = memoryStorage();
  const trackerA = new CockpitNotificationTracker('https://company-mac.ts.net', store, 'host_company');
  const trackerB = new CockpitNotificationTracker('https://company-mac.ts.net', store, 'host_home');

  const baseSnap = state => ({
    available: true,
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{
      workItem: { id: 'wi-1', title: 'T', template: 'session', status: 'running', createdAt: '2026-12-18T00:00:00Z', updatedAt: '2026-12-18T00:00:00Z' },
      stage: { id: 'st-1', workItemId: 'wi-1', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: '2026-12-18T00:00:00Z' },
      session: {
        stageId: 'st-1', attempt: 1, state, permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [],
        rounds: [{ number: 1, state, inputs: [], steps: [], conclusion: 'done' }],
      },
    }],
  });

  trackerA.seed(baseSnap('running'));
  trackerB.seed(baseSnap('running'));

  const candsA = trackerA.newCandidates(baseSnap('review'));
  const candsB = trackerB.newCandidates(baseSnap('review'));
  assert.equal(candsA.length, 1);
  assert.equal(candsA[0].hostId, 'host_company');
  assert.equal(candsB.length, 1, 'same workItemId on a different hostId must not be suppressed by host A');
  assert.equal(candsB[0].hostId, 'host_home');

  let sentPayload;
  const result = await sendCockpitNotification(candsA[0], {
    available: () => true,
    isPermissionGranted: async () => true,
    requestPermission: async () => 'granted',
    sendNotification: payload => { sentPayload = payload; return 'sent'; },
  });
  assert.equal(result, 'sent');
  assert.equal(sentPayload.extra.hostId, 'host_company');
  assert.equal(sentPayload.extra.workItemId, 'wi-1');
});

test('Review regressions (P0-1, P1-1, P1-4, P2-3): 401 revocation policy, conflict priority, non-default loopback migration, preference scope migration, invalid notification hostId', async t => {
  const dom = makeDomEnv(t, 'https://desktop-test.invalid/');

  // P0-1: strict 401 credential revocation policy
  assert.equal(
    shouldRevokeCredentialFor401(undefined, undefined, { authKind: 'device', capabilities: { multiHost: true } }, false),
    false,
    'proxy 401 without code must NEVER revoke device credential',
  );
  assert.equal(
    shouldRevokeCredentialFor401(undefined, undefined, { authKind: 'admin', capabilities: { multiHost: true } }, false),
    false,
    'proxy 401 without code when /health fails on cached multiHost admin must NOT revoke',
  );
  assert.equal(
    shouldRevokeCredentialFor401(undefined, undefined, { authKind: 'admin' }, false),
    false,
    'proxy 401 without code when /health did not reach legacy Core must NOT revoke',
  );
  assert.equal(
    shouldRevokeCredentialFor401(undefined, { multiHost: false }, { authKind: 'admin' }, true),
    true,
    'reached legacy Core (multiHost !== true) returning codeless 401 revokes legacy admin token',
  );
  assert.equal(
    shouldRevokeCredentialFor401('DEVICE_TOKEN_REVOKED', undefined, { authKind: 'device' }, false),
    true,
    'explicit DEVICE_TOKEN_REVOKED always revokes',
  );
  assert.equal(
    shouldRevokeCredentialFor401('INVALID_TOKEN', { multiHost: true }, { authKind: 'admin' }, false),
    true,
    'explicit INVALID_TOKEN always revokes',
  );

  // P1-1: ensureMigrated on non-default loopback port defaults localHostConfirmed=false
  const tunnelStorage = memoryStorage({ 'agent-os.coreUrl': 'http://127.0.0.1:17420' });
  const tunnelRegistry = new HostRegistry({ storage: tunnelStorage, ...memoryKeychain() });
  const tunnelMigrated = tunnelRegistry.ensureMigrated();
  assert.equal(tunnelMigrated[0].localHostConfirmed, false, 'non-default loopback migration must default conservative/remote');

  // P1-1: conflict detection prioritizes existing same-endpoint+same-authKind over same_host_different_auth_kind
  // + upsertProfile replaceFields cleans mutually exclusive admin vs device fields
  const storage = memoryStorage({ 'agent-os.coreUrl': 'http://127.0.0.1:7420' });
  const registry = new HostRegistry({ storage, ...memoryKeychain() });
  const migrated = registry.ensureMigrated();
  assert.equal(migrated[0].localHostConfirmed, true);

  // P1-4: legacy un-scoped preferences migrate into @<hostId> on first hostId discovery
  setActiveHostPreferenceScope(undefined);
  savePreference('collapsedProjects', { 'http://127.0.0.1:7420': ['proj-legacy'] });
  savePreference('newSessionProject', 'proj-legacy');
  const syncRes = registry.syncMetadataFromServer(migrated[0].id, {
    kind: 'admin',
    actor: 'admin',
    hostId: 'host_local_1',
    hostName: '本机 Mac',
  });
  assert.equal(syncRes.hostIdMismatch, undefined);
  assert.deepEqual(
    loadPreference('collapsedProjects', {}, 'host_local_1'),
    { 'http://127.0.0.1:7420': ['proj-legacy'] },
    'legacy collapsedProjects migrated to hostId scope',
  );
  assert.equal(loadPreference('newSessionProject', '', 'host_local_1'), 'proj-legacy');

  // Coexisting admin + device on same URL & hostId: re-pairing device hits existing, not same_host_different_auth_kind
  const devProfile = registry.upsertProfile({
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_local_1',
    hostName: '本机 Mac',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_coexist',
    deviceName: 'Mac B',
    keychainAccount: newKeychainAccount('device', 'http://127.0.0.1:7420', 'dev_coexist'),
  });
  const conflict = registry.detectConflict({
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_local_1',
    authKind: 'device',
  });
  assert.equal(conflict.kind, 'existing');
  assert.equal(conflict.profile?.id, devProfile.id);

  // replaceFields strips mutually exclusive fields when switching authKind on explicit replace
  const replaced = registry.upsertProfile({
    id: devProfile.id,
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_local_1',
    authKind: 'admin',
    localHostConfirmed: true,
    keychainAccount: newKeychainAccount('admin', 'http://127.0.0.1:7420'),
  }, { replaceFields: true });
  assert.equal(replaced.scope, undefined);
  assert.equal(replaced.deviceId, undefined);
  assert.equal(replaced.deviceName, undefined);
  assert.equal(replaced.localHostConfirmed, true);

  // P2-3: invalid hostId in notification payload is rejected fail-closed (never falls back to active host)
  assert.equal(hasInvalidNotificationHostId({ hostId: '../evil' }), true);
  assert.equal(hasInvalidNotificationHostId({ hostId: 'host_valid_1' }), false);
  assert.equal(hasInvalidNotificationHostId({}), false);

  const deliveredTargets = [];
  let listenerCb;
  const unlisten = await listenCockpitNotificationActionsWith(
    (workItemId, delegationId, hostId) => { deliveredTargets.push({ workItemId, ...(delegationId ? { delegationId } : {}), ...(hostId ? { hostId } : {}) }); },
    {
      available: () => true,
      onAction: async cb => { listenerCb = cb; return { unregister: async () => {} }; },
    },
  );
  listenerCb({ notification: { extra: { workItemId: 'wi-1', hostId: '../evil' } } });
  listenerCb({ notification: { extra: { workItemId: 'wi-2', hostId: 'host_ok_1' } } });
  assert.deepEqual(deliveredTargets, [{ workItemId: 'wi-2', hostId: 'host_ok_1' }]);
  unlisten();
  dom.window.localStorage.clear();
});

test('Review regressions (P0-2): renderConnect rejects device token in admin mode, guards reused token on hostId mismatch, detects endpoint conflict', async t => {
  const dom = makeDomEnv(t, 'https://desktop-test.invalid/');
  const storage = memoryStorage();
  const kc = memoryKeychain();
  const registry = new HostRegistry({ storage, ...kc });

  const existing = registry.upsertProfile({
    baseUrl: 'https://company-mac.ts.net',
    hostId: 'host_original',
    hostName: '公司 Mac',
    authKind: 'admin',
    keychainAccount: newKeychainAccount('admin', 'https://company-mac.ts.net'),
  });
  await registry.saveProfileCredential(existing.id, 'saved_admin_secret');

  // 1) Admin mode with device token -> rejected without writing admin slot
  const root = dom.window.document.querySelector('#app');
  let connectedCount = 0;
  let whoamiCalls = 0;
  let scenario = 'device-token';
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/v1/health') {
      if (scenario === 'mismatch-reused' || scenario === 'endpoint-conflict') {
        return Response.json({ ok: true, hostId: 'host_different', hostName: '新主机', capabilities: { multiHost: true } });
      }
      return Response.json({ ok: true, hostId: 'host_new_admin', hostName: '测试机', capabilities: { multiHost: true } });
    }
    if (parsed.pathname === '/api/v1/auth/whoami') {
      whoamiCalls++;
      if (scenario === 'device-token') {
        return Response.json({ kind: 'device', scope: 'remote_desktop', hostId: 'host_new_admin' });
      }
      return Response.json({ kind: 'admin', actor: 'admin', hostId: 'host_different', hostName: '新主机' });
    }
    throw new Error(`Unexpected fetch: ${url} (${init.method ?? 'GET'})`);
  };

  renderConnect(root, () => {}, undefined, {
    registry,
    onProfileConnected: () => { connectedCount++; },
  });

  // Submit device token into admin form
  const urlInput = root.querySelector('input[name="url"]');
  const tokenInput = root.querySelector('input[name="token"]');
  urlInput.value = 'https://other-mac.ts.net';
  urlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  tokenInput.value = 'aos_dev_not_admin';
  tokenInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(connectedCount, 0);
  assert.match(root.querySelector('.plate-error')?.textContent ?? '', /仅支持管理员令牌/);
  assert.equal(kc.tokens.has(newKeychainAccount('admin', 'https://other-mac.ts.net')), false, 'must not save device token into admin slot');

  // 2) Reusing saved token when /health.hostId mismatches existing profile -> must abort BEFORE calling /auth/whoami
  scenario = 'mismatch-reused';
  whoamiCalls = 0;
  const urlInput2 = root.querySelector('input[name="url"]');
  const tokenInput2 = root.querySelector('input[name="token"]');
  urlInput2.value = 'https://company-mac.ts.net';
  urlInput2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  tokenInput2.value = '';
  tokenInput2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(whoamiCalls, 0, 'must abort before sending saved Bearer token to mismatched hostId');
  assert.match(root.querySelector('.plate-error')?.textContent ?? '', /主机身份已变更/);

  // 3) Explicitly providing new admin token on same endpoint with different hostId -> triggers conflict confirmation
  scenario = 'endpoint-conflict';
  const tokenInput3 = root.querySelector('input[name="token"]');
  tokenInput3.value = 'new_admin_secret';
  tokenInput3.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(connectedCount, 0, 'must pause for conflict confirmation instead of silently overwriting');
  assert.ok(root.querySelector('[data-connect-conflict="replace"]'), 'renders conflict confirmation action');
});

test('Review regressions (P1-2, P2-6, Nit-4): remote CockpitApp skips engine refresh, hides hooked relocate, routes refresh AuthError, requires 2-step disconnect; EnginesAccountsController readOnly skips install poll & keeps processes enabled', async t => {
  const dom = makeDomEnv(t, 'https://company-mac.ts.net/');
  const storage = memoryStorage();
  const kc = memoryKeychain();
  const registry = new HostRegistry({ storage, ...kc });
  const pCompany = registry.upsertProfile({
    baseUrl: 'https://company-mac.ts.net',
    hostId: 'host_company',
    hostName: '公司 Mac',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_1',
    capabilities: { multiHost: true, remoteDesktopPairing: true },
    keychainAccount: newKeychainAccount('device', 'https://company-mac.ts.net', 'dev_1'),
  });
  await registry.saveProfileCredential(pCompany.id, 'tok_company');

  const at = '2026-12-18T00:00:00Z';
  const snapshot = {
    available: true,
    latestEventSeq: 7,
    project: { id: 'p-hooked', name: 'Hooked', workspaceDir: '/Users/co/code/hooked', pathExists: true, isGitRepo: true, worktree: { setupCommand: 'npm ci' } },
    projects: [
      { id: 'p-hooked', name: 'Hooked', workspaceDir: '/Users/co/code/hooked', pathExists: true, isGitRepo: true, worktree: { setupCommand: 'npm ci' } },
      { id: 'p-clean', name: 'Clean', workspaceDir: '/Users/co/code/clean', pathExists: true, isGitRepo: true },
    ],
    engines: [{ engine: 'claude-code', displayName: 'Claude', installed: true, enabled: true, probedAt: '2020-01-01T00:00:00Z' }],
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  };

  let engineRefreshCalls = 0;
  let cockpitFail401 = false;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/v1/cockpit/engines/refresh') {
      engineRefreshCalls++;
      return Response.json({ code: 'HOST_ADMIN_ONLY', error: 'forbidden' }, { status: 403 });
    }
    if (parsed.pathname === '/api/v1/cockpit') {
      if (cockpitFail401) {
        return Response.json({ code: 'DEVICE_TOKEN_REVOKED', error: 'revoked' }, { status: 401 });
      }
      return Response.json(snapshot);
    }
    if (parsed.pathname === '/api/v1/health') {
      return Response.json({ ok: true, capabilities: { multiHost: true, remoteDesktopPairing: true } });
    }
    if (parsed.pathname === '/api/v1/cockpit/slash-catalog') {
      return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    }
    if (parsed.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({});
  };

  const revokedEvents = [];
  let signedOut = 0;
  const root = dom.window.document.querySelector('#app');
  const app = new CockpitApp(
    new CoreClient('https://company-mac.ts.net', 'tok_company'),
    root,
    () => { signedOut++; },
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 60_000, engineLazyRefreshMaxAgeMs: 1, engineLazyRefreshCooldownMs: 1 },
    undefined,
    undefined,
    {
      profile: pCompany,
      authKind: 'device',
      remoteProjectAddAllowed: true,
      registry,
      capabilities: { multiHost: true, remoteDesktopPairing: true },
      onAuthRevoked: (code, reason) => { revokedEvents.push({ code, reason }); },
    },
  );
  t.after(() => app.stop());

  await app.start();
  await new Promise(r => setTimeout(r, 40));

  // P1-2: remote device must NOT call POST /cockpit/engines/refresh and must NOT render refresh button
  assert.equal(engineRefreshCalls, 0, 'remote_desktop must never lazy-refresh engines');
  assert.equal(root.querySelector('[data-cockpit-engines-refresh]'), null);

  // P1-2: remoteProjectAddAllowed=true hides relocate for hooked project, shows relocate for clean project
  root.querySelector('[data-project-menu-toggle="p-hooked"]').click();
  assert.equal(root.querySelector('[data-project-menu-action="relocate"]'), null, 'hooked project cannot be relocated remotely');
  root.querySelector('[data-project-menu-toggle="p-clean"]').click();
  assert.ok(root.querySelector('[data-project-menu-action="relocate"]'), 'hook-free project can be relocated remotely when allowed');

  // Nit-4: 2-step disconnect confirm when hostContext.registry is present
  const disconnectBtn = root.querySelector('[data-cockpit-disconnect]');
  disconnectBtn.click();
  assert.equal(signedOut, 0, 'first click only arms inline confirmation');
  assert.match(disconnectBtn.textContent ?? '', /确认/);
  assert.equal(registry.get(pCompany.id).revoked, false);

  // P2-6: refresh() receiving AuthError routes to onAuthRevoked(code, message)
  cockpitFail401 = true;
  await app.refresh();
  assert.equal(revokedEvents.length, 1);
  assert.equal(revokedEvents[0].code, 'DEVICE_TOKEN_REVOKED');

  // P1-2: EnginesAccountsController readOnly skips install polling and keeps processes button enabled
  const eaHost = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(eaHost);
  let installPollCalls = 0;
  let processesOpened = 0;
  const eaCtrl = new EnginesAccountsController({
    host: () => eaHost,
    client: {
      baseUrl: 'https://company-mac.ts.net',
      cockpitEngines: async () => ({
        asOfSeq: 1,
        engines: [{
          engine: 'codex', displayName: 'Codex', shortName: 'Codex', protocol: 'app-server', safetyTier: 'isolated',
          installed: false, enabled: false, candidates: [], accounts: [],
          poolSummary: { total: 0, ready: 0, cooling: 0, authExpired: 0 },
          rotationEnabled: false, rotationStrategy: 'priority',
          activeInstall: { installId: 'inst-1', engine: 'codex', displayName: 'Codex', action: 'install', status: 'running' },
        }],
      }),
      cockpitCatalog: async () => ({ items: [] }),
      getCockpitInstall: async () => { installPollCalls++; return { install: { installId: 'inst-1', status: 'running' } }; },
    },
    opener: { canOpenPaths: false, url: async () => {}, path: async () => 'opened' },
    isOnline: () => true,
    onClose: () => {},
    onMutated: () => {},
    onOpenProcesses: () => { processesOpened++; },
    readOnly: true,
    isLocalCore: () => false,
  });
  await eaCtrl.open('codex');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(installPollCalls, 0, 'readOnly EnginesAccountsController must never poll /cockpit/installs/*');
  const procBtn = eaHost.querySelector('[data-ea-open-processes]');
  assert.ok(procBtn, 'processes button rendered in readOnly mode');
  assert.equal(procBtn.disabled, false, 'processes button remains enabled when online');
  procBtn.click();
  assert.equal(processesOpened, 1);
  eaCtrl.destroy();
});

test('Host switcher & switchHost UX regressions: popover overflow containment, non-blocking keychain probe timer, timeout/keychain labels, re-probe state & switchHost timeout', async t => {
  const dom = makeDomEnv(t, 'https://desktop-test.invalid/');

  // 1) CSS containment invariants: grid-template-columns: minmax(0, 1fr) + min-width: 0 prevents long .ts.net URLs overflowing popover
  const css = readFileSync(resolve(process.cwd(), 'desktop/src/cockpit.css'), 'utf8');
  assert.match(css, /\.cockpit-core-popover\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.cockpit-core-popover\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(css, /\.cockpit-host-switcher-slot\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.hs-row\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%/);
  assert.match(css, /\.hs-row-url\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.hs-row-state\s*\{[^}]*flex:\s*none[^}]*white-space:\s*nowrap/);

  assert.equal(DEFAULT_LOCAL_PROBE_TIMEOUT_MS, 2000);
  assert.equal(DEFAULT_REMOTE_PROBE_TIMEOUT_MS, 6000);

  // 2) Slow keychain read does NOT eat into HTTP probe timeout or latencyMs; keychain error & AbortError produce distinct errorKinds
  const storage = memoryStorage();
  const baseTokens = new Map();
  let keychainMode = 'slow-ok';
  let fetchMode = 'ok';
  const registry = new HostRegistry({
    storage,
    saveToken: async (account, tok) => { baseTokens.set(account, tok); },
    deleteToken: async account => { baseTokens.delete(account); },
    loadToken: async account => {
      if (keychainMode === 'slow-ok') {
        await new Promise(r => setTimeout(r, 80));
        return baseTokens.get(account);
      }
      if (keychainMode === 'throw') {
        throw new Error('钥匙串授权被拒绝');
      }
      return baseTokens.get(account);
    },
    fetchImpl: async (url, init = {}) => {
      if (fetchMode === 'hang') {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return Response.json({
        hostId: 'host_home_1',
        hostName: 'MacBook-Pro-2',
        runningCount: 0,
        attentionCount: 1,
      });
    },
  });

  const pLocal = registry.upsertProfile({
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_local_air',
    hostName: 'qinfengdeMacBook-Air',
    authKind: 'admin',
    localHostConfirmed: true,
    keychainAccount: newKeychainAccount('admin', 'http://127.0.0.1:7420'),
  });
  await registry.saveProfileCredential(pLocal.id, 'tok_local');

  const pRemote = registry.upsertProfile({
    baseUrl: 'https://macbook-pro-2.tail15e925.ts.net',
    hostId: 'host_home_1',
    hostName: 'MacBook-Pro-2',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_home',
    capabilities: { multiHost: true, remoteDesktopPairing: true },
    keychainAccount: newKeychainAccount('device', 'https://macbook-pro-2.tail15e925.ts.net', 'dev_home'),
  });
  await registry.saveProfileCredential(pRemote.id, 'tok_home');

  // Keychain takes 80ms while HTTP timeout is 50ms -> must STILL succeed because timer starts after keychain read
  const slowKcProbes = await registry.probeOtherHosts(pLocal.id, { remoteTimeoutMs: 50 });
  assert.equal(slowKcProbes.get(pRemote.id)?.status, 'online');
  assert.ok((slowKcProbes.get(pRemote.id)?.latencyMs ?? 999) < 60, 'latencyMs excludes keychain read time');

  // Keychain throw -> errorKind: 'keychain'
  keychainMode = 'throw';
  const kcErrProbes = await registry.probeOtherHosts(pLocal.id, { remoteTimeoutMs: 50 });
  assert.equal(kcErrProbes.get(pRemote.id)?.status, 'offline');
  assert.equal(kcErrProbes.get(pRemote.id)?.errorKind, 'keychain');

  // Network timeout -> errorKind: 'timeout'
  keychainMode = 'fast';
  fetchMode = 'hang';
  const timeoutProbes = await registry.probeOtherHosts(pLocal.id, { remoteTimeoutMs: 30 });
  assert.equal(timeoutProbes.get(pRemote.id)?.status, 'offline');
  assert.equal(timeoutProbes.get(pRemote.id)?.errorKind, 'timeout');

  // 3) HostSwitcherController: splits URL & status, renders '超时' / '需授权', clears stale offline into '检测中…' on re-open
  let resolveSecondProbe;
  let probeCallCount = 0;
  const switcherRegistry = new HostRegistry({
    storage: memoryStorage(),
    saveToken: async () => {},
    loadToken: async () => 'tok',
    deleteToken: async () => {},
  });
  const activeHost = switcherRegistry.upsertProfile({
    baseUrl: 'http://127.0.0.1:7420',
    hostId: 'host_a',
    hostName: 'Air',
    authKind: 'admin',
    keychainAccount: 'admin:http://127.0.0.1:7420',
  });
  const remoteHost = switcherRegistry.upsertProfile({
    baseUrl: 'https://macbook-pro-2.tail15e925.ts.net',
    hostId: 'host_b',
    hostName: 'MacBook-Pro-2',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_b',
    capabilities: { multiHost: true },
    keychainAccount: 'device:https://macbook-pro-2.tail15e925.ts.net:dev_b',
  });
  switcherRegistry.probeOtherHosts = async () => {
    probeCallCount += 1;
    if (probeCallCount === 1) {
      return new Map([[remoteHost.id, { profileId: remoteHost.id, status: 'offline', errorKind: 'timeout', error: '连接超时' }]]);
    }
    return new Promise(resolve => { resolveSecondProbe = resolve; });
  };

  const switcherHost = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(switcherHost);
  const ctrl = new HostSwitcherController({
    container: switcherHost,
    registry: switcherRegistry,
    activeProfileId: activeHost.id,
    onSelectHost: () => {},
    onOpenAddRemote: () => {},
  });
  ctrl.onPopoverOpen();
  await new Promise(r => setTimeout(r, 20));
  const remoteRow = switcherHost.querySelector(`[data-host-row="${remoteHost.id}"]`);
  assert.equal(remoteRow.querySelector('.hs-row-url')?.textContent, 'macbook-pro-2.tail15e925.ts.net');
  assert.equal(remoteRow.querySelector('[data-host-state]')?.textContent, '超时');

  // Re-open while second probe is in flight -> immediately shows '检测中…' instead of stale '超时'/'离线'
  ctrl.onPopoverOpen();
  const reOpenRow = switcherHost.querySelector(`[data-host-row="${remoteHost.id}"]`);
  assert.equal(reOpenRow.querySelector('[data-host-state]')?.textContent, '检测中…');

  resolveSecondProbe(new Map([[remoteHost.id, { profileId: remoteHost.id, status: 'offline', errorKind: 'keychain', error: '无法读取钥匙串凭据' }]]));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(switcherHost.querySelector(`[data-host-row="${remoteHost.id}"] [data-host-state]`)?.textContent, '需授权');
  ctrl.destroy();

  // 4) switchHost() bounds hanging remote /health + /whoami with connectTimeoutMs instead of hanging forever
  const rtRoot = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(rtRoot);
  let whoamiCalled = 0;
  let healthAborted = false;
  const rtRegistry = new HostRegistry({
    storage: memoryStorage(),
    saveToken: async () => {},
    loadToken: async () => 'tok_remote_hang',
    deleteToken: async () => {},
  });
  const hangingRemote = rtRegistry.upsertProfile({
    baseUrl: 'https://macbook-pro-2.tail15e925.ts.net',
    hostId: 'host_hang',
    hostName: 'MacBook-Pro-2',
    authKind: 'device',
    scope: 'remote_desktop',
    deviceId: 'dev_hang',
    capabilities: { multiHost: true },
    keychainAccount: 'device:https://macbook-pro-2.tail15e925.ts.net:dev_hang',
  });
  const runtime = createDesktopRuntime(rtRoot, {
    registry: rtRegistry,
    hasPersistedSavedHosts: () => true,
    hasPersistedCoreUrl: () => true,
    loadLegacyToken: async () => undefined,
    getSidecarCoreStatus: async () => ({ available: false, running: false }),
    ensureSidecarCore: async () => { throw new Error('unused'); },
    stopSidecarCore: async () => {},
    retrySaveSidecarToken: async () => {},
    listenTaskLinkTargets: async () => {},
    connectTimeoutMs: 40,
    createClient: (baseUrl, token) => ({
      baseUrl,
      token,
      healthInfo: async signal => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          healthAborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }),
      whoami: async () => {
        whoamiCalled += 1;
        return { kind: 'device', actor: 'desktop:dev_hang', hostId: 'host_hang', hostName: 'MacBook-Pro-2', protocolVersion: 1 };
      },
    }),
  });
  await runtime.switchHost(hangingRemote);
  assert.equal(healthAborted, true, 'switchHost aborts hanging healthInfo at connectTimeoutMs');
  assert.equal(whoamiCalled, 0, 'switchHost short-circuits to recovery card without waiting a second timeout on whoami');
  assert.ok(rtRoot.querySelector('[data-host-recovery="offline"]'), 'renders offline recovery card on timeout');
  assert.match(rtRoot.querySelector('.host-recovery-detail')?.textContent ?? '', /超时/);
  runtime.stop();
});
