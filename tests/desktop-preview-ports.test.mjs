import test from 'node:test';
import assert from 'node:assert/strict';
import { applySessionStreamPatch } from '../desktop/src/cockpit.ts';
import { isLocalHostContext } from '../desktop/src/hosts.ts';
import {
  extractPreviewUrls, mergePreviewPorts, previewAddress, previewExcludedPorts, PreviewPorts, previewScopeKey, scopedPreview,
} from '../desktop/src/preview-ports.ts';
import { mountSession, until } from './helpers/desktop-session-open.mjs';

const scope = { hostId: 'one', connectionGeneration: 1, workItemId: 'w', stageId: 's', attempt: 1, coreUrl: 'http://127.0.0.1:7420' };
const round = (output, extra = {}) => ({
  number: 1, state: 'running', inputs: [{ text: 'http://localhost:4001' }],
  steps: [
    { id: 'hidden', kind: 'reasoning', text: 'http://localhost:4002', output: 'http://localhost:4003' },
    { id: 'run', kind: 'command', name: 'npm run dev', input: { command: 'http://localhost:4004' }, output },
  ], ...extra,
});
const keys = { code: 'KeyB', metaKey: true, altKey: true };
const preview = '[data-session-preview]';

test('双通道按端口提升置信度，保留会话中的多条实际路由，过滤核心、Sidecar、开发端与非回环数据', () => {
  const excluded = previewExcludedPorts('http://127.0.0.1:57234', 17429);
  assert.deepEqual(excluded, [57234, 17429]);
  assert.deepEqual(previewExcludedPorts('http://localhost:17429', 17429), [17429]);
  const output = extractPreviewUrls('http://localhost:3000/a?x=1 https://[::1]:3000/b http://localhost:17429');
  const scan = (port, confidence = 'unknown') => ({ url: 'http://127.0.0.1:' + port + '/', port, listening: true, confidence, processName: 'node' });
  const local = [scan(3000), scan(3200, 'medium'), scan(3100, 'high'), scan(3300), scan(17429), scan(57234), scan(1420),
    { ...scan(3400), listening: false }, { ...scan(3500), url: 'http://external.invalid:3500/' }, { ...scan(3555), port: 3333 }];
  const groups = mergePreviewPorts(output, local, excluded);
  assert.deepEqual(groups.session.map(p => [p.url, p.source, p.confidence]), [
    ['http://localhost:3000/a?x=1', '会话输出', 'medium'],
    ['https://[::1]:3000/b', '会话输出', 'medium'],
    ['http://127.0.0.1:3100/', '当前工作区', 'high'],
    ['http://127.0.0.1:3200/', '工作区父进程', 'medium'],
  ]);
  assert.deepEqual(groups.other.map(p => p.port), [3300]);
  assert.deepEqual(mergePreviewPorts([], local, excluded).other.map(p => p.port), [3000, 3300], '输出快照替换后不永久提权');
  assert.notEqual(previewScopeKey(scope), previewScopeKey({ ...scope, coreUrl: 'http://localhost:17429' }));
});

test('地址栏只接受安全 web URL；监听地址转换后仍限制内部端点', () => {
  const excluded = [7420, 17423];
  const policy = scopedPreview(() => true);
  for (const raw of ['http://localhost:7420', 'http://[::]:17423', 'http://127.1:1420', 'http://localhost:0',
    'http://ipc.localhost', 'https://tauri.localhost', 'http://@localhost:123', 'https://user@example.com',
    'http://localhost..:1420', 'http://[::ffff:7f00:1]:1420', 'https://example.org/' + '页'.repeat(512),
    'armil://session/a', 'agent-os://task/1', 'javascript:void(0)', 'tauri://localhost/', 'file:///index.html',
    'data:text/html,hello', 'https://example.org/\u0085', 'https://example.org/' + 'a'.repeat(4096)]) {
    assert.equal(previewAddress(raw, excluded), undefined, raw.slice(0, 64));
    assert.throws(() => policy.address(raw, excluded), /HTTP/);
  }
  assert.equal(policy.address('https://0.0.0.0:5173/test', excluded), 'https://127.0.0.1:5173/test');
  assert.equal(policy.address('https://example.org/path?q=ok#demo', excluded), 'https://example.org/path?q=ok#demo');
  assert.throws(() => scopedPreview(() => false).address('https://example.org/', excluded), /远端/);
});

