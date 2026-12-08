import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { CockpitApp, sessionLogKey } from '../desktop/src/ui/cockpit.ts';
import { goalDockBarHtml } from '../desktop/src/ui/goal-bar.ts';
import { EnginesAccountsController } from '../desktop/src/ui/engines-accounts-controller.ts';
import { parseTaskLink, listenTaskLinks } from '../desktop/src/deep-link.ts';

test('P2-7: sessionLogKey detects single-character edits in the middle of long text/output', () => {
  const prefix = 'A'.repeat(200);
  const suffix = 'Z'.repeat(200);
  const roundA = [{
    number: 1,
    state: 'review',
    inputs: [{ seq: 1, text: 'hi', at: '2026-12-07T00:00:00Z', delivered: true }],
    steps: [{ kind: 'command', id: 's1', name: 'bash', status: 'ok', output: `${prefix}1${suffix}` }],
    conclusion: `${prefix}X${suffix}`,
  }];
  const roundB = [{
    ...roundA[0],
    steps: [{ ...roundA[0].steps[0], output: `${prefix}2${suffix}` }],
  }];
  const roundC = [{
    ...roundA[0],
    conclusion: `${prefix}Y${suffix}`,
  }];

  const keyA = sessionLogKey(roundA, [], new Set());
  const keyB = sessionLogKey(roundB, [], new Set());
  const keyC = sessionLogKey(roundC, [], new Set());
  assert.notEqual(keyA, keyB, 'same-length middle edit in step output must change DOM key');
  assert.notEqual(keyA, keyC, 'same-length middle edit in conclusion must change DOM key');
});

test('P2-12: attachmentPreviews LRU revokes evicted object URLs and showImage ignores stale async responses', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"><dialog data-attachment-viewer></dialog></div>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  const revoked = [];
  let blobCounter = 0;
  URL.createObjectURL = () => `blob:test-${++blobCounter}`;
  URL.revokeObjectURL = url => { revoked.push(url); };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;

  try {
    const resolvers = new Map();
    const app = Object.assign(Object.create(CockpitApp.prototype), {
      root: dom.window.document.getElementById('root'),
      lifetime: new AbortController(),
      attachmentPreviews: new Map(),
      imageViewerSeq: 0,
      client: {
        attachmentBlob(id) {
          return new Promise(resolve => {
            if (id === 'slow-a' || id === 'fast-b') {
              resolvers.set(id, () => resolve({ id }));
            } else {
              resolve({ id });
            }
          });
        },
      },
    });

    // 1) Race guard: open slow-a then fast-b; fast-b resolves first, slow-a resolves later -> must keep fast-b
    app.openAttachment('slow-a', 'A.png');
    app.openAttachment('fast-b', 'B.png');
    resolvers.get('fast-b')();
    await new Promise(r => setTimeout(r, 10));
    const urlB = app.root.querySelector('dialog img').getAttribute('src');
    assert.ok(urlB && urlB.startsWith('blob:test-'));

    resolvers.get('slow-a')();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(app.root.querySelector('dialog img').getAttribute('src'), urlB, 'late slow-a response must not overwrite fast-b');

    // 2) LRU cap (32): loading 35 unique ids revokes evicted object URLs
    for (let i = 0; i < 35; i++) {
      await app.attachmentPreview(`img-${i}`);
    }
    await new Promise(r => setTimeout(r, 10));
    assert.equal(app.attachmentPreviews.size, 32, 'attachmentPreviews must be capped at 32 entries');
    assert.ok(revoked.length >= 5, `evicted previews must be revoked via URL.revokeObjectURL (revoked=${revoked.length})`);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
  }
});

test('P2-13 frontend: goalDockBarHtml disables Pause button when stage is offline/interrupted (canPause=false)', () => {
  const goal = {
    objective: 'Finish migration',
    status: 'active',
    startedAt: '2026-12-07T00:00:00Z',
    updatedAt: '2026-12-07T00:00:00Z',
    capabilities: { canPauseResume: true, canEditBudget: true, stateSync: 'native' },
  };
  const onlineHtml = goalDockBarHtml({ goal, engine: 'codex', permissionMode: 'auto', expanded: false, canPause: true });
  const offlineHtml = goalDockBarHtml({ goal, engine: 'codex', permissionMode: 'auto', expanded: false, canPause: false });
  assert.doesNotMatch(onlineHtml, /data-goal-pause[^>]*disabled/);
  assert.match(offlineHtml, /data-goal-pause[^>]*disabled/);
});

