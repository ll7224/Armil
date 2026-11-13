import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph, GAP_MS, GRAPH, laneOfStage, mergeProgress, timeScale, trainTone } from '../desktop/src/progress.ts';
import { progressGraph } from '../desktop/src/ui/progress-graph.ts';

const NOW = Date.parse('2026-11-12T10:00:00.000Z');
const h = hours => new Date(NOW - hours * 3_600_000).toISOString();
const seg = (stageKey, state, from, to, extra = {}) => ({ stageKey, state, attempt: 1, startedAt: h(from), endedAt: to === null ? null : h(to), ...extra });
const item = (id, segments, over = {}) => ({ id, projectId: 'p', title: `任务${id}`, status: 'running', createdAt: h(100), updatedAt: h(1), incomplete: false, segments, ...over });
const snapshot = (items, relations = []) => ({ since: h(7 * 24), now: new Date(NOW).toISOString(), items, relations });

test('stage keys map to the lobby rows', () => {
  assert.deepEqual(['classify', 'product', 'develop', 'deliver', 'ci', 'test', 'report', 'merge', 'release', 'done', 'odd'].map(laneOfStage),
    ['plan', 'plan', 'develop', 'deliver', 'deliver', 'test', 'test', 'approve', 'approve', 'done', 'plan']);
});

test('time scale squeezes spans with no change longer than six hours and keeps the order of every moment', () => {
  const start = NOW - 48 * 3_600_000;
  const changes = [start + 1 * 3_600_000, start + 2 * 3_600_000, start + 40 * 3_600_000];
  const { x, gaps } = timeScale(start, NOW, changes, 100, 700);
  assert.equal(gaps.length, 2, 'the 38 h quiet stretch and the final 8 h are both squeezed');
  assert.ok(gaps.every(gap => gap.to - gap.from > GAP_MS));
  assert.ok(Math.abs(gaps[0].x1 - gaps[0].x0 - GRAPH.gap) < 0.01);
  assert.equal(x(start), 100);
  assert.ok(Math.abs(x(NOW) - 700) < 0.01);
  // 时刻顺序不变，只改宽度
  const samples = [start, ...changes, NOW - 1, NOW].map(x);
  assert.deepEqual([...samples].sort((a, b) => a - b), samples);
  // 两小时的活动区比 38 小时的空白宽
  assert.ok(x(changes[1]) - x(changes[0]) > gaps[0].x1 - gaps[0].x0);
});

