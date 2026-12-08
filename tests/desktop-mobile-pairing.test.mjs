import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { encodeQrMatrix, renderQrSvg } from '../desktop/src/qr.ts';
import { DesktopActivityHeartbeat } from '../desktop/src/desktop-activity.ts';
import { parseTaskLink } from '../desktop/src/deep-link.ts';
import { buildTimeline, formatMobileActor, hasMobileActor } from '../desktop/src/timeline.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { MobileSettingsController } from '../desktop/src/ui/mobile-settings.ts';

test('QR encoder produces valid ISO/IEC 18004 matrices (V1–V10) and self-contained CSP-safe SVG', () => {
  const shortMat = encodeQrMatrix('hello');
  assert.equal(shortMat.version, 1);
  assert.equal(shortMat.size, 21);

  const pairingPayload = JSON.stringify({
    v: 1,
    endpoint: 'https://mac-studio.tail1234.ts.net',
    code: 'K7M4-9X2Q',
    hostName: 'Mac Studio',
  });
  const pairMat = encodeQrMatrix(pairingPayload);
  assert.ok(pairMat.version >= 4 && pairMat.version <= 8, `unexpected version ${pairMat.version}`);
  const s = pairMat.size;
  const at = (r, c) => pairMat.modules[r * s + c];

  // Dark module at (size - 8, 8)
  assert.equal(at(s - 8, 8), 1);

  // Top-left, top-right, bottom-left 7x7 finder corners & cores
  for (const [top, left] of [[0, 0], [0, s - 7], [s - 7, 0]]) {
    assert.equal(at(top, left), 1);
    assert.equal(at(top, left + 6), 1);
    assert.equal(at(top + 6, left), 1);
    assert.equal(at(top + 1, left + 1), 0);
    assert.equal(at(top + 3, left + 3), 1);
  }

  // Timing patterns on row 6 and col 6
  for (let i = 8; i < s - 8; i += 1) {
    assert.equal(at(6, i), i % 2 === 0 ? 1 : 0);
    assert.equal(at(i, 6), i % 2 === 0 ? 1 : 0);
  }

  // Max capacity (V10-M = 213 bytes) succeeds, 214 bytes throws
  const maxMat = encodeQrMatrix('A'.repeat(213));
  assert.equal(maxMat.version, 10);
  assert.equal(maxMat.size, 57);
  assert.throws(() => encodeQrMatrix('A'.repeat(214)), /超出 Version 10-M 上限/);

  // Inline SVG has 4-module quiet zone and zero external references
  const svg = renderQrSvg(pairingPayload, { size: 200, label: 'Armil "QR"' });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="200" height="200"/);
  assert.match(svg, new RegExp(`viewBox="0 0 ${s + 8} ${s + 8}"`));
  assert.match(svg, /aria-label="Armil &quot;QR&quot;"/);
  assert.equal(/https?:\/\/(?!www\.w3\.org)/.test(svg), false);
});

test('DesktopActivityHeartbeat throttles to 15s when visible+focused and suppresses when idle/hidden', async () => {
  let nowMs = 1_000_000;
  let visibleAndFocused = true;
  let calls = 0;
  let shouldFail = false;

  const winListeners = new Map();
  const docListeners = new Map();
  const targetWindow = {
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type, fn) { if (winListeners.get(type) === fn) winListeners.delete(type); },
  };
  const targetDocument = {
    addEventListener(type, fn) { docListeners.set(type, fn); },
    removeEventListener(type, fn) { if (docListeners.get(type) === fn) docListeners.delete(type); },
  };

  const hb = new DesktopActivityHeartbeat({
    client: {
      async sendDesktopActivity() {
        calls += 1;
        if (shouldFail) throw new Error('network down');
        return { ok: true };
      },
    },
    intervalMs: 15_000,
    recentInteractionWindowMs: 30_000,
    now: () => nowMs,
    isVisibleAndFocused: () => visibleAndFocused,
    targetWindow,
    targetDocument,
  });

  hb.start();
  // Initial start sends 1 heartbeat if visible+focused
  assert.equal(calls, 1);

  // Rapid keydown within 15s is throttled
  nowMs += 5_000;
  targetWindow.addEventListener && winListeners.get('keydown')?.();
  assert.equal(calls, 1);

  // After 15s, interaction triggers heartbeat
  nowMs += 10_000;
  winListeners.get('pointerdown')?.();
  assert.equal(calls, 2);

  // Hidden/unfocused suppresses heartbeat even after 20s
  visibleAndFocused = false;
  nowMs += 20_000;
  winListeners.get('keydown')?.();
  assert.equal(calls, 2);

  // Re-focused triggers heartbeat cleanly and errors are swallowed
  visibleAndFocused = true;
  shouldFail = true;
  nowMs += 1_000;
  winListeners.get('focus')?.();
  assert.equal(calls, 3);

  // Stop cleans up all listeners and ignores further calls
  hb.stop();
  assert.equal(winListeners.size, 0);
  assert.equal(docListeners.size, 0);
});

