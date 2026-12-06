import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { composerButton, handoffDividerText, switchMenu } from '../desktop/src/session-switch.ts';

const at = '2026-11-26T00:00:00Z';
const agents = [{ id: 'claude', name: 'Claude', engine: 'claude-code' }, { id: 'codex', name: 'Codex', engine: 'codex' }, { id: 'agy', name: 'agy', engine: 'agy' }];
const round = (number, agentId, extra = {}) => ({ number, state: 'review', inputs: [{ seq: number, text: `第 ${number} 轮`, at, delivered: true }], steps: [], conclusion: `结论 ${number}`,
  ...(agentId ? { agent: { id: agentId, engine: agents.find(agent => agent.id === agentId).engine } } : {}), ...extra });

test('switch menu describes each agent against the conversation it would join', () => {
  const rounds = [round(1), round(2, 'claude'), round(3, 'codex', { handoff: { fromAgentId: 'claude', toAgentId: 'codex', fromAttempt: 1, at } }), round(4, 'codex')];
  const menu = switchMenu(rounds, agents, 'codex');
  assert.equal(menu.current.detail, '正在做 · 第 3–4 轮', 'the current stretch starts at its own handoff');
  assert.deepEqual(menu.others.map(entry => [entry.agent.id, entry.detail, entry.resumesNative]), [
    ['claude', '第 2 轮做过 · 会接回它原来的会话', true],
    ['agy', '上次没参与', false],
  ]);
  assert.equal(switchMenu([round(1)], agents, 'claude').current.detail, '正在做 · 第 1 轮', 'rounds from before the switch feature count as the current agent');
  assert.equal(switchMenu(rounds, agents, 'codex', true).others[1].detail, '最近几轮没参与', 'an unloaded history never claims the agent never took part');
});

test('the round button picks one action from the session state, composer content and handoff', () => {
  const mode = input => composerButton({ state: 'review', hasContent: false, canInterrupt: true, ...input }).mode;
  assert.equal(mode({}), 'idle');
  assert.equal(mode({ hasContent: true }), 'send');
  assert.equal(mode({ state: 'running' }), 'interrupt');
  assert.equal(mode({ state: 'running', hasContent: true }), 'append', 'typing while it runs appends instead of interrupting (④A)');
  assert.equal(mode({ state: 'running', canInterrupt: false }), 'idle');
  assert.equal(mode({ target: 'Codex' }), 'switch', 'a chosen target needs no text');
  assert.equal(mode({ state: 'running', hasContent: true, queuedTarget: 'Codex' }), 'switch-queued');
  const queued = composerButton({ state: 'running', hasContent: false, canInterrupt: true, queuedTarget: 'Codex' });
  assert.equal(queued.type, 'button'); assert.match(queued.title, /点击取消/);
  assert.equal(composerButton({ state: 'running', hasContent: false, canInterrupt: true }).type, 'button', 'interrupt is never a form submit, so ⌘↩ cannot interrupt');
  assert.match(composerButton({ state: 'running', hasContent: false, canInterrupt: true, target: 'Codex' }).title, /这一轮结束后交接/);
  assert.equal(handoffDividerText({ fromAgentId: 'claude', toAgentId: 'codex', fromAttempt: 1, at, note: '补测试', resumedNative: true }, 3, id => agents.find(agent => agent.id === id).name),
    '⇄ 交接 · Claude → Codex · 第 3 轮起 · 接回它原来的会话 · 你补充：补测试');
});

