import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('handoff menu preserves the note on retry, reuses its request id and links the new session back to its source', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://handoff-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app; t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const at = '2026-11-21T00:00:00Z';
  const source = { workItem: { id: 'source-item', projectId: 'p', template: 'session', title: '源任务', goal: '完成原目标', status: 'running', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'source-stage', workItemId: 'source-item', stageKey: 'session', attempts: 1, agentId: 'claude', status: 'claimed', updatedAt: at },
    session: { stageId: 'source-stage', attempt: 1, state: 'review', permissionMode: 'dontAsk', pendingInputs: [], approvals: [], canAccept: true,
      handoffReady: { available: true, round: 1 }, rounds: [{ number: 1, state: 'review', inputs: [{ seq: 1, text: '完成原目标', at, delivered: true }], steps: [], conclusion: '源结论' }] } };
  const snapshot = { available: true, project: { id: 'p', name: 'P' }, agents: [
    { id: 'claude', name: 'Claude', engine: 'claude-code' }, { id: 'codex', name: 'Codex', engine: 'codex' }, { id: 'agy', name: 'agy', engine: 'agy' },
  ], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [source] };
  const requests = []; let sentInputs = 0; let target;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url); const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/input')) { sentInputs++; return Response.json({ seq: 2 }); }
    if (path.endsWith('/handoff')) {
      const body = JSON.parse(options.body); requests.push({ path, query: parsed.searchParams.toString(), body });
      if (!target) {
        target = { ...source.workItem, id: 'target-item', title: '接自源任务', requestedAgents: { develop: body.agentId }, permissionMode: 'on-request',
          sessionSource: { requestId: body.requestId, workItemId: source.workItem.id, stageId: source.stage.id, attempt: 1, round: 1, controlVersion: 1, agentId: 'claude', tree: 'tree', commit: 'commit', instruction: body.note } };
        snapshot.items.push({ workItem: target, stage: { ...source.stage, id: 'target-stage', workItemId: target.id, agentId: 'codex' },
          session: { ...source.session, stageId: 'target-stage', permissionMode: 'on-request' } });
        throw new Error('模拟创建成功后响应丢失');
      }
      return Response.json({ created: false, workItem: target });
    }
    throw new Error(`Unexpected handoff component request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app'); app = new CockpitApp(new CoreClient('http://handoff-component.invalid', 'component-test'), root, () => {}, () => {}, snapshot);
  await app.start(); app.focusTask(source.workItem.id);
  const until = async check => { const end = Date.now() + 2500; while (!check()) { if (Date.now() > end) throw new Error('Handoff DOM timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
  // 另开会话（CK-09）收进交接菜单底部；补充说明取输入框里的内容
  await until(() => root.querySelector('[data-session-switch] summary'));
  root.querySelector('[data-session-switch] summary').click();
  await until(() => root.querySelector('[data-session-handoff-agent="codex"]')?.disabled === false);
  assert.equal(root.querySelector('[data-session-handoff-agent="claude"]'), null);
  assert.ok(root.querySelector('[data-session-handoff-agent="agy"]'));
  const editor = root.querySelector('[data-composer-editor="session"]');
  editor.textContent = '请独立复核'; editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-session-handoff-agent="codex"]').click();
  await until(() => requests.length === 1 && root.querySelector('[data-session-handoff-agent="codex"]')?.disabled === false);
  assert.equal(sentInputs, 0, 'the note is not sent to the source session');
  assert.equal(requests[0].body.note, '请独立复核'); assert.equal(requests[0].body.round, 1); assert.equal(requests[0].query, 'attempt=1');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '请独立复核', 'a failed handoff keeps the note in the composer');
  root.querySelector('[data-session-handoff-agent="codex"]').click();
  await until(() => root.querySelector('[data-session-source]'));
  assert.equal(requests[1].body.requestId, requests[0].body.requestId);
  assert.match(root.querySelector('[data-session-source]').textContent, /来自 #SOURCE/);
  assert.match(root.querySelector('.session-origin').textContent, /第 1 轮/);
  root.querySelector('[data-session-source]').click();
  assert.match(root.querySelector('h1').textContent, /源任务/);
  assert.equal(root.querySelector('[name="input"]').value, '', 'the note became the handoff instruction and left the source draft');
  source.session.state = 'running'; source.session.handoffReady = { available: false, reason: '请等当前轮结束' };
  await app.refresh();
  root.querySelector('[data-session-switch] summary').click();
  assert.equal(root.querySelector('[data-session-handoff-agent="codex"]').disabled, true);
  assert.match(root.querySelector('[data-session-switch]').textContent, /请等当前轮结束/);
});
