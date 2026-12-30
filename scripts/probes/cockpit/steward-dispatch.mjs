// 从仓库根目录运行。仅使用临时核心和浏览器上下文，不启动本机工作流或 Tauri。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS ?? 'docs/acceptance/2026-12-29-steward-dispatch';
if (shots) mkdirSync(shots, { recursive: true });
let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const active = f.seed('armil','整理快捷键说明');
for (const p of f.projects.slice(1)) execFileSync('git',['-C',p.workspaceDir,'init','-q']);
const target = await f.listen();
await f.request('/intake/settings',{ autoKeepAwake:false, paused:true });
const writes = [];
const errors = [];
let browser, server;

async function open(width, scale, theme) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: scale, locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/') && request.method() !== 'GET') writes.push(request.method() + ' ' + pathname);
  });
  page.on('response', response => {
    if (response.status() >= 400 && response.url().includes('/steward/')) errors.push(response.status());
  });
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-qa';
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
  }, { token: f.admin, id: active.item.id });
  await page.waitForFunction(() => document.querySelector('[data-steward-profile]')?.disabled === false);
  return page;
}

async function capture(page, name) {
  if (shots) await page.screenshot({ path: resolve(shots, name + '.png'), animations: 'disabled' });
}

async function enter(page) {
  const entry = page.locator('[data-steward]');
  if (!await entry.isVisible()) await page.click('[data-rail-toggle-nav]');
  await entry.focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.steward-view');
}

const assignment = 'Relay 用 Codex 修复重复审批。已答不再问，未答不能丢。Desk 调整窄窗列表，别改其他页面。共同约束：不要推送。';
const send = async (page, text, direct = false) => {
  if (direct) await page.check('[name=directDispatch]');
  const box = page.locator('.steward-compose textarea');
  await box.fill(text);
  await box.press('Enter');
  await page.waitForFunction(() => document.querySelector('.steward-compose textarea').value==='');
};
const noOverflow = async page => assert.ok(await page.evaluate(() =>
  [document.documentElement,...document.querySelectorAll('.steward-reader,.steward-editor[open],.steward-grid')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)));
