/**
 * 移动端伴侣配对、已配对设备治理、家机防休眠与 Push Relay 视图（M-DESK-01 ~ M-DESK-03）
 *
 * 驾驶舱「配对手机…」弹窗与工厂「设置 → 移动端」分页共用同一控制器与渲染器：
 * - 严守 desktop/DESIGN.md：90/10 中性灰、Geist / Geist Mono 14/16/18px、4px 栅格、1.5x 留白、
 *   单层扁平表面无嵌套盒无分割线、零标语副标题、绝不调用 window.confirm/alert/prompt；
 * - 二维码使用 desktop/src/qr.ts 纯本地内联 SVG，符合 CSP default-src 'self'；
 * - 推送密钥输入框永不将明文写入 DOM value 属性，保存后清空内存草稿。
 */
import type {
  CoreClient,
  HostKeepAwakeStatus,
  MobileDeviceView,
  PairChallengeResponse,
  PushRelayPatch,
  PushRelayProvider,
  PushRelaySettings,
} from '../api.js';
import { renderQrSvg } from '../qr.js';
import { esc } from './dom.js';

export type MobileSettingsApi = Pick<
  CoreClient,
  | 'createPairingChallenge'
  | 'mobileDevices'
  | 'revokeMobileDevice'
  | 'hostKeepAwake'
  | 'setHostKeepAwake'
  | 'pushRelaySettings'
  | 'updatePushRelaySettings'
  | 'testPushRelay'
>;

export interface MobileSettingsMountOptions {
  container: HTMLElement;
  client: MobileSettingsApi;
  mode: 'dialog' | 'tab';
  onClose?: () => void;
  now?: () => number;
  copyText?: (text: string) => Promise<void>;
}

interface PushDraft {
  provider: PushRelayProvider;
  serverUrl: string;
  topic: string;
  redacted: boolean;
  suppressWhenDesktopActiveSeconds: string;
  clearSecret: boolean;
}

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatRelativeTime(iso: string | undefined, nowMs: number): string {
  if (!iso) return '尚未活跃';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚活跃';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function platformLabel(platform: MobileDeviceView['platform']): string {
  if (platform === 'ios') return 'iOS';
  if (platform === 'android') return 'Android';
  return 'Mobile';
}

function defaultCopyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return Promise.resolve();
}

export class MobileSettingsController {
  private readonly container: HTMLElement;
  private readonly client: MobileSettingsApi;
  private readonly mode: 'dialog' | 'tab';
  private readonly onClose?: () => void;
  private readonly now: () => number;
  private readonly copyText: (text: string) => Promise<void>;

  private loading = true;
  private busy = false;
  private error = '';
  private notice: { text: string; isError?: boolean } | null = null;

  private devices: MobileDeviceView[] = [];
  private keepAwake: HostKeepAwakeStatus | null = null;
  private pushSettings: PushRelaySettings | null = null;
  private pushDraft: PushDraft | null = null;
  private transientSecret = '';
  private confirmFullPreviewPending = false;
  private confirmRevokeId = '';

  private challenge: PairChallengeResponse | null = null;
  private challengeBaselineIds = new Set<string>();
  private countdownTimer: ReturnType<typeof setInterval> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private destroyed = false;
  private loadSeq = 0;

