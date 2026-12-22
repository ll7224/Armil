import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';

/** 方案 C「对话」：代码块带语言名与悬停复制，等你回答只体现在回复输入框，不再给结论画红色竖边 */

test('代码块套上语言名与复制按钮；没写语言的只留右上角按钮；回复正文里写的按钮照旧被剥掉', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://markdown-c.invalid/' });
  const originals = new Map(['window', 'document'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  t.after(() => { dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const { sessionMarkdown } = await import('../desktop/src/ui/cockpit.ts');
  const tpl = document.createElement('template');
  tpl.innerHTML = sessionMarkdown([
    '状态在 `item.session.pendingSwitch`：',
    '',
    '```json',
    '{ "requestId": "uuid" }',
    '```',
    '',
    '```',
    'pnpm test',
    '```',
    '',
    '<button data-code-copy onclick="window.pwned=1">伪造</button>',
  ].join('\n'));
  const blocks = [...tpl.content.querySelectorAll('.session-code')];
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].querySelector('.session-code-lang')?.textContent, 'json');
  assert.equal(blocks[0].classList.contains('is-bare'), false);
  assert.equal(blocks[0].querySelector('pre code').textContent.trim(), '{ "requestId": "uuid" }', '代码原文不受外壳影响');
  assert.equal(blocks[1].classList.contains('is-bare'), true, '没写语言的代码块不留空的语言栏');
  assert.equal(blocks[1].querySelector('.session-code-lang'), null);
  for (const block of blocks) {
    const button = block.querySelector('button[data-code-copy]');
    assert.ok(button, '每个代码块都有复制按钮');
    assert.equal(button.getAttribute('type'), 'button');
    assert.equal(button.getAttribute('aria-label'), '复制代码');
  }
  assert.equal(tpl.content.querySelectorAll('button').length, 2, '回复里原样写的 <button> 被净化掉，只剩代码块自己的按钮');
  assert.equal(tpl.content.querySelector('[onclick]'), null);
  assert.equal(tpl.content.querySelector('p > code')?.textContent, 'item.session.pendingSwitch', '行内代码不套外壳');
});

test('样式：结论不再有红色竖边，等你回答描在输入框上，复制按钮平时隐藏、悬停或聚焦时出现', () => {
  const css = readFileSync(resolve('desktop/src/cockpit.css'), 'utf8');
  assert.doesNotMatch(css, /\.session-answer\.is-question\s*\{/, '去掉提问结论的红色竖边');
  assert.doesNotMatch(css, /#202228/, '行内代码底色只用设计 token');
  assert.match(css, /\.cockpit-composer\.is-awaiting[^{]*\{[^}]*border-color:\s*var\(--accent\)/);
  assert.match(css, /\.session-code-copy \{[^}]*opacity:\s*0/);
  assert.match(css, /\.session-code:hover \.session-code-copy, \.session-code:focus-within \.session-code-copy/);
  assert.match(css, /\.session-markdown hr \{[^}]*border:\s*0/, '分隔线只留空白');
  assert.doesNotMatch(css, /\.session-markdown li > \* \+ \*/, '列表项里的间距只给块级内容：行内的文件链接是 inline-flex，吃到上外边距会把整行撑高');
  assert.match(css, /\.session-markdown h3, \.session-markdown h4 \{[^}]*font-weight:\s*600/, '小标题压得住正文里 600 的粗体');
  assert.match(css, /\.session-markdown li > :is\(\.session-code, pre, blockquote, table\) \{[^}]*margin-top/, '紧凑列表项里跟在文字后面的代码块不贴着上一行');
  assert.match(css, /\.cockpit-composer\.is-awaiting:focus-within \{[^}]*color-mix\(in srgb, var\(--accent\)/, '等你回答时聚焦，外圈加深而不只是换阴影');
});

test('问你 / 等你时回复输入框描强调色边，运行中不描；点代码块的复制按钮写入剪贴板并提示已复制', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://markdown-c-app.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const copied = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { copied.push(text); } }, configurable: true });
  const at = '2026-12-08T10:00:00.000Z';
  let state = 'question';
  const snapshot = () => ({
    available: true,
    project: { id: 'p', name: 'agent-os' },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{
      workItem: { id: 'w-md', projectId: 'p', template: 'session', title: 'Markdown 排版', goal: '核对', requestedAgents: { develop: 'claude' }, status: 'running', createdAt: at, updatedAt: at },
      stage: { id: 's-md', workItemId: 'w-md', stageKey: 'session', seq: 1, capability: 'develop', status: 'claimed', attempts: 1, agentId: 'claude', updatedAt: at },
      session: {
        stageId: 's-md', attempt: 1, state,
        rounds: [{ number: 1, inputs: [{ seq: 1, text: '核对契约', at, delivered: true }], steps: [], state: state === 'running' ? 'running' : state,
          conclusion: state === 'running' ? undefined : '结论如下：\n\n```json\n{ "ok": true }\n```\n\n确认后我就开始？' }],
        pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [], handoffReady: { available: false, reason: 'test' },
      },
    }],
  });
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (parsed.pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/cockpit') return Response.json(snapshot());
    if (parsed.pathname === '/api/v1/cockpit/sessions/s-md') return Response.json(snapshot().items[0]);
    return Response.json({ error: 'not found' }, { status: 404 });
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://markdown-c-app.invalid', 'test'), document.querySelector('#app'), () => {}, () => {}, undefined, undefined, undefined, { pollIntervalMs: 60_000 });
  t.after(() => {
    app.stop(); dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
    delete navigator.clipboard;
  });
  const until = async (check, timeoutMs = 3000) => {
    const end = Date.now() + timeoutMs;
    while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 5)); }
  };
  await app.start();
  app.focusTask('w-md');
  await until(() => document.querySelector('[data-session-log] .session-code')
    && document.querySelector('[data-session-primary]')?.dataset.replyDisabled === 'false');
  const composer = () => document.querySelector('.cockpit-composer-reply');
  assert.equal(composer().classList.contains('is-awaiting'), true, '问你时输入框描强调色边');
  assert.equal(document.querySelector('.session-answer').getAttribute('style'), null);

  const button = document.querySelector('[data-session-log] [data-code-copy]');
  button.click();
  await until(() => button.dataset.copied === 'true');
  assert.deepEqual(copied, ['{ "ok": true }\n'], '只复制代码原文，不带语言名与按钮文字');
  assert.equal(button.querySelector('.session-code-copy-label').textContent, '已复制');

  state = 'running';
  await app.refresh();
  await until(() => !composer().classList.contains('is-awaiting'));
});
