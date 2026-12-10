/**
 * 视口固定浮层（`position: fixed`）坐标换算工具。
 *
 * 按 CSS Containment / Transforms 规范，若 `position: fixed` 元素的任意祖先（含 `body` / `html`）
 * 设置了 `contain: layout|paint|strict|content`、`transform`、`filter`、`backdrop-filter`、
 * `perspective` 或对应的 `will-change`，浏览器会以该祖先的 padding box 作为 fixed 包含块，
 * 而不是视口 `(0, 0)`。直接写入 `getBoundingClientRect()` 得到的视口坐标会整体漂移。
 *
 * 关于 `container-type: inline-size | size`：
 * 按 W3C CSS Containment Level 3，现代引擎（Chrome 106+ / Safari 16+ / macOS WKWebView / Firefox 110+）
 * 中 `container-type` 仅蕴含 `style` 与尺寸隔离，**不**蕴含 `layout` 隔离，因此不会建立 fixed 包含块；
 * 若盲目将其当作包含块扣减，反而会把 composer 内浮层错误移出视口。
 * 本模块通过一次性运行时探针缓存当前引擎的实际行为：现代引擎下不误扣，旧引擎若确实捕获 fixed 则自动换算。
 */

export interface FixedContainingBlockBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ViewportCoords {
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
}

export interface FixedContainingBlockOptions {
  /** 测试覆盖：显式指定当前运行时 `container-type` 是否会建立 `position: fixed` 包含块 */
  containerTypeTrapsFixed?: boolean;
}

let cachedContainerTypeTrapsFixed: boolean | undefined;

/**
 * 一次性探测当前浏览器引擎中 `container-type: inline-size` 是否会捕获 `position: fixed`。
 * 无真实布局引擎（如 JSDOM 默认全 0 rect）时返回 `false`。
 */
export function browserContainerTypeTrapsFixed(doc: Document | null = typeof document !== 'undefined' ? document : null): boolean {
  if (cachedContainerTypeTrapsFixed !== undefined) return cachedContainerTypeTrapsFixed;
  if (!doc || !doc.body || typeof doc.createElement !== 'function') return false;
  try {
    const host = doc.createElement('div');
    host.style.cssText = 'position:fixed;left:40px;top:40px;width:40px;height:40px;visibility:hidden;pointer-events:none;container-type:inline-size;';
    const probe = doc.createElement('div');
    probe.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;';
    host.appendChild(probe);
    doc.body.appendChild(host);
    const hr = host.getBoundingClientRect();
    const pr = probe.getBoundingClientRect();
    host.remove();
    // 无布局引擎（JSDOM）下 hr.left / hr.top / hr.width 均为 0，跳过缓存以免干扰真实 DOM
    if (hr.width === 0 && hr.height === 0 && hr.left === 0 && hr.top === 0) return false;
    cachedContainerTypeTrapsFixed = Math.abs(pr.left - hr.left) < 1 && Math.abs(pr.top - hr.top) < 1 && hr.left >= 20;
    return cachedContainerTypeTrapsFixed;
  } catch {
    return false;
  }
}

function createsFixedContainingBlock(
  style: CSSStyleDeclaration,
  el: HTMLElement,
  trapsContainerType: boolean,
): boolean {
  const isDocEl = el === el.ownerDocument?.documentElement;
  // 按 CSS Containment Level 2 §3.3，写在 <html> 上的 contain 传播到视口而非建立偏移包含块
  if (!isDocEl) {
    const contain = (style.contain || '').toLowerCase();
    if (/\b(layout|paint|strict|content)\b/.test(contain)) return true;
  }
  if (trapsContainerType && !isDocEl) {
    const containerType = (
      (style as unknown as Record<string, string | undefined>).containerType
      || style.getPropertyValue?.('container-type')
      || ''
    ).trim().toLowerCase();
    if (containerType && containerType !== 'normal') return true;
  }
  const transform = (style.transform || '').trim();
  if (transform && transform !== 'none') return true;
  const filter = (style.filter || '').trim();
  if (filter && filter !== 'none') return true;
  const backdrop = (
    style.backdropFilter
    || (style as unknown as Record<string, string | undefined>).webkitBackdropFilter
    || ''
  ).trim();
  if (backdrop && backdrop !== 'none') return true;
  const perspective = (style.perspective || '').trim();
  if (perspective && perspective !== 'none') return true;
  const willChange = (style.willChange || '').toLowerCase();
  if (/\b(transform|filter|backdrop-filter|perspective)\b/.test(willChange)) return true;
  if (!isDocEl && /\bcontain\b/.test(willChange)) return true;
  return false;
}