test('parseTaskLink accepts both legacy agent-os:// and new armil:// deep links', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  assert.equal(parseTaskLink(`agent-os://task/${uuid}`), uuid);
  assert.equal(parseTaskLink(`armil://task/${uuid}`), uuid);
  assert.equal(parseTaskLink('armil://session/wi-abc-1?event=approval'), 'wi-abc-1');
  assert.equal(parseTaskLink(`https://example.com/task/${uuid}`), undefined);
  assert.equal(parseTaskLink('armil://settings/mobile'), undefined);
  assert.equal(parseTaskLink('armil://task/bad_underscore'), undefined);
  assert.equal(parseTaskLink('armil://task/bad id!'), undefined);
});

test('timeline maps mobile:<deviceId> actors to paired device names with short-id fallback', () => {
  const names = new Map([['dev_8f3a1c2b', 'iPhone 16 Pro']]);
  assert.equal(formatMobileActor('mobile:dev_8f3a1c2b', names), '来自 iPhone 16 Pro');
  assert.equal(formatMobileActor('mobile:dev_unknown_1234567890', names), 'mobile:dev_unknown_…');
  assert.equal(formatMobileActor('admin', names), 'admin');

  const events = [
    {
      seq: 1,
      createdAt: '2026-12-08T00:00:00.000Z',
      type: 'stage_task.input',
      payload: { workItemId: 'w1', stageId: 's1', attempt: 1, body: '继续修复', actor: 'mobile:dev_8f3a1c2b' },
    },
    {
      seq: 2,
      createdAt: '2026-12-08T00:01:00.000Z',
      type: 'stage_task.approval',
      payload: { workItemId: 'w1', stageId: 's1', attempt: 1, tool: 'Bash', detail: 'pnpm test', allowed: true, actor: 'mobile:dev_missing' },
    },
  ];
  assert.equal(hasMobileActor(events), true);
  const entries = buildTimeline(events, { deviceNames: names });
  assert.equal(entries[0].actor, '来自 iPhone 16 Pro');
  assert.equal(entries[1].actor, 'mobile:dev_missing');
});

