import {
  allowedAgent, allowedRoute, choices, confirmRoute, decideRelay, faultNames, groupRoutes, matchesLocks,
  relaySteps, resolveGroupActiveRoute, routeGroupKey,
  type RelayFault, type Route, type RouteGroup, type RouteLock,
} from '../../../src/task-center/collaboration-v3.js';
import type { CollaborationPresetRecord, StageCollaborationPatch } from '../cockpit.js';
import type { CollaborationReviewerSpec, CollaborationStrategy, SessionCollaborationPolicyInput as Policy } from '../types.js';
import { esc } from './dom.js';
import { agentEngineClass, agentEngineIcon, ICONS } from './icons.js';

export type Scope = 'session' | 'new';
const titles = { root: '自主协作', lifecycle: '全流程闭环', agents: '可调用', agent: '可调用组合', relay: '故障接力', confirm: '委派前确认', limits: '上限', review: '复核偏好', all: '全部设置' };
type Page = keyof typeof titles;
const confirms = { never: '不额外确认', next: '下一次委派', model: '用到指定模型时', always: '每次委派' };
const strategies = { auto: '自主判断', verify: '指定复核', dual_review: '双引擎复核' };
const planApprovals = { auto_unless_high_risk: '高风险或有疑问时询问', always_ask: '每次执行前询问' };
const deliveryActions = { ready_for_review: '保持工作区已验证态', commit_branch: '整理到本地分支（不推送）' };
const origins = { auto: '自主发起', agent: '点名 Agent', model: '点名模型' };
const SVG_CHEV_DOWN = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5.5 7 3.5 3.5L12.5 7"/></svg>';
const entries = <T extends object>(obj: T) => Object.entries(obj) as [keyof T, string][];
const unique = (a: string[]) => [...new Set(a)];
const checked = (v: boolean) => v ? ' checked' : '';
const disabled = (v: boolean) => v ? ' disabled' : '';
const option = (v: string, label: string, picked: boolean, off = false) => `<option value="${esc(v)}"${picked ? ' selected' : ''}${disabled(off)}>${esc(label)}</option>`;
const modelLabel = (model: string) => model === 'default' ? '引擎默认' : model;
const text = (r: Route) => [modelLabel(r.model), r.effort].filter(Boolean).join(' · ');
export const routeText = (r: Route) => `${r.name} · ${text(r)} · ${r.accountLabel} · ${r.routeLabel}`;
export const routeGroupText = (g: Pick<RouteGroup, 'name' | 'model' | 'accountLabel' | 'routeLabel'>) => `${g.name} · ${modelLabel(g.model)} · ${g.accountLabel} · ${g.routeLabel}`;
const icon = (r: Pick<Route, 'engine'>) => `<span class="agent-engine-mark ${agentEngineClass(r.engine)}" aria-hidden="true">${agentEngineIcon(r.engine)}</span>`;
const link = (page: Page, label: string, summary: string) => `<button type="button" class="cv-line" data-cv-page="${page}"><span>${label}</span><span>${esc(summary)}　›</span></button>`;
const toggle = (key: string, label: string, value: boolean) => `<button type="button" class="cv-switch" role="switch" aria-label="${esc(label)}" aria-checked="${value}" data-cv-edit="${key}"></button>`;
const formatAgent = (r: Pick<Route, 'engine' | 'name'>) => `${icon(r)}<span>${esc(r.name)}</span>`;
const check = (key: string, value: string, label: string, selected: boolean) => `<label class="cv-check"><input type="checkbox" data-cv-edit="${key}" value="${esc(value)}"${checked(selected)}>${label}</label>`;
const countOf = (s?: CollaborationStrategy) => s === 'dual_review' ? 2 : s === 'verify' ? 1 : 0;
export function processOn(p: Policy): boolean { return p.processEnabled ?? (p.enabled && (!p.strategy || p.strategy === 'auto')); }

export interface CaliperStop { level: string; routeId: string }

export function parseCollabCaliperStops(raw: string | undefined): CaliperStop[] {
  if (!raw) return [];
  return raw.split(',').map(part => {
    const sep = part.indexOf(':');
    if (sep <= 0) return undefined;
    try {
      return { level: decodeURIComponent(part.slice(0, sep)), routeId: decodeURIComponent(part.slice(sep + 1)) };
    } catch { return undefined; }
  }).filter((s): s is CaliperStop => Boolean(s?.level && s?.routeId));
}

export function applyCollabCaliperVisual(track: HTMLElement, stops: readonly CaliperStop[], progress: number, snapIdx: number): void {
  const clamped = Math.max(0, Math.min(1, progress));
  const active = stops[snapIdx] ?? stops[0];
  if (!active) return;
  track.style.setProperty('--effort-p', clamped.toFixed(4));
  track.setAttribute('aria-valuenow', String(snapIdx));
  track.setAttribute('aria-valuetext', active.level);
  for (const dot of track.querySelectorAll<HTMLElement>('[data-cv-caliper-dot]')) {
    const i = Number(dot.dataset.cvCaliperDot);
    dot.classList.toggle('is-filled', i < snapIdx);
    dot.classList.toggle('is-current', i === snapIdx);
  }
  const box = track.closest<HTMLElement>('[data-cv-caliper-box]');
  if (!box) return;
  const valEl = box.querySelector<HTMLElement>('[data-cv-caliper-val]');
  if (valEl) valEl.textContent = active.level;
  for (const lbl of box.querySelectorAll<HTMLElement>('[data-cv-caliper-label]')) {
    lbl.classList.toggle('is-current', Number(lbl.dataset.cvCaliperLabel) === snapIdx);
  }
}

export interface CollabCaliperOptions {
  editKey: string;
  routes: readonly Route[];
  active: Route;
  label?: string;
  disabled?: boolean;
}

