/**
 * 大厅 (Lobby)：一屏回答「哪些任务在做、谁在做、卡在哪一步、等了多久、哪些事等你」。
 *
 * 这里只有纯函数，不依赖界面，便于测试：
 * - 阶段映射：核心的 stageKey → 大厅的阶段行（进度图的竖轴，设计见 docs/superpowers/specs/2026-11-12-lobby-design.md 第 4 节）；
 * - 阶段行上的任务：每个任务停在哪一行、什么状态、标签写什么；
 * - 等你处理：同一种待决定事项、主操作相同的合成一行（第 5 节）；
 * - 成组合并：按顺序逐个调用门禁批准，任何一个失败只影响它自己。
 */
import type { Board } from './board.js';
import { STAGE_LABELS } from './board.js';
import { decisionWorkItem, type Decision } from './decisions.js';
import { actorOf } from './timeline.js';
import type { BoardItem, ProjectPlan, ProjectSuggestion, StageTask } from './types.js';

export type LaneKey = 'plan' | 'develop' | 'deliver' | 'test' | 'approve' | 'done';

/** 大厅的阶段行，从上到下；stageKeys 是落在这一行的核心阶段 */
export const LANES: Array<{ key: LaneKey; label: string; stageKeys: string[] }> = [
  { key: 'plan', label: '方案', stageKeys: ['classify', 'product'] },
  { key: 'develop', label: '研发', stageKeys: ['develop'] },
  { key: 'deliver', label: '交付 · CI', stageKeys: ['deliver', 'ci'] },
  { key: 'test', label: '测试', stageKeys: ['test', 'report'] },
  { key: 'approve', label: '审批', stageKeys: ['merge', 'release'] },
  { key: 'done', label: '完成', stageKeys: [] },
];

/** 由核心自己执行、没有 Agent 的阶段：标签写「核心 · 合并中」 */
const CORE_ACTIONS: Record<string, string> = { deliver: '交付中', ci: 'CI 核对中', merge: '合并中', release: '发布中' };

/** 默认只看最近 7 天内有变化的任务（进行中、等你处理的不受限制） */
export const RECENT_DAYS = 7;

/** 每一行最多画几条，其余合成「还有 N 个」 */
export const LANE_LIMIT = 8;

/**
 * 用中文衬线字体显示的文字：品牌、章节名与阶段名。
 * `pnpm desktop:fonts` 按它生成 Noto Serif SC 子集；改了这些文字要重新生成，测试会核对子集覆盖了它们。
 */
export const SERIF_TEXT = ['偃师', '进度', '等你处理', '总管', '设置', '任务详情', ...LANES.map(lane => lane.label)].join('');

/** 任务当前所在的核心阶段：第一个未完成的；全部完成时为最后一个 */
export function currentStage(item: BoardItem): StageTask | undefined {
  return item.stages.find(stage => stage.status !== 'completed') ?? item.stages.at(-1);
}

/** 任务在大厅的哪一行：已完成的在「完成」，其余按当前阶段；还没有阶段的算「方案」 */
export function laneOf(item: BoardItem): LaneKey {
  if (item.status === 'completed') return 'done';
  const key = currentStage(item)?.stageKey;
  return LANES.find(lane => key && lane.stageKeys.includes(key))?.key ?? 'plan';
}

/**
 * 这个任务从什么时候开始等你：最早一件待决定事项的创建时间；
 * 没有待决定事项、却转为待人处理（执行受阻）时，取受阻阶段的更新时间。
 */
export function waitingSince(item: BoardItem, decisions: Decision[]): string | undefined {
  const own = decisions.filter(decision => decisionWorkItem(decision) === item.id).map(decision => decision.createdAt).sort();
  if (own.length) return own[0];
  if (item.status !== 'needs_attention' || item.stoppedAt) return undefined;
  return (item.stages.find(stage => stage.status === 'needs_attention' || stage.status === 'failed') ?? currentStage(item))?.updatedAt ?? item.updatedAt;
}

/** 时长：「3 天 18 时」「5 时 12 分」「12 分」「刚刚」；只给两级，够看出轻重 */
export function duration(fromIso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 60_000));
  if (minutes < 1) return '刚刚';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return hours ? `${days} 天 ${hours} 时` : `${days} 天`;
  if (hours) return minutes % 60 ? `${hours} 时 ${minutes % 60} 分` : `${hours} 时`;
  return `${minutes} 分`;
}

