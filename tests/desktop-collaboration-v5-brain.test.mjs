import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { CoreClient } from '../desktop/src/api.ts';
import {
  brainRequest,
  brainReviewCount,
  brainRouteProfiles,
  collabBrainWorkbenchHtml,
  collabTimelineModeSwitchHtml,
} from '../desktop/src/ui/collaboration-brain.ts';
import { CollaborationPanel } from '../desktop/src/ui/collaboration-settings.ts';
import { collaborationTimelineWorkbenchHtml, delegationFeedCardsHtml } from '../desktop/src/ui/delegation-ui.ts';
import { patchHtml } from '../desktop/src/ui/dom.ts';

const NOW = Date.parse('2026-12-26T04:00:00.000Z');
const later = '2099-01-01T00:00:00.000Z';

const route = (over = {}) => ({
  id: 'r1', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-mini', effort: 'low',
  accountId: 'acc-1', accountLabel: '开发号', routeLabel: '官方', channel: 'official', ...over,
});
const ROUTES = [
  route({ id: 'r-high', effort: 'high' }),
  route(),
  route({ id: 'r3', agentId: 'claude', name: 'Claude', engine: 'claude-code', model: 'haiku', effort: undefined, accountId: 'acc-2' }),
  route({ id: 'r4', agentId: 'claude', name: 'Claude', engine: 'claude-code', model: 'opus', effort: undefined, unavailable: '额度用尽' }),
];
const rule = (over = {}) => ({
  id: 'rule_1', scope: 'project', projectId: 'p1', source: 'dream', status: 'active', taskKinds: ['feature'], actionKind: 'tier_floor',
  actionPayload: { tier: 'L2' }, summary: '改动锁逻辑时做只读复核', confidence: 0.72, evidenceEpisodeIds: ['e1', 'e2'], hitCount: 4, ...over,
});
const stat = (over = {}) => ({
  statKey: 'k', scope: 'global', taskKind: 'feature', engine: 'codex', model: 'gpt-mini', accountId: 'acc-1',
  sampleCount: 4, ewmaHitRate: 0.8, ewmaReliability: 0.9, ewmaLatencyMs: 65_000, authBlockStreak: 0, updatedAt: '2026-12-26T00:00:00.000Z', ...over,
});
const report = (over = {}) => ({
  passed: true, labeledSamples: 40, baseline: { tpRecall: 0.9, fpRate: 0.4, utility: 0.31 }, candidate: { tpRecall: 0.92, fpRate: 0.2, utility: 0.52 },
  tpRecallDelta: 0.02, fpRelativeReduction: 0.5, utilityDelta: 0.21, reasons: [], ...over,
});
const mutation = (over = {}) => ({
  id: 'mut_1', version: 3, targetKind: 'router_weights', scope: 'global', projectId: '', status: 'active', rationale: '降低小改动误触发',
  patch: {}, replayReport: report(), canaryBudget: 10, canarySamples: 0, createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z', ...over,
});
const run = (over = {}) => ({
  id: 'drm_1', trigger: 'manual', status: 'completed', engine: 'codex', model: 'gpt-mini', effort: 'low', episodesAnalyzed: 9, rulesAdded: 2,
  rulesUpdated: 1, rulesDeprecated: 3, mutationsProposed: 0, inputTokens: 1200, outputTokens: 300, summary: '提炼 2 条规则', startedAt: '2026-12-26T01:00:00.000Z', ...over,
});
const settings = (over = {}) => ({
  adaptiveRoutingEnabled: true, fastLoopEnabled: true, dreamEnabled: false, slowLoopAutoCanary: true, reflectorRouteMode: 'auto_cheapest',
  dailyMaxRuns: 3, dailyTokenBudget: 60_000, idleMinutes: 10, minEpisodesPerDream: 8, updatedAt: '2026-12-26T00:00:00.000Z', ...over,
});
const overview = (over = {}) => ({
  settings: settings(), todayUsage: { runsToday: 1, tokensToday: 1500, dailyMaxRuns: 3, dailyTokenBudget: 60_000 }, pendingEpisodesCount: 5,
  rules: [], routeStats: [], mutations: [], dreamRuns: [], activeRouterWeights: {},
  summary: { activeRulesCount: 0, pinnedRulesCount: 0, coolingRoutesCount: 0, totalEpisodesCount: 0, tpCount: 0, fpCount: 0, fnCount: 0 }, ...over,
});
const dom = html => new JSDOM(`<main>${html}</main>`).window.document.querySelector('main');
const view = (brain, opts = {}) => dom(collabBrainWorkbenchHtml({ brain, routes: ROUTES, nowMs: NOW, ...opts }));
const at = (el, act, id) => el.querySelector(`[data-brain-act="${act}"]${id ? `[data-brain-id="${id}"]` : ''}`);
const text = el => el.textContent.replace(/\s+/g, ' ').trim();

