import { pointInSafeTriangle } from '../session-switch.js';
import { esc } from './dom.js';
import { OPEN_ICONS } from './icons.js';
import { applyFixedViewportCoords } from './popover-position.js';

const OPEN_DELAY = 100;
const CLOSE_DELAY = 200;
const PAD = 8;
const GAP = 4;

type Point = { x: number; y: number };
export interface MenuItem {
  id: string;
  label: string;
  title?: string;
  icon?: keyof typeof OPEN_ICONS;
  hint?: string;
  group?: string;
  disabled?: boolean;
  /** 键为调用方固定的 data-* 后缀，值可能来自工作区，必须转义。 */
  data?: Record<string, string>;
  children?: readonly MenuItem[];
  accessory?: MenuItem | MenuItem[];
}

export function menuIcon(name: keyof typeof OPEN_ICONS): string {
  return `<span class="reicon-box" aria-hidden="true">${OPEN_ICONS[name]}</span>`;
}

export function menuItemsHtml(items: readonly MenuItem[]): string {
  const button = (item: MenuItem, iconOnly = false) => {
    const data = Object.entries(item.data ?? {}).map(([key, value]) => ` data-${key}="${esc(value)}"`).join('');
    const submenu = item.children ? ' aria-haspopup="menu" aria-expanded="false"' : '';
    const title = item.title ?? (iconOnly ? item.label : '');
    return `<button type="button" class="desktop-menu-item${iconOnly ? ' is-accessory' : ''}" role="menuitem" tabindex="-1"
      data-context-action="${esc(item.id)}"${data}${submenu}${item.disabled ? ' disabled' : ''}${title ? ` title="${esc(title)}"` : ''}
      ${iconOnly ? `aria-label="${esc(item.label)}"` : ''}>${item.icon ? menuIcon(item.icon) : ''}${iconOnly ? '' : `<span class="desktop-menu-label">${esc(item.label)}</span>`}${item.hint ? `<span class="desktop-menu-hint">${esc(item.hint)}</span>` : ''}${item.children ? menuIcon('right') : ''}</button>`;
  };
  return items.map(item => {
    const group = item.group ? `<div class="desktop-menu-group" role="presentation">${esc(item.group)}</div>` : '';
    const extras = item.accessory ? [item.accessory].flat() : [];
    return group + (extras.length ? `<div class="desktop-menu-pair">${button(item)}${extras.map(extra => button(extra, true)).join('')}</div>` : button(item));
  }).join('');
}

interface MenuOptions<T extends object> {
  name: string;
  label: string;
  trigger: HTMLElement;
  /** 流式重绘可替换顶栏按钮；仅用新节点归还焦点，不从中读取动作参数。 */
  findTrigger?: () => HTMLElement | null;
  point?: Point;
  /** 文件工具栏已有常驻的隐藏菜单；其它菜单独立挂在根节点，避开流式重绘和滚动裁切。 */
  panel?: HTMLElement;
  items: readonly MenuItem[];
  target: T;
  select: (action: string, target: Readonly<T>) => void;
}

function clamp(value: number, size: number, viewport: number): number {
  return Math.max(PAD, Math.min(value, viewport - size - PAD));
}

