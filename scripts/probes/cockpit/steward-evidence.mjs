// ST-06 真实 Chromium 验收探针：三项目隔离、失败→通过→改忽略产物过期、受控引用、第 N 轮回跳与 820/821/1279/1280/600 暗色断点。
// 从仓库根目录运行；仅使用临时核心、临时 Git 仓库与隔离浏览器上下文。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AttemptInbox } from '../../../src/task-center/live-input.ts';
import { stageLogPath } from '../../../src/task-center/stage-logs.ts';
import { stewardFixture } from '../../../tests/helpers/steward.mjs';

const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(desktop.resolve('vite')).href);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const shots = process.env.STEWARD_EVIDENCE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

function initGitRepo(dir, files) {
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'qa@example.invalid']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'QA']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
}

const APP_FAILING = `import fs from 'node:fs';
const mode = process.argv[2];
const items = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
console.log(JSON.stringify({ pending: mode === 'answered' ? items.filter(x => !x.answered) : [] }));
`;

const APP_FIXED = `import fs from 'node:fs';
const items = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
console.log(JSON.stringify({ pending: items.filter(x => !x.answered) }));
`;

const RECOVERY_CHECK = `import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function probe(mode, seed) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-ev-'));
  try {
    const file = join(dir, 'state.json');
    writeFileSync(file, JSON.stringify(seed));
    const out = execFileSync(process.execPath, [join(process.cwd(), 'app.mjs'), mode, file], { encoding: 'utf8' });
    return JSON.parse(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('已答不再问', () => {
  const res = probe('answered', [{ id: 'a1', answered: true }]);
  assert.equal(res.pending.length, 0);
});

test('未答仍可操作', () => {
  const res = probe('unanswered', [{ id: 'a2', answered: false }]);
  assert.equal(res.pending.length, 1);
  assert.equal(res.pending[0].id, 'a2');
});
`;

let dispose;
const f = stewardFixture({ after(fn) { dispose = fn; } });
const relayDir = f.projects[1].workspaceDir;
initGitRepo(relayDir, {
  '.gitignore': 'dist/\n',
  'app.mjs': APP_FAILING,
  'approval-recovery.test.mjs': RECOVERY_CHECK,
});
mkdirSync(join(relayDir, 'dist'), { recursive: true });
writeFileSync(join(relayDir, 'dist/app.bundle.js'), 'bundle-v1\n');

