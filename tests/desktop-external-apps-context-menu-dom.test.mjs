import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadPreference } from '../desktop/src/credentials.ts';
import {
  ExternalApps, copyAbsolutePath, copyRelativePath, copyPathWithLine, diffTarget, openTarget, preferredApp, rememberApp,
} from '../desktop/src/external-apps.ts';
import { scopedOpener } from '../desktop/src/native-open.ts';
import { ContextMenu } from '../desktop/src/ui/context-menu.ts';
import { appList, installDom, mountSession, until } from './helpers/desktop-session-open.mjs';

const byCall = (h, name) => h.calls.filter(call => call[0] === name);
const fileLink = 'a.session-file-link[data-file-path="src/a.ts"]';
const dropdown = '[data-session-open-menu-toggle]';
const revealKeys = { code: 'KeyR', metaKey: true, shiftKey: true };

test('目录探测优先新桥，单飞、失败重试、清机丢弃旧结果；旧桥只补元数据且绝不改调 default', async () => {
  let probes = 0, fallbacks = 0, resolveOld;
  const apps = new ExternalApps({
    canOpenPaths: true, availableApps: async () => { fallbacks++; return ['default']; },
    listExternalApps: async () => {
      probes++;
      if (probes === 1) throw new Error('未就绪');
      if (probes === 2) return new Promise(resolve => { resolveOld = resolve; });
      return appList;
    },
  });
  const first = apps.load();
  assert.equal(first, apps.load());
  await assert.rejects(first, /未就绪/);
  assert.equal(apps.ready, false);
  const old = apps.load();
  apps.clear();
  await apps.load();
  resolveOld([appList[0]]);
  await old;
  assert.equal(fallbacks, 0);
  assert.equal(probes, 3);
  assert.equal(apps.preferred('editor').id, 'vscode');
  assert.ok(!apps.apps.some(a => a.id === 'finder'), '旧 finder 不与 finder-reveal 重复');
  const legacy = new ExternalApps(scopedOpener({
    canOpenPaths: true, availableApps: async () => ['finder', 'vscode'], path: async () => { fallbacks++; },
  }, () => true));
  await legacy.load();
  assert.deepEqual(legacy.apps.map(a => a.category), ['filesystem', 'editor']);
  await assert.rejects(legacy.open(openTarget({ session: { worktree: '/repo' }, workItem: {} }, 'tree', { path: 'file' }), 'vscode'), /不支持/);
  assert.equal(fallbacks, 0);
});

test('编辑器、终端、目录是三个独立具名偏好；路径与复制不重解析冒号和首尾空格', async t => {
  const h = installDom(t);
  t.after(() => h.close());
  rememberApp('editor', 'zed');
  rememberApp('terminal', 'ghostty');
  rememberApp('directory', 'vscode');
  rememberApp('terminal', 'xcode');
  rememberApp('editor', 'finder-reveal');
  rememberApp('directory', 'fork');
  assert.deepEqual(['editor', 'terminal', 'directory'].map(preferredApp), ['zed', 'ghostty', 'vscode']);
  assert.deepEqual(['preferredEditorApp', 'preferredTerminalApp', 'preferredDirectoryApp'].map(k => loadPreference(k, null)), ['zed', 'ghostty', 'vscode']);
  const item = { session: { worktree: '/repo' }, workItem: {} };
  const path = ' src/a.ts:12:3 ';
  const target = openTarget(item, 'tree', { path, column: 7 });
  assert.equal(target.path, path);
  assert.equal(target.column, undefined);
  assert.equal(copyAbsolutePath(target), '/repo/' + path);
  assert.equal(copyRelativePath(target), path);
  assert.equal(copyPathWithLine(target), undefined);
  assert.equal(copyPathWithLine({ worktree: '/repo', path: '/repo/src/file', line: 12, column: 3 }), 'src/file:12');
  assert.equal(copyRelativePath({ worktree: '/repo', path: '/repo2/file' }), undefined);
  assert.equal(copyAbsolutePath({ path: '/repo2/file' }), '/repo2/file');
  assert.equal(diffTarget(item, { path, status: 'D' }, 5).copyOnly, true);
  assert.equal(diffTarget(item, { path, status: 'M', binary: true }, 5).line, undefined);
  assert.equal(diffTarget(item, { path, status: 'M' }, 5, true).copyOnly, true);
  assert.equal(diffTarget(item, { path, status: 'M' }, 0).line, undefined);
});

