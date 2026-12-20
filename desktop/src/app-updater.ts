/**
 * 桌面端应用内原地自更新控制器与纯视图投影（参考 Magpie 自更新体验）。
 *
 * 设计红线：
 * - 仅在 Tauri 原生桌面外壳下启用（纯浏览器访问核心时静默隐藏）；
 * - 严禁使用 `window.confirm / alert / prompt`（WKWebView 静默取消），运行中会话拦截一律走界面行内确认；
 * - 遵循 `desktop/DESIGN.md`：90/10 中性色 + 单一 `accent` 强调色、4px 栅格、扁平单层无嵌套卡片框；
 * - 零运行中会话时点击「更新至 vX.Y.Z」自动串联「后台下载 → 校验暂存 → 原子换包重启」一键闭环。
 */
import { invoke } from '@tauri-apps/api/core';
import { DESKTOP_EXPECTED_CORE, isTauriRuntime } from './core-sync.js';
import type { CoreRestartRunningSession } from './types.js';
import { esc } from './ui/dom.js';

export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready_to_install'
  | 'installing'
  | 'error';

export interface AppUpdateStatus {
  currentVersion: string;
  phase: AppUpdatePhase;
  latestVersion?: string | null;
  releaseUrl?: string | null;
  notes?: string | null;
  pubDate?: string | null;
  canUpdateInApp: boolean;
  blockedReason?: string | null;
  assetName?: string | null;
  downloadedBytes: number;
  totalBytes?: number | null;
  checkedAtMs?: number | null;
  stagedVersion?: string | null;
  error?: string | null;
}

export interface AppUpdaterBridge {
  isSupported(): boolean;
  getStatus(): Promise<AppUpdateStatus>;
  check(force?: boolean): Promise<AppUpdateStatus>;
  start(): Promise<AppUpdateStatus>;
  cancel(): Promise<AppUpdateStatus>;
  applyAndRelaunch(): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
}

export function createDefaultAppUpdaterBridge(): AppUpdaterBridge {
  return {
    isSupported: () => isTauriRuntime(),
    getStatus: () => invoke<AppUpdateStatus>('app_update_status'),
    check: (force = false) => invoke<AppUpdateStatus>('check_app_update', { force }),
    start: () => invoke<AppUpdateStatus>('start_app_update'),
    cancel: () => invoke<AppUpdateStatus>('cancel_app_update'),
    applyAndRelaunch: () => invoke<void>('apply_app_update_and_relaunch'),
    openExternalUrl: (url: string) => invoke<void>('open_external_url', { url }),
  };
}

export interface AppUpdaterSnapshot {
  supported: boolean;
  status: AppUpdateStatus;
  pendingConfirmSessions?: CoreRestartRunningSession[];
  justCheckedUpToDate: boolean;
}

export interface AppUpdaterControllerOptions {
  bridge?: AppUpdaterBridge;
  onChange: () => void;
  listRunningSessions?: () => CoreRestartRunningSession[];
  initialCheckDelayMs?: number;
  periodicCheckIntervalMs?: number;
  progressPollIntervalMs?: number;
}

const DEFAULT_INITIAL_CHECK_DELAY_MS = 8_000;
const DEFAULT_PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60_000; // 6 小时低频静默检查
const DEFAULT_PROGRESS_POLL_INTERVAL_MS = 250;

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function computeDownloadPercent(downloaded: number, total?: number | null): number | null {
  if (!total || total <= 0 || !Number.isFinite(total)) return null;
  return Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
}

function isValidAppUpdateStatus(value: unknown): value is AppUpdateStatus {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as AppUpdateStatus).phase === 'string'
    && typeof (value as AppUpdateStatus).currentVersion === 'string',
  );
}

export class AppUpdaterController {
  private readonly bridge: AppUpdaterBridge;
  private readonly onChange: () => void;
  private readonly listRunningSessions: () => CoreRestartRunningSession[];
  private readonly initialCheckDelayMs: number;
  private readonly periodicCheckIntervalMs: number;
  private readonly progressPollIntervalMs: number;

  private status: AppUpdateStatus;
  private pendingConfirmSessions?: CoreRestartRunningSession[];
  private autoApplyWhenReady = false;
  private justCheckedUpToDate = false;
  private destroyed = false;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private periodicTimer?: ReturnType<typeof setInterval>;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private upToDateFlashTimer?: ReturnType<typeof setTimeout>;

