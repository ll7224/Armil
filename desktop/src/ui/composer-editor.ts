/**
 * 驾驶舱行内富文本命令输入框控制器（contenteditable + 隐藏 <textarea> 表单镜像）。
 * 命中的 Skill 在输入框内渲染为带通用小图标的高亮行内节点，无删除按钮，可直接通过 Backspace / Delete 键像普通文字一样删除。
 */
import type { SlashSkillItem } from '../cockpit.js';
import { segmentTextWithSkills } from '../slash.js';

export const COMPOSER_SKILL_ICON = '<svg class="composer-skill-icon" viewBox="0 0 18 18" width="13" height="13" fill="none" aria-hidden="true"><path d="m9 2.4 1.8 4.1 4.4.5-3.3 3 1 4.4L9 12.1 5.1 14.4l1-4.4-3.3-3 4.4-.5L9 2.4Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
export const COMPOSER_QUOTE_ICON = '<svg class="composer-quote-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/></svg>';

const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const RIGHT_BOUNDARY_CHAR_RE = /^[\s，。！？、,;；:：)]$/;
const MAX_UNDO_ENTRIES = 100;
const UNDO_COALESCE_MS = 500;

interface UndoEntry {
  value: string;
  start: number;
  end: number;
  at: number;
}

interface EditorUndoState {
  stack: UndoEntry[];
  index: number;
}

const undoStates = new WeakMap<HTMLElement, EditorUndoState>();
const IME_COMPOSITION_END_GUARD_MS = 20;
const lastCompositionEndAt = new WeakMap<EventTarget, number>();
const consumedImeEvents = new WeakSet<KeyboardEvent>();
const postCompositionGhostEnters = new WeakSet<KeyboardEvent>();