for (const side of ['right', 'left']) {
  test('二级菜单 ' + side + '：100ms 开、200ms 关，经过相邻父项时按子菜单近边保持，支持键盘和归还焦点', t => {
    const h = installDom(t, 960);
    const { window, root, find, mouse, key } = h;
    const menu = new ContextMenu(root);
    t.after(() => { menu.close(); h.close(); });
    const clock = new Map();
    let timer = 0;
    window.setTimeout = (callback, delay) => { clock.set(++timer, { callback, delay }); return timer; };
    window.clearTimeout = id => clock.delete(id);
    const tick = ms => {
      for (const [id, event] of [...clock]) {
        event.delay -= ms;
        if (event.delay <= 0) { clock.delete(id); event.callback(); }
      }
    };
    const left = side === 'right' ? 100 : 600;
    const rect = (x, y, width, height) => ({ x, y, left: x, right: x + width, top: y, bottom: y + height, width, height });
    window.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute('data-context-menu') || this.hasAttribute('data-context-submenu')) {
        return rect(Number.parseFloat(this.style.left) || 0, Number.parseFloat(this.style.top) || 0, 240, 240);
      }
      return rect(left + 8, 108, 224, 36);
    };
    root.innerHTML = '<button id="origin">文件</button>';
    const trigger = find('#origin');
    const chosen = [];
    const open = () => {
      const target = { path: '/one' };
      menu.open({ trigger, name: 'test', label: '文件', point: { x: left, y: 100 }, target, items: [
        { id: 'with', label: '打开方式', children: [{ id: 'app', label: '应用' }] },
        { id: 'none', label: '不可用', disabled: true },
        { id: 'copy', label: '复制' },
      ], select: (id, frozen) => chosen.push([id, frozen.path]) });
      target.path = '/two';
    };
    open();
    const parent = find('[data-context-action="with"]');
    const sibling = find('[data-context-action="copy"]');
    const sub = () => find('[data-context-submenu]');
    const x = left + 120;
    mouse(parent, 'pointerover', x, 120);
    tick(99);
    assert.equal(sub(), null);
    tick(1);
    assert.equal(sub().dataset.side, side);
    assert.equal(sub().style.left, (side === 'right' ? left + 244 : left - 244) + 'px');
    mouse(sibling, 'pointermove', x + (side === 'right' ? 80 : -80), 220);
    tick(300);
    assert.ok(sub(), '朝近边斜移仍在安全三角区（远边会误判）');
    mouse(sibling, 'pointermove', x, 252);
    tick(199);
    assert.ok(sub());
    tick(1);
    assert.equal(sub(), null);
    key('ArrowDown'); assert.equal(document.activeElement, sibling);
    key('ArrowUp'); assert.equal(document.activeElement, parent);
    key('ArrowRight'); assert.equal(document.activeElement.dataset.contextAction, 'app');
    key('ArrowLeft'); assert.equal(document.activeElement, parent);
    key('Enter'); key('Enter');
    assert.deepEqual(chosen, [['app', '/one']]);
    assert.equal(document.activeElement, trigger);
    open(); key('Escape');
    assert.equal(menu.name, undefined);
    assert.equal(document.activeElement, trigger);
    open(); window.dispatchEvent(new window.Event('blur'));
    assert.equal(menu.name, undefined);
    open(); root.dispatchEvent(new window.Event('scroll'));
    assert.equal(menu.name, undefined);
  });
}

