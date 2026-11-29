import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fromSnapshot } from '../desktop/src/board.ts';
import { mergeReady, toDecisions } from '../desktop/src/decisions.ts';
import { awaySummary, withAdviceOrder, duration, laneEntry, laneOf, lanes, LANE_LIMIT, mergeInOrder, orderGroups, SERIF_TEXT, startOfToday, topCounts, waitingCount } from '../desktop/src/lobby.ts';
import { ordersHtml, progressHtml, topBar } from '../desktop/src/ui/lobby.ts';

const NOW = Date.parse('2026-11-12T10:00:00.000Z');
const ago = minutes => new Date(NOW - minutes * 60_000).toISOString();
const stage = (over = {}) => ({ id: 's1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'blocked', attempts: 0, updatedAt: ago(10), ...over });
const item = (over = {}) => ({ id: 'w1', projectId: 'p', template: 'development', title: '任务', goal: 'g', status: 'pending', createdAt: ago(600), updatedAt: ago(10), stages: [], ...over });
const board = items => fromSnapshot({ seq: 1, workItems: items });
const helpers = { callsign: id => id.toUpperCase(), projectName: id => `项目${id}` };
const noReviews = { plans: [], suggestions: [] };
const gate = (over = {}) => ({ kind: 'gate', id: 'g1', workItemId: 'w1', workItemTitle: '任务', title: '合并审批：PR #1', body: '', actions: ['approve'], createdAt: ago(60), gate: 'merge', ready: true, ...over });

test('lanes: core stage keys map onto the six lobby rows', () => {
  const at = (stageKey, status = 'running') => laneOf(item({ status, stages: [stage({ stageKey, status: 'claimed' })] }));
  assert.deepEqual(['classify', 'product', 'develop', 'deliver', 'ci', 'test', 'report', 'merge', 'release'].map(key => at(key)),
    ['plan', 'plan', 'develop', 'deliver', 'deliver', 'test', 'test', 'approve', 'approve']);
  assert.equal(at('merge', 'completed'), 'done', 'a completed item sits in 完成 whatever its last stage');
  assert.equal(laneOf(item({ stages: [] })), 'plan', 'an item without stages yet is still being classified');
  // 已完成的阶段之后的第一个未完成阶段才是当前位置
  assert.equal(laneOf(item({ status: 'running', stages: [stage({ stageKey: 'develop', status: 'completed' }), stage({ id: 's2', seq: 1, stageKey: 'test', status: 'ready' })] })), 'test');
});

test('lane entries: waiting for you is red with how long, running names who and since when, the core runs merges', () => {
  const waiting = item({ status: 'needs_attention', stages: [stage({ stageKey: 'merge', status: 'needs_attention' })] });
  assert.deepEqual(laneEntry(waiting, [gate({ createdAt: ago(3 * 1440 + 18 * 60) })], NOW), { item: waiting, tone: 'stop', text: '已等 3 天 18 时', stopped: false });
  const running = item({ status: 'running', stages: [stage({ status: 'claimed', agentId: 'coder', updatedAt: ago(65) })] });
  assert.equal(laneEntry(running, [], NOW).text, 'coder · 研发 已 1 时 5 分');
  assert.equal(laneEntry(running, [], NOW).tone, 'run');
  const merging = item({ status: 'running', stages: [stage({ stageKey: 'merge', status: 'claimed' })] });
  assert.equal(laneEntry(merging, [], NOW).text, '核心 · 合并中');
  // 执行受阻：没有待决定事项也算等你处理，从受阻阶段转为待人处理的时刻算起
  const blocked = item({ status: 'needs_attention', stages: [stage({ status: 'needs_attention', updatedAt: ago(30) })] });
  assert.deepEqual([laneEntry(blocked, [], NOW).tone, laneEntry(blocked, [], NOW).text], ['stop', '已等 30 分']);
  const stopped = item({ status: 'failed', stoppedAt: ago(5), stages: [stage({ status: 'failed' })] });
  assert.deepEqual([laneEntry(stopped, [], NOW).tone, laneEntry(stopped, [], NOW).text, laneEntry(stopped, [], NOW).stopped], ['done', '已停止', true]);
  assert.equal(laneEntry(item({ stages: [stage({ status: 'ready', waitingReason: '等待指定 Agent codex 空闲' })] }), [], NOW).text, '等待指定 Agent codex 空闲');
});

test('lanes: archived and old finished items drop out, waiting items lead, long rows fold into 还有 N 个', () => {
  const items = [
    item({ id: 'old', status: 'completed', updatedAt: ago(8 * 1440) }),
    item({ id: 'recent', status: 'completed', updatedAt: ago(60) }),
    item({ id: 'archived', status: 'completed', updatedAt: ago(5), archivedAt: ago(5) }),
    item({ id: 'run', status: 'running', stages: [stage({ workItemId: 'run', status: 'claimed', agentId: 'coder' })] }),
    item({ id: 'late', status: 'needs_attention', stages: [stage({ workItemId: 'late', status: 'needs_attention', updatedAt: ago(5) })] }),
    item({ id: 'early', status: 'needs_attention', stages: [stage({ workItemId: 'early', status: 'needs_attention', updatedAt: ago(500) })] }),
    item({ id: 'other', projectId: 'q', status: 'running', stages: [stage({ workItemId: 'other', status: 'claimed' })] }),
  ];
  const rows = lanes(board(items), [], NOW);
  assert.deepEqual(rows.map(row => row.label), ['方案', '研发', '交付 · CI', '测试', '审批', '完成']);
  assert.deepEqual(rows.find(row => row.key === 'done').entries.map(entry => entry.item.id), ['recent']);
  assert.deepEqual(rows.find(row => row.key === 'develop').entries.map(entry => entry.item.id), ['early', 'late', 'run', 'other']);
  assert.deepEqual(lanes(board(items), [], NOW, 'q').find(row => row.key === 'develop').entries.map(entry => entry.item.id), ['other']);
  const crowd = Array.from({ length: LANE_LIMIT + 3 }, (_, i) => item({ id: `c${i}`, status: 'running', stages: [stage({ workItemId: `c${i}`, status: 'claimed' })] }));
  const develop = lanes(board(crowd), [], NOW).find(row => row.key === 'develop');
  assert.equal(develop.entries.length, LANE_LIMIT);
  assert.equal(develop.more, 3);
});

test('duration and today: two units at most; today starts at local midnight', () => {
  assert.equal(duration(ago(0.5), NOW), '刚刚');
  assert.equal(duration(ago(12), NOW), '12 分');
  assert.equal(duration(ago(120), NOW), '2 时');
  assert.equal(duration(ago(1440 + 30), NOW), '1 天');
  assert.equal(duration(ago(2 * 1440 + 22 * 60 + 59), NOW), '2 天 22 时');
  const now = new Date(2026, 10, 12, 9, 30);
  assert.equal(startOfToday(now), new Date(2026, 10, 12).toISOString());
  const counts = topCounts(board([
    item({ id: 'a', status: 'running' }),
    item({ id: 'b', status: 'completed', updatedAt: new Date(2026, 10, 12, 8).toISOString() }),
    item({ id: 'c', status: 'completed', updatedAt: new Date(2026, 10, 11, 23).toISOString() }),
  ]), now);
  assert.deepEqual(counts, { running: 1, doneToday: 1 });
});

test('merge gates are ready only with green CI, a completed test stage and no rejected merge', () => {
  const merge = (evidence, kind = 'merge') => ({ id: 'g', projectId: 'p', workItemId: 'w', stageId: 's', gate: kind, subject: {}, evidence, status: 'pending', createdAt: ago(1) });
  assert.equal(mergeReady(merge({ ci: { state: 'success' }, test: { status: 'completed' } })), true);
  assert.equal(mergeReady(merge({ ci: { state: 'none' }, test: { status: 'completed' } })), false);
  assert.equal(mergeReady(merge({ ci: { state: 'success' }, test: null })), false);
  assert.equal(mergeReady(merge({ ci: { state: 'success' }, test: { status: 'completed' }, mergeError: '冲突' })), false);
  assert.equal(mergeReady(merge({ ci: { state: 'success' }, test: { status: 'completed' } }, 'release')), false);
  const pending = { clarifications: [], escalations: [], candidates: [], intakes: [],
    gates: [merge({ ci: { state: 'success' }, test: { status: 'completed' }, mergeError: '有冲突' })] };
  const [decision] = toDecisions(pending, board([]));
  assert.deepEqual([decision.gate, decision.ready, decision.mergeError], ['merge', false, '有冲突']);
});

test('waiting orders: like decisions merge into one row with the oldest wait and a single primary action', () => {
  const items = ['w1', 'w2', 'w3', 'w4', 'w5'].map(id => item({ id, status: 'needs_attention' }));
  const decisions = [
    gate({ id: 'g2', workItemId: 'w2', createdAt: ago(30) }),
    gate({ id: 'g1', workItemId: 'w1', createdAt: ago(90) }),
    gate({ id: 'g3', workItemId: 'w3', ready: false, mergeError: '合并冲突' }),
    gate({ id: 'g4', workItemId: 'w4', gate: 'release', ready: false }),
    { kind: 'clarification', id: 'c1', workItemId: 'w5', workItemTitle: '任务', title: '待澄清', questions: ['甲？', '乙？', '丙？'], options: [], createdAt: ago(20) },
    { kind: 'candidate', id: 'k1', projectId: 'p', title: '建议区：o/r#1 加缓存（评分 60）', body: '未自动准入：分数不够', url: 'u', score: 60, createdAt: ago(10) },
  ];
  const reviews = { plans: [{ id: 'plan', projectId: 'p', version: 2, status: 'pending', tasks: [{ title: '甲' }, { title: '乙' }], createdAt: ago(5) }], suggestions: [] };
  const groups = orderGroups(decisions, board(items), reviews, helpers);
  assert.deepEqual(groups.map(group => [group.key, group.title]), [
    ['merge-ready', '2 个 PR 可以合并'], ['merge', '1 个合并等你审'], ['release', '1 个发布等你批准'],
    ['plan', '1 份方案等你审'], ['clarification', '3 个问题等你回答'], ['candidate', '建议区 1 条'],
  ]);
  const ready = groups[0];
  assert.deepEqual(ready.entries.map(entry => entry.gateId), ['g1', 'g2'], 'the longest wait goes first');
  assert.equal(ready.oldest, ago(90));
  assert.deepEqual(ready.primary, { label: '合并这 2 个', action: 'merge' });
  assert.equal(groups[1].entries[0].note, '上次合并被拒：合并冲突');
  assert.equal(groups[1].primary, undefined, 'merges that are not green are looked at one by one');
  assert.equal(groups[3].entries[0].open, 'project:p', 'project plans open the project conversation');
  assert.equal(groups.at(-1).low, true);
  assert.equal(groups.at(-1).entries[0].open, 'decision:candidate:k1');
  assert.equal(waitingCount(groups), 6, 'low-priority rows are not counted as waiting');
});

test('merging a group approves in order and keeps going after one is rejected', async () => {
  const calls = [];
  const seen = [];
  const results = await mergeInOrder(['a', 'b', 'c'], async id => {
    calls.push(id);
    if (id === 'b') throw new Error('头提交已变化，审批作废');
  }, result => seen.push(result.gateId));
  assert.deepEqual(calls, ['a', 'b', 'c']);
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.deepEqual(results, [{ gateId: 'a', ok: true }, { gateId: 'b', ok: false, error: '头提交已变化，审批作废' }, { gateId: 'c', ok: true }]);
});

test('lobby HTML: red goes only to waiting items and decision buttons; results show per item', () => {
  const items = [item({ id: 'w1', status: 'needs_attention' }), item({ id: 'w2', status: 'running', stages: [stage({ workItemId: 'w2', status: 'claimed', agentId: 'coder' })] })];
  const decisions = [gate({ id: 'g1', workItemId: 'w1' })];
  const groups = orderGroups(decisions, board(items), noReviews, helpers);
  const html = ordersHtml(groups, new Set(), { key: 'merge-ready', running: false, results: new Map([['g1', { gateId: 'g1', ok: false, error: '头提交已变化' }]]), labels: new Map([['g1', 'W1']]) }, undefined, 1, NOW);
  assert.match(html, /data-merge-all="merge-ready"/);
  assert.match(html, /class="btn-grease"/);
  assert.match(html, /没有批准：头提交已变化/, 'a finished batch keeps its group open with per-item results');
  assert.match(ordersHtml([], new Set(), undefined, undefined, 2, NOW), /没有等你处理的事。2 个任务正在推进/);
  const progress = progressHtml(lanes(board(items), decisions, NOW), [{ id: 'p', name: '甲' }]);
  assert.match(progress, /train tone-stop[^"]*" data-task="w1"/);
  assert.match(progress, /train tone-run[^"]*" data-task="w2"/);
  assert.match(progress, /coder · 研发 已 10 分/);
  const top = topBar({ now: new Date(NOW), running: 1, waiting: 3, doneToday: 0, connection: { kind: 'live', text: '核心已连接', title: '' }, inSettings: false, theme: 'dark' });
  assert.match(top, /data-scroll-orders/);
  assert.match(top, /今日花费 <b class="n">—<\/b>/, 'spend shows a dash until usage arrives');
  assert.match(top, /data-theme-pick="dark" aria-pressed="true"/);
});

test('bundled Geist fonts and OFL licenses exist with CSP-safe local URLs only', () => {
  const css = readFileSync('desktop/src/styles.css', 'utf8');
  const urls = [...css.matchAll(/url\("\.\/(fonts\/[^"]+)"\)/g)].map(match => match[1]);
  assert.deepEqual(urls.sort(), [
    'fonts/geist-400.woff2',
    'fonts/geist-500.woff2',
    'fonts/geist-600.woff2',
    'fonts/geist-700.woff2',
    'fonts/geist-mono-400.woff2',
    'fonts/geist-mono-500.woff2',
  ]);
  for (const url of urls) assert.ok(existsSync(`desktop/src/${url}`), url);
  assert.ok(existsSync('desktop/src/fonts/OFL-Geist.txt'), 'OFL-Geist.txt');
  assert.ok(existsSync('desktop/src/fonts/OFL-GeistMono.txt'), 'OFL-GeistMono.txt');
  assert.ok(!/fonts\.googleapis|fonts\.gstatic/.test(css), 'no external font source (CSP only allows self)');
  assert.ok(!/Barlow Semi Condensed|Noto Serif SC/.test(css), 'legacy Barlow/Noto Serif declarations should be removed');
});

test('while you were away: what finished, what now waits for you, failures and escalations, all from the board', () => {
  const since = ago(120);
  const items = [
    item({ id: 'done1', title: '加 /echo', status: 'completed', updatedAt: ago(30) }),
    item({ id: 'old', title: '旧的', status: 'completed', updatedAt: ago(500) }),
    item({ id: 'bad', title: '迁移', status: 'failed', updatedAt: ago(20) }),
    item({ id: 'stopped', title: '停掉的', status: 'failed', stoppedAt: ago(10), updatedAt: ago(10) }),
    item({ id: 'w1', status: 'needs_attention' }),
  ];
  const decisions = [
    gate({ id: 'g1', workItemId: 'w1', createdAt: ago(60) }),
    { kind: 'escalation', id: 'e1', workItemId: 'w1', workItemTitle: '任务', title: '越界', body: '', loopback: false, createdAt: ago(40) },
    gate({ id: 'g0', workItemId: 'w1', createdAt: ago(300) }),
    { kind: 'candidate', id: 'k', projectId: 'p', title: '建议区', body: '', url: 'u', score: 50, createdAt: ago(5) },
  ];
  const plans = [{ id: 'plan', projectId: 'p', version: 1, status: 'pending', tasks: [], createdAt: ago(50) }];
  assert.deepEqual(awaySummary(board(items), decisions, { plans }, since, id => id.toUpperCase()), [
    '完成了 1 个任务：DONE1「加 /echo」。',
    '新出现 3 件等你处理的事（合并 1、方案 1、越界 1）。',
    '1 个任务失败：BAD「迁移」。',
  ]);
  assert.deepEqual(awaySummary(board([item({ id: 'x', status: 'completed', updatedAt: ago(5) })]), [], { plans: [] }, since, id => id),
    ['完成了 1 个任务：x「任务」。', '没有新的等你处理的事。', '没有失败的任务，没有越界请求。']);
  assert.deepEqual(awaySummary(board(items), [], { plans: [] }, ago(1), id => id), [], 'nothing happened: no block');
});

test('总管 advice: replaces the fixed line, orders a merge group while fresh, and says when it is stale or failed', () => {
  const items = ['w1', 'w2', 'w3'].map(id => item({ id, status: 'needs_attention' }));
  const decisions = [gate({ id: 'g1', workItemId: 'w1', createdAt: ago(90) }), gate({ id: 'g2', workItemId: 'w2', createdAt: ago(60) }), gate({ id: 'g3', workItemId: 'w3', createdAt: ago(30) })];
  const [group] = orderGroups(decisions, board(items), noReviews, helpers);
  const fresh = { group: 'merge-ready', objects: [], status: 'done', fresh: true, text: '都只改 README，先合 W3', basis: ['W3 最小'], order: ['g3', 'g1'], updatedAt: ago(1) };
  assert.deepEqual(withAdviceOrder(group, fresh).entries.map(e => e.gateId), ['g3', 'g1', 'g2'], 'advised order first, the rest keep waiting order');
  assert.deepEqual(withAdviceOrder(group, { ...fresh, fresh: false }).entries.map(e => e.gateId), ['g1', 'g2', 'g3'], 'stale advice does not reorder');
  const html = ordersHtml([withAdviceOrder(group, fresh)], new Set(['merge-ready']), undefined, undefined, 0, NOW, undefined, new Map([['merge-ready', fresh]]));
  assert.match(html, /总管：都只改 README，先合 W3/);
  assert.doesNotMatch(html, /CI 与测试都已通过；按等待时间/, 'the advice replaces the fixed explanation');
  assert.match(html, /advice-basis"><li>W3 最小/);
  assert.match(ordersHtml([group], new Set(), undefined, undefined, 0, NOW, undefined, new Map([['merge-ready', { ...fresh, fresh: false }]])), /总管还没看过最新版本/);
  assert.match(ordersHtml([group], new Set(), undefined, undefined, 0, NOW, undefined, new Map([['merge-ready', { group: 'merge-ready', objects: [], status: 'failed', fresh: false, error: '上游 503', updatedAt: ago(1) }]])), /总管的建议没写成：上游 503.*data-advice-retry="merge-ready"/);
  assert.match(ordersHtml([group], new Set(), undefined, undefined, 0, NOW, undefined, new Map([['merge-ready', { group: 'merge-ready', objects: [], status: 'processing', fresh: false, updatedAt: ago(1) }]])), /总管正在看…/);
});

test('approval rules: the table shows which categories can be delegated per project, scheduled actions can be revoked, and the timeline names the rule', async () => {
  const { rulesHtml, pendingPolicyHtml } = await import('../desktop/src/ui/lobby.ts');
  const { buildTimeline } = await import('../desktop/src/timeline.ts');
  const catalog = [
    { category: '发布', locked: true, condition: '影响线上' },
    { category: '合并：低风险改动', rule: 'merge-low-risk', condition: 'CI 与测试通过、改动不超过 200 行' },
    { category: '方案审核', condition: '始终由你批准' },
  ];
  const action = { id: 'p1', projectId: 'p', workItemId: 'w1', rule: 'merge-low-risk', objectKey: 'gate:g:v', action: 'approve-gate', targetId: 'g',
    conditions: ['CI 通过', '改动 37 行（2 个文件），不超过 200 行'], evidence: {}, status: 'scheduled', executeAt: new Date(NOW + 3 * 60_000).toISOString(), createdAt: ago(2) };
  const data = { catalog, policies: [{ projectId: 'p', rule: 'merge-low-risk', enabled: true }, { projectId: 'q', rule: 'merge-low-risk', enabled: false }], actions: [action] };
  const html = rulesHtml(data, [{ id: 'p', name: '甲' }, { id: 'q', name: '乙' }], id => id.toUpperCase(), NOW);
  assert.match(html, /锁定 · 你批准/);
  assert.match(html, /data-policy-toggle="p:merge-low-risk" checked><span>总管代办/);
  assert.match(html, /data-policy-toggle="q:merge-low-risk"><span>你批准/);
  assert.match(html, /准备代办 · 3 分钟后执行/);
  assert.match(html, /data-policy-revoke="p1"/);
  const strip = pendingPolicyHtml([action, { ...action, id: 'p2', status: 'done' }], id => id.toUpperCase(), NOW);
  assert.match(strip, /总管准备按审批规则代办 1 件/);
  assert.match(strip, /批准合并 · 规则「低风险合并」/);
  assert.match(strip, /改动 37 行/);
  assert.equal(pendingPolicyHtml([{ ...action, status: 'revoked' }], id => id, NOW), '');
  const T0 = '2026-11-13T10:00:00.000Z';
  const events = [
    { seq: 1, createdAt: T0, type: 'policy_action.updated', payload: { action } },
    { seq: 2, createdAt: T0, type: 'gate.updated', payload: { gate: { id: 'g', gate: 'merge', status: 'pending', workItemId: 'w1' } } },
    { seq: 3, createdAt: T0, type: 'gate.updated', payload: { gate: { id: 'g', gate: 'merge', status: 'approved', decidedBy: 'policy:merge-low-risk', decisionNote: '按审批规则代办：CI 通过', workItemId: 'w1' } } },
    { seq: 4, createdAt: T0, type: 'policy_action.updated', payload: { action: { ...action, id: 'p3', status: 'skipped', reason: '头提交已变化' } } },
  ];
  assert.deepEqual(buildTimeline(events).map(e => [e.actor, e.text]), [
    ['总管', '按规则「低风险合并」准备代办：批准合并（到期前可撤销）'],
    ['核心', '等待合并审批'],
    ['总管（规则：低风险合并）', '批准了合并审批'],
    ['总管', '规则「低风险合并」没有代办：头提交已变化'],
  ]);
});

test('按建议批准: only the plans the fresh advice lists, in its order; stale advice keeps one-by-one', async () => {
  const { withPlanApproval, batchId } = await import('../desktop/src/lobby.ts');
  const items = [item({ id: 'w1', status: 'needs_attention' })];
  const decisions = [gate({ id: 'pg', workItemId: 'w1', gate: 'plan', ready: false, title: '方案审核：第 1 版' })];
  const reviews = { plans: [{ id: 'pp', projectId: 'p', version: 3, status: 'pending', tasks: [{ title: 'A' }], createdAt: ago(10) }], suggestions: [] };
  const [plans] = orderGroups(decisions, board(items), reviews, helpers);
  assert.deepEqual(plans.entries.map(batchId), ['pg', 'pp']);
  assert.deepEqual(plans.entries[1].plan, { projectId: 'p', id: 'pp', version: 3 });
  const advised = withPlanApproval(plans, { fresh: true, approve: ['pp', 'unknown'] });
  assert.deepEqual([advised.primary, advised.approve], [{ label: '按建议批准 1 份', action: 'approve-plans' }, ['pp']]);
  assert.equal(withPlanApproval(plans, { fresh: false, approve: ['pp'] }).primary, undefined);
  assert.equal(withPlanApproval(plans, { fresh: true, approve: [] }).primary, undefined);
  assert.match(ordersHtml([advised], new Set(), undefined, undefined, 0, NOW), /data-merge-all="plan">按建议批准 1 份/);
});
