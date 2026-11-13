/**
 * 进度图的模型（纯函数，设计见 docs/superpowers/specs/2026-11-12-lobby-design.md 第 4 节）。
 *
 * 画法借铁路运行图：竖轴是阶段（方案 → 完成），横轴是时间，最右是「现在」；每个任务一条线，
 * 竖线是很快通过的阶段，横线是停在某个阶段。返工时线往上走回「研发」。
 * - 断轴：所有可见任务都没有变化、超过 6 小时的时段压窄成一小段，只改宽度，不改时刻；
 * - 分道：同一阶段里时间重叠的任务各占一条道，不重叠的共用，道数尽量少；
 * - 每个阶段按当前停在那里的任务最多画 LANE_LIMIT 条，其余记「还有 N 个」。
 * 这里只算坐标与文字，SVG 由 ui/progress-graph.ts 拼出。
 */
import { STAGE_LABELS } from './board.js';
import { duration, LANE_LIMIT, LANES, type LaneKey, type Tone } from './lobby.js';
import { actorOf } from './timeline.js';
import type { ProgressItem, ProgressSnapshot } from './types.js';

/** 超过这么久都没有任何变化的时段压窄 */
export const GAP_MS = 6 * 3_600_000;

/** 版面（viewBox 单位）：左侧阶段名、右侧当前任务的标签、每条道的高度 */
export const GRAPH = { width: 1000, left: 92, labels: 320, top: 26, bottom: 10, track: 20, pad: 8, minBand: 34, gap: 26 } as const;

/** 由核心执行、没有 Agent 的阶段在标签里写「核心 · 合并中」 */
const CORE_ACTIONS: Record<string, string> = { deliver: '交付中', ci: 'CI 核对中', merge: '合并中', release: '发布中' };

/** 核心的阶段 → 图上的阶段行；done 为「完成」 */
export function laneOfStage(stageKey: string): LaneKey {
  if (stageKey === 'done') return 'done';
  return LANES.find(lane => lane.stageKeys.includes(stageKey))?.key ?? 'plan';
}

type Segment = ProgressItem['segments'][number];

/** 一个任务的状态色与标签文字 */
export function trainTone(item: ProgressItem, now: number): { tone: Tone; text: string; stopped: boolean } {
  const last = item.segments.at(-1);
  const stopped = Boolean(item.stoppedAt);
  const stage = last ? STAGE_LABELS[last.stageKey] ?? last.stageKey : '分类';
  if (item.status === 'completed') return { tone: 'done', text: '已完成', stopped };
  if (stopped) return { tone: 'done', text: '已停止', stopped };
  if (item.status === 'failed') return { tone: 'done', text: `失败 · ${stage}`, stopped };
  if (last?.state === 'waiting') return { tone: 'stop', text: `已等 ${duration(last.startedAt, now)}`, stopped };
  if (last?.state === 'running') {
    const who = last.agentId ? actorOf(last.agentId) : CORE_ACTIONS[last.stageKey] ? '核心' : '执行者';
    return { tone: 'run', text: who === '核心' && CORE_ACTIONS[last.stageKey] ? `核心 · ${CORE_ACTIONS[last.stageKey]}` : `${who} · ${stage} 已 ${duration(last.startedAt, now)}`, stopped };
  }
  return { tone: 'idle', text: item.reason ?? `排队 · ${stage}`, stopped };
}

/**
 * 时间到横坐标的映射：没有变化超过 GAP_MS 的时段压成 GRAPH.gap 宽，其余按比例分配。
 * @param changes 所有可见任务的变化时刻（毫秒）
 */
export function timeScale(start: number, end: number, changes: number[], x0: number, x1: number): { x: (t: number) => number; gaps: Array<{ from: number; to: number; x0: number; x1: number }> } {
  const marks = [...new Set([start, end, ...changes.filter(t => t > start && t < end)])].sort((a, b) => a - b);
  const idle = marks.slice(1).map((t, i) => ({ from: marks[i], to: t })).filter(span => span.to - span.from > GAP_MS);
  const squeezed = idle.reduce((sum, span) => sum + span.to - span.from, 0);
  const width = x1 - x0;
  // 断轴之外至少留三成宽度给有变化的时段
  const gapWidth = Math.min(GRAPH.gap, (width * 0.7) / Math.max(1, idle.length));
  const perMs = (width - gapWidth * idle.length) / Math.max(1, end - start - squeezed);
  const x = (t: number): number => {
    const at = Math.min(end, Math.max(start, t));
    let px = x0;
    let cursor = start;
    for (const span of idle) {
      if (at <= span.from) break;
      px += (span.from - cursor) * perMs;
      if (at < span.to) return px + gapWidth * (at - span.from) / (span.to - span.from);
      px += gapWidth;
      cursor = span.to;
    }
    return px + (at - cursor) * perMs;
  };
  return { x, gaps: idle.map(span => ({ ...span, x0: x(span.from), x1: x(span.to) })) };
}