test('会话顶栏宽窄屏共用单一下拉，重开重试、分组和首选仅作用于当前工作区根目录', async t => {
  let attempts = 0;
  const h = await mountSession(t, { opener: { listExternalApps: async () => {
    if (++attempts === 1) throw new Error('探测失败');
    return appList;
  } } });
  assert.ok(h.find('.session-head-actions [data-session-open]'));
  assert.equal(h.root.querySelectorAll(dropdown).length, 1);
  h.find(dropdown).click();
  await until(() => h.action('failed'));
  h.key('Escape');
  h.find(dropdown).click();
  await until(() => h.action('app:fork'));
  assert.deepEqual([...h.menu().querySelectorAll('.desktop-menu-group')].map(n => n.textContent), ['访达与路径', '编辑器', '终端', 'Git']);
  assert.equal(document.activeElement, h.menu().querySelector('button:not(:disabled)'), '首开探测后焦点应在首项而非意外落在复制上');
  assert.equal(h.action('app:cursor'), null);
  h.action('app:zed').click();
  await until(() => preferredApp('directory') === 'zed');
  assert.equal(preferredApp('editor'), undefined);
  h.find('[data-session-open]').click();
  await until(() => byCall(h, 'open').length === 2);
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', '.', 'zed', undefined, undefined]);
  assert.equal(attempts, 2);
  Object.defineProperty(h.window, 'innerWidth', { value: 600, configurable: true });
  h.window.dispatchEvent(new h.window.Event('resize'));
  h.find(dropdown).click();
  h.action('absolute').click();
  assert.deepEqual(h.copied, ['/wt/a']);
  const css = readFileSync('desktop/src/cockpit.css', 'utf8');
  assert.match(css, /@container session-title \(max-width: 680px\)\s*\{[^}]*\.session-open-main[^}]*display: none/);
  assert.match(css, /\[data-session-open-menu-toggle\] \.reicon-box:first-child \{ display: inline-flex/);
  h.item.session.workspace.isGitRepo = undefined;
  await h.app.refresh();
  h.find(dropdown).click();
  assert.equal(h.action('app:fork'), null);
});

test('首选目录隐式打开不改偏好；安装目录返回前切机或卸载会作废旧动作', async t => {
  let release;
  let probes = 0;
  const h = await mountSession(t, { opener: { listExternalApps: () => {
    probes++;
    return new Promise(resolve => { release = resolve; });
  } } });
  rememberApp('editor', 'zed');
  h.find('[data-session-open]').click();
  h.host.connectionGeneration++;
  release(appList);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(byCall(h, 'open').length, 0);
  await h.app.refresh();
  h.find('[data-session-open]').click();
  assert.equal(probes, 2, '新连接不复用前一台机器的应用目录');
  release(appList);
  await until(() => byCall(h, 'open').length === 1);
  assert.deepEqual(h.calls[0], ['open', '/wt/a', '.', 'zed', undefined, undefined]);
  assert.equal(preferredApp('directory'), undefined);
  h.context(fileLink);
  const before = h.action('app:zed');
  h.item.session.workspace.state = 'unloaded';
  await h.app.refresh();
  assert.equal(h.menu(), null);
  before.click();
  assert.equal(byCall(h, 'open').length, 1);
});

test('应用执行失败不记偏好、不重试、不转默认应用', async t => {
  let attempts = 0;
  const h = await mountSession(t, { opener: { openWorktreeTarget: async () => { attempts++; throw new Error('Zed 已不可用'); } } });
  h.context(fileLink);
  await until(() => h.action('with'));
  h.action('with').click();
  h.find('[data-context-submenu] [data-open-app="zed"]').click();
  await until(() => h.find('.desktop-open-status')?.textContent.includes('Zed 已不可用'));
  assert.equal(attempts, 1);
  assert.equal(preferredApp('editor'), undefined);
  assert.equal(byCall(h, 'legacy').length, 0);
});