test('cockpit composer: handoff entry, menu, strip, Esc, round button states and the timeline divider', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://switch-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app; t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const item = { workItem: { id: 'switch-item', projectId: 'p', template: 'session', title: '本会话交接', goal: '目标', status: 'running', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'switch-stage', workItemId: 'switch-item', stageKey: 'session', attempts: 1, agentId: 'claude', status: 'claimed', updatedAt: at },
    session: { stageId: 'switch-stage', attempt: 1, state: 'review', permissionMode: 'default', pendingInputs: [], approvals: [], canAccept: true,
      handoffReady: { available: true, round: 1 }, rounds: [round(1, 'claude')] } };
  const snapshot = { available: true, project: { id: 'p', name: 'P' }, agents, todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [item] };
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url); const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/switch') || path.endsWith('/interrupt') || path.endsWith('/input')) {
      requests.push({ method: options.method, path, query: parsed.searchParams.toString(), body: options.body ? JSON.parse(options.body) : undefined });
      return Response.json(path.endsWith('/switch') ? (options.method === 'DELETE' ? { cancelled: true } : { accepted: true, pending: false }) : { seq: 2 });
    }
    throw new Error(`Unexpected switch component request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(new CoreClient('http://switch-component.invalid', 'component-test'), root, () => {}, () => {}, snapshot);
  await app.start(); app.focusTask(item.workItem.id);
  const until = async check => { const end = Date.now() + 2500; while (!check()) { if (Date.now() > end) throw new Error('Switch DOM timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
  const $ = selector => root.querySelector(selector);
  const primary = () => $('[data-session-primary]');
  const type = text => { const editor = $('[data-composer-editor="session"]'); editor.textContent = text; editor.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };

  await until(() => $('[data-session-switch] summary'));
  assert.match($('[data-session-switch] summary').textContent, /Claude 在做.*⇄ 交接/);
  assert.equal($('[data-session-interrupt]'), null, 'send and interrupt are one round button');
  assert.equal(primary().dataset.mode, 'idle'); assert.equal(primary().disabled, true);
  assert.equal(primary().textContent.trim(), '', 'icon only, no text');
  type('再看一下'); assert.equal(primary().dataset.mode, 'send'); assert.equal(primary().getAttribute('aria-label'), '发送');
  type('');

  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('../desktop/src/cockpit.css', import.meta.url), 'utf8');
  document.head.append(style);
  // JSDOM 没有布局引擎：模拟窄窗下的实际可用区域，并使用产品样式检查裁剪祖先。
  const popup = $('.session-switch-menu');
  let paneRight = 380;
  $('.session-chat-pane').getBoundingClientRect = () => ({ right: paneRight, top: 196 });
  $('[data-session-head]').getBoundingClientRect = () => ({ bottom: 252 });
  popup.getBoundingClientRect = () => ({ left: 64, bottom: 380 });
  $('[data-session-switch] summary').click();
  await until(() => popup.style.maxHeight !== '');
  assert.equal($('[data-session-switch] details').open, true);
  assert.ok(parseFloat(popup.style.maxHeight) > 0 && parseFloat(popup.style.maxHeight) <= 380 - 252);
  assert.ok(parseFloat(popup.style.maxWidth) <= paneRight - 64);
  assert.equal(dom.window.getComputedStyle(popup).overflowY, 'auto');
  paneRight = 340;
  window.dispatchEvent(new dom.window.Event('resize'));
  assert.ok(parseFloat(popup.style.maxWidth) > 0 && parseFloat(popup.style.maxWidth) <= paneRight - 64);
  for (const ancestor of [$('[data-session-switch] details'), $('[data-session-switch]')]) {
    const css = dom.window.getComputedStyle(ancestor);
    assert.ok([css.overflow, css.overflowX, css.overflowY].every(value => !value || value === 'visible'),
      'the opened handoff menu must be able to extend outside the composer chip');
  }
  style.remove();
  assert.match($('.session-switch-menu').textContent, /把这段对话交给…/);
  assert.match($('.session-switch-row.is-current').textContent, /正在做 · 第 1 轮/);
  assert.match($('[data-session-switch-agent="codex"]').textContent, /上次没参与/);
  assert.equal($('[data-session-switch-agent="claude"]'), null);
  assert.match($('.session-switch-fork').textContent, /另开会话交给…（独立核对）/);
  $('[data-session-switch-agent="codex"]').click();
  await until(() => !$('[data-session-switch-strip]').hidden);
  assert.match($('[data-session-switch-strip]').textContent, /交给 Codex 接着做 · 带上这段对话开新会话 · 沿用当前权限档位/);
  assert.match($('[data-session-switch] summary').textContent, /Claude.*→.*Codex.*接手/);
  assert.equal($('[data-composer-editor="session"]').dataset.placeholder, '写给 Codex 的交接要求（可选）');
  assert.equal(primary().dataset.mode, 'switch'); assert.equal(primary().disabled, false, 'a handoff needs no text');
  assert.equal(primary().getAttribute('aria-label'), '交给 Codex');
  assert.equal($('[data-session-compose-controls]').hidden, true, 'the current agent model/permission pickers step aside');

  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => $('[data-session-switch-strip]').hidden);
  assert.equal(primary().dataset.mode, 'idle');
  assert.equal($('[data-session-compose-controls]').hidden, false);

  $('[data-session-switch] summary').click(); $('[data-session-switch-agent="codex"]').click();
  await until(() => primary().dataset.mode === 'switch');
  type('请补上测试');
  assert.equal(primary().dataset.mode, 'switch', 'typing the instruction keeps the handoff armed');
  primary().click();
  await until(() => requests.some(request => request.path.endsWith('/switch')));
  const sent = requests.find(request => request.path.endsWith('/switch'));
  assert.equal(sent.method, 'POST'); assert.equal(sent.query, 'attempt=1');
  assert.equal(sent.body.agentId, 'codex'); assert.equal(sent.body.note, '请补上测试'); assert.match(sent.body.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(requests.some(request => request.path.endsWith('/input')), false, 'the instruction never goes to the current agent');
  await until(() => $('[data-session-switch-strip]').hidden && $('[data-composer-editor="session"]').textContent === '');

  // 一轮在跑：没输入时是打断，有输入时追加；已登记的交接排队，点圆形按钮取消
  item.session.state = 'running';
  item.session.rounds = [round(1, 'claude'), { ...round(2, 'claude'), state: 'running', conclusion: undefined }];
  await app.refresh();
  await until(() => primary().dataset.mode === 'interrupt');
  assert.equal(primary().type, 'button');
  type('顺便看下日志'); assert.equal(primary().dataset.mode, 'append'); assert.equal(primary().type, 'submit');
  type(''); primary().click();
  await until(() => requests.some(request => request.path.endsWith('/interrupt')));
  item.session.pendingSwitch = { requestId: '00000000-0000-4000-8000-000000000001', agentId: 'codex', fromAgentId: 'claude', note: '请补上测试', requestedAt: at };
  await app.refresh();
  await until(() => primary().dataset.mode === 'switch-queued');
  assert.match($('[data-session-switch-strip]').textContent, /这一轮结束后交给 Codex 接着做：请补上测试/);
  assert.match($('[data-session-switch]').textContent, /Claude.*Codex.*这一轮后接手/);
  assert.equal($('[data-session-switch] details'), null, 'no second handoff while one is queued');
  // 这一轮结束了但 worktree 有没做完的 rebase：写明交接为什么暂缓，仍可取消
  item.session.pendingSwitch = { ...item.session.pendingSwitch, blocked: 'worktree 里有没做完的 git rebase，请先完成（git rebase --continue）或放弃（git rebase --abort）再交接' };
  await app.refresh();
  await until(() => /交接暂缓/.test($('[data-session-switch-strip]').textContent));
  assert.match($('[data-session-switch-strip]').textContent, /交给 Codex 的交接暂缓：worktree 里有没做完的 git rebase/);
  assert.ok($('[data-session-switch-strip] [data-session-switch-dequeue]'));
  primary().click();
  await until(() => requests.some(request => request.method === 'DELETE'));
  assert.equal(requests.find(request => request.method === 'DELETE').query, 'attempt=1&requestId=00000000-0000-4000-8000-000000000001');

  // 交接之后：每轮标出说话的 Agent，交接处有分隔
  delete item.session.pendingSwitch;
  item.stage = { ...item.stage, attempts: 2, agentId: 'codex' }; item.workItem.requestedAgents = { develop: 'codex' };
  item.session = { ...item.session, attempt: 2, state: 'review', rounds: [round(1, 'claude'), round(2, 'codex', { handoff: { fromAgentId: 'claude', toAgentId: 'codex', fromAttempt: 1, note: '请补上测试', at } })] };
  await app.refresh();
  await until(() => $('[data-handoff-divider]'));
  assert.equal($('[data-handoff-divider]').textContent, '⇄ 交接 · Claude → Codex · 第 2 轮起 · 你补充：请补上测试');
  assert.deepEqual([...root.querySelectorAll('.session-answer > .session-speaker')].map(node => node.textContent), ['Claude', 'Codex']);
  await until(() => /Codex 在做.*⇄ 交接/.test($('[data-session-switch] summary')?.textContent ?? ''));
  assert.match($('[data-session-switch-strip]').textContent, /^$/);
});