test('CoreClient mobile/host/push APIs handle 401/409/429 error codes cleanly', async () => {
  const origFetch = globalThis.fetch;
  try {
    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(url).pathname;
      seen.push({ path, method: init.method ?? 'GET' });
      if (path === '/api/v1/health') {
        return Response.json({ ok: true, protocolVersion: 1, capabilities: { mobilePairing: true, pushRelay: true } });
      }
      if (path === '/api/v1/auth/devices') {
        return Response.json({ error: '设备令牌已吊销', code: 'DEVICE_TOKEN_REVOKED' }, { status: 401 });
      }
      if (path === '/api/v1/notifications/push') {
        return Response.json({ error: '冲突', code: 'CONFLICT' }, { status: 409 });
      }
      if (path === '/api/v1/auth/pair/challenge') {
        return Response.json({ error: '请求过于频繁', code: 'RATE_LIMITED' }, { status: 429 });
      }
      return Response.json({ ok: true });
    };

    const client = new CoreClient('http://core.invalid', 'aos_test');
    const health = await client.healthInfo();
    assert.equal(health.protocolVersion, 1);
    assert.equal(health.capabilities?.pushRelay, true);

    await assert.rejects(() => client.mobileDevices(), err => err.status === 401 && err.code === 'DEVICE_TOKEN_REVOKED');
    await assert.rejects(() => client.updatePushRelaySettings({ provider: 'none' }), err => err.status === 409 && err.code === 'CONFLICT');
    await assert.rejects(() => client.createPairingChallenge(), err => err.status === 429 && err.code === 'RATE_LIMITED');
    assert.equal(seen.length, 4);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('MobileSettingsController DOM: QR generation, expiry, 2s live pair detection, inline revoke, keep-awake, and secret-safe push relay', async t => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'http://mobile-settings.invalid/' });
  const originals = new Map(['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLFormElement: dom.window.HTMLFormElement,
  });

  // Ensure window.confirm is NEVER called
  let nativeConfirmCalled = false;
  dom.window.confirm = () => { nativeConfirmCalled = true; return true; };

  let nowMs = Date.parse('2026-12-08T10:00:00.000Z');
  const copied = [];
  let devices = [
    {
      deviceId: 'dev_old1',
      deviceName: 'iPad Pro',
      platform: 'ios',
      appVersion: '0.1.0',
      actor: 'mobile:dev_old1',
      createdAt: '2026-12-07T10:00:00.000Z',
      lastSeenAt: '2026-12-08T09:55:00.000Z',
    },
  ];
  let keepAwake = { supported: true, enabled: false, active: false, acPower: false };
  let pushSettings = {
    provider: 'ntfy',
    serverUrl: 'https://ntfy.sh',
    topic: 'armil-home',
    hasSecret: true,
    secretPreview: 'tk_••••89ab',
    redacted: true,
    suppressWhenDesktopActiveSeconds: 60,
  };
  let lastPushPatch = null;
  let revokedIds = [];
  let closed = false;

  const client = {
    async createPairingChallenge() {
      return {
        challengeId: 'ch_1',
        code: 'K7M4-9X2Q',
        endpoint: 'http://127.0.0.1:7420',
        expiresAt: new Date(nowMs + 120_000).toISOString(),
        qrPayload: JSON.stringify({ v: 1, endpoint: 'http://127.0.0.1:7420', code: 'K7M4-9X2Q' }),
        tailscale: { installed: false, serveUrl: null, warning: '未检测到 Tailscale Serve' },
      };
    },
    async mobileDevices() {
      return { devices: devices.map(d => ({ ...d })) };
    },
    async revokeMobileDevice(deviceId) {
      revokedIds.push(deviceId);
      devices = devices.map(d => (d.deviceId === deviceId ? { ...d, revokedAt: new Date(nowMs).toISOString() } : d));
      return { ok: true, deviceId, revokedAt: new Date(nowMs).toISOString() };
    },
    async hostKeepAwake() {
      return { ...keepAwake };
    },
    async setHostKeepAwake(enabled) {
      keepAwake = { ...keepAwake, enabled, active: enabled, pid: enabled ? 4242 : undefined };
      return { ...keepAwake };
    },
    async pushRelaySettings() {
      return { ...pushSettings };
    },
    async updatePushRelaySettings(patch) {
      lastPushPatch = patch;
      pushSettings = {
        ...pushSettings,
        provider: patch.provider ?? pushSettings.provider,
        serverUrl: patch.serverUrl ?? pushSettings.serverUrl,
        topic: patch.topic ?? pushSettings.topic,
        redacted: patch.redacted ?? pushSettings.redacted,
        suppressWhenDesktopActiveSeconds: patch.suppressWhenDesktopActiveSeconds ?? pushSettings.suppressWhenDesktopActiveSeconds,
        hasSecret: patch.clearSecret ? false : Boolean(patch.secret) || pushSettings.hasSecret,
      };
      return { ...pushSettings };
    },
    async testPushRelay() {
      return { ok: true, provider: 'ntfy', outcome: 'sent', latencyMs: 42 };
    },
  };

  const host = dom.window.document.querySelector('#host');
  const ctrl = new MobileSettingsController({
    container: host,
    client,
    mode: 'dialog',
    onClose: () => { closed = true; },
    now: () => nowMs,
    copyText: async text => { copied.push(text); },
  });

  t.after(() => {
    ctrl.destroy();
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });

  const flush = async () => { await new Promise(r => setTimeout(r, 20)); };
  await flush();

  // Initial state renders device list, battery keep-awake, and push relay
  assert.match(host.textContent, /iPad Pro/);
  assert.match(host.textContent, /当前使用电池供电/);
  assert.match(host.textContent, /关闭/);

  // 1. Generate QR pairing challenge (Tailscale warning + inline SVG QR + code + copy)
  host.querySelector('[data-mob-act="gen-challenge"]').click();
  await flush();
  const svg = host.querySelector('.mob-qr-frame svg');
  assert.ok(svg, 'inline SVG QR should render');
  assert.match(host.textContent, /K7M4-9X2Q/);
  assert.match(host.textContent, /tailscale serve --bg http:\/\/127\.0\.0\.1:7420/);
  assert.equal(host.querySelector('[data-mob-countdown]')?.textContent, '2:00');

  host.querySelector('[data-mob-act="copy"]').click();
  await flush();
  assert.equal(copied.length, 1);

  // 2. Simulate newly paired iPhone arriving on next 2s poll -> clears QR and shows receipt
  devices.push({
    deviceId: 'dev_new9',
    deviceName: 'iPhone 16 Pro',
    platform: 'ios',
    appVersion: '0.1.0',
    actor: 'mobile:dev_new9',
    createdAt: new Date(nowMs).toISOString(),
    lastSeenAt: new Date(nowMs).toISOString(),
  });
  await new Promise(r => setTimeout(r, 2150));
  assert.equal(host.querySelector('.mob-qr-frame svg'), null, 'QR should collapse after successful pairing');
  assert.match(host.textContent, /已配对：iPhone 16 Pro · mobile:dev_new9/);

  // 3. Inline two-step device revocation (no window.confirm)
  host.querySelector('[data-device-row="dev_old1"] [data-mob-act="arm-revoke"]').click();
  assert.equal(revokedIds.length, 0);
  const confirmBtn = host.querySelector('[data-device-row="dev_old1"] [data-mob-act="confirm-revoke"]');
  assert.ok(confirmBtn, 'inline confirm button must appear');
  confirmBtn.click();
  await flush();
  assert.deepEqual(revokedIds, ['dev_old1']);
  assert.equal(nativeConfirmCalled, false);

  // 4. Keep-awake toggle
  host.querySelector('[data-mob-act="toggle-awake"]').click();
  await flush();
  assert.equal(keepAwake.enabled, true);
  assert.match(host.textContent, /PID 4242/);

  // 5. Push Relay: clearSecret checkbox stays visible after checking so user can uncheck it
  const clearBox1 = host.querySelector('[data-mob-push-form] input[name="clearSecret"]');
  assert.ok(clearBox1, 'clearSecret checkbox should render when saved secret matches target');
  clearBox1.checked = true;
  clearBox1.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  const clearBox2 = host.querySelector('[data-mob-push-form] input[name="clearSecret"]');
  assert.ok(clearBox2, 'clearSecret checkbox must NOT disappear after checking');
  assert.equal(clearBox2.checked, true);
  assert.equal(host.querySelector('[data-mob-push-form] input[name="secret"]').placeholder, '请输入密钥');
  clearBox2.checked = false;
  clearBox2.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.match(host.querySelector('[data-mob-push-form] input[name="secret"]').placeholder, /tk_••••89ab/);

  // 5b. Push Relay: secret NEVER leaks into HTML value attribute; disabling redaction requires inline confirmation
  const secretInput = host.querySelector('[data-mob-push-form] input[name="secret"]');
  secretInput.value = 'SUPER_SECRET_TOKEN_XYZ';
  secretInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  // Uncheck redacted -> triggers re-render + inline confirmation strip
  const redactedBox = host.querySelector('[data-mob-push-form] input[name="redacted"]');
  redactedBox.checked = false;
  redactedBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

  assert.equal(host.innerHTML.includes('SUPER_SECRET_TOKEN_XYZ'), false, 'secret MUST NEVER appear in HTML markup');
  assert.equal(host.querySelector('[data-mob-push-form] input[name="secret"]').value, 'SUPER_SECRET_TOKEN_XYZ', 'transient secret preserved via DOM property');
  assert.ok(host.querySelector('[data-mob-act="confirm-full-preview"]'), 'inline confirmation strip must appear');

  host.querySelector('[data-mob-act="confirm-full-preview"]').click();
  await flush();
  assert.equal(lastPushPatch?.redacted, false);
  assert.equal(lastPushPatch?.confirmFullPreview, true);
  assert.equal(lastPushPatch?.secret, 'SUPER_SECRET_TOKEN_XYZ');
  assert.equal(host.querySelector('[data-mob-push-form] input[name="secret"]').value, '', 'transient secret cleared after save');
  assert.equal(host.innerHTML.includes('SUPER_SECRET_TOKEN_XYZ'), false);

  // 6. Test push
  host.querySelector('[data-mob-act="test-push"]').click();
  await flush();
  assert.match(host.textContent, /测试推送已送达（ntfy · 42ms）/);

  // 7. Close dialog button triggers callback
  host.querySelector('[data-mob-act="close"]').click();
  assert.equal(closed, true);
  assert.equal(nativeConfirmCalled, false);
});