test('文件树文件与目录完整直传，右键不切换 Tab，另开终端只传所在目录且不交出', async t => {
  const h = await mountSession(t);
  rememberApp('terminal', 'ghostty');
  h.find('[data-wb-open-root]').click();
  await until(() => h.find('[data-wb-tree-file="src/ a.ts:12:3"]'));
  const file = h.find('[data-wb-tree-file="src/ a.ts:12:3"]');
  assert.ok(h.context(file).defaultPrevented);
  await until(() => h.action('with'));
  assert.match(h.action('app:finder-reveal').textContent, /⌘⇧R/);
  h.action('with').click();
  h.find('[data-context-submenu] [data-open-app="zed"]').click();
  await until(() => preferredApp('editor') === 'zed');
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'src/ a.ts:12:3', 'zed', undefined, undefined]);
  h.context(file);
  h.action('app:ghostty').click();
  assert.deepEqual(h.calls.at(-1), ['terminal', '/wt/a', 'src', 'ghostty']);
  h.context('[data-wb-tree-dir="src"]');
  assert.equal(h.menu().querySelector('[data-open-preferred-editor]'), null);
  h.action('app:ghostty').click();
  assert.deepEqual(h.calls.at(-1), ['terminal', '/wt/a', 'src', 'ghostty']);
  assert.equal(byCall(h, 'escape').length, 0);
  assert.equal(h.root.querySelectorAll('[data-wb-tab]').length, 1);
  h.context(file);
  h.action('relative').click();
  assert.equal(h.copied.at(-1), 'src/ a.ts:12:3');
});

test('Diff 列表、文件头和在工作台查看使用首个新侧改动行，旧侧/二进制/归档不借用行号', async t => {
  const h = await mountSession(t);
  h.find('[data-session-diff-open]').click();
  await until(() => h.find('.session-diff-reader-head'));
  h.context('[data-session-diff-file="0"]');
  await until(() => h.action('app:vscode'));
  h.action('app:vscode').click();
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'src/a.ts', 'vscode', 71, undefined]);
  h.context('[data-session-diff-file="1"]');
  assert.equal(h.action('view'), null);
  assert.equal(h.action('with'), null);
  h.action('relative').click();
  assert.equal(h.copied.at(-1), 'src/old.ts');
  h.context('[data-session-diff-file="2"]');
  h.action('app:vscode').click();
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'icon.png', 'vscode', undefined, undefined]);
  h.context('.session-diff-reader-path code');
  h.action('view').click();
  await until(() => h.editor);
  assert.equal(h.mount.targetLine, 71);
  assert.equal(h.editor.getCaret(), null);
});

test('回复链接行列贯通，探测与重绘间目标冻结；工作台工具栏按修改侧真实光标跳转，不保存草稿', async t => {
  let release;
  let caret = { line: 9, column: 6 };
  const h = await mountSession(t, { caret: () => caret, opener: { listExternalApps: () => new Promise(resolve => { release = resolve; }) } });
  const link = h.find(fileLink);
  assert.equal(link.dataset.fileColumn, '3');
  assert.equal(h.find('a[data-file-path="src/b.ts"]').dataset.fileColumn, '2');
  assert.equal(h.find('a[data-file-path="src/b.ts"]').dataset.fileEndLine, '8');
  h.context(link);
  link.dataset.filePath = 'src/wrong.ts';
  link.dataset.fileLine = '88';
  link.replaceWith(link.cloneNode(true));
  release(appList);
  await until(() => h.action('app:vscode'));
  h.action('app:vscode').click();
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'src/a.ts', 'vscode', 12, 3]);
  h.find('a[data-file-path="src/b.ts"]').click();
  await until(() => h.editor);
  assert.equal(h.mount.targetLine, 5);
  assert.equal(h.mount.targetColumn, 2);
  const textarea = h.find('[data-wb-static-editor]');
  textarea.value = '未保存的编辑';
  textarea.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.find('[data-wb-open-menu-toggle]').click();
  caret = { line: 12, column: 20 };
  h.action('app:zed').click();
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'src/b.ts', 'zed', 9, 6]);
  h.context('.wb-file-toolbar');
  h.action('line').click();
  assert.equal(h.copied.at(-1), 'src/b.ts:12');
  h.find('[data-wb-open-menu-toggle]').click();
  h.action('app:xcode').click();
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'src/b.ts', 'xcode', 12, undefined]);
  assert.equal(byCall(h, 'PUT').length, 0);
  assert.equal(h.find('[data-wb-save]').disabled, false);
});

