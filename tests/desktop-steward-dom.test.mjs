import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { stewardFixture } from './helpers/steward.mjs';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { upsertWorkbenchTab } from '../desktop/src/workbench.ts';

const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const esc = (composing = false) => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown',
  { key: 'Escape', bubbles: true, cancelable: true, isComposing: composing }));

async function until(condition, message = '界面未及时更新') {
  for (let i = 0; i < 220; i++) {
    if (condition()) return;
    await pause(15);
  }
  assert.fail(message);
}

async function setup(t, withGoal = false) {
  const f = stewardFixture(t);
  const [a,b,c] = f.trio();
  if (withGoal) a.goal();
  const url = await f.listen();
  const dom = new JSDOM('<div id="app"></div>', { url, pretendToBeVisual: true });
  const original = {};
  for (const key of ['window', 'document', 'FormData', 'AbortController']) {
    original[key] = globalThis[key];
    globalThis[key] = dom.window[key];
  }
  // DOM 监听需要 JSDOM 的 signal，Node 原生 HTTP 客户端则要求自己的 AbortSignal。
  original.fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (!(init?.signal instanceof window.AbortSignal)) return original.fetch(input, init);
    const request = new original.AbortController();
    if (init.signal.aborted) request.abort();
    else init.signal.addEventListener('abort', () => request.abort(), { once: true });
    return original.fetch(input, { ...init, signal: request.signal });
  };
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const { CoreClient } = await import('../desktop/src/api.ts');
  const client = new CoreClient(url, f.admin);
  const initial = await client.cockpit(undefined, { history: 'summary', view: 'sidebar', selectedWorkItemId: a.item.id });
  const make = (context, core = client) => new CockpitApp(core, $('#app'), () => {}, undefined,
    structuredClone(initial), undefined, undefined, { pollIntervalMs: 60000 }, undefined, undefined, context);
  const app = make();
  t.after(() => { app.stop(); dom.window.close(); Object.assign(globalThis, original); });
  await app.start();
  app.focusTask(a.item.id);
  await until(() => $('[data-steward-profile]')?.disabled === false, '本机管理员应看到入口');
  return { app, client, make, a, b, c, f };
}

test('管家：空范围、三项目定位、十款图标、重命名、冲突与停用', async t => {
  const { app, client, a, b, f } = await setup(t);
  const write = t.mock.method(client, 'updateStewardSettings');
  const entry = $('[data-steward]');
  assert.equal(entry.textContent.trim(), '管家');
  assert.equal(entry.previousElementSibling.className, 'cockpit-nav-head');
  assert.equal($('[data-entry-mark]').dataset.mark, 'bow');
  entry.focus();
  entry.click();
  await until(() => $('[data-choose]'));
  assert.equal(app.selected, a.item.id);
  $('[data-choose]').click();
  assert.equal(all('.steward-projects input:checked').length, 0);
  assert.ok($('.steward-editor [type=submit]').disabled);
  for (const box of all('.steward-projects input[name=projectIds]')) box.click();
  $('.steward-editor [type=submit]').click();
  await until(() => $('[data-kind=question]'));
  assert.equal($('[data-steward-status]').textContent, '1 项待看');
  assert.equal($('[data-kind=question] p').textContent, '保留几天的审批记录？');
  assert.match($('[data-kind=review]').textContent, /待核验/);
  assert.equal(all('[data-steward-source]').length, 3);
  entry.focus();
  app.data.items[0].workItem.title = '新标题';
  app.render();
  assert.equal($('[data-steward]'), entry);
  assert.equal(document.activeElement, entry);
  $('[data-steward-profile]').click();
  assert.equal(all('.steward-options input').length, 10);
  const name = $('[name=displayName]');
  name.focus();
  const fill = value => {
    name.value = value;
    name.dispatchEvent(new window.Event('input', { bubbles: true }));
    return $('.steward-editor [type=submit]').disabled;
  };
  assert.ok(fill('   '));
  assert.ok(fill('满'.repeat(17)));
  assert.equal(fill('👩‍💻'.repeat(16)), false);
  assert.equal(fill('  小满  '), false);
  esc(true);
  assert.ok($('.steward-editor').open);
  for (const option of all('.steward-options input')) {
    option.click();
    assert.equal(all('.steward-mark [id]').length, new Set(all('.steward-mark [id]').map(e => e.id)).size);
  }
  $('.steward-options [value=rabbit]').click();
  $('.steward-editor [type=submit]').click();
  await until(() => entry.textContent.includes('小满') && $('[data-kind=question]'));
  assert.deepEqual(write.mock.calls.at(-1).arguments[0], { version: 2, displayName: '小满', iconId: 'rabbit' });
  assert.equal($('[data-heading-mark]').dataset.mark, 'rabbit');
  assert.equal($('[data-entry-mark]').dataset.mark, 'rabbit');
  assert.equal($('[data-steward-profile] [data-steward-name]').textContent, '小满');
  $('[data-steward-profile]').click();
  $('[data-reset]').click();
  assert.equal($('[name=displayName]').value, '管家');
  assert.equal($('.steward-editor input:checked').value, 'bow');
  $('[data-cancel]').click();
  assert.match(entry.textContent, /小满/);
  $('[data-kind=question] button').click();
  await until(() => app.selected === b.item.id && $('.steward-return'));
  assert.equal($('.steward-return').textContent,'回到小满');
  $('.steward-return').click();
  await until(() => $('[data-steward-profile]')?.disabled === false);
  $('[data-steward-scope]').click();
  const updated = await client.updateStewardSettings({ version: 3, projectIds: ['armil'] });
  await until(() => $('.steward-error')?.textContent.includes('设置已变更'));
  assert.ok($('.steward-editor [type=submit]').disabled);
  assert.equal($('[data-kind=question]'),null);
  assert.deepEqual((await client.stewardSettings()).projectIds, ['armil']);
  esc();
  await until(() => $('[data-steward-scope]')?.disabled === false);
  $('[data-steward-scope]').click();
  $('[data-disable]').click();
  await until(() => $('[data-steward-list]').textContent.includes('已停用'));
  assert.equal((await client.stewardSettings()).version, updated.version + 1);
  assert.deepEqual(f.ids, ['armil','relay','desk']);
});

test('切进管家、按 Esc、取消跳转均不动文件、Diff、目标与原会话', async t => {
  const { app, a, client } = await setup(t, true);
  await until(() => app.current?.session.goal);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['relay'] });
  const draft = { objective: '保留这个目标草稿', tokenBudget: '8000' };
  app.goalEditing.set(a.item.id, draft);
  app.goalExpanded.set(a.item.id, true);
  const file = { id: 'file:a.ts', kind:'file', workItemId:a.item.id, stageId:a.stage.id, attempt:1, ref:{path:'a.ts'},
    rendered:true, loading:false, diffMode:'none', dirty:true, draftContent:'尚未保存', selection:{anchor:1,head:3} };
  const diff = { id:'diff:round:1', kind:'diff', round:1, loading:false, expanded:false };
  app.workbench = upsertWorkbenchTab(upsertWorkbenchTab(app.workbench,file,3),diff,3);
  const log = $('[data-session-log]');
  log.scrollTop = 123;
  const entry = $('[data-steward]');
  entry.click();
  await until(() => $('[data-kind=question]'));
  $('[data-steward-profile]').click();
  esc();
  assert.equal(app.activeView, 'steward');
  assert.equal(app.confirmDialog, null);
  assert.equal($('.steward-editor').open, false);
  $('[data-kind=question] button').click();
  assert.equal(app.confirmDialog?.kind, 'workbench-unsaved');
  app.cancelConfirmDialog();
  esc();
  assert.equal(app.activeView, 'sessions');
  assert.equal(app.selected, a.item.id);
  assert.equal($('[data-session-log]'),log);
  assert.equal(log.scrollTop,123);
  assert.deepEqual(app.goalEditing.get(a.item.id), draft);
  assert.deepEqual(app.workbench.tabs.map(i => i.id), [file.id,diff.id]);
  assert.equal(app.workbench.tabs[0].draftContent, file.draftContent);
  assert.deepEqual(app.workbench.tabs[0].selection, file.selection);
});

test('在原会话断线后首次打开管家：显示离线和上次核对时间，不再发请求', async t => {
  const { app, client } = await setup(t);
  const reads = t.mock.method(client, 'stewardOverview');
  app.state = { kind: 'reconnecting' };
  app.render();
  $('[data-steward]').click();
  assert.match($('[data-steward-list]').textContent, /已离线/);
  assert.match($('[data-steward-list]').textContent, /上次核对：\d/);
  assert.ok($('[data-steward-scope]').disabled);
  assert.equal(reads.mock.callCount(), 0);
});

test('部分日志不可读：入口优先报待看数，无已知待办也不误报无事', async t => {
  const { app, client, f, c } = await setup(t);
  const read = f.local.sessionSnapshotForRuntime.bind(f.local);
  let fail = true;
  t.mock.method(f.local, 'sessionSnapshotForRuntime', (stage, options) => {
    if (stage.id === c.stage.id && fail) throw new Error('日志暂不可读');
    return read(stage, options);
  });
  await client.updateStewardSettings({version:1,enabled:true,projectIds:['relay', 'desk']});
  await until(() => $('[data-steward-status]').textContent === '1 项待看');
  $('[data-steward]').click();
  await until(() => $('[data-kind=unavailable]'));
  assert.equal($('[data-steward-status]').textContent, '1 项待看');
  assert.equal($('[data-kind=unavailable] button').dataset.stewardSource, c.item.id);
  await client.updateStewardSettings({version:2,projectIds:['desk']});
  await until(() => $('[data-steward-status]').textContent === '1 项未核对');
  assert.doesNotMatch($('[data-steward-list]').textContent, /暂时没有|正在核对/);
  fail = false;
  $('[data-retry]').click();
  await until(() => $('[data-kind=review]'));
  assert.equal($('[data-kind=unavailable]'), null);
  assert.equal($('[data-steward-status]').textContent, '');
  assert.equal(app.activeView, 'steward');
});