function rows(panel: HTMLElement): HTMLButtonElement[] {
  return [...panel.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')];
}

/** 同一桌面壳只拥有一个主菜单和一个子菜单。所有监听器与计时器均随本次打开销毁。 */
export class ContextMenu {
  private active?: { name: string; close: (restore: boolean) => void };

  constructor(private readonly root: HTMLElement) {}

  get name(): string | undefined { return this.active?.name; }

  close(restore = true): void {
    this.active?.close(restore);
  }

  open<T extends object>(options: MenuOptions<T>): (items: readonly MenuItem[]) => void {
    this.close(false);
    const { trigger, point, label, name, select } = options;
    // 结构化的值在开始探测、等待子菜单和流式 DOM 替换之前就捕获，动作不再读取触发节点。
    const target = Object.freeze({ ...options.target });
    const doc = this.root.ownerDocument;
    const win = doc.defaultView!;
    const controller = new win.AbortController();
    const { signal } = controller;
    const capture = { signal, capture: true };
    const previous = doc.activeElement as HTMLElement | null;
    const liveTrigger = () => trigger.isConnected ? trigger : options.findTrigger?.() ?? trigger;
    const anchor = liveTrigger().getBoundingClientRect();
    const panel = options.panel ?? doc.createElement('div');
    panel.classList.add('desktop-context-menu');
    panel.dataset.contextMenu = name;
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', label);
    panel.tabIndex = -1;
    panel.hidden = false;
    if (!options.panel) this.root.append(panel);
    panel.scrollTop = 0;
    if (!point) liveTrigger().setAttribute('aria-expanded', 'true');

    let items = options.items;
    let sub: HTMLElement | undefined;
    let parent: HTMLButtonElement | undefined;
    let origin: Point | undefined;
    let hover: HTMLButtonElement | undefined;
    let hoverPoint: Point | undefined;
    let navigated = false;
    let openTimer: number | undefined;
    let closeTimer: number | undefined;
    const cancelOpen = () => { win.clearTimeout(openTimer); openTimer = undefined; hover = undefined; };
    const cancelClose = () => { win.clearTimeout(closeTimer); closeTimer = undefined; };
    const hideChild = () => {
      cancelOpen();
      cancelClose();
      sub?.remove();
      sub = undefined;
      parent?.setAttribute('aria-expanded', 'false');
      parent = undefined;
      origin = undefined;
    };
    const close = (restore: boolean) => {
      if (signal.aborted) return;
      controller.abort();
      hideChild();
      if (options.panel) {
        panel.hidden = true;
        delete panel.dataset.contextMenu;
      }
      else panel.remove();
      const opener = liveTrigger();
      if (!point) opener.setAttribute('aria-expanded', 'false');
      this.active = undefined;
      if (restore) {
        const focus = opener.isConnected && opener.tabIndex >= 0 ? opener : previous;
        if (focus?.isConnected) focus.focus({ preventScroll: true });
      }
    };
    this.active = { name, close };
    const inside = (el: Node) => panel.contains(el) || sub?.contains(el);
    const render = (next: readonly MenuItem[]) => {
      if (signal.aborted) return;
      const focused = navigated ? (doc.activeElement as HTMLElement | null)?.dataset?.contextAction : undefined;
      hideChild();
      items = next;
      panel.innerHTML = menuItemsHtml(items);
      const below = anchor.bottom + GAP;
      const above = anchor.top - GAP;
      const spaceBelow = win.innerHeight - below - PAD;
      const spaceAbove = above - PAD;
      if (!point) panel.style.maxHeight = Math.max(spaceBelow, spaceAbove, 0) + 'px';
      const rect = panel.getBoundingClientRect();
      const width = rect.width || 248;
      const height = rect.height || 16 + items.length * 36;
      const top = point?.y ?? (height <= spaceBelow || spaceBelow >= spaceAbove ? below : above - height);
      let left = clamp(point?.x ?? anchor.right - width, width, win.innerWidth);
      // 窄窗中间的点击若两侧恰好都放不下，先给较宽的一侧留出一列，避免子菜单遮住父行。
      const pair = 2 * width + GAP;
      if (point && pair <= win.innerWidth - 2 * PAD && items.some(item => item.children)
        && left < PAD + GAP + width && left + pair > win.innerWidth - PAD) {
        left = left + width / 2 > win.innerWidth / 2 ? PAD + GAP + width : win.innerWidth - PAD - pair;
      }
      applyFixedViewportCoords(panel, { left, top: clamp(top, height, win.innerHeight) });
      const buttons = rows(panel);
      (buttons.find(button => button.dataset.contextAction === focused) ?? buttons[0] ?? panel).focus({ preventScroll: true });
    };
    const openChild = (button: HTMLButtonElement, keyboard: boolean, at?: Point) => {
      const item = items.find(entry => entry.id === button.dataset.contextAction);
      if (!item?.children || !button.isConnected) return;
      if (parent !== button || !sub) {
        hideChild();
        parent = button;
        origin = at;
        button.setAttribute('aria-expanded', 'true');
        sub = doc.createElement('div');
        sub.className = 'desktop-context-menu';
        sub.dataset.contextSubmenu = item.id;
        sub.setAttribute('role', 'menu');
        sub.setAttribute('aria-label', item.label);
        sub.innerHTML = menuItemsHtml(item.children);
        this.root.append(sub);
        const main = panel.getBoundingClientRect();
        const row = button.getBoundingClientRect();
        const rect = sub.getBoundingClientRect();
        const width = rect.width || 248;
        const right = main.right + GAP;
        const left = main.left - GAP - width;
        const flip = right + width > win.innerWidth - PAD && main.left > win.innerWidth - main.right;
        sub.dataset.side = flip ? 'left' : 'right';
        applyFixedViewportCoords(sub, {
          left: clamp(flip ? left : right, width, win.innerWidth),
          top: clamp(row.top - PAD, rect.height, win.innerHeight),
        });
      }
      if (keyboard) rows(sub)[0]?.focus({ preventScroll: true });
    };
    const delayClose = () => {
      if (sub && closeTimer === undefined) closeTimer = win.setTimeout(hideChild, CLOSE_DELAY);
    };
    const onMove = (event: MouseEvent) => {
      const el = event.target as HTMLElement;
      if (sub?.contains(el)) { cancelOpen(); cancelClose(); return; }
      const button = panel.contains(el) ? el.closest?.<HTMLButtonElement>('button[aria-haspopup="menu"]') : null;
      const p = { x: event.clientX, y: event.clientY };
      if (parent && button === parent) {
        origin = p;
        cancelOpen(); cancelClose();
        return;
      }
      if (sub && origin) {
        const rect = sub.getBoundingClientRect();
        const x = sub.dataset.side === 'left' ? rect.right : rect.left;
        if (pointInSafeTriangle(p, origin, { x, y: rect.top }, { x, y: rect.bottom })) {
          cancelOpen(); cancelClose();
          return;
        }
      }
      if (button && !button.disabled) {
        hoverPoint = p;
        if (button === hover) return;
        cancelOpen(); cancelClose();
        hover = button;
        openTimer = win.setTimeout(() => openChild(button, false, hoverPoint), OPEN_DELAY);
      } else {
        cancelOpen(); delayClose();
      }
    };
    const activate = (button: HTMLButtonElement) => {
      if (button.disabled) return;
      if (button.hasAttribute('aria-haspopup')) { openChild(button, true); return; }
      const action = button.dataset.contextAction!;
      close(true);
      select(action, target);
    };
    doc.addEventListener('click', event => {
      const el = event.target as HTMLElement;
      if (!inside(el)) {
        if (point || !liveTrigger().contains(el)) close(false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const button = el.closest?.<HTMLButtonElement>('button[data-context-action]');
      if (button) activate(button);
    }, capture);
    doc.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Tab') { close(true); return; }
      if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Enter', 'Escape', ' '].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      navigated = true;
      cancelOpen(); cancelClose();
      const current = sub?.contains(doc.activeElement) ? sub : panel;
      const buttons = rows(current);
      const focused = doc.activeElement as HTMLButtonElement;
      if (event.key === 'Escape' || event.key === 'ArrowLeft') {
        if (sub) { parent?.focus({ preventScroll: true }); hideChild(); }
        else if (event.key === 'Escape') close(true);
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (current === panel) hideChild();
        const step = event.key === 'ArrowUp' ? -1 : 1;
        buttons[(buttons.indexOf(focused) + step + buttons.length) % buttons.length]?.focus();
      } else if (buttons.includes(focused)) {
        if (event.key === 'ArrowRight') openChild(focused, true);
        else activate(focused);
      }
    }, capture);
    doc.addEventListener('pointermove', onMove, capture);
    doc.addEventListener('pointerover', onMove, capture);
    panel.addEventListener('pointerleave', () => { cancelOpen(); delayClose(); }, { signal });
    const outside = (event: Event) => {
      const el = event.target as Node;
      if (!inside(el) && (point || !liveTrigger().contains(el))) close(false);
    };
    doc.addEventListener('pointerdown', outside, capture);
    doc.addEventListener('focusin', outside, capture);
    win.addEventListener('scroll', event => {
      if (event.target === panel) { hideChild(); return; }
      if (event.target !== sub) close(true);
    }, capture);
    win.addEventListener('resize', () => close(true), { signal });
    win.addEventListener('blur', () => close(true), { signal });
    render(items);
    return render;
  }
}
