import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountSession, until } from './helpers/desktop-session-open.mjs';
import { previewTabId, upsertWorkbenchTab, workbenchTabLabel, workbenchTabTitle } from '../desktop/src/workbench.ts';
import { loadPreference } from '../desktop/src/credentials.ts';
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_IMAGE_BYTES } from '../desktop/src/attachments.ts';

const primary = '[data-session-preview]';
const arrow = '[data-session-preview-menu]';
const address = '[data-preview-address]';
const panel = '[data-wb-preview]';
const previewFile = '[data-wb-static-preview]';
const staticLabel = '[data-preview-static]';
const notice = '[data-preview-notice]';
const prefs = () => loadPreference('preview', null, 'host-1');
const shortcut = h => h.key('∫', { code: 'KeyB', metaKey: true, altKey: true });
const action = (h, name) => h.find('[data-preview-action="' + name + '"]');
const session = url => ({ rounds: [{ number: 1, state: 'review', inputs: [], steps: [], conclusion: url }] });
const port = (port, confidence = 'high', processName = 'node') => ({ port, confidence, processName, listening: true, url: 'http://127.0.0.1:' + port + '/' });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { resolve, promise };
};

// 和 Rust captured 一致的 ArrayBuffer；图片部分不能把实例号/修订号带进附件。
const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
function snapshotPacket({ expectedInstance, expectedRevision }, bytes = png, format = 1) {
  const buffer = new ArrayBuffer(17 + bytes.length);
  const view = new DataView(buffer);
  view.setBigUint64(0, BigInt(expectedInstance), true);
  view.setBigUint64(8, BigInt(expectedRevision), true);
  view.setUint8(16, format);
  new Uint8Array(buffer, 17).set(bytes);
  return buffer;
}

async function desktop(t, options = {}) {
  const calls = [];
  const uploads = [], sent = [];
  let state = { instance: 0, revision: 0, open: false, viewport: 'responsive', alwaysOnTop: false, canGoBack: false, canGoForward: false };
  let visibility = options.visibility ?? 'visible';
  let listener;
  const change = patch => state = { ...state, ...patch, revision: state.revision + 1 };
  const count = name => calls.filter(call => call[0] === name).length;
  const last = name => calls.findLast(call => call[0] === name)?.[1];
  const h = await mountSession(t, {
    session: session(options.url ?? 'http://localhost:5173/app?mode=a#top'), profile: options.profile,
    setup({ window }) {
      Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => visibility });
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() { listener = undefined; } };
      window.__TAURI_INTERNALS__ = {
        transformCallback: fn => fn,
        async invoke(name, args) {
          if (!name.startsWith('preview_') && !['list_local_ports', 'sidecar_core_status'].includes(name)
            && args.event !== 'preview-state-changed') return;
          calls.push([name, args]);
          switch (name) {
            case 'sidecar_core_status': return options.sidecar?.() ?? { running: true, port: 17427 };
            case 'list_local_ports': return options.scan?.(args) ?? [port(5173, 'unknown'), port(4173), port(3001, 'medium'), port(6000, 'unknown', 'Docker')];
            case 'plugin:event|listen': listener = args.handler; return 1;
            case 'plugin:event|unlisten': listener = undefined; return;
            case 'preview_open': {
              await options.open?.();
              const ack = change({ ...args, mode: 'http', staticTitle: undefined, instance: state.instance + Number(!state.open || state.mode === 'static-html'), open: true, canGoBack: false, canGoForward: false });
              if (options.earlyState) listener?.({ payload: change(options.earlyState) });
              return ack;
            }
            case 'preview_open_static_html': {
              await options.openStatic?.();
              return change({ mode: 'static-html', instance: state.instance + 1, open: true, url: options.staticUrl,
                staticTitle: args.title, viewport: args.viewport, alwaysOnTop: args.alwaysOnTop, canGoBack: false, canGoForward: false });
            }
            case 'preview_capture_screenshot': return options.capture ? options.capture(args) : snapshotPacket(args);
            case 'preview_close': return change({ open: false, mode: 'http', staticTitle: undefined, url: undefined, alwaysOnTop: false, canGoBack: false, canGoForward: false });
            case 'preview_navigate': return change({ url: args.url, canGoBack: true, canGoForward: false });
            case 'preview_set_viewport': return change({ viewport: args.preset });
            case 'preview_set_always_on_top': return change({ alwaysOnTop: args.enabled });
            case 'preview_go_back': return change({ canGoBack: false, canGoForward: true });
            case 'preview_go_forward': return change({ canGoBack: true, canGoForward: false });
            case 'preview_status': case 'preview_reload': case 'preview_focus': return state;
            default: throw new Error('unexpected IPC ' + name);
          }
        },
      };
    },
  });
  h.app.client.uploadAttachment = async (file, name) => {
    uploads.push({ file, name });
    return { id: 'attachment-' + uploads.length, kind: 'image', name, mediaType: file.type, size: file.size };
  };
  h.app.client.sendStageInput = async (...args) => { sent.push(args); };
  return Object.assign(h, {
    native: calls, count, last, change, uploads, sent, state: () => state, emit: value => listener?.({ payload: value }),
    visibility(value) {
      visibility = value;
      h.window.document.dispatchEvent(new h.window.Event('visibilitychange'));
    },
  });
}