/** 状态色：进行中（信号蓝）、等你处理（红）、排队（墨）、已结束（淡灰） */
export type Tone = 'run' | 'stop' | 'idle' | 'done';

export interface LaneEntry {
  item: BoardItem;
  tone: Tone;
  /** 状态说明，例如「coder · 研发 已 1 时」「已等 3 天 18 时」 */
  text: string;
  /** 已停止：线尾画叉 */
  stopped: boolean;
}

export interface Lane {
  key: LaneKey;
  label: string;
  entries: LaneEntry[];
  /** 超出 LANE_LIMIT 没画出来的条数 */
  more: number;
}

/** 一个任务在阶段行上的样子 */
export function laneEntry(item: BoardItem, decisions: Decision[], now = Date.now()): LaneEntry {
  const stopped = Boolean(item.stoppedAt);
  const stage = currentStage(item);
  const stageName = stage ? STAGE_LABELS[stage.stageKey] ?? stage.stageKey : '分类';
  const since = waitingSince(item, decisions);
  if (since && !stopped) return { item, tone: 'stop', text: `已等 ${duration(since, now)}`, stopped };
  if (item.status === 'completed') return { item, tone: 'done', text: '已完成', stopped };
  if (item.status === 'failed' || stopped) return { item, tone: 'done', text: stopped ? '已停止' : `失败 · ${stageName}`, stopped };
  if (item.status === 'running' && stage?.status === 'claimed') {
    const who = stage.agentId ? actorOf(stage.agentId) : CORE_ACTIONS[stage.stageKey] ? '核心' : '执行者';
    const text = who === '核心' && CORE_ACTIONS[stage.stageKey] ? `核心 · ${CORE_ACTIONS[stage.stageKey]}` : `${who} · ${stageName} 已 ${duration(stage.updatedAt, now)}`;
    return { item, tone: 'run', text, stopped };
  }
  return { item, tone: 'idle', text: stage?.waitingReason ?? (item.pausedByInstruction ? '暂停中，等追加要求生效' : `排队 · ${stageName}`), stopped };
}

/**
 * 各阶段行上的任务。
 * 范围：未归档；进行中、等你处理与待开始的全部显示，已结束的只显示最近 RECENT_DAYS 天内有变化的。
 * 每一行内等你处理的排最前（等得最久的在上），其次进行中、排队，已结束的按结束时间从新到旧。
 * @param projectId 只看某个项目时传入
 */
export function lanes(board: Board, decisions: Decision[], now = Date.now(), projectId?: string): Lane[] {
  const cutoff = now - RECENT_DAYS * 86_400_000;
  const entries = [...board.items.values()]
    .filter(item => !item.archivedAt && (!projectId || item.projectId === projectId))
    .map(item => laneEntry(item, decisions, now))
    .filter(entry => entry.tone !== 'done' || Date.parse(entry.item.updatedAt) >= cutoff);
  const rank: Record<Tone, number> = { stop: 0, run: 1, idle: 2, done: 3 };
  const order = (a: LaneEntry, b: LaneEntry) => rank[a.tone] - rank[b.tone]
    || (a.tone === 'stop' ? (waitingSince(a.item, decisions) ?? '').localeCompare(waitingSince(b.item, decisions) ?? '') : b.item.updatedAt.localeCompare(a.item.updatedAt));
  return LANES.map(lane => {
    const mine = entries.filter(entry => laneOf(entry.item) === lane.key).sort(order);
    return { key: lane.key, label: lane.label, entries: mine.slice(0, LANE_LIMIT), more: Math.max(0, mine.length - LANE_LIMIT) };
  });
}

/** 离开多久以内不算「离开」 */
export const AWAY_MIN_MS = 10 * 60_000;

/**
 * 你离开期间（设计第 6 节）：从上次在场到现在，完成了什么、新出现了哪些等你处理的事、有没有失败或越界。
 * 确定性的列表，不经过模型；什么都没发生时返回空数组。
 * @param since 上次在场的时刻
 */
