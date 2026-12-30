/**
 * 驾驶舱自主协作 v5：右侧协作工作台的「协作认知」视图（纯 3-A + 3-C，主对话流不加任何反馈按钮）。
 *
 * - 渲染部分只输出字符串，零 DOM 依赖；
 * - 所有可操作元素统一带 `data-brain-act / data-brain-id / data-brain-value`，由 cockpit.ts 薄委托；
 * - `brainRequest` 把请求类动作映射为一次核心调用，cockpit.ts 只管状态与重绘；
 * - 危险动作（重置、删除规则）一律行内二次确认。
 */
import { routeEffortRank, type Route } from '../../../src/task-center/collaboration-v3.js';
import type { CollabBrainOverview, CollabDreamRunRecord, CollabPolicyMutationRecord } from '../../../src/task-center/collab-brain-store.js';
import type { CollabBrainRule, CollabRouteStat } from '../../../src/task-center/collab-router.js';
import type { CoreClient } from '../api.js';
import { engineLabel } from '../cockpit.js';
import { clock, esc, tokenCount } from './dom.js';
import { agentEngineClass, agentEngineIcon, OPEN_ICONS } from './icons.js';

export type CollabTimelineView = 'timeline' | 'brain';
export interface BrainStatus { tone: 'ok' | 'error'; text: string }
export interface BrainExport { kind: 'brain' | 'playbook'; text: string }

export interface CollabBrainWorkbenchOptions {
  /** 尚未读到时为空，显示骨架或读取失败 */
  brain?: CollabBrainOverview;
  loadError?: string;
  /** 当前项目的 Agent / 模型组合，供指定反思模型与账号显示名使用；还没读到时为空 */
  routes?: readonly Route[];
  /** 离线时禁用全部控件 */
  disabled?: boolean;
  /** 远端桌面只能看：核心对写入一律返回 403 HOST_ADMIN_ONLY（移动端为 DESKTOP_ONLY） */
  readOnly?: boolean;
  dreaming?: boolean;
  resetConfirm?: boolean;
  /** 正在等待二次确认删除的规则 id */
  deletingRuleId?: string;
  /** 展开导入框；未提交的文本只留在 DOM 里，靠 `patchHtml` 就地更新保住 */
  importOpen?: boolean;
  exported?: BrainExport;
  status?: BrainStatus;
  nowMs?: number;
}

const RECENT_RUNS = 5;
const ruleSources: Record<CollabBrainRule['source'], string> = { seed: '出厂', dream: '反思', user: '用户', imported: '导入' };
const ruleStatuses: Record<CollabBrainRule['status'], string> = { active: '生效中', pinned: '已锁定', deprecated: '已淘汰', deleted: '已删除' };
const mutationTargets: Record<CollabPolicyMutationRecord['targetKind'], string> = {
  router_weights: '路由权重', turn_directive_template: '协作边界话术', child_brief_template: '审查单模板', preset_suggestion: '分工预设',
};
const mutationStatuses: Record<CollabPolicyMutationRecord['status'], string> = {
  candidate: '候选', pending_review: '待审核', canary: '灰测中', active: '已启用', rolled_back: '已回滚', rejected: '未采用',
};
const runTriggers: Record<CollabDreamRunRecord['trigger'], string> = { idle_batch: '空闲触发', high_signal: '纠偏触发', manual: '手动触发' };
const runStatuses: Record<CollabDreamRunRecord['status'], string> = { running: '运行中', completed: '已完成', skipped: '已跳过', failed: '失败' };

const percent = (value: number) => `${Math.round(value * 100)}%`;
const facts = (parts: Array<string | false | undefined>) => parts.filter(Boolean).map(part => `<span>${part}</span>`).join('');
const modelText = (model: string) => model === 'default' ? '引擎默认' : model;