async function openPreview(h) {
  shortcut(h);
  await until(() => h.state().open && action(h, 'capture')?.disabled === false);
}

test('原生预览截图只进当前对话草稿，防连点，保留图片 MIME 与原始字节，不自动发送', async t => {
  const pending = deferred();
  const h = await desktop(t, { capture: () => pending.promise });
  await openPreview(h);
  const button = action(h, 'capture');
  assert.equal(button.title, '截图添加到对话');
  assert.equal(button.getAttribute('aria-label'), button.title);
  assert.ok(button.querySelector('.reicon-box svg[width="18"][height="18"][stroke-width="1.5"]'));
  button.click();
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  button.click();
  assert.equal(h.count('preview_capture_screenshot'), 1);
  const args = h.last('preview_capture_screenshot');
  assert.deepEqual(args, { expectedInstance: h.state().instance, expectedRevision: h.state().revision });
  assert.equal(h.uploads.length, 0);
  pending.resolve(snapshotPacket(args));
  await until(() => h.find('[data-composer-attachments="a"] .composer-attachment[data-state="ready"]'));
  assert.equal(h.find(notice).textContent, '已将预览截图添加到对话');
  assert.equal(button.disabled, false);
  assert.equal(h.uploads.length, 1);
  const { file, name } = h.uploads[0];
  assert.ok(file instanceof File);
  assert.equal(name, file.name);
  assert.match(name, /^预览截图-\d+\.png$/);
  assert.equal(file.type, 'image/png');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), png);
  assert.deepEqual(h.app.attachments.ids('a'), ['attachment-1']);
  assert.deepEqual(h.app.attachments.list('b'), []);
  assert.deepEqual(h.sent, []);
  action(h, 'close').click();
  await until(() => button.disabled);
  button.click();
  assert.equal(h.count('preview_capture_screenshot'), 1);
});

for (const [reason, change] of [
  ['切主机', h => { h.host.profile.hostId = 'host-2'; }],
  ['断线重连', h => { h.host.connectionGeneration++; }],
  ['切会话', h => h.app.focusTask('b')],
  ['新阶段', h => { h.app.current.stage.id = 'new-stage'; }],
  ['重试', h => { h.app.current.stage.attempts++; }],
  ['导航', h => h.emit(h.change({ url: 'https://example.org/next' }))],
  ['关窗', h => h.emit(h.change({ open: false }))],
  ['关预览 Tab', h => h.find('[data-wb-tab-close="preview"]').click()],
]) {
  test('截图未返回时' + reason + '：丢弃旧结果，不上传任何会话', async t => {
    const pending = deferred();
    const h = await desktop(t, { capture: () => pending.promise });
    await openPreview(h);
    action(h, 'capture').click();
    const args = h.last('preview_capture_screenshot');
    change(h);
    if (reason === '切会话' || reason === '关预览 Tab') {
      await until(() => h.count('preview_close') === 1); // 不能被异步截图占用的队列堵住。
    }
    pending.resolve(snapshotPacket(args));
    await tick();
    assert.match(h.root.textContent, /截图未添加/);
    assert.deepEqual(h.uploads, []);
    assert.deepEqual(h.app.attachments.list('a'), []);
    assert.deepEqual(h.app.attachments.list('b'), []);
    assert.deepEqual(h.sent, []);
  });
}

test('错误实例/修订、空图、非法 MIME、超 5 MiB 均拒绝；JPEG 临界大小可加入', async t => {
  const jpeg = new Uint8Array(MAX_IMAGE_BYTES);
  jpeg.set([0xff, 0xd8, 0xff]);
  const results = [
    args => snapshotPacket({ ...args, expectedInstance: 999 }),
    args => snapshotPacket({ ...args, expectedRevision: 999 }),
    args => snapshotPacket(args, []),
    args => snapshotPacket(args, png, 3),
    args => snapshotPacket(args, new Uint8Array(MAX_IMAGE_BYTES + 1)),
    args => snapshotPacket(args, jpeg, 2),
  ];
  const h = await desktop(t, { capture: args => results.shift()(args) });
  await openPreview(h);
  for (const expected of [/截图未添加/, /截图未添加/, /截图为空/, /格式无效/, /超过 5 MiB/]) {
    action(h, 'capture').click();
    await until(() => !action(h, 'capture').disabled);
    assert.match(h.find(notice).textContent, expected);
    assert.equal(h.uploads.length, 0);
  }
  action(h, 'capture').click();
  await until(() => h.uploads.length === 1);
  assert.equal(h.uploads[0].file.type, 'image/jpeg');
  assert.match(h.uploads[0].name, /\.jpg$/);
  assert.equal(h.uploads[0].file.size, MAX_IMAGE_BYTES);
  assert.deepEqual(h.sent, []);
});

