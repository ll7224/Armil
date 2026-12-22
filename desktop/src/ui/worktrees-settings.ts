/**
 * 驾驶舱「Worktree 治理」全局视图与弹窗控制器（WT-06）：
 * - 不在驾驶舱主侧栏引入「工作区」一级导航，跨项目全局策略与四类存量/孤儿盘点统一收口在此弹窗；
 * - 上区：托管根目录只读展示（含在 Finder 中显示）、自动清理开关、全局保留上限（实时显示 活跃数 / 上限）；
 * - 下区：按项目分组的四类盘点表（活跃托管 / 历史平铺 / 孤儿目录 / 遗留 agent-os/* 分支）与一键安全清理。
 */
import { invoke } from '@tauri-apps/api/core';
import type { CoreClient } from '../api.js';
import { formatWorktreeChangeStatus, type WorktreeCleanupTarget, type WorktreeInventoryItem, type WorktreeInventoryKind, type WorktreeInventoryResponse } from '../cockpit.js';
import { inTauri } from '../credentials.js';
import { callsign, esc } from './dom.js';

export const WORKTREE_KIND_LABELS: Record<WorktreeInventoryKind, string> = {
  active: '活跃托管',
  legacy_flat: '历史平铺',
  orphan: '孤儿目录',
  legacy_branch: '遗留分支',
};

export function formatWorktreeBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function isDirtyInventoryItem(item: WorktreeInventoryItem): boolean {
  return item.changeStatus.kind === 'dirty' || item.changeStatus.kind === 'unmerged';
}

export function isBlockedInventoryItem(item: WorktreeInventoryItem): boolean {
  return Boolean(item.liveProcess || item.externalProcess);
}

export interface WorktreePolicyDraft {
  autoCleanup: boolean;
  maxRetained: string;
}

export interface WorktreesSettingsViewState {
  data?: WorktreeInventoryResponse;
  loading?: boolean;
  busy?: boolean;
  error?: string;
  notice?: { message: string; error?: boolean };
  selectedIds: ReadonlySet<string>;
  forceConfirm: boolean;
  canRevealInFinder?: boolean;
  policyDraft?: WorktreePolicyDraft;
}

function renderItemRow(item: WorktreeInventoryItem, checked: boolean, busy: boolean): string {
  const blocked = isBlockedInventoryItem(item);
  const dirty = isDirtyInventoryItem(item);
  const badge = formatWorktreeChangeStatus(item.changeStatus);
  const kindLabel = WORKTREE_KIND_LABELS[item.kind];
  const labelTitle = item.title
    ? `<span class="n">#${esc(callsign(item.workItemId ?? ''))}</span> ${esc(item.title)}`
    : item.branch
      ? `<code>${esc(item.branch)}</code>`
      : `<code>${esc(item.path ?? item.id)}</code>`;
  const subParts: string[] = [];
  if (item.path) subParts.push(item.path);
  if (item.branch && item.title) subParts.push(`分支 ${item.branch}`);
  if (item.userBranch) subParts.push(`用户分支 ${item.userBranch}（保留）`);
  if (item.pinned) subParts.push('已锁定');
  if (item.reason) subParts.push(item.reason);
  const disabledAttr = blocked || busy ? ' disabled' : '';
  return `<tr class="wt-row${dirty ? ' is-dirty' : ''}${blocked ? ' is-blocked' : ''}" data-wt-item-row="${esc(item.id)}" data-wt-kind="${item.kind}">
    <td class="wt-col-check"><input type="checkbox" data-wt-select="${esc(item.id)}"${checked ? ' checked' : ''}${disabledAttr} aria-label="选择 ${esc(item.path ?? item.branch ?? item.id)}"></td>
    <td class="wt-col-kind"><span class="wt-kind-pill is-${item.kind}">${esc(kindLabel)}</span></td>
    <td class="wt-col-target"><div class="wt-target-main">${labelTitle}</div>${subParts.length ? `<div class="wt-target-sub">${esc(subParts.join(' · '))}</div>` : ''}</td>
    <td class="wt-col-status">${badge ? `<span class="wt-status-pill is-${badge.tone}" title="${esc(badge.title)}">${esc(badge.label)}</span>` : '—'}</td>
    <td class="wt-col-size n">${esc(formatWorktreeBytes(item.sizeBytes))}</td>
  </tr>`;
}