test('graph: rework goes back up to 研发, waiting and running get their own marks, labels follow the current state', () => {
  const rework = item('a', [
    seg('develop', 'running', 30, 20, { agentId: 'coder' }),
    seg('ci', 'running', 20, 18, { returned: 'CI 失败' }),
    seg('develop', 'running', 18, null, { agentId: 'coder', attempt: 2 }),
  ]);
  const waiting = item('b', [seg('develop', 'running', 30, 25, { agentId: 'coder' }), seg('merge', 'waiting', 25, null)], { status: 'needs_attention' });
  const model = buildGraph(snapshot([rework, waiting]), NOW);
  const band = key => model.lanes.find(lane => lane.key === key);
  const a = model.trains.find(t => t.item.id === 'a');
  const ys = [...a.d.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map(m => Number(m[1]));
  assert.ok(ys.some(y => y > band('deliver').y0 && y < band('deliver').y1), 'the line reaches 交付 · CI');
  assert.ok(a.end.y > band('develop').y0 && a.end.y < band('develop').y1, 'and comes back up to 研发');
  assert.equal(a.text, 'coder · 研发 已 18 时');
  assert.deepEqual(a.marks.map(m => m.tone), ['run', 'run', 'run']);
  const b = model.trains.find(t => t.item.id === 'b');
  assert.equal(b.tone, 'stop');
  assert.equal(b.text, '已等 1 天 1 时');
  assert.deepEqual(b.marks.map(m => m.tone), ['run', 'stop']);
  assert.ok(Math.abs(b.end.x - model.nowX) < 0.01, 'an open segment runs to now');
  // 两个任务在研发里时间重叠，各占一条道
  const developYs = model.trains.map(t => [...t.d.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map(m => Number(m[1])).find(y => y > band('develop').y0 && y < band('develop').y1));
  assert.notEqual(developYs[0], developYs[1]);
});

test('graph: finished, stopped and archived items; rows keep at most eight current items', () => {
  const done = item('d', [seg('test', 'running', 50, 40), seg('done', 'done', 40, 40)], { status: 'completed' });
  const stopped = item('s', [seg('develop', 'waiting', 30, 20)], { status: 'failed', stoppedAt: h(20) });
  const archived = item('x', [seg('develop', 'running', 5, null)], { archivedAt: h(1) });
  const crowd = Array.from({ length: 11 }, (_, i) => item(`w${i}`, [seg('merge', 'waiting', 20 - i, null)], { status: 'needs_attention' }));
  const model = buildGraph(snapshot([done, stopped, archived, ...crowd]), NOW);
  assert.equal(model.trains.some(t => t.item.id === 'x'), false, 'archived items are not drawn');
  assert.deepEqual(trainTone(done, NOW), { tone: 'done', text: '已完成', stopped: false });
  const s = model.trains.find(t => t.item.id === 's');
  assert.deepEqual([s.tone, s.text, s.stopped, s.marks.length], ['done', '已停止', true, 0], 'a stopped item is grey with a cross, no red');
  assert.equal(model.lanes.find(lane => lane.key === 'approve').more, 3);
  assert.deepEqual(model.trains.filter(t => t.item.id.startsWith('w')).map(t => t.item.id), ['w0', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7'], 'the longest waits are kept');
  assert.equal(buildGraph(snapshot([done, stopped]), NOW, 'other').trains.length, 0, 'filtered by project');
});

test('graph: relations connect the source end to the target start; HTML marks pruned history and stays escaped', () => {
  const source = item('src', [seg('develop', 'running', 20, 10), seg('done', 'done', 10, 10)], { status: 'completed' });
  const target = item('dst', [seg('develop', 'running', 9, null, { agentId: 'coder' })], { title: '<b>目标</b>', incomplete: true });
  const model = buildGraph(snapshot([source, target], [{ id: 'r', kind: 'depends_on', sourceWorkItemId: 'src', targetWorkItemId: 'dst', status: 'active' }]), NOW);
  const from = model.trains.find(t => t.item.id === 'src').end;
  const to = model.trains.find(t => t.item.id === 'dst').start;
  assert.deepEqual(model.relations, [{ kind: 'depends_on', d: `M${from.x} ${from.y}L${to.x} ${to.y}` }]);
  assert.equal(model.incomplete, true);
  const html = progressGraph(model);
  assert.match(html, /class="train tone-run" data-task="dst" tabindex="0" role="button"/);
  assert.match(html, /较早的记录已清理/);
  assert.match(html, /&lt;b&gt;目标&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>目标/);
  assert.match(html, /class="relay"/);
});

test('incremental updates replace one item and its relations, and drop it once archived', () => {
  const base = snapshot([item('a', [seg('develop', 'running', 5, null)]), item('b', [seg('test', 'running', 5, null)])],
    [{ id: 'r1', kind: 'context', sourceWorkItemId: 'a', targetWorkItemId: 'b', status: 'active' }]);
  const moved = { ...snapshot([item('a', [seg('develop', 'running', 5, 1), seg('deliver', 'running', 1, null)])]), now: h(0), relations: [] };
  const next = mergeProgress(base, moved, 'a');
  assert.deepEqual(next.items.map(i => [i.id, i.segments.at(-1).stageKey]).sort(), [['a', 'deliver'], ['b', 'test']]);
  assert.deepEqual(next.relations, [], 'the relation the update no longer reports is gone');
  const archived = mergeProgress(next, snapshot([item('a', [seg('done', 'done', 0, 0)], { status: 'completed', archivedAt: h(0) })]), 'a');
  assert.deepEqual(archived.items.map(i => i.id), ['b']);
  const added = mergeProgress(base, snapshot([item('c', [seg('classify', 'queued', 0, null)])]), 'c');
  assert.equal(added.items.length, 3);
});

test('a task that just left a waiting stage gets one departure stroke; narrow screens get stage-first labels', () => {
  const sec = s => new Date(NOW - s * 1000).toISOString();
  const seg2 = (stageKey, state, from, to) => ({ stageKey, state, attempt: 1, startedAt: from, endedAt: to });
  const left = item('l', [seg2('develop', 'running', h(5), h(2)), seg2('merge', 'waiting', h(2), sec(4)), seg2('done', 'done', sec(4), sec(4))], { status: 'completed' });
  const within = item('w', [seg2('develop', 'running', h(5), h(2)), seg2('merge', 'waiting', h(2), sec(4)), seg2('release', 'waiting', sec(4), null)], { status: 'needs_attention' });
  const old = item('o', [seg2('test', 'waiting', h(3), h(1)), seg2('merge', 'queued', h(1), null)]);
  const model = buildGraph(snapshot([left, within, old]), NOW);
  const train = id => model.trains.find(t => t.item.id === id);
  assert.match(train('l').depart, /^M[\d.]+ [\d.]+L/, 'left 审批 for 完成 seconds ago');
  assert.equal(train('w').depart, undefined, 'merge → release stays in the 审批 row: nothing departs');
  assert.equal(train('o').depart, undefined, 'too long ago');
  const html = progressGraph(model);
  assert.match(html, /class="depart" pathLength="100"/);
  assert.match(html, /class="label label-narrow"[^>]*><tspan class="cs">审批 · W/);
});