try {
  server = await createServer({ configFile:false, root:resolve('desktop'), appType:'custom', cacheDir:resolve(f.root,'vite'),
    server:{host:'127.0.0.1',port:0,proxy:{'/api':target},fs:{allow:[process.cwd()]}} });
  await server.listen();
  browser = await chromium.launch();
  const page = await open(1280,1,'light');
  const original = page.locator('[data-composer-editor="session"]');
  await original.fill('保留甲项目草稿');
  await enter(page);
  await page.click('[data-choose]');
  assert.equal(await page.locator('.steward-grid > div:first-child').evaluate(el=>
    getComputedStyle(el).gridTemplateColumns.split(' ').length),4);
  for (const id of ['relay','desk']) {
    const dispatch=page.locator(`[name=dispatchProjectIds][value=${id}]`);
    assert.ok(await dispatch.isDisabled());
    await page.check(`[name=projectIds][value=${id}]`);
    await page.check(`[name=manageProjectIds][value=${id}]`);
    await dispatch.check();
    await page.check(`[data-policy=${id}] [name=engine][value=codex]`);
  }
  await noOverflow(page);
  await capture(page,'scope');
  await page.click('.steward-editor [type=submit]');
  await page.waitForSelector('.steward-compose');
  // 方案 A：勾选「直接派发」后发双项目任务，发送后开关自动复位
  await send(page,assignment,true);
  assert.equal(await page.locator('[name=directDispatch]').isChecked(),false);
  await page.waitForFunction(()=>document.querySelectorAll('.steward-turn [data-state=queued]').length===2);
  assert.equal(await original.textContent(),'保留甲项目草稿');
  assert.equal(f.store.listSessionWorkItemsPaged(f.ids,{archived:false}).length,1);
  await capture(page,'queued');
  await f.request('/intake/settings',{paused:false});
  await page.waitForFunction(()=>document.querySelectorAll('.steward-turn [data-state=dispatched]').length===2
    && document.querySelectorAll('.steward-contract').length===2);
  await page.evaluate(()=>document.querySelector('.steward-reader').scrollTo(0,100000));
  const ledger = (await f.request('/steward/dispatches')).body.items;
  assert.deepEqual(ledger.map(d=>d.projectId).sort(),['desk','relay']);
  assert.ok(ledger.every(d=>d.workItemId && d.state==='dispatched'));
  assert.equal(ledger.find(d=>d.projectId==='desk').title,'调整窄窗列表');
  assert.doesNotMatch(await page.locator('.steward-reader').innerText(),/尚未派发|仅跟踪/);
  await capture(page,'dispatched');
  const relay = ledger.find(d=>d.projectId==='relay');
  await page.click(`.steward-turn [data-steward-source="${relay.workItemId}"]`);
  await page.waitForFunction(id=>window.app.selected===id && !!document.querySelector('.steward-return'),relay.workItemId);
  await capture(page,'source');
  await page.click('.steward-return');
  await page.waitForSelector('.steward-turn');
  // 显式「派发：」前缀与勾选开关等价，命中同一原委托精确复用
  await send(page,'派发：'+assignment);
  await page.waitForFunction(()=>document.querySelectorAll('.steward-turn [data-state=reused]').length===2);
  assert.equal(f.store.listSessionWorkItemsPaged(f.ids,{archived:false}).length,3);
  await page.close();

  // Only Codex is running in the fixture. A previous Claude grant must survive an unrelated save.
  const settings = (await f.request('/steward/settings')).body;
  const prior = { projectId:'relay',allowedEngines:['codex','claude-code'],allowedWebhooks:[] };
  const patched = await f.request('/steward/settings',{version:settings.version,dispatchPolicies:[prior]});
  assert.equal(patched.status,200);
  const narrow = await open(600,1,'dark');
  await enter(narrow);
  if (await narrow.locator('[data-steward]').isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await narrow.waitForSelector('.steward-turn [data-state=reused]');
  await narrow.evaluate(()=>document.querySelector('.steward-reader').scrollTo(0,100000));
  await noOverflow(narrow);
  await capture(narrow,'narrow-dark');
  await narrow.click('[data-steward-scope]');
  await narrow.waitForSelector('[data-policy=desk] [name=engine]:checked');
  const offline = narrow.getByLabel('Claude（当前不可用）');
  await offline.waitFor();
  assert.ok(await offline.isChecked() && await offline.isEnabled());
  await noOverflow(narrow);
  await capture(narrow,'scope-dark');
  const saved = narrow.waitForResponse(r => r.url().endsWith('/steward/settings') && r.request().method()==='PATCH');
  await narrow.click('.steward-editor [type=submit]');
  assert.equal((await saved).status(),200);
  await narrow.waitForSelector('.steward-editor[open]',{state:'hidden'});
  const persisted = (await f.request('/steward/settings')).body;
  assert.deepEqual(persisted.dispatchPolicies.find(p=>p.projectId==='relay').allowedEngines,prior.allowedEngines);
  await send(narrow,'Relay 修复登录。客户说：不能动数据库。');
  await narrow.waitForSelector('[data-dispatch-project=relay]');
  assert.equal((await f.request('/steward/dispatches')).body.items.length,4);
  await narrow.click('[data-dispatch-project=relay]');
  await narrow.waitForSelector('.steward-turn [data-state=queued]');
  await narrow.close();
  assert.deepEqual(errors,[]);
  assert.equal(writes.filter(w=>w.endsWith('/dispatches')).length,1);
  console.log('PASS: 4 columns, 2 queued → 2 sessions, source/return, reuse, manual dispatch, unavailable grant preserved, dark 600px.');
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
