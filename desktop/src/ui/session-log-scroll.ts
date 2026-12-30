/**
 * 会话日志（`[data-session-log]`）的滚动保持。
 *
 * - 跟随最新（`follow`）：进入会话、点「回到底部」、发送消息，或用户自己滚回底部时打开；
 *   之后内容增长（流式输出、图片加载、字体换上、输入框长高）都贴住底部。
 * - 用户一往上看（滚轮向上、↑ / PageUp / Home、拖动滚动条往上）就立即关闭跟随，
 *   之后的输出不会把视图拽回底部。
 * - 不跟随时，每次内容变化前记下视口顶边处的元素，变化后把它放回原来离顶边的位置：
 *   上方插入更早的轮次、上方内容重绘、图片加载完都不会让正在读的内容跳动。
 *   位置没变就不写 `scrollTop`，避免打断 WebKit 正在进行的惯性滚动。
 *
 * 浏览器自带的滚动锚定由样式关掉（`.session-log { overflow-anchor: none }`），两套同时调整会叠加。
 */

/** 离底部不超过这么多像素就算在底部：用户滚回这里即恢复跟随，内容收缩被浏览器钳回底部时也保持跟随 */
export const FOLLOW_SNAP_PX = 24;
/** 「往上看」的意图保留多久：这段时间内的向上滚动一律算用户的，哪怕还没离开底部余量 */
const UP_INTENT_MS = 600;
/** 锚点最多往下钻几层（轮次 → 结论 → Markdown → 段落 → …） */
const MAX_ANCHOR_DEPTH = 6;

/** 视口顶边处的锚点 */
interface LogAnchor {
  /** 从日志的直接子元素一路往下，到压在视口顶边上最深的那个元素 */
  path: HTMLElement[];
  /** 路径上每个元素的上沿离视口顶边的距离（px，可为负） */
  tops: number[];
  /** 顶层元素的稳定标识；顶层元素被整体重绘（换了新节点）时按它找回同一轮 */
  key?: string;
}

/** 日志直接子元素的稳定标识：同一轮、同一处系统提示或协作卡片重绘后仍是同一个值 */
function anchorKey(el: HTMLElement): string | undefined {
  const { dataset } = el;
  if (dataset.round !== undefined) return `round:${dataset.round}`;
  if (dataset.systemSlot !== undefined) return `system:${dataset.systemSlot}`;
  if (dataset.delegationsSlot !== undefined) return `delegations:${dataset.delegationsSlot}`;
  if (dataset.handoffDivider !== undefined) return `handoff:${dataset.handoffDivider}`;
  if (el.hasAttribute('data-session-queued')) return 'queued';
  return undefined;
}

export class SessionLogScroll {
  /** 是否跟随最新输出（贴底） */
  follow = true;
  /** 上一次看到的 scrollTop，用来判断这次滚动的方向 */
  private lastTop: number;
  /** 截止到这个时刻（ms）之前的向上滚动都算用户的意图 */
  private upIntentUntil = 0;
  /** 不跟随时记下的锚点；跟随时为空 */
  private anchor?: LogAnchor;
  /** 紧接着的那次重绘由用户在日志里的点击 / 按键引起：保持被操作的内容不动，而不是贴底 */
  private userAction = false;
  private readonly resizeObserver?: ResizeObserver;

