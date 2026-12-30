// 从仓库根目录运行。仅使用临时核心与 Playwright Chromium，不启动本机工作流或 Tauri。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-acceptance';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const sRelay = f.seed('relay', '修审批重启重复', '已全部通过。\n状态：完成');
const relayDir = f.registry.getById('relay').workspaceDir;
mkdirSync(join(relayDir, 'tests'), { recursive: true });
writeFileSync(join(relayDir, 'tests', 'accept-probe.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('已答不再问', () => { assert.equal(1 + 1, 2); });
test('未答仍可操作', () => { assert.equal(2 + 2, 4); });
`);

const target = await f.listen();
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'], acceptProjectIds: ['relay'] });
const ck = (await f.post('/steward/checks', {
  projectId: 'relay', name: '重启审批黑盒检查', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
  testFiles: ['tests/accept-probe.test.mjs'],
  cases: [
    { id: 'c1', label: '已答不再问', file: 'tests/accept-probe.test.mjs', casePath: ['已答不再问'] },
    { id: 'c2', label: '未答仍可操作', file: 'tests/accept-probe.test.mjs', casePath: ['未答仍可操作'] },
  ],
})).body;
const mandate = (await f.post('/steward/mandates', {
  requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id,
  attempt: 1, original: '修好重启后审批重复弹出：已答不再问，未答仍可操作。',
})).body;
await f.post(`/steward/mandates/${mandate.id}/verify`, {
  requestId: randomUUID(), epoch: mandate.epoch, revision: mandate.revision, checkId: ck.id,
});
for (let i = 0; i < 200; i++) {
  const ev = await f.request(`/steward/mandates/${mandate.id}/evidence?fresh=1`);
  if (ev.status === 200 && ev.body.verdict !== 'running') break;
  await pause(25);
}

const errors = [];
let browser, server;

async function open(width, theme) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: 1, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-acceptance-qa';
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
  [document.documentElement, ...document.querySelectorAll('.steward-reader, .steward-evidence-pane, [data-ev-accept], [data-acceptances]')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)));

try {
  server = await createServer({ configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } } });
  await server.listen();
  browser = await chromium.launch();

  // 1. 亮色宽屏：范围弹窗 5 列（含「允许代验」）截图 + 依据抽屉满足代验门槛
  const page = await open(1280, 'light');
  await page.click('[data-steward]');
  await page.waitForSelector('[data-steward-scope]:not([disabled])');
  await page.click('[data-steward-scope]');
  await page.waitForSelector('[name=acceptProjectIds][value="relay"]');
  await capture(page, 'scope-5col-light');
  await page.click('dialog [data-cancel]');

  await page.waitForSelector(`[data-open-evidence="${mandate.id}"]`);
  await page.click(`[data-open-evidence="${mandate.id}"]`);
  await page.waitForSelector('[data-ev-accept] [data-evidence-accept]');
  assert.match(await page.locator('[data-ev-accept]').innerText(), /由管家代验结案/);
  await noOverflow(page);
  await capture(page, 'accept-eligible-light');

  // 2. 点击代验 -> 诚实展示「验收退出中」 -> 模拟 0 退出完成 -> 主区呈现保全记录与自动动作计数
  await page.click('[data-evidence-accept]');
  await page.waitForFunction(() => document.querySelector('[data-ev-accept]')?.getAttribute('data-accept-status') === 'accepting');
  f.store.completeStage(sRelay.stage.id, 'fixture', '已全部通过。');
  await page.waitForSelector('[data-acceptances]:not([hidden]) [data-acceptance-outcome="completed"]');
  assert.match(await page.locator('[data-steward-auto-stats]').innerText(), /管家已验收 1/);
  await noOverflow(page);
  await capture(page, 'accept-completed-light');
  await page.close();

  // 3. 暗色 1280 & 暗色 600px 窄窗展示已保全验收记录
  const dark = await open(1280, 'dark');
  await dark.click('[data-steward]');
  await dark.waitForSelector('[data-acceptances]:not([hidden]) [data-acceptance-outcome="completed"]');
  await dark.click('[data-acceptances] details summary');
  await noOverflow(dark);
  await capture(dark, 'accept-completed-dark');
  await dark.close();

  const narrow = await open(600, 'dark');
  const entry = narrow.locator('[data-steward]');
  if (!await entry.isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await entry.click();
  await narrow.waitForSelector('[data-acceptances]:not([hidden]) [data-acceptance-outcome="completed"]');
  if (await narrow.locator('[data-steward]').isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await noOverflow(narrow);
  await capture(narrow, 'accept-narrow-dark');
  await narrow.close();

  assert.deepEqual(errors, []);
  console.log('PASS: ST-08 5-col scope, autonomous acceptance, preserved evidence & auto stats, dark 1280 & 600px.');
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