test('MobileSettingsController auto-expires QR when countdown reaches 0:00', async t => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'http://mobile-settings-exp.invalid/' });
  const originals = new Map(['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLFormElement: dom.window.HTMLFormElement,
  });

  let nowMs = Date.parse('2026-12-08T10:00:00.000Z');
  const client = {
    async createPairingChallenge() {
      return {
        challengeId: 'ch_exp',
        code: 'ABCD-2345',
        endpoint: 'https://mac.tail.ts.net',
        expiresAt: new Date(nowMs + 1500).toISOString(),
        qrPayload: JSON.stringify({ v: 1, endpoint: 'https://mac.tail.ts.net', code: 'ABCD-2345' }),
        tailscale: { installed: true, serveUrl: 'https://mac.tail.ts.net' },
      };
    },
    async mobileDevices() { return { devices: [] }; },
    async revokeMobileDevice() { return { ok: true, deviceId: '', revokedAt: '' }; },
    async hostKeepAwake() { return { supported: true, enabled: false, active: false, acPower: true }; },
    async setHostKeepAwake(enabled) { return { supported: true, enabled, active: enabled, acPower: true }; },
    async pushRelaySettings() {
      return { provider: 'none', serverUrl: '', topic: '', hasSecret: false, secretPreview: '', redacted: true, suppressWhenDesktopActiveSeconds: 60 };
    },
    async updatePushRelaySettings() {
      return { provider: 'none', serverUrl: '', topic: '', hasSecret: false, secretPreview: '', redacted: true, suppressWhenDesktopActiveSeconds: 60 };
    },
    async testPushRelay() { return { ok: false, provider: 'none', outcome: 'disabled' }; },
  };

  const host = dom.window.document.querySelector('#host');
  const ctrl = new MobileSettingsController({ container: host, client, mode: 'tab', now: () => nowMs });
  t.after(() => {
    ctrl.destroy();
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });

  await new Promise(r => setTimeout(r, 20));
  host.querySelector('[data-mob-act="gen-challenge"]').click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(host.querySelector('.mob-qr-stage:not(.is-expired)'));
  assert.equal(host.querySelector('.mob-warn-row'), null, 'no tailscale warning when serveUrl is active');

  // Advance virtual clock past expiry and let the 1s timer tick
  nowMs += 2500;
  await new Promise(r => setTimeout(r, 1150));
  assert.ok(host.querySelector('.mob-qr-stage.is-expired'), 'QR stage should mark expired');
  assert.match(host.textContent, /已过期/);
});

