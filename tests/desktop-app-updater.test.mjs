import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import {
  computeNextVersion,
  generateEd25519ReleaseKeypair,
  generateReleaseArtifacts,
  parseSemverVersion,
  selectPushTargetFromRefs,
  syncRepoVersionFiles,
  updateCargoLockRootVersion,
  updateCargoTomlVersion,
  verifyReleaseSumsEd25519,
} from '../scripts/ops/release.ts';
import {
  AppUpdaterController,
  computeDownloadPercent,
  formatByteSize,
  projectAppUpdaterBanner,
  renderAppUpdaterMenuSlot,
} from '../desktop/src/app-updater.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { CockpitApp } from '../desktop/src/ui/cockpit.ts';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function setupJsdom(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:1420/' });
  const keys = [
    'window', 'document', 'HTMLElement', 'HTMLButtonElement', 'HTMLInputElement',
    'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLDialogElement', 'Node', 'Element',
    'CustomEvent', 'Event', 'AbortController', 'AbortSignal', 'localStorage', 'fetch',
    'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame',
  ];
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

function makeCockpitSnapshot(sessionState = 'waiting') {
  return {
    available: true,
    projectId: 'p1',
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/tmp/demo', isDefault: true, origin: 'cockpit', activeLocalCount: 0 }],
    agents: [
      { id: 'agy', name: 'Antigravity', engine: 'agy', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [],
    items: [
      {
        workItem: {
          id: 'wi-1',
          projectId: 'p1',
          title: '正在运行的重构会话',
          goal: 'test',
          status: sessionState === 'running' ? 'running' : 'pending',
          template: 'session',
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:00:00.000Z',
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
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
        session: {
          stageId: 'st-1',
          attempt: 1,
          state: sessionState,
          rounds: [
            {
              number: 1,
              state: sessionState === 'running' ? 'running' : 'review',
              startedAt: '2026-12-20T00:00:00.000Z',
              inputs: [{ seq: 1, text: 'hello', at: '2026-12-20T00:00:00.000Z' }],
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
          systemEvents: [],
        },
      },
    ],
    archivedCount: 0,
    processSettings: { idleTimeoutMinutes: 30, delegationLongRunRemindMinutes: 30 },
  };
}

test('release.ts: semver bump, Cargo/manifest version sync, and Ed25519 signed latest.json + SHA256SUMS', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-release-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(parseSemverVersion('v1.2.3-rc.1'), { major: 1, minor: 2, patch: 3, pre: 'rc.1' });
  assert.equal(parseSemverVersion('not-a-semver'), null);
  assert.equal(computeNextVersion('1.0.0', 'patch'), '1.0.1');
  assert.equal(computeNextVersion('1.0.4', 'minor'), '1.1.0');
  assert.equal(computeNextVersion('1.2.4', 'major'), '2.0.0');
  assert.equal(computeNextVersion('1.0.0', 'v1.5.2'), '1.5.2');
  assert.throws(() => computeNextVersion('1.0.0', 'banana'), /目标版本参数无效/);

  // Zero-branch-switching push target resolution (normal branch & detached HEAD worktree)
  assert.deepEqual(
    selectPushTargetFromRefs({ currentBranch: 'main', originDefaultRef: 'origin/main' }),
    { branch: 'main', detachedHead: false },
  );
  assert.deepEqual(
    selectPushTargetFromRefs({ currentBranch: '', originDefaultRef: 'origin/release/1.0.0' }),
    { branch: 'release/1.0.0', detachedHead: true },
  );
  assert.deepEqual(
    selectPushTargetFromRefs({ explicitTargetBranch: 'origin/main', currentBranch: '' }),
    { branch: 'main', detachedHead: true },
  );
  assert.throws(
    () => selectPushTargetFromRefs({ currentBranch: '', originDefaultRef: '' }),
    /分离 HEAD/,
  );

  const sampleToml = `[package]\nname = "agent-os-desktop"\nversion = "1.0.0"\nedition = "2021"\n\n[dependencies]\nserde = { version = "1.0.210" }\n`;
  const updatedToml = updateCargoTomlVersion(sampleToml, '1.0.1');
  assert.match(updatedToml, /name = "agent-os-desktop"\nversion = "1.0.1"/);
  assert.match(updatedToml, /serde = \{ version = "1.0.210" \}/, 'must not touch dependency version');

  const sampleLock = `version = 4\n\n[[package]]\nname = "adler2"\nversion = "2.0.0"\n\n[[package]]\nname = "agent-os-desktop"\nversion = "1.0.0"\n`;
  const updatedLock = updateCargoLockRootVersion(sampleLock, 'agent-os-desktop', '1.0.1');
  assert.match(updatedLock, /name = "adler2"\nversion = "2.0.0"/);
  assert.match(updatedLock, /name = "agent-os-desktop"\nversion = "1.0.1"/);

  // Full repo version sync
  mkdirSync(join(dir, 'desktop/src-tauri'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'agent-os', version: '1.0.0' }, null, 2));
  writeFileSync(join(dir, 'desktop/package.json'), JSON.stringify({ name: 'agent-os-desktop', version: '1.0.0' }, null, 2));
  writeFileSync(join(dir, 'desktop/src-tauri/tauri.conf.json'), JSON.stringify({ productName: 'Armil', version: '1.0.0' }, null, 2));
  writeFileSync(join(dir, 'desktop/src-tauri/Cargo.toml'), sampleToml);
  writeFileSync(join(dir, 'desktop/src-tauri/Cargo.lock'), sampleLock);

  const modified = syncRepoVersionFiles(dir, '1.1.0');
  assert.equal(modified.length, 5);
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '1.1.0');
  assert.equal(JSON.parse(readFileSync(join(dir, 'desktop/package.json'), 'utf8')).version, '1.1.0');
  assert.equal(JSON.parse(readFileSync(join(dir, 'desktop/src-tauri/tauri.conf.json'), 'utf8')).version, '1.1.0');
  assert.match(readFileSync(join(dir, 'desktop/src-tauri/Cargo.toml'), 'utf8'), /version = "1.1.0"/);
  assert.match(readFileSync(join(dir, 'desktop/src-tauri/Cargo.lock'), 'utf8'), /name = "agent-os-desktop"\nversion = "1.1.0"/);

  // Release artifacts + Ed25519 signature round-trip
  const artifactsIn = join(dir, 'build');
  const artifactsOut = join(dir, 'release-out');
  mkdirSync(artifactsIn, { recursive: true });
  const dmgPath = join(artifactsIn, 'Armil-1.1.0-arm64.dmg');
  const zipPath = join(artifactsIn, 'Armil-darwin-arm64.zip');
  writeFileSync(dmgPath, 'fake-dmg-payload-110');
  writeFileSync(zipPath, 'fake-zip-payload-110');

  const keypair = generateEd25519ReleaseKeypair();
  const generated = await generateReleaseArtifacts({
    version: 'v1.1.0',
    repo: 'https://github.com/ll7224/Armil.git',
    files: [dmgPath, zipPath],
    outDir: artifactsOut,
    notes: '支持应用内一键原地更新',
    pubDate: '2026-12-20T12:00:00.000Z',
    signingPrivateKeyBase64: keypair.privateKeyPkcs8Base64,
  });

  assert.equal(generated.manifest.version, '1.1.0');
  assert.equal(generated.manifest.tag, 'v1.1.0');
  assert.equal(generated.manifest.url, 'https://github.com/ll7224/Armil/releases/tag/v1.1.0');
  assert.equal(
    generated.manifest.assets['Armil-darwin-arm64.zip']?.url,
    'https://github.com/ll7224/Armil/releases/download/v1.1.0/Armil-darwin-arm64.zip',
  );
  assert.ok(generated.manifest.signed.sig, 'Ed25519 signature embedded in latest.json');
  assert.ok(generated.sigPath && readFileSync(generated.sigPath, 'utf8').trim() === generated.manifest.signed.sig);

  assert.equal(
    verifyReleaseSumsEd25519('1.1.0', generated.manifest.signed.sums, generated.manifest.signed.sig, keypair.publicKeySpkiBase64),
    true,
  );
  assert.equal(
    verifyReleaseSumsEd25519('1.1.1', generated.manifest.signed.sums, generated.manifest.signed.sig, keypair.publicKeySpkiBase64),
    false,
    'must reject version downgrade/replay mismatch',
  );
  assert.equal(
    verifyReleaseSumsEd25519('1.1.0', `${generated.manifest.signed.sums}tampered\n`, generated.manifest.signed.sig, keypair.publicKeySpkiBase64),
    false,
    'must reject tampered SHA256SUMS',
  );
});

test('AppUpdaterController: 1-click download -> verify -> auto-relaunch when idle, and fallback when blocked', async () => {
  assert.equal(formatByteSize(0), '0 B');
  assert.equal(formatByteSize(1536), '1.5 KB');
  assert.equal(formatByteSize(15 * 1024 * 1024), '15.0 MB');
  assert.equal(computeDownloadPercent(25, 100), 25);
  assert.equal(computeDownloadPercent(50, null), null);

  // Browser mode (not supported): hidden & silent
  {
    let calls = 0;
    const ctrl = new AppUpdaterController({
      bridge: {
        isSupported: () => false,
        getStatus: async () => { calls++; throw new Error('should not call'); },
        check: async () => { calls++; throw new Error('should not call'); },
        start: async () => { calls++; throw new Error('should not call'); },
        cancel: async () => { calls++; throw new Error('should not call'); },
        applyAndRelaunch: async () => { calls++; },
        openExternalUrl: async () => { calls++; },
      },
      onChange: () => {},
      initialCheckDelayMs: 0,
      periodicCheckIntervalMs: 0,
    });
    ctrl.start();
    await ctrl.triggerPrimaryAction();
    assert.equal(calls, 0);
    assert.equal(renderAppUpdaterMenuSlot(ctrl.snapshot()), '');
    assert.equal(projectAppUpdaterBanner(ctrl.snapshot()), null);
    ctrl.destroy();
  }

  // Tauri mode: 1-click update chains start() -> progress poll -> applyAndRelaunch() when 0 running sessions
  {
    let current = {
      currentVersion: '1.0.0',
      phase: 'available',
      latestVersion: '1.1.0',
      releaseUrl: 'https://github.com/ll7224/Armil/releases/tag/v1.1.0',
      canUpdateInApp: true,
      assetName: 'Armil-darwin-arm64.zip',
      downloadedBytes: 0,
      totalBytes: 1000,
    };
    const pollFrames = [
      { ...current, phase: 'downloading', downloadedBytes: 500, totalBytes: 1000 },
      { ...current, phase: 'verifying', downloadedBytes: 1000, totalBytes: 1000 },
      { ...current, phase: 'ready_to_install', downloadedBytes: 1000, totalBytes: 1000, stagedVersion: '1.1.0' },
    ];
    let pollIdx = 0;
    let started = false;
    let relaunched = 0;

    const ctrl = new AppUpdaterController({
      bridge: {
        isSupported: () => true,
        getStatus: async () => {
          if (started && pollIdx < pollFrames.length) {
            current = pollFrames[pollIdx++];
          }
          return current;
        },
        check: async () => current,
        start: async () => {
          started = true;
          current = { ...current, phase: 'downloading', downloadedBytes: 100, totalBytes: 1000 };
          return current;
        },
        cancel: async () => current,
        applyAndRelaunch: async () => {
          relaunched += 1;
        },
        openExternalUrl: async () => {},
      },
      onChange: () => {},
      listRunningSessions: () => [],
      initialCheckDelayMs: -1,
      periodicCheckIntervalMs: 0,
      progressPollIntervalMs: 10,
    });

    try {
      ctrl.start();
      await new Promise(r => setTimeout(r, 15));
      // Trigger 1-click update from 'available'
      await ctrl.triggerPrimaryAction();
      await new Promise(r => setTimeout(r, 80));

      assert.equal(relaunched, 1, 'automatically chained applyAndRelaunch once ready_to_install');
      assert.equal(ctrl.snapshot().status.phase, 'installing');
    } finally {
      ctrl.destroy();
    }
  }

  // Blocked in-app update (e.g., running directly inside read-only mounted DMG) -> opens GitHub Release URL
  {
    const openedUrls = [];
    let startCalled = 0;
    const blockedStatus = {
      currentVersion: '1.0.0',
      phase: 'available',
      latestVersion: '1.1.0',
      releaseUrl: 'https://github.com/ll7224/Armil/releases/tag/v1.1.0',
      canUpdateInApp: false,
      blockedReason: '当前正在只读磁盘镜像（.dmg）中直接运行，请先将 Armil.app 拖入「应用程序」文件夹后再执行应用内更新。',
      downloadedBytes: 0,
    };
    const ctrl = new AppUpdaterController({
      bridge: {
        isSupported: () => true,
        getStatus: async () => blockedStatus,
        check: async () => blockedStatus,
        start: async () => { startCalled++; return blockedStatus; },
        cancel: async () => blockedStatus,
        applyAndRelaunch: async () => {},
        openExternalUrl: async url => { openedUrls.push(url); },
      },
      onChange: () => {},
      initialCheckDelayMs: -1,
      periodicCheckIntervalMs: 0,
    });
    try {
      ctrl.start();
      await new Promise(r => setTimeout(r, 10));
      assert.match(renderAppUpdaterMenuSlot(ctrl.snapshot()), /前往下载 v1\.1\.0/);
      assert.match(renderAppUpdaterMenuSlot(ctrl.snapshot()), /只读磁盘镜像/);
      await ctrl.triggerPrimaryAction();
      assert.equal(startCalled, 0);
      assert.deepEqual(openedUrls, ['https://github.com/ll7224/Armil/releases/tag/v1.1.0']);
    } finally {
      ctrl.destroy();
    }
  }
});

test('CockpitApp DOM integration: update badge, Core menu slot, banner dismiss, and active-session inline confirm without window.confirm', async t => {
  const dom = setupJsdom(t);
  let windowConfirmCalled = 0;
  dom.window.confirm = () => {
    windowConfirmCalled += 1;
    return false;
  };

  const snap = makeCockpitSnapshot('running');
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/v1/health') {
      return json({
        ok: true,
        protocolVersion: 1,
        capabilities: { mobilePairing: true, keepAwake: true, pushRelay: true, collaborationV2: true, coreRestart: true },
        runtime: {
          coreVersion: '1.0.0',
          schemaVersion: 65,
          buildCommit: 'abc1234',
          startedAt: '2026-12-20T00:00:00.000Z',
          pid: 1001,
          managedBy: 'sidecar',
          canSelfRestart: true,
          configRestartRequired: false,
          codeUpdatePending: false,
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

  let bridgeStatus = {
    currentVersion: '1.0.0',
    phase: 'available',
    latestVersion: '1.2.0',
    releaseUrl: 'https://github.com/ll7224/Armil/releases/tag/v1.2.0',
    canUpdateInApp: true,
    assetName: 'Armil-darwin-arm64.zip',
    downloadedBytes: 0,
    totalBytes: 2000,
  };
  let relaunched = 0;

  const mockBridge = {
    isSupported: () => true,
    getStatus: async () => bridgeStatus,
    check: async () => bridgeStatus,
    start: async () => {
      bridgeStatus = {
        ...bridgeStatus,
        phase: 'ready_to_install',
        downloadedBytes: 2000,
        stagedVersion: '1.2.0',
      };
      return bridgeStatus;
    },
    cancel: async () => {
      bridgeStatus = { ...bridgeStatus, phase: 'available', downloadedBytes: 0 };
      return bridgeStatus;
    },
    applyAndRelaunch: async () => {
      relaunched += 1;
    },
    openExternalUrl: async () => {},
  };

  const root = dom.window.document.getElementById('root');
  const client = new CoreClient('http://127.0.0.1:17421', 'tok');
  const app = new CockpitApp(client, root, () => {}, () => {}, snap, undefined, undefined, {
    expectedCoreVersion: { desktopVersion: '1.0.0', schemaVersion: 65, buildCommit: 'abc1234' },
    appUpdaterBridge: mockBridge,
    appUpdateInitialCheckDelayMs: -1,
    appUpdatePeriodicCheckIntervalMs: 0,
    appUpdateProgressPollIntervalMs: 10,
  });

  try {
    await app.start();
    await new Promise(r => setTimeout(r, 30));

    // 1. Core rail badge lights up amber (`is-warn`) and top banner prompts 1-click update
    const coreBadge = root.querySelector('[data-rail-core-badge]');
    assert.equal(coreBadge?.classList.contains('is-warn'), true);

    const banner = root.querySelector('[data-core-sync-banner]');
    assert.equal(banner?.hidden, false);
    assert.match(banner?.textContent ?? '', /发现新版本 Armil v1\.2\.0/);

    // 2. Dismissing passive banner hides banner while keeping Core popover update slot active
    const dismissBtn = banner.querySelector('[data-app-update-dismiss]');
    assert.ok(dismissBtn, 'dismiss button exists on passive update banner');
    dismissBtn.click();
    assert.equal(banner.hidden, true);

    // 3. Open Core popover and click "一键更新至 v1.2.0"
    root.querySelector('[data-rail-popover-toggle="core"]').click();
    const updaterSlot = root.querySelector('[data-app-updater-slot]');
    assert.equal(updaterSlot?.hidden, false);
    assert.match(updaterSlot?.textContent ?? '', /一键更新至 v1\.2\.0/);

    const primaryBtn = updaterSlot.querySelector('[data-app-update-primary]');
    assert.ok(primaryBtn);
    primaryBtn.click();
    await new Promise(r => setTimeout(r, 40));

    // 4. Because wi-1 is currently 'running', auto-relaunch MUST pause with inline banner confirmation (never window.confirm!)
    assert.equal(windowConfirmCalled, 0);
    assert.equal(relaunched, 0);
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent ?? '', /1 个会话正在执行/);
    assert.match(banner.textContent ?? '', /正在运行的重构会话/);

    // 5. Clicking "稍后重启" keeps staged update ready in Core popover without relaunching
    banner.querySelector('[data-app-update-confirm-cancel]').click();
    assert.equal(relaunched, 0);
    assert.match(updaterSlot?.textContent ?? '', /重启以更新至 v1\.2\.0/);

    // 6. Trigger again and confirm inline "立即重启更新" -> invokes applyAndRelaunch()
    updaterSlot.querySelector('[data-app-update-primary]').click();
    await new Promise(r => setTimeout(r, 20));
    const forceBtn = banner.querySelector('[data-app-update-confirm-force]');
    assert.ok(forceBtn, 'inline force confirm button exists');
    forceBtn.click();
    await new Promise(r => setTimeout(r, 20));

    assert.equal(relaunched, 1);
    assert.equal(windowConfirmCalled, 0);
  } finally {
    app.stop();
  }
});
