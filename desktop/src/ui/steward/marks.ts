import type { StewardIcon } from '../../../../src/task-center/steward/contract.js';

// 原型中的十枚 18px 小像。遮罩引用按实例隔离，同一图标能同时出现在预览和侧栏。
const marks: Record<StewardIcon, { name: string; drawing: string }> = {
  bow: { name: '领结', drawing: `
    <g class="tie">
      <path class="wing left" d="M7.5 5.6l-4-2.05c-.76-.4-1.48.08-1.48.89v4.7c0 .85.72 1.33 1.48.93l4-2.05"/>
      <path class="wing right" d="M10.5 5.6l4-2.05c.76-.4 1.48.08 1.48.89v4.7c0 .85-.72 1.33-1.48.93l-4-2.05"/>
      <rect x="7.45" y="5.28" width="3.1" height="3.06" rx=".75"/>
    </g>
    <g class="studs" fill="currentColor" stroke="none">
      <circle cx="9" cy="11.8" r=".96"/><circle cx="9" cy="14.9" r=".96"/>
    </g>` },
  bell: { name: '桌铃', drawing: `<path d="M1.5 11.75h15m-13.4 2.8h11.8M2.9 11.6a6.1 6.1 0 0 1 12.2 0"/><path class="stem" d="M9 5.5V3"/><path class="press" d="M7.45 3h3.1"/>` },
  compass: { name: '罗盘', drawing: `<circle cx="9" cy="9" r="7.15"/><path class="needle" d="m12.2 5.8-1.9 4.5-4.5 1.9 1.9-4.5Z"/>` },
  orbit: { name: '星环', drawing: `<circle cx="9" cy="9" r="5.95"/><path class="orbit" d="M2.95 10.2C1.55 11.5.91 12.6 1.3 13.3c.69 1.23 4.7.28 8.94-2.13s7.13-5.35 6.44-6.54c-.38-.66-1.75-.66-3.63-.14"/>` },
  cat: { name: '小猫', drawing: `<g class="kitten"><path d="M2.26 8.5 2.5 3.6c.02-.64.53-.9 1.08-.57l3.1 2a10.1 10.1 0 0 1 4.64 0l3.1-2c.55-.33 1.06-.07 1.08.57l.24 4.9C17.06 12.42 14.1 15 9 15s-8.06-2.58-6.74-6.5Z"/><path class="eyes" d="M6.3 9.05v1.1m5.4-1.1v1.1"/></g>` },
  rabbit: { name: '卯兔', drawing: `
    <defs>
      <clipPath id="rabbit-slot"><rect width="18" height="8"/></clipPath>
    </defs>
    <g clip-path="url(#rabbit-slot)">
      <path d="M4.25 8V3.25a1.5 1.5 0 0 1 3 0V8"/>
      <path class="armil-ear" d="M10.75 8V3.25a1.5 1.5 0 0 1 3 0V8"/>
    </g>
    <rect x="2.75" y="8" width="12.5" height="8.25" rx="2.5"/>
    <g fill="currentColor" stroke="none">
      <circle cx="6.75" cy="12" r=".9"/><circle cx="11.25" cy="12" r=".9"/>
    </g>` },
  joint: { name: '榫心', drawing: `
    <defs>
      <mask id="joint-eyes" maskUnits="userSpaceOnUse" x="0" y="0" width="18" height="18" stroke="none">
        <rect width="18" height="18" fill="white"/>
        <g class="armil-gaze" fill="black">
          <rect x="7.25" y="8" width="1.25" height="2" rx=".4"/>
          <rect x="9.5" y="8" width="1.25" height="2" rx=".4"/>
        </g>
      </mask>
    </defs>
    <g transform="rotate(0 9 9)"><path class="armil-part" d="M6 4.25v-1a1.5 1.5 0 0 1 1.5-1.5h3a1.5 1.5 0 0 1 1.5 1.5v1"/></g>
    <g transform="rotate(90 9 9)"><path class="armil-part" d="M6 4.25v-1a1.5 1.5 0 0 1 1.5-1.5h3a1.5 1.5 0 0 1 1.5 1.5v1"/></g>
    <g transform="rotate(180 9 9)"><path class="armil-part" d="M6 4.25v-1a1.5 1.5 0 0 1 1.5-1.5h3a1.5 1.5 0 0 1 1.5 1.5v1"/></g>
    <g transform="rotate(270 9 9)"><path class="armil-part" d="M6 4.25v-1a1.5 1.5 0 0 1 1.5-1.5h3a1.5 1.5 0 0 1 1.5 1.5v1"/></g>
    <rect x="6" y="6" width="6" height="6" rx="1.25" stroke="none" fill="currentColor" mask="url(#joint-eyes)"/>` },
  kite: { name: '木鸢', drawing: `
    <g class="armil-bird">
      <path d="M1.75 8.5H10V5.75a2.5 2.5 0 0 1 5 0V9.5a5.75 5.75 0 0 1-5.75 5.75H8.5A6.75 6.75 0 0 1 1.75 8.5ZM15 6h1.25"/>
      <path class="armil-feather" d="M4 8.5v-6l4.5 6Z" fill="currentColor" stroke="none"/>
      <circle cx="12.5" cy="6" r=".75" fill="currentColor" stroke="none"/>
    </g>` },
  fish: { name: '鱼钥', drawing: `
    <g class="armil-shackle">
      <path d="M5 7.75V5a2 2 0 0 1 4 0V6.25"/>
      <path class="armil-tip" d="M9 6.25V7.75"/>
    </g>
    <path d="M5 6.5v1.25M1.75 11Q7 3.5 12.5 11L16.25 8V14L12.5 11Q7 18.5 1.75 11Z"/>
    <circle cx="5.25" cy="10.75" r="1" stroke="none" fill="currentColor"/>` },
  doll: { name: '摇偶', drawing: `
    <defs>
      <clipPath id="doll-bib"><rect y="11" width="18" height="7"/></clipPath>
    </defs>
    <g class="armil-toy">
      <path d="M5.25 8.5a3.75 3.75 0 0 1 7.5 0C15.5 10 15.5 16.25 9 16.25S2.5 10 5.25 8.5Z"/>
      <g stroke="none" fill="currentColor">
        <circle cx="9" cy="2.75" r="1.5"/>
        <circle cx="7.5" cy="8.25" r=".75"/><circle cx="10.5" cy="8.25" r=".75"/>
        <path clip-path="url(#doll-bib)" fill-rule="evenodd" d="M5.25 8.5a3.75 3.75 0 0 1 7.5 0C15.5 10 15.5 16.25 9 16.25S2.5 10 5.25 8.5ZM8 12.5h2v2H8Z"/>
      </g>
    </g>` },
};