export interface GraphTrain {
  item: ProgressItem;
  tone: Tone;
  text: string;
  stopped: boolean;
  /** 整条线（经过的阶段） */
  d: string;
  /** 执行中（蓝）与等你处理（红）的那几段 */
  marks: Array<{ tone: 'run' | 'stop'; d: string }>;
  /** 线的终点：标签与停止的叉画在这里 */
  end: { x: number; y: number };
  start: { x: number; y: number };
  /** 当前所在阶段的名字（窄屏标签用） */
  stage: string;
  /**
   * 刚从等你处理驶向下一阶段（批准后 DEPART_MS 以内）：从停留点到当前位置的那一段，界面播一次「驶出」动效。
   * 合并要等合并结果回来：批准只让任务排队，真正离开审批行时才会出现这一段。
   */
  depart?: string;
}

/** 「驶向下一阶段」动效只给刚发生不久的变化 */
export const DEPART_MS = 10_000;

export interface GraphModel {
  width: number;
  height: number;
  plot: { x0: number; x1: number };
  nowX: number;
  lanes: Array<{ key: LaneKey; label: string; y0: number; y1: number; more: number }>;
  ticks: Array<{ x: number; label: string }>;
  gaps: Array<{ x0: number; x1: number }>;
  trains: GraphTrain[];
  relations: Array<{ d: string; kind: 'context' | 'depends_on' }>;
  /** 有任务较早的时刻不完整（事件已清理） */
  incomplete: boolean;
}

const ms = (iso: string) => Date.parse(iso);

/** 当前停在哪一行，用于每行最多画几条 */
function currentLane(item: ProgressItem): LaneKey {
  return item.status === 'completed' ? 'done' : laneOfStage(item.segments.at(-1)?.stageKey ?? 'classify');
}

/**
 * 进度图的版面。
 * @param projectId 只看某个项目时传入
 */