test('截图期间草稿被其他附件占满，返回时复核上限，已满再点不请求截图', async t => {
  const pending = deferred();
  const h = await desktop(t, { capture: () => pending.promise });
  await openPreview(h);
  action(h, 'capture').click();
  h.app.attachments.add('a', Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, i) => new File(['x'], i + '.txt')), 'pick');
  pending.resolve(snapshotPacket(h.last('preview_capture_screenshot')));
  await until(() => !action(h, 'capture').disabled);
  assert.match(h.find(notice).textContent, /最多 10 个附件/);
  action(h, 'capture').click();
  assert.equal(h.count('preview_capture_screenshot'), 1);
  assert.equal(h.uploads.length, MAX_ATTACHMENTS_PER_MESSAGE);
  assert.ok(h.uploads.every(({ name }) => name.endsWith('.txt')));
  assert.deepEqual(h.sent, []);
});

test('静态预览读取未保存 HTML 草稿，禁用历史/外部，保留视口、置顶、截图；服务列表换回 HTTP', async t => {
  const h = await desktop(t, { staticUrl: 'http://127.0.0.1:51111/s/private' });
  await openPreview(h);
  const origin = prefs().origin;
  const before = h.state().instance;
  await h.app.openFile({ path: 'site/internal/<card>.HTML' });
  assert.equal(h.find(previewFile).textContent, '静态预览');
  const draft = '<h1>草稿</h1><script>document.title="not allowed"</script>';
  h.mount.onChange(draft, { canUndo: true, canRedo: false });
  h.find(previewFile).click();
  await until(() => h.find(staticLabel)?.hidden === false);
  assert.deepEqual(h.last('preview_open_static_html'), {
    title: '<card>.HTML', html: draft, viewport: 'responsive', alwaysOnTop: false,
  });
  assert.equal(h.find('[data-wb-tab="preview"]').getAttribute('aria-selected'), 'true');
  assert.ok(h.state().instance > before);
  assert.equal(h.find(staticLabel).textContent, '静态沙箱预览 · <card>.HTML（已禁用脚本与外链）');
  assert.equal(h.find(staticLabel + ' card'), null);
  assert.equal(h.find(address).value, '');
  assert.doesNotMatch(h.find(panel).innerHTML, /51111|\/s\/private|site\/internal|not allowed/);
  for (const name of ['back', 'forward', 'external']) {
    assert.ok(action(h, name).disabled && action(h, name).hidden);
    action(h, name).click();
  }
  const select = h.find('[data-preview-viewport]');
  select.value = 'tablet';
  select.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  action(h, 'pin').click();
  action(h, 'focus').click();
  await until(() => action(h, 'pin').getAttribute('aria-pressed') === 'true');
  assert.deepEqual(prefs(), { origin, viewport: 'tablet' });
  assert.equal(h.count('preview_focus'), 1);
  action(h, 'capture').click();
  await until(() => h.app.attachments.ids('a').length);
  assert.deepEqual(h.sent, []);
  action(h, 'service').click();
  await until(() => h.find(staticLabel).hidden && h.find(address).value.includes(':5173'));
  assert.deepEqual(h.last('preview_open'), { url: 'http://localhost:5173/app?mode=a#top', viewport: 'tablet', alwaysOnTop: true });
  assert.equal(action(h, 'external').disabled, false);
  assert.equal(action(h, 'back').hidden, false);
  assert.equal(h.count('preview_go_back') + h.count('preview_go_forward'), 0);
  assert.deepEqual(h.calls.filter(([name]) => name !== 'list'), [['GET', 'site/internal/<card>.HTML']]);
  const tab = h.app.workbench.tabs.find(tab => tab.kind === 'file');
  assert.equal(tab.dirty, true);
  assert.equal(tab.draftContent, draft);
});

