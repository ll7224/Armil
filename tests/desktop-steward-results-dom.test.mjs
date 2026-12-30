import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { stewardFixture } from './helpers/steward.mjs';

const $ = sel => document.querySelector(sel);
async function until(fn, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await pause(20);
  }
  assert.fail('等待桌面 DOM 状态超时');
}

function makeItems(lineHeight = '1.6', statusDot = '6px') {
  return Array.from({ length: 20 }, (_, i) => ({
    anchorId: `session-${String(i + 1).padStart(2, '0')}`,
    title: `丙会话 #${i + 1}`,
    subtitle: `窄窗列表行 ${i + 1}`,
    statusLabel: i === 9 ? '待核验' : '进行中',
    attributes: { lineHeight, statusDot },
  }));
}

async function setup(t) {
  const f = stewardFixture(t);
  const [a, b, c] = f.trio();
  const url = await f.listen();
  const dom = new JSDOM('<div id="app"></div>', { url, pretendToBeVisual: true });
  const original = {};
  for (const key of ['window', 'document', 'FormData', 'AbortController']) {
    original[key] = globalThis[key];
    globalThis[key] = dom.window[key];
  }
  original.fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (!(init?.signal instanceof window.AbortSignal)) return original.fetch(input, init);
    const request = new original.AbortController();
    if (init.signal.aborted) request.abort();
    else init.signal.addEventListener('abort', () => request.abort(), { once: true });
    return original.fetch(input, { ...init, signal: request.signal });
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const client = new CoreClient(url, f.admin);
  const initial = await client.cockpit(undefined, { history: 'summary', view: 'sidebar', selectedWorkItemId: a.item.id });
  const make = () => new CockpitApp(client, $('#app'), () => {}, undefined,
    structuredClone(initial), undefined, undefined, { pollIntervalMs: 60000 });
  const app = make();
  t.after(() => { app.stop(); dom.window.close(); Object.assign(globalThis, original); });
  await app.start();
  app.focusTask(a.item.id);
  await until(() => $('[data-steward-profile]')?.disabled === false);
  return { app, make, client, a, b, c, f };
}

