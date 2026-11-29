/**
 * 工厂「设置 → Worktrees」全局治理页渲染（WT-06）：
 * - 不在驾驶舱主侧栏引入「工作区」一级导航，跨项目全局策略与四类存量/孤儿盘点统一收口在此分页；
 * - 上区：托管根目录只读展示（含在 Finder 中显示）、自动清理开关、全局保留上限（实时显示 活跃数 / 上限）；
 * - 下区：按项目分组的四类盘点表（活跃托管 / 历史平铺 / 孤儿目录 / 遗留 agent-os/* 分支）与一键安全清理。
 */
import { formatWorktreeChangeStatus, type WorktreeInventoryItem, type WorktreeInventoryKind, type WorktreeInventoryResponse } from '../cockpit.js';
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