export function worktreesInventoryHtml(state: WorktreesSettingsViewState): string {
  if (!state.data) return '';
  const { items } = state.data;
  const busy = Boolean(state.busy);
  const loading = Boolean(state.loading);
  const busyAttr = busy ? ' disabled' : '';
  const safeCount = items.filter(item => item.safeDefault && !isBlockedInventoryItem(item)).length;
  const selectedItems = items.filter(item => state.selectedIds.has(item.id) && !isBlockedInventoryItem(item));
  const selectedDirty = selectedItems.filter(isDirtyInventoryItem);
  const canSubmitSelected = selectedItems.length > 0 && (selectedDirty.length === 0 || state.forceConfirm) && !busy;

  // 按项目分组展示，未识别归属的孤儿目录单独放最后
  const groups = new Map<string, { id: string; name: string; items: WorktreeInventoryItem[] }>();
  for (const item of items) {
    const key = item.projectId ?? '__unassigned__';
    let group = groups.get(key);
    if (!group) {
      group = { id: key, name: item.projectName ?? item.projectId ?? '未归属项目（孤儿目录）', items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  const orderedGroups = [...groups.values()].sort((a, b) => {
    if (a.id === '__unassigned__' && b.id !== '__unassigned__') return 1;
    if (b.id === '__unassigned__' && a.id !== '__unassigned__') return -1;
    return 0;
  });

  const dirtyConfirmHtml = selectedDirty.length > 0
    ? `<div class="wt-dirty-confirm" data-wt-dirty-confirm role="alert">
        <label class="setup-check">
          <input type="checkbox" data-wt-force-confirm${state.forceConfirm ? ' checked' : ''}${busyAttr}>
          <span>已勾选 <b>${selectedDirty.length}</b> 项包含未提交改动或未合并提交，我确认永久丢弃这些改动并清理</span>
        </label>
      </div>`
    : '';

  const groupsHtml = orderedGroups.length > 0
    ? orderedGroups.map(group => `<div class="wt-project-section" data-wt-project-group="${esc(group.id)}">
        <h4 class="wt-project-title">${esc(group.name)}<span class="count">${group.items.length}</span></h4>
        <div class="rules-wrap"><table class="rules wt-table">
          <thead><tr><th class="wt-col-check">选</th><th>类别</th><th>目录 / 分支</th><th>改动状态</th><th class="wt-col-size">磁盘占用</th></tr></thead>
          <tbody>${group.items.map(item => renderItemRow(item, state.selectedIds.has(item.id), busy)).join('')}</tbody>
        </table></div>
      </div>`).join('')
    : '<p class="setup-empty" data-wt-empty>当前没有托管 Worktree、历史平铺目录、孤儿目录或遗留 agent-os/* 分支。</p>';

  return `<section class="slot wt-inventory-card" data-wt-inventory>
      <div class="wt-inventory-head">
        <h3 class="slot-title">跨项目存量与遗留盘点<span class="count">${items.length}</span></h3>
        <div class="wt-inventory-actions">
          <button type="button" class="btn-line" data-wt-refresh${busy || loading ? ' disabled' : ''}>${loading ? '盘点中…' : '刷新盘点'}</button>
          <button type="button" class="btn-line" data-wt-clean-safe${safeCount === 0 || busy ? ' disabled' : ''}>清理全部零改动 / 已合入项（${safeCount}）</button>
          <button type="button" class="btn-ink" data-wt-clean-selected${canSubmitSelected ? '' : ' disabled'}>清理已勾选（${selectedItems.length}）</button>
        </div>
      </div>
      <p class="setup-note">默认仅勾选零改动与已合入项，绝不自动勾选或删除未提交改动、未合并提交、运行中或外部终端占用的目录。</p>
      ${dirtyConfirmHtml}
      ${groupsHtml}
    </section>`;
}

export function worktreesSettingsHtml(state: WorktreesSettingsViewState): string {
  if (!state.data) {
    return `<div class="empty" data-worktrees-settings>
      <p class="empty-title">${state.error ? '无法读取 Worktree 盘点' : '正在盘点本机 Worktree 与遗留分支…'}</p>
      ${state.error ? `<p class="empty-text">${esc(state.error)}</p><button type="button" class="btn-line" data-wt-refresh${state.loading ? ' disabled' : ''}>${state.loading ? '重试中…' : '重试'}</button>` : ''}
    </div>`;
  }
  const { settings } = state.data;
  const busy = Boolean(state.busy);
  const busyAttr = busy ? ' disabled' : '';
  const draftAutoCleanup = state.policyDraft ? state.policyDraft.autoCleanup : settings.autoCleanup;
  const draftMaxRetained = state.policyDraft ? state.policyDraft.maxRetained : String(settings.maxRetained);

  const noticeHtml = state.notice
    ? `<p class="orders-notice${state.notice.error ? ' is-error' : ''}" data-wt-notice role="status">${esc(state.notice.message)}</p>`
    : '';
  const errorHtml = state.error
    ? `<p class="orders-notice is-error" data-wt-error role="alert">${esc(state.error)}</p>`
    : '';

  const policyHtml = `<section class="slot wt-policy-card" data-wt-policy>
    <h3 class="slot-title">自动回收策略</h3>
    <p class="setup-note">归档、验收或超限时自动把改动安全冻结进主仓库快照再释放磁盘，随时可原路径恢复；已锁定、运行中与外部终端占用的 Worktree 严格豁免。</p>
    <div class="wt-root-row">
      <span class="wt-root-label">托管根目录</span>
      <code class="wt-root-path" data-wt-root-path>${esc(settings.worktreeDir)}</code>
      ${state.canRevealInFinder ? `<button type="button" class="btn-line" data-wt-reveal-root${busyAttr}>在 Finder 中显示</button>` : ''}
    </div>
    <form class="wt-policy-form" data-wt-settings-form>
      <label class="setup-check">
        <input type="checkbox" name="autoCleanup"${draftAutoCleanup ? ' checked' : ''}${busyAttr}>
        <span>启用后台上限自动快照卸载</span>
      </label>
      <label class="wt-limit-field">
        <span>全局最多保留活跃 Worktree</span>
        <input type="number" name="maxRetained" min="0" max="200" step="1" required value="${esc(draftMaxRetained)}"${busyAttr}>
        <span class="wt-limit-meter n" data-wt-mounted-meter>当前活跃 ${settings.mountedCount} / 上限 ${settings.maxRetained || '不限'}</span>
      </label>
      <div class="wt-policy-actions">
        <button type="submit" class="btn-ink" data-wt-save-settings${busyAttr}>保存策略</button>
        <span class="setup-note">设为 0 表示关闭后台上限淘汰；立即生效，无需重启核心。</span>
      </div>
    </form>
  </section>`;

  return `<div class="wt-settings" data-worktrees-settings>
    ${noticeHtml}${errorHtml}
    ${policyHtml}
    ${worktreesInventoryHtml(state)}
  </div>`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

export type WorktreesSettingsApi = Pick<
  CoreClient,
  'cockpitWorktrees' | 'updateWorktreeSettings' | 'cleanupCockpitWorktrees'
>;

export interface WorktreesSettingsControllerOptions {
  container: HTMLElement;
  client: WorktreesSettingsApi;
  isLocalCore: () => boolean;
  onClose?: () => void;
}

export class WorktreesSettingsController {
  private readonly container: HTMLElement;
  private readonly client: WorktreesSettingsApi;
  private readonly isLocalCore: () => boolean;
  private readonly onClose?: () => void;

  private data?: WorktreeInventoryResponse;
  private loading = true;
  private busy = false;
  private error?: string;
  private notice?: { message: string; error?: boolean };
  private selected = new Set<string>();
  private forceConfirm = false;
  private policyDraft?: WorktreePolicyDraft;
  private loadSeq = 0;
  private destroyed = false;

  private readonly handleClick = (event: Event) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('button');
    if (!target) return;
    if (target.hasAttribute('data-wt-close')) {
      this.onClose?.();
      return;
    }
    if (target.hasAttribute('data-wt-refresh')) {
      void this.loadWorktrees();
      return;
    }
    if (target.hasAttribute('data-wt-clean-safe')) {
      void this.runWorktreeCleanup('safe');
      return;
    }
    if (target.hasAttribute('data-wt-clean-selected')) {
      void this.runWorktreeCleanup('selected');
      return;
    }
    if (target.hasAttribute('data-wt-reveal-root')) {
      void this.revealWorktreeRoot();
    }
  };

  private readonly handleInput = (event: Event) => {
    const el = event.target as HTMLElement | null;
    const form = el?.closest<HTMLFormElement>('[data-wt-settings-form]');
    if (form) this.rememberPolicyDraft(form);
  };

  private readonly handleChange = (event: Event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target) return;
    const form = target.closest<HTMLFormElement>('[data-wt-settings-form]');
    if (form) {
      this.rememberPolicyDraft(form);
      return;
    }
    if (target.dataset.wtSelect) {
      const id = target.dataset.wtSelect;
      if (target.checked) this.selected.add(id);
      else this.selected.delete(id);
      this.renderInventoryOnly({ kind: 'select', id });
      return;
    }
    if (target.hasAttribute('data-wt-force-confirm')) {
      this.forceConfirm = target.checked;
      this.renderInventoryOnly({ kind: 'force' });
    }
  };

  private readonly handleSubmit = (event: Event) => {
    const form = (event.target as HTMLElement | null)?.closest<HTMLFormElement>('[data-wt-settings-form]');
    if (!form) return;
    event.preventDefault();
    void this.saveWorktreeSettings(form);
  };

  constructor(options: WorktreesSettingsControllerOptions) {
    this.container = options.container;
    this.client = options.client;
    this.isLocalCore = options.isLocalCore;
    this.onClose = options.onClose;
    this.container.addEventListener('click', this.handleClick);
    this.container.addEventListener('input', this.handleInput);
    this.container.addEventListener('change', this.handleChange);
    this.container.addEventListener('submit', this.handleSubmit);
    this.render();
    void this.loadWorktrees();
  }

  destroy(): void {
    this.destroyed = true;
    this.loadSeq++;
    this.container.removeEventListener('click', this.handleClick);
    this.container.removeEventListener('input', this.handleInput);
    this.container.removeEventListener('change', this.handleChange);
    this.container.removeEventListener('submit', this.handleSubmit);
  }

  private rememberPolicyDraft(form: HTMLFormElement): void {
    const autoCleanup = form.querySelector<HTMLInputElement>('input[name="autoCleanup"]')?.checked
      ?? this.policyDraft?.autoCleanup
      ?? this.data?.settings.autoCleanup
      ?? true;
    const maxRetained = form.querySelector<HTMLInputElement>('input[name="maxRetained"]')?.value
      ?? this.policyDraft?.maxRetained
      ?? String(this.data?.settings.maxRetained ?? 0);
    this.policyDraft = { autoCleanup, maxRetained };
  }

  private viewState(): WorktreesSettingsViewState {
    return {
      data: this.data,
      loading: this.loading,
      busy: this.busy,
      error: this.error,
      notice: this.notice,
      selectedIds: this.selected,
      forceConfirm: this.forceConfirm,
      canRevealInFinder: inTauri() && this.isLocalCore(),
      policyDraft: this.policyDraft,
    };
  }

  private renderInventoryOnly(focusTarget?: { kind: 'select'; id: string } | { kind: 'force' }): void {
    const form = this.container.querySelector<HTMLFormElement>('[data-wt-settings-form]');
    if (form) this.rememberPolicyDraft(form);
    const inv = this.container.querySelector<HTMLElement>('[data-wt-inventory]');
    if (!inv || !this.data) {
      this.render();
      return;
    }
    inv.outerHTML = worktreesInventoryHtml(this.viewState());
    if (focusTarget?.kind === 'select') {
      [...this.container.querySelectorAll<HTMLInputElement>('[data-wt-select]')]
        .find(el => el.dataset.wtSelect === focusTarget.id)?.focus({ preventScroll: true });
    } else if (focusTarget?.kind === 'force') {
      this.container.querySelector<HTMLElement>('[data-wt-force-confirm]')?.focus({ preventScroll: true });
    }
  }

  async loadWorktrees(preserveNotice = false): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    if (!preserveNotice) this.notice = undefined;
    this.render();
    try {
      const data = await this.client.cockpitWorktrees();
      if (seq !== this.loadSeq || this.destroyed) return;
      this.data = data;
      this.error = undefined;
      this.selected = new Set(data.items.filter(item => item.safeDefault && !isBlockedInventoryItem(item)).map(item => item.id));
      this.forceConfirm = false;
    } catch (error) {
      if (seq !== this.loadSeq || this.destroyed) return;
      this.error = errorMessage(error);
    } finally {
      if (seq === this.loadSeq && !this.destroyed) {
        this.loading = false;
        this.render();
      }
    }
  }

  private async saveWorktreeSettings(form: HTMLFormElement): Promise<void> {
    if (this.busy) return;
    this.rememberPolicyDraft(form);
    const formData = new FormData(form);
    const autoCleanup = formData.has('autoCleanup');
    const rawMax = String(formData.get('maxRetained') ?? '').trim();
    const maxRetained = rawMax === '' ? Number.NaN : Number(rawMax);
    if (!rawMax || !/^\d+$/.test(rawMax) || !Number.isInteger(maxRetained) || maxRetained < 0 || maxRetained > 200) {
      this.notice = { message: '请填写 0 至 200 的整数作为保留上限（留空不可保存；设为 0 表示关闭上限淘汰）', error: true };
      this.render();
      return;
    }
    this.busy = true;
    this.notice = undefined;
    this.render();
    try {
      const updated = await this.client.updateWorktreeSettings({ autoCleanup, maxRetained });
      if (this.destroyed) return;
      this.policyDraft = undefined;
      const evictedCount = updated.evicted?.length ?? 0;
      this.notice = {
        message: evictedCount > 0
          ? `策略已保存并立即生效，已自动快照卸载 ${evictedCount} 个超限空闲 Worktree。`
          : '策略已保存并立即生效。',
      };
      await this.loadWorktrees(true);
    } catch (error) {
      if (this.destroyed) return;
      this.notice = { message: `保存失败：${errorMessage(error)}`, error: true };
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async runWorktreeCleanup(mode: 'safe' | 'selected'): Promise<void> {
    if (this.busy || !this.data) return;
    const chosen = mode === 'safe'
      ? this.data.items.filter(item => item.safeDefault && !isBlockedInventoryItem(item))
      : this.data.items.filter(item => this.selected.has(item.id) && !isBlockedInventoryItem(item));
    if (!chosen.length) return;
    const hasDirty = chosen.some(isDirtyInventoryItem);
    if (hasDirty && !this.forceConfirm) {
      this.notice = { message: '已勾选含未提交或未合并改动的条目，请先勾选下方红框确认后再清理。', error: true };
      this.render();
      return;
    }
    const targets: WorktreeCleanupTarget[] = chosen.map(item => ({
      kind: item.kind,
      ...(item.projectId ? { projectId: item.projectId } : {}),
      ...(item.path ? { path: item.path } : {}),
      ...(item.branch ? { branch: item.branch } : {}),
      ...(item.workItemId ? { workItemId: item.workItemId } : {}),
    }));
    this.busy = true;
    this.notice = undefined;
    this.render();
    try {
      const result = await this.client.cleanupCockpitWorktrees(targets, hasDirty);
      if (this.destroyed) return;
      const bits: string[] = [];
      if (result.cleaned.length) bits.push(`已清理 ${result.cleaned.length} 项（释放 ${formatWorktreeBytes(result.freedBytes)}）`);
      if (result.skipped.length) bits.push(`跳过 ${result.skipped.length} 项（${result.skipped[0].reason}）`);
      this.notice = {
        message: bits.join('；') || '没有可清理的条目。',
        error: result.cleaned.length === 0 && result.skipped.length > 0,
      };
      await this.loadWorktrees(true);
    } catch (error) {
      if (this.destroyed) return;
      this.notice = { message: `清理失败：${errorMessage(error)}`, error: true };
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async revealWorktreeRoot(): Promise<void> {
    const dir = this.data?.settings.worktreeDir;
    if (!dir) return;
    if (!inTauri() || !this.isLocalCore()) {
      this.notice = {
        message: `当前连接的是远端核心，无法直接打开本机 Finder：${dir}`,
        error: true,
      };
      this.render();
      return;
    }
    try {
      await invoke('open_worktree_path', { worktree: dir, path: '.', reveal: true });
    } catch (error) {
      if (this.destroyed) return;
      const raw = errorMessage(error);
      const message = raw.includes('目录尚未创建') || raw.includes('找不到会话的 worktree') || raw.includes('找不到该目录')
        ? `托管根目录尚未在本机创建（首次创建 Worktree 会话后会自动生成；若连接的是远程核心，则无法直接打开本机 Finder）：${dir}`
        : `无法在 Finder 中打开：${raw}`;
      this.notice = { message, error: true };
      this.render();
    }
  }

  private render(): void {
    if (this.destroyed) return;
    this.container.innerHTML = `<div class="cockpit-confirm-card wt-dialog-card" data-wt-dialog>
      <div class="proc-dialog-head">
        <h2>Worktree 治理</h2>
        <button type="button" class="btn-line" data-wt-close${this.busy ? ' disabled' : ''}>关闭</button>
      </div>
      ${worktreesSettingsHtml(this.viewState())}
    </div>`;
  }
}
