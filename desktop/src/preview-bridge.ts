import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { MAX_IMAGE_BYTES } from './attachments.js';
import { inTauri } from './credentials.js';
import { previewExcludedPorts, type LocalPort, type PreviewScope, type scopedPreview } from './preview-ports.js';
import { getSidecarCoreStatus } from './sidecar-core.js';

export type PreviewViewportPreset = 'responsive' | 'desktop' | 'tablet' | 'mobile';
export interface PreviewWindowState {
  instance: number;
  revision: number;
  open: boolean;
  mode?: 'http' | 'static-html';
  staticTitle?: string;
  url?: string;
  viewport: PreviewViewportPreset;
  alwaysOnTop: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

type WindowCommand = 'preview_open' | 'preview_open_static_html' | 'preview_navigate' | 'preview_go_back' | 'preview_go_forward'
  | 'preview_reload' | 'preview_set_viewport' | 'preview_set_always_on_top'
  | 'preview_focus' | 'preview_close' | 'preview_status';

// 主窗口仅有一个原生预览槽位。跨 CockpitApp 切机时仍按「旧 open → 旧 close → 新 open」串行，
// 不能让迟到的旧 close 关掉新窗口。端口采样不占用这个队列。
let tail = Promise.resolve();
function ordered<T>(run: () => Promise<T>): Promise<T> {
  const result = tail.then(run);
  tail = result.then(() => {}, () => {});
  return result;
}

/** 每个 PreviewScope 一份。current 同时复核连接代次、工作区、尝试和 UI 生命周期。 */
export class PreviewBridge {
  private generation = 0;
  private navigation = 0;
  private state?: PreviewWindowState;
  private opening?: { latest?: PreviewWindowState };
  readonly scope: Readonly<PreviewScope>;

  constructor(
    scope: PreviewScope,
    private readonly policy: ReturnType<typeof scopedPreview>,
    private readonly current: () => boolean,
  ) { this.scope = Object.freeze({ ...scope }); }

  get available(): boolean { return inTauri() && this.policy.canOpen && this.current(); }

  async scan(worktree: string | undefined, force: boolean, doc: Document, onExcluded: (ports: number[]) => void) {
    const eligible = () => this.available && doc.visibilityState !== 'hidden';
    if (!eligible()) return;
    const status = await getSidecarCoreStatus();
    if (!eligible()) return;
    const excludedPorts = previewExcludedPorts(this.scope.coreUrl, status?.port);
    // 先移除 Sidecar 输出，不能等 lsof 超时或失败后才隐藏它。
    onExcluded(excludedPorts);
    const ports = await invoke<LocalPort[]>('list_local_ports', { worktree: worktree ?? null, excludedPorts, force });
    return eligible() ? ports : undefined;
  }

  async observe(accept: (state: PreviewWindowState) => void): Promise<() => void> {
    const generation = this.generation;
    if (!this.available) return () => {};
    const unlisten = await listen<PreviewWindowState>('preview-state-changed', event => {
      if (generation !== this.generation || !this.available) return;
      const state = event.payload;
      if (this.opening) {
        // 重定向、甚至手动关窗都可能早于 open 的 IPC 回执；拿到实例号后再核对。
        if (!this.opening.latest || state.revision > this.opening.latest.revision) this.opening.latest = state;
      }
      // 静态与动态互切会先销毁旧实例，即使新窗创建失败也要反映已关闭。
      if (this.state?.open && state.instance === this.state.instance && state.revision > this.state.revision) {
        this.state = state;
        accept(state);
      }
    }, { target: 'main' });
    return () => { void Promise.resolve(unlisten()).catch(() => {}); };
  }

  private command(name: WindowCommand, args?: Record<string, unknown>) {
    const generation = this.generation;
    const opening = name === 'preview_open' || name === 'preview_open_static_html';
    if (opening || ['preview_navigate', 'preview_go_back', 'preview_go_forward', 'preview_reload', 'preview_close'].includes(name)) {
      this.navigation++;
    }
    return ordered(async () => {
      if (generation !== this.generation || !this.available) return;
      if (opening || (name === 'preview_navigate' && this.state?.mode === 'static-html')) this.opening = {};
      try {
        const state = await invoke<PreviewWindowState>(name, args);
        if (generation !== this.generation) return;
        const latest = this.opening?.latest ?? this.state;
        this.state = latest?.instance === state.instance && latest.revision > state.revision ? latest : state;
        if (this.available) return this.state;
      } finally {
        if (generation === this.generation) this.opening = undefined;
      }
    });
  }

  open(url: string, viewport: PreviewViewportPreset, alwaysOnTop: boolean) {
    return this.command('preview_open', { url, viewport, alwaysOnTop });
  }
  openStaticHtml(html: string, title: string, viewport: PreviewViewportPreset, alwaysOnTop: boolean) {
    return this.command('preview_open_static_html', { html, title, viewport, alwaysOnTop });
  }

  /** 截图不占用串行窗口队列：切机/关闭不能被 WebKit 回调或编码挡住。 */
  async captureScreenshot({ instance, revision }: PreviewWindowState) {
    const generation = this.generation;
    const navigation = this.navigation;
    const valid = () => generation === this.generation && navigation === this.navigation && this.available
      && !this.opening && this.state?.open && this.state.instance === instance && this.state.revision === revision;
    if (!valid()) return;
    const packet = await invoke<ArrayBuffer>('preview_capture_screenshot', { expectedInstance: instance, expectedRevision: revision });
    if (!valid()) return;
    // 与 Rust captured 配对：小端 u64 实例、修订号、格式字节，随后是原始图片。
    const header = 17;
    if (!(packet instanceof ArrayBuffer) || packet.byteLength <= header) throw new Error('预览截图为空');
    const view = new DataView(packet);
    if (view.getBigUint64(0, true) !== BigInt(instance) || view.getBigUint64(8, true) !== BigInt(revision)) return;
    if (packet.byteLength - header > MAX_IMAGE_BYTES) throw new Error('预览截图超过 5 MiB，请缩小预览窗后重试');
    const format = view.getUint8(16);
    const bytes = new Uint8Array(packet, header);
    if (format === 1 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return { bytes, type: 'image/png' };
    }
    if (format === 2 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return { bytes, type: 'image/jpeg' };
    }
    throw new Error('预览截图格式无效');
  }

  navigate(url: string) { return this.command('preview_navigate', { url }); }
  back() { return this.command('preview_go_back'); }
  forward() { return this.command('preview_go_forward'); }
  reload() { return this.command('preview_reload'); }
  setViewport(preset: PreviewViewportPreset) { return this.command('preview_set_viewport', { preset }); }
  setAlwaysOnTop(enabled: boolean) { return this.command('preview_set_always_on_top', { enabled }); }
  focus() { return this.command('preview_focus'); }
  close() { return this.command('preview_close'); }
  status() { return this.command('preview_status'); }

  /** 只回收此前已由本地作用域发起的实例，包括仍在创建的窗口。远端从未取得该所有权。 */
  release(): void {
    this.generation++;
    const owned = this.state?.open || this.opening;
    this.state = undefined;
    this.opening = undefined;
    if (owned) void ordered(() => invoke<PreviewWindowState>('preview_close')).catch(() => {});
  }
}