  constructor(options: AppUpdaterControllerOptions) {
    this.bridge = options.bridge ?? createDefaultAppUpdaterBridge();
    this.onChange = options.onChange;
    this.listRunningSessions = options.listRunningSessions ?? (() => []);
    this.initialCheckDelayMs = options.initialCheckDelayMs ?? DEFAULT_INITIAL_CHECK_DELAY_MS;
    this.periodicCheckIntervalMs = options.periodicCheckIntervalMs ?? DEFAULT_PERIODIC_CHECK_INTERVAL_MS;
    this.progressPollIntervalMs = options.progressPollIntervalMs ?? DEFAULT_PROGRESS_POLL_INTERVAL_MS;
    this.status = {
      currentVersion: DESKTOP_EXPECTED_CORE.desktopVersion || '1.0.0',
      phase: 'idle',
      canUpdateInApp: false,
      downloadedBytes: 0,
    };
  }

  snapshot(): AppUpdaterSnapshot {
    return {
      supported: this.bridge.isSupported(),
      status: { ...this.status },
      ...(this.pendingConfirmSessions ? { pendingConfirmSessions: [...this.pendingConfirmSessions] } : {}),
      justCheckedUpToDate: this.justCheckedUpToDate,
    };
  }

  hasAttention(): boolean {
    if (!this.bridge.isSupported()) return false;
    return (
      this.status.phase === 'available'
      || this.status.phase === 'downloading'
      || this.status.phase === 'verifying'
      || this.status.phase === 'ready_to_install'
      || Boolean(this.pendingConfirmSessions?.length)
    );
  }

  start(): void {
    if (this.destroyed || !this.bridge.isSupported()) return;
    void this.syncStatusOnce();
    if (this.initialCheckDelayMs >= 0) {
      this.initialTimer = setTimeout(() => {
        if (this.destroyed) return;
        void this.check(false);
      }, this.initialCheckDelayMs);
    }
    if (this.periodicCheckIntervalMs > 0) {
      this.periodicTimer = setInterval(() => {
        if (this.destroyed) return;
        void this.check(false);
      }, this.periodicCheckIntervalMs);
    }
  }

  destroy(): void {
    this.destroyed = true;
    clearTimeout(this.initialTimer);
    if (this.periodicTimer !== undefined) clearInterval(this.periodicTimer);
    clearTimeout(this.pollTimer);
    clearTimeout(this.upToDateFlashTimer);
    this.initialTimer = undefined;
    this.periodicTimer = undefined;
    this.pollTimer = undefined;
    this.upToDateFlashTimer = undefined;
  }

  private async syncStatusOnce(): Promise<void> {
    try {
      const next = await this.bridge.getStatus();
      if (this.destroyed || !isValidAppUpdateStatus(next)) return;
      this.applyNextStatus(next);
    } catch {
      // ignore initial IPC errors in non-bundled harness
    }
  }

  async check(manual = true): Promise<void> {
    if (this.destroyed || !this.bridge.isSupported()) return;
    if (
      this.status.phase === 'checking'
      || this.status.phase === 'downloading'
      || this.status.phase === 'verifying'
      || this.status.phase === 'installing'
    ) {
      return;
    }
    this.pendingConfirmSessions = undefined;
    this.justCheckedUpToDate = false;
    if (manual) {
      this.status = { ...this.status, phase: 'checking', error: null };
      this.onChange();
    }
    try {
      const next = await this.bridge.check(manual);
      if (this.destroyed || !isValidAppUpdateStatus(next)) return;
      if (manual && next.phase === 'up_to_date') {
        this.justCheckedUpToDate = true;
        clearTimeout(this.upToDateFlashTimer);
        this.upToDateFlashTimer = setTimeout(() => {
          this.justCheckedUpToDate = false;
          if (!this.destroyed) this.onChange();
        }, 4_000);
      }
      this.applyNextStatus(next);
    } catch (err) {
      if (this.destroyed) return;
      if (manual) {
        this.status = {
          ...this.status,
          phase: 'error',
          error: err instanceof Error ? err.message : String(err),
        };
        this.onChange();
      }
    }
  }