test('完整 .htm 使用 sessionFile 缓冲区，地址栏切回动态，不保存临时来源；空草稿也能预览', async t => {
  const h = await desktop(t);
  await h.app.openFile({ path: 'docs/page.htm' });
  const text = h.mount.doc;
  h.find(previewFile).click();
  await until(() => h.state().mode === 'static-html' && !h.find(staticLabel).hidden);
  assert.equal(h.last('preview_open_static_html').html, text);
  assert.equal(prefs().origin, '');
  const input = h.find(address);
  input.focus();
  input.value = 'http://localhost:1420/app';
  h.key('Enter');
  await until(() => !h.find(notice).hidden);
  assert.equal(h.count('preview_open'), 0);
  input.value = 'https://example.org/new?private=1';
  h.key('Enter');
  await until(() => h.state().mode === 'http' && h.find(staticLabel).hidden);
  assert.equal(h.last('preview_open').url, input.value);
  assert.equal(prefs().origin, 'https://example.org');
  h.find('[data-wb-tab]:not([data-wb-tab="preview"])').click();
  h.mount.onChange('', { canUndo: true, canRedo: false });
  h.find(previewFile).click();
  await until(() => h.count('preview_open_static_html') === 2);
  assert.equal(h.last('preview_open_static_html').html, '');
  assert.equal(h.calls.filter(([method]) => method === 'GET').length, 1);
  assert.ok(!h.calls.some(([method]) => method === 'PUT'));
  h.host.profile.forceRemote = true;
  h.app.render();
  await until(() => h.count('preview_close') === 1);
  assert.equal(action(h, 'capture'), null);
});

test('静态预览截断禁用、按 UTF-8 字节限制草稿、非 HTML 与伪造点击不越权', async t => {
  const h = await desktop(t);
  await h.app.openFile({ path: 'data.svg' });
  assert.equal(h.find(previewFile), null);
  h.app.client.sessionFile = async (_stage, _attempt, path) => ({
    kind: 'text', path, size: 1_200_000, content: '<main>', truncated: true, writable: false, readOnlyReason: 'truncated',
  });
  await h.app.openFile({ path: 'large.html' });
  const button = h.find(previewFile);
  assert.ok(button.disabled);
  assert.equal(button.title, '文件已截断，请启动本地开发服务预览');
  assert.equal(h.find('[data-wb-readonly-bar]').textContent, button.title);
  button.disabled = false;
  button.click();
  assert.equal(h.find(panel), null);
  h.app.client.sessionFile = async (_stage, _attempt, path) => ({
    kind: 'text', path, content: '', size: 0, writable: true, etag: 'e',
  });
  await h.app.openFile({ path: 'draft.html' });
  h.mount.onChange('文'.repeat(700_000), { canUndo: true, canRedo: false });
  h.find(previewFile).click();
  assert.match(h.find('.desktop-open-status').textContent, /2 MiB/);
  h.host.connectionGeneration++;
  h.find(previewFile).click();
  await tick();
  assert.equal(h.count('preview_open_static_html'), 0);
  assert.equal(h.find(panel), null);
});

test('首次侧车端口核验期间改选静态文件，迟到的服务入口不能覆盖文档', async t => {
  const sidecar = deferred();
  const h = await desktop(t, { sidecar: () => sidecar.promise });
  h.find(primary).click();
  assert.equal(h.count('preview_open'), 0);
  await h.app.openFile({ path: 'docs/demo.html' });
  h.find(previewFile).click();
  await until(() => h.state().mode === 'static-html');
  sidecar.resolve({ running: true, port: 17427 });
  await until(() => action(h, 'service') && !action(h, 'scan').disabled);
  assert.equal(h.count('preview_open'), 0);
  assert.equal(h.state().mode, 'static-html');
  assert.equal(h.find(staticLabel + ' bdi').textContent, 'demo.html');
});

test('静态预览创建中切会话：旧窗完成后先释放，迟到状态不得写入新偏好', async t => {
  const pending = deferred();
  const h = await desktop(t, { openStatic: () => pending.promise });
  await h.app.openFile({ path: 'site/page.html' });
  h.find(previewFile).click();
  await until(() => h.count('preview_open_static_html') === 1);
  h.app.focusTask('b');
  assert.equal(h.find(panel), null);
  pending.resolve();
  await until(() => h.count('preview_close') === 1);
  assert.equal(h.state().open, false);
  assert.equal(prefs(), null);
});

test('静态截图尚未返回时选择服务：即使动态窗尚未回执，也不会上传旧文档的截图', async t => {
  const shot = deferred(), opening = deferred();
  const h = await desktop(t, { capture: () => shot.promise, open: () => opening.promise });
  await h.app.openFile({ path: 'draft.html' });
  h.find(previewFile).click();
  await until(() => h.state().mode === 'static-html' && action(h, 'service') && !action(h, 'capture').disabled);
  action(h, 'capture').click();
  const args = h.last('preview_capture_screenshot');
  action(h, 'service').click();
  try {
    await until(() => h.count('preview_open') === 1);
    assert.equal(h.state().instance, args.expectedInstance);
    shot.resolve(snapshotPacket(args));
    await until(() => !action(h, 'capture').disabled);
    assert.match(h.find(notice).textContent, /截图未添加/);
    assert.deepEqual(h.uploads, []);
    assert.deepEqual(h.sent, []);
  } finally {
    opening.resolve();
  }
  await until(() => h.state().mode === 'http');
});