let instance = 0;
export function mark(icon: StewardIcon): string {
  const prefix = 'steward-' + ++instance + '-';
  const drawing = marks[icon].drawing.replaceAll('id="', 'id="' + prefix).replaceAll('url(#', 'url(#' + prefix);
  return `<svg class="steward-mark" viewBox="0 0 18 18" width="18" height="18" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${drawing}</svg>`;
}

export function setMark(host: HTMLElement, icon: StewardIcon): void {
  if (host.dataset.mark === icon) return;
  host.dataset.mark = icon;
  host.innerHTML = mark(icon);
}

export function choices(selected: StewardIcon): string {
  return (Object.keys(marks) as StewardIcon[]).map(id =>
    `<label><input type="radio" name="iconId" value="${id}"${selected === id ? ' checked' : ''}>
       <span>${mark(id)}${marks[id].name}</span></label>`).join('');
}

export interface GreetingOptions {
  now?: () => number;
  fallbackTimeoutMs?: number;
  isOnline?: () => boolean;
}

export class Greeting {
  private lastGreetingAt = -Infinity;
  private lastAckAt = -Infinity;
  private playing?: SVGSVGElement;
  private playToken = 0;
  private fallbackTimer?: ReturnType<typeof setTimeout>;
  private readonly nowFn: () => number;
  private readonly fallbackTimeoutMs: number;
  private readonly isOnlineFn: () => boolean;
  private reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)');

  constructor(signal: AbortSignal, options: GreetingOptions = {}) {
    this.nowFn = options.now ?? (() => performance.now());
    this.fallbackTimeoutMs = options.fallbackTimeoutMs ?? 1000;
    this.isOnlineFn = options.isOnline ?? (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
    document.addEventListener('visibilitychange', this.stop, { signal });
    window.addEventListener('blur', this.stop, { signal });
    this.reduce?.addEventListener?.('change', this.stop, { signal });
    signal.addEventListener('abort', this.stop, { once: true });
  }

  stop = () => {
    this.playToken++;
    if (this.fallbackTimer !== undefined) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
    this.playing?.classList.remove('is-acting');
    this.playing = undefined;
  };

  /** 进入管家问候（10 分钟冷却，与最近一次应答或问候比对，离线/隐藏/减少动态时不触发） */
  playGreeting(host: HTMLElement, interval = 600_000): boolean {
    return this.trigger(host, 'greeting', interval);
  }

  /** 首次受理成功应答（4 秒独立冷却，不被 10 分钟入场问候阻塞；4 秒内连发至多播一次） */
  playAck(host: HTMLElement, interval = 4_000): boolean {
    return this.trigger(host, 'ack', interval);
  }

  play(host: HTMLElement, preview = false, interval = 600_000): boolean {
    if (preview) return this.trigger(host, 'preview', 0);
    return interval <= 10_000 ? this.playAck(host, interval) : this.playGreeting(host, interval);
  }

  private trigger(host: HTMLElement, mode: 'preview' | 'greeting' | 'ack', interval: number): boolean {
    const svg = host.querySelector('svg');
    if (!svg || !svg.getClientRects().length || document.hidden || this.reduce?.matches) return false;
    if (mode !== 'preview' && !this.isOnlineFn()) return false;
    const now = this.nowFn();
    if (!Number.isFinite(now)) return false;
    // 单调时钟保护：若运行环境时钟倒退则自动校准，不锁死后续应答
    if (this.lastGreetingAt !== -Infinity && now < this.lastGreetingAt) this.lastGreetingAt = -Infinity;
    if (this.lastAckAt !== -Infinity && now < this.lastAckAt) this.lastAckAt = -Infinity;

    if (mode === 'greeting') {
      const latest = Math.max(this.lastGreetingAt, this.lastAckAt);
      if (this.playing || (latest !== -Infinity && now - latest < interval)) return false;
      this.lastGreetingAt = now;
    } else if (mode === 'ack') {
      if (this.playing || (this.lastAckAt !== -Infinity && now - this.lastAckAt < interval)) return false;
      this.lastAckAt = now;
    }

    this.stop();
    const token = ++this.playToken;
    this.playing = svg;
    // 强制重排确保同节点连续重触发（如预览切款）能够稳定重播 CSS 关键帧
    void svg.getBoundingClientRect?.();
    svg.classList.add('is-acting');
    this.fallbackTimer = setTimeout(() => {
      if (this.playToken === token) this.stop();
    }, this.fallbackTimeoutMs);
    const effects = svg.getAnimations?.({ subtree: true }) ?? [];
    if (effects.length > 0) {
      void Promise.allSettled(effects.map(a => a.finished)).then(() => {
        if (this.playToken === token) this.stop();
      });
    }
    return true;
  }
}
