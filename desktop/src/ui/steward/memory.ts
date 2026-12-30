import type {
  StewardMemoryKind,
  StewardMemoryPreviewResult,
  StewardMemoryRecord,
  StewardMemoryScope,
  StewardMemoryStatus,
  StewardSettings,
} from '../../../../src/task-center/steward/contract.js';
import type { CoreClient } from '../../api.js';
import { disambiguateProjectNames, type CockpitProject } from '../../cockpit.js';
import { clock, esc, patchHtml } from '../dom.js';

interface MemorySectionContext {
  host: HTMLElement;
  client: CoreClient;
  signal: AbortSignal;
  enabled: boolean;
}

const SCOPE_LABEL: Record<StewardMemoryScope, string> = {
  project: '项目背景',
  mandate: '事项约束',
  personal: '个人偏好',
};

const KIND_LABEL: Record<StewardMemoryKind, string> = {
  decision: '已定决策',
  correction: '用户纠正',
  preference: '通用偏好',
  constraint: '明确约束',
};

const STATUS_LABEL: Record<StewardMemoryStatus, string> = {
  confirmed: '已确认',
  discussion: '仅讨论',
  example: '仅示例',
  rejected: '已否决',
  superseded: '已替代',
};

const SKIP_LABEL: Record<string, string> = {
  steward_disabled: '管家当前已停用，普通会话不注入任何背景。',
  host_mismatch: '主机标识不匹配，异机普通会话不注入任何背景。',
  non_local_admin: '非本机管理员发起的会话不注入共享背景。',
  project_not_readable: '该项目未在管家可读授权范围内，零注入（含个人偏好）。',
  directory_mismatch: '项目工作区目录已变更，等待重新授权，当前零注入。',
  goal_mode: '目标模式首轮跳过共享背景，避免影响原生 /goal 协议。',
  no_matching_memories: '当前项目暂无可共享的已确认背景。',
};

interface MemoryDraft {
  scope: StewardMemoryScope;
  projectId: string;
  kind: StewardMemoryKind;
  status: StewardMemoryStatus;
  title: string;
  content: string;
  sourceLabel: string;
}

function emptyDraft(defaultProjectId = ''): MemoryDraft {
  return {
    scope: defaultProjectId ? 'project' : 'personal',
    projectId: defaultProjectId,
    kind: 'decision',
    status: 'confirmed',
    title: '',
    content: '',
    sourceLabel: '',
  };
}

export class StewardMemorySection {
  private settings?: StewardSettings;
  private projects: CockpitProject[] = [];
  private active = false;
  private online = false;
  private items: StewardMemoryRecord[] = [];
  private hostId = '';
  private preview?: StewardMemoryPreviewResult;
  private previewProjectId = '';
  private draft: MemoryDraft = emptyDraft();
  private addOpen = false;
  private notice = '';
  private error = '';
  private busy = false;
  private opEpoch = 0;
  private abort?: AbortController;
  private opAbort?: AbortController;
  private lastKey = '';
  private renderedHtml = '';