test('可信同机前台合并扫描；本机其他端口默认收起，顶栏仍为一个入口，操作前不打开网页', async t => {
  const h = await desktop(t, { visibility: 'hidden', url: 'http://localhost:17427/api', profile: { localHostConfirmed: true, baseUrl: 'http://127.0.0.1:49310' } });
  assert.deepEqual(h.native, []);
  h.visibility('visible');
  await until(() => h.find(primary).textContent.includes(':4173'));
  assert.equal(h.root.querySelectorAll(primary).length, 1);
  assert.deepEqual(h.last('list_local_ports'), { worktree: '/wt/a', excludedPorts: [49310, 17427], force: false });
  assert.equal(h.count('preview_open'), 0);
  h.find(arrow).click();
  assert.match(h.menu().textContent, /会话服务.*当前工作区.*工作区父进程.*本机其他端口/s);
  assert.doesNotMatch(h.menu().textContent, /17427|5173|6000/);
  h.action('other').click();
  assert.match(h.find('[data-context-submenu]').textContent, /6000/);
  h.find('[data-preview-copy="3"]').click();
  assert.deepEqual(h.copied, ['http://127.0.0.1:6000/']);
  h.find(arrow).click();
  h.find('[data-preview-external="0"]').click();
  assert.deepEqual(h.calls, [['url', 'http://127.0.0.1:4173/']]);
  assert.equal(h.count('preview_open'), 0);
  h.find(primary).click();
  await until(() => h.state().open);
  assert.deepEqual(h.last('preview_open'), { url: 'http://127.0.0.1:4173/', viewport: 'responsive', alwaysOnTop: false });
  assert.equal(h.count('list_local_ports'), 1);
  assert.equal(h.find('[data-wb-tab="preview"]').getAttribute('aria-selected'), 'true');
  assert.equal(h.find('[data-wb-toggle-tree]').hidden, true);
  assert.equal(h.find('[data-preview-other]').open, false);
  assert.equal(h.find('[data-preview-other]').hidden, false);
  assert.equal(h.find('[data-preview-count]').textContent, '2');
  assert.equal(h.find('[data-preview-other] [data-preview-index]'), null);
  assert.ok(h.find(panel + ' .reicon-box svg[width="18"][stroke-width="1.5"]'));
  h.find('[data-preview-other] summary').click();
  await until(() => h.find('[data-preview-other] [data-preview-action="service"]'));
  h.find('[data-preview-other] [data-preview-action="service"]').click();
  await until(() => h.last('preview_navigate')?.url === 'http://127.0.0.1:5173/');
  h.find('[data-preview-other] [data-preview-action="copy"]').click();
  assert.equal(h.copied.at(-1), 'http://127.0.0.1:5173/');
  const service = h.find('[data-preview-other] [data-preview-action="service"]');
  service.focus();
  action(h, 'scan').click();
  await until(() => h.last('list_local_ports')?.force === true);
  await until(() => !action(h, 'scan').disabled);
  assert.ok(h.find('[data-preview-other]').open);
  assert.equal(h.window.document.activeElement, service, '相同采样不替换正在操作的按钮');
  h.visibility('hidden');
  action(h, 'scan').click();
  assert.equal(h.count('list_local_ports'), 2);
});

test('首次侧车端口尚未核实不能打开；采样失败仍保留输出候选且能主动重试', async t => {
  const sidecar = deferred();
  let fails = true;
  const h = await desktop(t, {
    url: 'http://localhost:17427/private http://localhost:5173/demo',
    sidecar: () => sidecar.promise,
    scan: () => {
      if (fails) throw new Error('permission denied');
      return [port(9001)];
    },
  });
  shortcut(h);
  assert.doesNotMatch(h.find(primary).textContent, /17427/);
  assert.equal(h.count('preview_open'), 0);
  sidecar.resolve({ running: true, port: 17427 });
  await until(() => h.find(address)?.value.endsWith('/demo'));
  assert.equal(h.last('preview_open').url, 'http://localhost:5173/demo');
  assert.doesNotMatch(h.find(panel).textContent, /17427/);
  assert.match(h.find('[data-preview-notice]').textContent, /重新扫描/);
  fails = false;
  action(h, 'scan').click();
  await until(() => h.find(panel).textContent.includes('9001'));
  assert.equal(h.last('list_local_ports').force, true);
  assert.ok(h.find('[data-preview-notice]').hidden);
});