export function awaySummary(board: Board, decisions: Decision[], reviews: { plans: ProjectPlan[] }, since: string, callsign: (id: string) => string): string[] {
  const items = [...board.items.values()];
  const named = (list: BoardItem[]) => list.slice(0, 3).map(item => `${callsign(item.id)}「${item.title}」`).join('、') + (list.length > 3 ? ` 等 ${list.length} 个` : '');
  const done = items.filter(item => item.status === 'completed' && item.updatedAt > since);
  const failed = items.filter(item => item.status === 'failed' && !item.stoppedAt && item.updatedAt > since);
  const fresh = decisions.filter(decision => decision.kind !== 'candidate' && decision.kind !== 'intake' && decision.createdAt > since);
  const plans = reviews.plans.filter(plan => plan.createdAt > since);
  const escalations = fresh.filter(decision => decision.kind === 'escalation').length;
  const kinds: Array<[string, number]> = [
    ['合并', fresh.filter(d => d.kind === 'gate' && d.gate === 'merge').length],
    ['发布', fresh.filter(d => d.kind === 'gate' && d.gate === 'release').length],
    ['方案', fresh.filter(d => d.kind === 'gate' && (d.gate ?? 'plan') === 'plan').length + plans.length],
    ['问题', fresh.filter(d => d.kind === 'clarification').length],
    ['越界', escalations],
    ['改变方案', fresh.filter(d => d.kind === 'instruction').length],
    ['关系', fresh.filter(d => d.kind === 'relation').length],
  ];
  const waiting = fresh.length + plans.length;
  if (!done.length && !failed.length && !waiting) return [];
  return [
    done.length ? `完成了 ${done.length} 个任务：${named(done)}。` : '没有新完成的任务。',
    waiting ? `新出现 ${waiting} 件等你处理的事（${kinds.filter(([, n]) => n).map(([name, n]) => `${name} ${n}`).join('、')}）。` : '没有新的等你处理的事。',
    failed.length ? `${failed.length} 个任务失败：${named(failed)}。` : escalations ? '没有失败的任务。' : '没有失败的任务，没有越界请求。',
  ];
}

/** 本机当天 0 点（ISO）：「今日完成」「今日花费」都从这里算 */
export function startOfToday(now = new Date()): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
}

/** 顶栏的计数：进行中、今日完成（更新时间在今天的已完成任务） */
export function topCounts(board: Board, now = new Date()): { running: number; doneToday: number } {
  const today = startOfToday(now);
  const items = [...board.items.values()];
  return {
    running: items.filter(item => item.status === 'running').length,
    doneToday: items.filter(item => item.status === 'completed' && item.updatedAt >= today).length,
  };
}

// ───────────── 等你处理 ─────────────

export type OrderKey = 'merge-ready' | 'merge' | 'release' | 'plan' | 'clarification' | 'escalation' | 'instruction' | 'relation' | 'blocked' | 'suggestion' | 'candidate' | 'intake';

/** 等你处理里的一件事：打开它看详情或在详情里决定 */
export interface OrderEntry {
  /** 打开什么：task:<id>、decision:<kind:id>（建议区、影子模式）、project:<id>（项目方案与巡检） */
  open: string;
  /** 对应的门禁 id：成组合并时逐个批准它 */
  gateId?: string;
  /** 项目方案：按建议批准时用版本批准它 */
  plan?: { projectId: string; id: string; version: number };
  /** 编号：任务的呼号，或项目名、评分 */
  label: string;
  title: string;
  /** 补充说明：等的是什么 */
  note: string;
  createdAt: string;
}

export interface OrderGroup {
  key: OrderKey;
  title: string;
  /** 这一类的说明，与核心给出的事实一致 */
  sub: string;
  entries: OrderEntry[];
  /** 最早一件的创建时间：「最久已等」 */
  oldest: string;
  /** 成组的主操作；没有时只能逐个看 */
  primary?: { label: string; action: 'merge' | 'approve-plans' };
  /** 低优先级（建议区、巡检建议、影子模式）：放在最后，默认折叠，不计入「等你处理」 */
  low: boolean;
  /** 方案组按建议批准时要批准的事（batchId），按建议的先后 */
  approve?: string[];
}