  async triggerPrimaryAction(): Promise<void> {
    if (this.destroyed || !this.bridge.isSupported()) return;
    const { phase, canUpdateInApp, releaseUrl, latestVersion } = this.status;

    if (phase === 'checking' || phase === 'downloading' || phase === 'verifying' || phase === 'installing') {
      return;
    }

    if (phase === 'ready_to_install') {
      await this.requestApplyAndRelaunch(false);
      return;
    }

    if (phase === 'available' || (phase === 'error' && Boolean(latestVersion))) {
      if (!canUpdateInApp) {
        if (releaseUrl) {
          await this.bridge.openExternalUrl(releaseUrl).catch(() => undefined);
        } else {
          await this.check(true);
        }
        return;
      }
      this.pendingConfirmSessions = undefined;
      this.autoApplyWhenReady = true;
      try {
        const next = await this.bridge.start();
        if (this.destroyed) return;
        this.applyNextStatus(next);
      } catch (err) {
        if (this.destroyed) return;
        this.autoApplyWhenReady = false;
        this.status = {
          ...this.status,
          phase: 'error',
          error: err instanceof Error ? err.message : String(err),
        };
        this.onChange();
      }
      return;
    }

    await this.check(true);
  }

  async cancelDownload(): Promise<void> {
    if (this.destroyed || !this.bridge.isSupported()) return;
    this.autoApplyWhenReady = false;
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    try {
      const next = await this.bridge.cancel();
      if (this.destroyed) return;
      this.applyNextStatus(next);
    } catch {
      // ignore
    }
  }

  cancelConfirm(): void {
    this.pendingConfirmSessions = undefined;
    this.autoApplyWhenReady = false;
    this.onChange();
  }

  async confirmForceApply(): Promise<void> {
    await this.requestApplyAndRelaunch(true);
  }

  async openReleasePage(): Promise<void> {
    const url = this.status.releaseUrl;
    if (!url || !this.bridge.isSupported()) return;
    await this.bridge.openExternalUrl(url).catch(() => undefined);
  }

