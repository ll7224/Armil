// 从仓库根目录运行。仅使用临时核心与 Playwright Chromium，不启动本机工作流或 Tauri。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AttemptInbox } from '../../../src/task-center/live-input.ts';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-decisions';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const qText = '导出时间列默认用本地时区还是 UTC？\n状态：等你回答';
const sArmil = f.seed('armil', '时间列甲', qText);
const sRelay = f.seed('relay', '清理旧快照');
const sDesk = f.seed('desk', '时间列丙', qText);

new AttemptInbox(sRelay.dir).recordRequest({
  id: 'probe-app-1',
  tool: 'Bash',
  method: 'item/commandExecution/requestApproval',
  input: { command: 'rm -rf tmp-cache && npm test', cwd: '/tmp/probe-cmd' },
  safetyHits: [{ code: 'destructive_shell', label: '高危命令', reason: '包含 rm -rf，需本人逐条核对' }],
});

const target = await f.listen();
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids });

const errors = [];
let browser, server;

async function open(width, theme) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: 1, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-decisions-qa';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh-CN"><head>
    <meta charset="utf-8"><link rel="stylesheet" href="/src/styles.css"><link rel="stylesheet" href="/src/cockpit.css">
    </head><body><div id="app"></div></body></html>` }));
  await page.goto(url);
  await page.evaluate(async ({ token, id }) => {
    const { CockpitApp } = await import('/src/ui/cockpit.ts');
    const { CoreClient } = await import('/src/api.ts');
    const client = new CoreClient(location.origin, token);
    const snapshot = await client.cockpit(undefined, { history: 'summary', view: 'sidebar', selectedWorkItemId: id });
    window.app = new CockpitApp(client, document.querySelector('#app'), () => {}, undefined, snapshot);
    await window.app.start();
    window.app.focusTask(id);
    await document.fonts.ready;
  }, { token: f.admin, id: sRelay.item.id });
  await page.waitForFunction(() => document.querySelector('[data-steward-profile]')?.disabled === false);
  return page;
}

const capture = async (page, name) => {
  if (shots) await page.screenshot({ path: resolve(shots, name + '.png'), animations: 'disabled' });
};

const noOverflow = async page => assert.ok(await page.evaluate(() =>
  [document.documentElement, ...document.querySelectorAll('.steward-reader, .steward-decision-dock')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)));

try {
  server = await createServer({ configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } } });
  await server.listen();
  browser = await chromium.launch();

  // 1. 浅色宽屏：进入管家 → 合并普通询问组 + 逐条权限审批（安全命中与会话工作区直接可见、拒绝时展开）→ 草稿跨原会话续写
  const page = await open(1280, 'light');
  await page.click('[data-steward]');
  await page.waitForSelector('.steward-decision-dock:not([hidden])');
  await page.waitForSelector('[data-decision-tabs], .steward-decision-tabs');
  await noOverflow(page);
  await capture(page, 'group-light');

  // 切换到权限审批项：验证原工作区、声明目录、授权范围、安全命中直接可见，拒绝框默认折叠
  await page.click('[data-decision-select^="item:approval:"]');
  await page.waitForSelector('[data-decision-kind="approval"]');
  assert.equal(await page.locator('[data-decision-reject-note]').count(), 0);
  const metaText = await page.locator('.steward-decision-card').innerText();
  assert.match(metaText, /会话工作区/);
  assert.match(metaText, /\/tmp\/probe-cmd/);
  assert.match(metaText, /高危命令/);
  await capture(page, 'approval-light');

  // 点击「拒绝」展开理由并写半句
  await page.click('[data-decision-expand-reject]');
  await page.fill('[data-decision-reject-note]', '请勿清理缓存目录');
  await capture(page, 'reject-expanded');

  // 跳到原会话：验证半句拒绝理由自动同步，可继续续写
  await page.click('[data-decision-source]');
  await page.waitForSelector('[data-approval-card="probe-app-1"] [data-approval-message]');
  const syncedVal = await page.locator('[data-approval-card="probe-app-1"] [data-approval-message]').inputValue();
  assert.equal(syncedVal, '请勿清理缓存目录');
  await page.fill('[data-approval-card="probe-app-1"] [data-approval-message]', '请勿清理缓存目录，只跑单测');
  await page.click('.steward-return');
  await page.waitForSelector('[data-decision-reject-note]');
  assert.equal(await page.locator('[data-decision-reject-note]').inputValue(), '请勿清理缓存目录，只跑单测');

  // 确认拒绝送出，并一次批量答复合并询问组
  await page.click('[data-decision-act="deny"]');
  await page.waitForSelector('[data-decision-kind="question_group"]');
  await page.fill('[data-decision-text-answer]', '统一使用 UTC');
  await page.click('[data-decision-batch-submit]');
  await page.waitForSelector('[data-decision-deliveries]');
  const deliveryText = await page.locator('[data-decision-deliveries]').innerText();
  assert.match(deliveryText, /已送达/);
  await capture(page, 'delivered-light');
  await page.close();

  // 2. 暗色 600px 窄窗：重新挂一条待批权限核验暗色与窄窗无溢出
  new AttemptInbox(sRelay.dir).recordRequest({
    id: 'probe-app-2',
    tool: 'Bash',
    method: 'item/permissions/requestApproval',
    input: { command: 'pnpm test' },
  });
  f.local.notifySessionChange(sRelay.stage.id, { immediate: true });
  const narrow = await open(600, 'dark');
  const entry = narrow.locator('[data-steward]');
  if (!await entry.isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await entry.click();
  await narrow.waitForSelector('[data-decision-kind="approval"]');
  if (await narrow.locator('[data-steward]').isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await noOverflow(narrow);
  await capture(narrow, 'narrow-dark');
  await narrow.close();

  assert.deepEqual(errors, []);
  console.log('PASS: ST-05 decision dock, merged batch reply, expand-on-deny, cross-surface draft sync, dark 600px.');
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