test('Cockpit DOM: rail shows pure Armil keystone mark and opens/closes 配对手机… modal cleanly', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mobile.invalid/' });
  const originals = new Map(['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'FormData', 'AbortController', 'fetch'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLFormElement: dom.window.HTMLFormElement,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
  });

  const snapshot = {
    available: true,
    project: { id: 'p', name: 'Armil' },
    agents: [{ id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [],
  };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/auth/devices') return Response.json({ devices: [] });
    if (path === '/api/v1/host/keep-awake') return Response.json({ supported: true, enabled: false, active: false, acPower: true });
    if (path === '/api/v1/notifications/push') return Response.json({ provider: 'none', serverUrl: '', topic: '', hasSecret: false, secretPreview: '', redacted: true, suppressWhenDesktopActiveSeconds: 60 });
    return Response.json({ ok: true });
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mobile.invalid', 'aos_test'), dom.window.document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => {
    app.stop();
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });

  await app.start();
  await new Promise(r => setTimeout(r, 30));

  const railBrand = dom.window.document.querySelector('.cockpit-rail-brand');
  assert.ok(railBrand);
  assert.equal(railBrand.getAttribute('title'), 'Armil');
  assert.ok(railBrand.querySelector('svg.armil-core-mark'), 'rail brand uses Keystone SVG');
  assert.equal(railBrand.textContent.trim(), '');

  const pairBtn = dom.window.document.querySelector('[data-open-mobile-pairing]');
  assert.ok(pairBtn, 'rail menu contains 配对手机…');
  pairBtn.click();
  await new Promise(r => setTimeout(r, 40));

  const modal = dom.window.document.querySelector('[data-mob-dialog-host] .mob-root.is-dialog');
  assert.ok(modal, 'clicking 配对手机… opens mobile pairing modal');
  assert.match(modal.textContent, /移动端与家机连接/);

  modal.querySelector('[data-mob-act="close"]').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(dom.window.document.querySelector('[data-mob-dialog-host]'), null, 'closing modal unmounts mobile pairing dialog');
});