/** 各组的顺序与文案；title 收到件数 n（澄清为问题数） */
const ORDER_GROUPS: Array<{ key: OrderKey; title: (n: number) => string; sub: string; low?: boolean }> = [
  { key: 'merge-ready', title: n => `${n} 个 PR 可以合并`, sub: 'CI 与测试都已通过；按等待时间逐个合并，任何一个的头提交在你看到之后变了，只有它会被拒' },
  { key: 'merge', title: n => `${n} 个合并等你审`, sub: 'CI 或测试没有通过，或上次合并被平台拒绝；逐个看证据再决定' },
  { key: 'release', title: n => `${n} 个发布等你批准`, sub: '影响线上，逐个批准' },
  { key: 'plan', title: n => `${n} 份方案等你审`, sub: '任务方案与项目方案' },
  { key: 'clarification', title: n => `${n} 个问题等你回答`, sub: '产品经理在等你的回答，回答后接着推进' },
  { key: 'escalation', title: n => `${n} 个越界请求`, sub: '网络访问、交付检查等超出执行边界的请求' },
  { key: 'instruction', title: n => `${n} 个改变方案等你批准`, sub: '运行中追加的要求改变了方案，批准后按新方案重新执行' },
  { key: 'relation', title: n => `${n} 个关系安排等你批准`, sub: '会改变目标、优先级或交付承诺的任务关系' },
  { key: 'blocked', title: n => `${n} 个任务执行受阻`, sub: '没有具体的决定，需要你看原因后重试或停止' },
  { key: 'suggestion', title: n => `${n} 条巡检建议`, sub: '项目巡检提出的后续工作', low: true },
  { key: 'candidate', title: n => `建议区 ${n} 条`, sub: '未自动准入的 Issue', low: true },
  { key: 'intake', title: n => `影子模式 ${n} 个项目`, sub: '只评分、不自动准入，确认阈值后开启', low: true },
];

/** 一件待决定事项归到哪一组 */
function orderKeyOf(decision: Decision): OrderKey {
  if (decision.kind === 'gate') {
    if (decision.gate === 'merge') return decision.ready ? 'merge-ready' : 'merge';
    return decision.gate === 'release' ? 'release' : 'plan';
  }
  return decision.kind;
}

/**
 * 把待决定事项、执行受阻的任务、项目方案与巡检建议合成「等你处理」的各组；空组不返回。
 * 同一组内按创建时间先后（等得最久的在前）。
 * @param callsign 任务的短编号
 * @param projectName 项目 id → 名称
 * @param projectId 只看某个项目时传入
 */
export function orderGroups(
  decisions: Decision[],
  board: Board,
  reviews: { plans: ProjectPlan[]; suggestions: ProjectSuggestion[] },
  helpers: { callsign: (id: string) => string; projectName: (id: string) => string },
  projectId?: string,
): OrderGroup[] {
  const byKey = new Map<OrderKey, OrderEntry[]>(ORDER_GROUPS.map(group => [group.key, []]));
  const projectOf = (decision: Decision) => 'projectId' in decision ? decision.projectId : board.items.get(decisionWorkItem(decision) ?? '')?.projectId;
  const visible = decisions.filter(decision => !projectId || projectOf(decision) === projectId);
  for (const decision of visible) {
    const key = orderKeyOf(decision);
    let entry: OrderEntry;
    if (decision.kind === 'candidate' || decision.kind === 'intake') {
      // 与任务无关的条目：建议区候选、影子模式中的项目
      entry = { open: `decision:${decision.kind}:${decision.id}`, label: decision.kind === 'candidate' ? String(decision.score) : helpers.projectName(decision.projectId),
        title: decision.kind === 'candidate' ? decision.title.replace(/^建议区：/, '').replace(/（评分 .*?）$/, '') : decision.title, note: decision.body.split('\n')[0] ?? '', createdAt: decision.createdAt };
    } else {
      entry = { open: `task:${decision.workItemId}`, label: helpers.callsign(decision.workItemId), title: decision.workItemTitle,
        note: decision.kind === 'gate' && decision.mergeError ? `上次合并被拒：${decision.mergeError}` : decision.title, createdAt: decision.createdAt,
        ...(decision.kind === 'gate' ? { gateId: decision.id } : {}) };
    }
    byKey.get(key)!.push(entry);
  }
  const covered = new Set(visible.map(decisionWorkItem).filter(Boolean));
  for (const item of board.items.values()) {
    if (item.status !== 'needs_attention' || item.stoppedAt || covered.has(item.id) || (projectId && item.projectId !== projectId)) continue;
    const stage = item.stages.find(s => s.status === 'needs_attention' || s.status === 'failed');
    byKey.get('blocked')!.push({ open: `task:${item.id}`, label: helpers.callsign(item.id), title: item.title, note: stage?.attentionReason ?? stage?.error ?? '等待处理',
      createdAt: waitingSince(item, []) ?? item.updatedAt });
  }
  for (const plan of reviews.plans) {
    if (projectId && plan.projectId !== projectId) continue;
    byKey.get('plan')!.push({ open: `project:${plan.projectId}`, label: helpers.projectName(plan.projectId), title: `项目方案第 ${plan.version} 版`,
      note: `${plan.tasks.length} 个任务：${plan.tasks.map(task => task.title).join('、')}`, createdAt: plan.createdAt, plan: { projectId: plan.projectId, id: plan.id, version: plan.version } });
  }
  const suggestions = new Map<string, ProjectSuggestion[]>();
  for (const suggestion of reviews.suggestions) if (!projectId || suggestion.projectId === projectId) suggestions.set(suggestion.projectId, [...suggestions.get(suggestion.projectId) ?? [], suggestion]);
  for (const [id, list] of suggestions) {
    byKey.get('suggestion')!.push({ open: `project:${id}`, label: helpers.projectName(id), title: list.map(s => s.title).join('、'), note: `${list.length} 条`,
      createdAt: list.map(s => s.createdAt).sort()[0] });
  }
  const questions = visible.reduce((sum, decision) => sum + (decision.kind === 'clarification' ? Math.max(1, decision.questions.length) : 0), 0);
  return ORDER_GROUPS.flatMap(group => {
    const entries = byKey.get(group.key)!.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!entries.length) return [];
    const count = group.key === 'clarification' ? questions : group.key === 'suggestion' ? reviews.suggestions.filter(s => !projectId || s.projectId === projectId).length : entries.length;
    return [{
      key: group.key, title: group.title(count), sub: group.sub, entries, oldest: entries[0].createdAt, low: Boolean(group.low),
      ...(group.key === 'merge-ready' ? { primary: { label: entries.length > 1 ? `合并这 ${entries.length} 个` : '合并', action: 'merge' as const } } : {}),
    }];
  });
}

