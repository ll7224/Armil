/**
 * 驾驶舱输入框的附件：截图粘贴、拖放与选择文件，上传到核心后随消息发出。
 *
 * - 加入即上传（核心按内容去重），输入框上方显示小卡片：上传中 / 可发送 / 失败原因，可以移除；
 * - 限制与核心一致：单个 20 MB，图片 5 MB，一条消息最多 10 个；最终以核心的识别与校验为准；
 * - 每个输入框一个范围：新建会话为 `new`，会话里为工作项 id；切换会话时各自保留。
 */
import type { SessionAttachment } from './cockpit.js';
import { esc } from './ui/dom.js';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** 模型接口都接受的四种图片；其他类型（含 SVG、HEIC）按普通文件交给 Agent */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** 输入框里的一个附件 */
export interface ComposerAttachment {
  /** 界面内的唯一键（移除按钮用），与核心的附件 id 无关 */
  key: string;
  name: string;
  size: number;
  kind: 'image' | 'file';
  status: 'uploading' | 'ready' | 'failed';
  error?: string;
  /** 图片的本地预览地址（blob:），移除或发送后释放 */
  previewUrl?: string;
  /** 上传成功后核心返回的附件信息 */
  meta?: SessionAttachment;
}

/** 字节数的可读写法 */
export function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 附件的文件名：剪贴板里的截图都叫 image.png，按时刻改成「截图-时分秒.png」便于区分；
 * 其余保留原名。
 */
export function attachmentName(file: Pick<File, 'name' | 'type'>, source: 'paste' | 'drop' | 'pick', now = new Date()): string {
  if (source === 'paste' && (!file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name))) {
    const ext = file.type === 'image/jpeg' ? 'jpg' : file.type.startsWith('image/') ? file.type.slice(6) : 'png';
    const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map(part => String(part).padStart(2, '0')).join('');
    return `截图-${stamp}.${ext}`;
  }
  return file.name || '附件';
}

/** 加入前的本地核对；返回不能加入的原因 */
export function attachmentProblem(file: Pick<File, 'size' | 'type'>): string | undefined {
  if (!file.size) return '是空文件';
  if (IMAGE_TYPES.has(file.type) && file.size > MAX_IMAGE_BYTES) return `图片超过 ${formatSize(MAX_IMAGE_BYTES)}`;
  if (file.size > MAX_ATTACHMENT_BYTES) return `超过 ${formatSize(MAX_ATTACHMENT_BYTES)}`;
  return undefined;
}