test('P2-15: EnginesAccountsController guards stale load() responses and retries transient login poll errors', async () => {
  const dom = new JSDOM('<!doctype html><div id="host"></div>');
  const host = dom.window.document.getElementById('host');
  const loadResolvers = [];
  let pollAttempt = 0;
  let mutatedCount = 0;

  const client = {
    cockpitEngines() {
      return new Promise(resolve => loadResolvers.push(resolve));
    },
    getCockpitLogin(loginId) {
      pollAttempt++;
      if (pollAttempt <= 2) return Promise.reject(new Error('transient network blip'));
      return Promise.resolve({ login: { loginId, engine: 'codex', status: 'succeeded' } });
    },
    cancelCockpitLogin: async () => {},
  };

  const ctrl = new EnginesAccountsController({
    host: () => host,
    client,
    opener: {},
    isOnline: () => true,
    onMutated: () => { mutatedCount++; },
    onBack: () => {},
  });

  const makeEngine = engine => ({
    engine,
    installed: true,
    ready: true,
    candidates: [],
    poolSummary: { ready: 1, total: 1 },
    rotation: { enabled: false, strategy: 'round_robin', preemptThresholdPercent: 90, cooldownMinutes: 30 },
    accounts: [],
  });

  // 1) Overlapping load(): second finishes before first -> first stale response must NOT overwrite
  const p1 = ctrl.load();
  const p2 = ctrl.load();
  loadResolvers[1]({ engines: [makeEngine('codex')] });
  await p2;
  loadResolvers[0]({ engines: [makeEngine('claude-code')] });
  await p1;
  assert.deepEqual(ctrl.engines.map(e => e.engine), ['codex'], 'stale load() must not overwrite newer load()');

  // 2) Login poll retries transient errors instead of stopping immediately, and honors terminal monotonicity
  ctrl.modal = { kind: 'add-account', engine: 'codex', login: { loginId: 'lg-1', engine: 'codex', status: 'waiting_browser' } };
  const token = ++ctrl.loginPollToken;
  await ctrl.pollLogin('lg-1', token); // fail 1 -> schedules retry
  assert.equal(ctrl.loginPollFailures, 1);
  assert.ok(ctrl.loginPollTimer, 'transient error #1 should schedule retry timer');
  clearTimeout(ctrl.loginPollTimer);
  await ctrl.pollLogin('lg-1', token); // fail 2 -> schedules retry
  assert.equal(ctrl.loginPollFailures, 2);
  clearTimeout(ctrl.loginPollTimer);
  const finalPoll = ctrl.pollLogin('lg-1', token); // attempt 3 -> succeeded, triggers load()
  await new Promise(r => setTimeout(r, 10));
  loadResolvers.at(-1)({ engines: [makeEngine('codex')] });
  await finalPoll;
  assert.equal(ctrl.modal.login.status, 'succeeded');
  assert.equal(mutatedCount, 1);
  ctrl.destroy();
});

test('P2-16a: parseTaskLink and listenTaskLinks survive malformed percent-encoded URIs', async () => {
  assert.equal(parseTaskLink('agent-os://task/%E0%A4%A'), undefined);
  assert.equal(parseTaskLink('agent-os://task/valid-123'), 'valid-123');

  const received = [];
  await listenTaskLinks(id => received.push(id), {
    available: () => true,
    onOpenUrl: async () => {},
    getCurrent: async () => ['agent-os://task/%E0%A4%A', 'agent-os://task/task-42'],
    listenNotificationActions: async () => {},
    getCurrentWindow: () => ({ show: async () => {}, setFocus: async () => {} }),
  });
  assert.deepEqual(received, ['task-42']);
});
