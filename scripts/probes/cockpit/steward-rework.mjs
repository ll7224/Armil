// 从仓库根目录运行。仅使用临时核心与 Playwright Chromium，不启动本机工作流或 Tauri。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { AttemptInbox } from '../../../src/task-center/live-input.ts';
import { stageLogPath } from '../../../src/task-center/stage-logs.ts';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-rework';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const sRelay = f.seed('relay', '修审批重启重复', '已完成部分测试。\n状态：完成');
const relayDir = f.registry.getById('relay').workspaceDir;
mkdirSync(join(relayDir, 'tests'), { recursive: true });
writeFileSync(join(relayDir, 'tests', 'rework-probe.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('已答不再问', () => { assert.equal(1 + 1, 2); });
test('未答仍可操作', (ctx) => { ctx.skip('尚未补测'); });
`);

const target = await f.listen();
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids });
const ck = (await f.post('/steward/checks', {
  projectId: 'relay', name: '重启审批检查', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
  testFiles: ['tests/rework-probe.test.mjs'],
  cases: [
    { id: 'c1', label: '已答不再问', file: 'tests/rework-probe.test.mjs', casePath: ['已答不再问'] },
    { id: 'c2', label: '未答仍可操作', file: 'tests/rework-probe.test.mjs', casePath: ['未答仍可操作'] },
  ],
})).body;
const mandate = (await f.post('/steward/mandates', {
  requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id,
  attempt: 1, original: '修好重启后审批重复弹出：已答不再问，未答仍可操作；不能改审批策略。',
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
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-rework-qa';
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
  [document.documentElement, ...document.querySelectorAll('.steward-reader, .steward-evidence-pane, [data-ev-rework]')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)));

try {
  server = await createServer({ configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } } });
  await server.listen();
  browser = await chromium.launch();

  // 1. 浅色宽屏：打开管家 -> 打开验收依据抽屉 -> 可定向仅补缺项
  const page = await open(1280, 'light');
  await page.click('[data-steward]');
  await page.waitForSelector(`[data-open-evidence="${mandate.id}"]`);
  await page.click(`[data-open-evidence="${mandate.id}"]`);
  await page.waitForSelector('[data-ev-rework] [data-evidence-rework]');
  assert.match(await page.locator('[data-ev-rework]').innerText(), /仅补缺项（1\/2）/);
  await noOverflow(page);
  await capture(page, 'rework-ready-light');

  // 2. 点击「仅补缺项（1/2）」-> 转为返工中（1/2）
  await page.click('[data-evidence-rework]');
  await page.waitForFunction(() => document.querySelector('[data-ev-rework]')?.getAttribute('data-rework-status') === 'reworking');
  assert.match(await page.locator('[data-ev-rework]').innerText(), /定向返工与止损 · 1\/2/);
  await noOverflow(page);
  await capture(page, 'rework-sent-light');

  // 3. 模拟原会话回复但未改任何文件 -> 对账落定 -> 重新核对呈现立即止损与尝试记录
  const inbox = new AttemptInbox(sRelay.dir);
  const last = inbox.inputs().at(-1);
  if (last) writeFileSync(join(sRelay.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: last.seq }));
  const log = stageLogPath(join(f.root, 'data'), sRelay.stage.id, 1);
  appendFileSync(log, [
    { method: 'turn/started', params: { turn: { id: 't2' } } },
    { method: 'item/completed', params: { turnId: 't2', item: { id: 'ans-t2', type: 'agentMessage', text: '暂未补测。\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 't2', status: 'completed' } } },
  ].map(r => JSON.stringify(r) + '\n').join(''));
  f.local.notifySessionChange(sRelay.stage.id, { immediate: true });
  await f.post('/steward/rework/reconcile', {});

  await page.click('[data-evidence-refresh]');
  await page.waitForFunction(() => document.querySelector('[data-ev-rework]')?.getAttribute('data-rework-status') === 'stopped_same_failure');
  await page.waitForFunction(() => /止损/.test(document.querySelector('[data-rework-line]')?.textContent ?? ''));
  assert.match(await page.locator('[data-ev-rework]').innerText(), /立即止损/);
  assert.match(await page.locator('[data-ev-rework]').innerText(), /已落定/);
  await noOverflow(page);
  await capture(page, 'rework-stoploss-light');
  await page.close();

  // 4. 暗色宽屏与 600px 窄窗验收
  const dark = await open(1280, 'dark');
  await dark.click('[data-steward]');
  await dark.waitForSelector(`[data-open-evidence="${mandate.id}"]`);
  await dark.click(`[data-open-evidence="${mandate.id}"]`);
  await dark.waitForFunction(() => document.querySelector('[data-ev-rework]')?.getAttribute('data-rework-status') === 'stopped_same_failure');
  await noOverflow(dark);
  await capture(dark, 'rework-stoploss-dark');
  await dark.close();

  const narrow = await open(600, 'dark');
  const entry = narrow.locator('[data-steward]');
  if (!await entry.isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await entry.click();
  await narrow.waitForSelector(`[data-open-evidence="${mandate.id}"]`);
  if (await narrow.locator('[data-steward]').isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await narrow.click(`[data-open-evidence="${mandate.id}"]`);
  await narrow.waitForFunction(() => document.querySelector('[data-ev-rework]')?.getAttribute('data-rework-status') === 'stopped_same_failure');
  await noOverflow(narrow);
  await capture(narrow, 'rework-narrow-dark');
  await narrow.close();

  assert.deepEqual(errors, []);
  console.log('PASS: ST-07 rework drawer, targeted supplement, immediate stop-loss, dark 1280 & 600px.');
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
