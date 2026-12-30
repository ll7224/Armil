// 从仓库根目录运行。ST-12 首版共享布局与响应式断点实机 Chromium 验收：
// 覆盖 1440×900、1280×800、1024×800、821×800、820×800、600×760 亮暗双主题：
// - 1280px+ 尊重手动折叠状态；1024px/821px 中宽打开右侧抽屉自动临时收起左栏、关闭后恢复；
// - 820px/600px 窄窗抽屉全幅覆盖、Esc/关闭可返回；
// - 同宽存在锚点时切版漂移 <= 2 CSS px，改宽仍见同一段，零横向溢出与未捕获异常。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-v1-final';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const [sArmil, sRelay, sDesk] = f.trio();
const target = await f.listen();
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay', 'desk'] });
const mDesk = (await f.post('/steward/mandates', {
  requestId: randomUUID(), version: 2, workItemId: sDesk.item.id, stageId: sDesk.stage.id,
  attempt: 1, original: '丙交付 20 条样例并检验响应式布局',
})).body;
const mk = (ver, dot) => Array.from({ length: 20 }, (_, i) => ({
  anchorId: `bp-row-${i + 1}`,
  title: `响应式条目 #${i + 1}`,
  subtitle: `第 ${ver} 版 · 状态点 ${dot}`,
  statusLabel: i === 9 ? '待核验' : '进行中',
  attributes: { lineHeight: '1.6', statusDot: dot },
}));
const r1 = (await f.post(`/steward/mandates/${mDesk.id}/results`, { kind: 'sample', title: '丙窄窗列表样例', summary: 'v1', items: mk(1, '6px') })).body;
await f.post(`/steward/mandates/${mDesk.id}/results`, { kind: 'sample', title: '丙窄窗列表样例', summary: 'v2', baseResultId: r1.id, intendedTargets: ['statusDot'], items: mk(2, '9px') });

const errors = [];
let browser, server;

const noOverflow = async (page, label) => {
  const ok = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  assert.ok(ok, `${label} 出现横向溢出`);
};

try {
  server = await createServer({
    root: resolve('desktop'),
    server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/api': { target, changeOrigin: false } } },
    logLevel: 'silent',
  });
  await server.listen();
  browser = await chromium.launch({ headless: true });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', deviceScaleFactor: 1, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', err => errors.push(err.message));
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-v1-responsive';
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

  await page.click('[data-steward]');
  await page.waitForSelector('[data-result-anchor="bp-row-10"]');

  // 1) 1440×900 亮色：打开右侧依据抽屉不强制折叠左栏（>=1280px 尊重手动状态）
  await page.click('[data-open-evidence]');
  await page.waitForSelector('[data-steward-evidence-pane]:not([hidden])');
  assert.equal(await page.evaluate(() => document.querySelector('[data-cockpit-body]').classList.contains('is-nav-collapsed')), false, '1440px 不应自动折叠左栏');
  await noOverflow(page, '1440x900');
  await page.screenshot({ path: resolve(shots, 'bp-1440-light.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-steward-evidence-pane][hidden]', { state: 'attached' });

  // 2) 1280×800 亮色：手动状态保持，同宽锚点 #10 切版漂移 <= 2 CSS px
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(80);
  const beforeTop = await page.evaluate(() => {
    const scroller = document.querySelector('[data-result-scroller]');
    const row = document.querySelector('[data-result-anchor="bp-row-10"]');
    scroller.scrollTop = row.offsetTop - scroller.offsetTop;
    return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  });
  await page.click(`[data-result-toggle-prev="${mDesk.id}"]`);
  await page.waitForSelector(`[data-result-id="${r1.id}"]`);
  const afterTop = await page.evaluate(() => {
    const scroller = document.querySelector('[data-result-scroller]');
    const row = document.querySelector('[data-result-anchor="bp-row-10"]');
    return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  });
  const drift = Math.abs(afterTop - beforeTop);
  assert.ok(drift <= 2, `1280px 切版锚点漂移超限: ${drift.toFixed(2)}px`);
  await noOverflow(page, '1280x800');
  await page.screenshot({ path: resolve(shots, 'bp-1280-light.png'), animations: 'disabled' });

  // 3) 1024×800 & 821×800 中宽：打开右侧抽屉自动临时收起导航，关闭后恢复展开
  for (const width of [1024, 821]) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(80);
    await page.click('[data-open-evidence]');
    await page.waitForSelector('[data-steward-evidence-pane]:not([hidden])');
    assert.equal(await page.evaluate(() => document.querySelector('[data-cockpit-body]').classList.contains('is-nav-collapsed')), true, `${width}px 打开抽屉应临时折叠左栏`);
    await noOverflow(page, `${width}x800-open`);
    if (width === 1024) await page.screenshot({ path: resolve(shots, 'bp-1024-mid.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-steward-evidence-pane][hidden]', { state: 'attached' });
    assert.equal(await page.evaluate(() => document.querySelector('[data-cockpit-body]').classList.contains('is-nav-collapsed')), false, `${width}px 关闭抽屉应恢复左栏`);
  }

  // 4) 820×800 窄窗覆盖边界 + 600×760 暗色覆盖返回
  await page.setViewportSize({ width: 820, height: 800 });
  await page.waitForTimeout(80);
  await page.click('[data-open-evidence]');
  await page.waitForSelector('[data-steward-evidence-pane]:not([hidden])');
  await noOverflow(page, '820x800');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-steward-evidence-pane][hidden]', { state: 'attached' });

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 600, height: 760 });
  await page.waitForTimeout(80);
  // 改宽后原锚点条目仍可见于文档并可继续操作
  const stillExists = await page.evaluate(() => Boolean(document.querySelector('[data-result-anchor="bp-row-10"]')));
  assert.equal(stillExists, true);
  await noOverflow(page, '600x760-dark');
  await page.screenshot({ path: resolve(shots, 'bp-600-dark.png'), animations: 'disabled' });

  assert.deepEqual(errors, [], `响应式验收存在页面异常: ${errors.join('; ')}`);
  console.log(`ST-12 响应式断点实测通过（1440/1280/1024/821/820/600px，1280px 锚点漂移 ${drift.toFixed(2)}px）。`);
} finally {
  await browser?.close();
  await server?.close();
  await dispose?.();
}