const [active, relay] = f.trio();
// 追加到第 12 轮，让首屏 10 轮外存在更早轮次，验证跨页回跳第 N 轮
const relayLog = stageLogPath(join(f.root, 'data'), relay.stage.id, 1);
const inbox = new AttemptInbox(relay.dir);
const threadId = 'fixture-' + relay.stage.id;
for (let n = 2; n <= 12; n++) {
  const seq = inbox.send(
    id => JSON.stringify({ id, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: `第 ${n} 轮追问` }] } }),
    { kind: 'prompt', method: 'turn/start', text: `第 ${n} 轮追问` },
  );
  writeFileSync(join(relay.dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
  const tid = `t${n}`;
  appendFileSync(relayLog, [
    { id: seq, result: { turn: { id: tid } } },
    { method: 'turn/started', params: { turn: { id: tid } } },
    { method: 'item/completed', params: { turnId: tid, item: { id: `ans-${n}`, type: 'agentMessage', text: n === 12 ? '重启恢复逻辑已修改完成。\n状态：完成' : `第 ${n} 轮处理记录` } } },
    { method: 'turn/completed', params: { turn: { id: tid, status: 'completed' } } },
  ].map(r => JSON.stringify(r) + '\n').join(''));
}
f.local.notifySessionChange(relay.stage.id, { immediate: true });

const target = await f.listen();
await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'] });
const checkRes = await f.post('/steward/checks', {
  projectId: 'relay',
  name: '重启后审批恢复黑盒检查',
  testFiles: ['approval-recovery.test.mjs'],
  artifactPaths: ['dist/app.bundle.js'],
  cases: [
    { id: 'c1', label: '已答不再问', file: 'approval-recovery.test.mjs', casePath: ['已答不再问'] },
    { id: 'c2', label: '未答仍可操作', file: 'approval-recovery.test.mjs', casePath: ['未答仍可操作'] },
  ],
});
assert.equal(checkRes.status, 201);
const mandate = (await f.post('/steward/mandates', {
  workItemId: relay.item.id,
  stageId: relay.stage.id,
  attempt: 1,
  version: 2,
  original: '重启后已答不再问，未答仍可操作',
  requestId: randomUUID(),
})).body;
await f.request('/steward/mandates/' + mandate.id + '/requirements', {
  epoch: mandate.epoch,
  revision: mandate.revision,
  items: [
    { id: 'req-1', label: '已答过的审批重启后不再重复询问', kind: 'objective', checkId: checkRes.body.id, caseId: 'c1' },
    { id: 'req-2', label: '未答审批重启后仍可正常处理', kind: 'objective', checkId: checkRes.body.id, caseId: 'c2' },
  ],
}, f.admin, 'PUT');

const errors = [];
let browser, server;

async function open(width, scale, theme) {
  const page = await browser.newPage({ viewport: { width, height: 820 }, colorScheme: theme, deviceScaleFactor: scale, locale: 'zh-CN' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400 && response.url().includes('/steward/')) errors.push(`${response.status()} ${response.url()}`);
  });
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/steward-ev-qa';
  await page.route(url, route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="/src/styles.css"><link rel="stylesheet" href="/src/cockpit.css"></head><body><div id="app"></div></body></html>`,
  }));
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

try {
  server = await createServer({
    configFile: false, root: resolve('desktop'), appType: 'custom', cacheDir: resolve(f.root, 'vite'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, fs: { allow: [process.cwd()] } },
  });
  await server.listen();
  browser = await chromium.launch();

  // 1) 1280×820 1× 亮色：失败 → 修复通过 + 受控引用预览 → 改忽略产物过期 → 回跳原会话第 12 轮
  const page = await open(1280, 1, 'light');
  await page.click('[data-steward]');
  await page.waitForSelector(`[data-open-evidence="${mandate.id}"]`);
  await page.evaluate(() => {
    const d = document.querySelector('.steward-contract details');
    d.open = true;
    d.querySelector('textarea').value = '草稿未保存：保留未答项';
  });
  await page.click(`[data-open-evidence="${mandate.id}"]`);
  await page.waitForSelector('[data-evidence-run]:not([disabled])');
  assert.match(await page.locator('[data-steward-evidence-pane]').innerText(), /将以你的本机账号运行此工作区代码/);
  assert.equal(await page.evaluate(() => window.app.navCollapsed), false, '1280px 不自动折叠左栏');

  // 实测失败（已答通过、未答失败：逐条要求须精确区分）
  await page.click('[data-evidence-run]');
  await page.waitForFunction(() => document.querySelector('[data-steward-evidence-pane]')?.textContent.includes('实测失败'));
  await page.waitForFunction(() => document.querySelector('[data-verdict-line]')?.dataset.verdict === 'failed');
  assert.deepEqual(await page.evaluate(() => [
    document.querySelector('.steward-contract details').open,
    document.querySelector('.steward-contract textarea').value,
    document.documentElement.scrollWidth <= innerWidth,
    [...document.querySelectorAll('.steward-ev-reqs li')].map(li => li.dataset.reqStatus),
  ]), [true, '草稿未保存：保留未答项', true, ['verified', 'failed']]);
  await capture(page, 'evidence-fail');

  // 修复 app.mjs → 重新核对显示旧回执已过期 → 运行受信检查通过 → 打开受控回执引用
  writeFileSync(join(relayDir, 'app.mjs'), APP_FIXED);
  await page.click('[data-evidence-refresh]');
  await page.waitForFunction(() => document.querySelector('[data-steward-evidence-pane]')?.textContent.includes('旧证据已过期'));
  await page.click('[data-evidence-run]');
  await page.waitForFunction(() => document.querySelector('[data-steward-evidence-pane]')?.textContent.includes('实测通过 · 待你验收'));
  await page.waitForFunction(() => document.querySelector('[data-verdict-line]')?.dataset.verdict === 'verified');
  assert.doesNotMatch(await page.locator('[data-steward-evidence-pane]').innerText(), /管家已验收/);
  await page.locator('[data-open-ref]').first().click();
  await page.waitForSelector('[data-ev-refbox] pre');
  assert.match(await page.locator('[data-ev-refbox] pre').innerText(), /未答仍可操作/);
  await capture(page, 'evidence-verified');

  // 替换被 .gitignore 忽略的 dist/app.bundle.js → 立即判定已过期、主区结论同步过期并保留历史版本标识
  writeFileSync(join(relayDir, 'dist/app.bundle.js'), 'bundle-v2-tampered\n');
  await page.click('[data-evidence-refresh]');
  await page.waitForFunction(() => document.querySelector('[data-steward-evidence-pane]')?.textContent.includes('旧证据已过期'));
  await page.waitForFunction(() => document.querySelector('[data-verdict-line]')?.dataset.verdict === 'stale');
  assert.match(await page.locator('[data-steward-evidence-pane]').innerText(), /当前已失效/);
  await capture(page, 'evidence-stale');

  // 回跳原会话第 12 轮并验证日志内命中
  await page.click('[data-evidence-jump]');
  await page.waitForSelector('[data-session-log] [data-round="12"][data-round-targeted="true"]');
  await page.click('.steward-return');
  await page.waitForSelector(`[data-open-evidence="${mandate.id}"]`);

  // 2) 断点检查：820 / 821 / 1279 / 1280
  for (const [width, expectCollapse, expectOverlay] of [[820, false, true], [821, true, false], [1279, true, false], [1280, false, false]]) {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(() => {
      window.app.steward.evidenceDrawer.close(false);
      window.app.navCollapsed = false;
      window.app.navAutoCollapsedOwners.clear();
      window.app.renderRailState();
    });
    await page.click(`[data-open-evidence="${mandate.id}"]`);
    await page.waitForSelector('[data-evidence-close]');
    const check = await page.evaluate(() => {
      const pane = document.querySelector('[data-steward-evidence-pane]');
      return {
        collapsed: window.app.navCollapsed,
        overlay: getComputedStyle(pane).position === 'absolute',
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
    assert.equal(check.collapsed, expectCollapse, `width=${width} navCollapsed`);
    assert.equal(check.overlay, expectOverlay, `width=${width} overlay`);
    assert.equal(check.overflow, false, `width=${width} no horizontal overflow`);
  }
  await page.close();

  // 3) 600×820 2× 暗色：覆盖抽屉 + 零横向溢出 + Esc 焦回按钮
  const narrow = await open(600, 2, 'dark');
  const entry = narrow.locator('[data-steward]');
  if (!await entry.isVisible()) await narrow.click('[data-rail-toggle-nav]');
  await entry.click();
  await narrow.waitForSelector(`[data-open-evidence="${mandate.id}"]`);
  await narrow.click(`[data-open-evidence="${mandate.id}"]`);
  await narrow.waitForSelector('[data-evidence-close]');
  assert.equal(await narrow.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await capture(narrow, 'evidence-narrow-dark');
  await narrow.keyboard.press('Escape');
  await narrow.waitForSelector('[data-steward-evidence-pane]', { state: 'hidden' });
  assert.equal(await narrow.evaluate(id => document.activeElement === document.querySelector(`[data-open-evidence="${id}"]`), mandate.id), true);
  await narrow.close();

  assert.deepEqual(errors, []);
  console.log('通过：ST-06 真实 Chromium 三项目隔离验收（黑盒失败→通过→受控引用→替换忽略产物过期→回跳第 N 轮→820/821/1279/1280 与 600×820 2× 暗色断点，零报错零溢出）。');
} finally {
  await browser?.close();
  await server?.close();
  await dispose();
}
