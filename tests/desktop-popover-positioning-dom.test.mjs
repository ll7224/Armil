import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

async function until(predicate, timeout = 3000, label = 'condition') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function setupDom(t, { withResizeObserver = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://popover-pos.invalid/',
  });
  if (typeof dom.window.HTMLDialogElement !== 'undefined') {
    dom.window.HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
    dom.window.HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  }
  const resizeObservers = [];
  if (withResizeObserver) {
    class MockResizeObserver {
      constructor(cb) {
        this.cb = cb;
        this.targets = new Set();
        resizeObservers.push(this);
      }
      observe(el) { this.targets.add(el); }
      unobserve(el) { this.targets.delete(el); }
      disconnect() { this.targets.clear(); }
      trigger(el) {
        if (!el || this.targets.has(el)) this.cb([], this);
      }
    }
    dom.window.ResizeObserver = MockResizeObserver;
  }
  const keys = [
    'window', 'document', 'Element', 'Node', 'Range', 'Selection',
    'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
    'HTMLFormElement', 'HTMLButtonElement', 'HTMLDialogElement',
    'FormData', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent',
    'getComputedStyle', 'ResizeObserver', 'localStorage', 'AbortController', 'AbortSignal', 'fetch',
  ];
  const originals = new Map(keys.map(key => [key, globalThis[key]]));
  for (const key of keys) {
    if (key === 'fetch') continue;
    if (dom.window[key] !== undefined) globalThis[key] = dom.window[key];
    else if (key === 'PointerEvent') globalThis[key] = dom.window.MouseEvent;
    else if (key === 'ResizeObserver' && !withResizeObserver) globalThis[key] = undefined;
  }
  t.after(() => {
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });
  return { dom, resizeObservers };
}

function makeItem() {
  const now = new Date().toISOString();
  return {
    workItem: {
      id: 'wi-pop-1',
      projectId: 'p1',
      title: '浮层定位回归测试',
      goal: '浮层定位回归测试',
      template: 'session',
      status: 'running',
      currentStage: 'develop',
      requestedAgents: { develop: 'local-codex' },
      createdAt: now,
      updatedAt: now,
    },
    stage: {
      id: 'st-pop-1',
      workItemId: 'wi-pop-1',
      stage: 'develop',
      status: 'claimed',
      agentId: 'local-codex',
      attempts: 1,
      updatedAt: now,
    },
    session: {
      state: 'waiting',
      worktree: '/tmp/wt-pop-1',
      branch: 'main',
      permissionMode: 'auto',
      rounds: [],
      pendingInputs: [],
      approvals: [],
      canAccept: true,
      interventions: { total: 0, byCategory: {} },
      model: {
        engine: 'codex',
        requested: 'gpt-5.4',
        runtime: 'gpt-5.4',
        switchable: true,
        options: [
          {
            value: 'gpt-5.4',
            label: 'GPT-5.4',
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'medium',
            supportedServiceTiers: [
              { id: 'fast', label: 'Fast', description: '更快' },
              { id: 'ultrafast', label: 'Ultrafast', description: '极速' },
            ],
            defaultServiceTier: 'default',
          },
        ],
      },
      effort: {
        engine: 'codex',
        requested: 'high',
        runtime: 'high',
        switchable: true,
        supported: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
      },
      serviceTier: {
        engine: 'codex',
        requested: 'fast',
        runtime: 'fast',
        switchable: true,
        supported: [
          { id: 'fast', label: 'Fast', description: '更快' },
          { id: 'ultrafast', label: 'Ultrafast', description: '极速' },
        ],
        defaultServiceTier: 'default',
        state: 'active',
      },
      collaboration: {
        policy: 'auto',
        envReady: true,
        activeChainUsed: 0,
        activeChainLimit: 6,
        delegations: [],
      },
    },
  };
}

