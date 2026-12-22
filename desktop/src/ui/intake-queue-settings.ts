/**
 * 驾驶舱「值守队列与 Webhook」治理弹窗控制器（支柱 3）。
 *
 * 严守 desktop/DESIGN.md：
 * - 不新增第 4 栏或顶栏噪音，从核心菜单直达；
 * - 90% 黑白灰 + 10% 单一强调色，4px 硬栅格，单层扁平布局，零 window.confirm / alert / prompt。
 */
import type { CoreClient } from '../api.js';
import type { CockpitProject } from '../cockpit.js';
import type {
  IntakePriority,
  IntakeQueueItem,
  IntakeQueueSettings,
  IntakeQueueStatus,
  IntakeRouteMatchKind,
  IntakeRoutingRule,
} from '../../../src/task-center/intake-queue.js';
import type {
  OutboundWebhookDeliveryRecord,
  OutboundWebhookRecord,
} from '../../../src/task-center/outbound-webhooks.js';
import { clock, esc } from './dom.js';

export type IntakeTab = 'queue' | 'routes' | 'webhooks';

const STATUS_LABELS: Record<IntakeQueueStatus, string> = {
  needs_routing: '待指派项目',
  queued: '排队中',
  running: '运行中',
  awaiting_human: '等你确认',
  completed: '已交付',
  failed: '失败',
  cancelled: '已取消',
};

const MATCH_KIND_LABELS: Record<IntakeRouteMatchKind, string> = {
  channel_group: '群聊 ID',
  repo: 'Git 仓库',
  keyword: '关键词',
  channel: '来源通道',
};

export interface IntakeQueueViewState {
  tab: IntakeTab;
  loading: boolean;
  busy: boolean;
  error: string;
  notice: string;
  /** 危险操作行内二次确认键（零 window.confirm）：如 cancel:<id> / delete-rule:<id> / delete-webhook:<id> */
  pendingConfirmKey?: string;
  /** 保留尚未提交的入队表单草稿，避免异步刷新重写 DOM 冲掉用户输入 */
  enqueueDraft?: { projectId: string; priority: IntakePriority; title: string; goal: string };
  items: IntakeQueueItem[];
  counts: Record<IntakeQueueStatus, number>;
  settings?: IntakeQueueSettings;
  routes: IntakeRoutingRule[];
  webhooks: OutboundWebhookRecord[];
  deliveries: OutboundWebhookDeliveryRecord[];
  projects: readonly CockpitProject[];
  canManageAdmin: boolean;
}