  private readonly handleClick = (event: Event) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-mob-act]');
    if (!target) return;
    const act = target.dataset.mobAct;
    if (!act) return;
    if (act === 'close') {
      this.onClose?.();
      return;
    }
    if (act === 'refresh') {
      void this.loadAll(true);
      return;
    }
    if (act === 'gen-challenge') {
      void this.generateChallenge();
      return;
    }
    if (act === 'copy') {
      const value = target.dataset.copyValue ?? '';
      if (!value) return;
      void this.copyText(value).then(() => {
        this.notice = { text: '已复制到剪贴板' };
        this.render();
      }).catch(() => {
        this.notice = { text: '复制失败，请手动选中复制', isError: true };
        this.render();
      });
      return;
    }
    if (act === 'arm-revoke') {
      this.confirmRevokeId = target.dataset.deviceId ?? '';
      this.render();
      return;
    }
    if (act === 'cancel-revoke') {
      this.confirmRevokeId = '';
      this.render();
      return;
    }
    if (act === 'confirm-revoke') {
      const id = target.dataset.deviceId ?? '';
      if (id) void this.revokeDevice(id);
      return;
    }
    if (act === 'toggle-awake') {
      if (!this.keepAwake?.supported || this.busy) return;
      void this.toggleKeepAwake(!this.keepAwake.enabled);
      return;
    }
    if (act === 'cancel-full-preview') {
      this.confirmFullPreviewPending = false;
      if (this.pushDraft) this.pushDraft.redacted = true;
      this.render();
      return;
    }
    if (act === 'confirm-full-preview') {
      this.confirmFullPreviewPending = false;
      if (this.pushDraft) this.pushDraft.redacted = false;
      void this.savePushSettings(true);
      return;
    }
    if (act === 'test-push') {
      void this.runTestPush();
    }
  };

  private readonly handleInput = (event: Event) => {
    const el = event.target as HTMLInputElement | HTMLSelectElement | null;
    if (!el || !el.closest('[data-mob-push-form]')) return;
    this.ensurePushDraft();
    if (!this.pushDraft) return;
    if (el.name === 'serverUrl') {
      this.pushDraft.serverUrl = el.value;
    } else if (el.name === 'topic') {
      this.pushDraft.topic = el.value;
    } else if (el.name === 'secret') {
      this.transientSecret = el.value;
      if (el.value.trim()) this.pushDraft.clearSecret = false;
    } else if (el.name === 'suppressSeconds') {
      this.pushDraft.suppressWhenDesktopActiveSeconds = el.value;
    }
  };

  private readonly handleChange = (event: Event) => {
    const el = event.target as HTMLInputElement | HTMLSelectElement | null;
    if (!el || !el.closest('[data-mob-push-form]')) return;
    this.ensurePushDraft();
    if (!this.pushDraft) return;
    if (el.name === 'provider') {
      this.pushDraft.provider = el.value as PushRelayProvider;
      this.render();
      this.container.querySelector<HTMLSelectElement>('[data-mob-push-form] select[name="provider"]')?.focus();
    } else if (el.name === 'redacted' && el instanceof HTMLInputElement) {
      if (!el.checked) {
        // 关闭脱敏必须走界面内二次确认，禁止 window.confirm
        this.confirmFullPreviewPending = true;
        this.pushDraft.redacted = false;
      } else {
        this.confirmFullPreviewPending = false;
        this.pushDraft.redacted = true;
      }
      this.render();
    } else if (el.name === 'clearSecret' && el instanceof HTMLInputElement) {
      this.pushDraft.clearSecret = el.checked;
      if (el.checked) this.transientSecret = '';
      this.render();
    }
  };

  private readonly handleSubmit = (event: Event) => {
    const form = (event.target as HTMLElement | null)?.closest<HTMLFormElement>('[data-mob-push-form]');
    if (!form) return;
    event.preventDefault();
    this.ensurePushDraft();
    if (!this.pushDraft) return;
    if (!this.pushDraft.redacted && this.pushSettings?.redacted !== false) {
      this.confirmFullPreviewPending = true;
      this.render();
      return;
    }
    void this.savePushSettings(!this.pushDraft.redacted);
  };

  constructor(options: MobileSettingsMountOptions) {
    this.container = options.container;
    this.client = options.client;
    this.mode = options.mode;
    this.onClose = options.onClose;
    this.now = options.now ?? (() => Date.now());
    this.copyText = options.copyText ?? defaultCopyText;
    this.container.addEventListener('click', this.handleClick);
    this.container.addEventListener('input', this.handleInput);
    this.container.addEventListener('change', this.handleChange);
    this.container.addEventListener('submit', this.handleSubmit);
    this.render();
    void this.loadAll(false);
  }

  destroy(): void {
    this.destroyed = true;
    this.transientSecret = '';
    this.clearChallengeTimers();
    this.container.removeEventListener('click', this.handleClick);
    this.container.removeEventListener('input', this.handleInput);
    this.container.removeEventListener('change', this.handleChange);
    this.container.removeEventListener('submit', this.handleSubmit);
  }

  private clearChallengeTimers(): void {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private ensurePushDraft(): void {
    if (this.pushDraft || !this.pushSettings) return;
    this.pushDraft = {
      provider: this.pushSettings.provider,
      serverUrl: this.pushSettings.serverUrl,
      topic: this.pushSettings.topic,
      redacted: this.pushSettings.redacted,
      suppressWhenDesktopActiveSeconds: String(this.pushSettings.suppressWhenDesktopActiveSeconds),
      clearSecret: false,
    };
  }

  async loadAll(preserveNotice: boolean): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    if (!preserveNotice) this.notice = null;
    this.error = '';
    this.render();
    try {
      const [devicesRes, keepAwake, push] = await Promise.all([
        this.client.mobileDevices(),
        this.client.hostKeepAwake(),
        this.client.pushRelaySettings(),
      ]);
      if (this.destroyed || seq !== this.loadSeq) return;
      this.devices = devicesRes.devices;
      this.keepAwake = keepAwake;
      this.pushSettings = push;
      this.pushDraft = {
        provider: push.provider,
        serverUrl: push.serverUrl,
        topic: push.topic,
        redacted: push.redacted,
        suppressWhenDesktopActiveSeconds: String(push.suppressWhenDesktopActiveSeconds),
        clearSecret: false,
      };
      this.transientSecret = '';
      this.confirmFullPreviewPending = false;
      this.error = '';
    } catch (err) {
      if (this.destroyed || seq !== this.loadSeq) return;
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (!this.destroyed && seq === this.loadSeq) {
        this.loading = false;
        this.render();
      }
    }
  }

  private async generateChallenge(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.notice = null;
    this.clearChallengeTimers();
    this.render();
    try {
      this.challengeBaselineIds = new Set(this.devices.filter(d => !d.revokedAt).map(d => d.deviceId));
      const ch = await this.client.createPairingChallenge();
      if (this.destroyed) return;
      this.challenge = ch;
      this.startChallengeTimers();
    } catch (err) {
      if (this.destroyed) return;
      this.notice = { text: err instanceof Error ? err.message : String(err), isError: true };
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  private startChallengeTimers(): void {
    this.clearChallengeTimers();
    if (!this.challenge) return;
    const expiresAtMs = Date.parse(this.challenge.expiresAt);
    this.countdownTimer = setInterval(() => {
      if (this.destroyed || !this.challenge) {
        this.clearChallengeTimers();
        return;
      }
      const remaining = expiresAtMs - this.now();
      if (remaining <= 0) {
        this.clearChallengeTimers();
        this.render();
        return;
      }
      const clockEl = this.container.querySelector<HTMLElement>('[data-mob-countdown]');
      if (clockEl) {
        clockEl.textContent = formatCountdown(remaining);
      }
    }, 1000);

    const expectedChallengeId = this.challenge.challengeId;
    // 配对码存活期间每 2 秒轻轮询设备表，检测新配对手机即刻收起二维码并给回执（绑定当前 challengeId，忽略过期旧响应）
    this.pollTimer = setInterval(() => {
      if (this.destroyed || !this.challenge || this.challenge.challengeId !== expectedChallengeId) {
        this.clearChallengeTimers();
        return;
      }
      if (this.now() >= expiresAtMs) {
        this.clearChallengeTimers();
        this.render();
        return;
      }
      void this.client.mobileDevices().then(res => {
        if (this.destroyed || !this.challenge || this.challenge.challengeId !== expectedChallengeId) return;
        const newlyPaired = res.devices.find(d => !d.revokedAt && !this.challengeBaselineIds.has(d.deviceId));
        this.devices = res.devices;
        if (newlyPaired) {
          this.challenge = null;
          this.clearChallengeTimers();
          this.notice = { text: `已配对：${newlyPaired.deviceName} · ${newlyPaired.actor}` };
          this.render();
        }
      }).catch(() => undefined);
    }, 2000);
  }

  private async revokeDevice(deviceId: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.confirmRevokeId = '';
    this.notice = null;
    this.render();
    try {
      await this.client.revokeMobileDevice(deviceId);
      if (this.destroyed) return;
      const list = await this.client.mobileDevices();
      if (this.destroyed) return;
      this.devices = list.devices;
      this.notice = { text: `已吊销设备 ${deviceId}，下次请求立即失效` };
    } catch (err) {
      if (this.destroyed) return;
      this.notice = { text: err instanceof Error ? err.message : String(err), isError: true };
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async toggleKeepAwake(enabled: boolean): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.notice = null;
    this.render();
    try {
      this.keepAwake = await this.client.setHostKeepAwake(enabled);
      if (this.destroyed) return;
      this.notice = enabled
        ? (this.keepAwake.active
          ? { text: '已开启 Mac 防休眠（caffeinate -i -s）' }
          : { text: '已保存防休眠开启设置，但当前保活进程未运行（请检查核心日志或 macOS 权限）', isError: true })
        : { text: '已关闭 Mac 防休眠' };
    } catch (err) {
      if (this.destroyed) return;
      this.notice = { text: err instanceof Error ? err.message : String(err), isError: true };
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async savePushSettings(confirmFullPreview: boolean): Promise<void> {
    if (this.busy || !this.pushDraft) return;
    const suppressSec = Number(this.pushDraft.suppressWhenDesktopActiveSeconds);
    if (!Number.isInteger(suppressSec) || suppressSec < 0 || suppressSec > 600) {
      this.notice = { text: '桌面活跃静默秒数须为 0 至 600 的整数', isError: true };
      this.render();
      return;
    }
    this.busy = true;
    this.notice = null;
    this.render();
    try {
      const patch: PushRelayPatch = {
        provider: this.pushDraft.provider,
        serverUrl: this.pushDraft.serverUrl.trim(),
        topic: this.pushDraft.topic.trim(),
        redacted: this.pushDraft.redacted,
        suppressWhenDesktopActiveSeconds: suppressSec,
        ...(confirmFullPreview ? { confirmFullPreview: true } : {}),
        ...(this.pushDraft.clearSecret ? { clearSecret: true } : {}),
        ...(this.transientSecret.trim() ? { secret: this.transientSecret.trim() } : {}),
      };
      const updated = await this.client.updatePushRelaySettings(patch);
      if (this.destroyed) return;
      this.pushSettings = updated;
      this.pushDraft = {
        provider: updated.provider,
        serverUrl: updated.serverUrl,
        topic: updated.topic,
        redacted: updated.redacted,
        suppressWhenDesktopActiveSeconds: String(updated.suppressWhenDesktopActiveSeconds),
        clearSecret: false,
      };
      this.transientSecret = '';
      this.confirmFullPreviewPending = false;
      this.notice = { text: '推送中继配置已保存' };
    } catch (err) {
      if (this.destroyed) return;
      this.notice = { text: err instanceof Error ? err.message : String(err), isError: true };
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  private async runTestPush(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.notice = null;
    this.render();
    try {
      const res = await this.client.testPushRelay();
      if (this.destroyed) return;
      this.notice = res.ok
        ? { text: `测试推送已送达（${res.provider}${res.latencyMs !== undefined ? ` · ${res.latencyMs}ms` : ''}）` }
        : { text: res.error ?? `测试推送失败（${res.outcome}）`, isError: true };
    } catch (err) {
      if (this.destroyed) return;
      this.notice = { text: err instanceof Error ? err.message : String(err), isError: true };
    } finally {
      if (!this.destroyed) {
        this.busy = false;
        this.render();
      }
    }
  }

  private renderChallengeSection(): string {
    const ch = this.challenge;
    const disabled = this.busy ? ' disabled' : '';
    if (!ch) {
      return `<section class="mob-section" aria-labelledby="mob-pair-heading">
        <div class="mob-section-head">
          <h3 id="mob-pair-heading" class="mob-h3">配对手机</h3>
          <button type="button" class="mob-btn-primary" data-mob-act="gen-challenge"${disabled}>生成配对二维码</button>
        </div>
      </section>`;
    }

    const remainingMs = Date.parse(ch.expiresAt) - this.now();
    const expired = remainingMs <= 0;
    let qrSvg = '';
    try {
      qrSvg = renderQrSvg(ch.qrPayload, { size: 200, label: 'Armil 手机配对二维码' });
    } catch {
      qrSvg = '<div class="mob-text-14">二维码超出容量，请使用下方手动配对码</div>';
    }
    let localPort = '7420';
    try {
      const parsedPort = new URL(ch.endpoint).port;
      if (parsedPort) localPort = parsedPort;
    } catch {
      // keep default 7420
    }
    const tailscaleCmd = `tailscale serve --bg http://127.0.0.1:${localPort}`;
    const tailscaleWarn = !ch.tailscale.serveUrl
      ? `<div class="mob-surface-row mob-warn-row">
          <div class="mob-warn-body">
            <span class="mob-text-14">${esc(ch.tailscale.warning ?? '未检测到 Tailscale Serve HTTPS 地址，当前为本机地址')}</span>
            <code class="mob-mono">${esc(tailscaleCmd)}</code>
          </div>
          <div class="mob-row-actions">
            <button type="button" class="mob-btn-subtle" data-mob-act="copy" data-copy-value="${esc(tailscaleCmd)}">复制命令</button>
            <button type="button" class="mob-btn-subtle" data-mob-act="gen-challenge"${disabled}>重新检测</button>
          </div>
        </div>`
      : '';

    return `<section class="mob-section" aria-labelledby="mob-pair-heading">
      <div class="mob-section-head">
        <h3 id="mob-pair-heading" class="mob-h3">配对手机</h3>
        <button type="button" class="mob-btn-subtle" data-mob-act="gen-challenge"${disabled}>重新生成</button>
      </div>
      ${tailscaleWarn}
      <div class="mob-qr-stage${expired ? ' is-expired' : ''}">
        <div class="mob-qr-frame" aria-hidden="${expired ? 'true' : 'false'}">${qrSvg}</div>
        <div class="mob-qr-details">
          <div class="mob-kv-row">
            <span class="mob-kv-label">家机地址</span>
            <div class="mob-kv-val">
              <code class="mob-mono">${esc(ch.endpoint)}</code>
              <button type="button" class="mob-btn-ghost" data-mob-act="copy" data-copy-value="${esc(ch.endpoint)}">复制</button>
            </div>
          </div>
          <div class="mob-kv-row">
            <span class="mob-kv-label">一次性配对码</span>
            <div class="mob-kv-val">
              <code class="mob-code-lg">${esc(ch.code)}</code>
              <button type="button" class="mob-btn-ghost" data-mob-act="copy" data-copy-value="${esc(ch.code)}">复制</button>
            </div>
          </div>
          <div class="mob-kv-row">
            <span class="mob-kv-label">有效期</span>
            <div class="mob-kv-val">
              ${
                expired
                  ? `<span class="mob-tag-stop">已过期</span><button type="button" class="mob-btn-primary" data-mob-act="gen-challenge"${disabled}>重新生成</button>`
                  : `<span class="mob-tag-accent mob-mono" data-mob-countdown>${formatCountdown(remainingMs)}</span>`
              }
            </div>
          </div>
        </div>
      </div>
    </section>`;
  }

  private renderDevicesSection(): string {
    const activeDevices = this.devices.filter(d => !d.revokedAt);
    const revokedDevices = this.devices.filter(d => Boolean(d.revokedAt));
    const disabled = this.busy ? ' disabled' : '';

    const activeRows = activeDevices.length
      ? activeDevices.map(dev => {
        const confirming = this.confirmRevokeId === dev.deviceId;
        const platformText = `${platformLabel(dev.platform)}${dev.appVersion ? ` ${dev.appVersion}` : ''}`;
        const activeText = formatRelativeTime(dev.lastSeenAt, this.now());
        return `<div class="mob-surface-row" data-device-row="${esc(dev.deviceId)}">
          <div class="mob-row-main">
            <span class="mob-text-16-m">${esc(dev.deviceName)}</span>
            <span class="mob-text-14 mob-mono">${esc(dev.actor)} · <span class="mob-nowrap">${esc(platformText)}</span> · <span class="mob-nowrap">${esc(activeText)}</span></span>
          </div>
          <div class="mob-row-actions">
            ${
              confirming
                ? `<button type="button" class="mob-btn-subtle" data-mob-act="cancel-revoke"${disabled}>取消</button>
                   <button type="button" class="mob-btn-stop" data-mob-act="confirm-revoke" data-device-id="${esc(dev.deviceId)}"${disabled}>确认吊销</button>`
                : `<button type="button" class="mob-btn-subtle" data-mob-act="arm-revoke" data-device-id="${esc(dev.deviceId)}"${disabled}>吊销</button>`
            }
          </div>
        </div>`;
      }).join('')
      : '<div class="mob-surface-row"><span class="mob-text-14">暂无已配对移动设备</span></div>';

    const revokedRows = revokedDevices.length
      ? revokedDevices.map(dev => `<div class="mob-surface-row is-muted">
          <div class="mob-row-main">
            <span class="mob-text-14">${esc(dev.deviceName)}</span>
            <span class="mob-text-14 mob-mono">${esc(dev.actor)} · 已吊销</span>
          </div>
        </div>`).join('')
      : '';

    return `<section class="mob-section" aria-labelledby="mob-devices-heading">
      <div class="mob-section-head">
        <h3 id="mob-devices-heading" class="mob-h3">已配对设备（${activeDevices.length}）</h3>
      </div>
      <div class="mob-stack">${activeRows}${revokedRows}</div>
    </section>`;
  }

  private renderKeepAwakeSection(): string {
    const ka = this.keepAwake;
    const disabled = this.busy || !ka?.supported ? ' disabled' : '';
    const powerLabel = !ka?.supported
      ? '仅 macOS 支持'
      : ka.acPower === true
      ? 'AC 供电'
      : ka.acPower === false
      ? '当前使用电池供电'
      : '电源状态未知';

    const runState = !ka?.supported
      ? ''
      : ka.enabled && ka.active && ka.pid
      ? ` · 运行中 PID ${ka.pid}`
      : ka.enabled && !ka.active
      ? ' · 已启用设置，保活进程未运行'
      : '';
    const toggleLabel = !ka?.enabled
      ? '未开启'
      : ka.active
      ? '已开启'
      : '已启用（未运行）';

    return `<section class="mob-section" aria-labelledby="mob-awake-heading">
      <div class="mob-section-head">
        <h3 id="mob-awake-heading" class="mob-h3">家机防休眠</h3>
      </div>
      <div class="mob-surface-row">
        <div class="mob-row-main">
          <span class="mob-text-16-m">阻止 Mac 休眠（caffeinate -i -s）</span>
          <span class="mob-text-14 mob-mono">${esc(powerLabel)}${esc(runState)}</span>
        </div>
        <button
          type="button"
          class="${ka?.enabled && ka.active ? 'mob-btn-primary' : 'mob-btn-subtle'}"
          aria-pressed="${ka?.enabled ? 'true' : 'false'}"
          data-mob-act="toggle-awake"${disabled}
        >${toggleLabel}</button>
      </div>
    </section>`;
  }

  private renderPushRelaySection(): string {
    const d = this.pushDraft;
    const saved = this.pushSettings;
    if (!d || !saved) return '';
    const disabled = this.busy ? ' disabled' : '';
    const showServer = d.provider !== 'none';
    const showTopic = d.provider === 'ntfy';
    const showSecret = d.provider !== 'none';
    const testDisabled = this.busy || saved.provider === 'none' ? ' disabled' : '';
    const hasSavedSecretForTarget = saved.hasSecret
      && d.provider === saved.provider
      && d.serverUrl.trim().replace(/\/+$/, '') === saved.serverUrl;
    const canReuseSavedSecret = hasSavedSecretForTarget && !d.clearSecret;
    const secretPlaceholder = canReuseSavedSecret
      ? `${saved.secretPreview}（留空保持不变）`
      : '请输入密钥';
    const secretLabel = d.provider === 'bark' ? 'Bark Device Key' : '访问令牌（可选）';
    const serverPlaceholder = d.provider === 'ntfy'
      ? 'https://ntfy.sh'
      : d.provider === 'bark'
      ? 'https://api.day.app'
      : 'https://push.example.com/hook';

    const fullPreviewConfirm = this.confirmFullPreviewPending
      ? `<div class="mob-confirm-strip" role="alert">
          <span class="mob-text-14">关闭脱敏后，所选推送通道将转发命令与提问摘要原文。确认开启全文预览？</span>
          <div class="mob-row-actions">
            <button type="button" class="mob-btn-subtle" data-mob-act="cancel-full-preview"${disabled}>保持脱敏</button>
            <button type="button" class="mob-btn-stop" data-mob-act="confirm-full-preview"${disabled}>确认开启全文</button>
          </div>
        </div>`
      : '';

    return `<section class="mob-section" aria-labelledby="mob-push-heading">
      <div class="mob-section-head">
        <h3 id="mob-push-heading" class="mob-h3">推送中继（Push Relay）</h3>
      </div>
      <form class="mob-form" data-mob-push-form novalidate>
        <div class="mob-form-grid">
          <label class="mob-field">
            <span class="mob-kv-label">推送通道</span>
            <select class="mob-input" name="provider"${disabled}>
              <option value="none"${d.provider === 'none' ? ' selected' : ''}>关闭</option>
              <option value="ntfy"${d.provider === 'ntfy' ? ' selected' : ''}>ntfy</option>
              <option value="bark"${d.provider === 'bark' ? ' selected' : ''}>Bark</option>
              <option value="webhook"${d.provider === 'webhook' ? ' selected' : ''}>自定义 Webhook</option>
            </select>
          </label>
          <label class="mob-field">
            <span class="mob-kv-label">桌面活跃静默（秒）</span>
            <input class="mob-input mob-mono" type="number" name="suppressSeconds" min="0" max="600" step="1" value="${esc(d.suppressWhenDesktopActiveSeconds)}"${disabled} />
          </label>
          ${showServer ? `<label class="mob-field mob-field-wide">
            <span class="mob-kv-label">服务地址（https://）</span>
            <input class="mob-input mob-mono" type="url" name="serverUrl" autocomplete="off" spellcheck="false" placeholder="${esc(serverPlaceholder)}" value="${esc(d.serverUrl)}"${disabled} />
          </label>` : ''}
          ${showTopic ? `<label class="mob-field">
            <span class="mob-kv-label">ntfy Topic</span>
            <input class="mob-input mob-mono" type="text" name="topic" autocomplete="off" spellcheck="false" placeholder="armil-home" value="${esc(d.topic)}"${disabled} />
          </label>` : ''}
          ${showSecret ? `<label class="mob-field${showTopic ? '' : ' mob-field-wide'}">
            <span class="mob-kv-label">${esc(secretLabel)}</span>
            <input class="mob-input mob-mono" type="password" name="secret" autocomplete="off" spellcheck="false" placeholder="${esc(secretPlaceholder)}"${disabled} />
          </label>` : ''}
        </div>
        ${hasSavedSecretForTarget && showSecret ? `<label class="mob-check-row">
          <input type="checkbox" name="clearSecret"${d.clearSecret ? ' checked' : ''}${disabled} />
          <span class="mob-text-14">清除已保存的推送密钥</span>
        </label>` : ''}
        <label class="mob-check-row">
          <input type="checkbox" name="redacted"${d.redacted ? ' checked' : ''}${disabled} />
          <span class="mob-text-14">推送内容脱敏（仅发会话编号与事件类型）</span>
        </label>
        ${fullPreviewConfirm}
        <div class="mob-row-actions">
          <button type="submit" class="mob-btn-primary"${disabled}>保存配置</button>
          <button type="button" class="mob-btn-subtle" data-mob-act="test-push"${testDisabled}>发送测试推送</button>
        </div>
      </form>
    </section>`;
  }

  private render(): void {
    if (this.destroyed) return;
    const headActions = this.mode === 'dialog'
      ? `<div class="mob-row-actions">
          <button type="button" class="mob-btn-subtle" data-mob-act="refresh"${this.busy ? ' disabled' : ''}>刷新</button>
          <button type="button" class="mob-btn-subtle" data-mob-act="close">关闭</button>
        </div>`
      : `<button type="button" class="mob-btn-subtle" data-mob-act="refresh"${this.busy ? ' disabled' : ''}>刷新</button>`;

    const noticeHtml = this.notice
      ? `<div class="mob-notice${this.notice.isError ? ' is-error' : ''}" role="${this.notice.isError ? 'alert' : 'status'}">${esc(this.notice.text)}</div>`
      : '';

    const bodyHtml = this.error
      ? `<div class="mob-notice is-error" role="alert">${esc(this.error)}</div>`
      : this.loading && !this.keepAwake
      ? '<div class="mob-surface-row"><span class="mob-text-14">正在读取移动端配置…</span></div>'
      : `${this.renderChallengeSection()}${this.renderDevicesSection()}${this.renderKeepAwakeSection()}${this.renderPushRelaySection()}`;

    this.container.innerHTML = `<div class="mob-root${this.mode === 'dialog' ? ' is-dialog' : ''}">
      <div class="mob-top-head">
        <h2 class="mob-h2">移动端与家机连接</h2>
        ${headActions}
      </div>
      ${noticeHtml}
      ${bodyHtml}
    </div>`;

    // 仅通过 DOM 属性恢复未保存密钥草稿，绝不写入 HTML value 属性
    if (this.transientSecret) {
      const secretInput = this.container.querySelector<HTMLInputElement>('[data-mob-push-form] input[name="secret"]');
      if (secretInput) secretInput.value = this.transientSecret;
    }
  }
}
