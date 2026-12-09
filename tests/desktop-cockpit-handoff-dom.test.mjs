import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('handoff fork mode preserves model, effort and note on retry, reuses its request id and links back to source', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://handoff-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app; t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const at = '2026-11-21T00:00:00Z';
  const source = {
    workItem: { id: 'source-item', projectId: 'p', template: 'session', title: '源任务', goal: '完成原目标', status: 'running', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'source-stage', workItemId: 'source-item', stageKey: 'session', attempts: 1, agentId: 'claude', status: 'claimed', updatedAt: at },
    session: {
      stageId: 'source-stage', attempt: 1, state: 'review', permissionMode: 'dontAsk', pendingInputs: [], approvals: [], canAccept: true,
      handoffReady: { available: true, round: 1 },
      rounds: [{ number: 1, state: 'review', inputs: [{ seq: 1, text: '完成原目标', at, delivered: true }], steps: [], conclusion: '源结论' }],
    },
  };
  const snapshot = {
    available: true, project: { id: 'p', name: 'P' },
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', defaultModel: 'claude-sonnet-4-6' },
      {
        id: 'codex', name: 'Codex', engine: 'codex', defaultModel: 'gpt-5.3-codex',
        models: [
          { value: 'default', label: '默认 (gpt-5.3-codex)', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
          { value: 'gpt-5.4', label: 'GPT-5.4', source: 'builtin', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        ],
      },
      { id: 'agy', name: 'agy', engine: 'agy', defaultModel: 'gemini-3-pro' },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [source],
  };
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
        target = {
          ...source.workItem, id: 'target-item', title: '接自源任务', requestedAgents: { develop: body.agentId }, permissionMode: 'on-request',
          sessionSource: { requestId: body.requestId, workItemId: source.workItem.id, stageId: source.stage.id, attempt: 1, round: 1, controlVersion: 1, agentId: 'claude', tree: 'tree', commit: 'commit', instruction: body.note },
        };
        snapshot.items.push({
          workItem: target,
          stage: { ...source.stage, id: 'target-stage', workItemId: target.id, agentId: 'codex' },
          session: { ...source.session, stageId: 'target-stage', permissionMode: 'on-request' },
        });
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

  // Open Option B split palette -> switch to 「另开会话」 -> pick Codex + gpt-5.4 + xhigh
  await until(() => root.querySelector('[data-session-switch-toggle]'));
  root.querySelector('[data-session-switch-toggle]').click();
  await until(() => root.querySelector('[data-handoff-mode="fork"]')?.disabled === false);
  root.querySelector('[data-handoff-mode="fork"]').click();
  await until(() => root.querySelector('[data-handoff-mode="fork"]')?.classList.contains('is-active'));
  assert.equal(root.querySelector('[data-handoff-agent="claude"]'), null);
  assert.ok(root.querySelector('[data-handoff-agent="agy"]'));
  root.querySelector('[data-handoff-agent="codex"]').click();
  root.querySelector('[data-handoff-model="gpt-5.4"]').click();
  await until(() => root.querySelector('[data-handoff-model="gpt-5.4"]')?.classList.contains('is-selected'));
  root.querySelector('[data-effort-scope="handoff"][data-effort-pick="xhigh"]').click();

  const editor = root.querySelector('[data-composer-editor="session"]');
  editor.textContent = '请独立复核'; editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-handoff-commit]').click();
  await until(() => requests.length === 1 && root.querySelector('[data-handoff-commit]')?.disabled === false);
  assert.equal(sentInputs, 0, 'the note is not sent to the source session');
  assert.equal(requests[0].body.agentId, 'codex');
  assert.equal(requests[0].body.model, 'gpt-5.4');
  assert.equal(requests[0].body.effort, 'xhigh');
  assert.equal(requests[0].body.note, '请独立复核');
  assert.equal(requests[0].body.round, 1);
  assert.equal(requests[0].query, 'attempt=1');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '请独立复核', 'a failed handoff keeps the note in the composer');

  // Retry directly from the still-open palette: reuses exact same requestId, model, effort and note
  root.querySelector('[data-handoff-commit]').click();
  await until(() => root.querySelector('[data-session-source]'));
  assert.equal(requests[1].body.requestId, requests[0].body.requestId);
  assert.equal(requests[1].body.model, 'gpt-5.4');
  assert.equal(requests[1].body.effort, 'xhigh');
  assert.match(root.querySelector('[data-session-source]').textContent, /来自 #SOURCE/);
  assert.match(root.querySelector('.session-origin').textContent, /第 1 轮/);
  root.querySelector('[data-session-source]').click();
  assert.match(root.querySelector('h1').textContent, /源任务/);
  assert.equal(root.querySelector('[name="input"]').value, '', 'the note became the handoff instruction and left the source draft');

  // Running session disables 「另开会话」 and surfaces the reason inside the palette
  source.session.state = 'running'; source.session.handoffReady = { available: false, reason: '请等当前轮结束' };
  await app.refresh();
  root.querySelector('[data-session-switch-toggle]').click();
  await until(() => root.querySelector('[data-handoff-palette]'));
  assert.equal(root.querySelector('[data-handoff-mode="fork"]').disabled, true);
  assert.match(root.querySelector('[data-handoff-palette]').textContent, /请等当前轮结束/);
});