test('输出解析：剥离 ANSI / 中英文尾标点，支持回环 IPv6 和监听地址，路径与查询原样保留', () => {
  const urls = extractPreviewUrls([
    '\u001b[1mLocal:\u001b[0m \u001b[36mhttp://local\u001b[32mhost:5173/\u001b[0m，按回车。',
    'Docs: [api](https://127.0.0.1:8443/v1?x=1&lang=en#top).',
    '（http://[::1]:8080/页面）。 http://[::]:3001； http://0.0.0.0:3000/app! ',
    '\u001b]8;;http://localhost:9876\u001b\\点击\u001b]8;;\u001b\\',
  ].join('\n'));
  assert.deepEqual(urls, [
    { url: 'http://localhost:5173/', port: 5173, listening: false },
    { url: 'https://127.0.0.1:8443/v1?x=1&lang=en#top', port: 8443, listening: false },
    { url: 'http://[::1]:8080/页面', port: 8080, listening: false },
    { url: 'http://[::]:3001', port: 3001, listening: true },
    { url: 'http://0.0.0.0:3000/app', port: 3000, listening: true },
  ]);
});

test('显式端口与严格 URL：拒绝 userinfo、伪回环、错误协议、越界端口和过长地址', () => {
  for (const raw of [
    'http://person:pass@localhost:5173/', 'http://localhost:5173@evil.invalid/', 'http://@localhost:8080',
    'http://name%40example@127.0.0.1:1234', 'http://[::1]:1234@evil.invalid',
    'http://localhost.example.com:3210', 'https://example.com:4443', 'ftp://localhost:8080',
    'http://tauri.localhost:8080', 'http://ipc.localhost:80', 'http://localhost:3000/' + '页'.repeat(512),
    'http://localhost:65536', 'http://localhost:0', 'http://localhost:123abc', 'http://localhost',
    'http://localhost:1234/' + 'a'.repeat(4096),
  ]) assert.deepEqual(extractPreviewUrls(raw), [], raw.slice(0, 64));
  assert.deepEqual(extractPreviewUrls('http://localhost:80/ https://[::1]:443/ http://127.0.0.2:65535').map(p => p.port), [80, 443, 65535]);
});

test('按实际核心端口排除所有同机别名与开发前端，不误删整个 Sidecar 候选范围', () => {
  for (const port of [7420, 17420, 17436, 17460, 52987]) {
    const text = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]'].map(host => 'http://' + host + ':' + port + '/api').join(' ');
    const found = extractPreviewUrls(text + ' http://localhost:1420 http://127.0.0.1:1420 http://localhost:5173', 'http://127.0.0.1:' + port);
    assert.deepEqual(found.map(p => p.port), [5173]);
  }
  assert.equal(extractPreviewUrls('http://localhost:17422', 'http://localhost:17423')[0].port, 17422);
});

test('只读合并后输出：跨 chunk 修正不完整端口、替换重连快照、删除步骤、跨主机/尝试清理', () => {
  const index = new PreviewPorts();
  const initial = 'x'.repeat(120000) + '\n\u001b[3';
  let item = { stage: { attempts: 1 }, session: { rounds: [round(initial)] } };
  const update = () => index.update(scope, item.session.rounds);
  assert.deepEqual(update(), []);
  const append = value => {
    const previous = item.session.rounds[0].steps[1].output;
    const patch = {
      revision: 2, attempt: 1, state: 'running', approvals: [], pendingInputs: [], totalRounds: 1,
      round: { number: 1, state: 'running', inputs: [], steps: [
        { id: 'hidden', same: true, keepText: true, keepOutput: true },
        { id: 'run', same: true, outputAppend: { at: previous.length, value } },
      ] },
    };
    item = applySessionStreamPatch(item, patch);
    return update();
  };
  assert.deepEqual(append('2mhttp://loc'), []);
  assert.deepEqual(append('alhost:51').map(p => p.port), [51]);
  assert.deepEqual(append('73/test\u001b[0m。').map(p => p.url), ['http://localhost:5173/test']);
  assert.deepEqual(append(' http://localhost:3123/').map(p => p.port), [5173, 3123]);
  assert.equal(update(), update(), '同一合并帧直接复用索引结果');
  const replacement = [round('http://localhost:6199', { conclusion: '服务 http://localhost:6199' })];
  assert.deepEqual(index.update(scope, replacement).map(p => p.port), [6199]);
  assert.deepEqual(index.update(scope, [round('')]), []);
  for (const changed of [{ hostId: 'two' }, { connectionGeneration: 9 }, { workItemId: 'new' }, { stageId: 's2' }, { attempt: 2 }]) {
    assert.notEqual(previewScopeKey(scope), previewScopeKey({ ...scope, ...changed }));
    assert.deepEqual(index.update(scope, replacement).map(p => p.port), [6199]);
    assert.deepEqual(index.update({ ...scope, ...changed }, []), []);
  }
  assert.deepEqual(index.update(scope, [round('', { steps: [{ id: 'answer', kind: 'text', text: 'http://localhost:5321' }] })]).map(p => p.port), [5321]);
});