export function collabCaliperHtml(opts: CollabCaliperOptions): string {
  const items = opts.routes.filter(r => Boolean(r.effort));
  if (items.length < 2) return '';
  const idx = Math.max(0, items.findIndex(r => r.id === opts.active.id));
  const active = items[idx] ?? items[0];
  const progress = idx / (items.length - 1);
  const routePairs = items.map(r => `${encodeURIComponent(r.effort!)}:${encodeURIComponent(r.id)}`).join(',');
  const isReplace = opts.editKey === 'replace-effort';
  const btnAttr = isReplace ? 'data-cv-replace-effort' : `data-cv-edit="${esc(opts.editKey)}"`;
  return `<div class="cv-caliper" data-cv-caliper-box>
    <div class="cv-caliper-head"><span class="cv-caliper-label">${esc(opts.label ?? '推理强度')}</span><span class="cv-caliper-val" data-cv-caliper-val>${esc(active.effort!)}</span></div>
    <div class="cv-caliper-track${opts.disabled ? ' is-disabled' : ''}" tabindex="${opts.disabled ? '-1' : '0'}" role="slider" aria-label="${esc(opts.label ?? '推理强度')}"
      aria-valuemin="0" aria-valuemax="${items.length - 1}" aria-valuenow="${idx}" aria-valuetext="${esc(active.effort!)}"
      data-cv-caliper="${esc(opts.editKey)}" data-cv-caliper-routes="${esc(routePairs)}" data-cv-caliper-disabled="${opts.disabled ? 'true' : 'false'}"
      style="--effort-p:${progress.toFixed(4)}">
      <div class="cv-caliper-rail" aria-hidden="true"></div>
      <div class="cv-caliper-fill" aria-hidden="true"></div>
      <div class="cv-caliper-stops" aria-hidden="true">${items.map((_, i) => {
        const sp = i / (items.length - 1);
        return `<span class="cv-caliper-dot${i < idx ? ' is-filled' : ''}${i === idx ? ' is-current' : ''}" data-cv-caliper-dot="${i}" style="--stop-p:${sp.toFixed(4)}"></span>`;
      }).join('')}</div>
      <div class="cv-caliper-thumb" aria-hidden="true"></div>
    </div>
    <div class="cv-caliper-labels">${items.map((r, i) => {
      const sp = i / (items.length - 1);
      return `<button type="button" class="cv-effort-label${i === idx ? ' is-current' : ''}" ${btnAttr} value="${esc(r.id)}" data-cv-caliper-label="${i}" style="--stop-p:${sp.toFixed(4)}"${disabled(!!opts.disabled)}>${esc(r.effort!)}</button>`;
    }).join('')}</div>
  </div>`;
}

/** 只拷贝用户可配置项，不将旧会话的绑定、版本号或历史带到新会话；切入仅本轮临时复核时保留既有长期复核基线到 returnAfterTurn。 */
export function newPolicy(p: Policy, patch: StageCollaborationPatch = {}): Policy {
  const merged = { ...p, ...patch };
  const { strategy = 'auto', reviewers, strategyScope, allowedAgentIds, excludedAgentIds, allowedRoutes, preferredRoutes,
    confirmation, confirmModels, relayLimit, maxRecoveries, maxDelegationsPerChain, maxParallelReadonly, longRunRemindMinutes,
    lifecycleMode, lifecycleScope, planApprovalPolicy, planChallengeRequired, highRiskTriggers, deliveryAction, allowPlanWriteDelegation } = merged;
  const isFullCycle = lifecycleMode === 'full_cycle';
  const processEnabled = isFullCycle ? true : (patch.processEnabled ?? processOn(p));
  const nextScope = strategy === 'auto' ? undefined : (strategyScope ?? 'turn');
  const nextLifecycleScope = isFullCycle ? (lifecycleScope ?? 'turn') : undefined;
  const nextIsTurn = (strategy !== 'auto' && nextScope === 'turn') || (isFullCycle && nextLifecycleScope === 'turn');
  let returnAfterTurn: Policy['returnAfterTurn'];
  if (nextIsTurn) {
    if (p.strategy && p.strategy !== 'auto' && p.strategyScope === 'session') {
      returnAfterTurn = {
        enabled: true,
        strategy: p.strategy,
        strategyScope: 'session',
        reviewers: p.reviewers ?? [],
        ...(p.lifecycleMode === 'full_cycle' && p.lifecycleScope === 'session' ? { lifecycleMode: 'full_cycle', lifecycleScope: 'session' } : {}),
      };
    } else if (p.lifecycleMode === 'full_cycle' && p.lifecycleScope === 'session') {
      returnAfterTurn = {
        enabled: true,
        strategy: 'auto',
        lifecycleMode: 'full_cycle',
        lifecycleScope: 'session',
      };
    } else if (p.returnAfterTurn) {
      returnAfterTurn = {
        ...p.returnAfterTurn,
        enabled: p.returnAfterTurn.strategy !== 'auto' ? true : processEnabled,
      };
    }
  }
  return { enabled: isFullCycle || processEnabled || strategy !== 'auto', version: 3, processEnabled, strategy,
    ...(strategy === 'auto' ? {} : { strategyScope: nextScope, reviewers: reviewers ?? [] }),
    ...(lifecycleMode ? { lifecycleMode } : {}),
    ...(nextLifecycleScope ? { lifecycleScope: nextLifecycleScope } : {}),
    ...(planApprovalPolicy ? { planApprovalPolicy } : {}),
    ...(planChallengeRequired !== undefined ? { planChallengeRequired } : {}),
    ...(highRiskTriggers !== undefined ? { highRiskTriggers } : {}),
    ...(deliveryAction ? { deliveryAction } : {}),
    ...(allowPlanWriteDelegation !== undefined ? { allowPlanWriteDelegation } : {}),
    ...(returnAfterTurn ? { returnAfterTurn } : {}),
    allowedAgentIds: allowedAgentIds ?? undefined, excludedAgentIds, allowedRoutes, preferredRoutes,
    confirmation, confirmModels, relayLimit, maxRecoveries, maxDelegationsPerChain, maxParallelReadonly, longRunRemindMinutes };
}

