// 从仓库根目录运行。仅使用临时核心与 Playwright Chromium，实测 ST-09 20 条样例第 10 条切版 ≤ 2 CSS px 漂移、600px 亮暗与受控预览。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-results';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const [sArmil, sRelay, sDesk] = f.trio();
const deskDir = f.registry.getById('desk').workspaceDir;
mkdirSync(join(deskDir, 'preview'), { recursive: true });
writeFileSync(join(deskDir, 'preview', 'narrow.html'), '<!doctype html><html><body><p>Desk sample</p></body></html>');

const makeItems = (ver, lineHeight, statusDot, extraTopText = false) => Array.from({ length: 20 }, (_, i) => ({
  anchorId: `session-${String(i + 1).padStart(2, '0')}`,
  title: `会话条目 #${i + 1}`,
  subtitle: extraTopText && i < 9 ? `第 ${ver} 版前九条新增多行说明，用于检验不同高度下的精确锚点补偿不漂移。` : `第 ${ver} 版窄窗行高 ${lineHeight} · 状态点 ${statusDot}`,
  statusLabel: i === 9 ? '待核验' : '进行中',
  attributes: { lineHeight, statusDot },
}));

const target = await f.listen();
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay', 'desk'] });
const mDesk = (await f.post('/steward/mandates', {
  requestId: randomUUID(), version: 2, workItemId: sDesk.item.id, stageId: sDesk.stage.id,
  attempt: 1, original: '丙先交 20 条会话的可滚动样例，确认行距与状态点',
})).body;
const v1 = (await f.post(`/steward/mandates/${mDesk.id}/results`, {
  kind: 'sample', title: '丙窄窗会话列表样例', summary: '第 1 版：初版行距与状态点',
  items: makeItems(1, '1.6', '6px', false),
  previewRefs: [
    { refId: 'html-1', kind: 'static_html', label: '窄窗静态样例', relPath: 'preview/narrow.html' },
    { refId: 'img-miss', kind: 'image', label: '缺失的暗色图', relPath: 'preview/missing.png' },
  ],
})).body;
await f.post(`/steward/results/${v1.id}/feedback`, {
  requestId: randomUUID(), hostId: v1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
  expectedArtifactVersion: v1.artifactVersion, action: 'keep',
});
writeFileSync(join(deskDir, 'style.css'), '.dot { width: 8px; }');
const v2 = (await f.post(`/steward/mandates/${mDesk.id}/results`, {
  kind: 'sample', title: '丙窄窗会话列表样例', summary: '第 2 版：增强状态点，保留行距',
  baseResultId: v1.id, intendedTargets: ['statusDot'],
  items: makeItems(2, '1.6', '8px', true),
  previewRefs: [
    { refId: 'html-1', kind: 'static_html', label: '窄窗静态样例', relPath: 'preview/narrow.html' },
    { refId: 'img-miss', kind: 'image', label: '缺失的暗色图', relPath: 'preview/missing.png' },
  ],
})).body;
writeFileSync(join(deskDir, 'style.css'), '.dot { width: 10px; line-height: 1.3; }');
const v3 = (await f.post(`/steward/mandates/${mDesk.id}/results`, {
  kind: 'sample', title: '丙窄窗会话列表样例', summary: '第 3 版：调大状态点（意外改坏行距）',
  baseResultId: v2.id, intendedTargets: ['statusDot'],
  items: makeItems(3, '1.3', '10px', false),
  previewRefs: [
    { refId: 'html-1', kind: 'static_html', label: '窄窗静态样例', relPath: 'preview/narrow.html' },
    { refId: 'img-miss', kind: 'image', label: '缺失的暗色图', relPath: 'preview/missing.png' },
  ],
})).body;

const errors = [];
let browser, server;

async function open(width, theme) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: 1, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-results-qa';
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
  [document.documentElement, ...document.querySelectorAll('.steward-reader, [data-results], .steward-evidence-pane')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)));

