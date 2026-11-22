import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('diff drawer separates a round from totals, selects files, renders code safely and closes with Escape', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://diff-component.invalid/' });
  const original = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app;
  t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of original) globalThis[key] = value; });
  const at = '2026-11-21T00:00:00Z';
  const files = [{ status: 'M', path: 'README.md', additions: 1, deletions: 1 }, { status: 'A', path: 'odd\t名字.txt', additions: 1, deletions: 0 }];
  const stage = { id: 's', workItemId: 'w', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at };
  const snapshot = { available: true, project: { id: 'p', name: 'P' }, agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [
    { workItem: { id: 'w', title: '只读验收', template: 'session', status: 'running', createdAt: at, updatedAt: at }, stage, session: { stageId: 's', attempt: 1, state: 'review', permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [], changes: { files: 2, additions: 2, deletions: 1 }, rounds: [
      { number: 1, state: 'review', inputs: [{ seq: 1, text: '修改并验证', at, delivered: true }], steps: [], conclusion: '完成', diff: { attempt: 1, index: 1, files: 2, additions: 2, deletions: 1 } },
    ] } },
  ] };
  const requests = [];
  let deferNext = false; let release; let failNext = false;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url); const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/diffs')) {
      requests.push(parsed); const round = Number(parsed.searchParams.get('round') ?? 0); const selectedFile = parsed.searchParams.get('file') ?? files[0].path;
      if (deferNext) { deferNext = false; await new Promise(resolve => { release = resolve; }); }
      if (failNext) { failNext = false; return Response.json({ error: 'fixture diff unavailable' }, { status: 409 }); }
      return Response.json({ rounds: [], current: { attempt: 1, round, scope: round ? 'round' : 'total', base: 'base', head: 'head', tree: 'tree', files, selectedFile, stat: '', recordedAt: at,
        patch: selectedFile === files[0].path ? '@@ -1 +1 @@\n-old\n+<img src=x onerror="alert(1)">\n' : '@@ -0,0 +1 @@\n+第二个文件\n' } });
    }
    throw new Error(`Unexpected diff component request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(new CoreClient('http://diff-component.invalid', 'component-test'), root, () => {}, () => {}, snapshot);
  await app.start(); app.focusTask('w');
  const until = async check => { const end = Date.now() + 2500; while (!check()) { if (Date.now() > end) throw new Error('Diff DOM state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
  await until(() => !root.querySelector('[data-session-diff-open]').disabled);
  assert.match(root.querySelector('[data-session-diff-open]').textContent, /改动.*\+2.*−1/);
  const roundLink = root.querySelector('[data-session-diff-round="1"]');
  assert.ok(roundLink);
  roundLink.click();
  await until(() => requests.length === 1 && !root.querySelector('[data-session-diff]').hidden && !root.querySelector('[data-session-diff-file="1"]').disabled);
  assert.equal(requests[0].searchParams.get('round'), '1');
  assert.match(root.querySelector('[data-session-diff]').textContent, /第 1 轮/);
  assert.equal(root.querySelector('[data-session-diff] img'), null);
  assert.match(root.querySelector('.session-diff-patch').textContent, /<img src=x/);
  assert.ok(root.querySelector('.session-diff-patch .hljs-addition'));
  root.querySelector('[data-session-diff-file="1"]').click();
  await until(() => root.querySelector('.session-diff-patch').textContent.includes('第二个文件'));
  assert.equal(requests[1].searchParams.get('file'), files[1].path);
  assert.equal(requests[1].searchParams.get('round'), '1');
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(root.querySelector('[data-session-diff]').hidden, true);
  root.querySelector('[data-session-diff-open]').click();
  await until(() => requests.length === 3 && !root.querySelector('[data-session-diff]').hidden);
  assert.equal(requests[2].searchParams.has('round'), false);
  assert.match(root.querySelector('[data-session-diff]').textContent, /起点至当前/);
  await until(() => !root.querySelector('[data-session-diff-open]').disabled);
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  deferNext = true; root.querySelector('[data-session-diff-open]').click();
  await until(() => requests.length === 4);
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  release(); await until(() => !root.querySelector('[data-session-diff-open]').disabled);
  assert.equal(root.querySelector('[data-session-diff]').hidden, true, 'a late response cannot reopen a drawer closed with Escape');
  failNext = true; root.querySelector('[data-session-diff-open]').click();
  await until(() => root.querySelector('[data-session-diff]').textContent.includes('读取改动失败'));
  assert.match(root.querySelector('[data-session-diff]').textContent, /fixture diff unavailable/);
});