/**
 * 查找对 `position: fixed` 后代形成包含块的最近祖先 padding box（视口坐标系，遍历至 `documentElement`）。
 * 正常以视口为包含块时返回 `null`。
 */
export function findFixedContainingBlockBox(
  el: HTMLElement,
  opts: FixedContainingBlockOptions = {},
): FixedContainingBlockBox | null {
  if (typeof getComputedStyle !== 'function') return null;
  const trapsContainerType = opts.containerTypeTrapsFixed ?? browserContainerTypeTrapsFixed(el.ownerDocument);
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    let style: CSSStyleDeclaration | null = null;
    try {
      style = getComputedStyle(cur);
    } catch {
      style = null;
    }
    if (style && createsFixedContainingBlock(style, cur, trapsContainerType)) {
      const rect = cur.getBoundingClientRect();
      if (!rect) return null;
      const left = Number.isFinite(rect.left) ? rect.left : 0;
      const top = Number.isFinite(rect.top) ? rect.top : 0;
      const width = Number.isFinite(rect.width) ? rect.width : 0;
      const height = Number.isFinite(rect.height) ? rect.height : 0;
      // 跳过无布局尺寸且原点为 (0, 0) 的未布局节点（如 JSDOM 默认空 rect）
      if (left === 0 && top === 0 && width === 0 && height === 0) return null;
      const borderLeft = cur.clientLeft || 0;
      const borderTop = cur.clientTop || 0;
      const padLeft = left + borderLeft;
      const padTop = top + borderTop;
      const padWidth = cur.clientWidth > 0 ? cur.clientWidth : Math.max(0, width - borderLeft);
      const padHeight = cur.clientHeight > 0 ? cur.clientHeight : Math.max(0, height - borderTop);
      const padRight = Number.isFinite(rect.right) && cur.clientWidth <= 0 ? rect.right : padLeft + padWidth;
      const padBottom = Number.isFinite(rect.bottom) && cur.clientHeight <= 0 ? rect.bottom : padTop + padHeight;
      return {
        left: padLeft,
        top: padTop,
        right: padRight,
        bottom: padBottom,
        width: padRight - padLeft,
        height: padBottom - padTop,
      };
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * 将视口坐标安全写入 `position: fixed` 浮层样式；若祖先形成包含块则自动做原点换算。
 */
export function applyFixedViewportCoords(
  popover: HTMLElement,
  coords: ViewportCoords,
  viewport?: { width?: number; height?: number },
  opts?: FixedContainingBlockOptions,
): void {
  const cb = findFixedContainingBlockBox(popover, opts);
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? (window.innerWidth || document.documentElement.clientWidth || 0) : 0);
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? (window.innerHeight || document.documentElement.clientHeight || 0) : 0);

  if (coords.left !== undefined) {
    const val = cb ? coords.left - cb.left : coords.left;
    popover.style.left = `${Math.round(val)}px`;
  }
  if (coords.top !== undefined) {
    const val = cb ? coords.top - cb.top : coords.top;
    popover.style.top = `${Math.round(val)}px`;
  }
  if (coords.right !== undefined) {
    const val = cb && vw > 0 ? coords.right - (vw - cb.right) : coords.right;
    popover.style.right = `${Math.round(val)}px`;
  }
  if (coords.bottom !== undefined) {
    const val = cb && vh > 0 ? coords.bottom - (vh - cb.bottom) : coords.bottom;
    popover.style.bottom = `${Math.round(val)}px`;
  }
}
