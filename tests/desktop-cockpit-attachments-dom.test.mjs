import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test('composer attachments upload on add, enforce limits, and only expose ready ids', async () => {
  const { ComposerAttachments, attachmentName, inputAttachmentsHtml, composerAttachmentsHtml, MAX_ATTACHMENTS_PER_MESSAGE } = await import('../desktop/src/attachments.ts');
  const uploads = []; const changes = []; const revoked = [];
  let fail = false;
  const store = new ComposerAttachments(async (file, name) => {
    uploads.push(name);
    if (fail) throw new Error('附件不能超过 20 MB');
    return { id: String(uploads.length).repeat(64).slice(0, 64), name, mediaType: file.type || 'application/octet-stream', size: file.size, kind: file.type === 'image/png' ? 'image' : 'file' };
  }, scope => changes.push(scope), { create: () => 'blob:preview', revoke: url => revoked.push(url) });
  const image = new File([PNG], 'image.png', { type: 'image/png' });
  assert.equal(store.add('w', [image, new File([], 'empty.txt')], 'paste'), 'empty.txt：是空文件');
  assert.match(store.list('w')[0].name, /^截图-\d{6}\.png$/, 'clipboard screenshots get distinguishable names');
  assert.ok(store.uploading('w')); assert.deepEqual(store.ids('w'), []);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(store.ids('w'), ['1'.repeat(64)]);
  fail = true;
  store.add('w', [new File(['log'], 'build.log', { type: 'text/plain' })], 'pick');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(store.failed('w'));
  assert.match(composerAttachmentsHtml(store.list('w')), /附件不能超过 20 MB/);
  store.remove('w', store.list('w')[1].key);
  assert.ok(!store.failed('w'));
  const many = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => new File(['x'], `f${index}.txt`));
  assert.match(store.add('w', many, 'drop'), /f9\.txt：一条消息最多 10 个附件/);
  store.clear('w');
  assert.deepEqual(store.list('w'), []); assert.ok(revoked.includes('blob:preview'));
  store.add('new', [image], 'pick');
  assert.equal(store.list('new').length, 1);
  const revokedBeforeClearAll = revoked.length;
  store.clearAll();
  assert.deepEqual(store.list('new'), []);
  assert.equal(revoked.length, revokedBeforeClearAll + 1, 'clearAll revokes pending preview URLs');
  assert.ok(changes.every(scope => scope === 'w' || scope === 'new'));
  assert.equal(attachmentName({ name: 'design.png', type: 'image/png' }, 'drop'), 'design.png');
  const html = inputAttachmentsHtml([{ id: 'a'.repeat(64), name: '<b>.png', mediaType: 'image/png', size: 9, kind: 'image' }, { id: 'b'.repeat(64), name: 'x.pdf', mediaType: 'application/pdf', size: 2048, kind: 'file' }]);
  assert.match(html, /data-attachment-image="a{64}"/); assert.match(html, /&lt;b&gt;\.png/); assert.match(html, /data-attachment-download="b{64}"/); assert.match(html, /x\.pdf.*2\.0 KB/);
});