  private async requestApplyAndRelaunch(force: boolean): Promise<void> {
    if (this.destroyed || this.status.phase !== 'ready_to_install') return;
    if (!force) {
      const running = this.listRunningSessions();
      if (running.length > 0) {
        this.pendingConfirmSessions = running;
        this.onChange();
        return;
      }
    }
    this.pendingConfirmSessions = undefined;
    this.autoApplyWhenReady = false;
    this.status = { ...this.status, phase: 'installing', error: null };
    this.onChange();
    try {
      await this.bridge.applyAndRelaunch();
    } catch (err) {
      if (this.destroyed) return;
      this.status = {
        ...this.status,
        phase: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      this.onChange();
    }
  }

  private applyNextStatus(next: AppUpdateStatus): void {
    const prevPhase = this.status.phase;
    this.status = next;

    if (next.phase === 'downloading' || next.phase === 'verifying') {
      this.schedulePoll();
    } else {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }

    this.onChange();

    if (
      next.phase === 'ready_to_install'
      && this.autoApplyWhenReady
      && prevPhase !== 'ready_to_install'
    ) {
      this.autoApplyWhenReady = false;
      void this.requestApplyAndRelaunch(false);
    }
  }

  private schedulePoll(): void {
    clearTimeout(this.pollTimer);
    if (this.destroyed) return;
    this.pollTimer = setTimeout(async () => {
      if (this.destroyed) return;
      try {
        const next = await this.bridge.getStatus();
        if (this.destroyed || !isValidAppUpdateStatus(next)) return;
        this.applyNextStatus(next);
      } catch {
        // stop polling on unexpected IPC disconnect
      }
    }, this.progressPollIntervalMs);
  }
}

/** 渲染左下角「核心连接」面板内的应用自更新操作区（纯函数，4px 栅格扁平样式） */
export function renderAppUpdaterMenuSlot(snap: AppUpdaterSnapshot): string {
  if (!snap.supported) return '';
  const { status, justCheckedUpToDate } = snap;
  const ver = status.currentVersion ? `v${status.currentVersion}` : '';
  const nextVer = status.latestVersion ? `v${status.latestVersion}` : '';

  if (status.phase === 'downloading' || status.phase === 'verifying') {
    const pct = computeDownloadPercent(status.downloadedBytes, status.totalBytes);
    const label = status.phase === 'verifying'
      ? `正在校验 ${nextVer}…`
      : `正在下载 ${nextVer}…`;
    const meta = status.phase === 'verifying'
      ? '签名与完整性'
      : pct !== null
        ? `${pct}% · ${formatByteSize(status.downloadedBytes)}`
        : formatByteSize(status.downloadedBytes);
    const widthStyle = status.phase === 'verifying'
      ? 'width:100%'
      : pct !== null
        ? `width:${pct}%`
        : 'width:35%';
    return `<div class="cockpit-app-updater" data-app-updater-box>
      <div class="cockpit-app-updater-row">
        <span class="cockpit-app-updater-label">${esc(label)}</span>
        <span class="cockpit-menu-meta">${esc(meta)}</span>
      </div>
      <div class="cockpit-app-updater-bar" role="progressbar"${pct !== null ? ` aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"` : ''}>
        <span class="cockpit-app-updater-fill${pct === null && status.phase === 'downloading' ? ' is-indeterminate' : ''}" style="${widthStyle}"></span>
      </div>
      ${status.phase === 'downloading' ? '<button type="button" class="cockpit-app-updater-link" data-app-update-cancel>取消下载</button>' : ''}
    </div>`;
  }

  if (status.phase === 'installing') {
    return `<button type="button" class="cockpit-menu-row" disabled><span>正在替换并重启…</span><span class="cockpit-menu-meta">${esc(nextVer)}</span></button>`;
  }

  if (status.phase === 'ready_to_install') {
    return `<button type="button" class="cockpit-menu-row is-accent" data-app-update-primary><span>重启以更新至 ${esc(nextVer)}</span><span class="cockpit-menu-meta is-accent">已就绪</span></button>`;
  }

  if (status.phase === 'available') {
    const actionLabel = status.canUpdateInApp
      ? `一键更新至 ${nextVer}`
      : `前往下载 ${nextVer}`;
    const metaLabel = status.canUpdateInApp ? '新版本' : '打开发布页';
    const noteHtml = !status.canUpdateInApp && status.blockedReason
      ? `<div class="cockpit-app-updater-note">${esc(status.blockedReason)}</div>`
      : '';
    return `<div class="cockpit-app-updater">
      <button type="button" class="cockpit-menu-row is-accent" data-app-update-primary><span>${esc(actionLabel)}</span><span class="cockpit-menu-meta is-accent">${esc(metaLabel)}</span></button>
      ${noteHtml}
    </div>`;
  }

  if (status.phase === 'error') {
    const retryText = status.latestVersion && status.canUpdateInApp
      ? `重试更新 ${nextVer}`
      : '重试检查更新';
    const errText = status.error || '检查更新失败';
    const releaseLink = status.releaseUrl
      ? '<button type="button" class="cockpit-app-updater-link" data-app-update-open-release>打开发布页</button>'
      : '';
    return `<div class="cockpit-app-updater">
      <button type="button" class="cockpit-menu-row" data-app-update-primary><span>${esc(retryText)}</span><span class="cockpit-menu-meta">重试</span></button>
      <div class="cockpit-app-updater-note is-error">${esc(errText)}</div>
      ${releaseLink}
    </div>`;
  }

  if (status.phase === 'checking') {
    return `<button type="button" class="cockpit-menu-row" disabled><span>正在检查应用更新…</span><span class="cockpit-menu-meta">${esc(ver)}</span></button>`;
  }

  const meta = justCheckedUpToDate ? `已是最新 (${ver})` : ver;
  return `<button type="button" class="cockpit-menu-row" data-app-update-primary><span>检查应用更新</span><span class="cockpit-menu-meta">${esc(meta)}</span></button>`;
}

export interface AppUpdateBannerProjection {
  key: string;
  className: string;
  html: string;
}

/** 投影顶栏单行非阻断更新横幅（复用既有 `.cockpit-core-banner` 槽位，零双横幅堆叠） */
export function projectAppUpdaterBanner(
  snap: AppUpdaterSnapshot,
  dismissedKey?: string,
): AppUpdateBannerProjection | null {
  if (!snap.supported) return null;
  const { status, pendingConfirmSessions } = snap;
  const nextVer = status.latestVersion ? `v${status.latestVersion}` : '';

  if (status.phase === 'installing') {
    return {
      key: `installing:${nextVer}`,
      className: 'cockpit-core-banner is-restarting',
      html: `<div class="cockpit-core-banner-main"><span class="cockpit-core-banner-dot is-pulse" aria-hidden="true"></span><span class="cockpit-core-banner-text">正在原子替换 Armil ${esc(nextVer)} 并重启应用与内置核心…</span></div>`,
    };
  }

  if (pendingConfirmSessions && pendingConfirmSessions.length > 0 && status.phase === 'ready_to_install') {
    const count = pendingConfirmSessions.length;
    const preview = pendingConfirmSessions.slice(0, 2).map(s => `「${s.title}」`).join('、');
    const detail = `Armil ${nextVer} 已下载校验就绪；当前有 ${count} 个会话正在执行${preview ? `（${preview}${count > 2 ? ' 等' : ''}）` : ''}，确认立即重启完成更新吗？`;
    return {
      key: `confirm:${nextVer}:${count}`,
      className: 'cockpit-core-banner is-confirm',
      html: `<div class="cockpit-core-banner-main">
        <span class="cockpit-core-banner-dot is-warn" aria-hidden="true"></span>
        <span class="cockpit-core-banner-text">${esc(detail)}</span>
      </div>
      <div class="cockpit-core-banner-actions">
        <button type="button" class="cockpit-core-banner-btn is-primary" data-app-update-confirm-force>立即重启更新</button>
        <button type="button" class="cockpit-core-banner-btn" data-app-update-confirm-cancel>稍后重启</button>
      </div>`,
    };
  }

  if (status.phase === 'downloading' || status.phase === 'verifying') {
    const pct = computeDownloadPercent(status.downloadedBytes, status.totalBytes);
    const text = status.phase === 'verifying'
      ? `正在校验 Armil ${nextVer} 签名与完整性…`
      : `正在下载 Armil ${nextVer}${pct !== null ? `（${pct}% · ${formatByteSize(status.downloadedBytes)}）` : `（${formatByteSize(status.downloadedBytes)}）`}…`;
    return {
      key: `progress:${status.phase}:${pct ?? status.downloadedBytes}`,
      className: 'cockpit-core-banner is-restarting',
      html: `<div class="cockpit-core-banner-main">
        <span class="cockpit-core-banner-dot is-pulse" aria-hidden="true"></span>
        <span class="cockpit-core-banner-text">${esc(text)}</span>
      </div>
      ${status.phase === 'downloading' ? '<div class="cockpit-core-banner-actions"><button type="button" class="cockpit-core-banner-btn" data-app-update-cancel>取消</button></div>' : ''}`,
    };
  }

  if (status.phase === 'ready_to_install') {
    const dismissId = `app_ready:${status.latestVersion ?? ''}`;
    if (dismissedKey === dismissId) return null;
    return {
      key: dismissId,
      className: 'cockpit-core-banner is-warn',
      html: `<div class="cockpit-core-banner-main">
        <span class="cockpit-core-banner-dot is-warn" aria-hidden="true"></span>
        <span class="cockpit-core-banner-text">Armil ${esc(nextVer)} 已准备就绪，重启即可生效</span>
      </div>
      <div class="cockpit-core-banner-actions">
        <button type="button" class="cockpit-core-banner-btn is-primary" data-app-update-primary data-dismiss-key="${esc(dismissId)}">立即重启更新</button>
        <button type="button" class="cockpit-core-banner-close" data-app-update-dismiss="${esc(dismissId)}" aria-label="暂时忽略">×</button>
      </div>`,
    };
  }

  if (status.phase === 'available' && status.latestVersion) {
    const dismissId = `app_avail:${status.latestVersion}`;
    if (dismissedKey === dismissId) return null;
    const btnText = status.canUpdateInApp ? '一键更新' : '前往下载';
    return {
      key: dismissId,
      className: 'cockpit-core-banner is-warn',
      html: `<div class="cockpit-core-banner-main">
        <span class="cockpit-core-banner-dot is-warn" aria-hidden="true"></span>
        <span class="cockpit-core-banner-text">发现新版本 Armil ${esc(nextVer)}</span>
      </div>
      <div class="cockpit-core-banner-actions">
        <button type="button" class="cockpit-core-banner-btn is-primary" data-app-update-primary>${esc(btnText)}</button>
        <button type="button" class="cockpit-core-banner-close" data-app-update-dismiss="${esc(dismissId)}" aria-label="暂时忽略">×</button>
      </div>`,
    };
  }

  return null;
}
