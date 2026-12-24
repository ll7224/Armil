import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { desktopOpener, isLoopbackCoreUrl, scopedOpener } from '../desktop/src/native-open.ts';
import { desktopSessionTerminal, scopedSessionTerminal } from '../desktop/src/session-terminal.ts';
import { listenCockpitNotificationActions } from '../desktop/src/notifications.ts';

test('isLoopbackCoreUrl recognises local loopback core URLs and rejects remote or invalid inputs', () => {
  for (const ok of [
    'http://127.0.0.1:7420',
    'https://127.0.0.1:8443/',
    'http://127.0.0.2:7420',
    'http://localhost:7420',
    'https://LOCALHOST:7420/api',
    'http://[::1]:7420',
    'http://[0:0:0:0:0:0:0:1]:7420',
    '  http://127.0.0.1:7420  ',
  ]) {
    assert.equal(isLoopbackCoreUrl(ok), true, ok);
  }

  for (const bad of [
    '',
    '   ',
    'not-a-url',
    'http://127.0.0.1.evil.com:7420',
    'http://localhost.evil.com:7420',
    'http://192.168.1.10:7420',
    'https://core.example.com',
    'http://0.0.0.0:7420',
    'ftp://127.0.0.1:7420',
    'javascript:alert(1)',
    'file:///Users/me/project',
  ]) {
    assert.equal(isLoopbackCoreUrl(bad), false, bad);
  }
});

test('desktopOpener falls back cleanly with descriptive errors outside Tauri', async () => {
  const opener = desktopOpener();
  assert.equal(opener.canOpenPaths, false);
  await assert.rejects(() => opener.pickFolders(), /只有 Armil App/);
  await assert.rejects(() => opener.openProjectInFinder('/tmp'), /只有 Armil App/);
  await assert.rejects(() => opener.openProjectInTerminal('/tmp'), /只有 Armil App/);
  assert.deepEqual(await opener.listExternalApps(), []);
  await assert.rejects(() => opener.openProjectWithApp('/tmp', 'tower'), /只有 Armil App/);
  await assert.rejects(() => opener.openWorktreeTarget('/tmp', 'file', 'zed'), /只有 Armil App/);
  await assert.rejects(() => opener.openWorktreeInTerminal('/tmp'), /只有 Armil App/);
  await assert.rejects(() => desktopSessionTerminal().openWithResult({ engine: 'agy', worktree: '/tmp', sessionId: 's1' }), /只有 Armil App/);
});