test('cockpit DOM: paste a screenshot into a new session, drop a file into a reply, and preview replayed images', async t => {
  // 纯内存组件测试，不打开浏览器、不导航任何地址，也不发出网络请求。
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-11-23T00:00:00.000Z';
  const requests = [];
  const snapshot = { available: true, project: { id: 'p', name: '偃师' }, agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }], items: [] };
  const imageMeta = { id: 'c'.repeat(64), name: '截图.png', mediaType: 'image/png', size: PNG.length, kind: 'image' };
  const logMeta = { id: 'd'.repeat(64), name: 'build.log', mediaType: 'text/plain', size: 4, kind: 'file' };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/attachments' && options.method === 'POST') {
      const name = decodeURIComponent(options.headers['x-attachment-name']);
      requests.push({ path, name, type: options.headers['content-type'], bodyIsBlob: options.body instanceof Blob });
      return Response.json(name.endsWith('.log') ? logMeta : { ...imageMeta, name }, { status: 201 });
    }
    if (path === `/api/v1/attachments/${imageMeta.id}`) { requests.push({ path }); return new Response(PNG, { headers: { 'content-type': 'image/png' } }); }
    if (path === `/api/v1/attachments/${logMeta.id}`) { requests.push({ path }); return new Response('boom', { headers: { 'content-type': 'application/octet-stream' } }); }
    if (path === '/api/v1/work-items') {
      const input = JSON.parse(options.body); requests.push({ path, input });
      const workItem = { ...input, requestedAgents: input.agents, id: 'w-attach', status: 'running', createdAt: at, updatedAt: at };
      snapshot.items.push({ workItem, stage: { id: 's-attach', workItemId: workItem.id, stageKey: 'session', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
        session: { stageId: 's-attach', attempt: 1, state: 'review', permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [], rounds: [
          { number: 1, inputs: [{ seq: 1, text: input.goal, at, delivered: true, attachments: [imageMeta, logMeta] }], steps: [], state: 'review', conclusion: '看到了截图', durationMs: 500 },
        ] } });
      return Response.json({ ...workItem, stages: [snapshot.items[0].stage] }, { status: 201 });
    }
    if (path.endsWith('/input')) { requests.push({ path, input: JSON.parse(options.body) }); return Response.json({ seq: 2 }, { status: 202 }); }
    throw new Error(`Unexpected component request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-component.invalid', 'component-test'), document.querySelector('#app'), () => {}, () => {}, snapshot);
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (check, timeoutMs = 2500) => {
    const end = Date.now() + timeoutMs;
    while (!check()) { if (Date.now() > end) throw new Error('Component state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  const input = (element, value) => { element.value = value; element.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const submit = form => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  /** jsdom 的剪贴板 / 拖放事件不能直接带文件，按浏览器的字段形状挂上去 */
  const withData = (type, field, data) => Object.assign(new dom.window.Event(type, { bubbles: true, cancelable: true }), { [field]: data });
  await app.start();
  await until(() => !document.querySelector('[data-session-new] button').disabled);

  // 新建会话：粘贴截图，上传完成后随发布带上附件 id
  const goal = document.querySelector('[name="goal"]');
  const paste = withData('paste', 'clipboardData', { files: [new File([PNG], 'image.png', { type: 'image/png' })], items: [] });
  goal.dispatchEvent(paste);
  assert.ok(paste.defaultPrevented, 'pasting files does not insert their names as text');
  const plain = withData('paste', 'clipboardData', { files: [], items: [] });
  goal.dispatchEvent(plain);
  assert.ok(!plain.defaultPrevented, 'plain text paste is left to the textarea');
  await until(() => document.querySelector('[data-composer-attachments="new"] .composer-attachment[data-state="ready"]'));
  assert.match(document.querySelector('.composer-attachment-name').textContent, /^截图-\d{6}\.png$/);
  assert.ok(document.querySelector('.composer-attachment-thumb').src.startsWith('blob:'));
  assert.deepEqual(requests.filter(request => request.path === '/api/v1/attachments').map(request => [request.type, request.bodyIsBlob]), [['image/png', true]]);
  input(goal, '按截图修复');
  submit(document.querySelector('[data-session-new]'));
  await until(() => document.querySelector('[data-session-compose]'));
  assert.deepEqual(requests.find(request => request.path === '/api/v1/work-items').input.attachments, [imageMeta.id]);

  // 回放：图片附件按 id 取回内容，点开在查看框里看大图；点遮罩可关闭；文件附件可点击下载
  await until(() => document.querySelector('img[data-attachment-image]')?.src.startsWith('blob:'));
  assert.equal(document.querySelector('.session-user').textContent.includes('按截图修复'), true);
  document.querySelector('[data-attachment-open]').click();
  await until(() => document.querySelector('[data-attachment-viewer] img')?.src.startsWith('blob:'));
  assert.equal(requests.filter(request => request.path === `/api/v1/attachments/${imageMeta.id}`).length, 1, 'previews are fetched once per attachment');
  const viewer = document.querySelector('[data-attachment-viewer]');
  let closed = false; viewer.close = () => { closed = true; };
  viewer.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.ok(closed, 'clicking the dialog backdrop closes the image viewer');
  const downloads = [];
  const doc = dom.window.document;
  const onDownloadClick = event => {
    const link = event.target;
    if (link?.tagName === 'A' && link.hasAttribute('download')) {
      event.preventDefault();
      downloads.push({ download: link.getAttribute('download'), href: link.href });
    }
  };
  doc.addEventListener('click', onDownloadClick);
  t.after(() => doc.removeEventListener('click', onDownloadClick));
  document.querySelector('[data-attachment-download]').click();
  await until(() => downloads.length === 1 && !document.querySelector('[data-attachment-download]').disabled);
  assert.equal(downloads[0].download, 'build.log');
  assert.ok(downloads[0].href.startsWith('blob:'));

  // 回复：把文件拖进输入框，不写正文也能发送
  const reply = document.querySelector('[data-session-compose] .cockpit-composer');
  await until(() => !document.querySelector('[data-session-compose] [data-attach]').disabled);
  const over = withData('dragover', 'dataTransfer', { types: ['Files'], files: [], items: [], dropEffect: 'none' });
  reply.querySelector('textarea').dispatchEvent(over);
  assert.ok(over.defaultPrevented); assert.ok(reply.classList.contains('is-dragover'));
  reply.querySelector('textarea').dispatchEvent(withData('drop', 'dataTransfer', { types: ['Files'], files: [new File(['boom'], 'build.log', { type: 'text/plain' })], items: [] }));
  assert.ok(!reply.classList.contains('is-dragover'));
  await until(() => document.querySelector('[data-composer-attachments="w-attach"] .composer-attachment[data-state="ready"]'));
  submit(document.querySelector('[data-session-compose]'));
  await until(() => requests.some(request => request.path.endsWith('/input')));
  assert.deepEqual(requests.find(request => request.path.endsWith('/input')).input, { body: '', attachments: [logMeta.id] });
  await until(() => !document.querySelector('[data-composer-attachments="w-attach"] .composer-attachment'));

  // 输入框外拖放也要拦下，免得 WebView 把文件当页面打开；但不会加进任何输入框
  const outside = withData('drop', 'dataTransfer', { types: ['Files'], files: [new File(['x'], 'x.txt')], items: [] });
  document.querySelector('.session-head').dispatchEvent(outside);
  assert.ok(outside.defaultPrevented);
  assert.equal(document.querySelectorAll('.composer-attachment').length, 0);

  // 切回新建会话：只附文件不写正文也能创建会话
  document.querySelector('[data-new-session]').click();
  await until(() => document.querySelector('[data-session-new]'));
  const newPaste = withData('paste', 'clipboardData', { files: [new File([PNG], 'only.png', { type: 'image/png' })], items: [] });
  document.querySelector('[data-session-new] [name="goal"]').dispatchEvent(newPaste);
  await until(() => document.querySelector('[data-composer-attachments="new"] .composer-attachment[data-state="ready"]'));
  submit(document.querySelector('[data-session-new]'));
  await until(() => requests.filter(request => request.path === '/api/v1/work-items').length === 2);
  const secondCreated = requests.filter(request => request.path === '/api/v1/work-items')[1].input;
  assert.equal(secondCreated.goal, '（附件：only.png）');
  assert.deepEqual(secondCreated.attachments, [imageMeta.id]);
});