/** 转为可持久化为新会话默认的策略快照：保留长期偏好与既有长期复核基线，绝不把「仅本轮」或另一作用域的复核污染进全局默认。 */
export function defaultPolicySnapshot(
  p: Policy,
  existingDefault?: Policy,
  options: { preserveExistingReview?: boolean } = {},
): Policy {
  let base = newPolicy(p);
  if (base.lifecycleMode === 'full_cycle' && base.lifecycleScope !== 'session') {
    const keepLifecycle = existingDefault?.lifecycleMode === 'full_cycle' && existingDefault.lifecycleScope === 'session'
      ? { lifecycleMode: 'full_cycle' as const, lifecycleScope: 'session' as const }
      : { lifecycleMode: 'standard' as const, lifecycleScope: undefined };
    base = newPolicy({ ...base, ...keepLifecycle });
  }
  const isTurnReview = Boolean(base.strategy && base.strategy !== 'auto' && base.strategyScope !== 'session');
  if (options.preserveExistingReview) {
    if (existingDefault && existingDefault.strategy && existingDefault.strategy !== 'auto' && existingDefault.strategyScope === 'session') {
      return newPolicy({ ...base, strategy: existingDefault.strategy, strategyScope: 'session', reviewers: existingDefault.reviewers ?? [] });
    }
    return newPolicy({ ...base, strategy: 'auto', strategyScope: undefined, reviewers: undefined });
  }
  if (isTurnReview) {
    if (existingDefault && existingDefault.strategy && existingDefault.strategy !== 'auto' && existingDefault.strategyScope === 'session') {
      return newPolicy({ ...base, strategy: existingDefault.strategy, strategyScope: 'session', reviewers: existingDefault.reviewers ?? [] });
    }
    const ret = !existingDefault ? p.returnAfterTurn : undefined;
    if (ret && ret.strategy !== 'auto' && ret.strategyScope === 'session') {
      return newPolicy({ ...base, strategy: ret.strategy, strategyScope: 'session', reviewers: ret.reviewers ?? [] });
    }
    return newPolicy({ ...base, strategy: 'auto', strategyScope: undefined, reviewers: undefined });
  }
  return base;
}

function pickReviewers(p: Policy, routes: Route[], strategy: CollaborationStrategy, preset?: CollaborationPresetRecord) {
  const available = choices(p, routes);
  const reviewers: CollaborationReviewerSpec[] = [];
  const used = new Set<string>();
  for (let i = 0; i < countOf(strategy); i++) {
    const slot = preset?.slots[i];
    const prior = p.reviewers?.[i];
    const eligible = available.filter(r => !used.has(r.engine));
    const r = slot ? eligible.find(r => (!slot.engine || slot.engine === r.engine) && matchesLocks(r, { agentId: slot.agentId, model: slot.model, effort: slot.effort }))
      : eligible.find(r => prior && matchesLocks(r, prior)) ?? eligible[0];
    if (!r || preset && !slot) return;
    reviewers.push(slot ? { agentId: r.agentId, model: slot.model, effort: slot.effort, focus: slot.role || undefined }
      : prior && matchesLocks(r, prior) ? prior : { agentId: r.agentId });
    used.add(r.engine);
  }
  return reviewers;
}

export function reviewChange(p: Policy, routes: Route[], strategy: CollaborationStrategy, preset?: CollaborationPresetRecord): StageCollaborationPatch | undefined {
  if (strategy === 'auto') return { strategy };
  const reviewers = pickReviewers(p, routes, strategy, preset);
  if (reviewers) return { strategy, strategyScope: preset?.defaultScope ?? 'turn', reviewers };
}

/** 编辑器只持有导航、模拟、手风琴展开态和候选，不在此维护第二份会话授权。 */
export class CollaborationPanel {
  page: Page = 'root';
  agent = '';
  private agentParent: Page = 'root';
  routes: Route[] = [];
  loading = false;
  saving = false;
  error = '';
  alsoDefault = true;
  simulate = false;
  fault: RelayFault = 'client_not_allowed';
  origin: keyof typeof origins = 'auto';
  source = '';
  expanded = false;
  expandedGroup = '';
  /** v5：核心支持协作认知且有右侧工作台可开时，规则区显示入口 */
  brainEntry = false;
  private rememberedEffort = new Map<string, string>();
  constructor(readonly scope: Scope, readonly key: string) {}

  openAgent(id: string): void {
    this.agentParent = this.page;
    this.agent = id;
    this.expandedGroup = '';
    this.page = 'agent';
  }

  toggleGroup(groupKey: string): void {
    this.expandedGroup = this.expandedGroup === groupKey ? '__none__' : groupKey;
  }

  back(): void { this.page = this.page === 'agent' ? this.agentParent : 'root'; }

