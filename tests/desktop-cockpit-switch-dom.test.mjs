import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
  composerButton,
  formatHandoffSelectionSpec,
  handoffDividerText,
  pointInSafeTriangle,
  resolveHandoffPayloadModelEffort,
  switchMenu,
} from '../desktop/src/session-switch.ts';

const at = '2026-11-26T00:00:00Z';
const agents = [
  {
    id: 'claude', name: 'Claude', engine: 'claude-code', defaultModel: 'claude-sonnet-4-6', allowCustomModel: true,
    models: [
      { value: 'default', label: '默认 (claude-sonnet-4-6)', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
      { value: 'claude-opus-4-6', label: 'Claude Opus 4.6', source: 'builtin', supportedEfforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
      { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', source: 'builtin', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ],
  },
  {
    id: 'codex', name: 'Codex', engine: 'codex', defaultModel: 'gpt-5.3-codex', allowCustomModel: true,
    models: [
      { value: 'default', label: '默认 (gpt-5.3-codex)', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      { value: 'gpt-5.4', label: 'GPT-5.4', source: 'builtin', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { value: 'o3', label: 'o3', source: 'builtin', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ],
  },
  {
    id: 'agy', name: 'agy', engine: 'agy', defaultModel: 'gemini-3-pro', allowCustomModel: false,
    models: [
      { value: 'default', label: '默认 (gemini-3-pro)', source: 'default', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
      { value: 'gemini-3-pro', label: 'Gemini 3 Pro', source: 'cli', supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
      { value: 'gemini-3-flash', label: 'Gemini 3 Flash', source: 'cli' },
    ],
  },
];
const round = (number, agentId, extra = {}) => ({
  number, state: 'review', inputs: [{ seq: number, text: `第 ${number} 轮`, at, delivered: true }], steps: [], conclusion: `结论 ${number}`,
  ...(agentId ? { agent: { id: agentId, engine: agents.find(agent => agent.id === agentId).engine } } : {}), ...extra,
});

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

  // Authoritative nativeAgents overrides round heuristic (e.g. when session file was deleted)
  const withNative = switchMenu(rounds, agents, 'codex', false, {
    claude: { attempt: 1, engine: 'claude-code', lastRound: 2, model: 'claude-opus-4-6', effort: 'max' },
  });
  assert.equal(withNative.others[0].resumesNative, true);
  assert.equal(withNative.others[0].native?.model, 'claude-opus-4-6');
  const missingNative = switchMenu(rounds, agents, 'codex', false, {});
  assert.equal(missingNative.others[0].resumesNative, false, 'empty nativeAgents marks missing native session as non-resumable');
});

test('Safe-Triangle geometry, payload resolution and handoff spec formatting', () => {
  const a = { x: 100, y: 200 };
  const topCorner = { x: 224, y: 10 };
  const botCorner = { x: 224, y: 400 };
  assert.equal(pointInSafeTriangle({ x: 160, y: 180 }, a, topCorner, botCorner), true, 'diagonal move toward right pane lies inside Safe-Triangle');
  assert.equal(pointInSafeTriangle({ x: 100, y: 260 }, a, topCorner, botCorner), false, 'vertical move down left agent rail lies outside Safe-Triangle');

  assert.deepEqual(resolveHandoffPayloadModelEffort({ mode: 'inplace', resumesNative: true, modelChoice: '__native__' }), {});
  assert.deepEqual(resolveHandoffPayloadModelEffort({ mode: 'inplace', resumesNative: true, modelChoice: 'default', effortChoice: 'default' }), { model: 'default', effort: 'default' });
  assert.deepEqual(resolveHandoffPayloadModelEffort({ mode: 'inplace', resumesNative: false, modelChoice: 'default', effortChoice: 'default' }), {});
  assert.deepEqual(resolveHandoffPayloadModelEffort({ mode: 'inplace', resumesNative: false, modelChoice: 'gpt-5.4', effortChoice: 'xhigh' }), { model: 'gpt-5.4', effort: 'xhigh' });
  assert.deepEqual(resolveHandoffPayloadModelEffort({ mode: 'fork', resumesNative: true, modelChoice: 'default' }), {});

  const codexOpts = agents[1].models;
  assert.equal(formatHandoffSelectionSpec({ options: codexOpts, modelChoice: 'gpt-5.4', effortChoice: 'xhigh' }), 'GPT-5.4 · xhigh');
  assert.equal(
    formatHandoffSelectionSpec({ options: agents[0].models, modelChoice: '__native__', native: { attempt: 1, model: 'claude-opus-4-6', effort: 'max' } }),
    '沿用上次 · Claude Opus 4.6 · max',
  );
});

test('the round button picks one action from the session state, composer content and handoff', () => {
  const mode = input => composerButton({ state: 'review', hasContent: false, canInterrupt: true, ...input }).mode;
  assert.equal(mode({}), 'idle');
  assert.equal(mode({ hasContent: true }), 'send');
  assert.equal(mode({ state: 'running' }), 'interrupt');
  assert.equal(mode({ state: 'running', hasContent: true }), 'append', 'typing while it runs appends instead of interrupting (④A)');
  assert.equal(mode({ state: 'running', canInterrupt: false }), 'idle');
  assert.equal(mode({ target: 'Codex' }), 'switch', 'a chosen target needs no text');
  assert.match(composerButton({ state: 'review', hasContent: false, canInterrupt: true, target: 'Codex', fork: true }).title, /另开会话交给 Codex/);
  assert.equal(mode({ state: 'running', hasContent: true, queuedTarget: 'Codex' }), 'switch-queued');
  const queued = composerButton({ state: 'running', hasContent: false, canInterrupt: true, queuedTarget: 'Codex' });
  assert.equal(queued.type, 'button'); assert.match(queued.title, /点击取消/);
  assert.equal(composerButton({ state: 'running', hasContent: false, canInterrupt: true }).type, 'button', 'interrupt is never a form submit, so ⌘↩ cannot interrupt');
  assert.match(composerButton({ state: 'running', hasContent: false, canInterrupt: true, target: 'Codex' }).title, /这一轮结束后交接/);
  assert.equal(handoffDividerText({ fromAgentId: 'claude', toAgentId: 'codex', fromAttempt: 1, at, note: '补测试', resumedNative: true }, 3, id => agents.find(agent => agent.id === id).name),
    '⇄ 交接 · Claude → Codex · 第 3 轮起 · 接回它原来的会话 · 你补充：补测试');
  assert.equal(handoffDividerText({ fromAgentId: 'claude', toAgentId: 'codex', fromAttempt: 1, model: 'gpt-5.4', effort: 'xhigh', at }, 4, id => agents.find(agent => agent.id === id).name),
    '⇄ 交接 · Claude → Codex (gpt-5.4 · xhigh) · 第 4 轮起');
});

test('cockpit Option B split palette: model/effort selection, caliper adaptation, custom model, dual-speed commit, strip, Esc and timeline divider', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://switch-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app; t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const item = {
    workItem: { id: 'switch-item', projectId: 'p', template: 'session', title: '本会话交接', goal: '目标', status: 'running', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'switch-stage', workItemId: 'switch-item', stageKey: 'session', attempts: 1, agentId: 'claude', status: 'claimed', updatedAt: at },
    session: {
      stageId: 'switch-stage', attempt: 1, state: 'review', permissionMode: 'default', pendingInputs: [], approvals: [], canAccept: true,
      handoffReady: { available: true, round: 1 },
      nativeAgents: {},
      rounds: [round(1, 'claude')],
    },
  };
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

  await until(() => $('[data-session-switch-toggle]'));
  assert.equal($('[data-session-switch-toggle] .session-switch-who').textContent, 'Claude');
  assert.equal($('[data-session-switch-toggle] .session-switch-action').textContent, '交接');
  assert.match($('[data-session-switch-toggle]').getAttribute('aria-label'), /交接.*Claude/);
  assert.equal($('[data-session-interrupt]'), null, 'send and interrupt are one round button');
  assert.equal(primary().dataset.mode, 'idle'); assert.equal(primary().disabled, true);
  assert.equal(primary().textContent.trim(), '', 'icon only, no text');
  type('再看一下'); assert.equal(primary().dataset.mode, 'send'); assert.equal(primary().getAttribute('aria-label'), '发送');
  type('');

  // Bounds clamping + narrow collapse check with real CSS loaded
  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('../desktop/src/cockpit.css', import.meta.url), 'utf8');
  document.head.append(style);
  let paneRight = 720;
  let composerWidth = 640;
  $('.session-chat-pane').getBoundingClientRect = () => ({ right: paneRight, top: 100 });
  $('[data-session-head]').getBoundingClientRect = () => ({ bottom: 160 });
  $('.cockpit-composer-reply').getBoundingClientRect = () => ({ left: 40, top: 520, width: composerWidth });

  $('[data-session-switch-toggle]').click();
  await until(() => $('[data-handoff-palette]'));
  const palette = () => $('[data-handoff-palette]');
  assert.equal($('[data-session-switch-toggle]').getAttribute('aria-expanded'), 'true');
  assert.ok(parseFloat(palette().style.maxHeight) > 0 && parseFloat(palette().style.maxHeight) <= 520 - 160);
  assert.ok(parseFloat(palette().style.maxWidth) <= paneRight - 40);
  assert.equal(palette().classList.contains('is-narrow'), false, 'desktop width uses two-column split palette');

  // Narrow viewport collapses to single column
  paneRight = 500;
  composerWidth = 440;
  window.dispatchEvent(new dom.window.Event('resize'));
  await until(() => palette().classList.contains('is-narrow'));
  assert.ok(parseFloat(palette().style.maxWidth) <= paneRight - 40);
  style.remove();

  // Left rail content: current source, mode switcher, target agents (excluding current Claude)
  assert.match($('.handoff-palette-source').textContent, /当前 ·.*Claude.*第 1 轮/);
  assert.equal($('[data-handoff-agent="claude"]'), null);
  assert.ok($('[data-handoff-agent="codex"]'));
  assert.ok($('[data-handoff-agent="agy"]'));
  assert.match($('[data-handoff-mode="fork"]').textContent, /另开会话/);
  assert.equal($('[data-handoff-mode="fork"]').disabled, false);

  // Pick Codex -> pick gpt-5.4 -> pick xhigh -> switch to o3 (nearest-level adaptation whisper) -> switch back to gpt-5.4 & xhigh
  $('[data-handoff-agent="codex"]').click();
  $('[data-handoff-model="gpt-5.4"]').click();
  await until(() => $('[data-handoff-model="gpt-5.4"]')?.classList.contains('is-selected'));
  $('[data-effort-scope="handoff"][data-effort-pick="xhigh"]').click();
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'xhigh');

  // Keyboard arrow left on caliper drops xhigh -> high
  const track = $('[data-effort-track="handoff"]');
  track.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'high');
  track.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'xhigh');

  // Switch to o3 (max effort high): adapts xhigh -> high with whisper notice
  $('[data-handoff-model="o3"]').click();
  await until(() => $('[data-handoff-palette] [data-effort-whisper]')?.textContent?.includes('原 xhigh 已就近适配至 high'));
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'high');

  // Switch back to gpt-5.4 & select xhigh, then arm via 「写交接要求…」
  $('[data-handoff-model="gpt-5.4"]').click();
  $('[data-effort-scope="handoff"][data-effort-pick="xhigh"]').click();
  $('[data-handoff-arm]').click();
  await until(() => !$('[data-session-switch-strip]').hidden && $('[data-handoff-palette]') === null);
  assert.match($('[data-session-switch-strip]').textContent, /交给 Codex.*GPT-5\.4 · xhigh.*带上这段对话开新会话/);
  assert.match($('[data-session-switch-toggle]').textContent, /Claude.*→.*Codex.*接手/);
  assert.equal($('[data-composer-editor="session"]').dataset.placeholder, '写给 Codex（GPT-5.4 · xhigh）的交接要求（可选）');
  assert.equal(primary().dataset.mode, 'switch'); assert.equal(primary().disabled, false, 'a handoff needs no text');
  assert.equal(primary().getAttribute('aria-label'), '交给 Codex');
  assert.equal($('[data-session-compose-controls]').hidden, true, 'the current agent model/permission pickers step aside');

  // Clicking 「改模型」 reopens palette preserving armed model & effort
  $('[data-session-switch-edit]').click();
  await until(() => $('[data-handoff-palette]'));
  assert.equal($('[data-handoff-model="gpt-5.4"]').classList.contains('is-selected'), true);
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'xhigh');

  // First Escape closes palette (keeps armed strip); second Escape disarms strip
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => $('[data-handoff-palette]') === null && !$('[data-session-switch-strip]').hidden);
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => $('[data-session-switch-strip]').hidden);
  assert.equal(primary().dataset.mode, 'idle');
  assert.equal($('[data-session-compose-controls]').hidden, false);

  // Reopen, pick gpt-5.4 + xhigh, arm, type note, submit -> POST /switch carries exact model & effort
  $('[data-session-switch-toggle]').click();
  await until(() => $('[data-handoff-model="gpt-5.4"]'));
  $('[data-handoff-model="gpt-5.4"]').click();
  $('[data-effort-scope="handoff"][data-effort-pick="xhigh"]').click();
  $('[data-handoff-arm]').click();
  await until(() => primary().dataset.mode === 'switch');
  type('请补上测试');
  assert.equal(primary().dataset.mode, 'switch', 'typing the instruction keeps the handoff armed');
  primary().click();
  await until(() => requests.some(request => request.path.endsWith('/switch')));
  const sent = requests.find(request => request.path.endsWith('/switch'));
  assert.equal(sent.method, 'POST'); assert.equal(sent.query, 'attempt=1');
  assert.equal(sent.body.agentId, 'codex');
  assert.equal(sent.body.model, 'gpt-5.4');
  assert.equal(sent.body.effort, 'xhigh');
  assert.equal(sent.body.note, '请补上测试');
  assert.match(sent.body.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(requests.some(request => request.path.endsWith('/input')), false, 'the instruction never goes to the current agent');
  await until(() => $('[data-session-switch-strip]').hidden && $('[data-composer-editor="session"]').textContent === '');

  // Test custom model validation + direct 「立即交接」 commit from palette
  $('[data-session-switch-toggle]').click();
  await until(() => $('[data-handoff-custom-open]'));
  $('[data-handoff-custom-open]').click();
  await until(() => $('[data-handoff-custom-input]'));
  const customInput = $('[data-handoff-custom-input]');
  customInput.value = 'bad model with space';
  customInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  $('[data-handoff-custom-confirm]').click();
  await until(() => $('[data-handoff-custom-error]')?.textContent?.includes('不能包含空白'));
  const customInput2 = $('[data-handoff-custom-input]');
  customInput2.value = 'o4-mini-preview';
  customInput2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  customInput2.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await until(() => $('[data-handoff-model="o4-mini-preview"]')?.classList.contains('is-selected'));
  $('[data-handoff-commit]').click();
  await until(() => requests.filter(r => r.path.endsWith('/switch')).length === 2);
  const sentCustom = requests.filter(r => r.path.endsWith('/switch'))[1];
  assert.equal(sentCustom.body.agentId, 'codex');
  assert.equal(sentCustom.body.model, 'o4-mini-preview');
  assert.equal(sentCustom.body.effort, undefined);
  await until(() => $('[data-handoff-palette]') === null && !$('[data-session-switch-toggle]')?.disabled);

  // Native resume agent: default selection is 沿用上次 (omits model), while explicit 默认 sends model: 'default'
  item.stage = { ...item.stage, attempts: 2, agentId: 'codex' };
  item.workItem.requestedAgents = { develop: 'codex' };
  item.session = {
    ...item.session,
    attempt: 2,
    state: 'review',
    nativeAgents: {
      claude: { attempt: 1, engine: 'claude-code', lastRound: 1, model: 'claude-opus-4-6', effort: 'max' },
    },
    rounds: [round(1, 'claude'), round(2, 'codex', { handoff: { fromAgentId: 'claude', toAgentId: 'codex', fromAttempt: 1, model: 'gpt-5.4', effort: 'xhigh', note: '请补上测试', at } })],
  };
  await app.refresh();
  await until(() => $('[data-handoff-divider]'));
  assert.equal($('[data-handoff-divider]').textContent, '⇄ 交接 · Claude → Codex (gpt-5.4 · xhigh) · 第 2 轮起 · 你补充：请补上测试');
  assert.deepEqual([...root.querySelectorAll('.session-answer > .session-speaker')].map(node => node.textContent), ['Claude', 'Codex']);

  $('[data-session-switch-toggle]').click();
  await until(() => $('[data-handoff-agent="claude"]'));
  assert.match($('[data-handoff-agent="claude"]').textContent, /接回第 1 轮 · Claude Opus 4\.6/);
  assert.equal($('[data-handoff-model="__native__"]').classList.contains('is-selected'), true);
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'max');
  $('[data-handoff-reset]').click();
  await until(() => $('[data-handoff-model="default"]').classList.contains('is-selected'));
  $('[data-handoff-commit]').click();
  await until(() => requests.filter(r => r.path.endsWith('/switch')).length === 3);
  const sentReset = requests.filter(r => r.path.endsWith('/switch'))[2];
  assert.equal(sentReset.body.agentId, 'claude');
  assert.equal(sentReset.body.model, 'default', 'resetting native resume explicitly sends model=default');
  assert.equal(sentReset.body.effort, 'default', 'resetting native resume explicitly sends effort=default');
  await until(() => $('[data-handoff-palette]') === null && !$('[data-session-switch-toggle]')?.disabled);

  // Running session: interrupt vs append, queued switch with model/effort badge, blocked reason, and cancel
  item.session.state = 'running';
  item.session.rounds = [round(1, 'claude'), { ...round(2, 'codex'), state: 'running', conclusion: undefined }];
  await app.refresh();
  await until(() => primary().dataset.mode === 'interrupt');
  assert.equal(primary().type, 'button');
  type('顺便看下日志'); assert.equal(primary().dataset.mode, 'append'); assert.equal(primary().type, 'submit');
  type(''); primary().click();
  await until(() => requests.some(request => request.path.endsWith('/interrupt')));

  item.session.pendingSwitch = {
    requestId: '00000000-0000-4000-8000-000000000001',
    agentId: 'claude',
    fromAgentId: 'codex',
    model: 'claude-opus-4-6',
    effort: 'max',
    note: '请补上测试',
    requestedAt: at,
  };
  await app.refresh();
  await until(() => primary().dataset.mode === 'switch-queued');
  assert.match($('[data-session-switch-strip]').textContent, /这一轮结束后交给 Claude.*claude-opus-4-6 · max.*接着做：请补上测试/);
  assert.match($('[data-session-switch]').textContent, /Codex.*Claude.*这一轮后接手/);
  assert.equal($('[data-session-switch-toggle]'), null, 'no second handoff while one is queued');
  item.session.pendingSwitch = { ...item.session.pendingSwitch, blocked: 'worktree 里有没做完的 git rebase，请先完成（git rebase --continue）或放弃（git rebase --abort）再交接' };
  await app.refresh();
  await until(() => /交接暂缓/.test($('[data-session-switch-strip]').textContent));
  assert.match($('[data-session-switch-strip]').textContent, /交给 Claude.*交接暂缓：worktree 里有没做完的 git rebase/);
  assert.ok($('[data-session-switch-strip] [data-session-switch-dequeue]'));
  primary().click();
  await until(() => requests.some(request => request.method === 'DELETE'));
  assert.equal(requests.find(request => request.method === 'DELETE').query, 'attempt=2&requestId=00000000-0000-4000-8000-000000000001');
});