function nowTimestamp(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** 将 DOM 事件 target 归一化为 Element（兼容 Text 节点派发的事件，避免 closest/matches 抛错或守卫失配） */
export function eventTargetElement(target: EventTarget | null | undefined): Element | null {
  if (!target || typeof target !== 'object') return null;
  const node = target as Node;
  if (node.nodeType === 1) return target as Element;
  if (node.nodeType === 3) return node.parentElement ?? null;
  return null;
}

/** 记录编辑区刚结束一次输入法组字，用于兜底拦截极端第三方 IME 在 compositionend 后同帧发出的伴随 Enter */
export function markComposerCompositionEnd(target: EventTarget | null | undefined, now = nowTimestamp()): void {
  if (target) lastCompositionEndAt.set(target, now);
}

/**
 * 判定键盘事件是否处于输入法（IME）组字/上屏周期内：
 * - 标准：`event.isComposing` 或 `event.key === 'Process'`；
 * - macOS Safari / WKWebView：`compositionend` 后 0～1ms 补发的伴随 `keydown` 会携带 `keyCode === 229` 且 `isComposing === false`；
 * - 极端第三方 IME 兜底：若刚在 ≤ 20ms 内完成 `compositionend` 且尚未消费伴随 `keydown`，拦截该次伴随 `Enter`。
 */
export function isImeKeyEvent(
  event: KeyboardEvent,
  options?: { target?: EventTarget | null; now?: number },
): boolean {
  if (consumedImeEvents.has(event)) return true;
  const target = options?.target ?? eventTargetElement(event.target) ?? event.target;
  if (event.isComposing || event.key === 'Process' || event.keyCode === 229) {
    consumedImeEvents.add(event);
    // 消费掉紧随 compositionend 的伴随 229 事件后清除时间戳，避免干扰后续极快普通按键（含 rollover）
    if (target && (event.keyCode === 229 || event.key === 'Process')) {
      lastCompositionEndAt.delete(target);
    }
    return true;
  }
  if (target && event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
    const endedAt = lastCompositionEndAt.get(target);
    if (endedAt !== undefined) {
      const now = options?.now ?? nowTimestamp();
      lastCompositionEndAt.delete(target);
      if (now >= endedAt && now - endedAt <= IME_COMPOSITION_END_GUARD_MS) {
        consumedImeEvents.add(event);
        postCompositionGhostEnters.add(event);
        return true;
      }
    }
  }
  return false;
}

/**
 * 与 `isImeKeyEvent` 一致，并在命中「compositionend 后泄漏的 keyCode=13 伴随 Enter」时
 * 立即调用 `event.preventDefault()`，同时阻断业务动作与浏览器默认的表单提交 / insertParagraph 换行。
 */
export function consumeImeKeyEvent(
  event: KeyboardEvent,
  options?: { target?: EventTarget | null; now?: number },
): boolean {
  if (!isImeKeyEvent(event, options)) return false;
  if (postCompositionGhostEnters.has(event)) event.preventDefault();
  return true;
}

export interface ComposerSelection {
  start: number;
  end: number;
}

export interface ComposerEditHooks {
  getSkills(): readonly SlashSkillItem[];
  onChange(value: string, options?: { allowTokenSpacing?: boolean; forceAll?: boolean }): void;
  onSubmit?: () => void;
}

function normalizeText(text: string): string {
  return text.replace(/\u00A0/g, ' ').replace(/\r\n?/g, '\n');
}

export function isSkillTokenElement(node: Node | null | undefined): node is HTMLSpanElement {
  return Boolean(node && node.nodeType === 1 && (node as HTMLElement).hasAttribute('data-composer-skill'));
}

export function isQuoteTokenElement(node: Node | null | undefined): node is HTMLSpanElement {
  return Boolean(node && node.nodeType === 1 && (node as HTMLElement).hasAttribute('data-composer-quote'));
}

function isInlineTokenElement(node: Node | null | undefined): node is HTMLSpanElement {
  return isSkillTokenElement(node) || isQuoteTokenElement(node);
}

function isInlineTokenEl(el: HTMLElement): boolean {
  return el.hasAttribute('data-composer-skill') || el.hasAttribute('data-composer-quote');
}

function isTextNode(node: Node | null | undefined): node is Text {
  return Boolean(node && node.nodeType === 3);
}

function isSentinelBr(node: Node | null | undefined): node is HTMLBRElement {
  return Boolean(node && node.nodeType === 1 && (node as HTMLElement).tagName === 'BR' && (node as HTMLElement).hasAttribute('data-composer-sentinel'));
}

function hasMeaningfulContent(node: Node): boolean {
  if (isSentinelBr(node)) return false;
  if (node.nodeType === 3) return (node.nodeValue ?? '').length > 0;
  return node.nodeType === 1;
}

/**
 * 识别 WebKit / 浏览器在删除最后字符或取消输入法组字后自动残留于编辑区根节点的裸占位 `<br>`（无 data-composer-sentinel）：
 * - 空编辑区里唯一一个 `<br>`（如 `editor.innerHTML === '<br>'`）；
 * - 紧接在行内原子胶囊（`contenteditable="false"`）之后的唯一尾随 `<br>`。
 * 严格限定 `parent === editor`，避免误吞嵌套行内元素（如 `A<span><br></span>B`）中的合法换行。
 */
function isTrailingPlaceholderBr(br: HTMLElement, parent: Node | null | undefined, editor: HTMLElement): boolean {
  if (br.tagName !== 'BR' || isSentinelBr(br) || !parent || parent !== editor) return false;
  for (let next = br.nextSibling; next; next = next.nextSibling) {
    if (hasMeaningfulContent(next)) return false;
  }
  let prevMeaningful: Node | null = null;
  for (let prev = br.previousSibling; prev; prev = prev.previousSibling) {
    if (hasMeaningfulContent(prev)) {
      prevMeaningful = prev;
      break;
    }
  }
  return !prevMeaningful || isInlineTokenElement(prevMeaningful);
}

function tokenRawText(tokenEl: HTMLElement): string {
  return tokenEl.dataset.rawToken || (tokenEl.dataset.composerQuote ? `@${tokenEl.dataset.composerQuote}` : `/${tokenEl.dataset.composerSkill ?? ''}`);
}

function tokenTitle(skill: SlashSkillItem): string {
  const desc = (skill.shortDescription || skill.description || '').trim();
  return desc ? `/${skill.name} — ${desc}` : `/${skill.name}`;
}

export function createSkillTokenElement(doc: Document, skill: SlashSkillItem): HTMLSpanElement {
  const el = doc.createElement('span');
  el.className = 'composer-skill-token';
  el.contentEditable = 'false';
  el.setAttribute('spellcheck', 'false');
  el.dataset.composerSkill = skill.name;
  el.dataset.rawToken = `/${skill.name}`;
  el.dataset.skillId = skill.id;
  el.title = tokenTitle(skill);
  el.innerHTML = `<span class="composer-skill-icon-wrap" aria-hidden="true">${COMPOSER_SKILL_ICON}</span><span class="composer-skill-label"></span>`;
  el.querySelector<HTMLElement>('.composer-skill-label')!.textContent = skill.name;
  return el;
}

export function createQuoteTokenElement(doc: Document, quoteBody: string): HTMLSpanElement {
  const el = doc.createElement('span');
  el.className = 'composer-quote-token';
  el.contentEditable = 'false';
  el.setAttribute('spellcheck', 'false');
  el.dataset.composerQuote = quoteBody;
  el.dataset.rawToken = `@${quoteBody}`;
  el.title = `@${quoteBody}`;
  el.innerHTML = `<span class="composer-quote-icon-wrap" aria-hidden="true">${COMPOSER_QUOTE_ICON}</span><span class="composer-quote-label"></span>`;
  el.querySelector<HTMLElement>('.composer-quote-label')!.textContent = quoteBody;
  return el;
}

type QuoteSegment = { kind: 'text'; text: string } | { kind: 'quote'; quoteBody: string };
const FILE_QUOTE_RE = /@([^\s:@,，。！？；;：()\[\]{}]+:L\d+(?:-L\d+)?)/g;
const QUOTE_LEFT_OK_RE = /[\s(（【\[「]/;
const QUOTE_RIGHT_OK_RE = /[\s，。！？、,;；:：)\]}]/;
const SKILL_CANDIDATE_RE = /(?:^|[\s(（【\[「])\//;

function segmentTextWithQuotes(text: string, activeCursor?: number, leadingBoundary = true): QuoteSegment[] {
  if (!text.includes('@') || !text.includes(':L')) return [{ kind: 'text', text }];
  const out: QuoteSegment[] = [];
  let cursor = 0;
  FILE_QUOTE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_QUOTE_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const leftOk = start === 0 ? leadingBoundary : QUOTE_LEFT_OK_RE.test(text[start - 1]);
    const rightOk = end === text.length || QUOTE_RIGHT_OK_RE.test(text[end]);
    const insideCursor = activeCursor !== undefined && activeCursor >= start && activeCursor <= end;
    if (!leftOk || !rightOk || insideCursor) continue;
    if (start > cursor) out.push({ kind: 'text', text: text.slice(cursor, start) });
    out.push({ kind: 'quote', quoteBody: match[1] });
    cursor = end;
  }
  if (!out.length) return [{ kind: 'text', text }];
  if (cursor < text.length) out.push({ kind: 'text', text: text.slice(cursor) });
  return out;
}

export function composerMirrorTextarea(editor: HTMLElement): HTMLTextAreaElement | null {
  return editor.parentElement?.querySelector<HTMLTextAreaElement>('textarea.composer-value-mirror')
    ?? editor.closest('.cockpit-composer')?.querySelector<HTMLTextAreaElement>('textarea.composer-value-mirror')
    ?? null;
}

export function editorMaxLength(editor: HTMLElement): number {
  const raw = Number(editor.dataset.maxlength ?? composerMirrorTextarea(editor)?.maxLength ?? 0);
  return Number.isFinite(raw) && raw > 0 ? raw : Infinity;
}

export function isComposerDisabled(editor: HTMLElement): boolean {
  return editor.getAttribute('aria-disabled') === 'true' || editor.contentEditable === 'false';
}

export function syncComposerDisabled(editor: HTMLElement, disabled: boolean): void {
  editor.contentEditable = disabled ? 'false' : 'true';
  editor.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  editor.classList.toggle('is-disabled', disabled);
  const mirror = composerMirrorTextarea(editor);
  if (mirror) mirror.disabled = disabled;
}

export function syncComposerEmpty(editor: HTMLElement, value?: string): void {
  const text = value ?? readComposerValue(editor);
  editor.dataset.empty = text.length === 0 ? 'true' : 'false';
}

export function syncMirrorTextarea(editor: HTMLElement, value?: string): HTMLTextAreaElement | null {
  const text = value ?? readComposerValue(editor);
  syncComposerEmpty(editor, text);
  const mirror = composerMirrorTextarea(editor);
  if (mirror && mirror.value !== text) mirror.value = text;
  return mirror;
}

function serializeNode(node: Node, out: { text: string }, isFirstChild: boolean, editor: HTMLElement): void {
  if (node.nodeType === 3) {
    out.text += normalizeText(node.nodeValue ?? '');
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  if (isInlineTokenEl(el)) {
    out.text += tokenRawText(el);
    return;
  }
  if (el.tagName === 'BR') {
    if (!isSentinelBr(el) && !isTrailingPlaceholderBr(el, node.parentNode, editor)) out.text += '\n';
    return;
  }
  if (BLOCK_TAGS.has(el.tagName)) {
    if (!isFirstChild && out.text.length > 0 && !out.text.endsWith('\n')) {
      out.text += '\n';
    }
    const children = [...el.childNodes];
    // 浏览器在空 <div><br></div> 里塞的占位 <br> 只代表这一空行本身，不额外加第二个换行
    if (children.length === 1 && children[0].nodeType === 1 && (children[0] as HTMLElement).tagName === 'BR') {
      if (isFirstChild && out.text.length === 0) out.text += '\n';
      return;
    }
    children.forEach((child, idx) => serializeNode(child, out, idx === 0, editor));
    return;
  }
  [...el.childNodes].forEach((child, idx) => serializeNode(child, out, isFirstChild && idx === 0, editor));
}

/** 读取编辑区当前的纯文本值（行内技能节点序列化为 `/skill-name`） */
export function readComposerValue(editor: HTMLElement): string {
  const first = editor.firstChild;
  if (!first) return '';
  if (first === editor.lastChild) {
    if (first.nodeType === 3) {
      const raw = first.nodeValue ?? '';
      return raw.includes('\u00A0') || raw.includes('\r') ? normalizeText(raw) : raw;
    }
    if (first.nodeType === 1 && isInlineTokenEl(first as HTMLElement)) {
      return tokenRawText(first as HTMLElement);
    }
  }
  const out = { text: '' };
  let idx = 0;
  for (let child: ChildNode | null = first; child; child = child.nextSibling, idx++) {
    serializeNode(child, out, idx === 0, editor);
  }
  return out.text;
}

/**
 * 提交消息时的纯文本序列化：若用户手动删掉了行内技能节点旁的空格导致紧贴普通文字，
 * 提交时自动补齐边界空格，确保 Claude / Codex / agy 及回放徽标都能准确识别该 Skill。
 */
export function serializeComposerForSubmit(editor: HTMLElement): string {
  let out = '';
  const walk = (parent: Node) => {
    const children = [...parent.childNodes];
    children.forEach((node, idx) => {
      if (node.nodeType === 3) {
        const piece = normalizeText(node.nodeValue ?? '');
        if (piece && out.length > 0) {
          const prev = children[idx - 1];
          if (isInlineTokenElement(prev) && !RIGHT_BOUNDARY_CHAR_RE.test(piece[0])) {
            out += ' ';
          }
        }
        out += piece;
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as HTMLElement;
      if (isInlineTokenEl(el)) {
        if (out.length > 0 && !/\s$/.test(out)) out += ' ';
        out += tokenRawText(el);
        return;
      }
      if (el.tagName === 'BR') {
        if (!isSentinelBr(el) && !isTrailingPlaceholderBr(el, parent, editor)) out += '\n';
        return;
      }
      if (BLOCK_TAGS.has(el.tagName)) {
        if (idx > 0 && out.length > 0 && !out.endsWith('\n')) out += '\n';
        const inner = [...el.childNodes];
        if (inner.length === 1 && inner[0].nodeType === 1 && (inner[0] as HTMLElement).tagName === 'BR') {
          if (idx === 0 && out.length === 0) out += '\n';
          return;
        }
        walk(el);
        return;
      }
      walk(el);
    });
  };
  walk(editor);
  return out;
}

function nodeSerializedLength(node: Node, isFirstChild: boolean, editor: HTMLElement): number {
  const out = { text: '' };
  serializeNode(node, out, isFirstChild, editor);
  return out.text.length;
}

function domPointToOffset(editor: HTMLElement, targetNode: Node, targetOffset: number): number | null {
  if (!editor.contains(targetNode) && targetNode !== editor) return null;

  // 若选区意外落在行内节点内部，按左右吸附到该节点边界
  const insideToken = targetNode.nodeType === 1
    ? (targetNode as HTMLElement).closest<HTMLElement>('[data-composer-skill], [data-composer-quote]')
    : targetNode.parentElement?.closest<HTMLElement>('[data-composer-skill], [data-composer-quote]');
  if (insideToken && editor.contains(insideToken)) {
    const parent = insideToken.parentNode;
    if (parent) {
      const idx = [...parent.childNodes].indexOf(insideToken);
      return domPointToOffset(editor, parent, targetOffset === 0 ? idx : idx + 1);
    }
  }

  let offset = 0;
  let found = false;

  const walk = (node: Node, isFirstChild: boolean): void => {
    if (found) return;
    if (node === targetNode) {
      if (node.nodeType === 3) {
        const raw = (node.nodeValue ?? '').slice(0, targetOffset);
        offset += normalizeText(raw).length;
        found = true;
        return;
      }
      const children = [...node.childNodes];
      const limit = Math.min(targetOffset, children.length);
      for (let i = 0; i < limit; i++) {
        offset += nodeSerializedLength(children[i], i === 0, editor);
      }
      found = true;
      return;
    }
    if (node.nodeType === 3) {
      offset += normalizeText(node.nodeValue ?? '').length;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    if (isInlineTokenEl(el)) {
      offset += tokenRawText(el).length;
      return;
    }
    if (el.tagName === 'BR') {
      if (!isSentinelBr(el) && !isTrailingPlaceholderBr(el, node.parentNode, editor)) offset += 1;
      return;
    }
    if (BLOCK_TAGS.has(el.tagName)) {
      if (!isFirstChild && offset > 0) offset += 1;
      const children = [...el.childNodes];
      if (children.length === 1 && children[0].nodeType === 1 && (children[0] as HTMLElement).tagName === 'BR') {
        if (isFirstChild && offset === 0) offset += 1;
        return;
      }
      children.forEach((child, idx) => walk(child, idx === 0));
      return;
    }
    [...el.childNodes].forEach((child, idx) => walk(child, isFirstChild && idx === 0));
  };

  walk(editor, true);
  return found ? offset : null;
}

export function getComposerSelection(editor: HTMLElement): ComposerSelection {
  const sel = editor.ownerDocument.defaultView?.getSelection?.();
  const first = editor.firstChild;
  // 单一纯文本节点快路径：直接读取 Range 偏移，零 DOM 递归与数组分配
  if (first && first === editor.lastChild && first.nodeType === 3) {
    const raw = (first as Text).data;
    if (!raw.includes('\r')) {
      if (!sel || sel.rangeCount === 0) return { start: raw.length, end: raw.length };
      const range = sel.getRangeAt(0);
      if (range.startContainer === first && range.endContainer === first) {
        const s = Math.min(range.startOffset, raw.length);
        const e = Math.min(range.endOffset, raw.length);
        return { start: Math.min(s, e), end: Math.max(s, e) };
      }
      if (range.startContainer === editor && range.endContainer === editor) {
        const s = range.startOffset === 0 ? 0 : raw.length;
        const e = range.endOffset === 0 ? 0 : raw.length;
        return { start: Math.min(s, e), end: Math.max(s, e) };
      }
    }
  }
  const total = readComposerValue(editor).length;
  if (!sel || sel.rangeCount === 0) return { start: total, end: total };
  const range = sel.getRangeAt(0);
  const start = domPointToOffset(editor, range.startContainer, range.startOffset);
  const end = domPointToOffset(editor, range.endContainer, range.endOffset);
  if (start === null || end === null) return { start: total, end: total };
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function offsetToDomPoint(editor: HTMLElement, target: number): { node: Node; offset: number } {
  const children = [...editor.childNodes];
  let pos = 0;

  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (isSentinelBr(child)) {
      if (i > 0 && children[i - 1].nodeType === 3) {
        const prev = children[i - 1] as Text;
        return { node: prev, offset: prev.data.length };
      }
      return { node: editor, offset: i };
    }
    if (child.nodeType === 3) {
      const len = (child as Text).data.length;
      if (target <= pos + len) {
        return { node: child, offset: Math.max(0, target - pos) };
      }
      pos += len;
      continue;
    }
    if (isInlineTokenElement(child)) {
      const len = tokenRawText(child).length;
      if (target <= pos) {
        if (i > 0 && children[i - 1].nodeType === 3) {
          const prev = children[i - 1] as Text;
          return { node: prev, offset: prev.data.length };
        }
        return { node: editor, offset: i };
      }
      if (target <= pos + len) {
        const next = children[i + 1];
        if (next && next.nodeType === 3) return { node: next, offset: 0 };
        return { node: editor, offset: i + 1 };
      }
      pos += len;
      continue;
    }
    if (child.nodeType === 1 && (child as HTMLElement).tagName === 'BR') {
      if (isTrailingPlaceholderBr(child as HTMLElement, editor, editor)) {
        if (i > 0 && children[i - 1].nodeType === 3) {
          const prev = children[i - 1] as Text;
          return { node: prev, offset: prev.data.length };
        }
        return { node: editor, offset: i };
      }
      if (target <= pos) return { node: editor, offset: i };
      pos += 1;
      if (target === pos) {
        const next = children[i + 1];
        if (next && next.nodeType === 3) return { node: next, offset: 0 };
        return { node: editor, offset: i + 1 };
      }
      continue;
    }
  }

  const last = children.at(-1);
  if (last && isSentinelBr(last)) {
    const prev = children.at(-2);
    if (prev && prev.nodeType === 3) return { node: prev, offset: (prev as Text).data.length };
    return { node: editor, offset: Math.max(0, children.length - 1) };
  }
  if (last && last.nodeType === 3) return { node: last, offset: (last as Text).data.length };
  return { node: editor, offset: children.length };
}

export function setComposerSelection(editor: HTMLElement, start: number, end = start): void {
  const doc = editor.ownerDocument;
  const sel = doc.defaultView?.getSelection?.();
  if (!sel) return;
  const total = readComposerValue(editor).length;
  const safeStart = Math.max(0, Math.min(start, total));
  const safeEnd = Math.max(safeStart, Math.min(end, total));
  const p1 = offsetToDomPoint(editor, safeStart);
  const p2 = safeEnd === safeStart ? p1 : offsetToDomPoint(editor, safeEnd);
  try {
    const range = doc.createRange();
    range.setStart(p1.node, p1.offset);
    range.setEnd(p2.node, p2.offset);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch { /* ignore detached or jsdom range edge cases */ }
}

function isSelectionInside(editor: HTMLElement): boolean {
  const sel = editor.ownerDocument.defaultView?.getSelection?.();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  return (editor.contains(range.startContainer) || range.startContainer === editor)
    && (editor.contains(range.endContainer) || range.endContainer === editor);
}

function ensureSentinelBr(editor: HTMLElement, knownValue?: string): boolean {
  let changed = false;
  const value = knownValue ?? readComposerValue(editor);
  const needsSentinel = value.endsWith('\n');
  if (!needsSentinel && !editor.querySelector('br[data-composer-sentinel]')) return false;
  const existingSentinels = [...editor.querySelectorAll('br[data-composer-sentinel]')];
  if (needsSentinel) {
    for (let i = 0; i < existingSentinels.length - 1; i++) {
      existingSentinels[i].remove();
      changed = true;
    }
    const last = editor.lastChild;
    if (!isSentinelBr(last)) {
      const sentinel = existingSentinels.at(-1) ?? editor.ownerDocument.createElement('br');
      sentinel.setAttribute('data-composer-sentinel', 'true');
      editor.appendChild(sentinel);
      changed = true;
    }
  } else if (existingSentinels.length) {
    for (const br of existingSentinels) br.remove();
    changed = true;
  }
  return changed;
}

/** 将浏览器可能插入的 <div>/<p>/<br>/非技能 <span> 扁平化为纯 Text + 行内技能节点 */
function flattenUnexpectedNodes(editor: HTMLElement): boolean {
  let changed = false;
  const doc = editor.ownerDocument;
  const flat: Array<Text | HTMLSpanElement> = [];

  const pushText = (chunk: string) => {
    const clean = normalizeText(chunk);
    if (!clean) return;
    const prev = flat.at(-1);
    if (isTextNode(prev)) {
      prev.data += clean;
    } else {
      flat.push(doc.createTextNode(clean));
    }
  };

  let needsRebuild = false;
  for (const child of editor.childNodes) {
    if (isSentinelBr(child)) continue;
    if (child.nodeType === 3) {
      if ((child as Text).data.includes('\r')) needsRebuild = true;
      continue;
    }
    if (isInlineTokenElement(child)) continue;
    needsRebuild = true;
    break;
  }
  // 检查是否存在连续相邻 Text 节点
  if (!needsRebuild) {
    let prevWasText = false;
    for (const child of editor.childNodes) {
      if (isSentinelBr(child)) continue;
      const isText = child.nodeType === 3;
      if (isText && prevWasText) { needsRebuild = true; break; }
      if (isText && (child as Text).data.length === 0) { needsRebuild = true; break; }
      prevWasText = isText;
    }
  }
  if (!needsRebuild) return false;

  const collect = (parent: Node, isRoot: boolean) => {
    const children = [...parent.childNodes];
    children.forEach((child, idx) => {
      if (isSentinelBr(child)) return;
      if (child.nodeType === 3) {
        pushText(child.nodeValue ?? '');
        return;
      }
      if (child.nodeType !== 1) return;
      const el = child as HTMLElement;
      if (isInlineTokenEl(el)) {
        flat.push(el as HTMLSpanElement);
        return;
      }
      if (el.tagName === 'BR') {
        if (!isRoot || !isTrailingPlaceholderBr(el, parent, editor)) pushText('\n');
        return;
      }
      if (BLOCK_TAGS.has(el.tagName)) {
        const lastFlat = flat.at(-1);
        const alreadyNewline = isTextNode(lastFlat) && lastFlat.data.endsWith('\n');
        if ((idx > 0 || !isRoot) && flat.length > 0 && !alreadyNewline) {
          pushText('\n');
        }
        const inner = [...el.childNodes];
        if (inner.length === 1 && inner[0].nodeType === 1 && (inner[0] as HTMLElement).tagName === 'BR') {
          if (idx === 0 && isRoot && flat.length === 0) pushText('\n');
          return;
        }
        collect(el, false);
        return;
      }
      collect(el, false);
    });
  };
  collect(editor, true);

  editor.replaceChildren(...flat);
  changed = true;
  return changed;
}

/**
 * 协调编辑区内的行内技能高亮节点：
 * - 保留当前目录仍有效的已有技能节点（不重绘、不闪烁）；
 * - 若切换 Agent 或禁用导致已有技能节点失效，将其还原为普通 `/skill-name` 文本；
 * - 将纯文本片段中新命中的 `/skill-name` 升级为带小图标的高亮行内节点（默认避开正在编辑的光标词）。
 */
export function reconcileComposerTokens(
  editor: HTMLElement,
  skills: readonly SlashSkillItem[],
  options?: { activeCursor?: number; forceAll?: boolean; allowTokenSpacing?: boolean },
): boolean {
  // 高频纯文本按键快路径：单个普通 Text 节点、无 \r、无 / 或 @、不以 \n 结尾时零 DOM 改动直通同步
  const first = editor.firstChild;
  if (!first) {
    syncMirrorTextarea(editor, '');
    return false;
  }
  if (first === editor.lastChild && first.nodeType === 3) {
    const raw = (first as Text).data;
    if (
      raw.length > 0
      && !raw.includes('\r')
      && !raw.endsWith('\n')
      && (!raw.includes('/') || !SKILL_CANDIDATE_RE.test(raw))
      && (!raw.includes('@') || !raw.includes(':L'))
    ) {
      const value = raw.includes('\u00A0') ? normalizeText(raw) : raw;
      syncMirrorTextarea(editor, value);
      return false;
    }
  }

  const doc = editor.ownerDocument;
  const hadSelection = doc.activeElement === editor || isSelectionInside(editor);
  const savedSel = hadSelection ? getComposerSelection(editor) : null;
  let cursorShift = 0;

  let changed = flattenUnexpectedNodes(editor);
  let hasSkillTokens = false;
  for (let c: ChildNode | null = editor.firstChild; c; c = c.nextSibling) {
    if (isSkillTokenElement(c)) { hasSkillTokens = true; break; }
  }
  const byName = hasSkillTokens ? new Map(skills.map(skill => [skill.name.toLowerCase(), skill])) : null;

  // 1. 校验已有行内技能节点（有效则更新元数据，失效则降级为纯文本）
  if (byName) {
    for (const child of [...editor.childNodes]) {
      if (!isSkillTokenElement(child)) continue;
      const skillName = (child.dataset.composerSkill ?? '').toLowerCase();
      const hit = byName.get(skillName);
      if (!hit) {
        child.replaceWith(doc.createTextNode(tokenRawText(child)));
        changed = true;
      } else {
        const nextTitle = tokenTitle(hit);
        if (child.title !== nextTitle) child.title = nextTitle;
        if (child.dataset.skillId !== hit.id) child.dataset.skillId = hit.id;
      }
    }
  }

  // 若有节点降级为纯文本，重新合并相邻 Text 节点
  if (changed) flattenUnexpectedNodes(editor);

  // 2. 若本次是文字插入且紧贴行内技能节点右侧输入非分隔字符，自动补一个空格避免 `/skill` 与正文粘连
  if (options?.allowTokenSpacing) {
    const children = [...editor.childNodes];
    let origPos = 0;
    let lastSpacedNode: Text | null = null;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (isSentinelBr(child)) continue;
      if (isInlineTokenElement(child)) {
        origPos += tokenRawText(child).length;
        const next = children[i + 1];
        if (next && next.nodeType === 3) {
          const textNode = next as Text;
          if (textNode.data.length > 0 && !RIGHT_BOUNDARY_CHAR_RE.test(textNode.data[0])) {
            textNode.data = ` ${textNode.data}`;
            lastSpacedNode = textNode;
            if (savedSel && savedSel.start >= origPos) cursorShift += 1;
            changed = true;
          }
        }
        continue;
      }
      if (child.nodeType === 3) {
        const len = (child as Text).data.length;
        origPos += child === lastSpacedNode ? Math.max(0, len - 1) : len;
      }
    }
  }

  // 3. 扫描纯文本节点，将命中的 `/skill-name` 升级为行内高亮节点
  const activeCursor = options?.forceAll
    ? undefined
    : options?.activeCursor !== undefined
      ? options.activeCursor + cursorShift
      : savedSel && savedSel.start === savedSel.end
        ? savedSel.start + cursorShift
        : undefined;

  const nodesSnapshot = [...editor.childNodes];
  let runningOffset = 0;
  for (let i = 0; i < nodesSnapshot.length; i++) {
    const child = nodesSnapshot[i];
    if (isSentinelBr(child)) continue;
    if (isInlineTokenElement(child)) {
      runningOffset += tokenRawText(child).length;
      continue;
    }
    if (child.nodeType !== 3) continue;
    const textNode = child as Text;
    const text = textNode.data;
    const nodeStart = runningOffset;
    runningOffset += text.length;
    const prevNode = nodesSnapshot[i - 1];
    const leadingBoundary = !prevNode || isSentinelBr(prevNode) || (prevNode.nodeType === 3 && /\s$/.test((prevNode as Text).data));
    const hasSkillCandidate = skills.length > 0 && text.includes('/') && (leadingBoundary ? SKILL_CANDIDATE_RE.test(text) : /[\s(（【\[「]\//.test(text));
    const hasQuoteCandidate = text.includes('@') && text.includes(':L');
    if (!hasSkillCandidate && !hasQuoteCandidate) continue;

    const nextNode = nodesSnapshot[i + 1];
    const trailingChar = nextNode && isInlineTokenElement(nextNode) ? '/' : '';
    const localCursor = activeCursor !== undefined && activeCursor >= nodeStart && activeCursor <= nodeStart + text.length
      ? activeCursor - nodeStart
      : undefined;

    const segments = segmentTextWithSkills(text, skills, {
      activeCursor: localCursor,
      leadingBoundary,
      trailingChar,
    });
    const frag = doc.createDocumentFragment();
    let replaced = false;
    let segOffset = 0;
    for (const seg of segments) {
      if (seg.kind === 'skill') {
        frag.appendChild(createSkillTokenElement(doc, seg.skill));
        replaced = true;
        segOffset += `/${seg.skill.name}`.length;
      } else if (seg.text) {
        const subCursor = localCursor !== undefined && localCursor >= segOffset && localCursor <= segOffset + seg.text.length
          ? localCursor - segOffset
          : undefined;
        const quoteSegs = segmentTextWithQuotes(seg.text, subCursor, segOffset === 0 ? leadingBoundary : true);
        for (const qSeg of quoteSegs) {
          if (qSeg.kind === 'quote') {
            frag.appendChild(createQuoteTokenElement(doc, qSeg.quoteBody));
            replaced = true;
          } else if (qSeg.text) {
            frag.appendChild(doc.createTextNode(qSeg.text));
          }
        }
        segOffset += seg.text.length;
      }
    }
    if (!replaced) continue;

    textNode.replaceWith(frag);
    changed = true;
  }

  const value = readComposerValue(editor);
  if (ensureSentinelBr(editor, value)) changed = true;

  syncMirrorTextarea(editor, value);

  if (changed && savedSel) {
    setComposerSelection(editor, savedSel.start + cursorShift, savedSel.end + cursorShift);
  }
  return changed;
}

/** 全量写入编辑区内容并按当前技能目录渲染行内高亮节点 */
export function setComposerValue(
  editor: HTMLElement,
  value: string,
  skills: readonly SlashSkillItem[],
  options?: { cursor?: number; forceAll?: boolean },
): void {
  const doc = editor.ownerDocument;
  const maxLen = editorMaxLength(editor);
  const clamped = normalizeText(value).slice(0, maxLen);
  const activeCur = options?.forceAll ? undefined : options?.cursor;
  const segments = segmentTextWithSkills(clamped, skills, {
    activeCursor: activeCur,
  });

  const nodes: Node[] = [];
  let segOffset = 0;
  for (const seg of segments) {
    if (seg.kind === 'skill') {
      nodes.push(createSkillTokenElement(doc, seg.skill));
      segOffset += `/${seg.skill.name}`.length;
    } else if (seg.text) {
      const subCursor = activeCur !== undefined && activeCur >= segOffset && activeCur <= segOffset + seg.text.length
        ? activeCur - segOffset
        : undefined;
      for (const qSeg of segmentTextWithQuotes(seg.text, subCursor, true)) {
        if (qSeg.kind === 'quote') nodes.push(createQuoteTokenElement(doc, qSeg.quoteBody));
        else if (qSeg.text) nodes.push(doc.createTextNode(qSeg.text));
      }
      segOffset += seg.text.length;
    }
  }
  editor.replaceChildren(...nodes);
  ensureSentinelBr(editor, clamped);
  syncMirrorTextarea(editor, clamped);

  if (options?.cursor !== undefined) {
    const pos = Math.max(0, Math.min(options.cursor, clamped.length));
    setComposerSelection(editor, pos, pos);
  }
}

export function enforceComposerMaxLength(editor: HTMLElement, skills: readonly SlashSkillItem[], knownValue?: string): boolean {
  const maxLen = editorMaxLength(editor);
  if (!Number.isFinite(maxLen)) return false;
  const value = knownValue ?? readComposerValue(editor);
  if (value.length <= maxLen) return false;
  const sel = getComposerSelection(editor);
  setComposerValue(editor, value.slice(0, maxLen), skills, {
    cursor: Math.min(sel.end, maxLen),
    forceAll: false,
  });
  return true;
}

export function resetComposerUndo(editor: HTMLElement, initialValue = ''): void {
  undoStates.set(editor, {
    stack: [{ value: initialValue, start: initialValue.length, end: initialValue.length, at: Date.now() }],
    index: 0,
  });
}

export function recordComposerUndo(editor: HTMLElement, value: string, start: number, end = start, coalesce = false): void {
  let state = undoStates.get(editor);
  if (!state) {
    state = { stack: [{ value: '', start: 0, end: 0, at: 0 }], index: 0 };
    undoStates.set(editor, state);
  }
  const current = state.stack[state.index];
  if (current && current.value === value) {
    current.start = start;
    current.end = end;
    return;
  }
  const now = Date.now();
  if (coalesce && current && state.index === state.stack.length - 1 && now - current.at < UNDO_COALESCE_MS) {
    state.stack[state.index] = { value, start, end, at: now };
    return;
  }
  state.stack.splice(state.index + 1);
  state.stack.push({ value, start, end, at: now });
  if (state.stack.length > MAX_UNDO_ENTRIES) {
    state.stack.shift();
  }
  state.index = state.stack.length - 1;
}

function applyUndoRedo(editor: HTMLElement, delta: -1 | 1, hooks: ComposerEditHooks): boolean {
  const state = undoStates.get(editor);
  if (!state) return false;
  const nextIdx = state.index + delta;
  if (nextIdx < 0 || nextIdx >= state.stack.length) return false;
  state.index = nextIdx;
  const entry = state.stack[nextIdx];
  setComposerValue(editor, entry.value, hooks.getSkills(), { cursor: entry.end, forceAll: true });
  setComposerSelection(editor, entry.start, entry.end);
  hooks.onChange(entry.value, { forceAll: false });
  return true;
}

/** 找到与当前折叠光标直接相邻（左侧或右侧）的行内技能节点 */
function findAdjacentSkillToken(editor: HTMLElement, direction: 'before' | 'after'): HTMLSpanElement | null {
  const sel = editor.ownerDocument.defaultView?.getSelection?.();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const { startContainer: node, startOffset: offset } = range;
  if (!editor.contains(node) && node !== editor) return null;

  if (node === editor) {
    let idx = direction === 'before' ? offset - 1 : offset;
    while (idx >= 0 && idx < editor.childNodes.length) {
      const candidate = editor.childNodes[idx];
      if (candidate.nodeType === 3 && (candidate as Text).data.length === 0) {
        idx += direction === 'before' ? -1 : 1;
        continue;
      }
      return isInlineTokenElement(candidate) ? candidate : null;
    }
    return null;
  }

  if (node.nodeType === 3) {
    const text = node as Text;
    if (direction === 'before' && offset === 0) {
      let prev: Node | null = text.previousSibling;
      while (prev && prev.nodeType === 3 && (prev as Text).data.length === 0) prev = prev.previousSibling;
      return isInlineTokenElement(prev) ? prev : null;
    }
    if (direction === 'after' && offset === text.data.length) {
      let next: Node | null = text.nextSibling;
      while (next && next.nodeType === 3 && (next as Text).data.length === 0) next = next.nextSibling;
      return isInlineTokenElement(next) ? next : null;
    }
  }
  return null;
}

function replaceSelectionWithText(editor: HTMLElement, inserted: string, hooks: ComposerEditHooks, forceAll: boolean): void {
  const current = readComposerValue(editor);
  const sel = getComposerSelection(editor);
  recordComposerUndo(editor, current, sel.start, sel.end, false);
  const maxLen = editorMaxLength(editor);
  const before = current.slice(0, sel.start);
  const after = current.slice(sel.end);
  const clean = normalizeText(inserted);
  const available = Number.isFinite(maxLen) ? Math.max(0, maxLen - before.length - after.length) : clean.length;
  const slice = clean.slice(0, available);
  const next = `${before}${slice}${after}`;
  const nextCursor = before.length + slice.length;
  setComposerValue(editor, next, hooks.getSkills(), {
    cursor: nextCursor,
    forceAll,
  });
  recordComposerUndo(editor, next, nextCursor, nextCursor, false);
  hooks.onChange(next, { forceAll: false });
}

export function handleComposerKeydown(
  editor: HTMLElement,
  event: KeyboardEvent,
  hooks: ComposerEditHooks,
): boolean {
  if (consumeImeKeyEvent(event, { target: editor })) {
    // 极端第三方 IME 泄漏的 keyCode=13 伴随 Enter 已被 consumeImeKeyEvent preventDefault，返回 true 终止后续分发
    return postCompositionGhostEnters.has(event);
  }
  if (isComposerDisabled(editor)) return false;

  // Undo / Redo（覆盖原生 contenteditable 在原子技能节点上的撤销异常）
  if ((event.metaKey || event.ctrlKey) && !event.altKey) {
    const key = event.key.toLowerCase();
    if (key === 'z') {
      const handled = applyUndoRedo(editor, event.shiftKey ? 1 : -1, hooks);
      if (handled) {
        event.preventDefault();
        return true;
      }
      return false;
    }
    if (key === 'y' && !event.metaKey) {
      const handled = applyUndoRedo(editor, 1, hooks);
      if (handled) {
        event.preventDefault();
        return true;
      }
      return false;
    }
    return false;
  }

  // Backspace：紧贴行内技能节点右侧时整块删除该技能
  if (event.key === 'Backspace' && !event.shiftKey) {
    const token = findAdjacentSkillToken(editor, 'before');
    if (token) {
      event.preventDefault();
      const beforeValue = readComposerValue(editor);
      const beforeSel = getComposerSelection(editor);
      recordComposerUndo(editor, beforeValue, beforeSel.start, beforeSel.end, false);
      const nextCursor = Math.max(0, beforeSel.start - tokenRawText(token).length);
      token.remove();
      flattenUnexpectedNodes(editor);
      ensureSentinelBr(editor);
      const nextValue = readComposerValue(editor);
      syncMirrorTextarea(editor, nextValue);
      setComposerSelection(editor, nextCursor, nextCursor);
      recordComposerUndo(editor, nextValue, nextCursor, nextCursor, false);
      hooks.onChange(nextValue, { forceAll: false });
      return true;
    }
  }

  // Delete（正向删除）：紧贴行内技能节点左侧时整块删除该技能
  if (event.key === 'Delete' && !event.altKey && !event.shiftKey) {
    const token = findAdjacentSkillToken(editor, 'after');
    if (token) {
      event.preventDefault();
      const beforeValue = readComposerValue(editor);
      const beforeSel = getComposerSelection(editor);
      recordComposerUndo(editor, beforeValue, beforeSel.start, beforeSel.end, false);
      token.remove();
      flattenUnexpectedNodes(editor);
      ensureSentinelBr(editor);
      const nextValue = readComposerValue(editor);
      syncMirrorTextarea(editor, nextValue);
      setComposerSelection(editor, beforeSel.start, beforeSel.start);
      recordComposerUndo(editor, nextValue, beforeSel.start, beforeSel.start, false);
      hooks.onChange(nextValue, { forceAll: false });
      return true;
    }
  }

  // 左右方向键：平滑跨过 contenteditable=false 技能节点，避免 WKWebView 停顿
  if (event.key === 'ArrowLeft' && !event.shiftKey && !event.altKey) {
    const token = findAdjacentSkillToken(editor, 'before');
    if (token) {
      event.preventDefault();
      const sel = getComposerSelection(editor);
      const nextPos = Math.max(0, sel.start - tokenRawText(token).length);
      setComposerSelection(editor, nextPos, nextPos);
      return true;
    }
  }
  if (event.key === 'ArrowRight' && !event.shiftKey && !event.altKey) {
    const token = findAdjacentSkillToken(editor, 'after');
    if (token) {
      event.preventDefault();
      const sel = getComposerSelection(editor);
      const nextPos = sel.end + tokenRawText(token).length;
      setComposerSelection(editor, nextPos, nextPos);
      return true;
    }
  }

  // Shift+Enter / Option+Enter（非 Cmd/Ctrl）：插入纯 `\n` 换行
  if (event.key === 'Enter' && (event.shiftKey || event.altKey) && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    replaceSelectionWithText(editor, '\n', hooks, false);
    return true;
  }

  // 普通 Enter（无修饰键、非 IME 且未由 `/` 浮层消费时）：触发发送
  if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    hooks.onSubmit?.();
    return true;
  }

  return false;
}

export function handleComposerPasteText(
  editor: HTMLElement,
  event: ClipboardEvent,
  hooks: ComposerEditHooks,
): boolean {
  if (isComposerDisabled(editor)) return false;
  const text = event.clipboardData?.getData('text/plain');
  if (text === undefined) return false;
  event.preventDefault();
  replaceSelectionWithText(editor, text, hooks, true);
  return true;
}

export function handleComposerCopyOrCut(
  editor: HTMLElement,
  event: ClipboardEvent,
  isCut: boolean,
  hooks: ComposerEditHooks,
): boolean {
  const sel = getComposerSelection(editor);
  if (sel.start === sel.end) return false;
  const value = readComposerValue(editor);
  const selected = value.slice(sel.start, sel.end);
  if (!event.clipboardData) return false;
  event.preventDefault();
  event.clipboardData.setData('text/plain', selected);
  if (isCut && !isComposerDisabled(editor)) {
    replaceSelectionWithText(editor, '', hooks, false);
  }
  return true;
}

export function handleComposerTokenClick(editor: HTMLElement, event: MouseEvent): boolean {
  if (event.shiftKey || isComposerDisabled(editor)) return false;
  const token = (event.target as Element | null)?.closest?.<HTMLElement>('[data-composer-skill], [data-composer-quote]');
  if (!token || !editor.contains(token)) return false;
  const sel = editor.ownerDocument.defaultView?.getSelection?.();
  if (sel && !sel.isCollapsed) return false;
  const rect = token.getBoundingClientRect();
  const children = [...editor.childNodes];
  const idx = children.indexOf(token);
  if (idx < 0) return false;
  const placeAfter = rect.width > 0 ? event.clientX >= rect.left + rect.width / 2 : true;
  editor.focus();
  const doc = editor.ownerDocument;
  const range = doc.createRange();
  const targetOffset = placeAfter ? idx + 1 : idx;
  if (placeAfter && children[idx + 1]?.nodeType === 3) {
    range.setStart(children[idx + 1], 0);
  } else if (!placeAfter && children[idx - 1]?.nodeType === 3) {
    const prev = children[idx - 1] as Text;
    range.setStart(prev, prev.data.length);
  } else {
    range.setStart(editor, targetOffset);
  }
  range.collapse(true);
  sel?.removeAllRanges();
  sel?.addRange(range);
  return true;
}