  edit(p: Policy, key: string, value: string, presets: CollaborationPresetRecord[]): StageCollaborationPatch | undefined {
    const routes = this.routes;
    const agents = unique(routes.map(r => r.agentId));
    const route = routes.find(r => r.id === value);
    const flip = (list: string[], item: string) => list.includes(item) ? list.filter(x => x !== item) : [...list, item];
    switch (key) {
      case 'process': {
        const masterOn = processOn(p) || p.lifecycleMode === 'full_cycle' || Boolean(p.strategy && p.strategy !== 'auto');
        return masterOn
          ? { processEnabled: false, lifecycleMode: 'standard', strategy: 'auto' }
          : { processEnabled: true };
      }
      case 'lifecycleMode': {
        const nextOn = p.lifecycleMode !== 'full_cycle';
        return nextOn
          ? {
              lifecycleMode: 'full_cycle',
              lifecycleScope: p.lifecycleScope ?? 'turn',
              processEnabled: true,
              planApprovalPolicy: p.planApprovalPolicy ?? 'auto_unless_high_risk',
              planChallengeRequired: p.planChallengeRequired ?? true,
              deliveryAction: p.deliveryAction ?? 'ready_for_review',
            }
          : { lifecycleMode: 'standard' };
      }
      case 'lifecycleScope': return { lifecycleScope: value === 'session' ? 'session' : 'turn' };
      case 'planApprovalPolicy': return { planApprovalPolicy: value === 'always_ask' ? 'always_ask' : 'auto_unless_high_risk' };
      case 'planChallengeRequired': return { planChallengeRequired: !(p.planChallengeRequired ?? true) };
      case 'deliveryAction': return { deliveryAction: value === 'commit_branch' ? 'commit_branch' : 'ready_for_review' };
      case 'allowPlanWriteDelegation': return { allowPlanWriteDelegation: !p.allowPlanWriteDelegation };
      case 'sim': this.simulate = !this.simulate; break;
      case 'fault': this.fault = value as RelayFault; break;
      case 'origin': this.origin = value as typeof this.origin; break;
      case 'source': this.source = value; break;
      case 'more': this.expanded = true; break;
      case 'inherit': return p.allowedAgentIds ? { allowedAgentIds: null, excludedAgentIds: unique([...(p.excludedAgentIds ?? []), ...agents.filter(a => !allowedAgent(p, a))]) }
        : { allowedAgentIds: agents.filter(a => allowedAgent(p, a)) };
      case 'agent': {
        const allow = !allowedAgent(p, value);
        const included = agents.filter(a => a === value ? allow : allowedAgent(p, a));
        return { allowedAgentIds: p.allowedAgentIds || !included.length ? unique([...(p.allowedAgentIds ?? []).filter(a => !agents.includes(a)), ...included]) : null,
          excludedAgentIds: allow ? (p.excludedAgentIds ?? []).filter(id => id !== value) : unique([...(p.excludedAgentIds ?? []), value]) };
      }
      case 'route': if (route) {
        const agentRoutes = routes.filter(r => r.agentId === route.agentId);
        const group = groupRoutes(agentRoutes).find(g => g.key === routeGroupKey(route));
        const groupIds = new Set((group?.routes ?? [route]).map(r => r.id));
        const ids = p.allowedRoutes?.[route.agentId] ?? agentRoutes.map(r => r.id);
        const wasAllowed = [...groupIds].some(id => ids.includes(id));
        if (wasAllowed) {
          if (group) {
            const allowedInGroup = group.routes.filter(r => ids.includes(r.id));
            if (allowedInGroup.length === 1) this.rememberedEffort.set(group.key, allowedInGroup[0].id);
            if (this.expandedGroup === group.key) this.expandedGroup = '__none__';
          }
          return { allowedRoutes: { ...p.allowedRoutes, [route.agentId]: ids.filter(x => !groupIds.has(x)) } };
        }
        const rememberedId = group ? this.rememberedEffort.get(group.key) : undefined;
        const addIds = rememberedId && groupIds.has(rememberedId) ? [rememberedId] : [...groupIds];
        if (group && group.routes.length > 1 && !group.unavailable) this.expandedGroup = group.key;
        return { allowedRoutes: { ...p.allowedRoutes, [route.agentId]: unique([...ids, ...addIds]) } };
      } break;
      case 'effort': if (route) {
        const agentRoutes = routes.filter(r => r.agentId === route.agentId);
        const group = groupRoutes(agentRoutes).find(g => g.key === routeGroupKey(route));
        const groupIds = new Set((group?.routes ?? [route]).map(r => r.id));
        const ids = p.allowedRoutes?.[route.agentId] ?? agentRoutes.map(r => r.id);
        const nextIds = unique([...ids.filter(x => !groupIds.has(x)), route.id]);
        if (group) {
          this.rememberedEffort.set(group.key, route.id);
          this.expandedGroup = group.key;
        }
        const prevPref = p.preferredRoutes?.[route.agentId];
        const updatePref = Boolean(prevPref && groupIds.has(prevPref));
        return {
          allowedRoutes: { ...p.allowedRoutes, [route.agentId]: nextIds },
          ...(updatePref ? { preferredRoutes: { ...p.preferredRoutes, [route.agentId]: route.id } } : {}),
        };
      } break;
      case 'prefer': if (route) return { preferredRoutes: { ...p.preferredRoutes, [route.agentId]: value } }; break;
      case 'relay': return { relayLimit: (p.relayLimit ?? 4) >= 0 ? -1 : 4 };
      case 'relayLimit': case 'maxRecoveries': case 'maxDelegationsPerChain': case 'maxParallelReadonly': case 'longRunRemindMinutes':
        if (value !== '' && Number.isInteger(Number(value))) return { [key]: Number(value) }; break;
      case 'confirmation': return { confirmation: value as Policy['confirmation'] };
      case 'model': return { confirmModels: flip(p.confirmModels ?? [], value) };
      case 'strategy': return reviewChange(p, routes, value as CollaborationStrategy);
      case 'scope': return { strategyScope: value === 'session' ? 'session' : 'turn' };
      case 'preset': {
        const preset = presets.find(x => x.id === value);
        if (preset) return reviewChange(p, routes, preset.strategy, preset);
        break;
      }
      case 'review0': case 'review1': {
        const i = key === 'review0' ? 0 : 1;
        const reviewers = [...(p.reviewers ?? [])];
        const agentId = route?.agentId ?? value.slice(1);
        reviewers[i] = { agentId, focus: reviewers[i]?.focus, ...(route ? { model: route.model === 'default' ? undefined : route.model,
          effort: route.effort, accountId: route.accountId, routeLabel: route.routeLabel } : {}) };
        return { reviewers };
      }
      case 'reviewEffort0': case 'reviewEffort1': {
        const i = key === 'reviewEffort0' ? 0 : 1;
        if (!route) break;
        const reviewers = [...(p.reviewers ?? [])];
        reviewers[i] = {
          ...(reviewers[i] ?? { agentId: route.agentId }),
          agentId: route.agentId,
          model: route.model === 'default' ? undefined : route.model,
          effort: route.effort,
          accountId: route.accountId,
          routeLabel: route.routeLabel,
        };
        return { reviewers };
      }
    }
  }