test('new native Open in commands keep exact argv data and obey live host scope, including copy-only resume', async t => {
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  const calls = [];
  const descriptors = [{ id: 'kitty', category: 'terminal', nativeResume: false, copyOnly: true }];
  const copied = { status: 'copyOnly', command: 'native-generated', message: '请复制续接命令' };
  let probeFails = true;
  globalThis.window = { __TAURI_INTERNALS__: { async invoke(name, args) {
    calls.push([name, args]);
    if (name === 'list_external_apps') {
      if (probeFails) throw new Error('not ready');
      return descriptors;
    }
    if (name === 'open_session_terminal') return copied;
    if (name === 'open_worktree_target') return 'revealed';
    if (name === 'open_project_with_app') return 'opened';
  } } };
  let local = true;
  const opener = scopedOpener(desktopOpener(), () => local);
  const terminal = scopedSessionTerminal(desktopSessionTerminal(), () => local);
  const worktree = "/repo ' 中文";
  const path = " -a:b'c.ts ";
  const session = { engine: 'codex', worktree, sessionId: 'abc', cwdRelative: 'packages/web', terminalApp: 'kitty' };
  await assert.rejects(() => opener.listExternalApps(), /not ready/);
  probeFails = false;
  assert.deepEqual(await opener.listExternalApps(), descriptors);
  assert.equal(await opener.openWorktreeTarget(worktree, path, 'zed', 8, 3), 'revealed');
  assert.equal(await opener.openProjectWithApp(worktree, 'fork'), 'opened');
  await opener.openProjectInTerminal(worktree);
  await opener.openProjectInTerminal(worktree, 'iterm');
  await opener.openWorktreeInTerminal(worktree, 'packages/web', 'wezterm');
  assert.deepEqual(await terminal.openWithResult({ ...session, command: 'ignored', args: ['ignored'] }), copied);
  assert.deepEqual(calls, [
    ['list_external_apps', {}], ['list_external_apps', {}],
    ['open_worktree_target', { worktree, path, app: 'zed', line: 8, column: 3 }],
    ['open_project_with_app', { workspaceDir: worktree, app: 'fork' }],
    ['open_project_in_terminal', { workspaceDir: worktree }],
    ['open_project_in_terminal', { workspaceDir: worktree, terminalApp: 'iterm' }],
    ['open_worktree_in_terminal', { worktree, relativePath: 'packages/web', terminalApp: 'wezterm' }],
    ['open_session_terminal', session],
  ]);
  local = false;
  assert.deepEqual(await opener.listExternalApps(), []);
  await assert.rejects(() => opener.openWorktreeTarget(worktree, path, 'zed', 8), /远端主机/);
  await assert.rejects(() => opener.openProjectWithApp(worktree, 'fork'), /远端主机/);
  await assert.rejects(() => opener.openWorktreeInTerminal(worktree, '.', 'kitty'), /远端主机/);
  await assert.rejects(() => opener.openProjectInTerminal(worktree, 'terminal'), /远端主机/);
  await assert.rejects(() => terminal.openWithResult(session), /远端主机/);
  assert.equal(calls.length, 8, 'remote actions never cross the IPC boundary');
  local = true;
  const inFlight = opener.listExternalApps();
  local = false;
  assert.deepEqual(await inFlight, [], 'switching away discards in-flight local detection');
});

test('Tauri security boundaries stay narrow: dragDropEnabled remains false and capabilities stay minimal', () => {
  const conf = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
  assert.equal(conf.app.windows[0].dragDropEnabled, false);

  const capabilities = JSON.parse(readFileSync('desktop/src-tauri/capabilities/default.json', 'utf8'));
  assert.deepEqual(capabilities.webviews, ['main']);
  assert.equal('windows' in capabilities || 'remote' in capabilities, false);
  assert.deepEqual(capabilities.permissions, ['core:default', 'deep-link:default', 'notification:default']);
  assert.equal(capabilities.permissions.some(p => p.startsWith('fs:') || p.startsWith('dialog:')), false);
});