  constructor(private readonly ctx: MemorySectionContext) {
    ctx.host.addEventListener('click', e => {
      const btn = (e.target as Element).closest<HTMLButtonElement>('button');
      if (!btn || this.busy) return;
      if (btn.dataset.memoryConfirm) {
        const item = this.items.find(m => m.id === btn.dataset.memoryConfirm);
        if (item) void this.patchItem(item, { status: 'confirmed', confirmAction: true });
      } else if (btn.dataset.memoryToggleShare) {
        const item = this.items.find(m => m.id === btn.dataset.memoryToggleShare);
        if (item) void this.patchItem(item, { sharedEnabled: !item.sharedEnabled });
      } else if (btn.dataset.memoryDelete) {
        void this.deleteItem(btn.dataset.memoryDelete);
      } else if (btn.hasAttribute('data-memory-preview-btn')) {
        const select = ctx.host.querySelector<HTMLSelectElement>('[data-memory-preview-project]');
        const projectId = select?.value || this.previewProjectId;
        if (projectId) {
          this.previewProjectId = projectId;
          void this.runPreview(projectId);
        }
      }
    }, { signal: ctx.signal });

    const syncField = (el: HTMLElement) => {
      if (el.matches('[data-memory-preview-project]')) {
        this.previewProjectId = (el as HTMLSelectElement).value;
        return;
      }
      if (!el.closest('[data-memory-form]')) return;
      const field = el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
      if (field.name === 'scope') {
        this.draft.scope = field.value as StewardMemoryScope;
        const projWrap = ctx.host.querySelector<HTMLElement>('[data-memory-project-wrap]');
        if (projWrap) projWrap.hidden = this.draft.scope === 'personal';
      } else if (field.name === 'projectId') this.draft.projectId = field.value;
      else if (field.name === 'kind') this.draft.kind = field.value as StewardMemoryKind;
      else if (field.name === 'status') this.draft.status = field.value as StewardMemoryStatus;
      else if (field.name === 'title') this.draft.title = field.value;
      else if (field.name === 'content') this.draft.content = field.value;
      else if (field.name === 'sourceLabel') this.draft.sourceLabel = field.value;
    };

    ctx.host.addEventListener('change', e => syncField(e.target as HTMLElement), { signal: ctx.signal });
    ctx.host.addEventListener('input', e => syncField(e.target as HTMLElement), { signal: ctx.signal });
    ctx.host.addEventListener('toggle', e => {
      const details = e.target as HTMLDetailsElement;
      if (details?.hasAttribute?.('data-memory-add')) this.addOpen = details.open;
    }, { signal: ctx.signal, capture: true });

    ctx.host.addEventListener('submit', e => {
      const form = (e.target as Element).closest<HTMLFormElement>('[data-memory-form]');
      if (!form) return;
      e.preventDefault();
      e.stopPropagation();
      if (!this.busy) void this.submitForm(form);
    }, { signal: ctx.signal });
  }

  dispose(): void {
    this.opEpoch += 1;
    this.abort?.abort();
    this.opAbort?.abort();
  }

  private isViewReady(): boolean {
    return Boolean(this.ctx.enabled && this.online && this.active && this.settings);
  }

  private isSectionVisible(): boolean {
    if (!this.isViewReady()) return false;
    // 启用且有可读项目时常显；停用或暂未勾选可读项目时，若仍留有个人偏好记忆也保持可见以便查看/遗忘
    return Boolean((this.settings!.enabled && this.settings!.projectIds.length > 0) || this.items.length > 0);
  }

  sync(params: { online: boolean; active: boolean; settings?: StewardSettings; projects: CockpitProject[] }): void {
    this.online = params.online;
    this.active = params.active;
    this.settings = params.settings;
    this.projects = params.projects;
    if (!this.isViewReady()) {
      this.opEpoch += 1;
      this.abort?.abort();
      this.opAbort?.abort();
      this.busy = false;
      this.lastKey = '';
      this.items = [];
      this.preview = undefined;
      this.notice = '';
      this.error = '';
      this.render();
      return;
    }
    const key = `${params.settings!.version}:${params.settings!.enabled ? 1 : 0}:${params.settings!.projectIds.join(',')}`;
    if (key !== this.lastKey) {
      this.opEpoch += 1;
      this.opAbort?.abort();
      this.busy = false;
      this.lastKey = key;
      this.preview = undefined;
      this.notice = '';
      void this.refresh();
    } else {
      this.render();
    }
  }

  async refresh(): Promise<void> {
    if (!this.isViewReady()) {
      this.items = [];
      this.render();
      return;
    }
    this.abort?.abort();
    const abort = this.abort = new AbortController();
    const epoch = this.opEpoch;
    try {
      const res = await this.ctx.client.stewardMemories(abort.signal);
      if (abort.signal.aborted || this.ctx.signal.aborted || epoch !== this.opEpoch || !this.isViewReady()) return;
      this.items = res.items;
      this.hostId = res.hostId;
      this.error = '';
      this.render();
    } catch (err) {
      if (abort.signal.aborted || this.ctx.signal.aborted || epoch !== this.opEpoch) return;
      this.error = (err as Error).message || '读取共享背景失败';
      this.render();
    }
  }

  private startOp(): { epoch: number; signal: AbortSignal } {
    this.opAbort?.abort();
    const ctrl = this.opAbort = new AbortController();
    const epoch = ++this.opEpoch;
    this.ctx.signal.addEventListener('abort', () => ctrl.abort(), { once: true, signal: ctrl.signal });
    return { epoch, signal: ctrl.signal };
  }