test('分段切换标出当前视图，待审核版本才显示数字', () => {
  const seg = dom(collabTimelineModeSwitchHtml('brain', 2));
  assert.deepEqual([...seg.querySelectorAll('button')].map(b => [b.dataset.brainId, b.getAttribute('aria-pressed')]), [['timeline', 'false'], ['brain', 'true']]);
  assert.equal(seg.querySelector('.wb-brain-badge').textContent, '2');
  assert.equal(dom(collabTimelineModeSwitchHtml('timeline')).querySelector('.wb-brain-badge'), null);
  assert.equal(brainReviewCount(overview({ mutations: [mutation({ status: 'pending_review' }), mutation()] })), 1);
  assert.equal(brainReviewCount(undefined), 0);
});

test('Dream 默认关闭：不展开预算项，用量与手动整理仍可见；开启后可改次数、预算与空闲分钟', () => {
  const off = view(overview());
  assert.equal(at(off, 'toggle', 'dreamEnabled').getAttribute('aria-checked'), 'false');
  assert.equal(at(off, 'toggle', 'dreamEnabled').dataset.brainValue, 'true');
  assert.equal(at(off, 'toggle', 'adaptiveRoutingEnabled').getAttribute('aria-checked'), 'true');
  assert.equal(at(off, 'toggle', 'fastLoopEnabled').getAttribute('aria-checked'), 'true');
  assert.equal(off.querySelector('input[type="number"]'), null);
  assert.match(text(off.querySelector('[data-brain-usage]')), /今日 1\/3 次.*1\.5K\/60\.0K Token.*待整理 5 条/);
  assert.equal(text(at(off, 'dream')), '立即整理一次');

  const on = view(overview({ settings: settings({ dreamEnabled: true }) }));
  assert.deepEqual([...on.querySelectorAll('input[type="number"]')].map(i => [i.dataset.brainId, i.value, i.min, i.max]), [
    ['dailyMaxRuns', '3', '1', '20'], ['dailyTokenBudget', '60000', '5000', '1000000'], ['idleMinutes', '10', '1', '240'],
  ]);
  const busy = at(view(overview(), { dreaming: true }), 'dream');
  assert.equal(busy.disabled, true);
  assert.equal(text(busy), '正在整理…');
});

test('反思模型：自动选最省不显示下拉；手动指定列出当前项目组合，强度由低到高', () => {
  const auto = view(overview());
  assert.equal(at(auto, 'mode', 'auto_cheapest').getAttribute('aria-pressed'), 'true');
  assert.equal(at(auto, 'route'), null);

  const pinned = settings({ reflectorRouteMode: 'pinned', reflectorAgentId: 'codex', reflectorModel: 'gpt-mini', reflectorEffort: 'high' });
  const el = view(overview({ settings: pinned }));
  assert.equal(at(el, 'route').value, '["codex","gpt-mini"]');
  assert.deepEqual([...at(el, 'effort').options].map(o => o.value), ['low', 'high']);
  assert.equal(at(el, 'effort').value, 'high');
  assert.equal([...at(el, 'route').options].find(o => o.value === '["claude","opus"]').disabled, true);

  const gone = overview({ settings: { ...pinned, reflectorAgentId: 'gone' } });
  assert.match(at(view(gone), 'route').selectedOptions[0].textContent, /不在当前项目/);
  assert.doesNotMatch(at(view(gone, { routes: undefined }), 'route').selectedOptions[0].textContent, /不在当前项目/);

  // 诚实状态：当核心未注入外部反思模型（modelReflectorAvailable: false）时明确告知仅本地蒸馏并禁用模型切换
  const localOnly = view(overview({ modelReflectorAvailable: false, settings: pinned }));
  assert.match(text(localOnly), /本地 0-Token 规则蒸馏/);
  assert.equal(at(localOnly, 'mode', 'auto_cheapest').disabled, true);
  assert.equal(at(localOnly, 'mode', 'pinned').disabled, true);
  assert.equal(at(localOnly, 'route'), null);
});