export function buildGraph(snapshot: ProgressSnapshot, now: number, projectId?: string): GraphModel {
  const rank: Record<Tone, number> = { stop: 0, run: 1, idle: 2, done: 3 };
  const candidates = snapshot.items
    .filter(item => !item.archivedAt && item.segments.length && (!projectId || item.projectId === projectId))
    .map(item => ({ item, ...trainTone(item, now) }));
  // 每行按当前停在那里的任务取前 LANE_LIMIT 条：等你处理的（等得最久的在前）、执行中、排队、最近结束的
  const order = (a: typeof candidates[number], b: typeof candidates[number]) => rank[a.tone] - rank[b.tone]
    || (a.tone === 'stop' ? a.item.segments.at(-1)!.startedAt.localeCompare(b.item.segments.at(-1)!.startedAt) : b.item.updatedAt.localeCompare(a.item.updatedAt));
  const drawn: typeof candidates = [];
  const more = new Map<LaneKey, number>();
  for (const lane of LANES) {
    const here = candidates.filter(c => currentLane(c.item) === lane.key).sort(order);
    drawn.push(...here.slice(0, LANE_LIMIT));
    more.set(lane.key, Math.max(0, here.length - LANE_LIMIT));
  }
  const end = now;
  const firstStart = Math.min(...drawn.flatMap(c => c.item.segments.map(s => ms(s.startedAt))), end);
  const start = Math.max(ms(snapshot.since), Math.min(firstStart, end - 3_600_000));
  const visible = (s: Segment) => (s.endedAt === null || ms(s.endedAt) >= start);
  // 分道：每个任务在每一行占一个时间区间，区间不重叠的任务共用一条道
  const tracks = new Map<string, number>();
  const trackCount = new Map<LaneKey, number>();
  for (const lane of LANES) {
    const spans = drawn.flatMap(c => {
      const mine = c.item.segments.filter(s => visible(s) && laneOfStage(s.stageKey) === lane.key);
      if (!mine.length) return [];
      return [{ id: c.item.id, from: Math.max(start, ms(mine[0].startedAt)), to: Math.max(...mine.map(s => (s.endedAt ? ms(s.endedAt) : end))) }];
    }).sort((a, b) => a.from - b.from);
    const ends: number[] = [];
    for (const span of spans) {
      let track = ends.findIndex(free => free < span.from);
      if (track < 0) { track = ends.length; ends.push(0); }
      ends[track] = span.to;
      tracks.set(`${lane.key}:${span.id}`, track);
    }
    trackCount.set(lane.key, Math.max(1, ends.length));
  }
  let y = GRAPH.top;
  const lanes = LANES.map(lane => {
    const height = Math.max(GRAPH.minBand, GRAPH.pad * 2 + trackCount.get(lane.key)! * GRAPH.track);
    const band = { key: lane.key, label: lane.label, y0: y, y1: y + height, more: more.get(lane.key) ?? 0 };
    y += height;
    return band;
  });
  const bandOf = new Map(lanes.map(band => [band.key, band]));
  const yOf = (lane: LaneKey, id: string) => {
    const band = bandOf.get(lane)!;
    const count = trackCount.get(lane)!;
    const used = count * GRAPH.track;
    // 道数少时整体居中
    return band.y0 + (band.y1 - band.y0 - used) / 2 + (tracks.get(`${lane}:${id}`) ?? 0) * GRAPH.track + GRAPH.track / 2;
  };
  const plot = { x0: GRAPH.left, x1: GRAPH.width - GRAPH.labels };
  const changes = drawn.flatMap(c => c.item.segments.flatMap(s => [ms(s.startedAt), ...(s.endedAt ? [ms(s.endedAt)] : [])]));
  const scale = timeScale(start, end, changes, plot.x0 + 4, plot.x1);
  const fmt = (n: number) => Math.round(n * 10) / 10;
  const trains: GraphTrain[] = drawn.map(c => {
    const points: Array<{ x: number; y: number }> = [];
    const marks: GraphTrain['marks'] = [];
    for (const segment of c.item.segments.filter(visible)) {
      const lane = laneOfStage(segment.stageKey);
      const y = fmt(yOf(lane, c.item.id));
      const x0 = fmt(scale.x(ms(segment.startedAt)));
      const x1 = fmt(scale.x(segment.endedAt ? ms(segment.endedAt) : end));
      points.push({ x: x0, y }, { x: x1, y });
      if ((segment.state === 'running' || segment.state === 'waiting') && x1 > x0 && !(segment.state === 'waiting' && c.stopped)) {
        marks.push({ tone: segment.state === 'running' ? 'run' : 'stop', d: `M${x0} ${y}H${x1}` });
      }
    }
    const d = points.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join('');
    // 最近一次离开等你处理的地方：上一段在等你、这一段刚开始，且离开了原来那一行
    const segments = c.item.segments;
    const last = segments.at(-1);
    const before = [...segments].reverse().find((s, i) => i > 0 && s.state === 'waiting' && laneOfStage(s.stageKey) !== laneOfStage(last?.stageKey ?? ''));
    let depart: string | undefined;
    if (last && before && now - ms(last.startedAt) < DEPART_MS && before.endedAt && now - ms(before.endedAt) < DEPART_MS) {
      const from = { x: fmt(scale.x(ms(before.endedAt))), y: fmt(yOf(laneOfStage(before.stageKey), c.item.id)) };
      depart = `M${from.x} ${from.y}L${points.at(-2)!.x} ${points.at(-2)!.y}L${points.at(-1)!.x} ${points.at(-1)!.y}`;
    }
    const stage = last?.stageKey === 'done' ? '完成' : LANES.find(lane => lane.key === laneOfStage(last?.stageKey ?? 'classify'))?.label ?? '';
    return { item: c.item, tone: c.tone, text: c.text, stopped: c.stopped, d, marks, start: points[0], end: points.at(-1)!, stage, ...(depart ? { depart } : {}) };
  });
  const byId = new Map(trains.map(train => [train.item.id, train]));
  const relations = snapshot.relations.flatMap(relation => {
    const from = byId.get(relation.sourceWorkItemId);
    const to = byId.get(relation.targetWorkItemId);
    return from && to ? [{ kind: relation.kind, d: `M${from.end.x} ${from.end.y}L${to.start.x} ${to.start.y}` }] : [];
  });
  // 本机时区的每天 0 点画一条粗网格，落在断轴里的不画
  const ticks: GraphModel['ticks'] = [];
  const day = new Date(start);
  day.setHours(24, 0, 0, 0);
  for (; day.getTime() < end; day.setDate(day.getDate() + 1)) {
    const t = day.getTime();
    if (scale.gaps.some(gap => t > gap.from && t < gap.to)) continue;
    ticks.push({ x: fmt(scale.x(t)), label: `${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` });
  }
  // 太靠近「现在」的日期刻度会和「现在」两个字叠在一起，不画标签
  const nowX = fmt(scale.x(end));
  return {
    width: GRAPH.width, height: y + GRAPH.bottom, plot, nowX, lanes, ticks: ticks.filter(tick => nowX - tick.x > 34),
    gaps: scale.gaps.map(gap => ({ x0: fmt(gap.x0), x1: fmt(gap.x1) })), trains, relations,
    incomplete: trains.some(train => train.item.incomplete),
  };
}

/**
 * 按 SSE 增量合并一个任务的最新进度：替换或加入这个任务、换掉与它有关的关系；
 * 已归档、或已结束且早于快照起点的任务移出。
 */
export function mergeProgress(snapshot: ProgressSnapshot, update: ProgressSnapshot, workItemId: string): ProgressSnapshot {
  const fresh = update.items.find(item => item.id === workItemId);
  const ended = fresh && (fresh.status === 'completed' || fresh.status === 'failed') && fresh.updatedAt < snapshot.since;
  const keep = fresh && !fresh.archivedAt && !ended;
  const items = snapshot.items.filter(item => item.id !== workItemId);
  if (keep) items.push(fresh);
  const touches = (relation: ProgressSnapshot['relations'][number]) => relation.sourceWorkItemId === workItemId || relation.targetWorkItemId === workItemId;
  return { ...snapshot, now: update.now, items, relations: [...snapshot.relations.filter(relation => !touches(relation)), ...(keep ? update.relations.filter(touches) : [])] };
}