export function intakeQueueDialogHtml(state: IntakeQueueViewState): string {
  const busyAttr = state.busy ? ' disabled' : '';
  const projectName = (id?: string) => state.projects.find(p => p.id === id)?.name ?? id ?? '未锚定';
  const settings = state.settings;
  const activeCount = (state.counts.running ?? 0) + (state.counts.queued ?? 0) + (state.counts.awaiting_human ?? 0);

  let bodyHtml = '';
  if (state.loading && !settings) {
    bodyHtml = '<p class="iq-empty">正在读取值守队列…</p>';
  } else if (state.tab === 'queue') {
    const projectOptions = state.projects.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    const itemsHtml = state.items.length === 0
      ? '<p class="iq-empty">队列为空。可通过下方表单、CLI（pnpm center:enqueue）或外部桥接入队。</p>'
      : `<div class="iq-list">${state.items.map(item => {
          const sourceTag = item.source?.channel
            ? `${item.source.channel}${item.source.requester ? ` · ${item.source.requester}` : ''}`
            : item.createdBy;
          const branchTag = item.deliveryReport?.branchName
            ? `<code class="iq-code">${esc(item.deliveryReport.branchName)}</code>`
            : '';
          const routePicker = item.status === 'needs_routing' && state.projects.length > 0
            ? `<div class="iq-inline-route">
                <select class="iq-select" data-iq-assign-project="${esc(item.id)}"${busyAttr}>${projectOptions}</select>
                <button type="button" class="iq-btn is-primary" data-iq-route-submit="${esc(item.id)}"${busyAttr}>指派并入队</button>
              </div>`
            : '';
          return `<article class="iq-row" data-iq-item="${esc(item.id)}" data-iq-status="${esc(item.status)}">
            <div class="iq-row-main">
              <div class="iq-row-head">
                <span class="iq-status is-${esc(item.status)}">${esc(STATUS_LABELS[item.status])}</span>
                <strong class="iq-row-title">${esc(item.title)}</strong>
                <span class="iq-meta">${esc(projectName(item.projectId))} · ${esc(sourceTag)} · ${esc(clock(item.createdAt))}</span>
              </div>
              ${item.resultSummary ? `<p class="iq-desc">${esc(item.resultSummary)}</p>` : ''}
              ${item.lastError ? `<p class="iq-err">${esc(item.lastError)}</p>` : ''}
              ${branchTag}
              ${routePicker}
            </div>
            <div class="iq-row-actions">
              ${item.workItemId ? `<button type="button" class="iq-btn" data-iq-open-session="${esc(item.workItemId)}"${busyAttr}>打开会话 ›</button>` : ''}
              ${item.status === 'failed' || item.status === 'cancelled' ? `<button type="button" class="iq-btn" data-iq-retry="${esc(item.id)}"${busyAttr}>重新入队</button>` : ''}
              ${item.status === 'needs_routing' || item.status === 'queued' || item.status === 'running' || item.status === 'awaiting_human'
                ? (state.pendingConfirmKey === `cancel:${item.id}`
                  ? `<button type="button" class="iq-btn is-primary" data-iq-cancel-confirm="${esc(item.id)}"${busyAttr}>确认取消</button><button type="button" class="iq-btn is-ghost" data-iq-confirm-dismiss${busyAttr}>返回</button>`
                  : `<button type="button" class="iq-btn is-ghost" data-iq-cancel="${esc(item.id)}"${busyAttr}>取消</button>`)
                : ''}
            </div>
          </article>`;
        }).join('')}</div>`;

    const settingsBar = settings
      ? `<section class="iq-settings-bar" data-iq-settings>
          <div class="iq-setting-item">
            <span>自动出队</span>
            <button type="button" class="cv-switch" role="switch" aria-label="自动出队" aria-checked="${!settings.paused}" data-iq-toggle-paused${busyAttr}></button>
          </div>
          <label class="iq-setting-item">
            <span>全局并发</span>
            <input type="number" class="iq-num" min="1" max="8" value="${settings.maxConcurrentSessions}" data-iq-setting="maxConcurrentSessions"${busyAttr}>
          </label>
          <label class="iq-setting-item">
            <span>单项目并发</span>
            <input type="number" class="iq-num" min="1" max="4" value="${settings.maxConcurrentPerProject}" data-iq-setting="maxConcurrentPerProject"${busyAttr}>
          </label>
          <label class="iq-setting-item">
            <span>默认交付</span>
            <select class="iq-select" data-iq-setting="defaultDeliveryAction"${busyAttr}>
              <option value="commit_branch"${settings.defaultDeliveryAction === 'commit_branch' ? ' selected' : ''}>本地分支提交</option>
              <option value="ready_for_review"${settings.defaultDeliveryAction === 'ready_for_review' ? ' selected' : ''}>保持工作区就绪</option>
            </select>
          </label>
          <div class="iq-setting-item">
            <span>队列防休眠</span>
            <button type="button" class="cv-switch" role="switch" aria-label="队列防休眠" aria-checked="${settings.autoKeepAwake}" data-iq-toggle-keep-awake${busyAttr}></button>
          </div>
        </section>`
      : '';

    const draft = state.enqueueDraft;
    const enqueueProjectOptions = state.projects.map(p =>
      `<option value="${esc(p.id)}"${draft?.projectId === p.id ? ' selected' : ''}>${esc(p.name)}</option>`,
    ).join('');
    const draftPriority = draft?.priority ?? 'normal';
    const enqueueForm = state.projects.length > 0
      ? `<form class="iq-form" data-iq-enqueue-form>
          <div class="iq-form-row">
            <select name="projectId" class="iq-select" aria-label="目标项目"${busyAttr}>${enqueueProjectOptions}</select>
            <select name="priority" class="iq-select" aria-label="优先级"${busyAttr}>
              <option value="normal"${draftPriority === 'normal' ? ' selected' : ''}>普通优先级</option>
              <option value="high"${draftPriority === 'high' ? ' selected' : ''}>高优先级</option>
              <option value="urgent"${draftPriority === 'urgent' ? ' selected' : ''}>紧急</option>
              <option value="low"${draftPriority === 'low' ? ' selected' : ''}>低优先级</option>
            </select>
            <input type="text" name="title" class="iq-input" placeholder="任务标题" maxlength="200" value="${esc(draft?.title ?? '')}" required${busyAttr}>
          </div>
          <textarea name="goal" class="iq-textarea" rows="2" placeholder="需求目标（出队后自动在独立 Worktree 开启全流程闭环）" maxlength="10000" required${busyAttr}>${esc(draft?.goal ?? '')}</textarea>
          <div class="iq-form-foot">
            <button type="submit" class="iq-btn is-primary"${busyAttr}>加入值守队列</button>
          </div>
        </form>`
      : '<p class="iq-empty">请先在左侧添加至少一个本地项目后再入队任务。</p>';

    bodyHtml = `${settingsBar}${enqueueForm}${itemsHtml}`;
  } else if (state.tab === 'routes') {
    const projectOptions = state.projects.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    const addRuleForm = state.canManageAdmin && state.projects.length > 0
      ? `<form class="iq-form" data-iq-route-form>
          <div class="iq-form-row">
            <input type="text" name="label" class="iq-input" placeholder="规则名称（如 飞书后端群）" maxlength="80" required${busyAttr}>
            <select name="matchKind" class="iq-select"${busyAttr}>
              <option value="channel_group">群聊 ID</option>
              <option value="repo">Git 仓库（owner/repo）</option>
              <option value="keyword">关键词标签</option>
              <option value="channel">来源通道</option>
            </select>
            <input type="text" name="matchValue" class="iq-input" placeholder="匹配值（如 oc_xxx 或 group/repo）" maxlength="200" required${busyAttr}>
            <select name="projectId" class="iq-select"${busyAttr}>${projectOptions}</select>
          </div>
          <div class="iq-form-foot"><button type="submit" class="iq-btn is-primary"${busyAttr}>保存路由规则</button></div>
        </form>`
      : '';
    const rulesHtml = state.routes.length === 0
      ? '<p class="iq-empty">尚未配置路由规则。</p>'
      : `<div class="iq-list">${state.routes.map(rule => `<div class="iq-row" data-iq-rule="${esc(rule.id)}">
          <div class="iq-row-main">
            <div class="iq-row-head">
              <span class="iq-status">${esc(MATCH_KIND_LABELS[rule.matchKind])}</span>
              <strong>${esc(rule.label)}</strong>
              <code class="iq-code">${esc(rule.matchValue)}</code>
              <span class="iq-meta">→ ${esc(projectName(rule.projectId))}</span>
            </div>
          </div>
          ${state.canManageAdmin ? `<div class="iq-row-actions">${state.pendingConfirmKey === `delete-rule:${rule.id}`
            ? `<button type="button" class="iq-btn is-primary" data-iq-delete-rule-confirm="${esc(rule.id)}"${busyAttr}>确认删除</button><button type="button" class="iq-btn is-ghost" data-iq-confirm-dismiss${busyAttr}>返回</button>`
            : `<button type="button" class="iq-btn is-ghost" data-iq-delete-rule="${esc(rule.id)}"${busyAttr}>删除</button>`}</div>` : ''}
        </div>`).join('')}</div>`;
    bodyHtml = `${addRuleForm}${rulesHtml}`;
  } else {
    const addWebhookForm = state.canManageAdmin
      ? `<form class="iq-form" data-iq-webhook-form>
          <div class="iq-form-row">
            <input type="text" name="label" class="iq-input" placeholder="桥接名称（如 飞书通知桥）" maxlength="80" required${busyAttr}>
            <input type="url" name="url" class="iq-input" placeholder="https://example.com/armil-callback" maxlength="1000" required${busyAttr}>
            <input type="password" name="secret" class="iq-input" placeholder="HMAC 签名密钥（可选）" maxlength="256"${busyAttr}>
          </div>
          <div class="iq-form-foot"><button type="submit" class="iq-btn is-primary"${busyAttr}>添加出站 Webhook</button></div>
        </form>`
      : '<p class="iq-empty">出站 Webhook 仅限目标 Mac 本机管理员配置。</p>';
    const hooksHtml = state.webhooks.length === 0
      ? '<p class="iq-empty">尚未配置出站 Webhook。</p>'
      : `<div class="iq-list">${state.webhooks.map(wh => `<div class="iq-row" data-iq-webhook="${esc(wh.id)}">
          <div class="iq-row-main">
            <div class="iq-row-head">
              <span class="iq-status ${wh.enabled ? 'is-running' : 'is-cancelled'}">${wh.enabled ? '已启用' : '已停用'}</span>
              <strong>${esc(wh.label)}</strong>
              <code class="iq-code">${esc(wh.url)}</code>
              ${wh.hasSecret ? `<span class="iq-meta">HMAC ${esc(wh.secretPreview)}</span>` : ''}
            </div>
          </div>
          ${state.canManageAdmin ? `<div class="iq-row-actions">
            <button type="button" class="iq-btn" data-iq-test-webhook="${esc(wh.id)}"${busyAttr}>测试推送</button>
            ${state.pendingConfirmKey === `delete-webhook:${wh.id}`
              ? `<button type="button" class="iq-btn is-primary" data-iq-delete-webhook-confirm="${esc(wh.id)}"${busyAttr}>确认删除</button><button type="button" class="iq-btn is-ghost" data-iq-confirm-dismiss${busyAttr}>返回</button>`
              : `<button type="button" class="iq-btn is-ghost" data-iq-delete-webhook="${esc(wh.id)}"${busyAttr}>删除</button>`}
          </div>` : ''}
        </div>`).join('')}</div>`;
    const deliveriesHtml = state.deliveries.length > 0
      ? `<section class="iq-deliveries">
          <h4>最近投递记录</h4>
          <div class="iq-list">${state.deliveries.slice(0, 10).map(d => `<div class="iq-row">
            <div class="iq-row-main"><span class="iq-status ${d.status === 'delivered' ? 'is-completed' : 'is-failed'}">${d.status === 'delivered' ? '成功' : '失败'}</span>
            <code class="iq-code">${esc(d.eventType)}</code>
            <span class="iq-meta">${d.httpStatus ? `HTTP ${d.httpStatus}` : ''}${d.error ? ` · ${esc(d.error)}` : ''} · ${esc(clock(d.createdAt))}</span></div>
          </div>`).join('')}</div>
        </section>`
      : '';
    bodyHtml = `${addWebhookForm}${hooksHtml}${deliveriesHtml}`;
  }

  return `<div class="iq-dialog" data-iq-dialog>
    <header class="iq-head">
      <div class="iq-head-l">
        <h3>值守队列与 Webhook</h3>
        <span class="iq-count n">${activeCount} 活跃 · ${state.counts.completed ?? 0} 已交付</span>
      </div>
      <div class="iq-head-r">
        <button type="button" class="iq-btn is-ghost" data-iq-refresh${busyAttr}>刷新</button>
        <button type="button" class="iq-btn is-ghost" data-iq-close aria-label="关闭">×</button>
      </div>
    </header>
    <nav class="iq-tabs" role="tablist">
      <button type="button" role="tab" aria-selected="${state.tab === 'queue'}" data-iq-tab="queue">任务队列</button>
      <button type="button" role="tab" aria-selected="${state.tab === 'routes'}" data-iq-tab="routes">项目路由（${state.routes.length}）</button>
      <button type="button" role="tab" aria-selected="${state.tab === 'webhooks'}" data-iq-tab="webhooks">出站 Webhook（${state.webhooks.length}）</button>
    </nav>
    ${state.error ? `<p class="iq-err" role="alert">${esc(state.error)}</p>` : ''}
    ${state.notice ? `<p class="iq-notice" role="status">${esc(state.notice)}</p>` : ''}
    <div class="iq-body">${bodyHtml}</div>
  </div>`;
}