test('旧核心、设备与远端不显示；离线清正文，旧主机迟到不能覆盖新主机', async t => {
  const { app, client, make } = await setup(t);
  await client.updateStewardSettings({version:1,enabled:true,projectIds:['relay']});
  $('[data-steward]').click();
  await until(() => $('[data-kind=question]'));
  app.state = { kind: 'reconnecting' };
  app.render();
  assert.equal($('[data-steward-status]').textContent, '已离线');
  assert.match($('[data-steward-list]').textContent, /上次核对/);
  assert.equal($('[data-kind=question]'), null);
  let resolve;
  const delayed = new Promise(done => {resolve=done;});
  const original = client.stewardOverview.bind(client);
  const old = await original(false);
  client.stewardOverview = () => delayed;
  app.state = {kind:'live'};
  app.render();
  app.stop();
  client.stewardOverview = original;
  await client.updateStewardSettings({version:2,displayName:'另一台',enabled:false,projectIds:[]});
  const fresh = make();
  try {
    await fresh.start();
    await until(() => $('[data-steward]')?.textContent.trim() === '另一台');
    resolve(old);
    await pause(10);
    assert.equal($('[data-steward]').textContent.trim(),'另一台');
    assert.equal($('[data-kind=question]'),null);
    fresh.coreHealth = {ok:true};
    fresh.render();
    assert.equal($('[data-steward]'),null);
    fresh.coreHealth = {ok:true,capabilities:{steward:true}};
    fresh.hostContext = {authKind:'device'};
    fresh.render();
    assert.equal($('[data-steward]'),null);
    fresh.hostContext = {authKind:'admin',profile:{kind:'remote',baseUrl:'https://remote.invalid'}};
    fresh.render();
    assert.equal($('[data-steward]'),null);
  } finally { fresh.stop(); }
});

test('跟踪必须单独授权；主会话菜单可交接、暂停、恢复与收回，输入框和待发草稿相互独立',async t=>{
  const {app,client,a,f}=await setup(t);
  await until(()=>app.current?.stage.id===a.stage.id);
  $('[data-session-more-toggle]').click();
  $('[data-steward-action=bind]').click();
  await until(()=>$('.steward-editor[open] [name=projectIds]'));
  const allow=$('[name=manageProjectIds][value=armil]');
  assert.ok(allow.disabled);
  $('[name=projectIds][value=armil]').click();
  assert.equal(allow.checked,false);
  allow.click();
  $('.steward-editor [type=submit]').click();
  await until(()=>!$('.steward-compose').hidden);
  assert.deepEqual((await client.stewardMandates()).items,[]);
  assert.equal($('.steward-compose [data-ask]').hidden,true);
  const text=$('.steward-compose textarea');
  text.value='Armil 先讨论，别改代码';
  text.dispatchEvent(new window.Event('input',{bubbles:true}));
  const enter=composing=>text.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',isComposing:composing,bubbles:true,cancelable:true}));
  enter(true);
  assert.equal((await client.stewardMessages()).items.length,0);
  enter(false);
  await until(()=>$('.steward-turn') && !text.value);
  assert.match($('.steward-turn').textContent,/讨论（推断）/);
  text.value='管家自己的草稿';
  $('[data-steward-close]').click();
  const menu=action=>{
    $('[data-session-more-toggle]').click();
    const trigger=$('[data-steward-action='+action+']');
    assert.ok(trigger,action);
    trigger.click();
  };
  menu('bind');
  await until(()=>$('.steward-state')?.textContent==='跟踪中');
  menu('pause');
  await until(()=>$('.steward-state')?.textContent==='托管已暂停');
  menu('resume');
  await until(()=>$('.steward-state')?.textContent==='跟踪中');
  menu('release');
  await until(()=>!$('.steward-state'));
  $('[data-steward]').click();
  await until(()=>$('.steward-turn'));
  assert.equal($('.steward-compose textarea').value,'管家自己的草稿');
  assert.deepEqual((await client.stewardMandates()).items,[]);
  assert.equal(f.store.getStageTask(a.stage.id).attempts,1);
  assert.equal(f.store.listSessionWorkItemsPaged(f.ids,{archived:false}).length,3);
});

test('主会话菜单用完整用户要求交接，转交只取附言或标题，不把内部说明写成约定', async t => {
  const {app,client,a}=await setup(t);
  await client.updateStewardSettings({version:1,enabled:true,projectIds:['armil'],manageProjectIds:['armil']});
  await until(()=>app.current?.workItem.id===a.item.id && app.steward.settings?.version===2);
  const original='长'.repeat(9999)+'尾';
  for(const [sessionSource,expected] of [[undefined,original],[{instruction:'请保留原有网页'},'请保留原有网页'],[{instruction:''},a.item.title]]){
    const item=app.current;
    const workItem={...item.workItem,sessionSource,goal:sessionSource ? '内部转交说明'.repeat(2500) : original};
    await app.steward.desk.act({...item,workItem},'bind');
    const [bound]=(await client.stewardMandates()).items;
    assert.equal(bound.original,expected);
    $('[data-steward]').click();
    await until(()=>$('.steward-contract textarea')?.value===expected);
    assert.equal($('.steward-contract textarea').maxLength,10000);
    assert.equal($('.steward-compose textarea').maxLength,6000);
    $('[data-control=release]').click();
    await until(()=>!$('.steward-contract'));
    $('[data-steward-close]').click();
  }
});

test('外发路线变更须显式重新确认，输入模型时即时校验并随表单提交', async t => {
  const { app, client } = await setup(t);
  const route = { accountId: 'acc-1', model: 'claude-sonnet-4-5', dailyLimit: 5 };
  const routes = { choices: [{ id: 'acc-1', label: '官方账号', models: ['claude-sonnet-4-5', 'claude-opus-4-5'] }], available: false, used: 1 };
  const initialSettings = { version: 2, enabled: true, displayName: '管家', iconId: 'bow', projectIds: ['armil', 'desk'], manageProjectIds: [], outboundProjectIds: ['armil'], route };
  const originalOverview = client.stewardOverview.bind(client);
  t.mock.method(client, 'stewardOverview', async (badgeOnly, signal) => ({ ...(await originalOverview(badgeOnly, signal)), settings: initialSettings }));
  t.mock.method(client, 'stewardRoutes', async () => routes);
  const patches = [];
  t.mock.method(client, 'updateStewardSettings', async patch => {
    patches.push(patch);
    return { ...initialSettings, ...patch, version: patch.version + 1 };
  });
  $('[data-steward]').click();
  await until(() => app.steward.settings?.version === 2);

  // 未勾选重新确认时，不静默重授权旧路线；多选一个外发项目也会被阻断，必须先显式确认
  $('[data-steward-scope]').click();
  await until(() => $('[name=reconfirmRoute]'));
  $('[name=outboundProjectIds][value=desk]').click();
  assert.ok($('.steward-editor [type=submit]').disabled);
  assert.match($('.steward-error').textContent, /重新确认当前路线/);
  $('[name=outboundProjectIds][value=desk]').click();
  assert.equal($('.steward-editor [type=submit]').disabled, false);
  $('.steward-editor [type=submit]').click();
  await until(() => patches.length === 1);
  assert.equal(patches[0].route, undefined);

  // 显式勾选重新确认后，随保存提交 route（含新增外发项目）
  await until(() => $('[data-steward-scope]')?.disabled === false);
  $('[data-steward-scope]').click();
  await until(() => $('[name=reconfirmRoute]'));
  $('[name=outboundProjectIds][value=desk]').click();
  $('[name=reconfirmRoute]').click();
  assert.equal($('.steward-editor [type=submit]').disabled, false);
  $('.steward-editor [type=submit]').click();
  await until(() => patches.length === 2);
  assert.deepEqual(patches[1].outboundProjectIds, ['armil', 'desk']);
  assert.deepEqual(patches[1].route, route);

  // 仅触发 input 修改模型时：非法值立即阻断提交，合法值随提交携带 route
  await until(() => $('[data-steward-scope]')?.disabled === false);
  $('[data-steward-scope]').click();
  await until(() => $('[name=model]'));
  const model = $('[name=model]');
  model.value = 'gpt-invalid';
  model.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.ok($('.steward-editor [type=submit]').disabled);
  assert.match($('.steward-error').textContent, /Claude 模型/);
  model.value = 'claude-opus-4-5';
  model.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal($('.steward-editor [type=submit]').disabled, false);
  $('.steward-editor [type=submit]').click();
  await until(() => patches.length === 3);
  assert.deepEqual(patches[2].route, { ...route, model: 'claude-opus-4-5' });
});