/** 拖放 / 剪贴板里带的文件；没有文件时返回空数组（粘贴纯文字照常进输入框） */
export function transferFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  if (data.files?.length) return [...data.files];
  return [...(data.items ?? [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => !!file);
}

export class ComposerAttachments {
  private readonly lists = new Map<string, ComposerAttachment[]>();
  private nextKey = 1;

  /**
   * @param upload 上传一个文件，返回核心的附件信息
   * @param onChange 某个范围的附件有变化（加入、上传完成、失败、移除）时调用，由界面重画小卡片
   */
  constructor(
    private readonly upload: (file: Blob, name: string) => Promise<SessionAttachment>,
    private readonly onChange: (scope: string) => void,
    private readonly previews: { create(file: Blob): string; revoke(url: string): void } = { create: file => URL.createObjectURL(file), revoke: url => URL.revokeObjectURL(url) },
  ) {}

  list(scope: string): readonly ComposerAttachment[] { return this.lists.get(scope) ?? []; }

  /** 已上传、可以随消息发出的附件 id */
  ids(scope: string): string[] { return this.list(scope).flatMap(item => item.status === 'ready' && item.meta ? [item.meta.id] : []); }

  /** 还有附件在上传：这时不能发送 */
  uploading(scope: string): boolean { return this.list(scope).some(item => item.status === 'uploading'); }

  /** 有上传失败、还没移除的附件：发送前要先处理 */
  failed(scope: string): boolean { return this.list(scope).some(item => item.status === 'failed'); }

  /**
   * 加入文件并立即上传。
   * @returns 没能加入的文件及原因（超出数量、过大、空文件），全部加入时为 undefined
   */
  add(scope: string, files: readonly File[], source: 'paste' | 'drop' | 'pick'): string | undefined {
    const list = [...this.list(scope)];
    const problems: string[] = [];
    for (const file of files) {
      const name = attachmentName(file, source);
      if (list.length >= MAX_ATTACHMENTS_PER_MESSAGE) { problems.push(`${name}：一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`); continue; }
      const problem = attachmentProblem(file);
      if (problem) { problems.push(`${name}：${problem}`); continue; }
      const image = IMAGE_TYPES.has(file.type);
      const item: ComposerAttachment = { key: `a${this.nextKey++}`, name, size: file.size, kind: image ? 'image' : 'file', status: 'uploading',
        ...(image ? { previewUrl: this.previews.create(file) } : {}) };
      list.push(item);
      void this.upload(file, name).then(meta => this.update(scope, item.key, { status: 'ready', meta, kind: meta.kind }),
        (error: Error) => this.update(scope, item.key, { status: 'failed', error: error.message || '上传失败' }));
    }
    this.lists.set(scope, list);
    this.onChange(scope);
    return problems.length ? problems.join('；') : undefined;
  }

  remove(scope: string, key: string): void {
    const list = this.list(scope);
    const item = list.find(candidate => candidate.key === key);
    if (!item) return;
    if (item.previewUrl) this.previews.revoke(item.previewUrl);
    this.lists.set(scope, list.filter(candidate => candidate.key !== key));
    this.onChange(scope);
  }

  /** 乐观发送时暂存并清空输入框附件，但不立即释放 previewUrl；发送成功后调用 release，失败时调用 restore */
  take(scope: string): ComposerAttachment[] {
    const taken = [...this.list(scope)];
    if (!taken.length) return [];
    this.lists.delete(scope);
    this.onChange(scope);
    return taken;
  }

  /** 释放由 take() 暂存的本地预览 URL */
  release(items: readonly ComposerAttachment[]): void {
    for (const item of items) if (item.previewUrl) this.previews.revoke(item.previewUrl);
  }

  /** 乐观发送失败时把暂存附件还原回输入框；若期间已添加新附件则合并在最前并遵守上限 */
  restore(scope: string, items: readonly ComposerAttachment[]): void {
    if (!items.length) return;
    const current = this.list(scope);
    const merged = [...items, ...current];
    const kept = merged.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
    for (const dropped of merged.slice(MAX_ATTACHMENTS_PER_MESSAGE)) {
      if (dropped.previewUrl) this.previews.revoke(dropped.previewUrl);
    }
    this.lists.set(scope, kept);
    this.onChange(scope);
  }

  /** 发送成功后清空；释放本地预览 */
  clear(scope: string): void {
    for (const item of this.list(scope)) if (item.previewUrl) this.previews.revoke(item.previewUrl);
    this.lists.delete(scope);
    this.onChange(scope);
  }

  /** 卸载组件时释放所有待发送附件的本地预览 */
  clearAll(): void {
    for (const list of this.lists.values()) for (const item of list) if (item.previewUrl) this.previews.revoke(item.previewUrl);
    this.lists.clear();
  }

  /** 上传结果回来时更新；期间已被移除的忽略 */
  private update(scope: string, key: string, patch: Partial<ComposerAttachment>): void {
    const list = this.list(scope);
    if (!list.some(item => item.key === key)) return;
    this.lists.set(scope, list.map(item => item.key === key ? { ...item, ...patch } : item));
    this.onChange(scope);
  }
}

const fileIcon = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 1.5h5l3.5 3.5v9.5h-8.5z M9 1.5V5h3.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';

/** 输入框上方的附件小卡片；没有附件时为空字符串（容器隐藏） */
export function composerAttachmentsHtml(list: readonly ComposerAttachment[]): string {
  if (!list.length) return '';
  return `<ul class="composer-attachments" aria-label="要发送的附件">${list.map(item => {
    const status = item.status === 'uploading' ? '上传中…' : item.status === 'failed' ? item.error ?? '上传失败' : formatSize(item.size);
    const thumb = item.previewUrl ? `<img class="composer-attachment-thumb" src="${esc(item.previewUrl)}" alt="">` : `<span class="composer-attachment-icon">${fileIcon}</span>`;
    return `<li class="composer-attachment" data-state="${item.status}">${thumb}<span class="composer-attachment-text"><span class="composer-attachment-name" title="${esc(item.name)}">${esc(item.name)}</span><span class="composer-attachment-status"${item.status === 'failed' ? ' role="alert"' : ''}>${esc(status)}</span></span><button type="button" class="composer-attachment-remove" data-attachment-remove="${esc(item.key)}" aria-label="移除 ${esc(item.name)}">×</button></li>`;
  }).join('')}</ul>`;
}

/**
 * 回放里一条输入带的附件：图片是可点开的缩略图（内容由界面按 id 取回后填进 img），文件支持点击下载。
 */
export function inputAttachmentsHtml(attachments: readonly SessionAttachment[] | undefined): string {
  if (!attachments?.length) return '';
  return `<div class="session-attachments">${attachments.map(item => item.kind === 'image'
    ? `<button type="button" class="session-attachment is-image" data-attachment-open="${esc(item.id)}" data-attachment-name="${esc(item.name)}" title="${esc(item.name)}"><img data-attachment-image="${esc(item.id)}" alt="${esc(item.name)}"></button>`
    : `<button type="button" class="session-attachment is-file" data-attachment-download="${esc(item.id)}" data-attachment-name="${esc(item.name)}" title="下载 ${esc(item.name)}">${fileIcon}<span class="session-attachment-name">${esc(item.name)}</span><span class="n">${formatSize(item.size)}</span></button>`).join('')}</div>`;
}