test('M-DESK-05 branding and Tauri manifest preserve local.agent-os.desktop while unifying pure Armil', () => {
  const conf = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
  assert.equal(conf.productName, 'Armil');
  assert.equal(conf.identifier, 'local.agent-os.desktop');
  assert.equal(conf.app.windows[0].title, 'Armil');
  assert.deepEqual(conf.plugins['deep-link'].desktop.schemes, ['agent-os', 'armil']);

  const html = readFileSync('desktop/index.html', 'utf8');
  assert.match(html, /<title>Armil<\/title>/);
  assert.match(html, /data:image\/svg\+xml/);

  // P2-4: Native macOS Info.plist and Rust error dialogs contain zero user-visible 偃师 copy
  assert.equal(readFileSync('desktop/src-tauri/Info.plist', 'utf8').includes('偃师'), false);
  assert.equal(readFileSync('desktop/src-tauri/src/session_terminal.rs', 'utf8').includes('偃师'), false);
  assert.equal(readFileSync('desktop/src-tauri/src/open_external.rs', 'utf8').includes('请确认核心与偃师'), false);
  assert.equal(readFileSync('desktop/src-tauri/src/open_external.rs', 'utf8').includes('且核心与偃师'), false);
});

test('P2-2, P2-5 & P2-6: stale poll guard, disabled test-push button, and honest keep-awake enabled/inactive state', async t => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'http://mobile-p2.invalid/' });
  const originals = new Map(['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLFormElement: dom.window.HTMLFormElement,
  });

  let challengeSeq = 0;
  let resolveSlowPoll;
  let pollCallCount = 0;
  let testPushClicked = 0;
  const client = {
    async createPairingChallenge() {
      challengeSeq += 1;
      return {
        challengeId: `ch_${challengeSeq}`,
        code: `CODE-000${challengeSeq}`,
        endpoint: 'https://mac.tail.ts.net',
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        qrPayload: JSON.stringify({ v: 1, endpoint: 'https://mac.tail.ts.net', code: `CODE-000${challengeSeq}` }),
        tailscale: { installed: true, serveUrl: 'https://mac.tail.ts.net' },
      };
    },
    async mobileDevices() {
      pollCallCount += 1;
      if (pollCallCount === 2) {
        return new Promise(resolve => { resolveSlowPoll = resolve; });
      }
      return { devices: [] };
    },
    async revokeMobileDevice() { return { ok: true, deviceId: '', revokedAt: '' }; },
    async hostKeepAwake() { return { supported: true, enabled: true, active: false, acPower: true }; },
    async setHostKeepAwake(enabled) { return { supported: true, enabled, active: false, acPower: true }; },
    async pushRelaySettings() {
      return { provider: 'none', serverUrl: '', topic: '', hasSecret: false, secretPreview: '', redacted: true, suppressWhenDesktopActiveSeconds: 60 };
    },
    async updatePushRelaySettings() {
      return { provider: 'none', serverUrl: '', topic: '', hasSecret: false, secretPreview: '', redacted: true, suppressWhenDesktopActiveSeconds: 60 };
    },
    async testPushRelay() {
      testPushClicked += 1;
      return { ok: false, provider: 'none', outcome: 'disabled' };
    },
  };

  const host = dom.window.document.querySelector('#host');
  const ctrl = new MobileSettingsController({ container: host, client, mode: 'tab' });
  t.after(() => {
    ctrl.destroy();
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });

  await new Promise(r => setTimeout(r, 25));

  // P2-5: test-push button MUST have real disabled attribute (not `true=""`) when provider === 'none'
  const testBtn = host.querySelector('[data-mob-act="test-push"]');
  assert.ok(testBtn);
  assert.equal(testBtn.disabled, true);
  assert.equal(testBtn.hasAttribute('true'), false);
  testBtn.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(testPushClicked, 0);

  // P2-6: keep-awake enabled:true, active:false renders honest non-running state
  assert.match(host.textContent, /已启用设置，保活进程未运行/);
  assert.match(host.querySelector('[data-mob-act="toggle-awake"]').textContent, /已启用（未运行）/);

  // P2-2: stale poll from challenge 1 must NOT collapse challenge 2
  host.querySelector('[data-mob-act="gen-challenge"]').click();
  await new Promise(r => setTimeout(r, 2100)); // wait for ch_1's 2s poll to enter pending state
  assert.ok(resolveSlowPoll, 'slow poll from ch_1 should be in flight');

  // User regenerates ch_2 before ch_1's poll resolves
  host.querySelector('[data-mob-act="gen-challenge"]').click();
  await new Promise(r => setTimeout(r, 20));
  assert.match(host.textContent, /CODE-0002/);

  // Now ch_1's stale poll returns a newly paired device -> MUST be ignored for ch_2
  resolveSlowPoll({
    devices: [{
      deviceId: 'dev_late',
      deviceName: 'Old Phone',
      platform: 'ios',
      appVersion: '0.1.0',
      actor: 'mobile:dev_late',
      createdAt: new Date().toISOString(),
    }],
  });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(host.querySelector('.mob-qr-frame svg'), 'ch_2 QR must NOT be cleared by stale ch_1 poll');
  assert.match(host.textContent, /CODE-0002/);
});