test('ST-09 20条样例切版、草稿恢复、编辑中来新版不改投、查乙依据再回丙保留上下文、受控预览缺图与旧核心隐藏', async t => {
  const { app, make, client, b, c, f } = await setup(t);
  const deskDir = f.registry.getById('desk').workspaceDir;
  mkdirSync(join(deskDir, 'preview'), { recursive: true });
  writeFileSync(join(deskDir, 'preview', 'sample.html'), '<!doctype html><html><body><script>window.__evil=1</script><p>hi</p></body></html>');

  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil', 'relay', 'desk'], manageProjectIds: ['relay', 'desk'] });
  const mRelay = await client.bindSteward({
    requestId: randomUUID(), version: 2, workItemId: b.item.id, stageId: b.stage.id, attempt: 1, original: '修乙审批',
  });
  const mDesk = await client.bindSteward({
    requestId: randomUUID(), version: 2, workItemId: c.item.id, stageId: c.stage.id, attempt: 1, original: '调丙列表间距',
  });

  const v1 = await client.publishStewardResult(mDesk.id, {
    kind: 'sample', title: '丙窄窗列表样例', summary: '第 1 版样例',
    items: makeItems('1.6', '6px'),
    previewRefs: [
      { refId: 'html-1', kind: 'static_html', label: '静态 HTML 样例', relPath: 'preview/sample.html' },
      { refId: 'img-miss', kind: 'image', label: '缺失的图', relPath: 'preview/no.png' },
    ],
  });
  writeFileSync(join(deskDir, 'dot.css'), '.dot { width: 8px; }');
  const v2 = await client.publishStewardResult(mDesk.id, {
    kind: 'sample', title: '丙窄窗列表样例', summary: '第 2 版：调大状态点',
    baseResultId: v1.id, intendedTargets: ['statusDot'],
    items: makeItems('1.6', '8px'),
    previewRefs: [
      { refId: 'html-1', kind: 'static_html', label: '静态 HTML 样例', relPath: 'preview/sample.html' },
      { refId: 'img-miss', kind: 'image', label: '缺失的图', relPath: 'preview/no.png' },
    ],
  });

  // 打开管家：展示丙 20 条样例，同位置切到上一版再切回当前版
  $('[data-steward]').click();
  await until(() => $(`[data-results]:not([hidden]) [data-result-id="${v2.id}"]`));
  assert.equal(document.querySelectorAll('[data-result-anchor]').length, 20);
  // 绝不将样例 HTML 中的脚本注入驾驶舱主 DOM
  assert.equal(globalThis.window.__evil, undefined);

  $(`[data-result-toggle-prev="${mDesk.id}"]`).click();
  await until(() => $(`[data-result-id="${v1.id}"]`));
  // 非当前版时禁用「保留这版」并显示「回到当前版」
  assert.equal($(`[data-result-keep="${v1.id}"]`), null);
  assert.match($(`[data-result-id="${v1.id}"]`).textContent, /非当前版/);
  $(`[data-result-toggle-current="${mDesk.id}"]`).click();
  await until(() => $(`[data-result-id="${v2.id}"]`));

  // 打开丙的右侧「范围与预览」，检查缺失图片如实提示
  $(`[data-result-detail-open="${mDesk.id}"]`).click();
  await until(() => $('[data-result-detail-body] [data-preview-unavailable]'));
  assert.match($('[data-result-detail-body]').textContent, /预览图片文件缺失/);

  // 在主输入框写一段原草稿，再点第 10 条的「对此条提意见」
  const mainTa = $('.steward-compose textarea');
  mainTa.value = '甲项目的半截原草稿';
  mainTa.setSelectionRange(2, 5);
  $(`[data-result-anchor="session-10"] [data-result-feedback-open="${v2.id}"]`).click();
  await until(() => $('[data-result-feedback-input]'));
  assert.match($('[data-result-feedback-form]').textContent, /Desk.*丙会话 #10.*第 2 版/);
  const fbTa = $('[data-result-feedback-input]');
  fbTa.value = '行距保留，状态点再明显一点';
  fbTa.dispatchEvent(new window.Event('input', { bubbles: true }));

  // 修改管家显示名（settings.version + 1）：绝不清空丙的反馈草稿！
  await client.updateStewardSettings({ version: 2, displayName: '小偃师' });
  await until(() => $('[data-steward-name]')?.textContent === '小偃师');
  assert.equal($('[data-result-feedback-input]')?.value, '行距保留，状态点再明显一点');

  // 切去查乙的「验收依据」再关闭乙抽屉：丙的右侧详情与反馈草稿完整恢复！
  await until(() => $(`[data-open-evidence="${mRelay.id}"]`));
  $(`[data-open-evidence="${mRelay.id}"]`).click();
  await until(() => $('[data-evidence-close]'));
  $('[data-evidence-close]').click();
  await until(() => $('[data-result-detail-body]'));
  assert.equal($('[data-result-feedback-input]')?.value, '行距保留，状态点再明显一点');

  // 写意见中途到达第 3 版（含 lineHeight 意外回归）：不覆盖草稿、不静默改投、出现过期提示并禁用发送！
  writeFileSync(join(deskDir, 'dot.css'), '.dot { width: 10px; line-height: 1.3; }');
  await client.publishStewardResult(mDesk.id, {
    kind: 'sample', title: '丙窄窗列表样例', summary: '第 3 版',
    baseResultId: v2.id, intendedTargets: ['statusDot'],
    items: makeItems('1.3', '10px'),
  });
  await until(() => $('[data-result-stale-banner]'));
  assert.equal($('[data-result-feedback-input]')?.value, '行距保留，状态点再明显一点');
  assert.equal($('[data-result-feedback-form] button[type="submit"]').disabled, true);
  // 主动切到第 3 版才展示第 3 版的意外回归警告（不强行把正在编辑第 2 版的用户切走）
  $(`[data-result-toggle-current="${mDesk.id}"]`).click();
  await until(() => $('[data-result-regressions]'));

  // 取消反馈 -> 立即恢复主输入框原草稿！
  $('[data-result-feedback-cancel]').click();
  await until(() => !$('[data-result-feedback-form]'));
  assert.equal($('.steward-compose textarea').value, '甲项目的半截原草稿');

  // 撤回全部托管授权（仍保持 enabled: true）-> 旧成果卡片立即清空并隐藏！
  await client.updateStewardSettings({ version: 3, manageProjectIds: [] });
  await until(() => $('[data-results]').hidden === true && $('[data-results]').childElementCount === 0);

  // 旧核心无 stewardResults 能力位：隐藏成果区、零请求
  app.stop();
  const health = await client.healthInfo();
  delete health.capabilities.stewardResults;
  t.mock.method(client, 'healthInfo', async () => health);
  const resSpy = t.mock.method(client, 'stewardResults');
  const legacy = make();
  try {
    await legacy.start();
    await until(() => $('[data-steward-profile]')?.disabled === false);
    $('[data-steward]').click();
    await until(() => $('[data-steward-scope]')?.disabled === false);
    assert.equal($('[data-results]').hidden, true);
    assert.equal(resSpy.mock.callCount(), 0);
  } finally {
    legacy.stop();
  }
});