test('订阅自动显示首选；指定账号不会混入同模型的其他账号或中转，用当前项目整理', async () => {
  const subscriptions = [
    route(), route({ id: 'r2', accountId: 'acc-2', accountLabel: '备用号', effort: 'medium' }),
    route({ id: 'r3', accountId: 'acc-2', accountLabel: '备用号', effort: 'high' }),
  ];
  const on = settings({ dreamEnabled: true, dreamUseSubscriptions: true });
  const data = { modelReflectorAvailable: true, subscriptionRoutes: subscriptions, selectedReflectorRouteId: 'r2' };
  const auto = view(overview({ ...data, settings: on }));
  assert.match(text(auto), /当前首选：Codex · 备用号 · gpt-mini/);
  assert.match(text(auto), /脱敏的协作记录.*消耗订阅额度/);
  assert.equal(at(auto, 'account'), null);
  const calls = [];
  const client = {
    patchCollaborationBrainSettings: async patch => calls.push(patch),
    triggerCollaborationBrainDream: async id => { calls.push(id); return { run: run() }; },
  };
  const send = (act, value, id = '') => brainRequest(client, { act, id, value }, { projectId: 'p1', routes: ROUTES, subscriptionRoutes: subscriptions });
  await send('mode', at(auto, 'mode', 'local').dataset.brainValue, 'local');
  assert.deepEqual(calls.pop(), { dreamUseSubscriptions: false });
  await send('mode', at(auto, 'mode', 'pinned').dataset.brainValue, 'pinned');
  const pinned = { ...on, ...calls.pop() };
  const first = view(overview({ ...data, selectedReflectorRouteId: undefined, settings: pinned }));
  const choices = at(first, 'account').options;
  assert.deepEqual([...choices].map(o => o.textContent), ['请选择', 'Codex · 开发号', 'Codex · 备用号']);
  await send('account', choices[2].value);
  const patch = calls.pop();
  assert.deepEqual(patch, { reflectorAccountId: 'acc-2', reflectorAgentId: 'codex', reflectorModel: 'gpt-mini', reflectorEffort: 'medium', reflectorRouteMode: 'pinned' });
  const configured = view(overview({ ...data, settings: { ...pinned, ...patch } }));
  assert.deepEqual([...at(configured, 'effort').options].map(o => o.value), ['medium', 'high']);
  await send('route', at(configured, 'route').value);
  assert.deepEqual(calls.pop(), patch);
  await send('dream', '');
  assert.equal(calls.pop(), 'p1');
  const unavailable = view(overview({ modelReflectorAvailable: false, subscriptionRoutes: [], settings: on }));
  assert.ok(unavailable.querySelector('[data-open-engines-view]'));
  assert.match(text(unavailable), /暂无可用订阅/);
});

test('规则按项目 / 全局 / 出厂分组，带来源、状态、置信度、命中与证据，可锁定与删除', () => {
  const el = view(overview({ rules: [
    rule(), rule({ id: 'g1', scope: 'global', source: 'user', status: 'pinned', summary: '<img src=x onerror=1>' }),
    rule({ id: 'seed-direct', scope: 'global', source: 'seed', hitCount: undefined, evidenceEpisodeIds: undefined }), rule({ id: 'x', status: 'deleted' }),
  ] }), { deletingRuleId: undefined });
  const sec = el.querySelector('[data-brain-sec="rules"]');
  assert.deepEqual([...sec.querySelectorAll('h4')].map(text), ['当前项目', '全局', '出厂先验']);
  assert.match(text(sec.querySelector('[data-brain-rule="rule_1"]')), /反思.*生效中.*置信度 72%.*命中 4 次.*证据 2 条/);
  assert.match(text(sec.querySelector('[data-brain-rule="seed-direct"]')), /出厂.*命中未统计.*证据 0 条/);
  assert.equal(sec.querySelector('[data-brain-rule="x"]'), null);
  assert.equal(sec.querySelector('img'), null);
  assert.deepEqual([text(at(sec, 'rule', 'rule_1')), at(sec, 'rule', 'rule_1').dataset.brainValue], ['锁定', 'pinned']);
  assert.deepEqual([text(at(sec, 'rule', 'g1')), at(sec, 'rule', 'g1').dataset.brainValue], ['取消锁定', 'active']);
  assert.ok(at(sec, 'rule-delete', 'rule_1'));

  const asking = view(overview({ rules: [rule()] }), { deletingRuleId: 'rule_1' });
  assert.deepEqual([text(at(asking, 'rule', 'rule_1')), at(asking, 'rule', 'rule_1').dataset.brainValue], ['确认删除', 'deleted']);
});

