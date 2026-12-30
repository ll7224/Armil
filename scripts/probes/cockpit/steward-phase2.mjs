// 从仓库根目录运行。仅使用临时核心与 Playwright Chromium，验证 ST-13 ~ ST-16 亮暗与 600px 窄窗真实渲染。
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
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-30-steward-phase2';
if (shots) mkdirSync(shots, { recursive: true });

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const [sArmil] = f.trio();
const target = await f.listen();

// 启用管家并授予 relay/desk 读+管+派发、armil 只读
await f.request('/steward/settings', {
  version: 1,
  enabled: true,
  projectIds: ['armil', 'relay', 'desk'],
  manageProjectIds: ['relay', 'desk'],
  dispatchProjectIds: ['relay', 'desk'],
  dispatchPolicies: [
    { projectId: 'relay', allowedEngines: ['codex'], allowedWebhooks: [] },
    { projectId: 'desk', allowedEngines: ['codex'], allowedWebhooks: [] },
  ],
});

// 预置 ST-13 历史学习（先提议后否决再仅对项目乙生效）
const learn0 = (await f.request('/steward/learning')).body;
await f.request('/steward/learning/config', {
  version: learn0.config.version,
  enabled: true,
  projectIds: ['armil', 'relay'],
  dailyItemBudget: 30,
});
const prop = (await f.post('/steward/learning/ingest', {
  projectId: 'relay', sourceKind: 'session', sourceId: 'sess-1', sourceVersion: 'v1',
  sourceLabel: '早期讨论第 1 轮', topicKey: 'approval-policy', status: 'proposed',
  title: '重启后忽略旧审批', summary: '早期提案：重启后直接丢弃旧审批。',
})).body.item;
await f.request(`/steward/learning/items/${encodeURIComponent(prop.id)}`, { action: 'reject' });
await f.post('/steward/learning/ingest', {
  projectId: 'relay', sourceKind: 'feedback', sourceId: 'fb-2', sourceVersion: 'v2',
  sourceLabel: '项目乙复盘拍板', sourceExcerpt: '答过的审批不再问，未答的必须保留。',
  topicKey: 'approval-policy', status: 'confirmed',
  title: '项目乙审批去重约定', summary: '答过的审批不再重复问，未答的必须保留等待人工处理。',
});

// 预置 ST-14 项目纠偏
await f.post('/steward/directives', {
  requestId: randomUUID(),
  projectId: 'relay',
  rawText: '乙这周只修稳定性，暂停新功能',
});

// 预置 ST-15 容量调度（3 页面共享风格：1 先行样例 + 2 暂缓 + 1 可自动核验放行）
await f.post('/steward/capacity/enqueue', {
  actionKey: 'probe-page-1', projectId: 'desk', title: '列表页窄窗样式', goal: '窄窗重排列表页',
  scopeKey: 'page:list', styleGroupKey: 'narrow-v1', verificationMode: 'subjective_sample',
  signals: { quotaState: 'available', manualSessionsActive: 0 },
});
await f.post('/steward/capacity/enqueue', {
  actionKey: 'probe-page-2', projectId: 'desk', title: '详情页窄窗样式', goal: '窄窗重排详情页',
  scopeKey: 'page:detail', styleGroupKey: 'narrow-v1', verificationMode: 'subjective_sample',
  signals: { quotaState: 'available', manualSessionsActive: 0 },
});
await f.post('/steward/capacity/enqueue', {
  actionKey: 'probe-auto-1', projectId: 'relay', title: '修复审批去重回归单测', goal: '补齐黑盒回归测试',
  verificationMode: 'auto_verifiable',
  signals: { quotaState: 'available', manualSessionsActive: 0 },
});

// 预置 ST-16 长期托管职责 + 复用建议 + 越界建议
const charter = (await f.post('/steward/charters', {
  projectId: 'relay',
  scopeSummary: '只守护项目乙稳定性与回归测试',
  allowedWorkKinds: ['stability'],
  excludedWorkKinds: ['new_feature'],
  maxDispatchesPerDay: 3,
})).body;
await f.post(`/steward/charters/${encodeURIComponent(charter.id)}/events`, {
  eventKey: 'probe-idle', eventKind: 'idle_tick', detail: '例行巡检无新异常',
});
await f.post(`/steward/charters/${encodeURIComponent(charter.id)}/events`, {
  eventKey: 'probe-reuse', eventKind: 'duplicate_work', title: '已有通用重试工具可复用',
  detail: '建议直接复用 retry-helper 而非另建一套', reuseRef: 'src/retry.ts',
});
await f.post(`/steward/charters/${encodeURIComponent(charter.id)}/events`, {
  eventKey: 'probe-oos', eventKind: 'out_of_scope_opportunity', title: '新增多租户看板功能',
  workKind: 'new_feature', detail: '超出稳定性职责范围，仅保留建议',
});

