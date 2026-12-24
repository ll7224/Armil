import { attachmentName, MAX_ATTACHMENTS_PER_MESSAGE, type ComposerAttachments } from '../attachments.js';
import { inTauri, loadPreference, savePreference } from '../credentials.js';
import { type PreviewBridge, type PreviewViewportPreset, type PreviewWindowState } from '../preview-bridge.js';
import { previewAddress, previewExcludedPorts, type PreviewGroups, type PreviewService, type scopedPreview } from '../preview-ports.js';
import type { WorkbenchFileTab } from '../workbench.js';
import { isImeKeyEvent } from './composer-editor.js';
import { menuIcon } from './context-menu.js';
import { esc } from './dom.js';

const PRESETS = {
  responsive: '自适应', desktop: '桌面 1280', tablet: '平板 768', mobile: '手机 390',
} as const;
const TRUNCATED = '文件已截断，请启动本地开发服务预览';
const CAPTURE_DROPPED = '会话或预览已变化，截图未添加';

interface PreviewHostDeps {
  policy: ReturnType<typeof scopedPreview>;
  attachments: Pick<ComposerAttachments, 'list' | 'add'>;
  notice: (message: string) => void;
  current: () => boolean;
  openTab: () => void;
  refresh: (force: boolean) => void;
  browser: (url: string) => Promise<void>;
  copy: (url: string) => void;
}

function control(action: string, label: string, icon: Parameters<typeof menuIcon>[0]): string {
  return `<button type="button" class="preview-icon" data-preview-action="${action}" title="${label}" aria-label="${label}">${menuIcon(icon)}</button>`;
}

function toolbar(native: boolean): string {
  const address = '<input type="text" inputmode="url" data-preview-address aria-label="预览地址" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入 HTTP 或 HTTPS 地址">';
  if (!native) return `<div class="preview-location">${address}${control('open', '在系统浏览器新标签页打开', 'external')}</div>`;
  const options = Object.entries(PRESETS).map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
  return `<div class="preview-toolbar">
    <div class="preview-location">
      ${control('back', '后退', 'back')}${control('forward', '前进', 'forward')}${control('reload', '刷新预览', 'reload')}
      ${address}${control('open', '打开预览窗', 'forward')}
    </div>
    <div class="preview-options">
      <select data-preview-viewport aria-label="视口尺寸">${options}</select>
      ${control('pin', '置顶预览窗', 'pin')}${control('focus', '聚焦预览窗', 'focus')}
      ${control('capture', '截图添加到对话', 'camera')}
      ${control('external', '在系统浏览器打开', 'external')}${control('close', '关闭预览窗', 'close')}
    </div>
  </div><p class="preview-note preview-static" data-preview-static hidden>静态沙箱预览 · <bdi></bdi><span>（已禁用脚本与外链）</span></p>`;
}

function serviceRows(services: PreviewService[], local: boolean, native: boolean): string {
  return services.map((service, i) => {
    const action = !local ? '复制地址' : native ? '预览' : '在系统浏览器新标签页打开';
    const url = esc(service.url);
    const source = service.source === '本机其他端口' ? service.processName ?? '本机' : service.source;
    return `<div class="preview-row" data-preview-index="${i}">
      <button type="button" class="preview-service" data-preview-action="${local ? 'service' : 'copy'}" title="${action} ${url}">
        <span class="preview-url" dir="ltr">${url}</span><span class="preview-source">${esc(source)}</span>
        ${local ? '' : menuIcon('copy')}
      </button>
      ${local ? control('copy', '复制地址', 'copy') : ''}
    </div>`;
  }).join('');
}

/** 控制栏只挂在可信工作台。保持地址栏、折叠与焦点独立于 SSE 和窗口状态重绘。 */
export class PreviewHost {
  private bridge?: PreviewBridge;
  private groups: PreviewGroups = { session: [], other: [] };
  private excluded: readonly number[] = [];
  private pane?: HTMLElement;
  private lifetime?: AbortController;
  private state?: PreviewWindowState;
  private viewport: PreviewViewportPreset = 'responsive';
  private origin = '';
  private epoch = 0;
  private scanning = false;
  private capturing = false;