test('画像合并任务分行且不重复计入项目与全局；只有冷却中的项能解除冷却', () => {
  const stats = [
    stat({ sampleCount: 10 }),
    stat({ scope: 'project', sampleCount: 3, ewmaHitRate: 0.5, ewmaReliability: 1 }),
    stat({ scope: 'project', taskKind: 'debug', sampleCount: 1, ewmaHitRate: 0.8, ewmaReliability: 0.6, cooldownUntil: later }),
    stat({ engine: 'claude-code', model: 'haiku', accountId: undefined, cooldownUntil: '2020-01-01T00:00:00.000Z', ewmaHitRate: 0.5, ewmaLatencyMs: 0 }),
  ];
  const [codex, claude] = brainRouteProfiles(stats, NOW);
  assert.equal(codex.samples, 4);
  assert.equal(codex.hitRate, 0.8);
  assert.ok(Math.abs(codex.reliability - 0.9) < 1e-9);
  assert.equal(codex.coolingUntil, later);
  assert.equal(claude.hitRate, undefined);
  assert.equal(claude.coolingUntil, undefined);

  const sec = view(overview({ routeStats: stats })).querySelector('[data-brain-sec="routes"]');
  const rows = [...sec.querySelectorAll('tbody tr')];
  assert.deepEqual([...rows[0].querySelectorAll('td')].map(text), ['4', '80%', '90%', '1m 5s']);
  assert.deepEqual([...rows[1].querySelectorAll('td')].map(text), ['4', '—', '90%', '—']);
  assert.match(text(rows[0]), /开发号.*冷却至/);
  assert.equal(sec.querySelectorAll('[data-brain-act="cooldown"]').length, 1);
  assert.deepEqual([at(sec, 'cooldown').dataset.brainId, at(sec, 'cooldown').dataset.brainValue], ['codex', 'acc-1']);
});

test('策略版本显示回放 TP / FP 对比；未过门禁不给启用；运行记录写明触发、模型、Token 与增改汰', () => {
  const sec = view(overview({
    mutations: [mutation(), mutation({ id: 'm2', status: 'pending_review' }), mutation({ id: 'm3', status: 'rejected', replayReport: report({ passed: false, reasons: ['TP 召回率下降超过 2 个百分点'] }) }), mutation({ id: 'm4', status: 'canary', canarySamples: 4 })],
    dreamRuns: [run(), run({ id: 'd2', status: 'failed', error: '反思输出无效', inputTokens: undefined, outputTokens: undefined })],
  })).querySelector('[data-brain-sec="evolution"]');
  const acts = id => [...sec.querySelectorAll(`[data-brain-mutation="${id}"] button`)].map(b => b.dataset.brainValue);
  assert.match(text(sec.querySelector('[data-brain-mutation="mut_1"]')), /v3 .*已启用.*TP 召回 90% → 92%.*FP 误触发 40% → 20%.*效用 0\.31 → 0\.52/);
  assert.deepEqual(acts('mut_1'), ['rollback']);
  assert.deepEqual(acts('m2'), ['activate', 'reject']);
  assert.deepEqual(acts('m3'), []);
  assert.match(text(sec.querySelector('[data-brain-mutation="m3"]')), /TP 召回率下降超过/);
  assert.deepEqual(acts('m4'), ['activate', 'rollback']);
  assert.match(text(sec.querySelector('[data-brain-run="drm_1"]')), /手动触发.*已完成.*选用 Codex · gpt-mini · low.*1\.5K Token.*新增 2.*更新 1.*淘汰 3.*提炼 2 条规则/);
  assert.match(text(sec.querySelector('[data-brain-run="d2"]')), /失败.*Token 未上报.*反思输出无效/);
});

