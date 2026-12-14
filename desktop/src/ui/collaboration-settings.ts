import {
  allowedAgent, allowedRoute, choices, confirmRoute, decideRelay, faultNames, matchesLocks, relaySteps,
  type RelayFault, type Route, type RouteLock,
} from '../../../src/task-center/collaboration-v3.js';
import type { CollaborationPresetRecord, StageCollaborationPatch } from '../cockpit.js';
import type { CollaborationReviewerSpec, CollaborationStrategy, SessionCollaborationPolicyInput as Policy } from '../types.js';
import { esc } from './dom.js';
import { agentEngineClass, agentEngineIcon, ICONS } from './icons.js';

export type Scope = 'session' | 'new';
const titles = { root: '自主协作', agents: '可调用', agent: '可调用组合', relay: '故障接力', confirm: '委派前确认', limits: '上限', review: '交付复核', all: '全部设置' };
type Page = keyof typeof titles;
const confirms = { never: '不打扰', next: '下一次委派', model: '用到指定模型时', always: '每次委派' };
const strategies = { auto: '自主判断', verify: '指定复核', dual_review: '双引擎复核' };
const origins = { auto: '自主发起', agent: '点名 Agent', model: '点名模型' };
const entries = <T extends object>(obj: T) => Object.entries(obj) as [keyof T, string][];
const unique = (a: string[]) => [...new Set(a)];
const checked = (v: boolean) => v ? ' checked' : '';
const disabled = (v: boolean) => v ? ' disabled' : '';
const option = (v: string, label: string, picked: boolean, off = false) => `<option value="${esc(v)}"${picked ? ' selected' : ''}${disabled(off)}>${esc(label)}</option>`;
const text = (r: Route) => [r.model === 'default' ? '引擎默认' : r.model, r.effort].filter(Boolean).join(' · ');
export const routeText = (r: Route) => `${r.name} · ${text(r)} · ${r.accountLabel} · ${r.routeLabel}`;
const icon = (r: Route) => `<span class="agent-engine-mark ${agentEngineClass(r.engine)}" aria-hidden="true">${agentEngineIcon(r.engine)}</span>`;
const link = (page: Page, label: string, summary: string) => `<button type="button" class="cv-line" data-cv-page="${page}"><span>${label}</span><span>${esc(summary)}　›</span></button>`;
const toggle = (key: string, label: string, value: boolean) => `<button type="button" class="cv-switch" role="switch" aria-label="${esc(label)}" aria-checked="${value}" data-cv-edit="${key}"></button>`;
const formatAgent = (r: Route) => `${icon(r)}<span>${esc(r.name)}</span>`;
const check = (key: string, value: string, label: string, selected: boolean) => `<label class="cv-check"><input type="checkbox" data-cv-edit="${key}" value="${esc(value)}"${checked(selected)}>${label}</label>`;
const countOf = (s?: CollaborationStrategy) => s === 'dual_review' ? 2 : s === 'verify' ? 1 : 0;
export function processOn(p: Policy): boolean { return p.processEnabled ?? (p.enabled && (!p.strategy || p.strategy === 'auto')); }