export interface IntakeQueueSettingsControllerOptions {
  container: HTMLElement;
  client: CoreClient;
  projects: () => readonly CockpitProject[];
  canManageAdmin: () => boolean;
  onOpenSession: (workItemId: string) => void;
  onClose: () => void;
}

export class IntakeQueueSettingsController {
  private disposed = false;
  private loadSeq = 0;
  private deliveriesSeq = 0;
  private state: IntakeQueueViewState;
  private readonly onClick: (e: MouseEvent) => void;
  private readonly onChange: (e: Event) => void;
  private readonly onSubmit: (e: SubmitEvent) => void;

  constructor(private readonly opts: IntakeQueueSettingsControllerOptions) {
    this.state = {
      tab: 'queue',
      loading: true,
      busy: false,
      error: '',
      notice: '',
      items: [],
      counts: { needs_routing: 0, queued: 0, running: 0, awaiting_human: 0, completed: 0, failed: 0, cancelled: 0 },
      routes: [],
      webhooks: [],
      deliveries: [],
      projects: opts.projects(),
      canManageAdmin: opts.canManageAdmin(),
    };

    this.onClick = event => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
      if (!target || this.disposed) return;
      if (target.hasAttribute('data-iq-close')) { this.opts.onClose(); return; }
      if (target.hasAttribute('data-iq-refresh')) { void this.load(); return; }
      if (target.dataset.iqTab) {
        this.state.tab = target.dataset.iqTab as IntakeTab;
        this.state.error = '';
        this.state.notice = '';
        this.state.pendingConfirmKey = undefined;
        this.render();
        if (this.state.tab === 'webhooks' && this.state.canManageAdmin) {
          void this.loadDeliveries();
        }
        return;
      }
      if (target.hasAttribute('data-iq-confirm-dismiss')) {
        this.state.pendingConfirmKey = undefined;
        this.render();
        return;
      }
      if (target.dataset.iqOpenSession) {
        this.opts.onClose();
        this.opts.onOpenSession(target.dataset.iqOpenSession);
        return;
      }
      if (target.hasAttribute('data-iq-toggle-paused') && this.state.settings) {
        void this.run(async () => {
          const res = await this.opts.client.patchIntakeSettings({ paused: !this.state.settings!.paused });
          this.state.settings = res.settings;
          this.state.notice = res.settings.paused ? '已暂停自动出队' : '已恢复自动出队';
          await this.load(true);
        });
        return;
      }
      if (target.hasAttribute('data-iq-toggle-keep-awake') && this.state.settings) {
        void this.run(async () => {
          const res = await this.opts.client.patchIntakeSettings({ autoKeepAwake: !this.state.settings!.autoKeepAwake });
          this.state.settings = res.settings;
          this.render();
        });
        return;
      }
      if (target.dataset.iqRouteSubmit) {
        const id = target.dataset.iqRouteSubmit;
        const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
        const select = this.opts.container.querySelector<HTMLSelectElement>(`[data-iq-assign-project="${escapedId}"]`);
        const projectId = select?.value;
        if (projectId) {
          void this.run(async () => {
            await this.opts.client.routeIntakeItem(id, { projectId });
            this.state.notice = '已锚定项目并加入执行队列';
            await this.load(true);
          });
        }
        return;
      }
      if (target.dataset.iqCancel) {
        this.state.pendingConfirmKey = `cancel:${target.dataset.iqCancel}`;
        this.render();
        return;
      }
      if (target.dataset.iqCancelConfirm) {
        const id = target.dataset.iqCancelConfirm;
        this.state.pendingConfirmKey = undefined;
        void this.run(async () => {
          await this.opts.client.cancelIntakeItem(id);
          this.state.notice = '已取消队列任务';
          await this.load(true);
        });
        return;
      }
      if (target.dataset.iqRetry) {
        const id = target.dataset.iqRetry;
        void this.run(async () => {
          await this.opts.client.retryIntakeItem(id);
          this.state.notice = '已重新加入队列';
          await this.load(true);
        });
        return;
      }
      if (target.dataset.iqDeleteRule) {
        this.state.pendingConfirmKey = `delete-rule:${target.dataset.iqDeleteRule}`;
        this.render();
        return;
      }
      if (target.dataset.iqDeleteRuleConfirm) {
        const id = target.dataset.iqDeleteRuleConfirm;
        this.state.pendingConfirmKey = undefined;
        void this.run(async () => {
          const res = await this.opts.client.deleteIntakeRoute(id);
          this.state.routes = res.routes;
          this.state.notice = '路由规则已删除';
        });
        return;
      }
      if (target.dataset.iqDeleteWebhook) {
        this.state.pendingConfirmKey = `delete-webhook:${target.dataset.iqDeleteWebhook}`;
        this.render();
        return;
      }
      if (target.dataset.iqDeleteWebhookConfirm) {
        const id = target.dataset.iqDeleteWebhookConfirm;
        this.state.pendingConfirmKey = undefined;
        void this.run(async () => {
          const res = await this.opts.client.deleteIntakeWebhook(id);
          this.state.webhooks = res.webhooks;
          this.state.notice = 'Webhook 已删除';
        });
        return;
      }
      if (target.dataset.iqTestWebhook) {
        const id = target.dataset.iqTestWebhook;
        void this.run(async () => {
          const res = await this.opts.client.testIntakeWebhook(id);
          this.state.notice = res.delivery.status === 'delivered'
            ? `测试推送成功（HTTP ${res.delivery.httpStatus ?? 200}）`
            : `测试推送失败：${res.delivery.error ?? '未知错误'}`;
          await this.loadDeliveries();
        });
      }
    };