test('原生跳转早于开窗回执仍采用真实 URL；再次点击端口恢复并聚焦原窗口，关闭 Tab 回收一次', async t => {
  const h = await desktop(t, { earlyState: { url: 'https://example.org/redirect?private#tab' } });
  shortcut(h);
  await until(() => h.find(address)?.value.includes('/redirect'));
  assert.deepEqual(prefs(), { origin: 'https://example.org', viewport: 'responsive' });
  const original = h.state().instance;
  h.find(primary).click();
  await until(() => h.count('preview_open') === 2);
  assert.equal(h.state().instance, original);
  h.emit(h.change({ url: 'http://localhost:5173/app?mode=a#top' }));
  h.find(primary).click();
  await until(() => h.count('preview_focus') === 1);
  h.find('[data-wb-tab-close="preview"]').click();
  await until(() => h.count('preview_close') === 1);
  assert.equal(h.window.document.activeElement, h.find(primary));
});

test('只有未知端口时图标与快捷键都不擅自打开；快照移除会话后销毁预览', async t => {
  const h = await desktop(t, { url: '', scan: () => [port(6099, 'unknown', 'com.docker.backend')] });
  shortcut(h);
  await until(() => h.find('[data-preview-count]')?.textContent === '1');
  assert.equal(h.find(primary).textContent.trim(), '');
  h.find(primary).click();
  assert.ok(!h.find('[data-preview-other]').open);
  assert.equal(h.count('preview_open'), 0);
  h.find('[data-preview-other] summary').click();
  await until(() => action(h, 'service'));
  action(h, 'service').click();
  await until(() => h.state().open);
  h.app.data.items = h.app.data.items.filter(item => item.workItem.id !== 'a');
  h.app.render();
  await until(() => h.count('preview_close') === 1);
  assert.equal(h.find(panel), null);
  assert.equal(h.count('plugin:event|unlisten'), 1);
});

test('原生控制条：地址、真实历史、视口、置顶、事件乱序与脱敏偏好；关窗不等于关 Tab', async t => {
  const h = await desktop(t, { url: 'http://0.0.0.0:5173/demo?code=private#hero' });
  assert.ok(shortcut(h).defaultPrevented);
  await until(() => h.find(address)?.value.includes('/demo'));
  const input = h.find(address);
  assert.equal(input.value, 'http://127.0.0.1:5173/demo?code=private#hero');
  assert.deepEqual(prefs(), { origin: 'http://127.0.0.1:5173', viewport: 'responsive' });
  assert.deepEqual(h.last('plugin:event|listen').target, { kind: 'AnyLabel', label: 'main' });
  assert.equal(action(h, 'back').disabled, true);
  shortcut(h);
  await until(() => h.count('preview_focus') === 1);
  assert.equal(h.count('preview_open'), 1);
  assert.equal(h.root.querySelectorAll('[data-wb-tab="preview"]').length, 1);
  input.focus();
  input.value = 'http://user@example.org:8080';
  h.key('Enter');
  await until(() => !h.find('[data-preview-notice]').hidden);
  assert.equal(h.count('preview_navigate'), 0);
  input.value = 'https://example.org/doc?internal=1#heading';
  h.key('Enter', { isComposing: true });
  assert.equal(h.count('preview_navigate'), 0);
  h.key('Enter');
  await until(() => !action(h, 'back').disabled);
  assert.deepEqual(h.last('preview_navigate'), { url: 'https://example.org/doc?internal=1#heading' });
  const older = h.state();
  input.value = 'draft in progress';
  h.emit(h.change({ url: 'https://example.org/final?q=2#tab' }));
  assert.equal(input.value, 'draft in progress', 'editing must survive a native navigation event');
  h.change({ url: 'https://example.org/spa?q=3#tab' });
  input.blur();
  await until(() => input.value.includes('/spa'));
  h.emit(older);
  h.emit({ ...older, instance: 999, revision: 800 });
  assert.equal(input.value, 'https://example.org/spa?q=3#tab');
  assert.equal(h.count('preview_status'), 1);
  action(h, 'back').click();
  await until(() => !action(h, 'forward').disabled);
  action(h, 'forward').click();
  action(h, 'reload').click();
  const select = h.find('[data-preview-viewport]');
  assert.deepEqual([...select.options].map(o => o.textContent), ['自适应', '桌面 1280', '平板 768', '手机 390']);
  select.value = 'mobile';
  select.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  action(h, 'pin').click();
  await until(() => action(h, 'pin').getAttribute('aria-pressed') === 'true');
  assert.equal(h.count('preview_go_forward'), 1);
  assert.equal(h.count('preview_reload'), 1);
  assert.deepEqual(h.last('preview_set_viewport'), { preset: 'mobile' });
  assert.deepEqual(h.last('preview_set_always_on_top'), { enabled: true });
  assert.deepEqual(prefs(), { origin: 'https://example.org', viewport: 'mobile' });
  action(h, 'external').click();
  assert.deepEqual(h.calls.at(-1), ['url', 'https://example.org/spa?q=3#tab']);
  action(h, 'focus').click();
  action(h, 'close').click();
  await until(() => action(h, 'focus').disabled);
  assert.equal(h.count('preview_focus'), 2);
  assert.ok(h.find(panel));
  assert.equal(input.value, 'https://example.org');
  action(h, 'open').click();
  await until(() => h.count('preview_open') === 2);
  assert.deepEqual(h.last('preview_open'), { url: 'https://example.org', viewport: 'mobile', alwaysOnTop: false });
  await tick();
  h.emit(h.change({ open: false, url: undefined, canGoBack: false, canGoForward: false }));
  assert.ok(action(h, 'close').disabled);
  h.find('[data-wb-tab-close="preview"]').click();
  assert.equal(h.find(panel), null);
  await until(() => h.count('plugin:event|unlisten') === 1);
});

