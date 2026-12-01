import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('cockpit renders Codex requestUserInput as a neutral question form, keeps drafts across refresh and submits answers', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://question-card.invalid/' });
  const originals = new Map(['window', 'document', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, AbortController: dom.window.AbortController });
  const at = '2026-12-01T00:00:00.000Z';
  const question = {
    id: 'question-2', tool: '向你提问', detail: '目标：改哪个文件？；补充：还有什么要求？', status: 'pending', at,
    questions: [
      { id: 'target', header: '目标', question: '改哪个文件？', options: [{ label: 'README.md', description: '项目说明' }, { label: 'CHANGELOG.md', description: '变更记录' }] },
      { id: 'token', header: '口令', question: '部署口令？', isSecret: true },
    ],
  };
  const item = {
    workItem: { id: 'w', projectId: 'p', title: '提问卡片', template: 'session', status: 'running', createdAt: at, updatedAt: at },
    stage: { id: 's', workItemId: 'w', stageKey: 'session', agentId: 'codex', status: 'claimed', attempts: 1, updatedAt: at },
    session: { stageId: 's', attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false, pendingInputs: [], approvals: [question],
      rounds: [{ number: 1, state: 'running', inputs: [{ seq: 1, text: '结构化提问', at, delivered: true }], steps: [] }] },
  };
  const snapshot = { available: true, project: { id: 'p', name: '偃师' }, agents: [{ id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto' }], items: [item], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 } };
  const decisions = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) {
      options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.includes('/approvals/')) { decisions.push(JSON.parse(options.body)); return Response.json({ seq: 9, approval: { ...question, status: 'allowed' } }, { status: 202 }); }
    throw new Error(`Unexpected request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const { sessionLabel } = await import('../desktop/src/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://question-card.invalid', 'fixture'), document.querySelector('#app'), () => {}, () => {}, snapshot);
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  await app.start(); app.focusTask('w');

  assert.equal(sessionLabel(item), '问你');
  const card = document.querySelector('[data-question-card]');
  assert.ok(card, '提问渲染成表单卡片');
  assert.match(card.querySelector('.watch-approval-title').textContent, /在问你/);
  assert.equal(card.querySelectorAll('[data-question-choice]').length, 2);
  assert.equal(card.querySelector('[data-question="target"] [data-question-other]'), null, '没有 isOther 的选择题不给自己填写');
  assert.equal(card.querySelector('[data-question="token"] [data-question-other]').type, 'password');
  assert.equal(card.querySelector('[data-approval-message]'), null, '提问不需要拒绝说明');

  // 只答一题就提交：在界面里提示，不发请求
  card.querySelector('[data-question-choice][value="CHANGELOG.md"]').checked = true;
  card.querySelector('[data-decision="allow"]').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(decisions.length, 0);
  assert.match(document.querySelector('[data-cockpit-feedback]').textContent, /请回答「口令」/);

  // 轮询重画时保留草稿
  document.querySelector('[data-question="token"] [data-question-other]').value = ' s3cret ';
  item.session.approvals = [{ ...question, at: '2026-12-01T00:00:01.000Z' }];
  while (app.reading) await new Promise(resolve => setTimeout(resolve, 5));
  await app.refresh();
  assert.equal(document.querySelector('[data-question-choice][value="CHANGELOG.md"]').checked, true);
  assert.equal(document.querySelector('[data-question="token"] [data-question-other]').value, ' s3cret ');

  document.querySelector('[data-question-card] [data-decision="allow"]').click();
  const deadline = Date.now() + 2500;
  while (!decisions.length) { if (Date.now() > deadline) throw new Error('answer was not submitted'); await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.deepEqual(decisions, [{ decision: 'allow', answers: { target: ['CHANGELOG.md'], token: [' s3cret '] } }], '口令首尾空白原样提交');
});