test('⌘⇧R 仅在同机非组字且无弹窗时定位当前文件或工作区根', async t => {
  const h = await mountSession(t);
  h.key('R', { ...revealKeys, isComposing: true });
  h.key('R', { ...revealKeys, keyCode: 229 });
  const dialog = document.createElement('dialog');
  dialog.open = true; h.root.append(dialog);
  h.key('R', revealKeys);
  assert.equal(h.calls.length, 0);
  dialog.open = false;
  assert.ok(h.key('R', revealKeys).defaultPrevented);
  await until(() => byCall(h, 'open').length === 1);
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', '.', 'finder-reveal', undefined, undefined]);
  h.find(fileLink).click();
  await until(() => h.editor);
  h.key('R', revealKeys);
  await until(() => byCall(h, 'open').length === 2);
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'src/a.ts', 'finder-reveal', undefined, undefined]);
});

test('共享当前工作区的子会话回复同样冻结路径和行列，不依赖透视面板仍然挂载', async t => {
  const h = await mountSession(t);
  const drawer = h.find('[data-session-delegation]');
  const link = h.find(fileLink).cloneNode(true);
  drawer.append(link);
  assert.ok(h.context(link).defaultPrevented);
  drawer.replaceChildren();
  await until(() => h.action('app:vscode'));
  h.action('app:vscode').click();
  assert.deepEqual(h.calls.at(-1), ['open', '/wt/a', 'src/a.ts', 'vscode', 12, 3]);
});

for (const [name, options] of [
  ['设备令牌', { profile: { authKind: 'device' } }],
  ['远端', { profile: { baseUrl: 'https://remote.invalid' } }],
  ['隧道', { profile: { baseUrl: 'http://127.0.0.1:17427' } }],
  ['卸载快照', { session: { workspace: { mode: 'worktree', state: 'unloaded', isGitRepo: true } } }],
]) {
  test(name + '只留复制入口，不探测、不打开、不复水、不回退项目根', async t => {
    const h = await mountSession(t, options);
    assert.equal(h.find('[data-session-open]'), null);
    h.find(dropdown).click();
    assert.equal(h.menu().querySelectorAll('button').length, 1);
    h.action('absolute').click();
    h.context(fileLink);
    assert.equal(h.action('with'), null);
    assert.equal(h.action('app:finder-reveal'), null);
    h.action('absolute').click();
    h.key('R', revealKeys);
    assert.deepEqual(h.copied, ['/wt/a', '/wt/a/src/a.ts']);
    assert.deepEqual(h.calls, []);
    assert.equal(h.find('[data-session-escape-mode]'), null);
    if (name !== '卸载快照') {
      h.find('[data-project-menu-toggle="p"]').click();
      assert.equal(h.find('[data-project-menu-action="editor"]'), null);
      h.find('[data-project-copy-path]').click();
      assert.equal(h.copied.at(-1), '/project');
    }
  });
}

test('项目菜单使用独立的编辑器与终端偏好，支持复制原项目目录', async t => {
  const h = await mountSession(t);
  rememberApp('editor', 'zed'); rememberApp('terminal', 'iterm'); rememberApp('directory', 'ghostty');
  const menu = () => h.find('[data-project-menu-toggle="p"]').click();
  menu();
  await until(() => h.find('[data-project-menu-action="editor"]'));
  h.find('[data-project-menu-action="editor"]').click();
  menu(); h.find('[data-project-menu-action="terminal"]').click();
  menu(); h.find('[data-project-copy-path]').click();
  assert.equal(h.copied.at(-1), '/project');
  assert.deepEqual(h.calls.slice(-2), [['project', '/project', 'zed'], ['project-terminal', '/project', 'iterm']]);
});