test('顶栏菜单可选择实际路由，折叠的端口不自动导航；预览 Tab 切换保留窗口，淘汰触发回收', async t => {
  const h = await desktop(t, { url: 'http://[::]:5173/docs http://[::1]:5173/about' });
  await until(() => h.count('list_local_ports') > 0);
  h.find(arrow).click();
  assert.match(h.menu().textContent, /会话输出/);
  h.find('[data-preview-open="1"]').click();
  await until(() => h.state().open);
  assert.equal(h.last('preview_open').url, 'http://[::1]:5173/about');
  const previewTab = { kind: 'preview', id: previewTabId() };
  assert.equal(workbenchTabLabel(previewTab), '预览');
  assert.equal(workbenchTabTitle(previewTab), '预览控制');
  const dirty = { kind: 'file', id: 'file:dirty', ref: { path: 'dirty' }, dirty: true };
  const push = tab => h.app.setWorkbenchState(upsertWorkbenchTab(h.app.workbench, tab));
  push(dirty);
  assert.equal(h.find(panel).hidden, true);
  assert.equal(h.count('preview_close'), 0);
  h.find('[data-wb-tab="preview"]').click();
  assert.equal(h.find(panel).hidden, false);
  assert.equal(h.count('preview_open'), 1);
  for (let i = 0; i < 11; i++) push({ kind: 'diff', id: 'diff:' + i, loading: true });
  await until(() => h.count('preview_close') === 1);
  assert.equal(h.app.workbench.tabs.length, 12);
  assert.equal(h.find(panel), null);
  assert.ok(h.app.workbench.tabs.includes(dirty));
});

test('扫描和创建窗口未完成时切换会话：立即卸载，旧事件/结果作废，旧关闭先于下一次打开', async t => {
  const pendingScan = deferred();
  const pendingOpen = deferred();
  const h = await desktop(t, {
    scan: args => args.worktree === '/wt/a' ? pendingScan.promise : [port(8100)],
    open: () => pendingOpen.promise,
  });
  h.find(primary).click();
  await until(() => h.count('preview_open') === 1);
  h.app.focusTask('b');
  assert.equal(h.find(panel), null);
  await until(() => h.find(primary).textContent.includes(':8100'));
  pendingScan.resolve([port(8800)]);
  await tick();
  assert.doesNotMatch(h.find(primary).textContent, /8800/);
  h.find(primary).click();
  pendingOpen.resolve();
  await until(() => h.find(address)?.value.includes(':8100'));
  assert.deepEqual(h.native.filter(([name]) => name.startsWith('preview_')).map(([name]) => name), [
    'preview_open', 'preview_close', 'preview_open',
  ]);
  assert.deepEqual(prefs(), { origin: 'http://127.0.0.1:8100', viewport: 'responsive' });
  h.find('[data-wb-close]').click();
  await until(() => h.count('preview_close') === 2);
});

test('扫描前重读连接、可见性，扫描后再核对 scope；代次变更后旧控件不能导航或保存偏好', async t => {
  const sidecar = deferred();
  const pending = deferred();
  const h = await desktop(t, { sidecar: () => sidecar.promise, scan: () => pending.promise, url: '' });
  h.visibility('hidden');
  sidecar.resolve({ running: true, port: 17422 });
  await tick();
  assert.equal(h.count('list_local_ports'), 0);
  h.visibility('visible');
  await until(() => h.count('list_local_ports') === 1);
  h.find(primary).click();
  assert.ok(h.find(panel));
  assert.equal(h.count('preview_open'), 0);
  h.host.connectionGeneration++;
  pending.resolve([port(4300)]);
  await tick();
  assert.equal(h.find(primary).textContent.trim(), '');
  h.find(address).focus();
  h.find(address).value = 'https://example.org/';
  h.key('Enter');
  await tick();
  assert.equal(h.count('preview_open'), 0);
  assert.equal(prefs(), null);
});