  private resources(p: Policy, all: boolean): string {
    const agents = [...new Map(this.routes.map(r => [r.agentId, r])).values()];
    const rows = agents.map(r => {
      const on = allowedAgent(p, r.agentId);
      const count = groupRoutes(choices(p, this.routes, { agentId: r.agentId })).length;
      const row = `${check('agent', r.agentId, formatAgent(r), on)}<span>${count} 可用 · L${r.tier}</span>`;
      return all ? `<div class="cv-line">${row}</div>${on ? this.combinations(p, r.agentId, true) : ''}`
        : `<div class="cv-line">${row}<button type="button" data-cv-agent="${esc(r.agentId)}">组合 ›</button></div>`;
    }).join('');
    return `<div class="cv-line"><strong>新启用的 Agent 自动加入</strong>${toggle('inherit', '新启用的 Agent 自动加入', !p.allowedAgentIds)}</div>${rows}`;
  }

  private combinations(p: Policy, id: string, inSheet = false): string {
    const agentRoutes = this.routes.filter(r => r.agentId === id);
    if (!agentRoutes.length) return this.loading ? this.skeletonRows() : '<p>当前项目没有该 Agent 的可用配置。</p>';
    const groups = groupRoutes(agentRoutes);
    const first = choices(p, agentRoutes)[0];
    const firstGroupKey = first ? routeGroupKey(first) : undefined;
    const expandable = (g: RouteGroup) => g.routes.filter(r => Boolean(r.effort)).length > 1 && !g.unavailable;
    let activeExpandedKey: string | undefined;
    if (this.expandedGroup && this.expandedGroup !== '__none__') {
      if (groups.some(g => g.key === this.expandedGroup && expandable(g))) {
        activeExpandedKey = this.expandedGroup;
      }
    } else if (!inSheet && this.page === 'agent' && this.expandedGroup !== '__none__') {
      const preferredGroup = groups.find(g => g.key === firstGroupKey && expandable(g)) ?? groups.find(expandable);
      if (preferredGroup) activeExpandedKey = preferredGroup.key;
    }

    const header = !inSheet && this.page === 'agent'
      ? `<div class="cv-line cv-top-allow">${check('agent', id, '允许调用', allowedAgent(p, id))}<span>L${agentRoutes[0].tier} · ${['','沙箱','主机拦截','事后核验'][agentRoutes[0].tier]}</span></div>`
      : '';
    const rows = groups.map(g => {
      const active = resolveGroupActiveRoute(p, g);
      const isAllowed = g.routes.some(r => allowedRoute(p, r));
      const isPreferred = g.routes.some(r => p.preferredRoutes?.[id] === r.id);
      const canExpand = expandable(g);
      const isExpanded = canExpand && activeExpandedKey === g.key;
      const canPrefer = !isPreferred && isAllowed && !g.unavailable;
      const badge = isPreferred ? '首选' : firstGroupKey === g.key ? '默认请求' : '';
      const name = modelLabel(g.model);
      const details = `${esc(g.accountLabel)} · ${esc(g.routeLabel)}${g.unverified ? ' · 未验证' : ''}${g.cannotPinModel ? ' · 无法指定模型' : ''}`;
      const extra = g.unavailable ? `<span class="cv-note">${esc(g.unavailable)}${g.restrictedSince ? ` · ${esc(new Date(g.restrictedSince).toLocaleString())}` : ''}</span>` : '';
      const mainBody = `<span class="cv-model-name">${esc(name)}</span><small class="cv-row-meta">${details}</small>${extra}`;
      const mainEl = canExpand
        ? `<button type="button" class="cv-row-main" data-cv-toggle-group="${esc(g.key)}" aria-expanded="${isExpanded}">${mainBody}</button>`
        : `<span class="cv-row-main">${mainBody}</span>`;
      const effortTrigger = canExpand
        ? `<button type="button" class="cv-effort-trigger" data-cv-toggle-group="${esc(g.key)}" aria-expanded="${isExpanded}" aria-label="${esc(name)} 推理强度 ${esc(active.effort ?? '')}">${!isExpanded && active.effort ? `<span class="cv-effort-readout">${esc(active.effort)}</span>` : ''}<span class="cv-chev" aria-hidden="true">${SVG_CHEV_DOWN}</span></button>`
        : active.effort
          ? `<span class="cv-effort-readout">${esc(active.effort)}</span>`
          : !g.unavailable ? '<span class="cv-effort-fixed">固定</span>' : '';
      const drawer = isExpanded
        ? `<div class="cv-inline-drawer" data-cv-drawer="${esc(g.key)}">${collabCaliperHtml({ editKey: 'effort', routes: g.routes, active })}${canPrefer ? `<div class="cv-inline-foot"><button type="button" class="cv-prefer-btn" data-cv-edit="prefer" value="${esc(active.id)}">设为默认请求</button></div>` : ''}</div>`
        : '';
      return `<div class="cv-item cv-choice${isExpanded ? ' is-expanded' : ''}${g.unavailable ? ' is-disabled' : ''}" data-cv-group-row="${esc(g.key)}">
        <div class="cv-row">
          <input type="checkbox" class="cv-cb" data-cv-edit="route" value="${esc(active.id)}"${checked(isAllowed)} aria-label="允许 ${esc(name)}">
          ${mainEl}
          <span class="cv-row-right">${badge ? `<small class="cv-badge-pref">${badge}</small>` : ''}${canPrefer && !isExpanded ? `<button type="button" class="cv-prefer-btn" data-cv-edit="prefer" value="${esc(active.id)}">设为默认</button>` : ''}${effortTrigger}</span>
        </div>${drawer}</div>`;
    }).join('');
    return header + rows + `<button type="button" class="cv-link" data-open-engines-view="${esc(agentRoutes[0].engine)}">在接入中心管理 ${esc(agentRoutes[0].name)} 账号 ↗</button>`;
  }