test('迁移与维护：导入展开、导出文本、行内二次确认重置；远端只读不给写入口', () => {
  const idle = view(overview());
  assert.ok(at(idle, 'export', 'brain') && at(idle, 'export', 'playbook') && at(idle, 'reset-ask'));
  assert.equal(at(idle, 'reset'), null);
  assert.equal(at(idle, 'import-text'), null);

  const open = view(overview(), { importOpen: true, resetConfirm: true, exported: { kind: 'playbook', text: '{"a":"</textarea>"}' } });
  assert.ok(at(open, 'import-text') && at(open, 'import'));
  assert.equal(open.querySelector('[data-brain-export] textarea').value, '{"a":"</textarea>"}');
  assert.deepEqual([...open.querySelectorAll('[data-brain-act="reset"]')].map(text), ['清空当前项目', '清空全部']);

  const remote = view(overview({ rules: [rule()], mutations: [mutation()], routeStats: [stat({ cooldownUntil: later })] }), { readOnly: true });
  assert.equal(remote.querySelector('[data-brain-sec="maintain"]'), null);
  assert.equal([...remote.querySelectorAll('button, input, select')].filter(b => !b.disabled).length, 0);
  assert.ok(view(undefined).querySelector('.cv-skeleton'));
  assert.ok(at(view(undefined, { loadError: '断开' }), 'reload'));
});

test('工作台原地切换两个视图；旧核心没有分段；主对话卡片没有反馈按钮，新代码不用系统弹窗', () => {
  const base = { collab: undefined, agents: [], parentRoundsCount: 0 };
  assert.match(collaborationTimelineWorkbenchHtml(base), /协作链路/);
  assert.doesNotMatch(collaborationTimelineWorkbenchHtml(base), /data-brain-act/);
  const timeline = dom(collaborationTimelineWorkbenchHtml({ ...base, brain: { brain: overview() } }));
  assert.equal(at(timeline, 'view', 'timeline').getAttribute('aria-pressed'), 'true');
  assert.ok(timeline.querySelector('[data-wb-tl-empty]'));
  const brain = dom(collaborationTimelineWorkbenchHtml({ ...base, view: 'brain', brain: { brain: overview() } }));
  assert.ok(brain.querySelector('[data-wb-collab-timeline] [data-wb-brain]'));
  assert.equal(brain.querySelector('[data-wb-tl-empty]'), null);

  const feed = delegationFeedCardsHtml([{ id: 'd1', targetAgentId: 'codex', targetEngine: 'codex', title: 't', mode: 'readonly', status: 'completed', changedFilesCount: 0, continuedFromRun: 0, parentRoundNumber: 1, chainId: 'c', chainSeq: 1, createdAt: later }], []);
  assert.doesNotMatch(feed, /data-brain-|👍|👎|点赞|点踩/);
  const source = readFileSync(new URL('../desktop/src/ui/collaboration-brain.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(|\bdocument\b/);
});

test('设置面板规则区按能力显示「协作认知 · Dream」，原有入口不变', () => {
  const panel = new CollaborationPanel('session', 'st');
  const policy = { enabled: true, version: 3, processEnabled: true };
  assert.doesNotMatch(panel.html(policy, []), /data-brain-act/);
  panel.brainEntry = true;
  const html = panel.html(policy, []);
  assert.match(html, /data-brain-act="open"><span>协作认知 · Dream/);
  assert.match(html, /data-cv-page="review"/);
});

test('就地更新按键匹配：保留焦点、未提交文本，删除一行不会把焦点串到下一行', () => {
  const { document } = new JSDOM('<div id="t"></div>').window;
  const target = document.getElementById('t');
  const rows = ids => ids.map(id => `<li data-patch-key="${id}"><button>${id}</button></li>`).join('');
  patchHtml(target, `<ul>${rows(['a', 'b', 'c'])}</ul><textarea></textarea><input value="1">`);
  target.querySelector('textarea').value = '草稿';
  const b = target.querySelectorAll('button')[1];
  b.focus();
  patchHtml(target, `<ul>${rows(['b', 'a', 'c'])}</ul><textarea></textarea><input value="2">`);
  assert.equal(document.activeElement, b);
  assert.equal(b.textContent, 'b');
  assert.equal(target.querySelector('textarea').value, '草稿');
  assert.equal(target.querySelector('input').value, '2');
  patchHtml(target, `<ul>${rows(['a', 'c'])}</ul>`);
  assert.deepEqual([...target.querySelectorAll('button')].map(x => x.textContent), ['a', 'c']);
  assert.equal(document.activeElement, document.body);
});

test('动作映射到核心接口：路径、方法与载荷；换模型同时改用最低强度', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const calls = [];
  let reply = {};
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push([init.method ?? 'GET', u.pathname.replace('/api/v1/collaboration/brain', '') + u.search, init.body ? JSON.parse(init.body) : undefined]);
    return Response.json(reply);
  };
  const client = new CoreClient('http://127.0.0.1:7420', 'tok');
  const send = (act, id = '', value = '') => brainRequest(client, { act, id, value }, { projectId: 'p1', routes: ROUTES });
  await client.collaborationBrain('p1');
  await send('toggle', 'dreamEnabled', 'true');
  await send('number', 'idleMinutes', '15');
  await send('route', '', '["codex","gpt-mini"]');
  await send('route', '', '["claude","haiku"]');
  await send('rule', 'a/b', 'pinned');
  await send('cooldown', 'codex', 'acc-1');
  reply = { mutation: { version: 3, status: 'rolled_back' } };
  assert.match((await send('mutation', 'mut_1', 'rollback')).status.text, /v3 已回滚/);
  reply = { run: { status: 'failed', error: '无可用模型' } };
  assert.deepEqual(await send('dream'), { status: { tone: 'error', text: '无可用模型' } });
  reply = { snapshot: { rules: [{}] } };
  assert.equal((await send('export', 'playbook')).exported.kind, 'playbook');
  reply = { importedRules: 2, skippedPinned: 1 };
  assert.match((await send('import', '', '{"kind":"x"}')).status.text, /已导入 2 条规则，保留 1 条/);
  await send('reset', 'project');
  await send('reset', 'all');
  await client.createCollaborationBrainRule({ scope: 'global', taskKinds: ['*'], actionKind: 'prompt_hint', actionPayload: {}, summary: 's' });
  assert.deepEqual(calls, [
    ['GET', '?projectId=p1', undefined],
    ['PATCH', '/settings', { dreamEnabled: true }],
    ['PATCH', '/settings', { idleMinutes: 15 }],
    ['PATCH', '/settings', { reflectorRouteMode: 'pinned', reflectorAgentId: 'codex', reflectorModel: 'gpt-mini', reflectorEffort: 'low' }],
    ['PATCH', '/settings', { reflectorRouteMode: 'pinned', reflectorAgentId: 'claude', reflectorModel: 'haiku', reflectorEffort: null }],
    ['PATCH', '/rules/a%2Fb', { status: 'pinned' }],
    ['POST', '/cooldowns/clear', { engine: 'codex', accountId: 'acc-1' }],
    ['POST', '/mutations/mut_1/rollback', {}],
    ['POST', '/dream', {}],
    ['GET', '/export?projectId=p1&playbookOnly=1', undefined],
    ['POST', '/import', { snapshot: { kind: 'x' }, projectId: 'p1' }],
    ['POST', '/reset', { scope: 'project', projectId: 'p1' }],
    ['POST', '/reset', { scope: 'all' }],
    ['POST', '/rules', { scope: 'global', taskKinds: ['*'], actionKind: 'prompt_hint', actionPayload: {}, summary: 's' }],
  ]);
  await assert.rejects(send('import', '', '{'), /不是有效的 JSON/);
  assert.equal(send('view', 'brain'), undefined);
});

