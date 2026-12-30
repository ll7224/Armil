import type {
  StewardCapacityState,
  StewardCharterRecord,
  StewardCompanionGrantsView,
  StewardDirectiveRecord,
  StewardLearningRecallResult,
  StewardLearningState,
  StewardSettings,
  StewardWorkKind,
} from '../../../../src/task-center/steward/contract.js';
import type { CoreClient } from '../../api.js';
import { disambiguateProjectNames, type CockpitProject } from '../../cockpit.js';
import { clock, esc, patchHtml } from '../dom.js';

export type GovernanceTab = 'learning' | 'directives' | 'capacity' | 'charters' | 'companion';

interface GovernanceContext {
  host: HTMLElement;
  client: CoreClient;
  signal: AbortSignal;
  learning?: boolean;
  directives?: boolean;
  capacity?: boolean;
  charters?: boolean;
  companion?: boolean;
}

const LEARNING_STATUS_LABEL: Record<string, string> = {
  proposed: '待确认',
  confirmed: '已确认',
  rejected: '已否决',
  superseded: '已替代',
  expired: '已过期',
};

const WORK_KIND_LABEL: Record<StewardWorkKind, string> = {
  stability: '稳定性修复',
  new_feature: '新增功能',
  design: '设计与样例',
  refactor: '重构整理',
  other: '其他',
};

const DIRECTIVE_STATUS_LABEL: Record<string, string> = {
  active: '生效中',
  paused: '已暂停',
  revoked: '已撤销',
  expired: '已过期',
};

const TARGET_STATUS_LABEL: Record<string, string> = {
  pending: '待送达',
  applied: '已生效',
  blocked_target: '已阻止派发',
  skipped_unaffected: '未受影响',
  skipped_human_owned: '用户接手跳过',
  needs_human: '需人工处理',
  failed: '投递失败',
  superseded: '已被新版替代',
};

const CAPACITY_STATE_LABEL: Record<string, string> = {
  pending: '待评估',
  admitted: '已放行',
  admitted_pilot: '先行样例',
  deferred_sample: '等样例确认',
  deferred_wip: '等判断/并发槽',
  deferred_manual: '让行手工会话',
  deferred_budget: '达预算/重试上限',
  deferred_quota: '额度受限/保守',
  deferred_paused: '已暂停',
  released: '已释放',
  cancelled: '已取消',
  reused: '已复用',
};

const QUOTA_LABEL: Record<string, string> = {
  available: '可用',
  low: '偏紧',
  exhausted: '已耗尽',
  unavailable: '不可用（不假设无限）',
  unknown: '未知（保守限流，不假设无限）',
};

const CHARTER_STATE_LABEL: Record<string, string> = {
  active: '长期生效中',
  paused: '已暂停',
  revoked: '已收回',
  expired: '已过期',
};

const CHARTER_DECISION_LABEL: Record<string, string> = {
  dispatched: '一层直派修复',
  suggest_reuse: '建议复用',
  suggest_only: '越界仅建议',
  dedup_skip: '重复回归去重',
  noop: '静默零耗',
  skipped_manual_session: '不接手手开会话',
  blocked_budget: '达当日上限',
  blocked_directive: '受项目纠偏拦截',
  blocked_capacity: '容量暂缓',
  blocked_expired: '已过期不启动',
  blocked_revoked: '已收回不启动',
  blocked_paused: '已暂停不启动',
  blocked_active_cap: '达在途上限',
};

export class StewardGovernanceSection {
  private settings?: StewardSettings;
  private projects: CockpitProject[] = [];
  private active = false;
  private online = false;
  private expanded = false;
  private tab: GovernanceTab;
  private learningState?: StewardLearningState;
  private recallResult?: StewardLearningRecallResult;
  private directives: StewardDirectiveRecord[] = [];
  private capacityState?: StewardCapacityState;
  private charters: StewardCharterRecord[] = [];
  private companionView?: StewardCompanionGrantsView;
  private selectedCharterProjectId = '';
  private selectedDirectiveProjectId = '';
  private recallProjectId = '';
  private recallQuery = '';
  private confirmKey = '';
  private notice = '';
  private error = '';
  private busy = false;
  private abort?: AbortController;
  private renderedHtml = '';
  private lastSyncKey = '';