  constructor(private readonly deps: PreviewHostDeps) {}

  get native(): boolean { return Boolean(this.bridge?.available); }

  connect(bridge: PreviewBridge): void {
    this.bridge = bridge;
    this.excluded = previewExcludedPorts(bridge.scope.coreUrl);
    if (!this.deps.policy.canOpen) return;
    const prefs = loadPreference<{ origin?: string; viewport?: PreviewViewportPreset } | null>('preview', null, bridge.scope.hostId);
    if (typeof prefs?.viewport === 'string' && Object.hasOwn(PRESETS, prefs.viewport)) this.viewport = prefs.viewport;
    const url = typeof prefs?.origin === 'string' && previewAddress(prefs.origin, this.excluded);
    if (url) this.origin = new URL(url).origin;
  }

  private remember(url?: string): void {
    if (!this.bridge || !this.deps.policy.canOpen || !this.deps.current()) return;
    const safe = url && previewAddress(url, this.excluded);
    if (safe) this.origin = new URL(safe).origin;
    savePreference('preview', { origin: this.origin, viewport: this.viewport }, this.bridge.scope.hostId);
  }

  reset(): void {
    this.closeTab();
    this.bridge = undefined;
    this.groups = { session: [], other: [] };
    this.origin = '';
    this.viewport = 'responsive';
    this.scanning = false;
  }

  closeTab(): void {
    this.epoch++;
    this.capturing = false;
    this.lifetime?.abort();
    this.lifetime = undefined;
    this.bridge?.release();
    this.state = undefined;
    this.pane?.remove();
    this.pane = undefined;
  }

  private htmlFile(tab: WorkbenchFileTab) {
    const scope = this.bridge?.scope;
    if (!scope || !this.native || tab.loading || tab.error || tab.workItemId !== scope.workItemId
      || tab.stageId !== scope.stageId || tab.attempt !== scope.attempt) return;
    if (tab.result?.kind === 'text' && /\.html?$/i.test(tab.result.path)) return tab.result;
  }

  fileControl(tab: WorkbenchFileTab): { html: string; disabledReason?: string } | undefined {
    const file = this.htmlFile(tab);
    if (!file) return;
    const attrs = file.truncated ? ` disabled title="${TRUNCATED}" aria-description="${TRUNCATED}"`
      : ' title="静态预览当前内容"';
    return {
      html: `<button type="button" class="wb-tool-btn wb-static-preview" data-wb-static-preview aria-label="静态预览"${attrs}>${menuIcon('preview')}<span class="wb-static-label">静态预览</span></button>`,
      disabledReason: file.truncated ? TRUNCATED : undefined,
    };
  }

  openStaticHtml(tab?: WorkbenchFileTab): void {
    const bridge = this.bridge;
    if (!tab || !bridge) return;
    const file = this.htmlFile(tab);
    if (!file || file.truncated) return;
    // 只读取已加载的文本缓冲区；切换 Tab 前取值，保留空草稿，不触发保存或二次读取。
    const html = tab.draftContent ?? file.content;
    if (new Blob([html]).size > 2 * 1024 * 1024) {
      this.deps.notice('静态预览仅支持 2 MiB 以内的 HTML，请启动本地开发服务预览');
      return;
    }
    const title = file.path.split(/[/\\]/).at(-1)!;
    this.deps.openTab();
    this.run(() => bridge.openStaticHtml(html, title, this.viewport, this.state?.alwaysOnTop ?? false));
  }

  setServices(groups: PreviewGroups, excluded: readonly number[]): void {
    const previous = this.groups;
    this.groups = groups;
    this.excluded = excluded;
    if (this.origin && !previewAddress(this.origin, excluded)) {
      this.origin = '';
      this.drawControls();
    }
    this.drawServices(previous);
  }

  setScanning(busy: boolean): void {
    this.scanning = busy;
    const scan = this.button('scan');
    if (scan) {
      scan.disabled = busy;
      scan.setAttribute('aria-busy', String(busy));
    }
  }