test('跨片 ANSI 控制序列不泄露隐藏链接，协议与 URL 拆到任意字符都能重新拼回', () => {
  const index = new PreviewPorts();
  const output = 'x'.repeat(80_000) + ' \x1b]2;progress: http://localhost:6101/hidden\x1b\\'
    + ' https://local\x1b[32mhost:5544/page\x1b[0m，http://[::1]:9090。';
  for (let i = 80_001; i <= output.length; i++) {
    const merged = output.slice(0, i);
    const ports = index.update(scope, [round(merged)]);
    assert.deepEqual(ports, extractPreviewUrls(merged), '增量与整段解析必须一致：' + i);
    assert.ok(!ports.some(entry => entry.port === 6101));
  }
  assert.deepEqual(index.update(scope, [round(output)]).map(p => p.port), [5544, 9090]);
});

test('scopedPreview 点击时再核验同机身份；设备令牌、强制远端、未知转发不能借普通链接或预览打开回环', async () => {
  const calls = [];
  const browser = async url => { calls.push(url); };
  const profile = { baseUrl: 'http://127.0.0.1:7420', authKind: 'admin' };
  let current = profile;
  const preview = scopedPreview(() => isLocalHostContext(current));
  assert.deepEqual(calls, []);
  await preview.open('http://0.0.0.0:5173/path?one=1#tab', browser);
  await preview.open('http://[::]:8123/', browser);
  await preview.openLink('https://[::1]:9000', browser);
  assert.deepEqual(calls, ['http://127.0.0.1:5173/path?one=1#tab', 'http://[::1]:8123/', 'https://[::1]:9000']);
  await assert.rejects(preview.open('http://localhost:7420', browser));
  await assert.rejects(preview.open('http://user:pass@localhost:5173', browser));
  for (const config of [{ forceRemote: true }, { authKind: 'device' }, { baseUrl: 'https://remote.invalid' }, { baseUrl: 'http://localhost:17430' }]) {
    current = { ...profile, ...config };
    assert.equal(preview.canOpen, false);
    for (const host of ['localhost', 'localhost.', 'foo.localhost', '127.0.0.1', '127.1', '127.0.0.2', '0.0.0.0', '[::1]', '[::]', '[::ffff:127.0.0.1]']) {
      await assert.rejects(preview.open('http://' + host + ':5173', browser), /远端/);
      await assert.rejects(preview.openLink('http://' + host + ':5173', browser), /远端/);
    }
  }
  assert.equal(calls.length, 3);
  await preview.openLink('https://example.com/path', browser);
  assert.equal(calls.at(-1), 'https://example.com/path');
  current = { ...profile, baseUrl: 'http://localhost:17430', localHostConfirmed: true };
  assert.equal(preview.canOpen, true);
});