test('Local-to-Worktree dialog lets user pick target agent model and effort without losing draft note', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://l2w-model.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app; t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const at = '2026-11-21T00:00:00Z';
  const localItem = {
    workItem: { id: 'l2w-item', projectId: 'p', template: 'session', title: '本地会话', goal: '目标', status: 'running', workspaceMode: 'local', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'l2w-stage', workItemId: 'l2w-item', stageKey: 'session', attempts: 1, agentId: 'claude', status: 'claimed', updatedAt: at },
    session: {
      stageId: 'l2w-stage', attempt: 1, state: 'review', permissionMode: 'auto', pendingInputs: [], approvals: [], canAccept: true,
      workspace: { mode: 'local', isGitRepo: true, state: 'mounted' },
      handoffReady: { available: true, round: 1 },
      rounds: [{ number: 1, state: 'review', inputs: [{ seq: 1, text: '目标', at, delivered: true }], steps: [], conclusion: '讨论完毕' }],
    },
  };
  const snapshot = {
    available: true,
    project: { id: 'p', name: 'P', isGitRepo: true },
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', defaultModel: 'claude-sonnet-4-6', models: [{ value: 'default', label: '默认', source: 'default', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' }] },
      {
        id: 'codex', name: 'Codex', engine: 'codex', defaultModel: 'gpt-5.3-codex',
        models: [
          { value: 'default', label: '默认 (gpt-5.3-codex)', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
          { value: 'gpt-5.4', label: 'GPT-5.4', source: 'builtin', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { value: 'o3', label: 'o3', source: 'builtin', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        ],
      },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [localItem],
  };
  const handoffCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/handoff')) {
      const body = JSON.parse(options.body);
      handoffCalls.push(body);
      return Response.json({ created: true, workItem: { ...localItem.workItem, id: 'l2w-child' } }, { status: 201 });
    }
    throw new Error(`Unexpected l2w request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(new CoreClient('http://l2w-model.invalid', 'test-token'), root, () => {}, () => {}, snapshot);
  await app.start(); app.focusTask(localItem.workItem.id);
  const until = async check => { const end = Date.now() + 2500; while (!check()) { if (Date.now() > end) throw new Error('l2w DOM timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };

  await until(() => root.querySelector('[data-session-local-to-worktree]') && !root.querySelector('[data-session-local-to-worktree]').disabled);
  root.querySelector('[data-session-local-to-worktree]').click();
  await until(() => root.querySelector('[data-l2w-model]'));

  const noteInput = root.querySelector('[data-l2w-note]');
  noteInput.value = '用 GPT-5.4 开写';
  noteInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  const agentSelect = root.querySelector('[data-l2w-agent]');
  agentSelect.value = 'codex';
  agentSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.strictEqual(root.querySelector('[data-l2w-note]'), noteInput, 'switching agent patches model row in place without replacing note input');

  const modelSelect = root.querySelector('[data-l2w-model]');
  modelSelect.value = 'gpt-5.4';
  modelSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  const effortSelect = root.querySelector('[data-l2w-effort]');
  assert.ok(effortSelect, 'effort select shown for multi-level model');
  effortSelect.value = 'xhigh';
  effortSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

  root.querySelector('[data-local-to-worktree-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => handoffCalls.length === 1);
  assert.equal(handoffCalls[0].agentId, 'codex');
  assert.equal(handoffCalls[0].model, 'gpt-5.4');
  assert.equal(handoffCalls[0].effort, 'xhigh');
  assert.equal(handoffCalls[0].note, '用 GPT-5.4 开写');
  assert.equal(handoffCalls[0].workspaceMode, 'worktree');
});