  /** 顶栏直接点端口优先打开所选地址；快捷键有活跃窗时只聚焦，绝不自动访问次级端口。 */
  activate(service?: PreviewService, focusExisting = false): void {
    if (!this.deps.current()) return;
    this.deps.openTab();
    if (this.native && this.state?.open && (focusExisting || !service)) {
      this.run(() => this.bridge!.focus());
    } else if (service && this.native) {
      this.open(service.url, 'focus');
    } else {
      this.address?.focus();
      this.address?.select();
    }
  }

  /** 切换到别的 Tab 只隐藏面板，显式关闭/淘汰/换会话才清理窗口。 */
  mount(parent?: HTMLElement): void {
    if (!parent) {
      if (this.pane) this.pane.hidden = true;
      return;
    }
    if (this.pane?.parentElement === parent) {
      if (this.pane.hidden) {
        this.pane.hidden = false;
        this.deps.refresh(false);
        this.syncStatus();
      }
      return;
    }
    this.lifetime?.abort();
    const win = parent.ownerDocument.defaultView!;
    this.lifetime = new win.AbortController();
    const { signal } = this.lifetime;
    const pane = this.pane = parent.ownerDocument.createElement('aside');
    pane.className = 'wb-view wb-preview';
    pane.dataset.wbPreview = '';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '预览控制');
    const local = this.deps.policy.canOpen;
    const native = this.native;
    const tools = !local ? '<p class="preview-note">远端主机不支持本机预览窗，可复制地址手动隧道访问</p>'
      : inTauri() && !native ? '<p class="preview-note">核心已断开，重新连接后可用预览窗</p>' : toolbar(native);
    pane.innerHTML = `${tools}
      <p class="preview-note" data-preview-notice role="status" hidden></p>
      <div class="preview-section"><h2>会话服务</h2>${native ? control('scan', '重新扫描本机端口', 'reload') : ''}</div>
      <div data-preview-list="session"></div>
      <details data-preview-other hidden>
        <summary>${menuIcon('right')}本机其他端口 <span class="n" data-preview-count></span></summary>
        <div data-preview-list="other"></div>
      </details>`;
    parent.append(pane);
    const other = pane.querySelector<HTMLDetailsElement>('[data-preview-other]')!;
    other.addEventListener('toggle', () => {
      if (other.open) this.drawList('other');
      else other.querySelector('[data-preview-list]')!.replaceChildren();
    }, { signal });
    pane.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button[data-preview-action]');
      if (button && !button.disabled && this.deps.current()) this.click(button);
    }, { signal });
    pane.querySelector<HTMLSelectElement>('[data-preview-viewport]')?.addEventListener('change', event => {
      const value = (event.target as HTMLSelectElement).value as PreviewViewportPreset;
      if (!this.native || !Object.hasOwn(PRESETS, value)) return;
      if (this.state?.open) this.run(() => this.bridge!.setViewport(value));
      else {
        this.viewport = value;
        this.remember();
      }
    }, { signal });
    this.address?.addEventListener('keydown', event => {
      if (isImeKeyEvent(event)) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        this.open(this.address!.value);
      } else if (event.key === 'Escape') {
        event.stopPropagation();
        this.address!.value = this.addressValue;
        this.address!.blur();
      }
    }, { signal });
    this.address?.addEventListener('blur', () => {
      if (this.state?.open) {
        this.drawControls();
        this.syncStatus();
      }
    }, { signal });
    this.drawControls();
    this.drawServices();
    this.setScanning(this.scanning);
    if (!native) return;
    void this.bridge!.observe(state => {
      if (!signal.aborted) this.receive(state);
    }).then(stop => {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }).catch(() => { if (!signal.aborted) this.note('无法监听预览窗，切回工作台时将刷新状态'); });
    win.addEventListener('focus', () => this.syncStatus(), { signal });
    const timer = win.setInterval(() => {
      if (!pane.hidden) this.deps.refresh(false);
    }, 15_000);
    signal.addEventListener('abort', () => win.clearInterval(timer), { once: true });
    this.deps.refresh(false);
  }

  private get address() { return this.pane?.querySelector<HTMLInputElement>('[data-preview-address]'); }
  private get addressValue() { return this.state?.mode === 'static-html' ? '' : this.state?.url ?? this.origin; }
  private button(action: string) {
    return this.pane?.querySelector<HTMLButtonElement>(`button[data-preview-action="${action}"]`);
  }

  private drawServices(previous?: PreviewGroups): void {
    if (!this.pane) return;
    const details = this.pane.querySelector<HTMLDetailsElement>('[data-preview-other]')!;
    details.hidden = !this.groups.other.length;
    if (details.hidden) details.open = false;
    this.pane.querySelector('[data-preview-count]')!.textContent = String(this.groups.other.length);
    this.drawList('session', previous?.session);
    if (details.open) this.drawList('other', previous?.other);
  }

  private drawList(group: keyof PreviewGroups, old?: PreviewService[]): void {
    const list = this.pane?.querySelector<HTMLElement>('[data-preview-list="' + group + '"]');
    if (!list) return;
    const rows = this.groups[group];
    // 15 秒采样不能让键盘焦点或正在点击的按钮消失；某组变化不重建另一组。
    if (old?.length === rows.length && rows.every((row, i) => row.url === old[i].url
      && row.source === old[i].source && row.processName === old[i].processName)) return;
    const local = this.deps.policy.canOpen && (!inTauri() || this.native);
    list.innerHTML = group === 'session' && !rows.length
      ? '<p class="preview-note">尚未发现服务地址</p>' : serviceRows(rows, local, this.native);
    this.markCurrent(list);
  }

  private markCurrent(container = this.pane): void {
    if (!container) return;
    for (const row of container.querySelectorAll<HTMLElement>('[data-preview-index]')) {
      const service = this.service(row);
      const address = service && previewAddress(service.url, this.excluded);
      const active = address && this.state?.url && new URL(address).href === this.state.url;
      row.querySelector('button')!.setAttribute('aria-current', active ? 'page' : 'false');
    }
  }

  private drawControls(): void {
    const input = this.address;
    if (!input) return;
    if (input !== input.ownerDocument.activeElement) input.value = this.addressValue;
    if (!this.native) return;
    const open = Boolean(this.state?.open);
    const sandbox = open && this.state?.mode === 'static-html';
    const label = this.pane!.querySelector<HTMLElement>('[data-preview-static]')!;
    label.hidden = !sandbox;
    label.querySelector('bdi')!.textContent = sandbox ? this.state?.staticTitle ?? '预览.html' : '';
    this.button('back')!.disabled = sandbox || !this.state?.canGoBack;
    this.button('forward')!.disabled = sandbox || !this.state?.canGoForward;
    for (const name of ['back', 'forward', 'external']) this.button(name)!.hidden = sandbox;
    this.button('external')!.disabled = !open || sandbox;
    this.button('open')!.hidden = open;
    for (const name of ['reload', 'pin', 'focus', 'close']) this.button(name)!.disabled = !open;
    this.button('capture')!.disabled = !open || this.capturing;
    this.button('capture')!.setAttribute('aria-busy', String(this.capturing));
    this.button('pin')!.setAttribute('aria-pressed', String(Boolean(this.state?.alwaysOnTop)));
    this.pane!.querySelector<HTMLSelectElement>('[data-preview-viewport]')!.value = this.viewport;
    this.markCurrent();
  }

  private service(row: HTMLElement) {
    const list = row.closest<HTMLElement>('[data-preview-list]')?.dataset.previewList;
    return (list === 'other' ? this.groups.other : this.groups.session)[Number(row.dataset.previewIndex)];
  }

  private click(button: HTMLButtonElement): void {
    const bridge = this.bridge!;
    const row = button.closest<HTMLElement>('[data-preview-index]');
    const service = row && this.service(row);
    switch (button.dataset.previewAction) {
      case 'copy': if (service) this.deps.copy(service.url); break;
      case 'service': if (service) this.open(service.url); break;
      case 'open': this.open(this.address!.value); break;
      case 'external': if (this.state?.url) this.open(this.state.url, 'external'); break;
      case 'scan': this.note(''); this.deps.refresh(true); break;
      case 'back': this.run(() => bridge.back()); break;
      case 'forward': this.run(() => bridge.forward()); break;
      case 'reload': this.run(() => bridge.reload()); break;
      case 'capture': void this.capture(); break;
      case 'pin': this.run(() => bridge.setAlwaysOnTop(!this.state?.alwaysOnTop)); break;
      case 'focus': this.run(() => bridge.focus()); break;
      case 'close': this.run(() => bridge.close()); break;
    }
  }

  private async capture(): Promise<void> {
    const bridge = this.bridge;
    const state = this.state;
    if (this.capturing || !bridge?.available || !state?.open) return;
    const { scope } = bridge;
    const epoch = this.epoch;
    const current = () => epoch === this.epoch && bridge === this.bridge && bridge.available
      && this.state?.open && this.state.instance === state.instance && this.state.revision === state.revision;
    const full = () => this.deps.attachments.list(scope.workItemId).length >= MAX_ATTACHMENTS_PER_MESSAGE;
    const limit = `一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件，请先移除一个`;
    if (full()) return this.note(limit);
    this.capturing = true;
    this.drawControls();
    this.note('正在截取预览画面…');
    let message = CAPTURE_DROPPED;
    try {
      const image = await bridge.captureScreenshot(state);
      // bridge.available 会用实时 hostId、连接代次、会话、阶段与尝试复核冻结的 scope。
      // 从最后一次核验到 add 不再 await：add 会立即向本次连接上传附件，但不发送消息。
      if (image && current()) {
        if (full()) message = limit;
        else {
          const name = '预览' + attachmentName({ name: '', type: image.type }, 'paste');
          const file = new File([image.bytes], name, { type: image.type });
          message = this.deps.attachments.add(scope.workItemId, [file], 'pick') ?? '已将预览截图添加到对话';
        }
      }
    } catch (error) {
      if (current()) message = error instanceof Error ? error.message : String(error);
    } finally {
      if (epoch === this.epoch) {
        this.capturing = false;
        this.drawControls();
        this.note(message);
      }
      if (epoch !== this.epoch || this.pane?.hidden) this.deps.notice(message);
    }
  }

  private syncStatus(): void {
    if (this.state?.open && this.native) this.run(() => this.bridge!.status());
  }

  private open(raw: string, mode: 'navigate' | 'focus' | 'external' = 'navigate'): void {
    if (!this.deps.current()) return;
    const bridge = this.bridge!;
    this.run(async () => {
      const url = this.deps.policy.address(raw, this.excluded);
      if (mode === 'external' || !inTauri()) {
        await this.deps.browser(url);
        return;
      }
      if (!this.native) throw new Error('预览窗不可用');
      if (!this.state?.open) return bridge.open(url, this.viewport, false);
      if (this.state.mode === 'static-html') return bridge.open(url, this.viewport, this.state.alwaysOnTop);
      if (mode === 'navigate') return bridge.navigate(url);
      return this.state.url === new URL(url).href ? bridge.focus() : bridge.open(url, this.viewport, this.state.alwaysOnTop);
    });
  }

  private receive(state: PreviewWindowState): void {
    if (!this.native || (this.state && state.revision < this.state.revision)) return;
    const previous = this.state;
    this.state = state.mode === 'static-html' ? { ...state, url: undefined } : state;
    if (state.open) {
      this.viewport = state.viewport;
      if (state.mode === 'static-html') {
        if (this.address && state.instance !== previous?.instance) this.address.value = '';
        if (state.viewport !== previous?.viewport) this.remember();
      } else if (state.url !== previous?.url || state.viewport !== previous?.viewport) this.remember(state.url);
    }
    this.drawControls();
  }

  private run(action: () => Promise<PreviewWindowState | undefined | void>): void {
    const epoch = this.epoch;
    this.note('');
    void action().then(state => {
      if (epoch === this.epoch && state) this.receive(state);
    }).catch(error => {
      if (epoch !== this.epoch || !this.deps.current()) return;
      this.drawControls();
      this.note(String(error?.message ?? error));
    });
  }

  note(message: string): void {
    const el = this.pane?.querySelector<HTMLElement>('[data-preview-notice]');
    if (el) {
      el.textContent = message;
      el.hidden = !message;
    }
  }
}
