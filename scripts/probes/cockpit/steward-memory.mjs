// 从仓库根目录运行。仅使用临时核心与 Playwright Chromium，不启动本机工作流或 Tauri。
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-memory';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const [sArmil] = f.trio();
const target = await f.listen();

// 仅授权 armil 读取，relay / desk 未授权
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: ['armil'] });
const mConfirmed = (await f.post('/steward/memories', {
  scope: 'project', kind: 'decision', status: 'confirmed', projectId: 'armil',
  title: '桌面端保持单层中性灰布局', content: '所有新增设置与记忆列表保持 4px 栅格，严禁堆叠多层彩色卡片。', sourceLabel: 'DESIGN.md 拍板',
})).body.item;
const mDiscussion = (await f.post('/steward/memories', {
  scope: 'project', kind: 'constraint', status: 'discussion', projectId: 'armil',
  title: '是否需要按标签分组过滤', content: '目前条目较少，先讨论，未确认前不自动注入普通会话。', sourceLabel: '第 4 轮讨论',
})).body.item;
await f.post('/steward/memories', {
  scope: 'personal', kind: 'preference', status: 'confirmed',
  title: '汇报方式', content: '先讲结论再附文件链接。', sourceLabel: '个人偏好',
});

const errors = [];
let browser, server;

async function open(width, theme) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: 1, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-memory-qa';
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
  }, { token: f.admin, id: sArmil.item.id });
  await page.waitForFunction(() => document.querySelector('[data-steward-profile]')?.disabled === false);
  return page;
}

const capture = async (page, name) => {
  if (shots) await page.screenshot({ path: resolve(shots, name + '.png'), animations: 'disabled' });
};

const noOverflow = async page => assert.ok(await page.evaluate(() =>
  [document.documentElement, ...document.querySelectorAll('.steward-reader, [data-memories]')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)));

try {
  server = await createServer({ configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } } });
  await server.listen();
  browser = await chromium.launch();

  // 1. 亮色 1280：展示共享背景列表、预览授权项目（命中已确认+个人，排除仅讨论）、预览未授权项目（零注入）
  const page = await open(1280, 'light');
  await page.click('[data-steward]');
  await page.waitForSelector(`[data-memories]:not([hidden]) [data-patch-key="${mConfirmed.id}"]`);
  await page.locator('[data-memories]').scrollIntoViewIfNeeded();
  await page.selectOption('[data-memory-preview-project]', 'armil');
  await page.click('[data-memory-preview-btn]');
  await page.waitForSelector('[data-memory-preview-result="injected"]');
  await page.locator('[data-memory-preview-result="injected"]').scrollIntoViewIfNeeded();
  const injText = await page.locator('[data-memory-preview-result="injected"]').innerText();
  assert.match(injText, /桌面端保持单层中性灰布局/);
  assert.match(injText, /汇报方式/);
  assert.doesNotMatch(injText, /是否需要按标签分组过滤/);
  await noOverflow(page);
  await capture(page, 'memory-preview-light');

  // 预览未授权项目 relay -> 明确显示零注入
  await page.selectOption('[data-memory-preview-project]', 'relay');
  await page.click('[data-memory-preview-btn]');
  await page.waitForSelector('[data-memory-preview-result="skipped"]');
  assert.match(await page.locator('[data-memory-preview-result="skipped"]').innerText(), /未在管家可读授权范围内/);

  // 显式确认讨论条目并展开新增表单检查布局
  await page.click(`[data-memory-confirm="${mDiscussion.id}"]`);
  await page.waitForFunction(id => document.querySelector(`[data-patch-key="${id}"]`)?.getAttribute('data-memory-status') === 'confirmed', mDiscussion.id);
  await page.click('[data-memory-add] summary');
  await page.locator('[data-memory-form]').scrollIntoViewIfNeeded();
  await noOverflow(page);
  await capture(page, 'memory-add-light');
  await page.close();

  // 2. 暗色 1280 & 暗色 600px 窄窗
  const dark = await open(1280, 'dark');
  await dark.click('[data-steward]');
  await dark.waitForSelector(`[data-memories]:not([hidden]) [data-patch-key="${mConfirmed.id}"]`);
  await dark.locator('[data-memories]').scrollIntoViewIfNeeded();
  await dark.selectOption('[data-memory-preview-project]', 'armil');
  await dark.click('[data-memory-preview-btn]');
  await dark.waitForSelector('[data-memory-preview-result="injected"]');
  await noOverflow(dark);
  await capture(dark, 'memory-dark');
  await dark.close();

  const narrow = await open(600, 'dark');
  const entry = narrow.locator('[data-steward]');
  if (!await entry.isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await entry.click();
  await narrow.waitForSelector(`[data-memories]:not([hidden]) [data-patch-key="${mConfirmed.id}"]`);
  if (await narrow.locator('[data-steward]').isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await narrow.locator('[data-memories]').scrollIntoViewIfNeeded();
  await noOverflow(narrow);
  await capture(narrow, 'memory-narrow-dark');
  await narrow.close();

  assert.deepEqual(errors, []);
  console.log('PASS: ST-10 shared memory list, preview, confirm, dark 1280 & 600px.');
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