  private async submitForm(form: HTMLFormElement): Promise<void> {
    const fd = new FormData(form);
    const scope = String(fd.get('scope') || this.draft.scope || 'project') as StewardMemoryScope;
    const kind = String(fd.get('kind') || this.draft.kind || 'decision') as StewardMemoryKind;
    const status = String(fd.get('status') || this.draft.status || 'confirmed') as StewardMemoryStatus;
    const projectId = scope === 'personal' ? undefined : String(fd.get('projectId') || this.draft.projectId || '').trim();
    const title = String(fd.get('title') ?? this.draft.title).trim();
    const content = String(fd.get('content') ?? this.draft.content).trim();
    const sourceLabel = String(fd.get('sourceLabel') ?? this.draft.sourceLabel).trim() || '本机手动录入';
    this.draft = { scope, projectId: projectId ?? '', kind, status, title, content, sourceLabel: String(fd.get('sourceLabel') ?? this.draft.sourceLabel) };
    if (scope !== 'personal' && !projectId) {
      this.error = '请先选择一个在管家可读授权范围内的项目';
      this.render();
      return;
    }
    if (!title || !content) {
      this.error = '请填写标题和具体背景内容';
      this.render();
      return;
    }
    const { epoch, signal } = this.startOp();
    this.busy = true;
    this.error = '';
    this.notice = '';
    this.render();
    try {
      const res = await this.ctx.client.createStewardMemory({
        scope,
        kind,
        status,
        ...(projectId ? { projectId } : {}),
        title,
        content,
        sourceLabel,
      }, signal);
      if (signal.aborted || epoch !== this.opEpoch || !this.isViewReady()) return;
      if (res.skippedTombstone) {
        this.notice = '该条目曾被遗忘，跳过重复导入。';
      } else {
        const defaultProj = this.projects.find(p => this.settings?.projectIds.includes(p.id))?.id ?? '';
        this.draft = emptyDraft(defaultProj);
        this.notice = '已保存共享背景。';
      }
      this.preview = undefined;
      await this.refresh();
    } catch (err) {
      if (!signal.aborted && epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.error = (err as Error).message || '保存背景失败';
      }
    } finally {
      if (epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async patchItem(item: StewardMemoryRecord, patch: { status?: StewardMemoryStatus; confirmAction?: boolean; sharedEnabled?: boolean }): Promise<void> {
    const { epoch, signal } = this.startOp();
    this.busy = true;
    this.error = '';
    this.notice = '';
    this.render();
    try {
      await this.ctx.client.patchStewardMemory(item.id, { version: item.version, ...patch }, signal);
      if (signal.aborted || epoch !== this.opEpoch || !this.isViewReady()) return;
      this.preview = undefined;
      await this.refresh();
    } catch (err) {
      if (!signal.aborted && epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.error = (err as Error).message || '更新背景失败';
      }
    } finally {
      if (epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async deleteItem(id: string): Promise<void> {
    const { epoch, signal } = this.startOp();
    this.busy = true;
    this.error = '';
    this.notice = '';
    this.render();
    try {
      await this.ctx.client.deleteStewardMemory(id, signal);
      if (signal.aborted || epoch !== this.opEpoch || !this.isViewReady()) return;
      this.preview = undefined;
      await this.refresh();
    } catch (err) {
      if (!signal.aborted && epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.error = (err as Error).message || '删除背景失败';
      }
    } finally {
      if (epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async runPreview(projectId: string): Promise<void> {
    const { epoch, signal } = this.startOp();
    this.busy = true;
    this.error = '';
    this.render();
    try {
      const res = await this.ctx.client.previewStewardMemory({ projectId }, signal);
      if (signal.aborted || epoch !== this.opEpoch || !this.isViewReady()) return;
      this.preview = res;
    } catch (err) {
      if (!signal.aborted && epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.error = (err as Error).message || '预览注入失败';
      }
    } finally {
      if (epoch === this.opEpoch && !this.ctx.signal.aborted) {
        this.busy = false;
        this.render();
      }
    }
  }

  private render(): void {
    const visible = this.isSectionVisible();
    this.ctx.host.hidden = !visible;
    if (!visible) {
      if (this.renderedHtml) {
        this.ctx.host.replaceChildren();
        this.renderedHtml = '';
      }
      return;
    }
    const settings = this.settings!;
    const names = disambiguateProjectNames(this.projects);
    const readable = settings.enabled ? this.projects.filter(p => settings.projectIds.includes(p.id)) : [];
    if (!this.previewProjectId || !this.projects.some(p => p.id === this.previewProjectId)) {
      this.previewProjectId = readable[0]?.id ?? this.projects[0]?.id ?? '';
    }
    if (!readable.length && this.draft.scope === 'project') {
      this.draft.scope = 'personal';
      this.draft.projectId = '';
    } else if (readable.length && (!this.draft.projectId || !readable.some(p => p.id === this.draft.projectId))) {
      this.draft.projectId = readable[0]!.id;
    }

    const canEdit = settings.enabled;
    const listHtml = this.items.length
      ? this.items.map(m => {
        const projLabel = m.projectId ? (names.get(m.projectId) ?? m.projectId) : '全授权项目';
        const shareBadge = m.status === 'confirmed'
          ? (m.sharedEnabled ? '共享中' : '已暂停共享')
          : '不自动注入';
        const actionBtn = canEdit
          ? (m.status !== 'confirmed'
            ? `<button type="button" data-memory-confirm="${esc(m.id)}"${this.busy ? ' disabled' : ''}>确认纳入背景</button>`
            : `<button type="button" data-memory-toggle-share="${esc(m.id)}"${this.busy ? ' disabled' : ''}>${m.sharedEnabled ? '暂停共享' : '恢复共享'}</button>`)
          : '';
        return `<article class="steward-memory-item" data-patch-key="${esc(m.id)}" data-memory-status="${esc(m.status)}" data-memory-shared="${m.sharedEnabled ? '1' : '0'}">
          <div class="steward-ev-row">
            <strong>${esc(m.title)}</strong>
            <span class="steward-ev-pill" data-tone="${m.status === 'confirmed' && m.sharedEnabled ? 'verified' : 'neutral'}">${esc(STATUS_LABEL[m.status])} · ${esc(shareBadge)}</span>
          </div>
          <p class="steward-line">${esc(SCOPE_LABEL[m.scope])} · ${esc(KIND_LABEL[m.kind])} · ${esc(projLabel)} · 来源：${esc(m.sourceLabel)} · ${esc(clock(m.updatedAt))}</p>
          <p class="steward-memory-body">${esc(m.content)}</p>
          <div class="steward-memory-actions">
            ${actionBtn}
            <button type="button" data-memory-delete="${esc(m.id)}"${this.busy ? ' disabled' : ''}>遗忘</button>
          </div>
        </article>`;
      }).join('')
      : '<p class="steward-line" data-memory-empty>还没有共享背景记忆。新增并确认后，仅会作为只读上下文提供给授权项目的本机新普通会话。</p>';

    const projectOptions = readable.map(p =>
      `<option value="${esc(p.id)}"${this.draft.projectId === p.id ? ' selected' : ''}>${esc(names.get(p.id) ?? p.name)}</option>`,
    ).join('');
    const allProjectOptions = this.projects.map(p =>
      `<option value="${esc(p.id)}"${this.previewProjectId === p.id ? ' selected' : ''}>${esc(names.get(p.id) ?? p.name)}${settings.enabled && settings.projectIds.includes(p.id) ? '' : '（未授权）'}</option>`,
    ).join('');
    const previewHtml = this.preview
      ? (this.preview.injected
        ? `<div class="steward-memory-preview-box" data-memory-preview-result="injected">
            <p class="steward-line">本次将只读附带 ${this.preview.items.length} 条背景（${this.preview.charCount} 字 / ${this.preview.byteCount} B${this.preview.truncated ? '，已按上限截断' : ''}）：</p>
            <pre>${esc(this.preview.promptBlock)}</pre>
          </div>`
        : `<p class="steward-line" data-memory-preview-result="skipped">${esc(SKIP_LABEL[this.preview.skippedReason ?? ''] ?? '当前不会注入共享背景。')}</p>`)
      : '';

    const addFormHtml = canEdit
      ? `<details class="steward-memory-add" data-memory-add${this.addOpen ? ' open' : ''}>
          <summary>新增共享背景</summary>
          <form data-memory-form>
            <div class="steward-memory-row">
              <label>作用域
                <select name="scope">
                  ${readable.length ? `<option value="project"${this.draft.scope === 'project' ? ' selected' : ''}>项目背景</option>` : ''}
                  <option value="personal"${this.draft.scope === 'personal' ? ' selected' : ''}>个人偏好</option>
                </select>
              </label>
              <label data-memory-project-wrap${this.draft.scope === 'personal' ? ' hidden' : ''}>项目
                <select name="projectId">${projectOptions}</select>
              </label>
              <label>类型
                <select name="kind">
                  <option value="decision"${this.draft.kind === 'decision' ? ' selected' : ''}>已定决策</option>
                  <option value="correction"${this.draft.kind === 'correction' ? ' selected' : ''}>用户纠正</option>
                  <option value="constraint"${this.draft.kind === 'constraint' ? ' selected' : ''}>明确约束</option>
                  <option value="preference"${this.draft.kind === 'preference' ? ' selected' : ''}>通用偏好</option>
                </select>
              </label>
              <label>状态
                <select name="status">
                  <option value="confirmed"${this.draft.status === 'confirmed' ? ' selected' : ''}>已确认（可共享）</option>
                  <option value="discussion"${this.draft.status === 'discussion' ? ' selected' : ''}>仅讨论（不自动共享）</option>
                  <option value="example"${this.draft.status === 'example' ? ' selected' : ''}>仅示例（不自动共享）</option>
                  <option value="rejected"${this.draft.status === 'rejected' ? ' selected' : ''}>已否决（不自动共享）</option>
                </select>
              </label>
            </div>
            <input type="text" name="title" value="${esc(this.draft.title)}" placeholder="简短标题（如：接口保持向后兼容）" maxlength="200" required>
            <textarea name="content" rows="2" placeholder="只写明确背景或偏好，不要写执行命令" maxlength="1200" required>${esc(this.draft.content)}</textarea>
            <div class="steward-memory-row">
              <input type="text" name="sourceLabel" value="${esc(this.draft.sourceLabel)}" placeholder="来源说明（如：第 3 轮拍板）" maxlength="200">
              <button type="submit" class="steward-primary"${this.busy ? ' disabled' : ''}>保存背景</button>
            </div>
          </form>
        </details>`
      : '';

    const html = `<h3>共享背景记忆</h3>
      <p class="steward-line">只把已确认背景以只读方式给授权项目的本机新普通会话，不改写权限、不自动审批、不代表管家指挥${this.hostId ? `（本机 ${esc(this.hostId.slice(0, 8))}）` : ''}。</p>
      ${this.error ? `<p class="steward-ev-error" data-memory-error role="alert">${esc(this.error)}</p>` : ''}
      ${this.notice ? `<p class="steward-line" data-memory-notice role="status">${esc(this.notice)}</p>` : ''}
      <div class="steward-memory-list">${listHtml}</div>
      ${this.projects.length ? `<div class="steward-memory-preview-bar">
        <select data-memory-preview-project aria-label="选择要预览注入的项目">${allProjectOptions}</select>
        <button type="button" data-memory-preview-btn${this.busy ? ' disabled' : ''}>预览新会话注入</button>
      </div>` : ''}
      ${previewHtml}
      ${addFormHtml}`;
    if (html !== this.renderedHtml) {
      patchHtml(this.ctx.host, html);
      this.renderedHtml = html;
      // 同步受控 select/textarea 值避免 DOM 差异
      const previewSel = this.ctx.host.querySelector<HTMLSelectElement>('[data-memory-preview-project]');
      if (previewSel && this.previewProjectId) previewSel.value = this.previewProjectId;
      const form = this.ctx.host.querySelector<HTMLFormElement>('[data-memory-form]');
      if (form) {
        const setVal = (name: string, val: string) => {
          const el = form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
          if (el && el.ownerDocument.activeElement !== el && el.value !== val) el.value = val;
        };
        setVal('scope', this.draft.scope);
        if (this.draft.projectId) setVal('projectId', this.draft.projectId);
        setVal('kind', this.draft.kind);
        setVal('status', this.draft.status);
        setVal('title', this.draft.title);
        setVal('content', this.draft.content);
        setVal('sourceLabel', this.draft.sourceLabel);
      }
    }
  }
}
