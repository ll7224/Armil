import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('cockpit approval polling keeps buttons and rejection drafts stable, including after a failed decision', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://approval-draft-component.invalid/' });
  const originals = new Map(['window', 'document', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, AbortController: dom.window.AbortController });
  const at = '2026-11-22T00:00:00.000Z';
  const item = {
    workItem: { id: 'w', projectId: 'p', title: '核对审批', template: 'session', status: 'running', createdAt: at, updatedAt: at },
    stage: { id: 's', workItemId: 'w', stageKey: 'session', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
    session: { stageId: 's', attempt: 1, state: 'running', permissionMode: 'default', canAccept: false, pendingInputs: [],
      approvals: [{ id: 'write-1', tool: 'Write', detail: 'docs/guide.md', status: 'pending', at }],
      rounds: [{ number: 1, state: 'running', inputs: [{ seq: 1, text: '写文档', at, delivered: true }], steps: [] }] },
  };
  const snapshot = { available: true, project: { id: 'p', name: '偃师' }, agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'default' }], items: [item], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 } };
  const decisions = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) {
      options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.includes('/approvals/')) { decisions.push(JSON.parse(options.body)); return Response.json({ error: '临时失败' }, { status: 503 }); }
    throw new Error(`Unexpected request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://approval-draft-component.invalid', 'fixture'), document.querySelector('#app'), () => {}, () => {}, snapshot);
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const refresh = async () => {
    const deadline = Date.now() + 2500;
    while (app.reading) { if (Date.now() > deadline) throw new Error('cockpit refresh timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
    await app.refresh();
  };
  await app.start(); app.focusTask('w');
  document.querySelector('[data-decision="deny"]').click();
  const message = document.querySelector('[data-approval-message]');
  const allow = document.querySelector('[data-decision="allow"]');
  message.value = '只新增文档，不覆盖已有内容。'; message.focus(); message.setSelectionRange(2, 5);
  await refresh();
  assert.equal(document.querySelector('[data-approval-message]'), message);
  assert.equal(document.querySelector('[data-decision="allow"]'), allow);
  assert.equal(message.value, '只新增文档，不覆盖已有内容。');
  assert.equal(document.activeElement, message);
  assert.deepEqual([message.selectionStart, message.selectionEnd], [2, 5]);

  item.session.approvals.push({ id: 'write-2', tool: 'Write', detail: 'docs/second.md', status: 'pending', at });
  await refresh();
  assert.equal(document.querySelector('[data-approval-card="write-1"] textarea').value, '只新增文档，不覆盖已有内容。');
  assert.equal(document.querySelector('[data-approval-card="write-2"] textarea').value, '');
  assert.deepEqual([document.activeElement.selectionStart, document.activeElement.selectionEnd], [2, 5]);
  document.querySelector('[data-approval-card="write-1"] [data-decision="deny"]').click();
  const deadline = Date.now() + 2500;
  while (!document.querySelector('[data-cockpit-feedback]')?.textContent.includes('临时失败')) {
    if (Date.now() > deadline) throw new Error('decision feedback timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual(decisions, [{ decision: 'deny', message: '只新增文档，不覆盖已有内容。' }]);
  assert.equal(document.querySelector('[data-approval-card="write-1"] textarea').value, '只新增文档，不覆盖已有内容。');
  assert.equal(document.querySelector('[data-approval-card="write-2"] textarea').value, '');
});