function makeSnapshot(item) {
  return {
    available: true,
    project: { id: 'p1', name: 'Armil', workspaceDir: '/tmp/armil', path: '/tmp/armil', isGitRepo: true, currentBranch: 'main', branches: ['main'] },
    projects: [
      { id: 'p1', name: 'Armil', workspaceDir: '/tmp/armil', path: '/tmp/armil', isGitRepo: true, currentBranch: 'main', branches: ['main'] },
      { id: 'p2', name: 'Demo', workspaceDir: '/tmp/demo', path: '/tmp/demo', isGitRepo: true, currentBranch: 'main', branches: ['main'] },
    ],
    agents: [
      {
        id: 'local-codex',
        name: 'Codex',
        engine: 'codex',
        permissionMode: 'auto',
        models: item.session.model.options,
      },
      {
        id: 'local-claude',
        name: 'Claude',
        engine: 'claude-code',
        permissionMode: 'auto',
        models: [{ value: 'sonnet', label: 'Sonnet', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
      },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [],
    items: [item],
  };
}

async function mountApp(t, dom, snapshot, item) {
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const pathname = parsed.pathname;
    if (pathname === '/api/v1/events' || pathname.includes('/stream')) {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (pathname === '/api/v1/cockpit') return Response.json(snapshot);
    if (pathname.startsWith('/api/v1/cockpit/sessions/')) return Response.json(item);
    if (pathname.includes('/slash-catalog')) {
      return Response.json({ engine: 'codex', catalogVersion: 'v1', skills: [], commands: [{ name: 'goal', description: '目标' }] });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const app = new CockpitApp(
    new CoreClient('http://popover-pos.invalid', 'tok'),
    root,
    () => {},
    () => {},
    snapshot,
    { available: false, open: async () => {} },
    undefined,
    { pollIntervalMs: 60_000, minRetryMs: 60_000, maxRetryMs: 60_000 },
  );
  t.after(() => app.stop());
  await app.start();
  return { app, root };
}

test('CSS invariant: outer panes hosting fixed popovers must not set layout/paint containment, while scroll containers retain it', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'desktop/src/cockpit.css'), 'utf8');
  const blocks = [...css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map(m => ({
    selector: m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim().replace(/\s+/g, ' '),
    body: m[2],
  }));

  const forbiddenLayoutContain = ['.session-chat-pane', '.session-workbench-pane', '.cockpit-nav', '.session-head'];
  for (const sel of forbiddenLayoutContain) {
    const matched = blocks.filter(b => b.selector.split(',').map(s => s.trim()).includes(sel));
    assert.ok(matched.length > 0, `expected rule for ${sel}`);
    for (const block of matched) {
      const containMatch = block.body.match(/\bcontain\s*:\s*([^;]+)/i);
      if (containMatch) {
        assert.doesNotMatch(
          containMatch[1],
          /\b(layout|paint|strict|content)\b/i,
          `${sel} must NOT set layout/paint/strict/content containment (creates a position:fixed containing block trap)`,
        );
      }
    }
  }

  // Verify layout containment was preserved on scroll/list containers that never host fixed composer popovers
  for (const sel of ['.session-log-shell', '.wb-tree-body', '.session-round', '.session-tool']) {
    const matched = blocks.filter(b => b.selector.split(',').map(s => s.trim()).includes(sel));
    assert.ok(
      matched.some(b => /\bcontain\s*:[^;]*\blayout\b/i.test(b.body)),
      `${sel} should retain layout containment for scroll/stream perf`,
    );
  }
});

test('popover-position helper compensates when an ancestor creates a fixed containing block and is a no-op otherwise', async t => {
  const { dom } = setupDom(t);
  const { findFixedContainingBlockBox, applyFixedViewportCoords } = await import('../desktop/src/ui/popover-position.ts');

  const pane = dom.window.document.createElement('div');
  const pop = dom.window.document.createElement('div');
  pane.appendChild(pop);
  dom.window.document.body.appendChild(pane);

  // Clean ancestor (contain: style only) -> null containing block, direct viewport coords
  pane.style.contain = 'style';
  pane.getBoundingClientRect = () => ({ left: 360, top: 40, right: 1280, bottom: 820, width: 920, height: 780 });
  assert.equal(findFixedContainingBlockBox(pop), null);
  applyFixedViewportCoords(pop, { left: 388, top: 588, bottom: 65 }, { width: 1280, height: 820 });
  assert.equal(pop.style.left, '388px');
  assert.equal(pop.style.top, '588px');
  assert.equal(pop.style.bottom, '65px');

  // Ancestor with contain: layout style -> offsets left/top/bottom relative to pane padding box
  pane.style.contain = 'layout style';
  Object.defineProperty(pane, 'clientLeft', { value: 2, configurable: true });
  Object.defineProperty(pane, 'clientTop', { value: 1, configurable: true });
  Object.defineProperty(pane, 'clientWidth', { value: 916, configurable: true });
  Object.defineProperty(pane, 'clientHeight', { value: 778, configurable: true });
  const cb = findFixedContainingBlockBox(pop);
  assert.deepEqual(cb, { left: 362, top: 41, right: 1278, bottom: 819, width: 916, height: 778 });
  applyFixedViewportCoords(pop, { left: 388, top: 588, bottom: 65 }, { width: 1280, height: 820 });
  assert.equal(pop.style.left, '26px', '388 - 362 = 26px');
  assert.equal(pop.style.top, '547px', '588 - 41 = 547px');
  assert.equal(pop.style.bottom, '64px', '65 - (820 - 819) = 64px');

  // Transform ancestor also detected
  pane.style.contain = '';
  pane.style.transform = 'translateX(0px)';
  assert.notEqual(findFixedContainingBlockBox(pop), null);

  // container-type: inline-size (used by .cockpit-composer):
  // - Modern CSS Containment Level 3 engines (containerTypeTrapsFixed=false) do NOT trap fixed -> must NOT subtract!
  // - Legacy engines (containerTypeTrapsFixed=true) DO trap fixed -> must detect & compensate!
  pane.style.transform = '';
  pane.style.setProperty('container-type', 'inline-size');
  assert.equal(findFixedContainingBlockBox(pop, { containerTypeTrapsFixed: false }), null, 'modern engine must not treat container-type:inline-size as a fixed CB');
  const legacyCb = findFixedContainingBlockBox(pop, { containerTypeTrapsFixed: true });
  assert.deepEqual(legacyCb, { left: 362, top: 41, right: 1278, bottom: 819, width: 916, height: 778 });
  applyFixedViewportCoords(pop, { left: 388, top: 588 }, { width: 1280, height: 820 }, { containerTypeTrapsFixed: true });
  assert.equal(pop.style.left, '26px', 'legacy engine container-type CB compensates viewport left');
  assert.equal(pop.style.top, '547px', 'legacy engine container-type CB compensates viewport top');

  // Ancestor walk reaches document.body and document.documentElement
  pane.style.removeProperty('container-type');
  dom.window.document.body.style.transform = 'translateX(0px)';
  dom.window.document.body.getBoundingClientRect = () => ({ left: 50, top: 20, right: 1250, bottom: 800, width: 1200, height: 780 });
  const bodyCb = findFixedContainingBlockBox(pop, { containerTypeTrapsFixed: false });
  assert.deepEqual(bodyCb, { left: 50, top: 20, right: 1250, bottom: 800, width: 1200, height: 780 }, 'detects transform on document.body');
  dom.window.document.body.style.transform = '';
  dom.window.document.documentElement.style.contain = 'layout';
  dom.window.document.documentElement.getBoundingClientRect = () => ({ left: 10, top: 10, right: 1280, bottom: 820, width: 1270, height: 810 });
  assert.equal(findFixedContainingBlockBox(pop, { containerTypeTrapsFixed: false }), null, 'contain on html propagates to viewport and does not offset fixed');
  dom.window.document.documentElement.style.contain = '';
  dom.window.document.documentElement.style.transform = 'translateY(0px)';
  const htmlCb = findFixedContainingBlockBox(pop, { containerTypeTrapsFixed: false });
  assert.deepEqual(htmlCb, { left: 10, top: 10, right: 1280, bottom: 820, width: 1270, height: 810 }, 'detects transform on documentElement');
});

test('CockpitApp popovers: containing-block defense, short-vh flip below, narrow-pane model clamping, nav drag & ResizeObserver tracking', async t => {
  const { dom, resizeObservers } = setupDom(t, { withResizeObserver: true });
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true });
  Object.defineProperty(dom.window, 'innerHeight', { value: 820, configurable: true });

  const item = makeItem();
  const snapshot = makeSnapshot(item);
  const { root } = await mountApp(t, dom, snapshot, item);

  // 1. Short viewport height: project picker flips cleanly below trigger instead of overlapping it
  await until(() => Boolean(root.querySelector('[data-project-pick-toggle]')), 3000, 'project picker toggle');
  Object.defineProperty(dom.window, 'innerHeight', { value: 460, configurable: true });
  root.querySelector('[data-project-pick-toggle]').click();
  await until(() => root.querySelector('[data-project-popover]')?.hidden === false, 3000, 'project popover open');
  const projToggle = root.querySelector('[data-project-pick-toggle]');
  projToggle.getBoundingClientRect = () => ({ left: 682, top: 146, right: 756, bottom: 174, width: 74, height: 28 });
  const projPop = root.querySelector('[data-project-popover]');
  Object.defineProperty(projPop, 'offsetWidth', { value: 240, configurable: true });
  Object.defineProperty(projPop, 'offsetHeight', { value: 161, configurable: true });
  // Resize also repositions project popover (previously missing from window resize listener!)
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(projPop.style.left, '682px');
  assert.equal(projPop.style.top, '182px', 'project popover flips 8px below trigger (174 + 8) when above space is insufficient');
  assert.equal(projPop.style.transformOrigin, 'top left');

  // Scroll also repositions project popover (previously missing from scroll listener!)
  projToggle.getBoundingClientRect = () => ({ left: 682, top: 200, right: 756, bottom: 228, width: 74, height: 28 });
  root.querySelector('.cockpit-new').dispatchEvent(new dom.window.Event('scroll'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(projPop.style.top, '31px', 'project popover flips back above when scroll gives enough top room (200 - 161 - 8)');

  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  Object.defineProperty(dom.window, 'innerHeight', { value: 820, configurable: true });

  // 2. Switch to session view and verify defense-in-depth containing-block compensation across session popovers
  root.querySelector('[data-session="wi-pop-1"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="session"]')), 3000, 'session view');

  const pane = root.querySelector('.session-chat-pane');
  const composer = root.querySelector('.cockpit-composer-reply');
  let composerRect = { left: 388, top: 690, right: 1252, bottom: 804, width: 864, height: 114 };
  composer.getBoundingClientRect = () => composerRect;

  // Simulate an ancestor unexpectedly introducing contain: layout style -> fallback offset still keeps exact screen coords
  pane.style.contain = 'layout style';
  pane.getBoundingClientRect = () => ({ left: 360, top: 40, right: 1280, bottom: 820, width: 920, height: 780 });

  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'session add popover open');
  const addPop = root.querySelector('[data-composer-add-popover="session"]');
  Object.defineProperty(addPop, 'scrollHeight', { value: 96, configurable: true });
  Object.defineProperty(addPop, 'offsetHeight', { value: 96, configurable: true });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(addPop.style.left, '28px', 'viewport 388 minus containing block left 360 = 28px (zero screen drift)');
  assert.equal(addPop.style.top, '546px', 'viewport (690 - 96 - 8 = 586) minus containing block top 40 = 546px');

  // Remove simulated trap and verify ResizeObserver repositions composer-add popover when composer grows!
  pane.style.contain = 'style';
  composerRect = { left: 338, top: 600, right: 1218, bottom: 804, width: 880, height: 204 };
  for (const ro of resizeObservers) ro.trigger(composer);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(addPop.style.left, '338px', 'ResizeObserver tracks composer horizontal shift');
  assert.equal(addPop.style.top, '496px', 'ResizeObserver tracks composer upward growth (600 - 96 - 8)');
  assert.equal(addPop.style.width, '880px');

  // Verify scrolling inside the popover itself does NOT break or shift it, while outer scroll repositions it
  composerRect = { left: 350, top: 620, right: 1230, bottom: 804, width: 880, height: 184 };
  addPop.dispatchEvent(new dom.window.Event('scroll'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(addPop.style.left, '338px', 'scroll inside popover does not trigger unnecessary reposition');
  root.querySelector('[data-session-log]').dispatchEvent(new dom.window.Event('scroll'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(addPop.style.left, '350px', 'outer scroll repositions composerAddPopover');

  // 3. Narrow chat pane (340px wide): model-effort popover clamps maxWidth and shifts right so left edge stays inside pane
  pane.getBoundingClientRect = () => ({ left: 360, top: 0, right: 700, bottom: 820, width: 340, height: 820 });
  root.querySelector('[data-model-toggle="session"]').click();
  await until(() => root.querySelector('[data-me-popover="session"]')?.hidden === false, 3000, 'model-effort popover open');
  const mePop = root.querySelector('[data-me-popover="session"]');
  mePop.getBoundingClientRect = () => ({ left: 340, top: 400, right: 664, bottom: 750, width: 324, height: 350 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(mePop.style.maxWidth, '324px', 'model-effort maxWidth clamped to pane width - 16');
  assert.equal(mePop.style.right, '-28px', 'shifted right by 28px so left edge moves from 340 to pane.left + 8 (368)');

  // 4. Session header popovers (.session-ov-popover & .session-more-menu) clamp height & horizontal bounds inside short/narrow chat pane
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  Object.defineProperty(dom.window, 'innerHeight', { value: 360, configurable: true });
  pane.getBoundingClientRect = () => ({ left: 360, top: 40, right: 700, bottom: 360, width: 340, height: 320 });

  root.querySelector('[data-session-more-toggle]').click();
  await until(() => root.querySelector('[data-session-more-menu]')?.hidden === false, 3000, 'session more menu open');
  const moreMenu = root.querySelector('[data-session-more-menu]');
  moreMenu.getBoundingClientRect = () => ({ left: 350, top: 92, right: 606, bottom: 390, width: 256, height: 298 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(moreMenu.style.maxHeight, '256px', 'more menu maxHeight clamped to pane.bottom(360) - top(92) - 12 = 256px');
  assert.equal(moreMenu.style.maxWidth, '324px', 'more menu maxWidth clamped to pane width - 16');
  assert.equal(moreMenu.style.right, '-18px', 'more menu shifted right by 18px so left edge moves from 350 to pane.left + 8 (368)');

  const ovToggle = root.querySelector('[data-session-overview-toggle]');
  if (ovToggle) {
    ovToggle.click();
    await until(() => root.querySelector('[data-session-overview-popover]')?.hidden === false, 3000, 'session overview popover open');
    const ovPop = root.querySelector('[data-session-overview-popover]');
    ovPop.getBoundingClientRect = () => ({ left: 368, top: 96, right: 692, bottom: 420, width: 324, height: 324 });
    dom.window.dispatchEvent(new dom.window.Event('resize'));
    await new Promise(r => setTimeout(r, 30));
    assert.equal(ovPop.style.maxHeight, '252px', 'overview popover maxHeight clamped to pane.bottom(360) - top(96) - 12 = 252px');
    assert.equal(ovPop.style.maxWidth, '324px');
  }
});
