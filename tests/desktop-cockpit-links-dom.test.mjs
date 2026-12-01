import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('cockpit replies open web links in the system browser and worktree files, folders and images in the file viewer', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://links-component.invalid/' });
  const original = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  const originalObjectUrl = [URL.createObjectURL, URL.revokeObjectURL];
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let objectUrls = 0;
  URL.createObjectURL = () => `blob:fixture-${++objectUrls}`; URL.revokeObjectURL = () => {};
  let app;
  t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of original) globalThis[key] = value; [URL.createObjectURL, URL.revokeObjectURL] = originalObjectUrl; });
  const at = '2026-11-24T00:00:00Z';
  const conclusion = [
    '看 [文档](https://example.com/doc) 与 https://example.com/x。然后',
    '改了 `src/a.ts:2`、[说明](docs/guide.md) 与 [绝对文件](file:///wt/src/a.ts#L2-L3)，标识符 `item.workItem` 不是文件。',
    '![截图](shot.png) ![远程](https://img.example.com/p.png)',
    '[坏链接](javascript:alert(1)) <img src=x onerror="alert(1)">',
  ].join('\n\n');
  const snapshot = { available: true, project: { id: 'p', name: 'P' }, agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [
    { workItem: { id: 'w', title: '链接', template: 'session', status: 'running', createdAt: at, updatedAt: at },
      stage: { id: 's', workItemId: 'w', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
      session: { stageId: 's', attempt: 1, state: 'review', permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [], worktree: '/wt', branch: 'agent-os/w', rounds: [
        { number: 1, state: 'review', inputs: [{ seq: 1, text: '参考 https://docs.example.com/x 改', at, delivered: true }],
          steps: [{ kind: 'read', id: 't1', name: 'Read', status: 'ok', input: { file_path: '/wt/src/a.ts' }, output: '1\tx' }], conclusion },
      ] } },
  ] };
  const fileRequests = [];
  const files = {
    'src/a.ts': { kind: 'text', path: 'src/a.ts', size: 30, content: 'line one\nline <two>\nline three\n' },
    '/wt/src/a.ts': { kind: 'text', path: 'src/a.ts', size: 30, content: 'line one\nline <two>\nline three\n' },
    src: { kind: 'directory', path: 'src', entries: [{ name: 'ui', type: 'directory' }, { name: 'a.ts', type: 'file', size: 30 }] },
    'docs/guide.md': { kind: 'text', path: 'docs/guide.md', size: 40, content: '# 指南\n\n见 [源码](../src/a.ts)。\n' },
  };
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url); const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/files/raw')) { fileRequests.push(['raw', parsed.searchParams.get('path')]); return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } }); }
    if (path.endsWith('/files')) {
      const requested = parsed.searchParams.get('path'); fileRequests.push(['file', requested]);
      assert.equal(parsed.searchParams.get('attempt'), '1');
      return files[requested] ? Response.json(files[requested]) : Response.json({ error: `找不到文件：${requested}` }, { status: 404 });
    }
    throw new Error(`Unexpected links component request: ${path}`);
  };
  const opened = [];
  const opener = { canOpenPaths: true, url: async url => { opened.push(['url', url]); }, path: async (worktree, path, reveal) => { opened.push(['path', worktree, path, reveal]); return reveal ? 'revealed' : 'opened'; } };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(new CoreClient('http://links-component.invalid', 'component-test'), root, () => {}, () => {}, snapshot, undefined, undefined, {}, opener);
  await app.start(); app.focusTask('w');
  const until = async check => { const end = Date.now() + 2500; while (!check()) { if (Date.now() > end) throw new Error('Links DOM state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
  await until(() => root.querySelector('.session-markdown'));
  const answer = root.querySelector('.session-markdown');
  const click = element => { const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }); element.dispatchEvent(event); return event; };

  // 渲染：网页链接、拆开的中文尾巴、文件链接、图片与被清理的危险内容
  assert.deepEqual([...answer.querySelectorAll('a[data-link-kind="web"]')].map(link => link.getAttribute('href')), ['https://example.com/doc', 'https://example.com/x', 'https://img.example.com/p.png']);
  assert.match(answer.textContent, /https:\/\/example\.com\/x。然后/);
  assert.equal(answer.querySelector('a[href="https://example.com/x"]').textContent, 'https://example.com/x');
  assert.deepEqual(
    [...answer.querySelectorAll('a.session-file-link')].map(link => [link.dataset.filePath, link.dataset.fileLine, link.dataset.fileEnd]),
    [['src/a.ts', '2', undefined], ['docs/guide.md', undefined, undefined], ['/wt/src/a.ts', '2', '3'], ['shot.png', undefined, undefined]],
  );
  const absFileLink = answer.querySelector('a[data-file-path="/wt/src/a.ts"]');
  assert.ok(absFileLink.querySelector('.session-file-link-icon'), 'file:// links keep file icon and clickability');
  assert.equal(absFileLink.dataset.linkKind, 'file');
  assert.equal(answer.querySelectorAll('img').length, 1, 'raw HTML <img> in a reply is not rendered');
  assert.equal([...answer.querySelectorAll('code')].find(code => code.textContent === 'item.workItem').closest('a'), null);
  assert.match(answer.querySelector('.session-remote-image').textContent, /图片：远程/);
  assert.equal(answer.querySelector('img[src="x"]'), null); assert.equal(answer.innerHTML.includes('onerror'), false);
  const badLink = [...answer.querySelectorAll('a')].find(link => link.textContent === '坏链接');
  assert.equal(badLink.hasAttribute('href'), false);
  assert.equal(badLink.dataset.linkKind, undefined);
  await until(() => answer.querySelector('img[data-file-image="shot.png"]')?.getAttribute('src')?.startsWith('blob:'));
  assert.deepEqual(fileRequests.shift(), ['raw', 'shot.png']);

  // 网页链接交给系统浏览器，不在 WebView 里导航
  assert.equal(click(answer.querySelector('a[href="https://example.com/doc"]')).defaultPrevented, true);
  click(root.querySelector('.session-user a'));
  await until(() => opened.length === 2);
  assert.deepEqual(opened.splice(0), [['url', 'https://example.com/doc'], ['url', 'https://docs.example.com/x']]);

  // 文件链接：file:// 绝对链接同样打开查看框并定位到起止行号
  const drawer = root.querySelector('[data-session-file]');
  click(answer.querySelector('a[data-file-path="/wt/src/a.ts"]'));
  await until(() => !drawer.hidden && drawer.querySelector('.session-file-text'));
  assert.deepEqual(fileRequests.shift(), ['file', '/wt/src/a.ts']);
  assert.match(drawer.textContent, /第 2–3 行/);
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(drawer.hidden, true);

  // 相对路径行内代码文件链接：打开查看框并标出行号；面包屑进入目录；Esc 关闭
  click(answer.querySelector('a[data-file-path="src/a.ts"]'));
  await until(() => !drawer.hidden && drawer.querySelector('.session-file-text'));
  assert.deepEqual(fileRequests.shift(), ['file', 'src/a.ts']);
  assert.deepEqual([...drawer.querySelectorAll('.session-file-line')].map(line => line.textContent), ['line one', 'line <two>', 'line three']);
  assert.equal(drawer.querySelector('.is-target').dataset.line, '2');
  assert.match(drawer.textContent, /第 2 行/);
  click(drawer.querySelector('[data-file-open-path="src"]'));
  await until(() => drawer.querySelector('.session-file-entries'));
  assert.deepEqual(fileRequests.shift(), ['file', 'src']);
  assert.deepEqual([...drawer.querySelectorAll('.session-file-entries code')].map(code => code.textContent), ['..', 'ui/', 'a.ts']);
  assert.ok(drawer.querySelector('[data-file-open-path="src/ui"]'));
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(drawer.hidden, true);

  // Markdown 文件默认看排版，相对链接按文件所在目录解析；可切到源码；在 Finder 中显示交给系统
  click(answer.querySelector('a[data-file-path="docs/guide.md"]'));
  await until(() => !drawer.hidden && drawer.querySelector('.session-file-markdown'));
  assert.deepEqual(fileRequests.shift(), ['file', 'docs/guide.md']);
  assert.equal(drawer.querySelector('.session-file-markdown a.session-file-link').dataset.filePath, 'src/a.ts');
  drawer.querySelector('[data-file-rendered="false"]').click();
  assert.ok(drawer.querySelector('.session-file-text'));
  drawer.querySelector('[data-file-native="reveal"]').click();
  await until(() => opened.length === 1);
  assert.deepEqual(opened.splice(0), [['path', '/wt', 'docs/guide.md', true]]);
  drawer.querySelector('[data-file-close]').click();
  assert.equal(drawer.hidden, true);

  // 缺失的文件写明原因
  click(Object.assign(answer.appendChild(document.createElement('a')), { className: 'session-file-link', href: 'gone.md' }));
  await until(() => drawer.textContent.includes('找不到文件'));

  // 工具卡片里的文件路径也能点开（显示去掉 worktree 前缀的路径）
  const tool = root.querySelector('details.session-tool[data-step="t1"]');
  tool.open = true; tool.dispatchEvent(new dom.window.Event('toggle'));
  await until(() => tool.querySelector('.session-tool-files a'));
  assert.equal(tool.querySelector('.session-tool-files a').textContent, 'src/a.ts');
  assert.equal(tool.querySelector('.session-tool-files a').dataset.filePath, '/wt/src/a.ts');
});
