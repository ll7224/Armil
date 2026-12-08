/**
 * 桌面端聚焦活跃心跳（M-DESK-03）
 *
 * 窗口可见且聚焦、且距最近交互 ≤ 30 秒时，每 15 秒节流上报一次 `POST /api/v1/desktop/activity`，
 * 驱动 Core 的 60 秒手机推送静默抑制；后台窗口或无交互时不发请求，失败静默忽略。
 */

export interface DesktopActivityClient {
  sendDesktopActivity(): Promise<{ ok: boolean }>;
}

export interface DesktopActivityHeartbeatOptions {
  client: DesktopActivityClient;
  intervalMs?: number;
  recentInteractionWindowMs?: number;
  now?: () => number;
  isVisibleAndFocused?: () => boolean;
  targetWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  targetDocument?: Pick<Document, 'addEventListener' | 'removeEventListener'>;
}

const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_INTERACTION_WINDOW_MS = 30_000;

export class DesktopActivityHeartbeat {
  private readonly client: DesktopActivityClient;
  private readonly intervalMs: number;
  private readonly interactionWindowMs: number;
  private readonly now: () => number;
  private readonly isVisibleAndFocused: () => boolean;
  private readonly win: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined;
  private readonly doc: Pick<Document, 'addEventListener' | 'removeEventListener'> | undefined;
  private lastInteractionAt = 0;
  private lastSentAt = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  private readonly onActivity = () => {
    this.lastInteractionAt = this.now();
    this.maybeSend();
  };

  constructor(options: DesktopActivityHeartbeatOptions) {
    this.client = options.client;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.interactionWindowMs = options.recentInteractionWindowMs ?? DEFAULT_INTERACTION_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.doc = options.targetDocument ?? (typeof document !== 'undefined' ? document : undefined);
    this.isVisibleAndFocused = options.isVisibleAndFocused ?? (() => (
      typeof document !== 'undefined'
      && document.visibilityState === 'visible'
      && (typeof document.hasFocus !== 'function' || document.hasFocus())
    ));
  }

  start(): void {
    if (this.stopped || this.timer) return;
    if (this.isVisibleAndFocused()) {
      this.lastInteractionAt = this.now();
      this.maybeSend();
    }
    this.win?.addEventListener('focus', this.onActivity);
    this.win?.addEventListener('pointerdown', this.onActivity, { passive: true });
    this.win?.addEventListener('keydown', this.onActivity, { passive: true });
    this.doc?.addEventListener('visibilitychange', this.onActivity);
    this.timer = setInterval(() => this.maybeSend(), this.intervalMs);
  }

  maybeSend(): boolean {
    if (this.stopped) return false;
    if (!this.isVisibleAndFocused()) return false;
    const t = this.now();
    if (this.lastInteractionAt <= 0 || t - this.lastInteractionAt > this.interactionWindowMs) return false;
    if (this.lastSentAt > 0 && t - this.lastSentAt < this.intervalMs) return false;
    this.lastSentAt = t;
    void this.client.sendDesktopActivity().catch(() => undefined);
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.win?.removeEventListener('focus', this.onActivity);
    this.win?.removeEventListener('pointerdown', this.onActivity);
    this.win?.removeEventListener('keydown', this.onActivity);
    this.doc?.removeEventListener('visibilitychange', this.onActivity);
  }
}