test('退到后台后到达的扫描不入列表；同会话新尝试与卸载工作区撤销历史归属', async t => {
  const stale = deferred();
  let scans = 0;
  const h = await desktop(t, { url: '', scan: () => ++scans === 1 ? stale.promise : [port(5000 + scans)] });
  await until(() => scans === 1);
  h.visibility('hidden');
  stale.resolve([port(5001)]);
  await tick();
  assert.equal(h.find(primary).textContent.trim(), '');
  h.visibility('visible');
  await until(() => h.find(primary).textContent.includes(':5002'));
  h.find(primary).click();
  await until(() => h.state().open);
  const item = h.app.data.items.find(item => item.workItem.id === 'a');
  item.stage.attempts++;
  item.session.attempt++;
  h.app.render();
  await until(() => h.count('preview_close') === 1 && h.find(primary).textContent.includes(':5003'));
  assert.doesNotMatch(h.find(panel).textContent, /5001|5002/);
  h.find(primary).click();
  await until(() => h.state().open);
  item.session.workspace.state = 'unloaded';
  h.app.render();
  await until(() => h.count('preview_close') === 2);
  assert.doesNotMatch(h.find(panel).textContent, /5003/);
  h.visibility('hidden');
  h.visibility('visible');
  await tick();
  assert.equal(scans, 3);
});

test('切至远端、断开以及卸载时，原生状态监听和实例随作用域释放', async t => {
  const h = await desktop(t);
  shortcut(h);
  await until(() => h.state().open);
  const old = h.state();
  h.host.profile.forceRemote = true;
  h.app.render();
  await until(() => h.count('preview_close') === 1);
  assert.match(h.find(panel).textContent, /远端主机不支持本机预览窗，可复制地址手动隧道访问/);
  h.emit({ ...old, revision: 999, url: 'https://stale.invalid/' });
  assert.doesNotMatch(h.find(panel).textContent, /stale.invalid/);
  h.host.profile.forceRemote = false;
  h.app.render();
  shortcut(h);
  await until(() => h.state().open);
  h.app.state = { kind: 'connecting' };
  h.app.render();
  await until(() => h.count('preview_close') === 2);
  assert.equal(h.find(address), null);
  h.app.state = { kind: 'live' };
  h.app.render();
  shortcut(h);
  await until(() => h.state().open);
  h.app.stop();
  await until(() => h.count('preview_close') === 3);
});

for (const profile of [{ forceRemote: true }, { authKind: 'device' }, { baseUrl: 'http://localhost:17430' }]) {
  test('远端/设备/未确认隧道不扫描、不调预览 IPC，可复制：' + JSON.stringify(profile), async t => {
    const h = await desktop(t, { profile });
    shortcut(h);
    h.find('[data-preview-panel]').click();
    assert.match(h.find(panel).textContent, /远端主机不支持本机预览窗，可复制地址手动隧道访问/);
    assert.equal(h.find(address), null);
    action(h, 'copy').click();
    assert.deepEqual(h.copied, ['http://localhost:5173/app?mode=a#top']);
    h.visibility('hidden');
    h.visibility('visible');
    await tick();
    assert.deepEqual(h.native, []);
    assert.deepEqual(h.calls, []);
    assert.equal(action(h, 'capture'), null);
    await h.app.openFile({ path: 'docs/preview.html' });
    assert.equal(h.find(previewFile), null);
    h.app.sessionOpen.previewHost.openStaticHtml(h.app.workbench.tabs.find(tab => tab.kind === 'file'));
    await tick();
    assert.deepEqual(h.native, []);
  });
}

test('浏览器调试态仅由用户打开系统新标签，拒绝内部地址与 userinfo，Esc 退出 Tab', async t => {
  const h = await mountSession(t, { session: session('http://localhost:3000/path') });
  h.find(primary).click();
  h.find('[data-preview-panel]').click();
  assert.equal(action(h, 'open').title, '在系统浏览器新标签页打开');
  assert.equal(h.find('[data-preview-viewport]'), null);
  assert.equal(action(h, 'capture'), null);
  action(h, 'service').click();
  assert.deepEqual(h.calls, [['url', 'http://localhost:3000/path']]);
  h.find(address).focus();
  h.find(address).value = 'https://user@example.org/';
  h.key('Enter');
  await until(() => !h.find('[data-preview-notice]').hidden);
  assert.equal(h.calls.length, 1);
  h.find(address).value = 'https://example.org/docs';
  h.key('Enter');
  assert.deepEqual(h.calls.at(-1), ['url', 'https://example.org/docs']);
  h.key('Escape');
  assert.ok(h.find(panel));
  h.key('Escape');
  assert.equal(h.find(panel), null);
  await h.app.openFile({ path: 'browser.htm' });
  assert.equal(h.find(previewFile), null);
  h.app.sessionOpen.previewHost.openStaticHtml(h.app.workbench.tabs.find(tab => tab.kind === 'file'));
  assert.equal(h.find(panel), null);
});