try {
  server = await createServer({ configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } } });
  await server.listen();
  browser = await chromium.launch();

  // 1. 亮色 1280：滚到第 10 条，在 v3 与 v2（前 9 条高度不同！）之间来回切换，实测第 10 条偏移 ≤ 2 CSS px
  const page = await open(1280, 'light');
  await page.click('[data-steward]');
  await page.waitForSelector(`[data-result-id="${v3.id}"]`);

  const measure10 = () => page.evaluate(() => {
    const scroller = document.querySelector('[data-result-scroller]');
    const item10 = document.querySelector('[data-result-anchor="session-10"]');
    return item10.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  });

  // 把第 10 条滚到滚动区顶部附近（保留可见）
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-result-scroller]');
    const item10 = document.querySelector('[data-result-anchor="session-10"]');
    scroller.scrollTop = item10.offsetTop - scroller.offsetTop;
  });
  const beforeTop = await measure10();
  await page.click(`[data-result-toggle-prev="${mDesk.id}"]`);
  await page.waitForSelector(`[data-result-id="${v2.id}"]`);
  const afterPrevTop = await measure10();
  assert.ok(Math.abs(afterPrevTop - beforeTop) <= 2, `切上一版第 10 条偏移超限：before=${beforeTop}, after=${afterPrevTop}`);

  await page.click(`[data-result-toggle-current="${mDesk.id}"]`);
  await page.waitForSelector(`[data-result-id="${v3.id}"]`);
  const afterCurTop = await measure10();
  assert.ok(Math.abs(afterCurTop - beforeTop) <= 2, `切回当前版第 10 条偏移超限：before=${beforeTop}, after=${afterCurTop}`);

  // 打开右侧「范围与预览」+ 第 10 条「对此条提意见」截图
  await page.click(`[data-result-detail-open="${mDesk.id}"]`);
  await page.waitForSelector('[data-result-detail-body]');
  await page.click(`[data-result-anchor="session-10"] [data-result-feedback-open="${v3.id}"]`);
  await page.waitForSelector('[data-result-feedback-input]');
  await noOverflow(page);
  await capture(page, 'results-regression-feedback-light');
  await page.close();

  // 2. 暗色 1280 与 600px 窄窗（含暗/亮）
  const dark = await open(1280, 'dark');
  await dark.click('[data-steward]');
  await dark.waitForSelector(`[data-result-id="${v3.id}"]`);
  await dark.click(`[data-result-detail-open="${mDesk.id}"]`);
  await dark.waitForSelector('[data-result-detail-body]');
  await noOverflow(dark);
  await capture(dark, 'results-dark');
  await dark.close();

  const narrow = await open(600, 'dark');
  const entry = narrow.locator('[data-steward]');
  if (!await entry.isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await entry.click();
  await narrow.waitForSelector(`[data-result-id="${v3.id}"]`);
  if (await narrow.locator('[data-steward]').isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await narrow.locator('[data-results]').scrollIntoViewIfNeeded();
  await noOverflow(narrow);
  await capture(narrow, 'results-narrow-dark');
  await narrow.close();

  const narrowLight = await open(600, 'light');
  const entryL = narrowLight.locator('[data-steward]');
  if (!await entryL.isVisible()) await narrowLight.click('[data-rail-toggle-nav]');
  await entryL.click();
  await narrowLight.waitForSelector(`[data-result-id="${v3.id}"]`);
  if (await narrowLight.locator('[data-steward]').isVisible()) await narrowLight.click('[data-rail-toggle-nav]');
  await narrowLight.locator('[data-results]').scrollIntoViewIfNeeded();
  await noOverflow(narrowLight);
  await capture(narrowLight, 'results-narrow-light');
  await narrowLight.close();

  assert.deepEqual(errors, []);
  console.log(`PASS: ST-09 20-item anchor drift <=2px (prev=${Math.abs(afterPrevTop - beforeTop).toFixed(2)}px, cur=${Math.abs(afterCurTop - beforeTop).toFixed(2)}px), regressions, feedback, dark 1280 & 600px light/dark.`);
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