  private skeletonRows(): string {
    return '<div class="cv-skeleton-list" aria-hidden="true"><div class="cv-skeleton"></div><div class="cv-skeleton"></div></div>';
  }

  private root(p: Policy) {
    const agents = unique(this.routes.map(r => r.agentId)).filter(id => allowedAgent(p, id));
    const skip = unique(this.routes.filter(r => allowedRoute(p, r) && r.unavailable).map(r => `${r.accountLabel} · ${r.routeLabel}（${r.unavailable}）`));
    const rows = agents.slice(0, this.expanded ? undefined : 5).map(id => {
      const r = choices(p, this.routes, { agentId: id })[0];
      const agent = r ?? this.routes.find(a => a.agentId === id)!;
      return `<button type="button" class="cv-line cv-default" data-cv-agent="${esc(id)}" title="${esc(r ? routeText(r) : '无可用组合')}"><span>${formatAgent(agent)}</span><span>${r ? `${esc(text(r))}<small>${esc(r.accountLabel)} · ${esc(r.routeLabel)}${r.unverified ? ' · 未验证' : ''}${r.cannotPinModel ? ' · 无法指定模型' : ''}${confirmRoute(p, r) ? ' · 先确认' : ''}</small>` : '无可用组合'}</span>›</button>`;
    }).join('');
    const more = agents.length > 5 && !this.expanded ? `<button type="button" class="cv-link" data-cv-edit="more">还有 ${agents.length - 5} 个</button>` : '';
    const coldEmpty = !rows && this.loading && !this.routes.length ? this.skeletonRows() : '';
    return `${link('agents', '默认请求', `可调用 · ${agents.length} 个 Agent`)}${rows || coldEmpty || (!this.loading ? '<p>没有已允许的 Agent。</p>' : '')}${more}
      ${skip.length ? `<small class="cv-skip" title="${esc(skip.join('；'))}">跳过 ${esc(skip.join('；'))}</small>` : ''}
      <div class="cv-rule">${link('review', '复核偏好', reviewLabel(p))}${link('relay', '故障接力', relayLabel(p))}${link('confirm', '委派前确认', confirms[p.confirmation ?? 'never'])}${link('limits', '上限', `每链 ${p.maxDelegationsPerChain ?? 6} 次 · 只读并发 ${p.maxParallelReadonly ?? 3}`)}${this.brainEntry ? '<button type="button" class="cv-line" data-brain-act="open"><span>协作认知 · Dream</span><span>›</span></button>' : ''}</div>`;
  }

  private lifecycle(p: Policy) {
    const on = p.lifecycleMode === 'full_cycle';
    const approval = p.planApprovalPolicy ?? 'auto_unless_high_risk';
    const delivery = p.deliveryAction ?? 'ready_for_review';
    return `<div class="cv-line"><strong>全流程闭环（分析 → 执行 → 验收）</strong>${toggle('lifecycleMode', '全流程闭环', on)}</div>
      ${on ? `<div class="cv-options"><button type="button" data-cv-edit="lifecycleScope" value="turn" aria-pressed="${p.lifecycleScope !== 'session'}">仅本轮</button><button type="button" data-cv-edit="lifecycleScope" value="session" aria-pressed="${p.lifecycleScope === 'session'}">持续生效</button></div>
      <label class="cv-line">方案风险门控<select data-cv-edit="planApprovalPolicy">${entries(planApprovals).map(([k, v]) => option(k, v, approval === k)).join('')}</select></label>
      <div class="cv-line"><span>跨引擎方案质疑</span>${toggle('planChallengeRequired', '跨引擎方案质疑', p.planChallengeRequired ?? true)}</div>
      <label class="cv-line">交付边界<select data-cv-edit="deliveryAction">${entries(deliveryActions).map(([k, v]) => option(k, v, delivery === k)).join('')}</select></label>
      <div class="cv-line"><span>已批方案内免确认写委派</span>${toggle('allowPlanWriteDelegation', '已批方案内免确认写委派', Boolean(p.allowPlanWriteDelegation))}</div>` : ''}`;
  }

