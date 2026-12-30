// 从仓库根目录运行。仅使用临时核心和浏览器上下文，不启动本机工作流或 Tauri。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const [active, question] = f.trio();
const target = await f.listen();
const writes = [];
const errors = [];
let browser, server;

async function open(width, scale, theme) {
  const page = await browser.newPage({ viewport: { width, height: 820 }, colorScheme: theme, deviceScaleFactor: scale, locale: 'zh-CN' });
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

async function sample(page, selector) {
  return page.evaluate(host => {
    const svg = document.querySelector(host + ' svg');
    const effects = svg.getAnimations({ subtree: true });
    for (const a of effects) { a.pause(); a.currentTime = 300; }
    const dy = sel => svg.querySelector(sel) ? new DOMMatrixReadOnly(getComputedStyle(svg.querySelector(sel)).transform).m42 : 0;
    return [effects.length, effects[0]?.effect.getTiming().duration, dy('.tie'), dy('.studs'), document.querySelectorAll('.is-acting').length];
  }, selector);
}

try {
  server = await createServer({ configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } } });
  await server.listen();
  browser = await chromium.launch();
  const page = await open(1280, 1, 'light');
  await page.locator('[data-composer-editor="session"]').fill('先保留这段草稿');
  await page.evaluate(() => {
    const editor = window.before = document.querySelector('[data-composer-editor="session"]');
    getSelection().setBaseAndExtent(editor.firstChild, 1, editor.firstChild, 4);
  });
  await enter(page);
  assert.deepEqual(await sample(page, '[data-entry-mark]'), [4, 760, 2, 1, 1]);
  assert.equal(await page.evaluate(() => {
    const entry = document.querySelector('[data-steward]'), icon = entry.querySelector('svg');
    window.app.data.items[0].workItem.title += ' · 更新';
    window.app.render();
    return document.activeElement === entry && entry.querySelector('svg') === icon && icon.getAnimations({ subtree: true }).length === 4;
  }), true);
  await page.click('[data-rail-toggle-nav]');
  assert.equal(await page.locator('.is-acting').count(), 0);
  await page.click('[data-rail-toggle-nav]');
  await page.click('[data-steward-profile]');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => [window.app.activeView, getSelection().toString(),
    window.before === document.querySelector('[data-composer-editor="session"]'), window.before.textContent]),
    ['sessions', '保留这', true, '先保留这段草稿']);
  await enter(page);
  assert.equal(await page.locator('.is-acting').count(), 0);
  await page.click('[data-choose]');
  for (const box of await page.locator('.steward-projects input[name=projectIds]').all()) {
    assert.equal(await box.isChecked(), false);
    await box.check();
  }
  await page.click('.steward-editor [type=submit]');
  await page.waitForSelector('[data-kind=question]');
  assert.equal(await page.locator('[data-kind=question] p').innerText(), '保留几天的审批记录？');
  assert.equal(await page.locator('[data-steward-status]').innerText(), '1 项待看');
  assert.match(await page.locator('[data-kind=review]').innerText(), /待核验/);
  await capture(page, 'three');
  await page.click('[data-steward-profile]');
  await capture(page, 'icons');
  for (const id of ['bell', 'compass', 'orbit', 'cat', 'rabbit', 'joint', 'kite', 'fish', 'doll', 'bow']) {
    await page.click('.steward-options [value="' + id + '"] + span');
    const [effects, duration, , , count] = await sample(page, '[data-preview]');
    assert.ok(effects >= 1 && duration === 760 && count === 1, id + ' 只在预览位动一次');
  }
  await page.evaluate(() => { for (const a of document.querySelector('[data-preview]').getAnimations({ subtree: true })) a.play(); });
  await page.waitForFunction(() => !document.querySelector('.is-acting'));
  await page.locator('[name=displayName]').fill('小满');
  assert.equal(await page.locator('.is-acting').count(), 0);
  await page.click('.steward-options [value=rabbit] + span');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => !document.querySelector('.is-acting'));
  await page.click('.steward-options [value=bow] + span');
  assert.equal(await page.locator('.is-acting').count(), 0);
  await page.click('.steward-editor [type=submit]');
  await page.waitForFunction(() => document.querySelector('[data-steward-name]').textContent === '小满');
  await page.click('[data-kind=question] button');
  await page.waitForSelector('.steward-return');
  assert.equal(await page.locator('.steward-return').innerText(), '回到小满');
  assert.equal(await page.evaluate(() => window.app.selected), question.item.id);
  await page.click('.steward-return');
  await page.waitForSelector('[data-kind=question]');
  await page.click('[data-steward-scope]');
  assert.equal(await page.locator('[name=manageProjectIds]:checked').count(),0);
  await page.check('[name=manageProjectIds][value=relay]');
  await capture(page, 'scope');
  await page.click('.steward-route summary');
  await page.getByText(/暂无可用的官方直连/).waitFor();
  assert.equal(await page.locator('[name=outboundProjectIds]:checked').count(),0);
  await page.click('.steward-editor [type=submit]');
  await page.waitForSelector('[data-kind=question]');
  await page.click('[data-steward-close]');
  const menu = async action=>{
    await page.click('[data-session-more-toggle]');
    await page.click('[data-steward-action='+action+']');
  };
  await menu('bind');
  await page.waitForSelector('.steward-state');
  assert.equal(await page.locator('.steward-state').innerText(),'跟踪中');
  await menu('pause');
  await page.getByText('托管已暂停',{exact:true}).waitFor();
  await menu('resume');
  await page.getByText('跟踪中',{exact:true}).waitFor();
  await enter(page);
  await page.waitForSelector('.steward-contract');
  const box=page.locator('.steward-compose textarea');
  await box.fill('Relay 修好重复审批，答过的不再问。客户说：不能动数据库。Desk 只做设计拆分。我再说：都不要推送。');
  await box.dispatchEvent('keydown',{key:'Enter',isComposing:true});
  assert.equal(await page.locator('.steward-turn').count(),0);
  await box.press('Enter');
  await page.waitForSelector('.steward-turn');
  await page.click('.steward-turn summary');
  const detail=page.locator('.steward-turn details');
  assert.deepEqual(await detail.locator('li p').allTextContents(),['Relay 修好重复审批，答过的不再问。','Desk 只做设计拆分。']);
  assert.match(await detail.innerText(),/共同约束\s*我再说：都不要推送。\s*未分配给项目\s*客户说：不能动数据库。/);
  await page.locator('.steward-turn').scrollIntoViewIfNeeded();
  await capture(page,'conversation');
  await box.fill('管家里尚未发出的草稿');
  await page.click('[data-steward-close]');
  await enter(page);
  await page.waitForSelector('.steward-turn');
  assert.equal(await box.inputValue(),'管家里尚未发出的草稿');
  await page.click('.steward-contract summary');
  assert.equal(await page.locator('.steward-contract textarea').evaluate(el=>el.maxLength),10000);
  assert.equal(await box.evaluate(el=>el.maxLength),6000);
  await page.fill('.steward-contract textarea','答过的不再问，保留未答项。');
  await page.click('[data-control=revise]');
  await page.getByText('跟踪约定 · 第 2 版').waitFor();
  await page.click('[data-control=release]');
  await page.waitForSelector('.steward-contract',{state:'detached'});
  assert.equal(f.store.getStageTask(question.stage.id).attempts,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM steward_actions').get().n,0);
  await page.close();

  const narrow = await open(600, 2, 'dark');
  await enter(narrow);
  await narrow.waitForSelector('[data-kind=question]');
  const mark = await narrow.locator('[data-entry-mark]').isVisible() ? '[data-entry-mark]' : '[data-heading-mark]';
  assert.deepEqual(await sample(narrow, mark), [4, 760, 2, 1, 1]);
  await capture(narrow, 'narrow');
  if (mark === '[data-entry-mark]') await narrow.click('[data-rail-toggle-nav]');
  await narrow.waitForSelector('.steward-turn');
  await capture(narrow, 'collapsed');
  assert.equal(await narrow.locator('[data-heading-mark]').isVisible(), true);
  assert.equal(await narrow.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const broken = f.seed('armil', '导出记录');
  const snapshot = f.local.sessionSnapshotForRuntime;
  f.local.sessionSnapshotForRuntime = function(stage, options) {
    if (stage.id === broken.stage.id && options?.retain === false) throw new Error('隔离测试：日志不可读');
    return snapshot.call(this, stage, options);
  };
  await narrow.evaluate(() => window.app.refresh());
  await narrow.waitForSelector('[data-kind=unavailable]');
  assert.equal(await narrow.locator('[data-steward-status]').textContent(), '1 项待看');
  await capture(narrow, 'partial');
  f.local.sessionSnapshotForRuntime = snapshot;
  await narrow.click('.steward-reader [data-retry]');
  await narrow.waitForSelector('[data-kind=unavailable]', { state: 'detached' });
  assert.equal(await narrow.locator('[data-kind=running]').count(), 2);
  await narrow.close();

  // 浏览器隐藏元素时 scrollTop 会读到 0。切走后再触发一次真实的侧栏刷新，
  // 让旧列表完全卸载，验证恢复靠的是离开前的位置，而非浏览器碰巧保留了节点。
  const questions = [
    ['导出设置', '1. 保留几天？\n2. 放哪里？'],
    ['默认设置', '保留几天？默认 7 天。确定吗？'],
    ['留存规则', '请选择：保留 7 天或 30 天。\n参考 https://a.invalid/?id=1'],
    ['记录期限', '保留 7 天还是 30 天？'],
  ];
  const [long] = questions.map(([title, text]) =>
    f.seed('relay', title, '已核对现行配置。'.repeat(100) + '\n\n' + text + '\n状态：等你回答'));
  f.seed('desk', '窄窗会话列表', '是否默认收起侧栏？\n状态：等你回答');
  f.seed('desk', '快捷键提示', '使用哪一组快捷键？\n状态：等你回答');
  f.seed('armil', '打开项目', '是否记住上次选中的项目？\n状态：等你回答');
  const reader = await open(1160, 1, 'light');
  await enter(reader);
  const lastQuestion = reader.locator('[data-kind=question]').filter({ hasText: '记录期限' });
  for (const [title, text] of questions) {
    const row = reader.locator('[data-kind=question]').filter({ hasText: title });
    assert.equal(await row.locator('p').innerText(), '…' + text);
  }
  await capture(reader, 'questions');
  await reader.evaluate(() => {
    document.querySelector('.steward-reader details').open = true;
    document.querySelector('.steward-reader').scrollTop = 360;
  });
  const position = () => reader.evaluate(() => {
    const el = document.querySelector('.steward-reader');
    return [el.scrollTop, el.querySelector('details')?.open];
  });
  assert.deepEqual(await position(), [360, true]);
  await reader.click('[data-steward-close]');
  f.local.notifySessionChange(long.stage.id, { immediate: true });
  await reader.evaluate(() => window.app.refresh());
  await reader.waitForFunction(() => !document.querySelector('[data-steward-list] article'));
  await enter(reader);
  await lastQuestion.waitFor();
  assert.deepEqual(await position(), [360, true]);
  await reader.click('[data-steward-close]');
  await reader.evaluate(() => {
    window.app.state = { kind: 'reconnecting' };
    window.app.render();
  });
  await enter(reader);
  assert.match(await reader.locator('[data-steward-list]').innerText(), /已离线[\s\S]*上次核对：\d/);
  assert.equal(await reader.locator('[data-steward-list] article').count(), 0);
  assert.equal(await reader.locator('[data-steward-scope]').isDisabled(), true);
  await capture(reader, 'offline');
  assert.deepEqual(errors, []);
  const controlId=f.db.prepare('SELECT id FROM steward_mandates').get().id;
  const controlPath='POST /api/v1/steward/mandates/'+controlId+'/control';
  assert.deepEqual(writes, [...Array(3).fill('PATCH /api/v1/steward/settings'),
    'POST /api/v1/steward/mandates', controlPath, controlPath, 'POST /api/v1/steward/messages', controlPath, controlPath]);
  console.log('通过：三项目、原会话往返、选区、十款图标、减弱动态、1× 亮色和 2× 600px 暗色、长回复、列表位置、离线进入；授权/交接/暂停/恢复/修订/收回、IME、独立草稿和分项目原话；只写管家接口。');
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