test('Option B regressions: cross-session draft isolation during in-flight switch, focus & shell stability, hover cancel on non-row areas, and IME guard', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://switch-regressions.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app; t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  const itemA = {
    workItem: { id: 'sess-a', projectId: 'p', template: 'session', title: '会话 A', goal: '目标 A', status: 'running', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'stage-a', workItemId: 'sess-a', stageKey: 'session', attempts: 1, agentId: 'claude', status: 'claimed', updatedAt: at },
    session: { stageId: 'stage-a', attempt: 1, state: 'review', permissionMode: 'default', pendingInputs: [], approvals: [], canAccept: true, handoffReady: { available: true, round: 1 }, nativeAgents: {}, rounds: [round(1, 'claude')] },
  };
  const itemB = {
    workItem: { id: 'sess-b', projectId: 'p', template: 'session', title: '会话 B', goal: '目标 B', status: 'running', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'stage-b', workItemId: 'sess-b', stageKey: 'session', attempts: 1, agentId: 'claude', status: 'claimed', updatedAt: at },
    session: { stageId: 'stage-b', attempt: 1, state: 'review', permissionMode: 'default', pendingInputs: [], approvals: [], canAccept: true, handoffReady: { available: true, round: 1 }, nativeAgents: {}, rounds: [round(1, 'claude')] },
  };
  const snapshot = { available: true, project: { id: 'p', name: 'P' }, agents, todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [itemA, itemB] };

  let resolveSwitch;
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/switch')) {
      return await new Promise(resolve => {
        resolveSwitch = () => resolve(Response.json({ accepted: true, pending: false }));
      });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(new CoreClient('http://switch-regressions.invalid', 'test-token'), root, () => {}, () => {}, snapshot);
  await app.start();
  app.focusTask('sess-a');
  const until = async check => { const end = Date.now() + 2500; while (!check()) { if (Date.now() > end) throw new Error('Regression DOM timed out'); await new Promise(r => setTimeout(r, 5)); } };
  const $ = selector => root.querySelector(selector);

  // 1. Focus moves into palette on open; selecting model keeps outer shell & exact model DOM node connected and keeps focus
  await until(() => $('[data-session-switch-toggle]'));
  $('[data-session-switch-toggle]').focus();
  $('[data-session-switch-toggle]').click();
  await until(() => $('[data-handoff-palette]'));
  const paletteShell = $('[data-handoff-palette]');
  assert.ok(paletteShell.contains(document.activeElement), 'opening palette moves keyboard focus inside palette');

  const modelBtn = $('[data-handoff-model="gpt-5.4"]');
  modelBtn.focus();
  modelBtn.click();
  assert.strictEqual($('[data-handoff-palette]'), paletteShell, 'selecting model keeps outer palette shell mounted (no entrance animation replay)');
  assert.strictEqual(modelBtn.isConnected, true, 'selecting model patches row in-place without destroying DOM node');
  assert.strictEqual(document.activeElement, modelBtn, 'focus stays on the selected model button');
  assert.equal(modelBtn.classList.contains('is-selected'), true);

  // 1b. Caliper keeps exact track DOM node & keyboard focus across both whisper dismissal AND subsequent app.refresh()
  $('[data-effort-scope="handoff"][data-effort-pick="xhigh"]').click();
  $('[data-handoff-model="o3"]').click();
  await until(() => $('[data-handoff-palette] [data-effort-whisper]')?.textContent?.includes('原 xhigh 已就近适配至 high'));
  const caliperTrack = $('[data-effort-track="handoff"]');
  caliperTrack.focus();
  caliperTrack.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.strictEqual(caliperTrack.isConnected, true, 'dismissing adaptation whisper via ArrowLeft patches caliper in place');
  assert.strictEqual(document.activeElement, caliperTrack, 'focus stays on caliper track when adaptation whisper clears');
  assert.equal($('[data-handoff-palette] [data-effort-whisper]'), null);
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'medium');

  caliperTrack.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal($('[data-handoff-palette] [data-effort-current]').textContent, 'low');
  await app.refresh();
  assert.strictEqual(caliperTrack.isConnected, true, 'app.refresh() after effort change preserves exact caliper track node');
  assert.strictEqual(document.activeElement, caliperTrack, 'focus stays on caliper track across refresh');
  $('[data-handoff-model="gpt-5.4"]').click();

  // 2. Hovering another agent row then moving to non-agent header area cancels pending hover timer
  const agyRow = $('[data-handoff-agent="agy"]');
  const modeSeg = $('[data-handoff-mode="inplace"]');
  $('[data-handoff-right]').getBoundingClientRect = () => ({ left: 240, top: 20, right: 568, bottom: 420 });
  agyRow.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 80, clientY: 180 }));
  await new Promise(r => setTimeout(r, 30));
  modeSeg.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 80, clientY: 40 }));
  await new Promise(r => setTimeout(r, 260));
  assert.equal($('[data-handoff-agent="codex"]').classList.contains('is-active'), true, 'leaving agent row into mode area must cancel hover preview');
  assert.strictEqual($('[data-handoff-palette]'), paletteShell);

  // 3. Custom model input guards IME composing Enter/Escape
  $('[data-handoff-custom-open]').click();
  await until(() => $('[data-handoff-custom-input]'));
  const customInput = $('[data-handoff-custom-input]');
  customInput.value = 'o4-mini';
  customInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  customInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
  assert.ok($('[data-handoff-custom-input]'), 'IME composing Enter must not prematurely confirm custom model');
  customInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
  assert.ok($('[data-handoff-custom-input]'), 'IME composing Escape must not close custom model editor');
  customInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !$('[data-handoff-custom-input]'));

  // 4. P1: switching to Session B while Session A's /switch is in-flight MUST NOT wipe Session B's visible draft
  const editorA = $('[data-composer-editor="session"]');
  editorA.textContent = 'FIRST NOTE';
  editorA.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  $('[data-handoff-commit]').click();
  await until(() => typeof resolveSwitch === 'function');

  // Switch to Session B and type a draft while Session A's /switch is still pending
  $('[data-cockpit-nav] [data-session="sess-b"]').click();
  await until(() => root.querySelector('h1')?.textContent?.includes('会话 B'));
  const editorB = $('[data-composer-editor="session"]');
  editorB.textContent = 'SECOND DRAFT';
  editorB.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(editorB.textContent, 'SECOND DRAFT');

  // Now Session A's /switch resolves
  resolveSwitch();
  await new Promise(r => setTimeout(r, 80));
  assert.equal($('[data-composer-editor="session"]').textContent, 'SECOND DRAFT', 'Session A switch completion must never clear Session B visible editor');
});