// 预置 ST-17 跨端成果视图（1 台手机伴侣仅限 desk、1 台远端桌面开放 relay+desk）
const mobCh = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
const mobDev = f.tokens.redeemPairingChallenge({ code: mobCh.code, deviceName: 'iPhone 16 Pro', platform: 'ios' });
await f.request('/steward/companion/grants', {
  deviceId: mobDev.deviceId, enabled: true, allowedProjectIds: ['desk'], allowDecisions: true,
}, f.admin, 'PUT');

const errors = [];
let browser, server;

async function open(width, theme) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: 1, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-phase2-qa';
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
  [document.documentElement, ...document.querySelectorAll('.steward-reader, [data-governance]')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)));

try {
  server = await createServer({ configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } } });
  await server.listen();
  browser = await chromium.launch();

  // 1. 亮色 1280：验证项目菜单「长期托管…」入口 + 全部 4 个增强页签（ST-13 ~ ST-16）
  const page = await open(1280, 'light');
  await page.hover('[data-project-group="relay"] > summary');
  await page.click('[data-project-menu-toggle="relay"]');
  await page.waitForSelector('[data-project-menu-action="steward-charter"]');
  await page.click('[data-project-menu-action="steward-charter"]');
  await page.waitForSelector('[data-gov-panel="charters"] [data-charter-id]');
  await page.locator('[data-governance]').scrollIntoViewIfNeeded();
  await noOverflow(page);
  await capture(page, 'charters-light');

  // 切到历史学习并执行召回
  await page.click('[data-gov-tab="learning"]');
  await page.waitForSelector('[data-learning-config-form]');
  await page.selectOption('[data-learning-recall-form] select[name="projectId"]', 'relay');
  await page.fill('[data-learning-recall-form] input[name="query"]', '审批 去重');
  await page.click('[data-learning-recall-form] button[type="submit"]');
  await page.waitForSelector('[data-learning-recall-result]');
  assert.match(await page.locator('[data-learning-recall-result]').innerText(), /项目乙审批去重约定/);
  await page.locator('[data-governance]').scrollIntoViewIfNeeded();
  await noOverflow(page);
  await capture(page, 'learning-light');

  // 切到容量调度
  await page.click('[data-gov-tab="capacity"]');
  await page.waitForSelector('[data-capacity-runtime]');
  assert.match(await page.locator('[data-gov-panel="capacity"]').innerText(), /先行样例/);
  assert.match(await page.locator('[data-gov-panel="capacity"]').innerText(), /等样例确认/);
  await page.locator('[data-governance]').scrollIntoViewIfNeeded();
  await noOverflow(page);
  await capture(page, 'capacity-light');
  // 切到跨端成果（ST-17）
  await page.click('[data-gov-tab="companion"]');
  await page.waitForSelector('[data-companion-grant-form]');
  assert.match(await page.locator('[data-gov-panel="companion"]').innerText(), /iPhone 16 Pro/);
  await page.locator('[data-governance]').scrollIntoViewIfNeeded();
  await noOverflow(page);
  await capture(page, 'companion-light');
  await page.close();

  // 2. 暗色 1280：长期托管 + 项目纠偏
  const dark = await open(1280, 'dark');
  await dark.click('[data-steward]');
  await dark.waitForSelector('[data-gov-toggle-expand]');
  await dark.click('[data-gov-toggle-expand]');
  await dark.click('[data-gov-tab="directives"]');
  await dark.waitForSelector('[data-directive-id]');
  await dark.locator('[data-governance]').scrollIntoViewIfNeeded();
  await noOverflow(dark);
  await capture(dark, 'directives-dark');
  await dark.close();

  // 3. 暗色 600px 窄窗：零水平溢出，全部控件可操作
  const narrow = await open(600, 'dark');
  const entry = narrow.locator('[data-steward]');
  if (!await entry.isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await narrow.click('[data-steward]');
  await narrow.waitForSelector('[data-gov-toggle-expand]');
  await narrow.click('[data-gov-toggle-expand]');
  await narrow.click('[data-gov-tab="charters"]');
  await narrow.waitForSelector('[data-charter-id]');
  await narrow.locator('[data-governance]').scrollIntoViewIfNeeded();
  await noOverflow(narrow);
  await capture(narrow, 'charters-narrow-dark');
  await narrow.close();

  assert.deepEqual(errors, []);
  console.log('steward-phase2 chromium probe passed');
} finally {
  await browser?.close();
  await server?.close();
  await dispose?.();
}