test('P2-3: Cockpit chat renders paired device name badge on mobile-authored user messages', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mobile-actor.invalid/' });
  const originals = new Map(['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'FormData', 'AbortController', 'fetch'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLFormElement: dom.window.HTMLFormElement,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
  });

  const at = '2026-12-08T10:00:00.000Z';
  const snapshot = {
    available: true,
    project: { id: 'p', name: 'Armil' },
    agents: [{ id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{
      workItem: { id: 'wi-mob-1', projectId: 'p', title: 'Mobile chat', goal: 'Check logs', template: 'session', status: 'running', createdAt: at, updatedAt: at },
      stage: { id: 'stg-mob-1', workItemId: 'wi-mob-1', stageKey: 'session', agentId: 'codex', status: 'claimed', attempts: 1, updatedAt: at },
      session: {
        stageId: 'stg-mob-1',
        attempt: 1,
        state: 'review',
        permissionMode: 'auto',
        canAccept: true,
        approvals: [],
        pendingInputs: [],
        rounds: [{
          number: 1,
          inputs: [{ seq: 1, text: '手机发的追问', at, delivered: true, actor: 'mobile:dev_8f3a1c2b' }],
          steps: [],
          state: 'review',
          conclusion: '已处理',
        }],
      },
    }],
  };

  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/auth/devices') {
      return Response.json({
        devices: [{
          deviceId: 'dev_8f3a1c2b',
          deviceName: 'iPhone 16 Pro',
          platform: 'ios',
          appVersion: '0.1.0',
          actor: 'mobile:dev_8f3a1c2b',
          createdAt: at,
        }],
      });
    }
    return Response.json({ ok: true });
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mobile-actor.invalid', 'aos_test'), dom.window.document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => {
    app.stop();
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });

  await app.start();
  app.focusTask('wi-mob-1');
  await new Promise(r => setTimeout(r, 80));
  const badge = dom.window.document.querySelector('[data-mobile-actor="mobile:dev_8f3a1c2b"]');
  assert.ok(badge, 'mobile input source badge should render in cockpit chat');
  assert.equal(badge.textContent, '来自 iPhone 16 Pro');
});