    this.onChange = event => {
      const target = event.target as HTMLInputElement | HTMLSelectElement | null;
      if (!target || this.disposed || !target.dataset.iqSetting) return;
      const key = target.dataset.iqSetting;
      void this.run(async () => {
        if (key === 'maxConcurrentSessions' || key === 'maxConcurrentPerProject') {
          const n = Number(target.value);
          if (!Number.isInteger(n) || n < 1) return;
          const res = await this.opts.client.patchIntakeSettings({ [key]: n });
          this.state.settings = res.settings;
        } else if (key === 'defaultDeliveryAction') {
          const res = await this.opts.client.patchIntakeSettings({
            defaultDeliveryAction: target.value === 'ready_for_review' ? 'ready_for_review' : 'commit_branch',
          });
          this.state.settings = res.settings;
        }
      });
    };

    this.onSubmit = event => {
      const form = event.target as HTMLFormElement | null;
      if (!form || this.disposed) return;
      event.preventDefault();
      const fd = new FormData(form);
      if (form.hasAttribute('data-iq-enqueue-form')) {
        void this.run(async () => {
          const res = await this.opts.client.enqueueIntakeTask({
            projectId: String(fd.get('projectId') ?? '').trim() || undefined,
            priority: (String(fd.get('priority') ?? 'normal') as IntakePriority),
            title: String(fd.get('title') ?? '').trim(),
            goal: String(fd.get('goal') ?? '').trim(),
          });
          this.state.enqueueDraft = undefined;
          this.state.notice = res.dispatched ? '已入队并自动拉起独立 Worktree 会话' : '已加入值守队列等待槽位';
          await this.load(true);
        });
      } else if (form.hasAttribute('data-iq-route-form')) {
        void this.run(async () => {
          const res = await this.opts.client.upsertIntakeRoute({
            label: String(fd.get('label') ?? '').trim(),
            matchKind: String(fd.get('matchKind') ?? 'channel_group') as IntakeRouteMatchKind,
            matchValue: String(fd.get('matchValue') ?? '').trim(),
            projectId: String(fd.get('projectId') ?? '').trim(),
          });
          this.state.routes = res.routes;
          this.state.notice = '路由规则已保存';
        });
      } else if (form.hasAttribute('data-iq-webhook-form')) {
        void this.run(async () => {
          const secret = String(fd.get('secret') ?? '').trim();
          const res = await this.opts.client.createIntakeWebhook({
            label: String(fd.get('label') ?? '').trim(),
            url: String(fd.get('url') ?? '').trim(),
            ...(secret ? { secret } : {}),
          });
          this.state.webhooks = res.webhooks;
          this.state.notice = '出站 Webhook 已添加';
        });
      }
    };