test('ST-06 管家正文一句结论就地刷新不折叠约定、右侧验收依据运行实测、受控引用预览与三级 Esc 焦控', async t => {
  const { app, client, a, f } = await setup(t);
  a.finish('已完成热键整理。\n状态：完成');
  const armilDir = f.registry.getById('armil').workspaceDir;
  mkdirSync(join(armilDir, 'tests'), { recursive: true });
  writeFileSync(join(armilDir, 'tests', 'smoke.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('已答不再问', () => { assert.equal(1 + 1, 2); });
test('未答仍可操作', () => { assert.equal(2 + 2, 4); });
`);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil'], manageProjectIds: ['armil'] });
  const createdCheck = await f.post('/steward/checks', {
    projectId: 'armil',
    name: '热键黑盒检查',
    baselineSource: 'working_tree',
    confirmWorkingTreeDiff: true,
    testFiles: ['tests/smoke.test.mjs'],
    cases: [
      { id: 'c1', label: '已答不再问', file: 'tests/smoke.test.mjs', casePath: ['已答不再问'] },
      { id: 'c2', label: '未答仍可操作', file: 'tests/smoke.test.mjs', casePath: ['未答仍可操作'] },
    ],
  });
  assert.equal(createdCheck.status, 201);
  const bound = await client.bindSteward({
    requestId: 'req-st06-dom-1',
    version: 2,
    workItemId: a.item.id,
    stageId: a.stage.id,
    attempt: 1,
    original: '确保热键说明完整',
  });

  $('[data-steward]').click();
  await until(() => $('[data-open-evidence]') && $('[data-verdict-line]'));
  assert.match($('[data-verdict-line]').textContent, /尚未核验/);

  // 展开约定编辑并输入未保存内容，后续刷新核验结论不得折叠或清空
  const details = $('.steward-contract details');
  details.open = true;
  const contractArea = details.querySelector('textarea');
  contractArea.value = '正在编辑尚未保存的补充约定';

  const openBtn = $(`[data-open-evidence="${bound.id}"]`);
  openBtn.click();
  await until(() => $('.steward-shell.is-evidence-open') && $('[data-evidence-run]') && !$('[data-evidence-run]').disabled);
  assert.match($('[data-steward-evidence-pane]').textContent, /将以你的本机账号运行此工作区代码/);
  assert.match($('[data-steward-evidence-pane]').textContent, /未验证/);

  $('[data-evidence-run]').click();
  await until(() => $('[data-steward-evidence-pane]')?.textContent.includes('实测通过 · 待你验收'), '应完成黑盒实测并更新依据抽屉');
  assert.doesNotMatch($('[data-steward-evidence-pane]').textContent, /管家已验收/);
  await until(() => $('[data-verdict-line]')?.dataset.verdict === 'verified', '主区一句结论应就地刷新为 verified');
  assert.equal(details.open, true, '刷新核验结论不得折叠正在编辑的约定');
  assert.equal(contractArea.value, '正在编辑尚未保存的补充约定', '刷新核验结论不得丢失未保存约定文本');

  // 点击受控引用查看实测回执
  const refBtn = $('[data-open-ref]');
  assert.ok(refBtn, '应提供受控回执引用按钮');
  refBtn.click();
  await until(() => $('[data-ev-refbox] pre'));
  assert.match($('[data-ev-refbox] pre').textContent, /已答不再问/);

  // 三级 Esc：弹窗 -> 抽屉（焦回按钮） -> 离开管家
  $('[data-steward-profile]').click();
  assert.equal($('.steward-editor').open, true);
  esc();
  assert.equal($('.steward-editor').open, false);
  assert.equal(app.steward.evidenceDrawer.isOpen(), true);
  assert.equal(app.activeView, 'steward');
  esc();
  assert.equal(app.steward.evidenceDrawer.isOpen(), false);
  assert.equal(document.activeElement, $(`[data-open-evidence="${bound.id}"]`));
  assert.equal(app.activeView, 'steward');
  esc();
  assert.equal(app.activeView, 'sessions');

  // 点击关闭按钮同样恢复焦点；点击我来接手时自动收起抽屉
  $('[data-steward]').click();
  await until(() => $(`[data-open-evidence="${bound.id}"]`));
  $(`[data-open-evidence="${bound.id}"]`).click();
  await until(() => $('[data-evidence-close]'));
  $('[data-evidence-close]').click();
  assert.equal(app.steward.evidenceDrawer.isOpen(), false);
  assert.equal(document.activeElement, $(`[data-open-evidence="${bound.id}"]`));

  $(`[data-open-evidence="${bound.id}"]`).click();
  await until(() => $('[data-evidence-close]'));
  $('[data-control=release]').click();
  await until(() => !$('.steward-contract'));
  assert.equal(app.steward.evidenceDrawer.isOpen(), false);
});

test('ST-06 验收依据回跳原会话第 N 轮：跨页拉取历史且只匹配日志区、取消未保存改动时丢弃跳转', async t => {
  const { app, client, a, b, f } = await setup(t);
  // 给会话 b 追加至共 12 轮，使默认首屏（10 轮）仅展示第 3~12 轮，第 2 轮需要分页加载
  const logPath = stageLogPath(join(f.root, 'data'), b.stage.id, 1);
  const inbox = new AttemptInbox(b.dir);
  const threadId = 'fixture-' + b.stage.id;
  for (let n = 2; n <= 12; n++) {
    const seq = inbox.send(id => JSON.stringify({ id, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: `第 ${n} 轮追问` }] } }),
      { kind: 'prompt', method: 'turn/start', text: `第 ${n} 轮追问` });
    writeFileSync(join(b.dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
    const tid = `t${n}`;
    const rows = [
      { id: seq, result: { turn: { id: tid } } },
      { method: 'turn/started', params: { turn: { id: tid } } },
      { method: 'item/completed', params: { turnId: tid, item: { id: `ans-${n}`, type: 'agentMessage', text: `第 ${n} 轮回复内容` } } },
      { method: 'turn/completed', params: { turn: { id: tid, status: 'completed' } } },
    ];
    appendFileSync(logPath, rows.map(r => JSON.stringify(r) + '\n').join(''));
  }
  f.local.notifySessionChange(b.stage.id, { immediate: true });

  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil', 'relay'], manageProjectIds: ['relay'] });
  const bound = await client.bindSteward({
    requestId: 'req-st06-dom-jump',
    version: 2,
    workItemId: b.item.id,
    stageId: b.stage.id,
    attempt: 1,
    original: '确认第 2 轮决策',
  });

  // 在原会话 a 保留脏文件，模拟未保存工作台；并在日志外放置干扰 [data-round="2"]
  const dirtyFile = {
    id: 'file:dirty.ts', kind: 'file', workItemId: a.item.id, stageId: a.stage.id, attempt: 1,
    ref: { path: 'dirty.ts' }, rendered: true, loading: false, diffMode: 'none', dirty: true, draftContent: '未保存内容',
  };
  app.workbench = upsertWorkbenchTab(app.workbench, dirtyFile, 3);
  const decoy = document.createElement('div');
  decoy.className = 'overview-decoy';
  decoy.innerHTML = '<div data-round="2">透视页干扰轮次</div>';
  $('#app').append(decoy);

  const origEvidence = client.stewardEvidence.bind(client);
  t.mock.method(client, 'stewardEvidence', async (id, signal) => {
    const rep = await origEvidence(id, signal);
    return { ...rep, delivery: { ...rep.delivery, roundNumber: 2 } };
  });

  $('[data-steward]').click();
  await until(() => $(`[data-open-evidence="${bound.id}"]`));
  $(`[data-open-evidence="${bound.id}"]`).click();
  await until(() => $('[data-evidence-jump]')?.dataset.round === '2');

  // 1) 未保存改动时点击跳转弹出确认，取消后必须丢弃跳转且保留工作台
  $('[data-evidence-jump]').click();
  assert.equal(app.confirmDialog?.kind, 'workbench-unsaved');
  app.cancelConfirmDialog();
  assert.equal(app.selected, a.item.id);
  assert.equal(app.workbench.tabs[0].draftContent, '未保存内容');

  // 2) 清脏标记后再跳转：自动跨页拉取 sessionHistory，并仅在 [data-session-log] 内命中第 2 轮
  app.workbench.tabs[0].dirty = false;
  $('[data-evidence-jump]').click();
  await until(() => app.activeView === 'sessions' && app.selected === b.item.id && $('[data-session-log] [data-round="2"][data-round-targeted="true"]'), '应跨页拉取并精准定位至日志第 2 轮');
  assert.equal(decoy.querySelector('[data-round="2"]').hasAttribute('data-round-targeted'), false, '绝不可命中日志区之外的 data-round');
});

test('ST-06 断点 820/821/1279/1280 与左右栏占用分离、离线/撤权清抽屉并丢弃迟到响应', async t => {
  const { app, client, a } = await setup(t);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil'], manageProjectIds: ['armil'] });
  const bound = await client.bindSteward({
    requestId: 'req-st06-dom-bp',
    version: 2,
    workItemId: a.item.id,
    stageId: a.stage.id,
    attempt: 1,
    original: '验证响应式断点',
  });
  const setWidth = width => {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  };

  $('[data-steward]').click();
  await until(() => $(`[data-open-evidence="${bound.id}"]`));

  // 820px（覆盖层）与 1280px（宽屏）均不自动折叠左栏；821px 与 1279px 自动折叠并在收起后恢复
  for (const [width, expectCollapse] of [[820, false], [821, true], [1279, true], [1280, false]]) {
    setWidth(width);
    app.navCollapsed = false;
    app.navAutoCollapsedOwners.clear();
    app.renderRailState();
    $(`[data-open-evidence="${bound.id}"]`).click();
    await until(() => app.steward.evidenceDrawer.isOpen());
    assert.equal(app.navCollapsed, expectCollapse, `width=${width} 打开依据抽屉时左栏折叠状态`);
    app.steward.evidenceDrawer.close(false);
    assert.equal(app.navCollapsed, false, `width=${width} 关闭依据抽屉后应恢复未折叠`);
  }

  // 会话工作台与管家抽屉占用分离：后台工作台占用左栏时，关闭管家抽屉不得错误展开左栏
  setWidth(1000);
  app.navCollapsed = false;
  app.navAutoCollapsedOwners.clear();
  app.syncResponsiveNavCollapse('session', false, true);
  assert.equal(app.navCollapsed, true);
  $(`[data-open-evidence="${bound.id}"]`).click();
  await until(() => app.steward.evidenceDrawer.isOpen());
  assert.equal(app.navCollapsed, true);
  app.steward.evidenceDrawer.close(false);
  assert.equal(app.navCollapsed, true, '后台会话工作台仍占着折叠时，关闭管家抽屉不得展开左栏');

  // 用户手动切换左栏后清除双方自动占用，关闭抽屉不再覆盖用户选择
  $(`[data-open-evidence="${bound.id}"]`).click();
  await until(() => app.steward.evidenceDrawer.isOpen());
  $('[data-rail-toggle-nav]').click();
  assert.equal(app.navCollapsed, false);
  app.steward.evidenceDrawer.close(false);
  assert.equal(app.navCollapsed, false);

  // 离线立即清抽屉并丢弃迟到响应
  let resolveLate;
  const origEvidence = client.stewardEvidence.bind(client);
  const realRep = await origEvidence(bound.id);
  const delayed = new Promise(done => { resolveLate = done; });
  client.stewardEvidence = () => delayed;
  $(`[data-open-evidence="${bound.id}"]`).click();
  assert.equal(app.steward.evidenceDrawer.isOpen(), true);
  app.state = { kind: 'reconnecting' };
  app.render();
  assert.equal(app.steward.evidenceDrawer.isOpen(), false);
  assert.equal($('[data-steward-evidence-pane]').hidden, true);
  resolveLate(realRep);
  await pause(20);
  assert.equal(app.steward.evidenceDrawer.isOpen(), false);
  assert.equal($('[data-steward-evidence-pane]').childElementCount, 0);
  client.stewardEvidence = origEvidence;
});

test('ST-06 切换托管项清空旧报告、丢弃旧引用迟到响应、重新核对带 fresh=1 且多检查各自带 checkId', async t => {
  const { app, client, a, b, f } = await setup(t);
  a.finish('甲已交卷。\n状态：完成');
  const armilDir = f.registry.getById('armil').workspaceDir;
  mkdirSync(join(armilDir, 'tests'), { recursive: true });
  writeFileSync(join(armilDir, 'tests', 'c1.test.mjs'), `import test from 'node:test'; test('c1', () => {});`);
  writeFileSync(join(armilDir, 'tests', 'c2.test.mjs'), `import test from 'node:test'; test('c2', () => {});`);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil', 'relay'], manageProjectIds: ['armil', 'relay'] });
  const ck1 = (await f.post('/steward/checks', {
    projectId: 'armil', name: '检查甲1', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/c1.test.mjs'], cases: [{ id: 'c1', label: 'c1', file: 'tests/c1.test.mjs', casePath: ['c1'] }],
  })).body;
  const ck2 = (await f.post('/steward/checks', {
    projectId: 'armil', name: '检查甲2', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/c2.test.mjs'], cases: [{ id: 'c2', label: 'c2', file: 'tests/c2.test.mjs', casePath: ['c2'] }],
  })).body;
  const mA = await client.bindSteward({ requestId: 'sw-a', version: 2, workItemId: a.item.id, stageId: a.stage.id, attempt: 1, original: '甲要求' });
  const mB = await client.bindSteward({ requestId: 'sw-b', version: 2, workItemId: b.item.id, stageId: b.stage.id, attempt: 1, original: '乙要求' });

  $('[data-steward]').click();
  await until(() => $(`[data-open-evidence="${mA.id}"]`) && $(`[data-open-evidence="${mB.id}"]`));

  // 打开甲并验证多检查各自带 data-check-id
  $(`[data-open-evidence="${mA.id}"]`).click();
  await until(() => $(`[data-evidence-run][data-check-id="${ck1.id}"]`) && $(`[data-evidence-run][data-check-id="${ck2.id}"]`));
  $(`[data-evidence-run][data-check-id="${ck1.id}"]`).click();
  await until(() => $('[data-open-ref]'));

  // 挂起甲的引用读取、以及乙的证据读取（故意失败）
  let resolveLateRef;
  const origRef = client.stewardEvidenceRef.bind(client);
  client.stewardEvidenceRef = () => new Promise(r => { resolveLateRef = r; });
  $('[data-open-ref]').click();

  let rejectB;
  const origEv = client.stewardEvidence.bind(client);
  const evCalls = [];
  client.stewardEvidence = (id, signal, fresh) => {
    evCalls.push({ id, fresh });
    if (id === mB.id) return new Promise((_, rej) => { rejectB = rej; });
    return origEv(id, signal, fresh);
  };

  // 切到乙：加载期间必须立即清空甲的报告和按钮（不残留甲的标题/跳转/通过）
  $(`[data-open-evidence="${mB.id}"]`).click();
  assert.doesNotMatch($('[data-steward-evidence-pane]').textContent, /整理快捷键说明|实测通过/);
  assert.equal($('[data-evidence-jump]'), null);

  // 乙加载失败后，仍不能回显甲的结论；甲迟到的引用内容也必须丢弃
  rejectB(new Error('模拟乙核对失败'));
  await until(() => $('[data-steward-evidence-pane]').textContent.includes('模拟乙核对失败'));
  resolveLateRef({ refId: 'r-old', kind: 'receipt', label: '甲旧回执', artifactVersion: 'aaa', available: true, content: 'SECRET_A' });
  await pause(20);
  assert.doesNotMatch($('[data-steward-evidence-pane]').textContent, /SECRET_A|甲旧回执|整理快捷键说明/);

  // 点击「重新核对」必须携带 fresh=true
  client.stewardEvidence = (id, signal, fresh) => {
    evCalls.push({ id, fresh });
    return origEv(id, signal, fresh);
  };
  client.stewardEvidenceRef = origRef;
  $('[data-evidence-refresh]').click();
  await until(() => evCalls.some(c => c.id === mB.id && c.fresh === true));

  // 复检阻塞 #4：抽屉通过后收起、改工作区刷新列表、离开管家再回、检查定义改版，主区绝不残留旧的「实测通过」；
  // 抽屉「重新核对」失败时必须清掉旧报告，不可同时显示报错与「实测通过」。
  $(`[data-open-evidence="${mA.id}"]`).click();
  await until(() => $(`[data-evidence-run][data-check-id="${ck2.id}"]`));
  $(`[data-evidence-run][data-check-id="${ck2.id}"]`).click();
  await until(() => $('[data-steward-evidence-pane]')?.textContent.includes('实测通过 · 待你验收'));
  await until(() => $(`[data-patch-key="${mA.id}"] [data-verdict-line]`)?.dataset.verdict === 'verified');

  // 1) 在抽屉里「重新核对」失败：旧「实测通过」立即清除，只留报错
  client.stewardEvidence = async () => { throw new Error('核对接口临时不可用'); };
  $('[data-evidence-refresh]').click();
  await until(() => $('[data-steward-evidence-pane]').textContent.includes('核对接口临时不可用'));
  assert.doesNotMatch($('[data-steward-evidence-pane]').textContent, /实测通过/);
  client.stewardEvidence = origEv;

  // 2) 重新核对通过后收起抽屉：主区立即退回服务端「当前版本未核对」，绝不滞留 verified
  $('[data-evidence-refresh]').click();
  await until(() => $('[data-steward-evidence-pane]')?.textContent.includes('实测通过 · 待你验收'));
  $('[data-evidence-close]').click();
  await until(() => $(`[data-patch-key="${mA.id}"] [data-verdict-line]`)?.dataset.verdict !== 'verified');
  assert.match($(`[data-patch-key="${mA.id}"] [data-verdict-line]`).textContent, /当前版本未核对/);

  // 3) 离开管家再回来、改工作区、改检查定义版本：主区同步反映服务端真实状态（stale / 非 verified）
  $('[data-steward-close]').click();
  writeFileSync(join(armilDir, 'workspace-edited.txt'), 'changed');
  $('[data-steward]').click();
  await until(() => $(`[data-patch-key="${mA.id}"] [data-verdict-line]`));
  assert.notEqual($(`[data-patch-key="${mA.id}"] [data-verdict-line]`).dataset.verdict, 'verified');

  await f.request('/steward/checks/' + ck1.id, { definitionVersion: 1, name: '检查甲1改名' });
  await app.steward.desk.refresh('mandates');
  await until(() => $(`[data-patch-key="${mA.id}"] [data-verdict-line]`)?.dataset.verdict === 'stale');
});

test('ST-04 四列授权联动、Webhook 默认关闭、确认附带限制、按真实账本刷新与再派一次', async t => {
  const { client, f } = await setup(t);
  t.mock.method(f.local, 'inspectProjectGit', () => ({ pathExists:true, isGitRepo:true, branches:[] }));
  await f.request('/intake/settings', { paused:true, autoKeepAwake:false });
  const options = client.stewardDispatchOptions.bind(client);
  t.mock.method(client, 'stewardDispatchOptions', async signal => ({
    ...await options(signal), webhooks:[{id:'test', label:'验收', host:'safe.invalid', urlSha256:'a'.repeat(64)}],
  }));
  const write = t.mock.method(client,'updateStewardSettings');
  const manual = t.mock.method(client,'dispatchSteward');
  $('[data-steward]').click();
  await until(() => $('[data-choose]'));
  $('[data-choose]').click();
  assert.deepEqual(all('.steward-grid > div:first-child span').map(el => el.textContent), ['项目','读取','允许托管','允许派发','允许代验']);
  const read = $('[name=projectIds][value=relay]');
  const manage = $('[name=manageProjectIds][value=relay]');
  const dispatch = $('[name=dispatchProjectIds][value=relay]');
  const panel = $('[data-policy=relay]');
  assert.ok(manage.disabled && dispatch.disabled && panel.hidden);
  read.click();
  assert.ok(!manage.disabled && dispatch.disabled);
  manage.click();
  dispatch.click();
  await until(() => panel.querySelector('[name=engine]'));
  assert.ok(panel.open && !panel.hidden);
  assert.ok(!panel.querySelector('[name=webhook]').checked);
  assert.ok($('.steward-editor [type=submit]').disabled);
  manage.click();
  assert.ok(dispatch.disabled && !dispatch.checked && panel.hidden);
  manage.click();
  dispatch.click();
  read.click();
  assert.ok(manage.disabled && !manage.checked && dispatch.disabled && !dispatch.checked && panel.hidden);
  read.click();
  manage.click();
  dispatch.click();
  panel.querySelector('[name=engine][value=codex]').click();
  $('.steward-editor [type=submit]').click();
  await until(() => !$('.steward-compose').hidden);
  const patch = write.mock.calls.at(-1).arguments[0];
  assert.deepEqual(patch.dispatchProjectIds,['relay']);
  assert.deepEqual(patch.dispatchPolicies,[{projectId:'relay',allowedEngines:['codex'],allowedWebhooks:[]}]);
  const postMsg = t.mock.method(client,'postStewardMessage');
  const text = $('.steward-compose textarea');
  // 方案 A：自由文字默认不勾选「直接派发」，只整理草稿并给出「派发」按钮；勾「直接派发」发送后自动复位
  const directBox = $('[name=directDispatch]');
  assert.ok(directBox && !directBox.checked && !directBox.closest('[data-direct-dispatch]').hidden);
  text.value='Relay 修复登录。客户说：不能动数据库。';
  text.dispatchEvent(new window.Event('input', { bubbles:true }));
  $('.steward-compose [type=submit]').click();
  await until(() => $('[data-dispatch-project=relay]'));
  assert.ok(!('directDispatch' in postMsg.mock.calls[0].arguments[0]));
  assert.match($('.steward-turn').textContent,/未分配/);
  assert.equal((await client.stewardDispatches()).items.length,0);
  $('[data-dispatch-project=relay]').click();
  await until(() => $('.steward-turn [data-state=queued]') && $('[data-dispatch-log]:not([hidden])'));
  await f.request('/intake/settings',{ paused:false });
  await until(() => $('.steward-turn [data-state=dispatched] [data-steward-source]') && $('.steward-contract'));
  assert.doesNotMatch($('.steward-reader').textContent,/仅跟踪|尚未派发/);
  const [first] = (await client.stewardDispatches()).items;
  assert.equal($('.steward-turn [data-steward-source]').dataset.stewardSource,first.workItemId);
  assert.match(f.store.getWorkItem(first.workItemId).goal,/不能动数据库/);
  f.store.runInTransaction(() => {
    f.db.prepare("UPDATE session_intake_queue SET status='completed' WHERE id=?").run(first.queueItemId);
    f.store.recordStewardChanged('dispatches');
  });
  await until(() => $('[data-repeat]'));
  $('[data-repeat]').click();
  await until(() => manual.mock.calls.length === 2 && !$('.steward-turn [data-repeat]'));
  assert.equal(manual.mock.calls[1].arguments[0].forceNew,true);
  assert.equal((await client.stewardDispatches()).items.length,2);
  // 勾选「直接派发」：发送带 directDispatch:true 且发送后自动复位
  directBox.click();
  assert.equal(directBox.checked,true);
  text.value='Relay 实现撤销功能。';
  text.dispatchEvent(new window.Event('input', { bubbles:true }));
  $('.steward-compose [type=submit]').click();
  await until(() => postMsg.mock.calls.length === 2 && !directBox.checked);
  assert.equal(postMsg.mock.calls[1].arguments[0].directDispatch,true);
  assert.equal((await client.stewardDispatches()).items.length,3);
});

test('ST-04 旧核心只显示三列，不请求派发选项、不提交派发字段', async t => {
  const { app, make, client } = await setup(t);
  app.stop();
  const health = await client.healthInfo();
  delete health.capabilities.stewardDispatch;
  delete health.capabilities.stewardAccept;
  t.mock.method(client,'healthInfo',async () => health);
  const options = t.mock.method(client,'stewardDispatchOptions');
  const write = t.mock.method(client,'updateStewardSettings');
  const legacy = make();
  try {
    await legacy.start();
    await until(() => $('[data-steward-profile]')?.disabled === false);
    $('[data-steward]').click();
    await until(() => $('[data-choose]'));
    $('[data-choose]').click();
    assert.equal(all('.steward-grid > div:first-child span').length,3);
    assert.equal($('[name=dispatchProjectIds]'),null);
    assert.equal(options.mock.calls.length,0);
    $('[name=projectIds][value=relay]').click();
    $('.steward-editor [type=submit]').click();
    await until(() => $('[data-kind=question]'));
    const patch = write.mock.calls.at(-1).arguments[0];
    assert.ok(!('dispatchProjectIds' in patch) && !('dispatchPolicies' in patch));
    assert.ok($('[data-direct-dispatch]').hidden);
  } finally {
    legacy.stop();
  }
});

test('ST-04 范围弹窗保留已授权但暂不可用的引擎，编辑其他项目不丢授权',async t=>{
  const {client}=await setup(t);
  const allowed=['claude-code','codex'];
  await client.updateStewardSettings({version:1,enabled:true,projectIds:['relay','desk'],manageProjectIds:['relay','desk'],
    dispatchProjectIds:['relay','desk'],dispatchPolicies:[
      {projectId:'relay',allowedEngines:allowed},{projectId:'desk',allowedEngines:['claude-code']},
    ]});
  $('[data-steward]').click();
  await until(()=>$('[data-kind=question]'));
  $('[data-steward-scope]').click();
  await until(()=>document.querySelector('[data-policy=relay][data-loaded]'));
  for(const project of ['relay','desk']) {
    const panel=$('[data-policy='+project+']');
    const offline=panel.querySelector('[name=engine][value=claude-code]');
    assert.ok(offline?.checked && !offline.disabled);
    assert.match(offline.closest('label').textContent,/Claude（当前不可用）/);
    assert.equal(panel.querySelector('[name=engine][value=codex]').checked,project==='relay');
  }
  assert.ok(!$('.steward-editor [type=submit]').disabled);
  $('[name=projectIds][value=armil]').click();
  $('.steward-editor [type=submit]').click();
  await until(()=>!$('.steward-editor').open);
  const saved=await client.stewardSettings();
  assert.ok(saved.projectIds.includes('armil'));
  assert.deepEqual(saved.dispatchPolicies.find(p=>p.projectId==='relay').allowedEngines.sort(),allowed);
  assert.deepEqual(saved.dispatchPolicies.find(p=>p.projectId==='desk').allowedEngines,['claude-code']);
});

test('ST-05 决定区在输入框上方展示工作区/范围/安全命中、展开拒绝并与原会话双向同步半句理由', async t => {
  const { app, client, b, f } = await setup(t);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['relay', 'desk'], manageProjectIds: ['relay'] });

  // 在 Relay 真实写入一条 ACP 待审批（仅 allow_always，缺 allow_once；带声明目录与安全命中）
  writeFileSync(join(b.dir, 'local.json'), JSON.stringify({
    engine: 'agy', protocol: 'acp', controlDir: b.dir, sessionId: 'acp-dom-1',
    worktree: f.registry.getById('relay').workspaceDir, workspaceMode: 'worktree', isGitRepo: true, startedAt: b.stage.updatedAt,
  }));
  writeFileSync(join(b.dir, 'agy.json'), JSON.stringify({ ready: true, sessionId: 'acp-dom-1' }));
  new AttemptInbox(b.dir).recordRequest({
    id: 'req-ap-1',
    tool: 'Bash',
    method: 'session/request_permission',
    input: { command: 'rm -rf /tmp/old && git push origin main', cwd: '/workspace/relay/sub' },
    options: [{ kind: 'allow_always', optionId: 'always-1' }, { kind: 'reject_once', optionId: 'deny-1' }],
    safetyHits: [{ code: 'git_push', label: '远程推送', reason: '命令包含 git push，可能影响远端分支' }],
  });
  f.local.notifySessionChange(b.stage.id, { immediate: true });

  $('[data-steward]').click();
  await until(() => $('[data-steward-decisions]:not([hidden]) [data-decision-kind="approval"]'));

  // 决定区位于输入框上方（紧邻前置兄弟节点）
  const dock = $('[data-steward-decisions]');
  assert.equal(dock.nextElementSibling, $('.steward-compose'));

  // 发起者、工作区、声明目录、未知范围与安全命中直接可见；未知范围禁止直接允许；拒绝框初始收起
  assert.match(dock.textContent, /隔离 Worktree/);
  assert.match(dock.textContent, /\/workspace\/relay\/sub/);
  assert.equal($('[data-scope-known]').dataset.scopeKnown, 'false');
  assert.match($('[data-decision-safety-hits]').textContent, /远程推送/);
  assert.equal($('[data-decision-act="allow"]').disabled, true);
  assert.equal($('[data-decision-reject-note]'), null);

  // 点「拒绝」展开并输入半句理由
  $('[data-decision-expand-reject]').click();
  await until(() => $('[data-decision-reject-note]'));
  const stNote = $('[data-decision-reject-note]');
  stNote.value = '请不要直接推送';
  stNote.dispatchEvent(new window.Event('input', { bubbles: true }));

  // 切回原会话继续编辑同一拒绝理由
  $('[data-decision-source]').click();
  await until(() => app.activeView === 'sessions' && app.selected === b.item.id && $('[data-approval-card="req-ap-1"] [data-approval-message]'));
  const origNote = $('[data-approval-card="req-ap-1"] [data-approval-message]');
  assert.equal(origNote.value, '请不要直接推送');
  origNote.value = '请不要直接推送，先给 diff';
  origNote.dispatchEvent(new window.Event('input', { bubbles: true }));

  // 返回管家后同步看到续写后的拒绝理由
  $('.steward-return').click();
  await until(() => app.activeView === 'steward' && $('[data-decision-reject-note]'));
  assert.equal($('[data-decision-reject-note]').value, '请不要直接推送，先给 diff');
});

test('ST-05 任一端提交中与成功待移除双向锁止、非持久化 409 保草稿不重放、切主机清空旧草稿', async t => {
  const { app, client, b, c, f } = await setup(t);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['relay', 'desk'], manageProjectIds: ['relay', 'desk'] });

  const keyRelay = `approval:${b.stage.id}:1:req-r1`;
  const keyDesk = `approval:${c.stage.id}:1:req-d1`;
  new AttemptInbox(b.dir).recordRequest({
    id: 'req-r1', tool: 'Bash', method: 'item/commandExecution/requestApproval', input: { command: 'npm test' },
  });
  new AttemptInbox(c.dir).recordRequest({
    id: 'req-d1', tool: 'Bash', method: 'item/commandExecution/requestApproval', input: { command: 'pnpm lint' },
  });
  f.local.notifySessionChange(b.stage.id, { immediate: true });
  f.local.notifySessionChange(c.stage.id, { immediate: true });

  let relayRemoved = false;
  let hostOverride = '';
  const origDecisions = client.stewardDecisions.bind(client);
  t.mock.method(client, 'stewardDecisions', async signal => {
    const res = await origDecisions(signal);
    return {
      ...res,
      ...(hostOverride ? { hostId: hostOverride } : {}),
      items: relayRemoved ? res.items.filter(i => i.identityKey !== keyRelay) : res.items,
    };
  });

  let resolveRelay;
  const actCalls = [];
  t.mock.method(client, 'actStewardDecision', async body => {
    actCalls.push(body);
    if (body.identityKey === keyRelay) {
      return await new Promise(resolve => { resolveRelay = resolve; });
    }
    const err = new Error('并发槽位已满，请稍后重试');
    err.status = 409;
    err.code = 'INTAKE_CAPACITY_BUSY';
    throw err;
  });

  $('[data-steward]').click();
  await until(() => $(`[data-decision-key="${keyRelay}"]`));

  // 点击允许 Relay，在途期间 Relay 按钮锁死，同时切到 Desk 仍可操作
  $(`[data-decision-key="${keyRelay}"] [data-decision-act="allow"]`).click();
  await until(() => $(`[data-decision-key="${keyRelay}"] [data-decision-act="allow"]`)?.disabled === true);
  assert.match($('[data-decision-status]').textContent, /正在提交/);

  // 跳到 Relay 原会话，确认原会话按钮同样被双向锁止
  $('[data-decision-source]').click();
  await until(() => app.activeView === 'sessions' && app.selected === b.item.id && $('[data-approval="req-r1"]'));
  assert.equal($('[data-approval="req-r1"][data-decision="allow"]').disabled, true);

  // 返回管家并切到 Desk，确认无关项目不受 Relay 在途影响；提交拒绝返回 409 时保留草稿且不自动重放
  $('.steward-return').click();
  await until(() => app.activeView === 'steward' && $(`[data-decision-select="item:${keyDesk}"]`));
  $(`[data-decision-select="item:${keyDesk}"]`).click();
  await until(() => $(`[data-decision-key="${keyDesk}"] [data-decision-expand-reject]`));
  assert.equal($(`[data-decision-key="${keyDesk}"] [data-decision-act="allow"]`).disabled, false);
  $(`[data-decision-key="${keyDesk}"] [data-decision-expand-reject]`).click();
  await until(() => $(`[data-decision-key="${keyDesk}"] [data-decision-reject-note]`));
  const deskNote = $(`[data-decision-key="${keyDesk}"] [data-decision-reject-note]`);
  deskNote.value = '保留这条拒绝草稿';
  deskNote.dispatchEvent(new window.Event('input', { bubbles: true }));
  $(`[data-decision-key="${keyDesk}"] [data-decision-act="deny"]`).click();
  await until(() => $(`[data-decision-key="${keyDesk}"] [data-decision-error]`));
  assert.match($(`[data-decision-key="${keyDesk}"] [data-decision-error]`).textContent, /未送出.*草稿已保留/);
  assert.equal($(`[data-decision-key="${keyDesk}"] [data-decision-reject-note]`).value, '保留这条拒绝草稿');
  assert.equal(actCalls.filter(x => x.identityKey === keyDesk).length, 1);

  // Relay 成功后尚未从服务端消失时，保持 succeeded_pending_removal 锁止，避免重复发送
  $(`[data-decision-select="item:${keyRelay}"]`).click();
  await until(() => $(`[data-decision-key="${keyRelay}"]`));
  resolveRelay({ ok: true, identityKey: keyRelay, kind: 'approval', persistent: false });
  await until(() => $(`[data-decision-key="${keyRelay}"] [data-decision-status]`)?.textContent.includes('等待核心确认更新'));
  assert.equal($(`[data-decision-key="${keyRelay}"] [data-decision-act="allow"]`).disabled, true);

  // 服务端移除 Relay 后释放锁；切主机后清空 Desk 的旧草稿
  relayRemoved = true;
  $('[data-decision-refresh]').click();
  await until(() => !$('[data-steward-decisions] [data-decision-key="' + keyRelay + '"]') && $('[data-steward-decisions] [data-decision-key="' + keyDesk + '"]'));
  assert.equal(app.decisionState.getFlight(keyRelay), undefined);

  hostOverride = 'host-B';
  await app.steward.decisionsDock.refresh();
  await until(() => app.decisionState.currentHostId === 'host-B');
  assert.equal(app.decisionState.getRejectionNote(keyDesk), '');
});

test('ST-05 合并普通询问一次答复展示逐项回执，旧核心隐藏决定区保留原入口', async t => {
  const { app, make, client, b, c } = await setup(t);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['relay', 'desk'], manageProjectIds: ['relay', 'desk'] });

  const now = new Date().toISOString();
  const keyB = `text_question:${b.item.id}:${b.stage.id}:1:1`;
  const keyC = `text_question:${c.item.id}:${c.stage.id}:1:1`;
  const groupItem = (key, w, s, pid, p) => ({
    identityKey: key,
    kind: 'text_question',
    workItemId: w.id,
    stageId: s.id,
    attempt: 1,
    roundNumber: 1,
    projectId: pid,
    project: p,
    title: w.title,
    requester: { kind: 'agent', id: 'local-codex', label: 'Codex' },
    sessionWorkspace: { kind: 'local', path: `/workspace/${pid}`, label: `本地目录 · /workspace/${pid}` },
    commandSummary: '审批记录保留几天？',
    scope: { known: true, label: '文本问答' },
    safetyHits: [],
    topicKey: 'text:retention',
    createdAt: now,
    persistent: false,
    actionable: true,
    mergeable: true,
  });
  const realHostId = (await client.healthInfo()).hostId;
  let answered = false;
  t.mock.method(client, 'stewardDecisions', async () => ({
    hostId: realHostId,
    settingsVersion: 2,
    checkedAt: new Date().toISOString(),
    partial: false,
    items: answered ? [] : [groupItem(keyB, b.item, b.stage, 'relay', 'Relay'), groupItem(keyC, c.item, c.stage, 'desk', 'Desk')],
    questionGroups: answered ? [] : [{
      groupKey: 'text_question:text:retention',
      topicKey: 'text:retention',
      topicLabel: '审批记录保留几天？',
      questionKind: 'text_question',
      items: [groupItem(keyB, b.item, b.stage, 'relay', 'Relay'), groupItem(keyC, c.item, c.stage, 'desk', 'Desk')],
    }],
    recentDeliveries: [],
  }));
  t.mock.method(client, 'answerStewardDecisionBatch', async () => {
    answered = true;
    return {
      ok: true,
      topicKey: 'text:retention',
      results: [
        { identityKey: keyB, workItemId: b.item.id, projectId: 'relay', project: 'Relay', title: b.item.title, status: 'delivered', mode: 'manual_batch' },
        { identityKey: keyC, workItemId: c.item.id, projectId: 'desk', project: 'Desk', title: c.item.title, status: 'skipped_stale', mode: 'manual_batch', reason: '会话已回答' },
      ],
    };
  });

  $('[data-steward]').click();
  await until(() => $('[data-decision-kind="question_group"]'));
  assert.match($('[data-decision-kind="question_group"]').textContent, /2 个会话在问同一问题/);
  const area = $('[data-decision-text-answer]');
  area.value = '保留 30 天';
  area.dispatchEvent(new window.Event('input', { bubbles: true }));
  $('[data-decision-batch-submit]').click();
  await until(() => $('[data-decision-deliveries]'));
  assert.match($('[data-decision-deliveries]').textContent, /Relay.*已送达/);
  assert.match($('[data-decision-deliveries]').textContent, /Desk.*已跳过（会话已回答）/);

  // 旧核心缺少 stewardDecisions 能力位：绝不请求决定接口，隐藏决定区，原概览入口仍在
  app.stop();
  const health = await client.healthInfo();
  delete health.capabilities.stewardDecisions;
  t.mock.method(client, 'healthInfo', async () => health);
  const decisionsSpy = t.mock.method(client, 'stewardDecisions');
  const legacy = make();
  try {
    await legacy.start();
    await until(() => $('[data-steward-profile]')?.disabled === false);
    $('[data-steward]').click();
    await until(() => $('[data-kind=question]'));
    assert.equal(decisionsSpy.mock.callCount(), 0);
    assert.equal($('[data-steward-decisions]').hidden, true);
    assert.ok($('[data-kind=question] button[data-steward-source]'));
  } finally {
    legacy.stop();
  }
});

test('ST-05 红队回归：清空草稿不复活、批量部分送达不锁死剩余组、局部故障不冻结无关项、撤权清旧回执', async t => {
  const { app, client, a, b, c, f } = await setup(t);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil', 'relay', 'desk'], manageProjectIds: ['armil', 'relay', 'desk'] });

  // 1) 清空草稿不复活（P1-6a）：原会话写入拒绝理由 -> 切到管家清空 -> 回到原会话必须为空而非复活旧值
  new AttemptInbox(b.dir).recordRequest({
    id: 'req-clear-1', tool: 'Bash', method: 'item/commandExecution/requestApproval', input: { command: 'echo hi' },
  });
  f.local.notifySessionChange(b.stage.id, { immediate: true });
  app.focusTask(b.item.id);
  await until(() => $('[data-approval-card="req-clear-1"] [data-approval-message]'));
  const origBox = $('[data-approval-card="req-clear-1"] [data-approval-message]');
  origBox.value = '暂缓执行';
  origBox.dispatchEvent(new window.Event('input', { bubbles: true }));

  $('[data-steward]').click();
  await until(() => $('[data-decision-reject-note]'));
  assert.equal($('[data-decision-reject-note]').value, '暂缓执行');
  const stBox = $('[data-decision-reject-note]');
  stBox.value = '';
  stBox.dispatchEvent(new window.Event('input', { bubbles: true }));

  $('[data-decision-source]').click();
  await until(() => app.activeView === 'sessions' && app.selected === b.item.id && $('[data-approval-card="req-clear-1"] [data-approval-message]'));
  assert.equal($('[data-approval-card="req-clear-1"] [data-approval-message]').value, '');

  // 2) 批量部分勾选送达后剩余分组绝不永久锁死（P1-5a），且 partial 仅冻结受影响的 workItemId（P1-5b），settingsVersion 变化清旧回执（P1-6c）
  const now = new Date().toISOString();
  const qItem = (w, s, pid, p) => ({
    identityKey: `text_question:${s.id}:1:1`,
    kind: 'text_question',
    workItemId: w.id,
    stageId: s.id,
    attempt: 1,
    roundNumber: 1,
    projectId: pid,
    project: p,
    title: w.title,
    requester: { label: 'Codex', engine: 'codex', isChild: false },
    sessionWorkspace: { label: `${p} · 本地目录` },
    commandSummary: '默认导出格式用 CSV 还是 JSON？',
    scope: { known: true, rawScope: 'question', label: '仅回复本轮提问' },
    safetyHits: [],
    topicKey: 'q:fmt',
    topicLabel: '默认导出格式用 CSV 还是 JSON？',
    createdAt: now,
    persistent: false,
    actionable: true,
    mergeable: true,
  });
  const iA = qItem(a.item, a.stage, 'armil', 'Armil');
  const iB = qItem(b.item, b.stage, 'relay', 'Relay');
  const iC = qItem(c.item, c.stage, 'desk', 'Desk');
  let remaining = [iA, iB, iC];
  let mockSettingsVer = 2;
  let mockPartial = false;
  let mockIncomplete = [];
  const realHostId = (await client.healthInfo()).hostId;
  t.mock.method(client, 'stewardDecisions', async () => ({
    hostId: realHostId,
    settingsVersion: mockSettingsVer,
    checkedAt: new Date().toISOString(),
    partial: mockPartial,
    ...(mockPartial ? { incompleteWorkItemIds: mockIncomplete } : {}),
    items: structuredClone(remaining),
    questionGroups: remaining.length >= 2 ? [{
      groupKey: 'text:q:fmt',
      topicKey: 'q:fmt',
      topicLabel: '默认导出格式用 CSV 还是 JSON？',
      questionKind: 'text_question',
      items: structuredClone(remaining),
    }] : [],
    recentDeliveries: [],
  }));
  t.mock.method(client, 'answerStewardDecisionBatch', async body => {
    const deliveredKeys = new Set(body.targets.map(x => x.identityKey));
    remaining = remaining.filter(x => !deliveredKeys.has(x.identityKey));
    return {
      batchId: 'b-1',
      requestId: body.requestId,
      results: body.targets.map(x => ({
        id: 'd-' + x.identityKey,
        batchId: 'b-1',
        requestId: body.requestId,
        identityKey: x.identityKey,
        decisionKind: x.kind,
        mode: 'batch_user',
        projectId: x.workItemId === a.item.id ? 'armil' : x.workItemId === b.item.id ? 'relay' : 'desk',
        project: x.workItemId === a.item.id ? 'Armil' : x.workItemId === b.item.id ? 'Relay' : 'Desk',
        title: 't',
        workItemId: x.workItemId,
        stageId: x.stageId,
        attempt: 1,
        answerPreview: 'CSV',
        sourceQuote: 'CSV',
        status: 'delivered',
        reason: '',
        createdAt: now,
      })),
    };
  });

  $('.steward-return').click();
  await until(() => $('[data-decision-kind="question_group"]'));
  // 取消勾选 B 和 C，仅提交 A；剩余 [B, C] 仍组成同一 groupKey，必须保持可操作且不被永久锁死
  $(`[data-batch-target="${iB.identityKey}"]`).click();
  $(`[data-batch-target="${iC.identityKey}"]`).click();
  const qBox = $('[data-decision-text-answer]');
  qBox.value = 'CSV';
  qBox.dispatchEvent(new window.Event('input', { bubbles: true }));
  // 同时模拟无关会话发生 partial 故障，验证 A 的 succeeded_pending_removal 仍可正常释放
  mockPartial = true;
  mockIncomplete = ['unrelated-broken-work-item'];
  $('[data-decision-batch-submit]').click();
  await until(() => $('[data-decision-deliveries]') && !$(`[data-batch-target="${iA.identityKey}"]`));
  assert.equal(app.decisionState.getFlight(iA.identityKey), undefined, '无关会话 partial 故障不得冻结已解决项的锁');
  assert.equal(app.decisionState.getFlight('group:text:q:fmt'), undefined, '部分送达后剩余分组绝不可被锁死');
  assert.equal($('[data-decision-batch-submit]').disabled, false, '剩余分组按钮应保持可操作');

  // settingsVersion 变化（如撤权保存）必须清空旧的 lastBatchResults 回执条
  mockSettingsVer = 3;
  mockPartial = false;
  await app.steward.decisionsDock.refresh();
  await until(() => !$('[data-decision-deliveries]'));
});

test('ST-07 验收依据抽屉展示定向返工、点击仅补缺项并呈现止损建议，旧核心隐藏返工区', async t => {
  const { app, make, client, a, f } = await setup(t);
  a.finish('已完成部分测试。\n状态：完成');
  const armilDir = f.registry.getById('armil').workspaceDir;
  mkdirSync(join(armilDir, 'tests'), { recursive: true });
  writeFileSync(join(armilDir, 'tests', 'rw-dom.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('要求一', () => { assert.equal(1, 1); });
test('要求二', (ctx) => { ctx.skip('尚未补证'); });
`);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil'], manageProjectIds: ['armil'] });
  const ck = (await f.post('/steward/checks', {
    projectId: 'armil', name: 'DOM 返工检查', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/rw-dom.test.mjs'],
    cases: [
      { id: 'c1', label: '要求一', file: 'tests/rw-dom.test.mjs', casePath: ['要求一'] },
      { id: 'c2', label: '要求二', file: 'tests/rw-dom.test.mjs', casePath: ['要求二'] },
    ],
  })).body;
  const bound = await client.bindSteward({
    requestId: 'req-st07-dom', version: 2, workItemId: a.item.id, stageId: a.stage.id, attempt: 1, original: '补全要求二验证',
  });
  await f.post(`/steward/mandates/${bound.id}/verify`, { requestId: 'v-st07-dom', epoch: bound.epoch, revision: bound.revision, checkId: ck.id });
  for (let i = 0; i < 200; i++) {
    const ev = await client.stewardEvidence(bound.id, undefined, true);
    if (ev.verdict !== 'running') break;
    await pause(25);
  }

  $('[data-steward]').click();
  await until(() => $(`[data-open-evidence="${bound.id}"]`));
  $(`[data-open-evidence="${bound.id}"]`).click();
  await until(() => $('[data-ev-rework] [data-evidence-rework]'));
  assert.match($('[data-ev-rework]').textContent, /仅补缺项（1\/2）/);

  $('[data-evidence-rework]').click();
  await until(() => $('[data-ev-rework]')?.dataset.reworkStatus === 'reworking');
  assert.match($('[data-ev-rework]').textContent, /定向返工与止损 · 1\/2/);

  // 旧核心缺少 stewardRework 能力位时隐藏返工区，不报错
  app.stop();
  const health = await client.healthInfo();
  delete health.capabilities.stewardRework;
  t.mock.method(client, 'healthInfo', async () => health);
  const rwSpy = t.mock.method(client, 'stewardRework');
  const legacy = make();
  try {
    await legacy.start();
    await until(() => $('[data-steward-profile]')?.disabled === false);
    $('[data-steward]').click();
    await until(() => $(`[data-open-evidence="${bound.id}"]`));
    $(`[data-open-evidence="${bound.id}"]`).click();
    await until(() => $('[data-evidence-run]'));
    assert.equal(rwSpy.mock.callCount(), 0);
    assert.equal($('[data-ev-rework]'), null);
  } finally {
    legacy.stop();
  }
});

test('ST-08 范围弹窗第 5 列代验授权、依据抽屉触发管家代验并呈现保全记录与自动动作计数，旧核心隐藏代验区', async t => {
  const { app, make, client, a, f } = await setup(t);
  a.finish('全部测试通过。\n状态：完成');
  const armilDir = f.registry.getById('armil').workspaceDir;
  mkdirSync(join(armilDir, 'tests'), { recursive: true });
  writeFileSync(join(armilDir, 'tests', 'acc-dom.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('主路径通过', () => { assert.equal(1 + 1, 2); });
`);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil'], manageProjectIds: ['armil'] });
  const ck = (await f.post('/steward/checks', {
    projectId: 'armil', name: 'DOM 代验检查', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/acc-dom.test.mjs'],
    cases: [{ id: 'c1', label: '主路径通过', file: 'tests/acc-dom.test.mjs', casePath: ['主路径通过'] }],
  })).body;
  const bound = await client.bindSteward({
    requestId: 'req-st08-dom', version: 2, workItemId: a.item.id, stageId: a.stage.id, attempt: 1, original: '主路径通过',
  });
  await f.post(`/steward/mandates/${bound.id}/verify`, { requestId: 'v-st08-dom', epoch: bound.epoch, revision: bound.revision, checkId: ck.id });
  for (let i = 0; i < 200; i++) {
    if ((await client.stewardEvidence(bound.id, undefined, true)).verdict !== 'running') break;
    await pause(25);
  }

  // 打开托管范围弹窗：勾选第 5 列「允许代验」并保存
  $('[data-steward]').click();
  await until(() => $('[data-steward-scope]')?.disabled === false);
  $('[data-steward-scope]').click();
  await until(() => $('[name=acceptProjectIds][value="armil"]'));
  const accBox = $('[name=acceptProjectIds][value="armil"]');
  accBox.checked = true;
  accBox.dispatchEvent(new window.Event('change', { bubbles: true }));
  $('dialog form [type="submit"]').click();
  await until(() => !$('dialog').open);

  // 打开验收依据抽屉 -> 显示「由管家代验结案」按钮 -> 点击触发受理（accepting）
  await until(() => $(`[data-open-evidence="${bound.id}"]`));
  $(`[data-open-evidence="${bound.id}"]`).click();
  await until(() => $('[data-ev-accept] [data-evidence-accept]'));
  $('[data-evidence-accept]').click();
  await until(() => $('[data-ev-accept]')?.dataset.acceptStatus === 'accepting');
  assert.match($('[data-ev-accept]').textContent, /已发出验收/);

  // 模拟 0 退出完成 -> 主区展示验收记录与自动动作计数
  f.store.completeStage(a.stage.id, 'fixture', '全部测试通过。');
  await until(() => $('[data-acceptances]:not([hidden]) [data-acceptance-outcome="completed"]'));
  assert.match($('[data-steward-auto-stats]').textContent, /管家已验收 1/);

  // 旧核心缺少 stewardAccept 能力位：隐藏代验列、不请求代验接口
  app.stop();
  const health = await client.healthInfo();
  delete health.capabilities.stewardAccept;
  t.mock.method(client, 'healthInfo', async () => health);
  const accSpy = t.mock.method(client, 'stewardAcceptances');
  const legacy = make();
  try {
    await legacy.start();
    await until(() => $('[data-steward-profile]')?.disabled === false);
    $('[data-steward]').click();
    await until(() => $('[data-steward-scope]')?.disabled === false);
    $('[data-steward-scope]').click();
    await until(() => $('[name=manageProjectIds]'));
    assert.equal($('[name=acceptProjectIds]'), null);
    assert.equal(accSpy.mock.callCount(), 0);
  } finally {
    legacy.stop();
  }
});

test('ST-10 共享背景记忆：展示、仅讨论显式确认、暂停共享、预览授权与未授权项目及遗忘，旧核心隐藏记忆区', async t => {
  const { app, make, client, f } = await setup(t);
  await client.updateStewardSettings({ version: 1, enabled: true, projectIds: ['armil'] });
  const m1 = (await f.post('/steward/memories', {
    scope: 'project', kind: 'decision', status: 'discussion', projectId: 'armil',
    title: 'API 字段向后兼容', content: '新增字段必须保持可选。', sourceLabel: '架构讨论',
  })).body.item;

  $('[data-steward]').click();
  await until(() => $(`[data-memories]:not([hidden]) [data-patch-key="${m1.id}"]`));
  assert.equal($(`[data-patch-key="${m1.id}"]`).dataset.memoryStatus, 'discussion');

  // 仅讨论状态下预览 -> 跳过，不注入
  $('[data-memory-preview-project]').value = 'armil';
  $('[data-memory-preview-btn]').click();
  await until(() => $('[data-memory-preview-result="skipped"]'));

  // 显式确认纳入背景 -> 再预览 armil 命中注入，预览未授权 relay 仍跳过
  $(`[data-memory-confirm="${m1.id}"]`).click();
  await until(() => $(`[data-patch-key="${m1.id}"]`)?.dataset.memoryStatus === 'confirmed');
  $('[data-memory-preview-project]').value = 'armil';
  $('[data-memory-preview-btn]').click();
  await until(() => $('[data-memory-preview-result="injected"]'));
  assert.match($('[data-memory-preview-result="injected"]').textContent, /API 字段向后兼容/);

  // 预览选择未授权项目 relay 时，下拉框值不能在 busy 重绘时被弹回 armil
  const sel = $('[data-memory-preview-project]');
  sel.value = 'relay';
  sel.dispatchEvent(new window.Event('change', { bubbles: true }));
  $('[data-memory-preview-btn]').click();
  await until(() => $('[data-memory-preview-result="skipped"]'));
  assert.equal($('[data-memory-preview-project]').value, 'relay');
  assert.match($('[data-memory-preview-result="skipped"]').textContent, /未在管家可读授权范围内/);

  // 填写新增表单草稿期间触发 SSE 刷新或重绘，草稿与展开状态不能丢失
  $('[data-memory-add]').open = true;
  $('[data-memory-add]').dispatchEvent(new window.Event('toggle'));
  const titleInput = $('[data-memory-form] [name="title"]');
  titleInput.value = '未提交的草稿标题';
  titleInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await app.steward.memorySection.refresh();
  assert.equal($('[data-memory-form] [name="title"]').value, '未提交的草稿标题');

  // 暂停共享 -> 标记切换为 0
  $(`[data-memory-toggle-share="${m1.id}"]`).click();
  await until(() => $(`[data-patch-key="${m1.id}"]`)?.dataset.memoryShared === '0');

  // 遗忘 -> 条目消失并出现空态提示
  $(`[data-memory-delete="${m1.id}"]`).click();
  await until(() => $('[data-memory-empty]'));

  // 旧核心缺少 stewardMemory 能力位：隐藏共享背景区且不请求接口
  app.stop();
  const health = await client.healthInfo();
  delete health.capabilities.stewardMemory;
  t.mock.method(client, 'healthInfo', async () => health);
  const memSpy = t.mock.method(client, 'stewardMemories');
  const legacy = make();
  try {
    await legacy.start();
    await until(() => $('[data-steward-profile]')?.disabled === false);
    $('[data-steward]').click();
    await until(() => $('[data-steward-scope]')?.disabled === false);
    assert.equal($('[data-memories]').hidden, true);
    assert.equal(memSpy.mock.callCount(), 0);
  } finally {
    legacy.stop();
  }
});

test('ST-13~ST-16 增强与长期托管面板、项目菜单直达、两步内联确认与旧核心降级', async t => {
  const { app, make, client } = await setup(t);
  await client.updateStewardSettings({
    version: 1,
    enabled: true,
    projectIds: ['armil', 'relay'],
    manageProjectIds: ['relay'],
    dispatchProjectIds: ['relay'],
    dispatchPolicies: [{ projectId: 'relay', allowedEngines: ['codex'], allowedWebhooks: [] }],
  });

  // 1) 项目菜单「长期托管…」直达管家长期托管页签并预选 relay
  const moreBtn = $('[data-project-menu-toggle="relay"]');
  assert.ok(moreBtn);
  moreBtn.click();
  await until(() => $('[data-project-menu-action="steward-charter"]'));
  $('[data-project-menu-action="steward-charter"]').click();
  await until(() => app.activeView === 'steward' && $('[data-gov-panel="charters"]'));
  assert.equal($('[data-charter-form] select[name="projectId"]').value, 'relay');

  // 2) 开启长期托管，验证统计数字并测试两步内联确认收回（绝不弹 window.confirm）
  const scopeInput = $('[data-charter-form] input[name="scopeSummary"]');
  scopeInput.value = '只守护项目乙回归稳定性';
  $('[data-charter-form]').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => $('[data-charter-id][data-charter-state="active"]'));
  assert.match($('[data-charter-id]').textContent, /负责人会话 0/);
  const revokeBtn = $('[data-charter-action="revoke"]');
  revokeBtn.click();
  await until(() => $('[data-charter-action="revoke"]')?.textContent.includes('确认收回'));
  $('[data-charter-action="revoke"]').click();
  await until(() => $('[data-charter-id][data-charter-state="revoked"]'));

  // 3) 切换项目纠偏、容量调度、历史学习三个页签均能加载真实接口
  $('[data-gov-tab="directives"]').click();
  await until(() => $('[data-gov-panel="directives"]'));
  $('[data-directive-form] input[name="rawText"]').value = '乙这周只修稳定性';
  $('[data-directive-form]').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => $('[data-directive-id]'));

  $('[data-gov-tab="capacity"]').click();
  await until(() => $('[data-capacity-runtime]'));
  assert.match($('[data-capacity-runtime]').textContent, /不假设无限/);
  $('[data-capacity-toggle-pause]').click();
  await until(() => $('[data-capacity-toggle-pause]')?.textContent.includes('恢复容量调度'));

  $('[data-gov-tab="learning"]').click();
  await until(() => $('[data-learning-config-form]'));
  assert.match($('[data-learning-config-form]').textContent, /独立于协作 Dream Mode/);

  $('[data-gov-tab="companion"]').click();
  await until(() => $('[data-gov-panel="companion"]')?.textContent.includes('/api/v1/companion/results'));
  assert.match($('[data-gov-panel="companion"]').textContent, /\/api\/v1\/companion\/results/);

  // 4) 旧核心缺少 ST-13~ST-17 能力位：隐藏增强面板、隐藏项目菜单「长期托管…」，且零请求新接口
  app.stop();
  const health = await client.healthInfo();
  delete health.capabilities.stewardLearning;
  delete health.capabilities.stewardDirectives;
  delete health.capabilities.stewardCapacity;
  delete health.capabilities.stewardCharters;
  delete health.capabilities.companionResults;
  t.mock.method(client, 'healthInfo', async () => health);
  const learnSpy = t.mock.method(client, 'stewardLearning');
  const charterSpy = t.mock.method(client, 'stewardCharters');
  const legacy = make();
  try {
    await legacy.start();
    await until(() => $('[data-steward-profile]')?.disabled === false);
    $('[data-project-menu-toggle="relay"]').click();
    await until(() => $('[data-project-menu-action="new-session"]'));
    assert.equal($('[data-project-menu-action="steward-charter"]'), null);
    $('[data-steward]').click();
    await until(() => $('[data-steward-scope]')?.disabled === false);
    assert.equal($('[data-governance]').hidden, true);
    assert.equal(learnSpy.mock.callCount(), 0);
    assert.equal(charterSpy.mock.callCount(), 0);
  } finally {
    legacy.stop();
  }
});

test('非默认本机端口（如 17421）默认按远端隐藏管家，点击「确认为本机核心」后持久化并立即启用管家', async t => {
  const { app, make, client } = await setup(t);
  app.stop();
  const { HostRegistry } = await import('../desktop/src/hosts.ts');
  const store = new Map();
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };
  const registry = new HostRegistry({
    storage,
    loadToken: async () => null,
    saveToken: async () => {},
    deleteToken: async () => {},
  });
  const profile = registry.upsertProfile({
    id: 'legacy-primary',
    baseUrl: client.baseUrl,
    authKind: 'admin',
    localHostConfirmed: false,
    hostName: 'MacBook-Pro-2',
    keychainAccount: client.baseUrl,
  });
  // 安全边界：远端或设备配置绝不允许通过 confirmLocalHost 放宽
  const remoteDev = registry.upsertProfile({
    baseUrl: 'https://remote-mac.ts.net',
    authKind: 'device',
    scope: 'remote_desktop',
    keychainAccount: 'device:https://remote-mac.ts.net:dev1',
  });
  assert.equal(registry.confirmLocalHost(remoteDev.id), undefined);

  const nonDefault = make({ profile, registry, authKind: 'admin' });
  try {
    await nonDefault.start();
    await until(() => nonDefault.coreHealth?.capabilities?.steward === true);
    // 确认前按 SSH 隧道防误信策略隐藏管家，同时核心浮层暴露一键确认入口
    assert.equal($('[data-steward]'), null);
    assert.equal($('[data-confirm-local-host-box]').hidden, false);
    $('[data-confirm-local-host]').click();
    await until(() => $('[data-steward]') && $('[data-steward-profile]')?.disabled === false);
    assert.equal($('[data-confirm-local-host-box]').hidden, true);
    assert.equal(registry.get('legacy-primary')?.localHostConfirmed, true);
  } finally {
    nonDefault.stop();
  }
});