test('顶栏无服务时仅图标；接收 session.patch 后单入口，⌘⌥B 按物理键位打开，复制/打开都要求用户动作', async t => {
  const h = await mountSession(t, { stream: true, session: { state: 'running', rounds: [round('http://local')] } });
  await until(() => h.streams.has('sa'));
  assert.ok(h.find(preview + ' .reicon-box svg[width="18"][stroke-width="1.5"]'));
  assert.equal(h.find(preview).textContent.trim(), '');
  h.find(preview).click();
  assert.match(h.menu().textContent, /尚未发现服务地址/);
  h.key('Escape');
  h.send('sa', 'session.patch', {
    revision: 2, attempt: 1, state: 'running', totalRounds: 1, pendingInputs: [], approvals: [],
    round: { number: 1, state: 'running', inputs: [], steps: [
      { id: 'run', same: true, outputAppend: { at: 'http://local'.length, value: 'host:5173/ http://[::]:7000/demo' } },
    ] },
  });
  await until(() => h.find(preview).textContent.includes(':5173'));
  assert.equal(h.root.querySelectorAll(preview).length, 1);
  assert.doesNotMatch(h.find(preview).textContent, /7000/);
  h.key('b', { ...keys, code: 'KeyV' });
  h.key('∫', { ...keys, isComposing: true });
  h.key('∫', { ...keys, keyCode: 229 });
  assert.equal(h.menu(), null);
  const dialog = document.createElement('dialog');
  dialog.open = true; h.root.append(dialog);
  h.key('∫', keys);
  assert.equal(h.menu(), null);
  dialog.open = false;
  assert.ok(h.key('∫', keys).defaultPrevented);
  assert.equal(h.menu().querySelectorAll('[data-preview-open]').length, 2);
  assert.match(h.menu().textContent, /监听地址/);
  assert.deepEqual(h.calls, []);
  h.find('[data-preview-copy="1"]').click();
  assert.deepEqual(h.copied, ['http://[::]:7000/demo']);
  h.find(preview).click();
  h.find('[data-preview-open="1"]').click();
  assert.deepEqual(h.calls, [['url', 'http://[::1]:7000/demo']]);
  h.find(preview).click();
  const outgoing = h.find('[data-preview-open="1"]');
  const incoming = structuredClone(h.item);
  incoming.session.rounds = [round('http://localhost:8011/')];
  h.send('sa', 'session.snapshot', { item: incoming, revision: 3 });
  await until(() => h.find(preview).textContent.includes(':8011'));
  assert.equal(h.menu(), null, '重连快照不能留着已不存在的服务菜单');
  outgoing.click();
  assert.equal(h.calls.length, 1);
  h.find(preview).click();
  assert.doesNotMatch(h.menu().textContent, /5173|7000/);
  const stale = h.find('[data-preview-open]');
  h.app.focusTask('b');
  assert.equal(h.menu(), null);
  assert.equal(h.find(preview).textContent.trim(), '');
  stale.click();
  assert.equal(h.calls.length, 1);
});

test('远端仅显示带来源的复制菜单，回复中的监听链接也不能绕开；公网链接仍走系统浏览器', async t => {
  const h = await mountSession(t, { profile: { baseUrl: 'https://remote.invalid' }, session: { rounds: [
    round('http://localhost:3000', { conclusion: '[监听](http://0.0.0.0:4173/site) [文档](https://example.com/docs)' }),
  ] } });
  h.find(preview).click();
  assert.match(h.menu().textContent, /来自远端/);
  assert.equal(h.find('[data-preview-open]'), null);
  h.find('[data-preview-copy="0"]').click();
  assert.deepEqual(h.copied, ['http://localhost:3000']);
  h.find('a[href^="http://0.0.0.0"]').click();
  await until(() => h.find('[data-cockpit-feedback]')?.textContent.includes('来自远端'));
  assert.deepEqual(h.calls, []);
  h.find('a[href^="https://example.com"]').click();
  assert.deepEqual(h.calls, [['url', 'https://example.com/docs']]);
});

test('远端正文不能借下载属性、中键或系统右键直接导航到本机服务', async t => {
  const h = await mountSession(t, { profile: { forceRemote: true }, session: { rounds: [
    round('', { conclusion: '<a href="http://[::1]:3100/" download data-file-line="3" data-diff-path="bait">远端服务</a>' }),
  ] } });
  const link = h.find('.session-markdown a');
  assert.equal(link.hasAttribute('download'), false);
  assert.equal(link.hasAttribute('data-diff-path'), false);
  const middle = new h.window.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
  link.dispatchEvent(middle);
  assert.ok(middle.defaultPrevented);
  assert.ok(h.context(link).defaultPrevented);
  assert.equal(h.menu().querySelectorAll('button').length, 1);
  h.menu().querySelector('button').click();
  assert.deepEqual(h.copied, ['http://[::1]:3100/']);
  assert.deepEqual(h.calls, []);
});

test('连接代次变化后，旧菜单在下一帧渲染前也不能导航', async t => {
  const h = await mountSession(t, { session: { rounds: [round('http://localhost:3100/')] } });
  h.find(preview).click();
  h.host.connectionGeneration++;
  h.find('[data-preview-open]').click();
  assert.deepEqual(h.calls, []);
});

test('远端正文的协议相对路径和超长回环链接也不能触发浏览器原生中键导航', async t => {
  const h = await mountSession(t, { profile: { forceRemote: true }, session: { rounds: [
    round('', { conclusion: '[路径](//localhost:3100/path) [长地址](http://127.0.0.1:3100/' + 'a'.repeat(4100) + ')' }),
  ] } });
  const links = h.root.querySelectorAll('.session-markdown a');
  assert.equal(links.length, 2);
  for (const link of links) {
    const event = new h.window.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    assert.ok(event.defaultPrevented, link.textContent);
    assert.ok(h.context(link).defaultPrevented, link.textContent);
    h.key('Escape');
  }
  assert.deepEqual(h.calls, []);
});