  private relay(p: Policy) {
    const limit = p.relayLimit ?? 4;
    const options = choices(p, this.routes);
    const grouped = groupRoutes(options).map(g => options.find(r => routeGroupKey(r) === g.key) ?? g.routes[0]);
    const source = grouped.find(r => r.id === this.source) ?? options.find(r => r.id === this.source) ?? grouped[0];
    const locks: RouteLock = this.origin === 'agent' ? { agentId: source?.agentId } : this.origin === 'model' ? { model: source?.model } : {};
    const plan = this.simulate && source ? decideRelay(p, this.routes, source, this.fault, locks) : undefined;
    const table = relaySteps.map((name, i) => {
      const cell = (col: keyof typeof origins) => {
        const on = i <= limit && (p.maxRecoveries ?? 2) > 0 && !(col === 'agent' && i === 4 || col === 'model' && i === 3);
        const cls = plan?.step === i && this.origin === col ? ' class="cv-hit"' : '';
        const label = on ? col === 'model' && i === 4 ? '限同模型' : '自动' : '先问';
        return col === 'auto' ? `<td${cls}><button type="button" aria-label="最多${name}" data-cv-edit="relayLimit" aria-pressed="${limit === i}" value="${i}">${label}</button></td>` : `<td${cls}>${label}</td>`;
      };
      return `<tr><th scope="row">${name}</th>${cell('auto')}${cell('agent')}${cell('model')}</tr>`;
    }).join('');
    const exhaustedHit = (col: keyof typeof origins) => plan && plan.step === undefined && this.origin === col ? ' class="cv-hit"' : '';
    return `<div class="cv-line"><strong>自动接力</strong>${toggle('relay', '自动接力', limit >= 0)}</div>
      <table class="cv-table"><thead><tr><th>变化</th><th>自主发起</th><th title="点名对象锁定">点名 Agent</th><th title="点名模型锁定">点名模型</th></tr></thead><tbody>${table}<tr><th>仍未成功</th><td${exhaustedHit('auto')}>交回主控</td><td${exhaustedHit('agent')}>等你决定</td><td${exhaustedHit('model')}>等你决定</td></tr></tbody></table>
      <small>点名列已锁定。未锁定的维度仍受预确认与授权限制。</small>
      ${numberInput('maxRecoveries','每轮自动恢复次数',p.maxRecoveries ?? 2,0,6)}
      <button type="button" class="cv-line" data-cv-edit="sim" aria-expanded="${this.simulate}">模拟一次故障<span>${this.simulate ? '收起' : '展开'} ›</span></button>
      ${this.simulate ? `<div class="cv-sim"><select aria-label="模拟起点" data-cv-edit="source">${grouped.map(r => option(r.id, routeText(r), r === source)).join('')}</select>
      <div class="cv-line"><select aria-label="故障类型" data-cv-edit="fault">${entries(faultNames).map(([k,v]) => option(k,v,this.fault === k)).join('')}</select><select aria-label="发起来源" data-cv-edit="origin">${entries(origins).map(([k,v]) => option(k,v,this.origin === k)).join('')}</select></div>
      <p role="status">${esc(plan?.reason ?? '没有获准且可用的起点')}${plan?.next?.effort ? ` · ${esc(plan.next.effort)}` : ''}</p><small>假定只读执行已安全停止，无副作用。模拟不发出请求。</small></div>` : ''}`;
  }

  private review(p: Policy, presets: CollaborationPresetRecord[]) {
    const strategy = p.strategy ?? 'auto';
    const available = choices(p, this.routes);
    const groups = groupRoutes(available);
    const slots = Array.from({ length: countOf(strategy) }, (_, i) => {
      const spec = p.reviewers?.[i];
      const other = countOf(strategy) === 2 ? available.find(r => r.agentId === p.reviewers?.[1 - i]?.agentId)?.engine : undefined;
      const restricted = spec && (spec.model || spec.effort || spec.accountId || spec.routeLabel);
      const selected = spec && available.find(r => matchesLocks(r, spec));
      const selectedGroup = restricted && selected ? groups.find(g => g.key === routeGroupKey(selected)) : undefined;
      const agents = [...new Map(available.map(r => [r.agentId, r])).values()];
      const caliper = selectedGroup && selected && selectedGroup.routes.filter(r => Boolean(r.effort)).length > 1
        ? `<div class="cv-slot-caliper">${collabCaliperHtml({ editKey: `reviewEffort${i}`, routes: selectedGroup.routes, active: selected })}</div>`
        : '';
      return `<div class="cv-slot"><label class="cv-slot-label">复核 ${i + 1}${spec?.focus ? ' · ' + esc(spec.focus) : ''}<select data-cv-edit="review${i}">
        ${!selected ? option('', `${spec?.agentId ?? '未指定'} · 请选择可用对象`, true, true) : ''}
        ${agents.map(r => option('@'+r.agentId, `${r.name} · 按授权选模型`, !restricted && spec?.agentId === r.agentId, r.engine === other)).join('')}
        ${groups.map(g => {
          const picked = selectedGroup === g && selected ? selected : resolveGroupActiveRoute(p, g);
          return option(picked.id, routeGroupText(g), !!restricted && selectedGroup === g, g.engine === other);
        }).join('')}</select></label>${caliper}</div>`;
    }).join('');
    return `<div class="cv-options">${entries(strategies).map(([k,v]) => `<button type="button" data-cv-edit="strategy" value="${k}" aria-pressed="${strategy === k}"${disabled(!pickReviewers(p, this.routes, k))}>${v}</button>`).join('')}</div>
      ${slots ? `${slots}<div class="cv-options"><button type="button" data-cv-edit="scope" value="turn" aria-pressed="${p.strategyScope !== 'session'}">仅本轮</button><button type="button" data-cv-edit="scope" value="session" aria-pressed="${p.strategyScope === 'session'}">持续生效</button></div>` : '<p>由主 Agent 判断是否需要独立复核。</p>'}
      ${presets.length ? `<label class="cv-slot">分工预设<select data-cv-edit="preset"><option value="">选择预设</option>${presets.map(preset => option(preset.id,preset.name,false,!pickReviewers(p,this.routes,preset.strategy,preset))).join('')}</select></label>` : ''}
      ${!pickReviewers(p,this.routes,'dual_review') ? '<small>双引擎复核需要两个不同且已授权的引擎。</small>' : ''}`;
  }

