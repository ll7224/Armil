import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { intakeQueueDialogHtml, IntakeQueueSettingsController } from '../desktop/src/ui/intake-queue-settings.ts';

const projects = [
  { id: 'proj-web', name: 'Web App', workspaceDir: '/tmp/web' },
  { id: 'proj-api', name: 'API Core', workspaceDir: '/tmp/api' },
];

const sampleSettings = {
  paused: false,
  maxConcurrentSessions: 2,
  maxConcurrentPerProject: 1,
  defaultWorkspaceMode: 'worktree',
  defaultLifecycleMode: 'full_cycle',
  defaultDeliveryAction: 'commit_branch',
  defaultPlanApprovalPolicy: 'auto_unless_high_risk',
  autoKeepAwake: true,
  updatedAt: '2026-12-21T10:00:00Z',
};

test('intakeQueueDialogHtml renders queue, routes, and webhooks tabs cleanly', () => {
  const baseState = {
    tab: 'queue',
    loading: false,
    busy: false,
    error: '',
    notice: '',
    items: [
      {
        id: 'iq_1',
        status: 'needs_routing',
        priority: 'high',
        title: '来自飞书群的新需求',
        goal: '增加导出按钮',
        source: { channel: 'feishu', requester: 'Alice' },
        createdBy: 'bridge',
        createdAt: '2026-12-21T10:00:00Z',
        updatedAt: '2026-12-21T10:00:00Z',
      },
      {
        id: 'iq_2',
        status: 'completed',
        priority: 'normal',
        title: '夜间单测补齐',
        goal: '补齐边界用例',
        projectId: 'proj-api',
        workItemId: 'wi_99',
        resultSummary: '18/18 通过',
        deliveryReport: {
          summary: '18/18 通过',
          testCommands: [],
          reviewDelegationIds: [],
          branchName: 'armil/nightly-tests',
          readyForAccept: true,
          deliveredAt: '2026-12-21T10:30:00Z',
        },
        createdBy: 'admin',
        createdAt: '2026-12-21T10:05:00Z',
        updatedAt: '2026-12-21T10:30:00Z',
      },
    ],
    counts: { needs_routing: 1, queued: 0, running: 0, awaiting_human: 0, completed: 1, failed: 0, cancelled: 0 },
    settings: sampleSettings,
    routes: [
      { id: 'rr_1', label: '飞书前端群', matchKind: 'channel_group', matchValue: 'oc_123', projectId: 'proj-web', priority: 10, enabled: true, createdAt: '2026-12-21T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z' },
    ],
    webhooks: [
      { id: 'wh_1', label: '飞书回推桥', url: 'https://bridge.example.com/cb', events: ['session.delivered'], enabled: true, hasSecret: true, secretPreview: '••••abcd', createdAt: '2026-12-21T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z' },
    ],
    deliveries: [
      { id: 'whd_1', webhookId: 'wh_1', eventType: 'session.delivered', eventKey: 'k1', status: 'delivered', httpStatus: 200, attempts: 1, createdAt: '2026-12-21T10:30:00Z' },
    ],
    projects,
    canManageAdmin: true,
  };

  const qHtml = intakeQueueDialogHtml(baseState);
  assert.ok(qHtml.includes('data-iq-item="iq_1"'));
  assert.ok(qHtml.includes('data-iq-route-submit="iq_1"'));
  assert.ok(qHtml.includes('data-iq-open-session="wi_99"'));
  assert.ok(qHtml.includes('armil/nightly-tests'));
  assert.ok(qHtml.includes('data-iq-toggle-paused'));

  const rHtml = intakeQueueDialogHtml({ ...baseState, tab: 'routes' });
  assert.ok(rHtml.includes('data-iq-route-form'));
  assert.ok(rHtml.includes('oc_123'));

  const wHtml = intakeQueueDialogHtml({ ...baseState, tab: 'webhooks' });
  assert.ok(wHtml.includes('data-iq-webhook-form'));
  assert.ok(wHtml.includes('••••abcd'));
  assert.ok(wHtml.includes('HTTP 200'));
});