test('已释放且无原目录时不以项目根代替，右键仍可复制相对路径与行号', async t => {
  const h = await mountSession(t, { session: { worktree: undefined, workspace: { mode: 'worktree', state: 'unloaded' } } });
  assert.ok(h.find(dropdown).disabled);
  assert.equal(h.find('[data-session-open]'), null);
  h.context(fileLink);
  assert.equal(h.action('absolute'), null);
  h.action('line').click();
  assert.deepEqual(h.copied, ['src/a.ts:12']);
  assert.deepEqual(h.calls, []);
});

test('首选 iTerm2 原生续接使用独立 terminal 偏好和子目录，只派发一次', async t => {
  const h = await mountSession(t);
  rememberApp('terminal', 'iterm');
  rememberApp('directory', 'ghostty');
  h.find('[data-session-more-toggle]').click();
  h.find('[data-session-escape-mode="now"]').click();
  await until(() => h.find('[data-session-terminal]')?.textContent === '终端已打开');
  assert.deepEqual(byCall(h, 'resume'), [['resume', {
    engine: 'codex', worktree: '/wt/a', sessionId: 'thread-a', terminalApp: 'iterm', cwdRelative: 'apps/site',
  }]]);
  assert.ok(!h.find('.session-recovery').textContent.includes('请复制'));
});

test('多终端交出等待核心释放、传递 Monorepo cwdRelative，copyOnly 明示且一键复制原生命令，不自动重放', async t => {
  const h = await mountSession(t, { result: { status: 'copyOnly', message: '请复制续接命令到终端运行。', command: 'native resume --quoted' } });
  rememberApp('terminal', 'ghostty');
  h.find('[data-session-more-toggle]').click();
  await until(() => h.find('[data-session-escape-mode="now"]')?.textContent.includes('Ghostty'));
  h.find('[data-session-escape-mode="now"]').click();
  await until(() => h.find('[data-session-copy-command]') && h.find('.session-handoff-command').textContent === 'native resume --quoted');
  assert.deepEqual(h.calls.map(c => c[0]), ['list', 'escape', 'resume']);
  assert.deepEqual(h.calls.at(-1)[1], {
    engine: 'codex', worktree: '/wt/a', sessionId: 'thread-a', terminalApp: 'ghostty', cwdRelative: 'apps/site',
  });
  assert.match(h.find('.session-recovery').textContent, /请复制续接命令到终端运行/);
  assert.equal(h.copied.length, 0);
  h.find('[data-session-copy-command]').click();
  assert.deepEqual(h.copied, ['native resume --quoted']);
  await h.app.refresh();
  assert.equal(byCall(h, 'resume').length, 1);
});

test('引擎仅支持 open-cwd 时不提供交出，不把目录打开当作续接', async t => {
  const h = await mountSession(t, { capability: 'open-cwd' });
  h.find('[data-session-more-toggle]').click();
  assert.equal(h.find('[data-session-escape-mode]'), null);
  assert.equal(byCall(h, 'escape').length, 0);
});

test('所选终端没有 nativeResume 或 copyOnly 能力时，预检在 POST /escape 之前阻止交出', async t => {
  const h = await mountSession(t, { opener: { listExternalApps: async () => appList.map(a => ({ ...a, nativeResume: false, copyOnly: false })) } });
  rememberApp('terminal', 'iterm');
  h.find('[data-session-more-toggle]').click();
  h.find('[data-session-escape-mode="now"]').click();
  await until(() => h.find('[data-cockpit-feedback]')?.textContent.includes('所选终端不支持续接'));
  assert.equal(byCall(h, 'escape').length, 0);
});
