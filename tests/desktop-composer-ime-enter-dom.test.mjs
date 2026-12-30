import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  consumeImeKeyEvent,
  eventTargetElement,
  getComposerSelection,
  handleComposerKeydown,
  isImeKeyEvent,
  markComposerCompositionEnd,
  readComposerValue,
  reconcileComposerTokens,
  serializeComposerForSubmit,
  setComposerSelection,
  setComposerValue,
} from '../desktop/src/ui/composer-editor.ts';

function keyEvent(win, key, opts = {}) {
  const ev = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode, configurable: true });
    Object.defineProperty(ev, 'which', { value: opts.keyCode, configurable: true });
  }
  return ev;
}

const until = async (predicate, timeout = 2500) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('condition timed out');
};

test('composer-editor IME guard, Enter submit, Shift/Alt+Enter newline, and scoped ghost BR cleanup', () => {
  const dom = new JSDOM('<div class="cockpit-composer"><div id="ed" data-composer-editor="new" contenteditable="true"></div><textarea class="composer-value-mirror"></textarea></div>');
  const { window } = dom;
  const editor = window.document.getElementById('ed');
  const skills = [
    { id: 's1', name: 'grill-me', description: 'Grill', scope: 'project', originPath: '/p', resolvedPath: '/p', entryFilePath: '/p/SKILL.md' },
  ];

  // 1. 标准 isComposing、key='Process'、WebKit keyCode=229 与 Text target 归一化
  assert.equal(isImeKeyEvent(keyEvent(window, 'Enter', { isComposing: true }), { target: editor }), true);
  assert.equal(isImeKeyEvent(keyEvent(window, 'Process', { keyCode: 229 }), { target: editor }), true);
  const textNode = window.document.createTextNode('hello');
  editor.appendChild(textNode);
  assert.equal(eventTargetElement(textNode), editor);
  assert.equal(eventTargetElement(editor), editor);

  // WebKit keyCode=229 在冒泡周期一致返回 true，并消费时间戳不误杀随后快速普通 Enter
  const ev229 = keyEvent(window, 'Enter', { keyCode: 229, isComposing: false });
  markComposerCompositionEnd(editor, 1000);
  assert.equal(isImeKeyEvent(ev229, { target: editor, now: 1001 }), true);
  assert.equal(isImeKeyEvent(ev229, { target: editor, now: 1001 }), true, 'same event stays IME across bubbling listeners');
  const fastRealEnter = keyEvent(window, 'Enter', { keyCode: 13, isComposing: false });
  assert.equal(isImeKeyEvent(fastRealEnter, { target: editor, now: 1005 }), false);

  // 极端第三方 IME（compositionend 后 ≤ 20ms 泄漏 keyCode=13）精确边界测试 + consumeImeKeyEvent 自动 preventDefault
  markComposerCompositionEnd(editor, 2000);
  const ghost13 = keyEvent(window, 'Enter', { keyCode: 13, isComposing: false });
  assert.equal(consumeImeKeyEvent(ghost13, { target: editor, now: 2020 }), true);
  assert.equal(ghost13.defaultPrevented, true, 'leaked post-composition Enter must preventDefault to block implicit submit/newline');
  assert.equal(consumeImeKeyEvent(ghost13, { target: editor, now: 2020 }), true);
  const nextRealEnter = keyEvent(window, 'Enter', { keyCode: 13, isComposing: false });
  assert.equal(consumeImeKeyEvent(nextRealEnter, { target: editor, now: 2020 }), false, 'subsequent Enter is not blocked once ghost Enter is consumed');

  // 超过 20ms（20.01ms）放行
  markComposerCompositionEnd(editor, 3000);
  const laterEnter = keyEvent(window, 'Enter', { keyCode: 13, isComposing: false });
  assert.equal(consumeImeKeyEvent(laterEnter, { target: editor, now: 3020.01 }), false);
  assert.equal(laterEnter.defaultPrevented, false);

  // 2. handleComposerKeydown 按键矩阵
  let submits = 0;
  const hooks = {
    getSkills: () => skills,
    onChange: () => { reconcileComposerTokens(editor, skills, { forceAll: false }); },
    onSubmit: () => { submits++; },
  };
  setComposerValue(editor, 'enter', skills, { cursor: 5, forceAll: false });
  const imeEnter = keyEvent(window, 'Enter', { keyCode: 229, isComposing: false });
  assert.equal(handleComposerKeydown(editor, imeEnter, hooks), false);
  assert.equal(imeEnter.defaultPrevented, false);
  assert.equal(readComposerValue(editor), 'enter');
  assert.equal(submits, 0);

  // 极端第三方 IME 泄漏 keyCode=13 进入 handleComposerKeydown：preventDefault 且不插换行不发送
  markComposerCompositionEnd(editor);
  const leakedEnter = keyEvent(window, 'Enter', { keyCode: 13, isComposing: false });
  assert.equal(handleComposerKeydown(editor, leakedEnter, hooks), true);
  assert.equal(leakedEnter.defaultPrevented, true);
  assert.equal(readComposerValue(editor), 'enter');
  assert.equal(submits, 0);

  const shiftEnter = keyEvent(window, 'Enter', { shiftKey: true, keyCode: 13 });
  assert.equal(handleComposerKeydown(editor, shiftEnter, hooks), true);
  assert.equal(shiftEnter.defaultPrevented, true);
  assert.equal(readComposerValue(editor), 'enter\n');
  assert.equal(submits, 0);

  const altEnter = keyEvent(window, 'Enter', { altKey: true, keyCode: 13 });
  assert.equal(handleComposerKeydown(editor, altEnter, hooks), true);
  assert.equal(altEnter.defaultPrevented, true);
  assert.equal(readComposerValue(editor), 'enter\n\n');
  assert.equal(submits, 0);

  const cmdEnter = keyEvent(window, 'Enter', { metaKey: true, keyCode: 13 });
  assert.equal(handleComposerKeydown(editor, cmdEnter, hooks), false, 'Cmd+Enter bubbles to form-level submit handler');
  assert.equal(readComposerValue(editor), 'enter\n\n');

  const plainEnter = keyEvent(window, 'Enter', { keyCode: 13 });
  assert.equal(handleComposerKeydown(editor, plainEnter, hooks), true);
  assert.equal(plainEnter.defaultPrevented, true);
  assert.equal(readComposerValue(editor), 'enter\n\n', 'plain Enter does not append newline');
  assert.equal(submits, 1);

  // 3. WebKit IME 取消 Backspace (keyCode=229) 紧贴技能胶囊右侧时不得误删胶囊
  setComposerValue(editor, '/grill-me ', skills, { cursor: 10, forceAll: true });
  const tok = editor.querySelector('[data-composer-skill="grill-me"]');
  assert.ok(tok);
  tok.nextSibling.remove();
  setComposerSelection(editor, 9, 9);
  const imeBs = keyEvent(window, 'Backspace', { keyCode: 229, isComposing: false });
  assert.equal(handleComposerKeydown(editor, imeBs, hooks), false);
  assert.ok(editor.querySelector('[data-composer-skill="grill-me"]'), 'IME Backspace(229) must not delete adjacent skill pill');

  // 4. 仅编辑区根节点的裸占位 <br>（空编辑区 / 胶囊后尾随）被清理；嵌套行内元素如 A<span><br></span>B 必须保留换行（P2-4）
  editor.innerHTML = '<br>';
  assert.equal(readComposerValue(editor), '');
  assert.equal(serializeComposerForSubmit(editor), '');
  reconcileComposerTokens(editor, skills, { forceAll: false });
  assert.equal(editor.innerHTML, '');
  assert.equal(editor.dataset.empty, 'true');

  setComposerValue(editor, '/grill-me ', skills, { cursor: 10, forceAll: true });
  const pill = editor.querySelector('[data-composer-skill="grill-me"]');
  pill.nextSibling.remove();
  editor.appendChild(window.document.createElement('br'));
  assert.equal(readComposerValue(editor), '/grill-me');
  assert.equal(serializeComposerForSubmit(editor), '/grill-me');
  reconcileComposerTokens(editor, skills, { forceAll: false });
  assert.equal(readComposerValue(editor), '/grill-me');
  assert.equal(editor.querySelector('br'), null);

  editor.innerHTML = 'A<span><br></span>B';
  assert.equal(readComposerValue(editor), 'A\nB', 'nested inline <br> must not be treated as trailing placeholder');
  assert.equal(serializeComposerForSubmit(editor), 'A\nB');
  reconcileComposerTokens(editor, skills, { forceAll: false });
  assert.equal(readComposerValue(editor), 'A\nB');

  editor.innerHTML = 'first<br>second';
  assert.equal(readComposerValue(editor), 'first\nsecond');
  setComposerSelection(editor, 12, 12);
  reconcileComposerTokens(editor, skills, { forceAll: false });
  assert.equal(readComposerValue(editor), 'first\nsecond');
  assert.deepEqual(getComposerSelection(editor), { start: 12, end: 12 });

  dom.window.close();
});