test('IntakeQueueSettingsController loads queue, toggles pause, and jumps to session on click', async () => {
  const dom = new JSDOM('<div id="host"></div>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    let paused = false;
    let openedSession = '';
    let closed = false;
    const client = {
      intakeQueue: async () => ({
        items: [{
          id: 'iq_1', status: 'running', priority: 'normal', title: '运行中任务', goal: 'g',
          projectId: 'proj-web', workItemId: 'wi_open_me', createdBy: 'admin',
          createdAt: '2026-12-21T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z',
        }],
        counts: { needs_routing: 0, queued: 0, running: 1, awaiting_human: 0, completed: 0, failed: 0, cancelled: 0 },
        settings: { ...sampleSettings, paused },
        routes: [],
        webhooks: [],
      }),
      patchIntakeSettings: async patch => {
        paused = Boolean(patch.paused);
        return { settings: { ...sampleSettings, paused } };
      },
    };
    const host = dom.window.document.getElementById('host');
    const ctrl = new IntakeQueueSettingsController({
      container: host,
      client,
      projects: () => projects,
      canManageAdmin: () => true,
      onOpenSession: id => { openedSession = id; },
      onClose: () => { closed = true; },
    });
    await new Promise(r => setTimeout(r, 20));
    assert.ok(host.querySelector('[data-iq-open-session="wi_open_me"]'));

    host.querySelector('[data-iq-toggle-paused]').click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(paused, true);

    host.querySelector('[data-iq-open-session="wi_open_me"]').click();
    assert.equal(openedSession, 'wi_open_me');
    assert.equal(closed, true);
    ctrl.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('IntakeQueueSettingsController requires inline two-step confirmation for cancel and guards out-of-order loadSeq', async () => {
  const dom = new JSDOM('<div id="host"></div>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    let cancelCalls = 0;
    let resolveSlow;
    let loadCount = 0;
    const client = {
      intakeQueue: async () => {
        loadCount += 1;
        if (loadCount === 1) {
          return new Promise(resolve => { resolveSlow = resolve; });
        }
        return {
          items: [{
            id: 'iq_fresh', status: 'running', priority: 'normal', title: '最新任务', goal: 'g',
            projectId: 'proj-web', createdBy: 'admin', createdAt: '2026-12-21T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z',
          }],
          counts: { needs_routing: 0, queued: 0, running: 1, awaiting_human: 0, completed: 0, failed: 0, cancelled: 0 },
          settings: sampleSettings,
          routes: [],
          webhooks: [],
        };
      },
      cancelIntakeItem: async () => {
        cancelCalls += 1;
        return { item: { id: 'iq_fresh', status: 'cancelled' } };
      },
    };
    const host = dom.window.document.getElementById('host');
    const ctrl = new IntakeQueueSettingsController({
      container: host,
      client,
      projects: () => projects,
      canManageAdmin: () => true,
      onOpenSession: () => {},
      onClose: () => {},
    });
    // Trigger second refresh before first slow load resolves
    host.querySelector('[data-iq-refresh]').click();
    await new Promise(r => setTimeout(r, 15));
    assert.ok(host.textContent.includes('最新任务'));

    // Stale first load resolves later and MUST NOT overwrite fresh state
    resolveSlow({
      items: [{
        id: 'iq_stale', status: 'queued', priority: 'normal', title: '过期任务', goal: 'g',
        projectId: 'proj-web', createdBy: 'admin', createdAt: '2026-12-21T09:00:00Z', updatedAt: '2026-12-21T09:00:00Z',
      }],
      counts: { needs_routing: 0, queued: 1, running: 0, awaiting_human: 0, completed: 0, failed: 0, cancelled: 0 },
      settings: sampleSettings,
      routes: [],
      webhooks: [],
    });
    await new Promise(r => setTimeout(r, 15));
    assert.ok(host.textContent.includes('最新任务'));
    assert.ok(!host.textContent.includes('过期任务'));

    // Inline two-step confirm: first click shows confirm button without calling API
    host.querySelector('[data-iq-cancel="iq_fresh"]').click();
    assert.equal(cancelCalls, 0);
    assert.ok(host.querySelector('[data-iq-cancel-confirm="iq_fresh"]'));

    // Second click executes cancel
    host.querySelector('[data-iq-cancel-confirm="iq_fresh"]').click();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(cancelCalls, 1);

    // Enqueue form draft survives background refresh without wiping typed text
    const titleInput = host.querySelector('input[name="title"]');
    const goalInput = host.querySelector('textarea[name="goal"]');
    titleInput.value = '正在输入的标题';
    goalInput.value = '正在输入的详细目标';
    host.querySelector('[data-iq-refresh]').click();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(host.querySelector('input[name="title"]')?.value, '正在输入的标题');
    assert.equal(host.querySelector('textarea[name="goal"]')?.value, '正在输入的详细目标');

    ctrl.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