/** 只拷贝用户可配置项，不将旧会话的绑定、恢复目标、版本号或历史带到新会话。 */
export function newPolicy(p: Policy, patch: StageCollaborationPatch = {}): Policy {
  const merged = { ...p, ...patch };
  const { strategy = 'auto', reviewers, strategyScope, allowedAgentIds, excludedAgentIds, allowedRoutes, preferredRoutes,
    confirmation, confirmModels, relayLimit, maxRecoveries, maxDelegationsPerChain, maxParallelReadonly, longRunRemindMinutes } = merged;
  const processEnabled = patch.processEnabled ?? processOn(p);
  return { enabled: processEnabled || strategy !== 'auto', version: 3, processEnabled, strategy,
    ...(strategy === 'auto' ? {} : { strategyScope: strategyScope ?? 'turn', reviewers: reviewers ?? [] }),
    allowedAgentIds: allowedAgentIds ?? undefined, excludedAgentIds, allowedRoutes, preferredRoutes,
    confirmation, confirmModels, relayLimit, maxRecoveries, maxDelegationsPerChain, maxParallelReadonly, longRunRemindMinutes };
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

/** 编辑器只持有导航、模拟和候选，不在此维护第二份会话授权。 */
export class CollaborationPanel {
  page: Page = 'root';
  agent = '';
  private agentParent: Page = 'root';
  routes: Route[] = [];
  loading = false;
  saving = false;
  error = '';
  alsoDefault = false;
  simulate = false;
  fault: RelayFault = 'client_not_allowed';
  origin: keyof typeof origins = 'auto';
  source = '';
  expanded = false;
  constructor(readonly scope: Scope, readonly key: string) {}

  openAgent(id: string): void {
    this.agentParent = this.page;
    this.agent = id;
    this.page = 'agent';
  }

  back(): void { this.page = this.page === 'agent' ? this.agentParent : 'root'; }

  edit(p: Policy, key: string, value: string, presets: CollaborationPresetRecord[]): StageCollaborationPatch | undefined {
    const routes = this.routes;
    const agents = unique(routes.map(r => r.agentId));
    const route = routes.find(r => r.id === value);
    const flip = (list: string[], item: string) => list.includes(item) ? list.filter(x => x !== item) : [...list, item];
    switch (key) {
      case 'process': return { processEnabled: !processOn(p) };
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
        const ids = p.allowedRoutes?.[route.agentId] ?? routes.filter(r => r.agentId === route.agentId).map(r => r.id);
        return { allowedRoutes: { ...p.allowedRoutes, [route.agentId]: flip(ids, value) } };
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
    }
  }

  private resources(p: Policy, all: boolean): string {
    const agents = [...new Map(this.routes.map(r => [r.agentId, r])).values()];
    const rows = agents.map(r => {
      const on = allowedAgent(p, r.agentId);
      const count = choices(p, this.routes, { agentId: r.agentId }).length;
      const row = `${check('agent', r.agentId, formatAgent(r), on)}<span>${count} 可用 · L${r.tier}</span>`;
      return all ? `<div class="cv-line">${row}</div>${on ? this.combinations(p, r.agentId) : ''}`
        : `<div class="cv-line">${row}<button type="button" data-cv-agent="${esc(r.agentId)}">组合 ›</button></div>`;
    }).join('');
    return `<div class="cv-line"><strong>新启用的 Agent 自动加入</strong>${toggle('inherit', '新启用的 Agent 自动加入', !p.allowedAgentIds)}</div>${rows}`;
  }

  private combinations(p: Policy, id: string): string {
    const routes = this.routes.filter(r => r.agentId === id);
    if (!routes.length) return '<p>当前项目没有该 Agent 的可用配置。</p>';
    const first = choices(p, routes)[0];
    const header = this.page === 'agent' ? `<div class="cv-line">${check('agent', id, '允许调用', allowedAgent(p, id))}<span>L${routes[0].tier} · ${['','沙箱','主机拦截','事后核验'][routes[0].tier]}</span></div>` : '';
    const rows = routes.map(r => {
      const preferred = p.preferredRoutes?.[id] === r.id;
      const details = `${esc(r.accountLabel)} · ${esc(r.routeLabel)}${r.unverified ? ' · 未验证' : ''}${r.cannotPinModel ? ' · 无法指定模型' : ''}`;
      const extra = r.unavailable ? `<span class="cv-note">${esc(r.unavailable)}${r.restrictedSince ? ` · ${esc(new Date(r.restrictedSince).toLocaleString())}` : ''}</span>` : '';
      const label = `<span>${esc(text(r))}<small>${details}</small>${extra}</span>`;
      const badge = preferred ? '首选' : first === r ? '默认请求' : '';
      return `<div class="cv-line cv-choice">${check('route', r.id, label, p.allowedRoutes?.[id]?.includes(r.id) ?? true)}${badge ? `<small>${badge}</small>` : ''}${!preferred && allowedRoute(p, r) && !r.unavailable ? `<button type="button" data-cv-edit="prefer" value="${esc(r.id)}">设为默认</button>` : ''}</div>`;
    }).join('');
    return header + rows + `<button type="button" class="cv-link" data-open-engines-view="${esc(routes[0].engine)}">在接入中心管理 ${esc(routes[0].name)} 账号 ↗</button>`;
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
    return `${link('agents', '默认请求', `可调用 · ${agents.length} 个 Agent`)}${rows || (!this.loading ? '<p>没有已允许的 Agent。</p>' : '')}${more}
      ${skip.length ? `<small class="cv-skip" title="${esc(skip.join('；'))}">跳过 ${esc(skip.join('；'))}</small>` : ''}
      <div class="cv-rule">${link('relay', '故障接力', relayLabel(p))}${link('confirm', '委派前确认', confirms[p.confirmation ?? 'never'])}${link('limits', '上限', `每链 ${p.maxDelegationsPerChain ?? 6} 次 · 只读并发 ${p.maxParallelReadonly ?? 3}`)}</div>`;
  }

  private relay(p: Policy) {
    const limit = p.relayLimit ?? 4;
    const options = choices(p, this.routes);
    const source = options.find(r => r.id === this.source) ?? options[0];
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
      ${this.simulate ? `<div class="cv-sim"><select aria-label="模拟起点" data-cv-edit="source">${options.map(r => option(r.id, routeText(r), r === source)).join('')}</select>
      <div class="cv-line"><select aria-label="故障类型" data-cv-edit="fault">${entries(faultNames).map(([k,v]) => option(k,v,this.fault === k)).join('')}</select><select aria-label="发起来源" data-cv-edit="origin">${entries(origins).map(([k,v]) => option(k,v,this.origin === k)).join('')}</select></div>
      <p role="status">${esc(plan?.reason ?? '没有获准且可用的起点')}${plan?.next?.effort ? ` · ${esc(plan.next.effort)}` : ''}</p><small>假定只读执行已安全停止，无副作用。模拟不发出请求。</small></div>` : ''}`;
  }

  private review(p: Policy, presets: CollaborationPresetRecord[]) {
    const strategy = p.strategy ?? 'auto';
    const available = choices(p, this.routes);
    const slots = Array.from({ length: countOf(strategy) }, (_, i) => {
      const spec = p.reviewers?.[i];
      const other = countOf(strategy) === 2 ? available.find(r => r.agentId === p.reviewers?.[1 - i]?.agentId)?.engine : undefined;
      const restricted = spec && (spec.model || spec.effort || spec.accountId || spec.routeLabel);
      const selected = spec && available.find(r => matchesLocks(r, spec));
      const agents = [...new Map(available.map(r => [r.agentId, r])).values()];
      return `<label class="cv-slot">复核 ${i + 1}${spec?.focus ? ' · ' + esc(spec.focus) : ''}<select data-cv-edit="review${i}">
        ${!selected ? option('', `${spec?.agentId ?? '未指定'} · 请选择可用对象`, true, true) : ''}
        ${agents.map(r => option('@'+r.agentId, `${r.name} · 按授权选模型`, !restricted && spec?.agentId === r.agentId, r.engine === other)).join('')}
        ${available.map(r => option(r.id, routeText(r), !!restricted && selected === r, r.engine === other)).join('')}</select></label>`;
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
    const header = page === 'agent' ? this.routes.find(r => r.agentId === this.agent)?.name : titles[page];
    return `<div class="cv-settings${all ? ' cv-sheet' : ''}" data-cv-settings="${page}">
      <div class="cv-line cv-title">${!sheet && page !== 'root' && page !== 'review' ? '<button type="button" data-cv-page="back" aria-label="上一级">‹</button>' : ''}<strong>${esc(header)}</strong>${page === 'root' || all ? toggle('process','自主协作', processOn(p)) : ''}${sheet ? '' : '<button type="button" data-cv-page="close" aria-label="关闭设置">×</button>'}</div>
      ${this.loading ? '<small role="status">正在读取可用组合…</small>' : ''}${this.error ? `<p role="alert">${esc(this.error)} <button type="button" data-cv-page="reload">刷新</button></p>` : ''}
      <fieldset${disabled(this.saving || this.loading)}>
      ${section('root',()=>this.root(p))}${section('agents',()=>this.resources(p,all))}${section('agent',()=>this.combinations(p,this.agent))}${section('relay',()=>this.relay(p))}
      ${section('confirm',()=>`<label class="cv-line">只读委派<select data-cv-edit="confirmation">${entries(confirms).map(([k,v])=>option(k,v,confirmation === k)).join('')}</select></label>${confirmation === 'model' ? models.map(m=>check('model',m,esc(m),p.confirmModels?.includes(m) ?? false)).join('') : ''}<small>可写委派始终先确认。</small>`)}
      ${section('limits',()=>`${numberInput('maxDelegationsPerChain','每链委派次数',p.maxDelegationsPerChain ?? 6,1,50)}${numberInput('maxParallelReadonly','同时只读任务',p.maxParallelReadonly ?? 3,1,3)}${numberInput('longRunRemindMinutes','长时提醒（分钟，0 关闭）',p.longRunRemindMinutes ?? 30,0,1440)}<small>委派仅一层，子任务不能继续委派。</small>`)}
      ${section('review',()=>this.review(p,presets))}</fieldset>
      <div class="cv-line cv-end">${check('defaults','', '同时设为新会话默认',this.alsoDefault)}${this.saving ? '<small role="status">保存中…</small>' : !all ? '<button type="button" class="cv-link" data-cv-page="all">全部设置 ›</button>' : ''}</div></div>`;
  }
}

function numberInput(key: string, label: string, v: number, min: number, max: number) {
  return `<label class="cv-line">${label}<input type="number" data-cv-edit="${key}" value="${v}" min="${min}" max="${max}" required></label>`;
}
export function relayLabel(p: Policy) {
  return (p.relayLimit ?? 4) < 0 || p.maxRecoveries === 0 ? '关闭' : `${relaySteps[p.relayLimit ?? 4]} · 每轮 ${p.maxRecoveries ?? 2} 次`;
}
export function settingsButtons(p: Policy, scope: Scope, open: boolean, panel: CollaborationPanel, presets: CollaborationPresetRecord[], off: boolean) {
  const review = p.strategy && p.strategy !== 'auto';
  const reviewOpen = panel.page === 'review';
  return `<div class="cv-buttons" data-collab-control="${scope}">
    <button type="button" data-cv-open="root" data-collab-open-popover="${scope}" aria-pressed="${processOn(p)}" aria-expanded="${open && !reviewOpen}"${disabled(off)}>${ICONS.collab}自主协作</button>
    <button type="button" data-cv-open="review" aria-pressed="${!!review}" aria-expanded="${open && reviewOpen}"${disabled(off)}>${review ? strategies[p.strategy!] : '交付复核'}</button>
    ${open ? `<div class="collab-popover cv-popover" role="dialog" aria-label="协作设置" data-collab-popover="${scope}">${panel.html(p,presets)}</div>` : ''}</div>`;
}