  /**
   * @param log 会话日志的滚动容器
   * @param now 取当前时刻（测试可注入）
   */
  constructor(readonly log: HTMLElement, private readonly now: () => number = () => Date.now(), private readonly roundsRoot = log) {
    this.lastTop = log.scrollTop;
    // 日志自身尺寸变化（窗口缩放、输入框长高、工作台分屏拖动）时同样要贴底或保持锚点
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => this.afterChange());
      this.resizeObserver.observe(log);
    }
  }

  dispose(): void {
    this.resizeObserver?.disconnect();
    this.anchor = undefined;
  }

  /** 离底部还有多少像素 */
  distanceToBottom(): number {
    return this.log.scrollHeight - this.log.clientHeight - this.log.scrollTop;
  }

  /**
   * 进入会话、点「回到底部」、发送消息：打开跟随并滚到底部。
   * @param smooth 平滑滚动（只用于「回到底部」按钮；流式输出中途到达时会直接贴底）
   */
  stickToBottom(smooth = false): void {
    this.follow = true;
    this.anchor = undefined;
    this.upIntentUntil = 0;
    this.userAction = false;
    if (smooth && typeof this.log.scrollTo === 'function') {
      this.log.scrollTo({ top: this.log.scrollHeight, behavior: 'smooth' });
      return;
    }
    this.pin();
  }

  /** 滚轮向上、↑ / PageUp / Home：用户要往上看，立即停止跟随（不等滚动事件，避免下一帧输出把视图拽回去） */
  noteUpIntent(): void {
    // 已在顶部（或内容不满一屏）时往上滚什么也不会发生，不能因此丢掉跟随
    if (this.log.scrollTop <= 0) return;
    this.follow = false;
    this.upIntentUntil = this.now() + UP_INTENT_MS;
  }

  /** 大纲跳转先取消贴底；平滑滚动开始前可能已经有一次输出抵达。 */
  leaveBottom(): void {
    this.follow = false;
    this.upIntentUntil = this.now() + UP_INTENT_MS;
    this.anchor = undefined;
  }

  /** 用户在日志里点击或按键：同一任务里紧接着的重绘按用户操作处理，任务结束即失效 */
  noteUserAction(): void {
    this.userAction = true;
    queueMicrotask(() => { this.userAction = false; });
  }

  /** 滚动事件（在事件里同步调用）：往上滚就停止跟随，回到底部附近就恢复跟随；不跟随时记下新的锚点 */
  onScroll(): void {
    const top = this.log.scrollTop;
    const movedUp = top < this.lastTop - 1;
    this.lastTop = top;
    const distance = this.distanceToBottom();
    if (movedUp && (this.now() < this.upIntentUntil || distance > FOLLOW_SNAP_PX)) this.follow = false;
    else if (distance <= FOLLOW_SNAP_PX) this.follow = true;
    this.anchor = this.follow ? undefined : this.captureAnchor();
  }

  /** 用户展开 / 收起了日志里的内容：不自动滚动，按展开后的实际位置决定是否继续跟随 */
  onUserLayoutChange(): void {
    this.follow = this.distanceToBottom() <= FOLLOW_SNAP_PX;
    this.lastTop = this.log.scrollTop;
    this.anchor = this.follow ? undefined : this.captureAnchor();
  }

  /** 日志即将重绘：不跟随（或由用户操作引起）时记下视口顶边处的锚点 */
  beforeChange(): void {
    if (!this.rendered()) return;
    if (!this.follow || this.userAction) this.anchor = this.captureAnchor();
  }

  /** 日志已重绘、图片加载完或日志尺寸变化：跟随时贴底，否则把锚点放回原位 */
  afterChange(): void {
    // 日志暂时不显示（会话区被隐藏、离屏缓存中）：保留原来的锚点，等重新显示时尺寸变化再恢复
    if (!this.rendered()) return;
    if (this.userAction) {
      this.userAction = false;
      this.restoreAnchor();
      this.follow = this.distanceToBottom() <= FOLLOW_SNAP_PX;
    } else if (this.follow) {
      this.pin();
    } else {
      this.restoreAnchor();
    }
    this.lastTop = this.log.scrollTop;
    this.anchor = this.follow ? undefined : this.captureAnchor();
  }

  /** 日志正在显示（有布局）：隐藏或脱离文档时所有元素位置都是 0，量出来的锚点没有意义 */
  private rendered(): boolean {
    return this.log.isConnected && this.log.clientHeight > 0;
  }

  /** 滚到底部；已经在底部就不写，免得打断正在进行的滚动 */
  private pin(): void {
    if (this.distanceToBottom() > 1) this.log.scrollTop = this.log.scrollHeight;
    this.lastTop = this.log.scrollTop;
  }

  /** 从日志的直接子元素往下找压在视口顶边上的元素，记下路径与各自离顶边的距离 */
  private captureAnchor(): LogAnchor | undefined {
    const line = this.log.getBoundingClientRect().top;
    const path: HTMLElement[] = [];
    const tops: number[] = [];
    let parent: Element = this.roundsRoot;
    for (let depth = 0; depth < MAX_ANCHOR_DEPTH; depth++) {
      let hit: HTMLElement | undefined;
      let hitTop = 0;
      for (const child of parent.children) {
        const el = child as HTMLElement;
        // 「加载更早轮次」按钮始终在最上面，更早的轮次插在它下面：锚在它上会让刚读的内容被顶下去
        if (depth === 0 && el.hasAttribute('data-session-load-older')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (rect.bottom > line) { hit = el; hitTop = rect.top; break; }
      }
      if (!hit) break;
      path.push(hit);
      tops.push(hitTop - line);
      // 整个元素都在顶边下方：以它的上沿为锚，不必再往里找
      if (hitTop >= line) break;
      parent = hit;
    }
    if (!path.length) return undefined;
    return { path, tops, key: anchorKey(path[0]) };
  }

  /** 把锚点放回记录时离视口顶边的距离：优先用仍在日志里的最深一层，顶层被重绘时按标识找回 */
  private restoreAnchor(): void {
    const anchor = this.anchor;
    if (!anchor) return;
    const line = this.log.getBoundingClientRect().top;
    let delta: number | undefined;
    for (let i = anchor.path.length - 1; i >= 0; i--) {
      const el = anchor.path[i];
      if (!this.log.contains(el)) continue;
      delta = el.getBoundingClientRect().top - line - anchor.tops[i];
      break;
    }
    if (delta === undefined && anchor.key) {
      for (const child of this.roundsRoot.children) {
        const el = child as HTMLElement;
        if (anchorKey(el) !== anchor.key) continue;
        delta = el.getBoundingClientRect().top - line - anchor.tops[0];
        break;
      }
    }
    if (delta !== undefined && Math.abs(delta) >= 1) this.log.scrollTop += delta;
  }
}