    this.opts.container.addEventListener('click', this.onClick);
    this.opts.container.addEventListener('change', this.onChange);
    this.opts.container.addEventListener('submit', this.onSubmit);
    this.render();
    void this.load();
  }

  private async run(work: () => Promise<void>): Promise<void> {
    if (this.state.busy || this.disposed) return;
    this.state.busy = true;
    this.state.error = '';
    this.render();
    try {
      await work();
    } catch (error) {
      this.state.error = (error as Error).message;
    } finally {
      this.state.busy = false;
      if (!this.disposed) this.render();
    }
  }

  private async loadDeliveries(): Promise<void> {
    const seq = ++this.deliveriesSeq;
    try {
      const res = await this.opts.client.intakeWebhookDeliveries(20);
      if (this.disposed || seq !== this.deliveriesSeq) return;
      this.state.deliveries = res.deliveries;
      this.render();
    } catch { /* ignore */ }
  }

  private async load(quiet = false): Promise<void> {
    const seq = ++this.loadSeq;
    if (!quiet) {
      this.state.loading = true;
      this.state.error = '';
      this.render();
    }
    try {
      const data = await this.opts.client.intakeQueue();
      if (this.disposed || seq !== this.loadSeq) return;
      this.state.items = data.items;
      this.state.counts = data.counts;
      this.state.settings = data.settings;
      this.state.routes = data.routes;
      if (data.webhooks) this.state.webhooks = data.webhooks;
      this.state.projects = this.opts.projects();
      this.state.canManageAdmin = this.opts.canManageAdmin();
    } catch (error) {
      if (!this.disposed && seq === this.loadSeq) this.state.error = (error as Error).message;
    } finally {
      if (!this.disposed && seq === this.loadSeq) {
        this.state.loading = false;
        this.render();
      }
    }
  }

  private captureEnqueueDraft(): void {
    const form = this.opts.container.querySelector<HTMLFormElement>('[data-iq-enqueue-form]');
    if (!form) return;
    const projectId = form.querySelector<HTMLSelectElement>('select[name="projectId"]')?.value ?? '';
    const priority = (form.querySelector<HTMLSelectElement>('select[name="priority"]')?.value ?? 'normal') as IntakePriority;
    const title = form.querySelector<HTMLInputElement>('input[name="title"]')?.value ?? '';
    const goal = form.querySelector<HTMLTextAreaElement>('textarea[name="goal"]')?.value ?? '';
    if (title || goal) {
      this.state.enqueueDraft = { projectId, priority, title, goal };
    } else if (this.state.enqueueDraft) {
      this.state.enqueueDraft = undefined;
    }
  }

  private render(): void {
    this.captureEnqueueDraft();
    this.opts.container.innerHTML = intakeQueueDialogHtml(this.state);
  }

  destroy(): void {
    this.disposed = true;
    this.opts.container.removeEventListener('click', this.onClick);
    this.opts.container.removeEventListener('change', this.onChange);
    this.opts.container.removeEventListener('submit', this.onSubmit);
  }
}