/**
 * 按总管的处理建议排序一组事项：建议还是最新的、并给了顺序时，按建议的门禁顺序排，没提到的按原顺序排在后面。
 * @param advice 这一组的建议
 */
export function withAdviceOrder(group: OrderGroup, advice?: { fresh: boolean; order?: string[] }): OrderGroup {
  if (!advice?.fresh || !advice.order?.length) return group;
  const rank = new Map(advice.order.map((id, i) => [id, i]));
  const at = (entry: OrderEntry) => (entry.gateId !== undefined && rank.has(entry.gateId) ? rank.get(entry.gateId)! : Number.MAX_SAFE_INTEGER);
  return { ...group, entries: group.entries.map((entry, i) => ({ entry, i })).sort((a, b) => at(a.entry) - at(b.entry) || a.i - b.i).map(({ entry }) => entry) };
}

/** 成组处理时一件事的标识：门禁 id，或项目方案 id */
export function batchId(entry: OrderEntry): string | undefined {
  return entry.gateId ?? entry.plan?.id;
}

/**
 * 方案组的「按建议批准」：总管的建议仍是最新、并列出了可以直接批准的方案时，主操作只批准这几份，按建议的先后。
 * 没列出的方案仍逐个看。
 */
export function withPlanApproval(group: OrderGroup, advice?: { fresh: boolean; approve?: string[] }): OrderGroup {
  if (group.key !== 'plan' || !advice?.fresh || !advice.approve?.length) return group;
  const picked = advice.approve.filter(id => group.entries.some(entry => batchId(entry) === id));
  return picked.length ? { ...group, primary: { label: `按建议批准 ${picked.length} 份`, action: 'approve-plans' }, approve: picked } : group;
}

/** 「等你处理」的件数：低优先级的不算 */
export function waitingCount(groups: OrderGroup[]): number {
  return groups.filter(group => !group.low).reduce((sum, group) => sum + group.entries.length, 0);
}

export interface BatchResult {
  gateId: string;
  ok: boolean;
  /** 被拒的原因（核心或平台返回） */
  error?: string;
}

/**
 * 成组合并：按给定顺序逐个批准，一个失败不影响其余。
 * 每个门禁绑定了自己的头提交，核心会拒绝已经过时的批准；平台拒绝合并时核心会作废批准并重开审批。
 * 不新增批量接口：结果、审计与幂等都沿用单个门禁的逻辑。
 * @param approve 批准一个门禁
 * @param onResult 每完成一个就回调一次，界面据此逐项更新
 */
export async function mergeInOrder(gateIds: string[], approve: (gateId: string) => Promise<unknown>, onResult?: (result: BatchResult) => void): Promise<BatchResult[]> {
  const results: BatchResult[] = [];
  for (const gateId of gateIds) {
    let result: BatchResult;
    try {
      await approve(gateId);
      result = { gateId, ok: true };
    } catch (error) {
      result = { gateId, ok: false, error: (error as Error).message };
    }
    results.push(result);
    onResult?.(result);
  }
  return results;
}