test('every registered Tauri command is behind the trusted WebView gate and the matching main-only ACL', () => {
  const lib = readFileSync('desktop/src-tauri/src/lib.rs', 'utf8');
  const build = readFileSync('desktop/src-tauri/build.rs', 'utf8');
  const acl = JSON.parse(readFileSync('desktop/src-tauri/capabilities/main-commands.json', 'utf8'));
  const handler = lib.match(/\.invoke_handler\(\s*trusted_main_handler\(\s*tauri::generate_handler!\[([^\]]+)\]/);
  const manifest = build.match(/AppManifest::new\(\)\.commands\(&\[([^\]]+)\]/);
  assert.ok(handler && manifest);
  const commands = handler[1].split(',').map(s => s.trim().split('::').at(-1)).filter(Boolean);
  assert.equal(new Set(commands).size, commands.length);
  assert.deepEqual(commands.filter(cmd => cmd === 'list_local_ports' || cmd.startsWith('preview_')), [
    'list_local_ports', 'preview_open', 'preview_open_static_html', 'preview_capture_screenshot',
    'preview_navigate', 'preview_go_back', 'preview_go_forward',
    'preview_reload', 'preview_set_viewport', 'preview_set_always_on_top', 'preview_focus', 'preview_close', 'preview_status',
  ]);
  assert.deepEqual([...manifest[1].matchAll(/"(\w+)"/g)].map(m => m[1]), commands);
  assert.deepEqual(acl.webviews, ['main']);
  assert.equal('windows' in acl || 'remote' in acl, false);
  assert.deepEqual(acl.permissions, commands.map(cmd => 'allow-' + cmd.replaceAll('_', '-')));
});

test('独立预览窗无 IPC 授权、页面脚本或弹窗出口，状态只发给 main；退出和换包先冻结', () => {
  const base = 'desktop/src-tauri/';
  const preview = readFileSync(base + 'src/preview_webview.rs', 'utf8');
  const lib = readFileSync(base + 'src/lib.rs', 'utf8');
  const grants = readdirSync(base + 'capabilities').filter(file => /\.(json5?|toml)$/.test(file));
  assert.deepEqual(grants.sort(), ['default.json', 'main-commands.json'], '所有授权文件都须有对应的 main-only 守卫');
  assert.match(preview, /WebviewWindowBuilder::new[\s\S]*?\.incognito\(true\)/);
  assert.match(preview, /\.on_navigation\(move \|url\| \{[^}]*\.allows_navigation\(&instance_label, url\)/);
  assert.match(preview, /PreviewMode::Http => check_preview_url\(url\.as_str\(\), dev_mode\(\)\)\.is_ok\(\)/);
  assert.match(preview, /PreviewMode::StaticHtml => [^,]*doc\.url == \*url/);
  assert.match(preview, /\.on_new_window\(\|_, _\| NewWindowResponse::Deny\)/);
  assert.match(preview, /\.on_download\(\|_, _\| false\)/);
  assert.match(preview, /app\.emit_to\("main", "preview-state-changed", &state\)/);
  assert.doesNotMatch(preview, /\.(?:emit|eval|initialization_script\w*|add_child)\s*\(/);
  assert.match(lib, /WindowEvent::CloseRequested[^]*?if window\.label\(\) == "main"[^;]*freeze_and_close_all\(app, Freeze::Exit\)/);
  assert.match(lib, /RunEvent::Exit = event \{\s*let _ = [^;]+freeze_and_close_all\(handle, Freeze::Exit\)/);
  assert.match(lib, /async fn apply_app_update_and_relaunch\([^]*?freeze_and_close_all\(app, Freeze::Update\)[^]*?let result = swap_and_relaunch\(/);
});

test('多窗口下通知点击定向唤醒主窗，保留 hostId 与协作目标', async t => {
  const native = readFileSync('desktop/src-tauri/src/notifications.rs', 'utf8');
  assert.match(native, /get_webview_window\("main"\)[^]*?window\.unminimize\(\)[^]*?window\.show\(\)[^]*?window\.set_focus\(\)/);
  assert.match(native, /app\.emit_to\("main", CLICKED_EVENT, &target\)/);
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  let listener;
  globalThis.window = {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    __TAURI_INTERNALS__: {
      transformCallback: fn => fn,
      async invoke(command, args) {
        if (command === 'plugin:event|listen') { listener = args; return 1; }
        if (command === 'take_pending_notification_task') return { workItemId: 'first', hostId: 'local' };
        if (command !== 'plugin:event|unlisten') assert.fail(command);
      },
    },
  };
  const routed = [];
  const stop = await listenCockpitNotificationActions((...args) => routed.push(args));
  assert.deepEqual(listener.target, { kind: 'AnyLabel', label: 'main' });
  assert.equal(listener.event, 'cockpit-notification-clicked');
  listener.handler({ payload: { workItemId: 'second', delegationId: 'child', hostId: 'remote' } });
  listener.handler({ payload: { workItemId: 'third', hostId: '../invalid' } });
  assert.deepEqual(routed, [['first', undefined, 'local'], ['second', 'child', 'remote']]);
  await stop();
});