function duration(ms: number): string {
  if (!(ms > 0)) return '—';
  const secs = Math.max(1, Math.round(ms / 1000));
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

/** 可操作元素的统一属性 */
function act(name: string, id = '', value = ''): string {
  return `data-brain-act="${name}"${id ? ` data-brain-id="${esc(id)}"` : ''}${value ? ` data-brain-value="${esc(value)}"` : ''}`;
}

/** 待你审核的策略版本数，显示在「协作认知」分段上 */
export function brainReviewCount(brain: CollabBrainOverview | undefined): number {
  return brain?.mutations.filter(m => m.status === 'pending_review').length ?? 0;
}

/** 右侧协作工作台顶部分段切换：当前链路 | 协作认知 */
export function collabTimelineModeSwitchHtml(activeMode: CollabTimelineView, badgeCount = 0): string {
  const item = (mode: CollabTimelineView, label: string, badge = '') =>
    `<button type="button" class="seg-item" ${act('view', mode)} aria-pressed="${activeMode === mode}">${label}${badge}</button>`;
  const badge = badgeCount > 0 ? `<span class="wb-brain-badge n" aria-label="${badgeCount} 个版本待审核">${badgeCount}</span>` : '';
  return `<div class="seg wb-brain-seg" role="group" aria-label="协作工作台视图">${item('timeline', '当前链路')}${item('brain', '协作认知', badge)}</div>`;
}

export interface BrainRouteProfile {
  engine: string;
  model: string;
  accountId?: string;
  samples: number;
  /** 从未有过「发现是否采纳」的样本时为空 */
  hitRate?: number;
  reliability: number;
  latencyMs: number;
  coolingUntil?: string;
}

/**
 * 核心按「作用域 × 任务类型」分行记账，这里合并成每个模型 / 账号一行：
 * 有当前项目样本时只看项目数据，否则回退全局，避免同一次委派被算两遍。
 */
export function brainRouteProfiles(stats: readonly CollabRouteStat[], nowMs = Date.now()): BrainRouteProfile[] {
  const groups = new Map<string, CollabRouteStat[]>();
  for (const stat of stats) {
    const key = JSON.stringify([stat.engine, stat.model, stat.accountId ?? '']);
    groups.set(key, [...(groups.get(key) ?? []), stat]);
  }
  return [...groups.values()].map(all => {
    const project = all.filter(s => s.scope === 'project' && s.sampleCount > 0);
    const rows = project.length ? project : all.filter(s => s.scope === 'global');
    const mean = (list: CollabRouteStat[], pick: (s: CollabRouteStat) => number) => {
      const weight = list.reduce((sum, s) => sum + s.sampleCount, 0);
      return weight ? list.reduce((sum, s) => sum + pick(s) * s.sampleCount, 0) / weight : undefined;
    };
    const coolingUntil = all.map(s => s.cooldownUntil).filter((at): at is string => Boolean(at) && Date.parse(at!) > nowMs).sort().at(-1);
    return {
      engine: all[0].engine,
      model: all[0].model,
      ...(all[0].accountId ? { accountId: all[0].accountId } : {}),
      samples: rows.reduce((sum, s) => sum + s.sampleCount, 0),
      // 初值恰为 0.5，而每次采样按 1/4 权重更新后不会再回到 0.5：等于 0.5 即从未采样
      hitRate: mean(rows.filter(s => s.ewmaHitRate !== 0.5), s => s.ewmaHitRate),
      reliability: mean(rows, s => s.ewmaReliability) ?? 1,
      latencyMs: mean(rows.filter(s => s.ewmaLatencyMs > 0), s => s.ewmaLatencyMs) ?? 0,
      ...(coolingUntil ? { coolingUntil } : {}),
    };
  }).sort((a, b) => Number(Boolean(b.coolingUntil)) - Number(Boolean(a.coolingUntil)) || b.samples - a.samples);
}

/** 某个 Agent + 模型可选的推理强度，由低到高 */
function effortsOf(routes: readonly Route[], agentId: string, model: string): string[] {
  const efforts = routes.filter(r => r.agentId === agentId && r.model === model && r.effort).map(r => r.effort!);
  return [...new Set(efforts)].sort((a, b) => routeEffortRank(a) - routeEffortRank(b));
}

/** 旧版反思器没有账号维度，保留原有模型选择协议。 */
function reflectorPickerHtml(brain: CollabBrainOverview, loaded: readonly Route[] | undefined, off: string): string {
  const routes = loaded ?? [];
  const { reflectorAgentId: agentId = '', reflectorModel: model = 'default', reflectorEffort: effort } = brain.settings;
  const supportedEngines = brain.supportedReflectorEngines ? new Set(brain.supportedReflectorEngines) : undefined;
  const agents = new Map<string, { name: string; engine: string; supported: boolean; models: Map<string, boolean> }>();
  for (const r of routes) {
    const engineSupported = !supportedEngines || supportedEngines.has(r.engine);
    const agent = agents.get(r.agentId) ?? { name: r.name, engine: r.engine, supported: engineSupported, models: new Map<string, boolean>() };
    agent.models.set(r.model, Boolean(agent.models.get(r.model)) || !r.unavailable);
    agents.set(r.agentId, agent);
  }
  const known = agents.get(agentId)?.models.has(model) ?? false;
  const groups = [...agents].map(([id, agent]) => `<optgroup label="${esc(agent.name)}${agent.supported ? '' : ' · 暂不支持无工具反思'}">${[...agent.models].map(([name, ready]) => {
    const picked = id === agentId && name === model;
    const selectable = agent.supported && ready;
    const suffix = !agent.supported ? '（暂不支持无工具反思）' : !ready ? '（不可用）' : '';
    return `<option value="${esc(JSON.stringify([id, name]))}"${picked ? ' selected' : ''}${selectable ? '' : ' disabled'}>${esc(agent.name)} · ${esc(modelText(name))}${suffix}</option>`;
  }).join('')}</optgroup>`).join('');
  const missing = agentId ? `${agents.get(agentId)?.name ?? agentId} · ${modelText(model)}${loaded ? '（不在当前项目）' : ''}` : '请选择';
  const efforts = effortsOf(routes, agentId, model);
  if (effort && !efforts.includes(effort)) efforts.push(effort);
  const unsupportedNotice = supportedEngines && [...agents.values()].some(a => !a.supported)
    ? `<p class="wb-brain-note" data-brain-supported-engines>仅支持机械无工具隔离的本机订阅或官方账号（当前支持：${[...supportedEngines].map(e => esc(engineLabel(e))).join('、')}）。</p>`
    : '';
  return `<label class="wb-brain-row"><span>Agent 与模型</span><select ${act('route')}${off}>${known ? '' : `<option value="" selected disabled>${esc(missing)}</option>`}${groups}</select></label>
    ${efforts.length > 1 ? `<label class="wb-brain-row"><span>推理强度</span><select ${act('effort')}${off}>${effort ? '' : '<option value="" selected disabled>未指定</option>'}${efforts.map(e => `<option value="${esc(e)}"${e === effort ? ' selected' : ''}>${esc(e)}</option>`).join('')}</select></label>` : ''}${unsupportedNotice}`;
}

function subscriptionPickerHtml(brain: CollabBrainOverview, off: string): string {
  const { settings, subscriptionRoutes: routes = [], selectedReflectorRouteId } = brain;
  const selected = routes.find(r => r.id === selectedReflectorRouteId);
  const mode = settings.dreamUseSubscriptions ? settings.reflectorRouteMode : 'local';
  const button = (key: string, name: string) =>
    `<button type="button" class="seg-item" ${act('mode', key, 'subscription')} aria-pressed="${mode === key}"${off}>${name}</button>`;
  const modes = `<div class="wb-brain-row"><span>反思方式</span><div class="seg wb-brain-seg" role="group" aria-label="反思方式">${button('local', '仅本地')}${button('auto_cheapest', '自动选订阅')}${button('pinned', '手动指定')}</div></div>`;
  const note = (text: string) => `<p class="wb-brain-note" data-brain-source>${esc(text)}</p>`;
  if (mode === 'local') return modes + note('仅在本机整理，不消耗订阅额度。');
  if (!brain.modelReflectorAvailable) {
    return modes + `<p class="wb-brain-note" data-brain-local-only>当前项目暂无可用订阅，仅在本机整理。 <button type="button" class="wb-brain-btn is-accent" data-open-engines-view="all"${off}>Agent 接入中心</button></p>`;
  }
  const accountName = (r: Route) => `${r.name} · ${r.accountLabel}`;
  const usage = '反思时会将脱敏的协作记录发送给模型，消耗订阅额度。';
  if (mode === 'auto_cheapest') {
    if (!selected) return modes + note('暂无可自动使用的订阅，可手动指定账号或仅在本机整理。');
    return modes + note(`${settings.dreamEnabled ? '当前首选' : '开启后首选'}：${accountName(selected)} · ${modelText(selected.model)}`) + note(usage);
  }

  const { reflectorAccountId, reflectorAgentId, reflectorModel, reflectorEffort } = settings;
  const active = routes.filter(r => r.agentId === reflectorAgentId && r.accountId === reflectorAccountId);
  const row = (label: string, action: string, choices: Map<string, string>, value?: string, missing = '请选择') =>
    `<label class="wb-brain-row wb-brain-picker"><span>${label}</span><select ${act(action)}${off}>${value && choices.has(value) ? '' : `<option value="" disabled selected>${esc(missing)}</option>`}${[...choices].map(([key, text]) =>
      `<option value="${esc(key)}"${key === value ? ' selected' : ''}>${esc(text)}</option>`).join('')}</select><span class="wb-brain-caret">${OPEN_ICONS.down}</span></label>`;
  const accountKey = (r: Route) => JSON.stringify([r.agentId, r.accountId]);
  const accounts = new Map(routes.filter(r => !r.unavailable).map(r => [accountKey(r), accountName(r)]));
  const ready = active.filter(r => !r.unavailable);
  const models = new Map(ready.map(r => [JSON.stringify([r.agentId, r.model, r.accountId]), modelText(r.model)]));
  const efforts = effortsOf(ready, reflectorAgentId ?? '', reflectorModel ?? '');
  return modes
    + row('订阅账号', 'account', accounts, ready.length ? accountKey(ready[0]) : undefined, reflectorAccountId ? '原账号不可用' : '请选择')
    + (ready.length ? row('反思模型', 'route', models, JSON.stringify([reflectorAgentId, reflectorModel, ready[0].accountId])) : '')
    + (efforts.length ? row('推理强度', 'effort', new Map(efforts.map(e => [e, e])), reflectorEffort ?? selected?.effort) : '')
    + note(selected ? usage : reflectorAccountId ? '未匹配到指定订阅，当前仅在本机整理。' : '选定订阅账号前，仅在本机整理。');
}

function dreamSectionHtml(brain: CollabBrainOverview, opts: CollabBrainWorkbenchOptions, off: string): string {
  const { settings, todayUsage: today } = brain;
  const toggle = (key: 'adaptiveRoutingEnabled' | 'fastLoopEnabled' | 'dreamEnabled', label: string) =>
    `<div class="wb-brain-row"><span>${label}</span><button type="button" class="wb-brain-switch" role="switch" aria-label="${label}" aria-checked="${settings[key]}" ${act('toggle', key, String(!settings[key]))}${off}></button></div>`;
  const number = (key: 'dailyMaxRuns' | 'dailyTokenBudget' | 'idleMinutes', label: string, min: number, max: number) =>
    `<label class="wb-brain-row"><span>${label}</span><input type="number" class="n" value="${settings[key]}" min="${min}" max="${max}" step="1" required ${act('number', key)}${off}></label>`;
  const hasModel = brain.modelReflectorAvailable !== false;
  const modelOff = hasModel ? off : ' disabled';
  const mode = (key: 'auto_cheapest' | 'pinned', label: string) =>
    `<button type="button" class="seg-item" ${act('mode', key)} aria-pressed="${settings.reflectorRouteMode === key}"${modelOff}>${label}</button>`;
  return `<section class="wb-brain-sec" data-brain-sec="dream">
    <h3>路由与反思</h3>
    <div class="wb-brain-rows">
      ${toggle('adaptiveRoutingEnabled', '自适应分档路由（L0～L3）')}
      ${toggle('fastLoopEnabled', '快循环统计')}
      ${toggle('dreamEnabled', '后台反思 Dream Mode')}
      ${opts.readOnly && settings.dreamUseSubscriptions !== undefined
        ? `<div class="wb-brain-row"><span>反思方式</span><span>${!settings.dreamUseSubscriptions || !hasModel ? '仅本地' : settings.reflectorRouteMode === 'pinned' ? '手动指定' : '自动选订阅'}</span></div>`
        : brain.subscriptionRoutes ? subscriptionPickerHtml(brain, off) : `
      ${hasModel ? '' : '<p class="wb-brain-note" data-brain-local-only>当前核心未接入外部反思模型，整理仅运行本地 0-Token 规则蒸馏。</p>'}
      <div class="wb-brain-row"><span>反思模型</span><div class="seg wb-brain-seg" role="group" aria-label="反思模型">${mode('auto_cheapest', '自动选最省')}${mode('pinned', '手动指定')}</div></div>
      ${hasModel && settings.reflectorRouteMode === 'pinned' ? reflectorPickerHtml(brain, opts.routes, modelOff) : ''}`}
      ${settings.dreamEnabled ? `${number('dailyMaxRuns', '每日次数上限', 1, 20)}${number('dailyTokenBudget', '每日 Token 预算', 5_000, 1_000_000)}${number('idleMinutes', '空闲触发（分钟）', 1, 240)}` : ''}
    </div>
    <div class="wb-brain-foot">
      <div class="wb-brain-facts n" data-brain-usage>${facts([
        `今日 ${today.runsToday}/${today.dailyMaxRuns} 次`,
        `${tokenCount(today.tokensToday)}/${tokenCount(today.dailyTokenBudget)} Token`,
        `待整理 ${brain.pendingEpisodesCount} 条`,
      ])}</div>
      ${opts.readOnly ? '' : `<button type="button" class="btn-ink" ${act('dream')}${opts.dreaming ? ' disabled' : off}>${opts.dreaming ? '正在整理…' : '立即整理一次'}</button>`}
    </div>
  </section>`;
}

function ruleHtml(rule: CollabBrainRule, opts: CollabBrainWorkbenchOptions, off: string): string {
  const pinned = rule.status === 'pinned';
  const deleting = opts.deletingRuleId === rule.id;
  const buttons = deleting
    ? `<button type="button" class="wb-brain-btn is-danger" ${act('rule', rule.id, 'deleted')}${off}>确认删除</button><button type="button" class="wb-brain-btn" ${act('cancel')}>取消</button>`
    : `<button type="button" class="wb-brain-btn" ${act('rule', rule.id, pinned ? 'active' : 'pinned')}${off}>${pinned ? '取消锁定' : '锁定'}</button><button type="button" class="wb-brain-btn" ${act('rule-delete', rule.id)}${off}>删除</button>`;
  return `<li class="wb-brain-item is-${rule.status}" data-brain-rule="${esc(rule.id)}" data-patch-key="${esc(rule.id)}">
    <div class="wb-brain-main"><p>${esc(rule.summary)}</p><div class="wb-brain-facts n">${facts([
      ruleSources[rule.source],
      `<b>${ruleStatuses[rule.status]}</b>`,
      `置信度 ${percent(rule.confidence)}`,
      // 出厂先验在锁定（落库）之前，核心不累计命中
      rule.hitCount === undefined ? '命中未统计' : `命中 ${rule.hitCount} 次`,
      `证据 ${rule.evidenceEpisodeIds?.length ?? 0} 条`,
    ])}</div></div>
    ${opts.readOnly ? '' : `<div class="wb-brain-acts${deleting ? ' is-open' : ''}">${buttons}</div>`}
  </li>`;
}

function rulesSectionHtml(brain: CollabBrainOverview, opts: CollabBrainWorkbenchOptions, off: string): string {
  const rank: Record<CollabBrainRule['status'], number> = { pinned: 0, active: 1, deprecated: 2, deleted: 3 };
  const sorted = brain.rules.filter(r => r.status !== 'deleted').sort((a, b) => rank[a.status] - rank[b.status] || b.confidence - a.confidence);
  const groups: Array<[string, CollabBrainRule[]]> = [
    ['当前项目', sorted.filter(r => r.source !== 'seed' && r.scope === 'project')],
    ['全局', sorted.filter(r => r.source !== 'seed' && r.scope === 'global')],
    ['出厂先验', sorted.filter(r => r.source === 'seed')],
  ];
  return `<section class="wb-brain-sec" data-brain-sec="rules"><h3>已学经验</h3>${groups.filter(([, rules]) => rules.length).map(([label, rules]) =>
    `<h4>${label}</h4><ul class="wb-brain-list">${rules.map(r => ruleHtml(r, opts, off)).join('')}</ul>`).join('') || '<p class="wb-brain-empty">暂无规则</p>'}</section>`;
}

function routesSectionHtml(brain: CollabBrainOverview, opts: CollabBrainWorkbenchOptions, off: string): string {
  const routes = opts.routes ?? [];
  const profiles = brainRouteProfiles(brain.routeStats, opts.nowMs);
  const rows = profiles.map(p => {
    const name = engineLabel(p.engine);
    const account = p.accountId ? routes.find(r => r.engine === p.engine && r.accountId === p.accountId)?.accountLabel ?? p.accountId : '';
    const clear = p.coolingUntil && !opts.readOnly
      ? `<button type="button" class="wb-brain-btn is-accent" ${act('cooldown', p.engine, p.accountId)} aria-label="解除 ${esc(name)} ${esc(account || '全部账号')} 的冷却"${off}>解除冷却</button>`
      : '';
    return `<tr${p.coolingUntil ? ' class="is-cooling"' : ''} data-patch-key="${esc(JSON.stringify([p.engine, p.model, p.accountId ?? '']))}">
      <th scope="row"><span class="wb-brain-route"><span class="agent-engine-mark ${agentEngineClass(p.engine)}" aria-hidden="true">${agentEngineIcon(p.engine)}</span><span>${esc(name)} · ${esc(modelText(p.model))}</span></span>
        ${account || p.coolingUntil ? `<span class="wb-brain-facts">${facts([account && esc(account), p.coolingUntil && `<b>冷却至 ${esc(clock(p.coolingUntil, new Date(opts.nowMs ?? Date.now())))}</b>`])}${clear}</span>` : ''}</th>
      <td>${p.samples}</td><td>${p.hitRate === undefined ? '—' : percent(p.hitRate)}</td><td>${percent(p.reliability)}</td><td>${duration(p.latencyMs)}</td></tr>`;
  }).join('');
  return `<section class="wb-brain-sec" data-brain-sec="routes"><h3>引擎与模型画像</h3>${rows
    ? `<table class="wb-brain-table n"><thead><tr><th scope="col">模型</th><th scope="col">样本</th><th scope="col">检出率</th><th scope="col">可靠性</th><th scope="col">均耗时</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<p class="wb-brain-empty">暂无样本</p>'}</section>`;
}

function mutationHtml(m: CollabPolicyMutationRecord, opts: CollabBrainWorkbenchOptions, off: string): string {
  const report = m.replayReport;
  const button = (action: 'activate' | 'rollback' | 'reject', label: string, tone = '') =>
    `<button type="button" class="wb-brain-btn${tone}" ${act('mutation', m.id, action)}${off}>${label}</button>`;
  // 没通过离线回放门禁的版本不提供启用入口
  const canActivate = m.status !== 'active' && m.status !== 'rejected' && report?.passed !== false;
  const buttons = [
    canActivate && button('activate', '启用', ' is-accent'),
    (m.status === 'active' || m.status === 'canary') && button('rollback', '回滚'),
    (m.status === 'pending_review' || m.status === 'candidate') && button('reject', '不采用'),
  ].filter(Boolean).join('');
  return `<li class="wb-brain-item" data-brain-mutation="${esc(m.id)}" data-patch-key="${esc(m.id)}">
    <div class="wb-brain-main"><p>v${m.version} · ${mutationTargets[m.targetKind]} · ${m.scope === 'project' ? '当前项目' : '全局'}</p>
      <div class="wb-brain-facts n">${facts([`<b>${mutationStatuses[m.status]}</b>`, m.status === 'canary' && `灰测 ${m.canarySamples}/${m.canaryBudget}`, esc(clock(m.updatedAt))])}</div>
      <p class="wb-brain-note">${esc(m.rationale)}</p>
      <div class="wb-brain-facts n" data-brain-replay>${report
        ? facts([
          `TP 召回 ${percent(report.baseline.tpRecall)} → ${percent(report.candidate.tpRecall)}`,
          `FP 误触发 ${percent(report.baseline.fpRate)} → ${percent(report.candidate.fpRate)}`,
          `效用 ${report.baseline.utility.toFixed(2)} → ${report.candidate.utility.toFixed(2)}`,
          `${report.labeledSamples} 个样本`,
        ])
        : '<span>无回放报告</span>'}</div>
      ${report && !report.passed && report.reasons.length ? `<p class="wb-brain-note">${esc(report.reasons.join('；'))}</p>` : ''}
    </div>
    ${opts.readOnly || !buttons ? '' : `<div class="wb-brain-acts${m.status === 'rolled_back' ? '' : ' is-open'}">${buttons}</div>`}
  </li>`;
}

function runHtml(run: CollabDreamRunRecord, routes?: readonly Route[]): string {
  const reported = run.inputTokens !== undefined || run.outputTokens !== undefined;
  const account = run.accountId && routes?.find(r => r.accountId === run.accountId)?.accountLabel;
  const picked = run.engine ? [engineLabel(run.engine), account, run.model && modelText(run.model), run.effort].filter(Boolean).join(' · ') : '';
  const tokenText = reported
    ? `${tokenCount((run.inputTokens ?? 0) + (run.outputTokens ?? 0))} Token`
    : picked ? 'Token 未上报' : '本地蒸馏 · 0 Token';
  return `<li class="wb-brain-item is-${run.status}" data-brain-run="${esc(run.id)}" data-patch-key="${esc(run.id)}"><div class="wb-brain-main">
    <p>${esc(clock(run.startedAt))} · ${runTriggers[run.trigger]}</p>
    <div class="wb-brain-facts n">${facts([
      `<b>${runStatuses[run.status]}</b>`,
      picked && `选用 ${esc(picked)}`,
      tokenText,
      `新增 ${run.rulesAdded}`, `更新 ${run.rulesUpdated}`, `淘汰 ${run.rulesDeprecated}`,
    ])}</div>
    ${run.error || run.summary ? `<p class="wb-brain-note">${esc(run.error || run.summary)}</p>` : ''}
  </div></li>`;
}

function evolutionSectionHtml(brain: CollabBrainOverview, opts: CollabBrainWorkbenchOptions, off: string): string {
  const runs = brain.dreamRuns.slice(0, RECENT_RUNS);
  return `<section class="wb-brain-sec" data-brain-sec="evolution"><h3>进化记录</h3>
    <h4>策略版本</h4>${brain.mutations.length ? `<ul class="wb-brain-list">${brain.mutations.map(m => mutationHtml(m, opts, off)).join('')}</ul>` : '<p class="wb-brain-empty">暂无策略版本</p>'}
    <h4>最近运行</h4>${runs.length ? `<ul class="wb-brain-list">${runs.map(run => runHtml(run, brain.subscriptionRoutes)).join('')}</ul>` : '<p class="wb-brain-empty">暂无运行记录</p>'}</section>`;
}

function maintainSectionHtml(opts: CollabBrainWorkbenchOptions, off: string): string {
  const exported = opts.exported;
  return `<section class="wb-brain-sec" data-brain-sec="maintain"><h3>迁移与维护</h3>
    <div class="wb-brain-tools">
      <button type="button" class="btn-line" ${act('export', 'brain')}${off}>导出个人大脑</button>
      <button type="button" class="btn-line" ${act('export', 'playbook')}${off}>导出项目规范</button>
      <button type="button" class="btn-line" ${act('import-toggle')} aria-expanded="${Boolean(opts.importOpen)}"${off}>导入快照</button>
      <button type="button" class="btn-line" ${act('reset-ask')} aria-expanded="${Boolean(opts.resetConfirm)}"${off}>重置学习记录</button>
    </div>
    ${exported ? `<div class="wb-brain-panel" data-brain-export data-patch-key="export">
      <textarea readonly rows="8" spellcheck="false" aria-label="${exported.kind === 'playbook' ? '项目规范（.armil/collab-playbook.json）' : '个人大脑快照'}">${esc(exported.text)}</textarea>
      <div class="wb-brain-tools"><button type="button" class="btn-ink" ${act('copy')}>复制</button><button type="button" class="btn-ghost" ${act('cancel', 'export')}>收起</button></div>
    </div>` : ''}
    ${opts.importOpen ? `<div class="wb-brain-panel" data-brain-import data-patch-key="import">
      <textarea rows="8" spellcheck="false" aria-label="快照 JSON" placeholder="粘贴快照 JSON" ${act('import-text')}></textarea>
      <div class="wb-brain-tools"><button type="button" class="btn-ink" ${act('import')}${off}>导入</button><button type="button" class="btn-ghost" ${act('cancel', 'import-toggle')}>取消</button></div>
    </div>` : ''}
    ${opts.resetConfirm ? `<div class="wb-brain-panel" role="group" aria-label="确认重置" data-brain-reset-confirm data-patch-key="reset">
      <p>清空规则、画像、策略版本与协作轨迹，无法恢复。</p>
      <div class="wb-brain-tools"><button type="button" class="btn-line is-danger" ${act('reset', 'project')}${off}>清空当前项目</button><button type="button" class="btn-line is-danger" ${act('reset', 'all')}${off}>清空全部</button><button type="button" class="btn-ghost" ${act('cancel', 'reset-ask')}>取消</button></div>
    </div>` : ''}
  </section>`;
}

/** 「协作认知」工作台主体（可滚动内容 + 底部操作结果条） */
export function collabBrainWorkbenchHtml(opts: CollabBrainWorkbenchOptions): string {
  const { brain, loadError, status } = opts;
  const off = opts.disabled || opts.readOnly ? ' disabled' : '';
  const failed = loadError ? `<p class="wb-brain-error" role="alert">${esc(loadError)} <button type="button" class="wb-brain-btn is-accent" ${act('reload')}>重试</button></p>` : '';
  const body = brain
    ? `${dreamSectionHtml(brain, opts, off)}${rulesSectionHtml(brain, opts, off)}${routesSectionHtml(brain, opts, off)}${evolutionSectionHtml(brain, opts, off)}${opts.readOnly ? '' : maintainSectionHtml(opts, off)}`
    : loadError ? '' : '<div class="cv-skeleton-list" role="status" aria-label="正在读取协作认知"><div class="cv-skeleton"></div><div class="cv-skeleton"></div><div class="cv-skeleton"></div></div>';
  return `<div class="wb-dlg-scroll wb-brain" data-wb-brain><div class="wb-brain-body">${failed}${body}</div></div>
    ${status ? `<p class="wb-brain-status is-${status.tone}" role="${status.tone === 'error' ? 'alert' : 'status'}" data-brain-status>${esc(status.text)}</p>` : ''}`;
}

export type BrainClient = Pick<CoreClient,
  'patchCollaborationBrainSettings' | 'setCollaborationBrainRuleStatus' | 'decideCollaborationBrainMutation' | 'triggerCollaborationBrainDream'
  | 'clearCollaborationBrainCooldown' | 'exportCollaborationBrain' | 'importCollaborationBrain' | 'resetCollaborationBrain'>;
export interface BrainCommand { act: string; id: string; value: string }
export interface BrainResult { status?: BrainStatus; exported?: BrainExport }

const done = (text: string): BrainResult => ({ status: { tone: 'ok', text } });

/** 把一次点击 / 变更映射为核心请求；只影响界面的动作（切换视图、展开、取消等）返回 undefined。 */
export function brainRequest(
  client: BrainClient,
  cmd: BrainCommand,
  ctx: { projectId: string; routes: readonly Route[]; subscriptionRoutes?: readonly Route[] },
): Promise<BrainResult> | undefined {
  const patch = (body: Parameters<BrainClient['patchCollaborationBrainSettings']>[0]) => client.patchCollaborationBrainSettings(body).then(() => ({}));
  switch (cmd.act) {
    case 'toggle': return patch({ [cmd.id]: cmd.value === 'true' });
    case 'number': return patch({ [cmd.id]: Number(cmd.value) });
    case 'mode': return patch(cmd.id === 'local' ? { dreamUseSubscriptions: false } : {
      ...(cmd.value === 'subscription' ? { dreamUseSubscriptions: true } : {}),
      reflectorRouteMode: cmd.id === 'pinned' ? 'pinned' : 'auto_cheapest',
    });
    case 'effort': return patch({ reflectorEffort: cmd.value });
    case 'account':
    case 'route': {
      const [agentId, value, account] = JSON.parse(cmd.value) as [string, string, string?];
      const accountId = cmd.act === 'account' ? value : account;
      const routes = accountId ? ctx.subscriptionRoutes?.filter(r => !r.unavailable && r.accountId === accountId && r.agentId === agentId) ?? [] : ctx.routes;
      const model = cmd.act === 'account' ? routes[0]?.model : value;
      if (!model || (accountId && !routes.some(r => r.model === model))) return undefined;
      return patch({ reflectorRouteMode: 'pinned', reflectorAgentId: agentId, reflectorModel: model,
        ...(accountId ? { reflectorAccountId: accountId } : {}), reflectorEffort: effortsOf(routes, agentId, model)[0] ?? null });
    }
    case 'dream': return client.triggerCollaborationBrainDream(ctx.subscriptionRoutes ? ctx.projectId : undefined).then(({ run }) => run.status === 'failed'
      ? { status: { tone: 'error', text: run.error || '整理失败' } }
      : done(run.summary || '整理完成'));
    case 'rule': return client.setCollaborationBrainRuleStatus(cmd.id, cmd.value as CollabBrainRule['status']).then(() => cmd.value === 'deleted' ? done('已删除规则') : {});
    case 'cooldown': return client.clearCollaborationBrainCooldown(cmd.id, cmd.value || undefined).then(() => done('已解除冷却'));
    case 'mutation': return client.decideCollaborationBrainMutation(cmd.id, cmd.value as 'activate' | 'rollback' | 'reject').then(({ mutation }) =>
      done(`v${mutation.version} ${mutationStatuses[mutation.status]}`));
    case 'export': {
      const kind = cmd.id === 'playbook' ? 'playbook' : 'brain';
      return client.exportCollaborationBrain({ projectId: ctx.projectId, ...(kind === 'playbook' ? { playbookOnly: true } : {}) }).then(({ snapshot }) => ({
        ...done(`已导出 ${snapshot.rules.length} 条${kind === 'playbook' ? '当前项目' : '全局与当前项目'}规则`),
        exported: { kind, text: JSON.stringify(snapshot, null, 2) },
      }));
    }
    case 'import': {
      let snapshot: unknown;
      try { snapshot = JSON.parse(cmd.value); } catch { return Promise.reject(new Error('快照不是有效的 JSON')); }
      return client.importCollaborationBrain(snapshot, ctx.projectId).then(
        res => done(`已导入 ${res.importedRules} 条规则${res.skippedPinned ? `，保留 ${res.skippedPinned} 条已锁定规则` : ''}`),
        // 核心对格式错误直接返回校验明细（JSON 数组），不适合原样给用户看
        (error: Error) => { throw /^\s*\[/.test(error.message) ? new Error('快照内容不符合协作认知格式') : error; },
      );
    }
    case 'reset': return client.resetCollaborationBrain(cmd.id === 'all' ? { scope: 'all' } : { scope: 'project', projectId: ctx.projectId })
      .then(() => done(cmd.id === 'all' ? '已清空全部学习记录' : '已清空当前项目的学习记录'));
  }
  return undefined;
}