test('CockpitApp DOM: Enter/Shift+Enter/Option+Enter, IME guards, paste/attachment sync, slow compositionend, loading slash, and interrupt safety', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-ime.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  const published = [];
  const sentInputs = [];
  const interrupts = [];
  const commands = [];
  const at = new Date().toISOString();

  let holdCatalogResolve = null;
  let delayNextCatalog = false;

  const sessionItem = {
    workItem: { id: 'wi-ime-1', projectId: 'p', title: 'IME 测试会话', goal: '初始目标', status: 'in_progress', template: 'session', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
    stage: { id: 'st-ime-1', workItemId: 'wi-ime-1', capability: 'develop', status: 'claimed', agentId: 'claude', attempts: 1, createdAt: at, updatedAt: at },
    session: {
      stageId: 'st-ime-1',
      attempt: 1,
      state: 'running',
      rounds: [{ number: 1, state: 'running', inputs: [{ seq: 1, text: '初始目标', at, delivered: true }], steps: [] }],
      systemEvents: [],
      pendingInputs: [],
      permissionMode: 'auto',
      canAccept: false,
      approvals: [],
      model: { requested: 'default', value: 'opus', switchable: true, options: [{ value: 'opus', label: 'Claude Opus', source: 'cli' }] },
      effort: { requested: 'default', value: 'high', supported: ['low', 'medium', 'high'], defaultEffort: 'high', switchable: true },
    },
  };

  // 5 个 Agent 以激活 [data-agent-search] 搜索输入（P2-3）
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }, { value: 'opus', label: 'Claude Opus', source: 'cli' }] },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
      { id: 'agy', name: 'Antigravity', engine: 'agy', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
      { id: 'dsh', name: 'DSH', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
      { id: 'omp', name: 'OMP', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'claude-code', routeKind: 'official', routeLabel: 'Claude Max', quotaState: 'unsupported', modelCount: 1, skillCount: 1, skillErrorCount: 0, probedAt: at }],
    items: [sessionItem],
  };

  const makeCatalog = scope => ({
    engine: 'claude-code',
    catalogVersion: 'v1',
    skills: [{ id: 's1', name: 'grill-me', description: 'Grill', scope: 'project', originPath: '/p', resolvedPath: '/p', entryFilePath: '/p/SKILL.md' }],
    commands: [
      { name: 'model', label: '模型', description: '切换模型', category: 'ui_submenu', submenuKind: 'model', requiresActiveSession: false, blockedWhileRunning: false, isMaintenanceCommand: false, probeVerified: true },
      ...(scope === 'session' ? [{ name: 'compact', label: '压缩上下文', description: '压缩', category: 'engine_native', requiresActiveSession: true, blockedWhileRunning: false, isMaintenanceCommand: true, probeVerified: true }] : []),
    ],
  });

  let finishCommand;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(String(url));
    const path = u.pathname;
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/health') return Response.json({ ok: true, version: 'test', instanceId: 'i1', startedAt: at });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit/slash-catalog') {
      const scope = u.searchParams.get('scope') || 'new';
      if (delayNextCatalog) {
        delayNextCatalog = false;
        await new Promise(resolve => { holdCatalogResolve = resolve; });
      }
      return Response.json(makeCatalog(scope));
    }
    if (path === '/api/v1/events' || path.endsWith('/stream')) {
      return new Response(new ReadableStream({
        start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/attachments' && options.method === 'POST') {
      return Response.json({ id: 'att-1', name: 'note.txt', mime: 'text/plain', size: 12, kind: 'file' });
    }
    if (path === '/api/v1/work-items' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      published.push(body);
      return Response.json({ id: 'wi-created-1' });
    }
    if (path === '/api/v1/stages/st-ime-1/input' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      sentInputs.push({ stageId: 'st-ime-1', body: body.body, attachments: body.attachments ?? [] });
      return Response.json({ seq: sentInputs.length + 1 });
    }
    if (path === '/api/v1/stages/st-ime-1/interrupt' && options.method === 'POST') {
      interrupts.push({ path, attempt: u.searchParams.get('attempt') });
      return Response.json({ ok: true });
    }
    if (path === '/api/v1/stages/st-ime-1/command' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      commands.push(body);
      await new Promise(resolve => { finishCommand = resolve; });
      return Response.json({ ok: true });
    }
    if (path === '/api/v1/cockpit/sessions/st-ime-1') return Response.json(sessionItem);
    return Response.json({});
  };

  // 先延迟首次目录加载以测 P1-5（加载中按 Enter 不误发）与 P2-1（组字中目录返回不重建 DOM）
  delayNextCatalog = true;

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('app');
  const app = new CockpitApp(new CoreClient('http://cockpit-ime.invalid', 'token'), root, () => {}, () => {}, snapshot, undefined, undefined, { pollIntervalMs: 5000, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => {
    holdCatalogResolve?.();
    app.stop();
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });

  await app.start();
  await until(() => Boolean(root.querySelector('[data-session-new] [data-composer-editor="new"]')) && root.querySelector('[data-session-new] [data-composer-editor="new"]').getAttribute('aria-disabled') === 'false');

  const newEditor = root.querySelector('[data-session-new] [data-composer-editor="new"]');
  const newSubmitBtn = root.querySelector('[data-session-new] button[type="submit"]');
  assert.match(newSubmitBtn.title, /↩ 发送 · ⇧↩ 换行/);

  // P1-5 + P2-1: 目录仍在加载中时输入 `/model` 按 Enter 不误发；且在组字期间目录异步返回时不得破坏组字 DOM
  newEditor.focus();
  setComposerValue(newEditor, '/model', [], { cursor: 6, forceAll: false });
  setComposerSelection(newEditor, 6, 6);
  newEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const slashPopover = root.querySelector('[data-slash-popover]');
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('正在加载'));
  const loadingEnter = keyEvent(dom.window, 'Enter', { keyCode: 13 });
  newEditor.dispatchEvent(loadingEnter);
  assert.equal(loadingEnter.defaultPrevented, true, 'Enter while slash catalog is loading must be consumed');
  assert.equal(slashPopover.hidden, false);
  assert.equal(published.length, 0);

  // 进入组字态并在编辑器内放入模拟组字节点，此时放行异步目录返回，节点必须保留不被重建（P2-1）
  newEditor.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
  const composingSpan = dom.window.document.createElement('span');
  composingSpan.textContent = '组字';
  newEditor.appendChild(composingSpan);
  holdCatalogResolve?.();
  holdCatalogResolve = null;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(composingSpan.isConnected, true, 'async slash catalog prefetch must not rebuild editor DOM during composition');
  composingSpan.remove();
  newEditor.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));

  // A. 新建会话空输入框按普通 Enter：静默忽略，不发请求也不弹红字报错
  setComposerValue(newEditor, '', [], { cursor: 0, forceAll: false });
  newEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  newEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 13 }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(published.length, 0);
  assert.equal(root.querySelector('[data-session-new] [data-cockpit-feedback]').hidden, true);

  // B. WebKit 输入法上屏 + Text 节点作为 compositionend target（P2-5）：不发送也不换行
  newEditor.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
  const imeTextNode = dom.window.document.createTextNode('enter');
  newEditor.replaceChildren(imeTextNode);
  setComposerSelection(newEditor, 5, 5);
  imeTextNode.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  newEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 229, isComposing: false }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(readComposerValue(newEditor), 'enter', 'IME confirm Enter(229) must neither insert newline nor submit');
  assert.equal(published.length, 0);

  // P1-2 + P2-5: Text target 触发 compositionend 后紧随泄漏 Enter(13)（即便中间无 229），仍被拦下且 preventDefault
  imeTextNode.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  const ghostEnter = keyEvent(dom.window, 'Enter', { keyCode: 13, isComposing: false });
  newEditor.dispatchEvent(ghostEnter);
  assert.equal(ghostEnter.defaultPrevented, true);
  assert.equal(readComposerValue(newEditor), 'enter');
  assert.equal(published.length, 0);

  // C. Shift+Enter 换行，不发送
  newEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { shiftKey: true, keyCode: 13 }));
  assert.equal(readComposerValue(newEditor), 'enter\n');
  assert.equal(published.length, 0);

  // D. `/` 浮层展开时：IME Enter(229) 不误触；Option+Enter 交给编辑器换行而非执行菜单（P1-4）；普通 Enter 正常下钻子菜单且不发表单
  setComposerValue(newEditor, '/MODEL', [], { cursor: 6, forceAll: false });
  setComposerSelection(newEditor, 6, 6);
  newEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('模型'));
  newEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 229, isComposing: false }));
  assert.doesNotMatch(slashPopover.textContent, /可用模型/, 'IME Enter(229) must not execute slash popover row');
  const optEnterInSlash = keyEvent(dom.window, 'Enter', { altKey: true, keyCode: 13 });
  newEditor.dispatchEvent(optEnterInSlash);
  assert.equal(readComposerValue(newEditor), '/MODEL\n', 'Option+Enter in slash menu must insert newline rather than execute command');
  assert.equal(published.length, 0);

  setComposerValue(newEditor, '/MODEL', [], { cursor: 6, forceAll: false });
  setComposerSelection(newEditor, 6, 6);
  newEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('模型'));
  newEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 13 }));
  assert.match(slashPopover.textContent, /可用模型/, 'plain Enter executes slash popover row instead of submitting form');
  assert.equal(published.length, 0);

  // P2-3: [data-agent-search] 收到 Escape(229) 不关闭弹层
  root.querySelector('[data-agent-toggle]').click();
  await until(() => Boolean(root.querySelector('[data-agent-search]')));
  const agentSearch = root.querySelector('[data-agent-search]');
  agentSearch.focus();
  agentSearch.dispatchEvent(keyEvent(dom.window, 'Escape', { keyCode: 229, isComposing: false }));
  assert.equal(root.querySelector('[data-agent-popover]').hidden, false, 'IME Escape(229) inside agent search must not close popover');
  agentSearch.dispatchEvent(keyEvent(dom.window, 'Escape', { keyCode: 27, isComposing: false }));
  assert.equal(root.querySelector('[data-agent-popover]').hidden, true);

  // P2-2: 会话跳转搜索框 `[data-session-palette] input` 在 compositionend -> Space(229) -> Enter(13) 后，第一次 Enter 正常跳转
  const palette = root.querySelector('[data-session-palette]');
  const paletteInput = palette.querySelector('input');
  palette.setAttribute('open', '');
  paletteInput.value = 'IME';
  paletteInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  paletteInput.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  paletteInput.dispatchEvent(keyEvent(dom.window, ' ', { keyCode: 229, isComposing: false }));
  const paletteEnter = keyEvent(dom.window, 'Enter', { keyCode: 13, isComposing: false });
  paletteInput.dispatchEvent(paletteEnter);
  assert.equal(paletteEnter.defaultPrevented, true, 'first Enter after Space(229) in session palette must trigger jump');

  // 切回新建会话并验证普通多行 Enter 立即发送
  root.querySelector('[data-new-session]').click();
  await until(() => Boolean(root.querySelector('[data-session-new] [data-composer-editor="new"]')));
  const newEditor2 = root.querySelector('[data-session-new] [data-composer-editor="new"]');
  setComposerValue(newEditor2, '第一行\n第二行', [], { cursor: 7, forceAll: false });
  setComposerSelection(newEditor2, 7, 7);
  newEditor2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  newEditor2.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 13 }));
  await until(() => published.length === 1 && readComposerValue(newEditor2) === '');
  assert.equal(published[0].goal, '第一行\n第二行');
  await new Promise(resolve => setTimeout(resolve, 25));

  // F + P2-8: 进入运行中会话：空输入框按 Enter 绝不触发真实 /interrupt；再点按钮正向对照证明测试桩能捕获真实 /interrupt
  root.querySelector('[data-session="wi-ime-1"]').click();
  await until(() => Boolean(root.querySelector('[data-session-compose] [data-composer-editor="session"]')));
  const replyEditor = root.querySelector('[data-session-compose] [data-composer-editor="session"]');
  const primaryBtn = root.querySelector('[data-session-primary]');
  assert.equal(primaryBtn.dataset.mode, 'interrupt');
  assert.equal(primaryBtn.getAttribute('type'), 'button');
  replyEditor.focus();
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 13 }));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(interrupts.length, 0, 'Enter in empty running session must never call /interrupt');
  assert.equal(sentInputs.length, 0);

  // 正向对照：点击主按钮确实触发 /interrupt；待 action() 结束、编辑器恢复可用后再继续粘贴测试
  primaryBtn.click();
  await until(() => interrupts.length === 1 && replyEditor.getAttribute('aria-disabled') === 'false');

  // P1-1(a): running 会话空输入框直接粘贴纯文本 -> 主按钮立刻转为 append/submit，Enter 正常发送且不会误打断
  const pasteEv = Object.assign(new dom.window.Event('paste', { bubbles: true, cancelable: true }), {
    clipboardData: { files: [], items: [], getData: type => type === 'text/plain' ? '粘贴追加内容' : '' },
  });
  replyEditor.dispatchEvent(pasteEv);
  assert.equal(primaryBtn.dataset.mode, 'append', 'pasting text in running session must immediately switch primary button from interrupt to append');
  assert.equal(primaryBtn.getAttribute('type'), 'submit');
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 13 }));
  await until(() => sentInputs.length === 1 && replyEditor.getAttribute('aria-disabled') === 'false');
  assert.equal(sentInputs[0].body, '粘贴追加内容');
  assert.equal(interrupts.length, 1, 'sending pasted text must not trigger interrupt');

  // P1-1(b): running 会话空输入框仅上传附件至 ready -> 主按钮立刻转为 append/submit，Enter 正常发送附件
  const fileInput = root.querySelector('[data-session-compose] [data-attach-input]');
  const fakeFile = new dom.window.File(['hello world!'], 'note.txt', { type: 'text/plain' });
  Object.defineProperty(fileInput, 'files', { value: [fakeFile], configurable: true });
  fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => primaryBtn.dataset.mode === 'append' && primaryBtn.getAttribute('type') === 'submit');
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 13 }));
  await until(() => sentInputs.length === 2 && replyEditor.getAttribute('aria-disabled') === 'false');
  assert.deepEqual(sentInputs[1].attachments, ['att-1']);

  // P1-2: compositionend 同步处理耗时超过 20ms 时，20ms 守卫从处理结束才开始计时，紧接着的泄漏 Enter(13) 仍被拦截
  const origUpdateFromEditor = app.slashCtrl.updateFromEditor.bind(app.slashCtrl);
  app.slashCtrl.updateFromEditor = (...args) => {
    const start = performance.now();
    while (performance.now() - start < 28) {}
    return origUpdateFromEditor(...args);
  };
  try {
    replyEditor.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
    replyEditor.textContent = '慢同步测试';
    setComposerSelection(replyEditor, 5, 5);
    replyEditor.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  } finally {
    app.slashCtrl.updateFromEditor = origUpdateFromEditor;
  }
  const slowGhostEnter = keyEvent(dom.window, 'Enter', { keyCode: 13, isComposing: false });
  replyEditor.dispatchEvent(slowGhostEnter);
  assert.equal(slowGhostEnter.defaultPrevented, true, 'leaked Enter right after >20ms compositionend work must still be suppressed');
  assert.equal(sentInputs.length, 2, 'slow compositionend must not let leaked Enter submit /input');
  setComposerValue(replyEditor, '', [], { cursor: 0, forceAll: false });
  replyEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  // G. 运行中会话输入法取消组字留裸 <br> 时，不留下幽灵 "\n" 且主按钮仍保持 interrupt
  replyEditor.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
  replyEditor.innerHTML = '<br>';
  replyEditor.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  assert.equal(readComposerValue(replyEditor), '');
  assert.equal(replyEditor.dataset.empty, 'true');
  assert.equal(root.querySelector('[data-session-primary]').dataset.mode, 'interrupt');

  // P1-3: 会话自定义模型输入框遇到泄漏 Enter(13) 时必须 preventDefault 阻止表单隐式提交
  setComposerValue(replyEditor, '待保留草稿', [], { cursor: 5, forceAll: false });
  replyEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const customModelInput = dom.window.document.createElement('input');
  customModelInput.setAttribute('data-session-model-input', '');
  root.querySelector('[data-session-compose]').appendChild(customModelInput);
  customModelInput.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  const customGhostEnter = keyEvent(dom.window, 'Enter', { keyCode: 13, isComposing: false });
  customModelInput.dispatchEvent(customGhostEnter);
  assert.equal(customGhostEnter.defaultPrevented, true, 'leaked Enter in custom model input must preventDefault to stop form implicit submit');
  assert.equal(sentInputs.length, 2);
  customModelInput.remove();

  // P2-6: switch-queued 状态下（主按钮为 type="button"），Cmd+Enter 绝不误发 /input
  sessionItem.session.pendingSwitch = { agentId: 'codex' };
  await app.refresh();
  await until(() => root.querySelector('[data-session-primary]')?.dataset.mode === 'switch-queued');
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { metaKey: true, keyCode: 13 }));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(sentInputs.length, 2, 'Cmd+Enter in switch-queued state must not submit /input');
  delete sessionItem.session.pendingSwitch;
  await app.refresh();
  await until(() => root.querySelector('[data-session-primary]')?.dataset.mode === 'append');

  // H. 输入文字后：WebKit IME Enter(229) 不发不换行；Cmd+Enter(229) 不误发；普通 Enter 发送；Cmd+Enter 兼容发送；Option+Enter 在 /compact 菜单不执行维护命令
  replyEditor.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
  replyEditor.textContent = '继续排查';
  setComposerSelection(replyEditor, 4, 4);
  replyEditor.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 229, isComposing: false }));
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { metaKey: true, keyCode: 229, isComposing: false }));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(readComposerValue(replyEditor), '继续排查');
  assert.equal(sentInputs.length, 2);
  assert.match(root.querySelector('[data-session-primary]').title, /↩ 排队 · ⌥↩ 立即引导 · ⇧↩ 换行/);

  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { keyCode: 13 }));
  await until(() => sentInputs.length === 3 && replyEditor.getAttribute('aria-disabled') === 'false');
  assert.equal(sentInputs[2].body, '继续排查');
  assert.equal(readComposerValue(replyEditor), '');

  // P1-4: /compact 菜单打开时 Option+Enter 不触发 POST /command，而是插入换行
  setComposerValue(replyEditor, '/com', [], { cursor: 4, forceAll: false });
  setComposerSelection(replyEditor, 4, 4);
  replyEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('/compact'));
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { altKey: true, keyCode: 13 }));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(commands.length, 0, 'Option+Enter in /compact popover must not execute maintenance command');
  assert.equal(readComposerValue(replyEditor), '/com\n');

  // 兼容 Cmd+Enter 发送
  setComposerValue(replyEditor, '兼容快捷键', [], { cursor: 5, forceAll: false });
  setComposerSelection(replyEditor, 5, 5);
  replyEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  replyEditor.dispatchEvent(keyEvent(dom.window, 'Enter', { metaKey: true, keyCode: 13 }));
  await until(() => sentInputs.length === 4);
  assert.equal(sentInputs[3].body, '兼容快捷键');

  const submitCommand = () => {
    const form = root.querySelector('[data-session-compose]');
    form.querySelector('textarea[name="input"]').value = '/compact';
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  };
  submitCommand();
  assert.equal(app.busy, true, '目录未确认时也要保护无幂等键的维护命令');
  await until(() => commands.length === 1);
  submitCommand();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commands.length, 1);
  assert.equal(sentInputs.length, 4);
  finishCommand();
  await until(() => !app.busy);
});
