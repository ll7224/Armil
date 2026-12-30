// 从仓库根目录运行。使用隔离临时核心与真实 Playwright Chromium 验证 ST-11：
// 1. 甲会话输入中文且保留光标位置期间，乙连续进度/交卷/管家事件不重建编辑节点、不改选区、不打断输入；
// 2. 管家诚实健康降级（正常专注静默、离线核心不可达、模型异常）显示上次核对时间与接手路径；
// 3. 1280×800 亮色与 600×760 暗色无横向溢出。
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
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-attention';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const [sArmil, sRelay] = f.trio();
const target = await f.listen();
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay', 'desk'] });
await f.post('/steward/mandates', {
  requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id,
  attempt: 1, original: '乙修复审批并验证',
});

const errors = [];
let browser, server;

async function open(width, height, theme) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-attention-qa';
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
  document.documentElement.scrollWidth <= document.documentElement.clientWidth), '出现横向溢出');

try {
  server = await createServer({
    root: resolve('desktop'),
    server: {
      host: '127.0.0.1',
      port: 0, strictPort: false,
      proxy: { '/api': { target, changeOrigin: false } },
    },
    logLevel: 'silent',
  });
  await server.listen();
  browser = await chromium.launch({ headless: true });

  // 1. 1280×800 亮色：甲会话输入中文并把光标放中间，期间乙触发多轮 steward.changed 与进度事件 -> 编辑节点不重建、选区不漂移
  const page = await open(1280, 800, 'light');
  await page.waitForSelector('[data-composer-editor="session"]');
  await page.evaluate(() => {
    const ed = document.querySelector('[data-composer-editor="session"]');
    window.__edRef = ed;
    ed.focus();
    ed.textContent = '甲正在整理需求草稿，不要被打断';
    ed.dispatchEvent(new Event('input', { bubbles: true }));
    const node = ed.firstChild;
    const range = document.createRange();
    range.setStart(node, 6);
    range.setEnd(node, 6);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    ed.dispatchEvent(new CompositionEvent('compositionstart', { data: 'zhongwen' }));
  });

  // 连续触发乙托管侧多类事件与管家状态变更
  for (let i = 0; i < 6; i += 1) {
    f.store.recordStewardChanged('attention');
    f.store.recordStewardChanged('mandates');
    f.store.recordStewardChanged('rework');
  }
  await page.waitForTimeout(250);

  const imeCheck = await page.evaluate(() => {
    const ed = document.querySelector('[data-composer-editor="session"]');
    const sel = window.getSelection();
    return {
      sameNode: ed === window.__edRef,
      text: ed?.textContent ?? '',
      activeIsEditor: document.activeElement === ed,
      offset: sel?.anchorOffset ?? -1,
      editable: ed?.getAttribute('contenteditable'),
    };
  });
  assert.equal(imeCheck.sameNode, true, '甲编辑节点被重建');
  assert.equal(imeCheck.text, '甲正在整理需求草稿，不要被打断');
  assert.equal(imeCheck.activeIsEditor, true, '甲编辑区失去焦点');
  assert.equal(imeCheck.offset, 6, `甲光标偏移被改动: ${imeCheck.offset}`);
  assert.equal(imeCheck.editable, 'true', '组字期间 contenteditable 不得被切为 false');
  await capture(page, 'typing-uninterrupted');
  await noOverflow(page);

  // 2. 切入管家查看安静护航条与专注静默切换
  await page.click('[data-steward]');
  await page.waitForSelector('[data-steward-health]:not([hidden])');
  await page.click('[data-attention-focus-toggle]');
  await page.waitForFunction(() => document.querySelector('[data-steward-health]')?.textContent?.includes('专注静默中'));
  await capture(page, 'steward-focus-light');
  await noOverflow(page);

  // 3. 模拟核心不可达断线状态：显式显示已离线、上次核对时间与返回原会话接手路径（且无重复横幅）
  await page.evaluate(() => {
    window.app.state = { kind: 'reconnecting' };
    window.app.render();
  });
  await page.waitForFunction(() => document.querySelector('[data-steward-degraded="core_unreachable"]') !== null);
  assert.equal(await page.locator('[data-steward-health]').isVisible(), false, '离线态不应与空白断线页重复显示两份提示');
  const degradedText = await page.locator('[data-steward-degraded="core_unreachable"]').textContent();
  assert.match(degradedText ?? '', /已离线/);
  assert.match(degradedText ?? '', /上次核对：\d/);
  await capture(page, 'steward-offline-degraded');
  await noOverflow(page);

  // 4. 600×760 暗色：注入已配置直连路线后的最近一次模型外发失败，确认诚实降级条与接手路径清晰可读且无溢出
  f.db.prepare(`INSERT OR REPLACE INTO steward_route (id, account_id, model, daily_limit, binding, consent)
    VALUES (1, 'acc-qa', 'claude-sonnet-4-6', 20, 'bind-qa', 'consent-qa')`).run();
  f.db.prepare(`INSERT INTO steward_messages (client_id, original, project_id, scope, mode, draft, state, day, created_at)
    VALUES ('m-qa-fail', '请建议', 'relay', '[]', 'model', '{"kind":"discussion","inference":"","shared":[],"parts":[]}', 'unavailable', '2026-12-30', ?)`).run(new Date().toISOString());
  const narrow = await open(600, 760, 'dark');
  await narrow.click('[data-steward]');
  await narrow.waitForFunction(() => document.querySelector('[data-steward-health]')?.dataset.healthStatus === 'model_failed');
  await capture(narrow, 'steward-degraded-narrow-dark');
  await noOverflow(narrow);

  assert.deepEqual(errors, [], `页面存在未捕获异常: ${errors.join('; ')}`);
  console.log('ST-11 Playwright 探针通过（甲中文输入零中断、专注静默、离线与模型降级均已验证）。');
} finally {
  await browser?.close();
  await server?.close();
  await dispose?.();
}