test('驾驶舱接线：设置入口打开协作认知，锁定 / 删除确认 / 重置确认 / 导入草稿走通，操作后按项目重读', async t => {
  const page = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
  const w = page.window;
  const globals = {
    window: w, document: w.document, Node: w.Node, Element: w.Element, HTMLElement: w.HTMLElement, FormData: w.FormData, AbortController: w.AbortController,
    AbortSignal: w.AbortSignal, localStorage: w.localStorage, requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0), cancelAnimationFrame: id => clearTimeout(id), fetch: undefined,
  };
  const originals = new Map(Object.keys(globals).map(k => [k, globalThis[k]]));
  Object.assign(globalThis, globals);
  for (const name of ['confirm', 'alert', 'prompt']) w[name] = () => { throw new Error(`不应调用 ${name}`); };

  const calls = [];
  let rules = [rule(), rule({ id: 'rule_2', summary: '另一条' })];
  const policy = { enabled: true, version: 3, revision: 1, processEnabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 };
  const snapshot = {
    available: true, defaultProjectId: 'p1',
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/repo', pathExists: true, isGitRepo: true }],
    agents: [{ id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', projectIds: ['p1'], models: [] }],
    items: [{
      workItem: { id: 'wi', projectId: 'p1', template: 'session', title: '会话', goal: 'g', status: 'in_progress', requestedAgents: { develop: 'codex' }, workspaceMode: 'local', createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' },
      stage: { id: 'st', workItemId: 'wi', kind: 'develop', status: 'claimed', attempts: 1, agentId: 'codex', updatedAt: '2026-12-26T00:00:00Z' },
      session: { state: 'review', permissionMode: 'auto', rounds: [], pendingInputs: [], approvals: [], collaboration: { policy, activeChainUsed: 0, activeChainLimit: 6, waitingForDelegations: false, autoResumePaused: false, envReady: true, delegations: [] } },
    }],
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const path = u.pathname;
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (path.startsWith('/api/v1/collaboration/brain')) calls.push([method, path.slice('/api/v1/collaboration/brain'.length) + u.search, body]);
    if (path === '/api/v1/health') return Response.json({ ok: true, capabilities: { collaborationV2: true, collaborationV3: true, collaborationV5: true, collaborationDefaults: true } });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/collaboration/routes') return Response.json({ routes: ROUTES });
    if (path === '/api/v1/collaboration/brain') return Response.json({ brain: overview({ rules }) });
    const id = /\/brain\/rules\/(.+)$/.exec(path)?.[1];
    if (id) { rules = rules.map(r => r.id === id ? { ...r, status: body.status } : r); return Response.json({ rule: rules.find(r => r.id === id) }); }
    if (path.endsWith('/brain/import')) return Response.json({ error: '[{"code":"invalid"}]' }, { status: 400 });
    if (path === '/api/v1/events') {
      return new Response(new ReadableStream({ start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({});
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = w.document.getElementById('root');
  const app = new CockpitApp(new CoreClient('http://127.0.0.1:7420', 'tok'), root, () => {}, () => {}, snapshot);
  t.after(() => {
    app.stop();
    for (const [k, v] of originals) globalThis[k] = v;
    w.close();
  });
  const flush = () => new Promise(r => setTimeout(r, 60));
  await app.start();
  await flush();
  root.querySelector('[data-session="wi"]').click();
  await flush();

  root.querySelector('[data-collab-control="session"] [data-cv-open="root"]').click();
  await flush();
  at(root, 'open').click();
  await flush();
  assert.equal(root.querySelector('.cv-popover'), null, '打开后收起设置气泡');
  assert.equal(at(root, 'view', 'brain').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(calls.at(-1), ['GET', '?projectId=p1', undefined]);
  const reads = calls.length;
  await flush();
  assert.equal(calls.length, reads, '停留在页面上不轮询');

  at(root, 'import-toggle').click();
  at(root, 'import-text').value = '{"schemaVersion":1}';
  at(root, 'rule', 'rule_2').click();
  await flush();
  assert.deepEqual(calls.at(-2), ['PATCH', '/rules/rule_2', { status: 'pinned' }]);
  assert.equal(at(root, 'rule', 'rule_2').textContent, '取消锁定');
  assert.equal(at(root, 'import-text').value, '{"schemaVersion":1}', '其他操作不清掉导入草稿');
  at(root, 'import').click();
  await flush();
  assert.match(root.querySelector('[data-brain-status]').textContent, /快照内容不符合/);
  assert.equal(at(root, 'import-text').value, '{"schemaVersion":1}', '导入失败保留文本');

  const before = calls.length;
  at(root, 'rule-delete', 'rule_1').click();
  assert.equal(calls.length, before, '第一次点删除只询问');
  at(root, 'rule', 'rule_1').click();
  await flush();
  assert.equal(root.querySelector('[data-brain-rule="rule_1"]'), null);

  at(root, 'reset-ask').click();
  assert.equal(calls.some(c => c[1] === '/reset'), false);
  root.querySelector('[data-brain-act="reset"][data-brain-id="project"]').click();
  await flush();
  assert.deepEqual(calls.find(c => c[1] === '/reset'), ['POST', '/reset', { scope: 'project', projectId: 'p1' }]);
  assert.equal(root.querySelector('[data-brain-reset-confirm]'), null);

  at(root, 'view', 'timeline').click();
  await flush();
  assert.equal(root.querySelector('[data-wb-brain]'), null);
  assert.ok(root.querySelector('[data-wb-tl-empty]'));
  assert.equal(root.querySelector('[data-session-log] [data-brain-act]'), null, '主对话流没有任何协作认知控件');
});