  html(p: Policy, presets: CollaborationPresetRecord[], sheet = false): string {
    const page = sheet ? 'all' : this.page;
    const all = page === 'all';
    const section = (key: Page, render: () => string) => page === key || all && key !== 'agent' && key !== 'root'
      ? `<section>${all ? `<h4>${titles[key]}</h4>` : ''}${render()}</section>` : '';
    const models = unique(this.routes.filter(r => allowedRoute(p,r)).map(r => r.model));
    const confirmation = p.confirmation ?? 'never';
    const writeRule = p.lifecycleMode === 'full_cycle'
      ? '全流程下，写任务须开启方案内免确认并绑定已批准的子任务，才可免去启动确认。'
      : '主会话选「全量放开」时，授权内的写任务可直接启动，执行方向由 Agent 自行判断。';
    const header = page === 'agent' ? this.routes.find(r => r.agentId === this.agent)?.name : titles[page];
    const coldLoading = this.loading && !this.routes.length;
    const masterOn = processOn(p) || p.lifecycleMode === 'full_cycle' || Boolean(p.strategy && p.strategy !== 'auto');
    const showLifecycleInAll = all && p.lifecycleMode === 'full_cycle';
    return `<div class="cv-settings${all ? ' cv-sheet' : ''}" data-cv-settings="${page}">
      <div class="cv-line cv-title">${!sheet && page !== 'root' ? '<button type="button" data-cv-page="back" aria-label="上一级">‹</button>' : ''}<strong>${esc(header)}</strong>${page === 'root' || all ? toggle('process','自主协作', masterOn) : ''}${sheet ? '' : '<button type="button" data-cv-page="close" aria-label="关闭设置">×</button>'}</div>
      ${coldLoading ? '<small role="status">正在读取可用组合…</small>' : ''}${this.error ? `<p role="alert">${esc(this.error)} <button type="button" data-cv-page="reload">刷新</button></p>` : ''}
      <fieldset${disabled(coldLoading)}>
      ${section('root',()=>this.root(p))}${page === 'lifecycle' || showLifecycleInAll ? `<section>${all ? `<h4>${titles.lifecycle}</h4>` : ''}${this.lifecycle(p)}</section>` : ''}${section('agents',()=>this.resources(p,all))}${section('agent',()=>this.combinations(p,this.agent))}${section('relay',()=>this.relay(p))}
      ${section('confirm',()=>`<label class="cv-line">只读与可写委派<select data-cv-edit="confirmation">${entries(confirms).map(([k,v])=>option(k,v,confirmation === k)).join('')}</select></label>${confirmation === 'model' ? models.map(m=>check('model',m,esc(m),p.confirmModels?.includes(m) ?? false)).join('') : ''}<small>${writeRule} 这里指定的确认和安全检查仍生效。</small>`)}
      ${section('limits',()=>`${numberInput('maxDelegationsPerChain','每链委派次数',p.maxDelegationsPerChain ?? 6,1,50)}${numberInput('maxParallelReadonly','同时只读任务',p.maxParallelReadonly ?? 3,1,3)}${numberInput('longRunRemindMinutes','长时提醒（分钟，0 关闭）',p.longRunRemindMinutes ?? 30,0,1440)}<small>委派仅一层，子任务不能继续委派。</small>`)}
      ${section('review',()=>this.review(p,presets))}</fieldset>
      <div class="cv-line cv-end">${check('defaults','', '同步为新会话默认',this.alsoDefault)}${!all ? '<button type="button" class="cv-link" data-cv-page="all">全部设置 ›</button>' : ''}</div></div>`;
  }
}

function numberInput(key: string, label: string, v: number, min: number, max: number) {
  return `<label class="cv-line">${label}<input type="number" data-cv-edit="${key}" value="${v}" min="${min}" max="${max}" required></label>`;
}
export function reviewLabel(p: Policy) {
  if (!p.strategy || p.strategy === 'auto') return '自主判断';
  const scope = p.strategyScope === 'session' ? '持续' : '仅本轮';
  return `${strategies[p.strategy]} · ${scope}`;
}
export function lifecycleLabel(p: Policy) {
  if (p.lifecycleMode !== 'full_cycle') return '关闭（轻量模式）';
  return p.lifecycleScope === 'session' ? '开启 · 持续生效' : '开启 · 仅本轮';
}
export function relayLabel(p: Policy) {
  return (p.relayLimit ?? 4) < 0 || p.maxRecoveries === 0 ? '关闭' : `${relaySteps[p.relayLimit ?? 4]} · 每轮 ${p.maxRecoveries ?? 2} 次`;
}
export function settingsButtons(p: Policy, scope: Scope, open: boolean, panel: CollaborationPanel, presets: CollaborationPresetRecord[], off: boolean) {
  const review = p.strategy && p.strategy !== 'auto';
  const active = processOn(p) || p.lifecycleMode === 'full_cycle' || Boolean(review);
  const label = review ? `自主协作 · ${strategies[p.strategy!]}` : '自主协作';
  return `<div class="cv-buttons" data-collab-control="${scope}">
    <button type="button" data-cv-open="root" data-collab-open-popover="${scope}" aria-pressed="${active}" aria-expanded="${open}"${disabled(off)}>${ICONS.collab}${esc(label)}</button>
    ${open ? `<div class="collab-popover cv-popover" role="dialog" aria-label="协作设置" data-collab-popover="${scope}">${panel.html(p,presets)}</div>` : ''}</div>`;
}
