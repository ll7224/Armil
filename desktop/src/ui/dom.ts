/**
 * 界面通用工具：HTML 转义、时间显示、短编号。
 * 界面用模板字符串拼 HTML，所有来自核心的文本（任务标题、方案正文、Issue 内容）都必须先经 esc 转义。
 */

/** 转义后再插入 HTML */
export function esc(text: unknown): string {
  return String(text ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** 工作项的短编号：取 UUID 前 6 位，像进程单上的呼号，便于口头指代 */
export function callsign(id: string): string {
  return id.slice(0, 6).toUpperCase();
}

/** 时刻：今天只显示时:分，其余显示月-日 时:分 */
export function clock(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const hm = at.toTimeString().slice(0, 5);
  return at.toDateString() === now.toDateString() ? hm : `${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${hm}`;
}

/** 距今多久：用于「等了多久」 */
export function since(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.round(hours / 24)} 天`;
}

/** 金额：美元，两位小数 */
export function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** token 数量：按千 / 百万缩写，如 12.3K、4.56M */
export function tokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

/** 长文本是否需要折叠 */
export function isLong(text: string, lines = 6): boolean {
  return text.length > 280 || text.split('\n').length > lines;
}

/**
 * 按新 HTML 就地更新 target 的内容，只改动有差异的节点；带 `data-patch-key` 的元素按键匹配，不会串到相邻行。
 * 整块重写 innerHTML 会丢焦点、滚动位置和未提交的文本，还会吞掉「改完输入框直接点按钮」的那次点击。
 */
export function patchHtml(target: Element, html: string): void {
  const next = target.cloneNode(false) as Element;
  next.innerHTML = html;
  const focused = target.ownerDocument.activeElement as HTMLElement | null;
  patchChildren(target, next);
  // 元素换位置时浏览器会让它失焦
  if (focused && target.contains(focused) && target.ownerDocument.activeElement !== focused) focused.focus({ preventScroll: true });
}

const patchKey = (node: Node): string | undefined => node.nodeType === 1 ? (node as HTMLElement).dataset?.patchKey : undefined;

function patchChildren(target: Element, next: Element): void {
  const keyed = new Map<string, ChildNode>();
  for (const child of target.childNodes) {
    const key = patchKey(child);
    if (key) keyed.set(key, child);
  }
  let cursor: ChildNode | null = target.firstChild;
  for (const node of [...next.childNodes]) {
    const key = patchKey(node);
    const match: ChildNode | null | undefined = key ? keyed.get(key) : cursor && !patchKey(cursor) && cursor.nodeName === node.nodeName ? cursor : undefined;
    if (!match) { target.insertBefore(node, cursor); continue; }
    if (key) keyed.delete(key);
    if (match === cursor) cursor = cursor.nextSibling;
    else target.insertBefore(match, cursor);
    if (match.nodeType === 1) patchElement(match as Element, node as Element);
    else if (match.nodeValue !== node.nodeValue) match.nodeValue = node.nodeValue;
  }
  while (cursor) {
    const after: ChildNode | null = cursor.nextSibling;
    cursor.remove();
    cursor = after;
  }
}

function patchElement(old: Element, node: Element): void {
  for (const { name } of [...old.attributes]) if (!node.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of [...node.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  patchChildren(old, node);
  // 用户改过的控件不再跟随属性，要单独写回；正在输入的数字框与可编辑的多行文本保留用户内容
  const focused = old.ownerDocument.activeElement === old;
  if (old.matches('select, textarea[readonly]') || (old.matches('input') && !focused)) {
    const field = old as HTMLInputElement;
    const { value } = node as HTMLInputElement;
    if (field.value !== value) field.value = value;
  }
}