  constructor(private readonly ctx: GovernanceContext) {
    this.tab = this.firstEnabledTab();
    ctx.host.addEventListener('click', e => {
      const btn = (e.target as Element).closest<HTMLButtonElement>('button');
      if (!btn || this.busy) return;
      if (btn.dataset.govTab) {
        this.tab = btn.dataset.govTab as GovernanceTab;
        this.confirmKey = '';
        this.notice = '';
        this.error = '';
        this.render();
        void this.refresh(this.tab);
        return;
      }
      if (btn.hasAttribute('data-gov-toggle-expand')) {
        this.expanded = !this.expanded;
        this.render();
        if (this.expanded) void this.refresh(this.tab);
        return;
      }
      if (btn.hasAttribute('data-learning-scan')) {
        void this.runAction(async () => {
          const r = await ctx.client.scanStewardLearning({});
          this.notice = `增量扫描完成：新增 ${r.added} 条、更新 ${r.updated} 条${r.budgetReached ? '（已达当日预算）' : ''}`;
        }, 'learning');
        return;
      }
      if (btn.dataset.learningAction && btn.dataset.learningId) {
        const id = btn.dataset.learningId;
        const action = btn.dataset.learningAction as 'confirm' | 'reject' | 'withdraw' | 'forget';
        if (action === 'forget') {
          const key = `forget:${id}`;
          if (this.confirmKey !== key) { this.confirmKey = key; this.render(); return; }
          this.confirmKey = '';
          void this.runAction(async () => {
            await ctx.client.forgetStewardLearningItem(id);
            this.recallResult = undefined;
            this.notice = '已彻底遗忘并写入防复活墓碑';
          }, 'learning');
          return;
        }
        void this.runAction(async () => {
          await ctx.client.patchStewardLearningItem(id, { action });
          this.recallResult = undefined;
          this.notice = action === 'confirm' ? '已确认该条历史学习依据' : '已停止引用该条目';
        }, 'learning');
        return;
      }
      if (btn.dataset.directiveAction && btn.dataset.directiveId) {
        const id = btn.dataset.directiveId;
        const action = btn.dataset.directiveAction as 'apply' | 'pause' | 'resume' | 'revoke';
        const dir = this.directives.find(d => d.id === id);
        if (!dir) return;
        if (action === 'revoke') {
          const key = `revoke-dir:${id}`;
          if (this.confirmKey !== key) { this.confirmKey = key; this.render(); return; }
          this.confirmKey = '';
        }
        void this.runAction(async () => {
          if (action === 'apply') {
            await ctx.client.applyStewardDirective(id, { expectedVersion: dir.version });
            this.notice = '已重新投递未落定目标';
          } else {
            await ctx.client.patchStewardDirective(id, { version: dir.version, action });
            this.notice = action === 'pause' ? '已暂停项目纠偏' : action === 'resume' ? '已恢复项目纠偏' : '已撤销项目纠偏';
          }
        }, 'directives');
        return;
      }
      if (btn.hasAttribute('data-capacity-toggle-pause') && this.capacityState) {
        const pol = this.capacityState.policy;
        void this.runAction(async () => {
          await ctx.client.patchStewardCapacityPolicy({ version: pol.version, paused: !pol.paused });
          this.notice = pol.paused ? '已恢复容量感知调度' : '已暂停后台自动开工';
        }, 'capacity');
        return;
      }
      if (btn.dataset.capacityRelease) {
        const actionKey = btn.dataset.capacityRelease;
        const styleConfirmed = btn.dataset.capacityConfirmStyle === '1';
        void this.runAction(async () => {
          const res = await ctx.client.releaseStewardCapacity({ actionKey, outcome: 'released', styleConfirmed });
          this.notice = `已释放槽位，顺位放行 ${res.promoted.length} 项`;
        }, 'capacity');
        return;
      }
      if (btn.dataset.charterAction && btn.dataset.charterId) {
        const id = btn.dataset.charterId;
        const action = btn.dataset.charterAction as 'pause' | 'resume' | 'revoke';
        const ch = this.charters.find(c => c.id === id);
        if (!ch) return;
        if (action === 'revoke') {
          const key = `revoke-ch:${id}`;
          if (this.confirmKey !== key) { this.confirmKey = key; this.render(); return; }
          this.confirmKey = '';
        }
        void this.runAction(async () => {
          await ctx.client.patchStewardCharter(id, { version: ch.version, action });
          this.notice = action === 'pause' ? '已暂停长期托管' : action === 'resume' ? '已恢复长期托管' : '已彻底收回长期托管';
        }, 'charters');
        return;
      }
      if (btn.dataset.charterSuggestionId && btn.dataset.charterSuggestionStatus) {
        const id = btn.dataset.charterSuggestionId;
        const status = btn.dataset.charterSuggestionStatus as 'accepted' | 'dismissed';
        void this.runAction(async () => {
          await ctx.client.patchStewardCharterSuggestion(id, { status });
          this.notice = status === 'accepted' ? '已采纳建议' : '已忽略建议';
        }, 'charters');
      }
    }, { signal: ctx.signal });

    ctx.host.addEventListener('submit', e => {
      const form = (e.target as Element).closest<HTMLFormElement>('form');
      if (!form || this.busy) return;
      e.preventDefault();
      e.stopPropagation();
      if (form.hasAttribute('data-learning-config-form') && this.learningState) {
        const fd = new FormData(form);
        const enabled = fd.get('enabled') === 'on';
        const projectIds = fd.getAll('projectIds').map(String);
        const dailyItemBudget = Number(fd.get('dailyItemBudget') || 40);
        void this.runAction(async () => {
          await ctx.client.patchStewardLearningConfig({
            version: this.learningState!.config.version,
            enabled,
            projectIds,
            dailyItemBudget: Number.isFinite(dailyItemBudget) ? dailyItemBudget : 40,
          });
          this.notice = '已保存历史学习配置（与 Dream 独立）';
        }, 'learning');
        return;
      }
      if (form.hasAttribute('data-learning-recall-form')) {
        const fd = new FormData(form);
        const projectId = String(fd.get('projectId') || '');
        const query = String(fd.get('query') || '').trim();
        this.recallProjectId = projectId;
        this.recallQuery = query;
        if (!projectId || !query) return;
        void this.runAction(async () => {
          this.recallResult = await ctx.client.recallStewardLearning({ projectId, query, includeRawExcerpt: true });
          this.notice = `召回 ${this.recallResult.effective.length} 条有效依据`;
        }, 'learning');
        return;
      }
      if (form.hasAttribute('data-directive-form')) {
        const fd = new FormData(form);
        const projectId = String(fd.get('projectId') || '');
        const rawText = String(fd.get('rawText') || '').trim();
        this.selectedDirectiveProjectId = projectId;
        if (!projectId || !rawText) return;
        void this.runAction(async () => {
          const created = await ctx.client.createStewardDirective({
            requestId: `dir-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            projectId,
            rawText,
          });
          this.notice = `已下发项目纠偏 v${created.directive.version}（已生效 ${created.directive.counts.applied} · 需人工 ${created.directive.counts.needsHuman}）`;
          form.reset();
        }, 'directives');
        return;
      }
      if (form.hasAttribute('data-capacity-policy-form') && this.capacityState) {
        const fd = new FormData(form);
        const maxGlobalActive = Number(fd.get('maxGlobalActive') || 3);
        const maxPendingHumanDecisions = Number(fd.get('maxPendingHumanDecisions') || 4);
        const maxPendingSubjectiveReviews = Number(fd.get('maxPendingSubjectiveReviews') || 2);
        const unknownQuotaBehavior = fd.get('unknownQuotaBehavior') === 'pause' ? 'pause' : 'conservative';
        void this.runAction(async () => {
          await ctx.client.patchStewardCapacityPolicy({
            version: this.capacityState!.policy.version,
            maxGlobalActive,
            maxPendingHumanDecisions,
            maxPendingSubjectiveReviews,
            unknownQuotaBehavior,
          });
          this.notice = '已更新判断容量与限流策略';
        }, 'capacity');
        return;
      }
      if (form.hasAttribute('data-charter-form')) {
        const fd = new FormData(form);
        const projectId = String(fd.get('projectId') || '');
        const scopeSummary = String(fd.get('scopeSummary') || '').trim();
        const maxDispatchesPerDay = Number(fd.get('maxDispatchesPerDay') || 3);
        const allowed = fd.getAll('allowedWorkKinds').map(String) as StewardWorkKind[];
        this.selectedCharterProjectId = projectId;
        if (!projectId || !scopeSummary) return;
        void this.runAction(async () => {
          await ctx.client.createStewardCharter({
            projectId,
            scopeSummary,
            allowedWorkKinds: allowed.length ? allowed : ['stability'],
            excludedWorkKinds: allowed.includes('new_feature') ? [] : ['new_feature'],
            maxDispatchesPerDay: Number.isFinite(maxDispatchesPerDay) ? maxDispatchesPerDay : 3,
          });
          this.notice = '已开启项目长期托管职责（一层直派，零项目负责人会话）';
          form.reset();
        }, 'charters');
        return;
      }
      if (form.hasAttribute('data-companion-grant-form')) {
        const fd = new FormData(form);
        const deviceId = String(fd.get('deviceId') || '');
        const enabled = fd.get('enabled') === 'on';
        const allowDecisions = fd.get('allowDecisions') === 'on';
        const allowedProjectIds = fd.getAll('allowedProjectIds').map(String);
        const expectedVersion = Number(fd.get('version') || 0);
        if (!deviceId) return;
        void this.runAction(async () => {
          await ctx.client.putStewardCompanionGrant({
            deviceId,
            enabled,
            allowedProjectIds,
            allowDecisions,
            ...(expectedVersion > 0 ? { expectedVersion } : {}),
          });
          this.notice = '已保存该设备的对象级跨端成果视图授权';
        }, 'companion');
      }
    }, { signal: ctx.signal });
  }

  private anyEnabled(): boolean {
    return Boolean(this.ctx.learning || this.ctx.directives || this.ctx.capacity || this.ctx.charters || this.ctx.companion);
  }

  private firstEnabledTab(): GovernanceTab {
    if (this.ctx.learning) return 'learning';
    if (this.ctx.directives) return 'directives';
    if (this.ctx.capacity) return 'capacity';
    if (this.ctx.charters) return 'charters';
    return 'companion';
  }

  dispose(): void {
    this.abort?.abort();
  }

  /** 由侧栏项目菜单「长期托管…」调用：展开并直接切到指定项目的长期托管标签。 */
  focusCharterProject(projectId: string): void {
    if (!this.ctx.charters) return;
    this.selectedCharterProjectId = projectId;
    this.expanded = true;
    this.tab = 'charters';
    this.error = '';
    this.render();
    void this.refresh('charters');
  }

  sync(next: { online: boolean; active: boolean; settings?: StewardSettings; projects: CockpitProject[] }): void {
    this.online = next.online;
    this.active = next.active;
    this.settings = next.settings;
    this.projects = next.projects;
    const key = this.isVisible()
      ? `${next.settings?.version ?? 0}:${next.settings?.projectIds.join(',') ?? ''}:${next.settings?.manageProjectIds?.join(',') ?? ''}:${next.settings?.dispatchProjectIds?.join(',') ?? ''}`
      : '';
    this.render();
    if (key && key !== this.lastSyncKey) {
      this.lastSyncKey = key;
      if (this.expanded) void this.refresh(this.tab);
    } else if (!key) {
      this.lastSyncKey = '';
      this.abort?.abort();
    }
  }

  private isVisible(): boolean {
    return Boolean(this.anyEnabled() && this.online && this.active && this.settings?.enabled && this.settings.projectIds.length > 0);
  }

  async refresh(area?: GovernanceTab): Promise<void> {
    if (!this.isVisible()) return;
    const target = area ?? this.tab;
    this.abort?.abort();
    const abort = this.abort = new AbortController();
    try {
      if (target === 'learning' && this.ctx.learning) {
        this.learningState = await this.ctx.client.stewardLearning({}, abort.signal);
      } else if (target === 'directives' && this.ctx.directives) {
        const res = await this.ctx.client.stewardDirectives(undefined, abort.signal);
        this.directives = res.items;
      } else if (target === 'capacity' && this.ctx.capacity) {
        this.capacityState = await this.ctx.client.stewardCapacity(abort.signal);
      } else if (target === 'charters' && this.ctx.charters) {
        const res = await this.ctx.client.stewardCharters(undefined, abort.signal);
        this.charters = res.items;
      } else if (target === 'companion' && this.ctx.companion) {
        this.companionView = await this.ctx.client.stewardCompanionGrants(abort.signal);
      }
      if (!abort.signal.aborted && !this.ctx.signal.aborted) {
        this.error = '';
        this.render();
      }
    } catch (err) {
      if (!abort.signal.aborted && !this.ctx.signal.aborted) {
        this.error = err instanceof Error ? err.message : '读取增强能力状态失败';
        this.render();
      }
    }
  }

  private async runAction(fn: () => Promise<void>, refreshArea: GovernanceTab): Promise<void> {
    this.busy = true;
    this.error = '';
    this.render();
    try {
      await fn();
      await this.refresh(refreshArea);
    } catch (err) {
      this.error = err instanceof Error ? err.message : '操作失败';
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private render(): void {
    const visible = this.isVisible();
    this.ctx.host.hidden = !visible;
    if (!visible) {
      if (this.renderedHtml) {
        this.ctx.host.replaceChildren();
        this.renderedHtml = '';
      }
      return;
    }
    const labels = disambiguateProjectNames(this.projects);
    const allTabs: Array<{ id: GovernanceTab; label: string; enabled: boolean }> = [
      { id: 'learning', label: '历史学习', enabled: Boolean(this.ctx.learning) },
      { id: 'directives', label: '项目纠偏', enabled: Boolean(this.ctx.directives) },
      { id: 'capacity', label: '容量调度', enabled: Boolean(this.ctx.capacity) },
      { id: 'charters', label: '长期托管', enabled: Boolean(this.ctx.charters) },
      { id: 'companion', label: '跨端成果', enabled: Boolean(this.ctx.companion) },
    ];
    const tabs = allTabs.filter(t => t.enabled);

    if (!tabs.some(t => t.id === this.tab) && tabs.length) {
      this.tab = tabs[0]!.id;
    }

    const headHtml = `<div class="steward-gov-head">
      <h3>增强与长期托管</h3>
      <button type="button" data-gov-toggle-expand aria-expanded="${this.expanded ? 'true' : 'false'}">${this.expanded ? '收起' : '展开管理'}</button>
    </div>`;

    if (!this.expanded) {
      const summaryHtml = `${headHtml}<p class="steward-line">历史学习（与 Dream 独立）、项目级一次纠偏、判断容量调度与有边界长期托管按需展开，不干扰日常待办处理。</p>`;
      if (summaryHtml !== this.renderedHtml) {
        patchHtml(this.ctx.host, summaryHtml);
        this.renderedHtml = summaryHtml;
      }
      return;
    }

    const tabBar = `<div class="steward-gov-tabs" role="tablist">${tabs.map(t =>
      `<button type="button" role="tab" aria-selected="${this.tab === t.id ? 'true' : 'false'}" class="${this.tab === t.id ? 'is-active' : ''}" data-gov-tab="${t.id}">${esc(t.label)}</button>`,
    ).join('')}</div>`;
    const statusLine = `${this.error ? `<p class="steward-error" role="alert">${esc(this.error)}</p>` : ''}${this.notice ? `<p class="steward-line" role="status">${esc(this.notice)}</p>` : ''}`;

    let body = '';
    if (this.tab === 'learning') body = this.renderLearning(labels);
    else if (this.tab === 'directives') body = this.renderDirectives(labels);
    else if (this.tab === 'capacity') body = this.renderCapacity(labels);
    else if (this.tab === 'charters') body = this.renderCharters(labels);
    else body = this.renderCompanion(labels);

    const html = `${headHtml}${tabBar}${statusLine}<div class="steward-gov-body" data-gov-panel="${this.tab}">${body}</div>`;
    if (html !== this.renderedHtml) {
      patchHtml(this.ctx.host, html);
      this.renderedHtml = html;
    }
  }

  private renderLearning(labels: Map<string, string>): string {
    const s = this.learningState;
    if (!s) return '<p class="steward-line">正在加载历史学习状态…</p>';
    const readableIds = this.settings?.projectIds ?? [];
    const projOptions = readableIds.map(id =>
      `<option value="${esc(id)}"${id === (this.recallProjectId || readableIds[0]) ? ' selected' : ''}>${esc(labels.get(id) ?? id)}</option>`,
    ).join('');
    const projChecks = readableIds.map(id =>
      `<label><input type="checkbox" name="projectIds" value="${esc(id)}"${s.config.projectIds.includes(id) ? ' checked' : ''}> ${esc(labels.get(id) ?? id)}</label>`,
    ).join('');
    const recallHtml = this.recallResult
      ? `<div class="steward-gov-card" data-learning-recall-result>
          <p class="steward-line"><strong>召回结果</strong>（只作回答依据，不可直接作派发授权 · ${this.recallResult.cacheHit ? '命中缓存' : '实时检索'} · 已排除否决/过期 ${this.recallResult.rejectedOrSupersededCount} 条）</p>
          ${this.recallResult.citations.length
            ? `<ul>${this.recallResult.citations.map(c => `<li><strong>${esc(c.title)}</strong>（${esc(LEARNING_STATUS_LABEL[c.status] ?? c.status)} · 来源 ${esc(c.sourceLabel)} @ ${esc(c.sourceVersion)}）</li>`).join('')}</ul>`
            : '<p class="steward-line">未匹配到有效依据。</p>'}
        </div>`
      : '';
    const itemsHtml = s.items.length
      ? s.items.map(item => {
        const forgetKey = `forget:${item.id}`;
        const confirming = this.confirmKey === forgetKey;
        return `<article class="steward-gov-item" data-learning-item="${esc(item.id)}">
          <div class="steward-ev-row">
            <strong>${esc(labels.get(item.projectId) ?? item.projectId)} · ${esc(item.title)}</strong>
            <span>${esc(LEARNING_STATUS_LABEL[item.status] ?? item.status)}</span>
          </div>
          <p class="steward-gov-text">${esc(item.summary)}</p>
          <p class="steward-line">来源：${esc(item.sourceLabel)}（${esc(item.sourceKind)} · 版本 ${esc(item.sourceVersion)}）${item.conflictsWith.length ? ` · 含 ${item.conflictsWith.length} 条冲突记录` : ''}${item.expiresAt ? ` · 有效期至 ${esc(clock(item.expiresAt))}` : ''}</p>
          <div class="steward-gov-actions">
            ${item.status !== 'confirmed' ? `<button type="button" data-learning-action="confirm" data-learning-id="${esc(item.id)}">确认依据</button>` : ''}
            ${item.status !== 'rejected' ? `<button type="button" data-learning-action="withdraw" data-learning-id="${esc(item.id)}">撤回/否决</button>` : ''}
            <button type="button" class="is-danger" data-learning-action="forget" data-learning-id="${esc(item.id)}">${confirming ? '确认彻底遗忘' : '遗忘并防复活'}</button>
          </div>
        </article>`;
      }).join('')
      : '<p class="steward-line">暂无历史学习条目。开启并增量扫描后，每条结论均记录来源版本、冲突与防复活墓碑。</p>';

    return `<form class="steward-gov-card" data-learning-config-form>
      <p class="steward-line">独立于协作 Dream Mode 控制 · 今日消耗 ${s.todayUsage.itemsScanned}/${s.todayUsage.dailyItemBudget} 条 · 防复活墓碑 ${s.tombstonesCount} 条</p>
      <label class="steward-gov-check"><input type="checkbox" name="enabled"${s.config.enabled ? ' checked' : ''}> 启用获准项目增量历史学习</label>
      <div class="steward-gov-inline">${projChecks || '<span class="steward-line">暂无可读项目</span>'}</div>
      <div class="steward-gov-inline">
        <label>每日条数预算 <input type="number" name="dailyItemBudget" min="1" max="500" value="${s.config.dailyItemBudget}"></label>
        <button type="submit" class="steward-primary"${this.busy ? ' disabled' : ''}>保存学习配置</button>
        <button type="button" data-learning-scan${this.busy || !s.config.enabled ? ' disabled' : ''}>增量扫描</button>
      </div>
    </form>
    <form class="steward-gov-card" data-learning-recall-form>
      <div class="steward-gov-inline">
        <select name="projectId" aria-label="召回项目">${projOptions}</select>
        <input type="text" name="query" placeholder="输入问题检验项目内可追溯依据…" value="${esc(this.recallQuery)}">
        <button type="submit"${this.busy || !readableIds.length ? ' disabled' : ''}>召回依据</button>
      </div>
    </form>${recallHtml}<div class="steward-gov-list">${itemsHtml}</div>`;
  }

  private renderDirectives(labels: Map<string, string>): string {
    const manageIds = this.settings?.manageProjectIds ?? [];
    const projOptions = manageIds.map(id =>
      `<option value="${esc(id)}"${id === (this.selectedDirectiveProjectId || manageIds[0]) ? ' selected' : ''}>${esc(labels.get(id) ?? id)}</option>`,
    ).join('');
    const listHtml = this.directives.length
      ? this.directives.map(d => {
        const revokeKey = `revoke-dir:${d.id}`;
        const confirming = this.confirmKey === revokeKey;
        return `<article class="steward-gov-item" data-directive-id="${esc(d.id)}">
          <div class="steward-ev-row">
            <strong>${esc(labels.get(d.projectId) ?? d.projectId)} · v${d.version} · ${esc(d.scopeSummary)}</strong>
            <span>${esc(DIRECTIVE_STATUS_LABEL[d.status] ?? d.status)}</span>
          </div>
          <p class="steward-line">已生效 ${d.counts.applied} · 待送达 ${d.counts.pending} · 需人工 ${d.counts.needsHuman} · 未受影响 ${d.counts.skippedUnaffected} · 用户接手跳过 ${d.counts.skippedHumanOwned}</p>
          ${d.targets.length ? `<ul class="steward-gov-targets">${d.targets.map(t => `<li>${esc(t.targetKind === 'dispatch' ? '待派发' : '托管会话')}（${esc(WORK_KIND_LABEL[t.workKind] ?? t.workKind)}）· <strong>${esc(TARGET_STATUS_LABEL[t.deliveryStatus] ?? t.deliveryStatus)}</strong>：${esc(t.detail)}</li>`).join('')}</ul>` : ''}
          <div class="steward-gov-actions">
            ${d.status === 'active' && (d.counts.pending > 0 || d.counts.needsHuman > 0 || d.counts.failed > 0) ? `<button type="button" data-directive-action="apply" data-directive-id="${esc(d.id)}">重投未落定项</button>` : ''}
            ${d.status === 'active' ? `<button type="button" data-directive-action="pause" data-directive-id="${esc(d.id)}">暂停</button>` : ''}
            ${d.status === 'paused' ? `<button type="button" data-directive-action="resume" data-directive-id="${esc(d.id)}">恢复</button>` : ''}
            ${d.status !== 'revoked' ? `<button type="button" class="is-danger" data-directive-action="revoke" data-directive-id="${esc(d.id)}">${confirming ? '确认撤销' : '撤销'}</button>` : ''}
          </div>
        </article>`;
      }).join('')
      : '<p class="steward-line">暂无项目级纠偏。下发后仅作用于获准托管的项目，绝不干扰其他项目或用户手开的普通会话。</p>';

    return `<form class="steward-gov-card" data-directive-form>
      <div class="steward-gov-inline">
        <select name="projectId" aria-label="纠偏项目">${projOptions}</select>
        <input type="text" name="rawText" placeholder="例如：这周只修稳定性，暂停新功能">
        <button type="submit" class="steward-primary"${this.busy || !manageIds.length ? ' disabled' : ''}>下发项目纠偏</button>
      </div>
    </form><div class="steward-gov-list">${listHtml}</div>`;
  }

  private renderCapacity(labels: Map<string, string>): string {
    const s = this.capacityState;
    if (!s) return '<p class="steward-line">正在加载判断容量调度状态…</p>';
    const p = s.policy;
    const rt = s.runtime;
    const queueHtml = s.queue.length
      ? s.queue.map(item => `<article class="steward-gov-item" data-capacity-item="${esc(item.actionKey)}">
          <div class="steward-ev-row">
            <strong>${esc(labels.get(item.projectId) ?? item.projectId)} · ${esc(item.title)}</strong>
            <span>${esc(CAPACITY_STATE_LABEL[item.state] ?? item.state)}</span>
          </div>
          <p class="steward-line">${item.verificationMode === 'subjective_sample' ? '主观样例' : '可自动核验'}${item.styleGroupKey ? ` · 风格组 ${esc(item.styleGroupKey)}` : ''}${item.explicitUserPriority ? ' · 用户明确优先' : ''}${item.urgent ? ' · 紧急' : ''} · ${esc(item.reason)}</p>
          ${item.state === 'admitted_pilot' || item.state === 'admitted' ? `<div class="steward-gov-actions">
            ${item.state === 'admitted_pilot' ? `<button type="button" data-capacity-release="${esc(item.actionKey)}" data-capacity-confirm-style="1">确认样例并放行同组</button>` : ''}
            <button type="button" data-capacity-release="${esc(item.actionKey)}">释放槽位</button>
          </div>` : ''}
        </article>`).join('')
      : '<p class="steward-line">当前容量调度队列为空。</p>';

    return `<div class="steward-gov-card" data-capacity-runtime>
      <p class="steward-line"><strong>实时负荷</strong>：后台在途 ${rt.globalActive}/${p.maxGlobalActive} · 手工会话（优先） ${rt.manualSessionsActive} · 待人决定 ${rt.pendingHumanDecisions}/${p.maxPendingHumanDecisions} · 主观审阅 ${rt.pendingSubjectiveReviews}/${p.maxPendingSubjectiveReviews} · 当日派发 ${rt.dailyDispatchesUsed}/${rt.dailyDispatchBudget}</p>
      <p class="steward-line"><strong>额度状态</strong>：${esc(QUOTA_LABEL[rt.quotaState] ?? rt.quotaState)}${rt.unavailableRoutes.length ? ` · 不可用路线：${esc(rt.unavailableRoutes.join('、'))}` : ''}</p>
      <div class="steward-gov-actions">
        <button type="button" data-capacity-toggle-pause${this.busy ? ' disabled' : ''}>${p.paused ? '恢复容量调度' : '暂停后台开工'}</button>
      </div>
    </div>
    <form class="steward-gov-card" data-capacity-policy-form>
      <div class="steward-gov-inline">
        <label>全局并发 <input type="number" name="maxGlobalActive" min="1" max="20" value="${p.maxGlobalActive}"></label>
        <label>待人决定上限 <input type="number" name="maxPendingHumanDecisions" min="1" max="50" value="${p.maxPendingHumanDecisions}"></label>
        <label>主观审阅上限 <input type="number" name="maxPendingSubjectiveReviews" min="1" max="20" value="${p.maxPendingSubjectiveReviews}"></label>
        <label>未知额度策略 <select name="unknownQuotaBehavior"><option value="conservative"${p.unknownQuotaBehavior === 'conservative' ? ' selected' : ''}>保守限流</option><option value="pause"${p.unknownQuotaBehavior === 'pause' ? ' selected' : ''}>直接暂停</option></select></label>
        <button type="submit" class="steward-primary"${this.busy ? ' disabled' : ''}>保存容量策略</button>
      </div>
    </form><div class="steward-gov-list">${queueHtml}</div>`;
  }

  private renderCharters(labels: Map<string, string>): string {
    const dispatchIds = this.settings?.dispatchProjectIds ?? [];
    const selectedProj = this.selectedCharterProjectId && dispatchIds.includes(this.selectedCharterProjectId)
      ? this.selectedCharterProjectId
      : (dispatchIds[0] ?? '');
    const projOptions = dispatchIds.map(id =>
      `<option value="${esc(id)}"${id === selectedProj ? ' selected' : ''}>${esc(labels.get(id) ?? id)}</option>`,
    ).join('');

    const listHtml = this.charters.length
      ? this.charters.map(c => {
        const revokeKey = `revoke-ch:${c.id}`;
        const confirming = this.confirmKey === revokeKey;
        const openSugs = c.suggestions.filter(s => s.status === 'open');
        return `<article class="steward-gov-item" data-charter-id="${esc(c.id)}" data-charter-state="${esc(c.state)}">
          <div class="steward-ev-row">
            <strong>${esc(labels.get(c.projectId) ?? c.projectId)} · ${esc(c.scopeSummary)}</strong>
            <span>${esc(CHARTER_STATE_LABEL[c.state] ?? c.state)}</span>
          </div>
          <p class="steward-line">今日派发 ${c.metrics.dispatchesToday}/${c.metrics.maxDispatchesPerDay} · 有效主动 ${c.metrics.usefulProactive} · 无意义忙活 ${c.metrics.meaninglessBusywork} · 重复派发 ${c.metrics.extraDispatches} · 模型空转 ${c.metrics.modelCalls} · 负责人会话 ${c.metrics.projectManagerSessions}</p>
          ${openSugs.length ? `<ul class="steward-gov-targets">${openSugs.map(s => `<li>[${s.kind === 'reuse' ? '建议复用' : '越界建议'}] ${esc(s.title)} — ${esc(s.detail)} <button type="button" data-charter-suggestion-id="${esc(s.id)}" data-charter-suggestion-status="accepted">采纳</button> <button type="button" data-charter-suggestion-id="${esc(s.id)}" data-charter-suggestion-status="dismissed">忽略</button></li>`).join('')}</ul>` : ''}
          ${c.recentEvents.length ? `<details><summary>最近事件审计（${c.recentEvents.length} 条）</summary><ul class="steward-gov-targets">${c.recentEvents.slice(0, 8).map(ev => `<li>${esc(clock(ev.createdAt))} · <strong>${esc(CHARTER_DECISION_LABEL[ev.decision] ?? ev.decision)}</strong> · ${esc(ev.detail)}</li>`).join('')}</ul></details>` : ''}
          <div class="steward-gov-actions">
            ${c.state === 'active' ? `<button type="button" data-charter-action="pause" data-charter-id="${esc(c.id)}">暂停</button>` : ''}
            ${c.state === 'paused' ? `<button type="button" data-charter-action="resume" data-charter-id="${esc(c.id)}">恢复</button>` : ''}
            ${c.state !== 'revoked' ? `<button type="button" class="is-danger" data-charter-action="revoke" data-charter-id="${esc(c.id)}">${confirming ? '确认收回职责' : '收回职责'}</button>` : ''}
          </div>
        </article>`;
      }).join('')
      : '<p class="steward-line">尚未为任何项目开启长期托管。普通委托达成即停；仅显式开启长期托管后，才会在职责范围内按事件一层直派。</p>';

    return `<form class="steward-gov-card" data-charter-form>
      <p class="steward-line">仅限具备派发授权的项目显式开启；所有新目标走 ST-04 一层直派，零项目负责人会话，绝不接手用户手开会话。</p>
      <div class="steward-gov-inline">
        <select name="projectId" aria-label="长期托管项目">${projOptions}</select>
        <input type="text" name="scopeSummary" placeholder="职责边界，例如：只自动修复测试回归与崩溃">
        <label>日派发上限 <input type="number" name="maxDispatchesPerDay" min="1" max="50" value="3"></label>
        <button type="submit" class="steward-primary"${this.busy || !dispatchIds.length ? ' disabled' : ''}>开启长期托管</button>
      </div>
      <div class="steward-gov-inline">
        <label><input type="checkbox" name="allowedWorkKinds" value="stability" checked> 允许稳定性修复</label>
        <label><input type="checkbox" name="allowedWorkKinds" value="design"> 允许设计样例</label>
        <label><input type="checkbox" name="allowedWorkKinds" value="refactor"> 允许重构</label>
      </div>
    </form><div class="steward-gov-list">${listHtml}</div>`;
  }

  private renderCompanion(labels: Map<string, string>): string {
    const v = this.companionView;
    if (!v) return '<p class="steward-line">正在加载跨端成果视图授权…</p>';
    const managedIds = this.settings?.manageProjectIds ?? [];
    const grantsHtml = v.grants.length
      ? v.grants.map(g => `<form class="steward-gov-card" data-companion-grant-form data-companion-device="${esc(g.deviceId)}">
          <input type="hidden" name="deviceId" value="${esc(g.deviceId)}">
          <input type="hidden" name="version" value="${g.version}">
          <div class="steward-ev-row">
            <strong>${esc(g.deviceName)}（${g.scope === 'remote_desktop' ? '远端桌面' : '手机伴侣'} · ${esc(g.platform)}）</strong>
            <span>${g.enabled ? '已开放受限视图' : '未开放'}</span>
          </div>
          <div class="steward-gov-inline">
            <label class="steward-gov-check"><input type="checkbox" name="enabled"${g.enabled ? ' checked' : ''}> 开放受限成果摘要（不含授权/学习/记忆/本地文件）</label>
            <label class="steward-gov-check"><input type="checkbox" name="allowDecisions"${g.allowDecisions ? ' checked' : ''}> 允许跨端确认或提修改意见</label>
          </div>
          <div class="steward-gov-inline">
            ${managedIds.map(pid => `<label><input type="checkbox" name="allowedProjectIds" value="${esc(pid)}"${g.allowedProjectIds.includes(pid) ? ' checked' : ''}> ${esc(labels.get(pid) ?? pid)}</label>`).join('') || '<span class="steward-line">请先在托管范围开启项目托管</span>'}
            <button type="submit" class="steward-primary"${this.busy ? ' disabled' : ''}>保存设备范围</button>
          </div>
        </form>`).join('')
      : '<p class="steward-line">当前无已配对设备。配对手机或远端桌面后，可在此按设备与项目粒度显式开放受限成果视图。</p>';

    const scopeLabel: Record<string, string> = { local_admin: '本机管理员', remote_desktop: '远端桌面', mobile_cockpit: '手机伴侣' };
    const recentHtml = v.recentDecisions.length
      ? `<div class="steward-gov-card"><strong>最近跨端处理记录（单次消费防重放）</strong><ul class="steward-gov-targets">${v.recentDecisions.slice(0, 10).map(d =>
        `<li>${esc(clock(d.createdAt))} · ${esc(scopeLabel[d.actorScope] ?? d.actorScope)}（${esc(d.actor)}）对第 ${d.resultSeq} 版提交「${d.action === 'keep' ? '保留这版' : '提修改意见'}」</li>`,
      ).join('')}</ul></div>`
      : '';

    return `<p class="steward-line">独立受限设备契约（<code>/api/v1/companion/results*</code>）：设备绝不可访问授权管理、历史学习、记忆或任意本地文件；任一端处理后其他端立即失效。</p>${grantsHtml}${recentHtml}`;
  }
}
