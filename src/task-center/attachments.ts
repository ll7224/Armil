/**
 * 驾驶舱会话的附件：截图、图片与任意文件。
 *
 * - 上传：桌面端把原始字节交给核心，按内容 SHA-256 存进数据目录 `attachments/blobs/<id>/`（0700 / 0600），同一内容只存一份；
 *   图片类型按文件头识别（PNG / JPEG / GIF / WebP），不信任客户端声明的类型。
 * - 送达：发消息或开会话时，把引用的附件复制到这个工作项自己的目录 `attachments/work-items/<工作项>/`，
 *   Agent 只拿到这个目录里的绝对路径（Claude Code 启动时以 `--add-dir` 放开它）；图片另按各引擎的原生格式随消息送达。
 * - 清理：工作项目录随会话记录一起删除；上传区 30 天没被引用的内容在下次上传时清掉。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, opendirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InlineImage } from './live-input.js';

/** 单个附件的上限；图片另受模型接口的 5 MB 限制 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** 一条消息最多带几个附件 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** 上传区里多久没被引用就清掉 */
const BLOB_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 两次自动 prune 之间的最小间隔（避免每次上传都同步扫描全目录） */
const PRUNE_THROTTLE_MS = 5 * 60 * 1000;
/** 单次自动 prune 最多扫描的目录条目数，防止超大 blobs 目录阻塞单次上传 */
const PRUNE_MAX_SCAN_ENTRIES = 500;
const ATTACHMENT_ID = /^[a-f0-9]{64}$/;

/** 附件的公开信息：不含本机路径与内容，可以出现在接口响应、事件与回放里 */
export interface AttachmentMeta {
  /** 内容的 SHA-256（十六进制）；同一内容同一 id */
  id: string;
  /** 清理过的文件名（只保留最后一段，去掉控制字符与路径分隔符） */
  name: string;
  mediaType: string;
  size: number;
  /** image：可按原生图片格式交给 CLI；file：只交本机路径，由 Agent 自己读 */
  kind: 'image' | 'file';
}

/** 已复制到工作项目录、可以交给 Agent 的附件 */
export interface DeliveredAttachment extends AttachmentMeta {
  /** 工作项目录里的绝对路径 */
  path: string;
}

/** 上传请求不合规时抛出；HTTP 层转成 400 / 413 */
export class AttachmentError extends Error {
  constructor(readonly status: 400 | 404 | 413, message: string) { super(message); }
}

/** 按文件头识别模型接口都接受的四种图片；识别不出返回 undefined */
export function sniffImageType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

/** 文件名只保留最后一段，去掉控制字符与分隔符，限制长度；空名按类型给一个默认名 */
export function sanitizeAttachmentName(raw: string, mediaType: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').trim().slice(0, 120);
  if (base) return base;
  const ext = mediaType.startsWith('image/') ? `.${mediaType.slice(6).replace('jpeg', 'jpg')}` : '';
  return `附件${ext}`;
}

/** 字节数的可读写法，用于给 Agent 的附件说明 */
export function sizeLabel(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 附在消息正文后面、告诉 Agent 附件在哪里的说明。
 * 图片也列出路径：原生图片块只给模型看，Agent 要处理文件本身（比如放进仓库）时仍需要路径。
 */
export function attachmentNote(attachments: readonly DeliveredAttachment[]): string {
  if (!attachments.length) return '';
  return [
    '附件（已保存在本机，按需直接读取；图片已随消息附上）：',
    ...attachments.map(item => `- ${item.name}（${item.mediaType}，${sizeLabel(item.size)}）：${item.path}`),
  ].join('\n');
}

/** 消息正文 + 附件说明；没有正文时只有附件说明 */
export function withAttachmentNote(text: string, attachments: readonly DeliveredAttachment[]): string {
  const note = attachmentNote(attachments);
  return [text, note].filter(Boolean).join('\n\n');
}

/** 只保留公开信息，去掉本机路径 */
export function publicAttachment(item: AttachmentMeta): AttachmentMeta {
  return { id: item.id, name: item.name, mediaType: item.mediaType, size: item.size, kind: item.kind };
}

export class AttachmentStore {
  private lastPrunedAt?: number;

  /** @param dataDir 任务中心的数据目录；附件放在其下的 `attachments/` */
  constructor(private readonly dataDir: string, private readonly now: () => number = Date.now) {}

  private get root(): string { return join(this.dataDir, 'attachments'); }
  private blobDir(id: string): string { return join(this.root, 'blobs', id); }

  /** 工作项自己的附件目录（Claude Code 以 `--add-dir` 放开它）；不存在时创建 */
  workItemDir(workItemId: string): string {
    const dir = join(this.root, 'work-items', workItemId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * 保存上传的内容。
   * @param name 客户端给的原文件名（截图可能为空）
   * @param declaredType 客户端声明的类型；图片以文件头为准，非图片才采用它
   */
  save(name: string, declaredType: string, bytes: Buffer): AttachmentMeta {
    if (!bytes.length) throw new AttachmentError(400, '附件是空的');
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new AttachmentError(413, `附件不能超过 ${sizeLabel(MAX_ATTACHMENT_BYTES)}`);
    const image = sniffImageType(bytes);
    if (image && bytes.length > MAX_IMAGE_BYTES) throw new AttachmentError(413, `图片不能超过 ${sizeLabel(MAX_IMAGE_BYTES)}（模型接口的上限）`);
    const declared = /^[\w.+-]+\/[\w.+-]+$/.test(declaredType.split(';')[0].trim()) ? declaredType.split(';')[0].trim().toLowerCase() : 'application/octet-stream';
    // 声明为图片却认不出文件头（比如 SVG、HEIC）的，按普通文件交给 Agent，不当图片送给模型
    const mediaType = image ?? (declared.startsWith('image/') && !['image/svg+xml'].includes(declared) ? 'application/octet-stream' : declared);
    const id = createHash('sha256').update(bytes).digest('hex');
    const meta: AttachmentMeta = { id, name: sanitizeAttachmentName(name, mediaType), mediaType, size: bytes.length, kind: image ? 'image' : 'file' };
    this.prune();
    const dir = this.blobDir(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(join(dir, 'content'))) {
      writeFileSync(join(dir, 'content.tmp'), bytes, { mode: 0o600 });
      renameSync(join(dir, 'content.tmp'), join(dir, 'content'));
    }
    // 同一内容以最近一次上传的文件名为准
    writeFileSync(join(dir, 'meta.json.tmp'), JSON.stringify(meta), { mode: 0o600 });
    renameSync(join(dir, 'meta.json.tmp'), join(dir, 'meta.json'));
    return meta;
  }

  /** 读附件信息；id 不合法或不存在返回 undefined */
  get(id: string): AttachmentMeta | undefined {
    if (!ATTACHMENT_ID.test(id)) return undefined;
    try { return JSON.parse(readFileSync(join(this.blobDir(id), 'meta.json'), 'utf8')) as AttachmentMeta; } catch { return undefined; }
  }

  /** 读附件内容（桌面端预览用） */
  read(id: string): Buffer | undefined {
    if (!this.get(id)) return undefined;
    try { return readFileSync(join(this.blobDir(id), 'content')); } catch { return undefined; }
  }

  /**
   * 核对一组附件都存在，返回它们的信息（发布 / 发消息前调用，此时不复制）；
   * 顺带刷新上传区的时间，避免引用中的内容被清理。
   */
  resolve(ids: readonly string[]): AttachmentMeta[] {
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new AttachmentError(400, `一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);
    const unique = [...new Set(ids)];
    return unique.map(id => {
      const meta = this.get(id);
      if (!meta) throw new AttachmentError(404, `附件不存在或已过期，请重新上传：${id.slice(0, 8)}`);
      const at = new Date(this.now());
      try { utimesSync(this.blobDir(id), at, at); } catch { /* 刷新时间失败不影响使用 */ }
      return meta;
    });
  }

  /**
   * 挑出上传区仍存在的附件（保留调用方给出的文件名，并刷新上传区时间），最多返回单条消息上限个；
   * 已被清理的旧附件跳过，不阻塞转交。
   */
  resolveAvailable(attachments: readonly AttachmentMeta[]): AttachmentMeta[] {
    const result: AttachmentMeta[] = [];
    const seen = new Set<string>();
    const at = new Date(this.now());
    for (const item of attachments) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (!this.get(item.id) || !existsSync(join(this.blobDir(item.id), 'content'))) continue;
      try { utimesSync(this.blobDir(item.id), at, at); } catch { /* 刷新时间失败不影响使用 */ }
      result.push(publicAttachment(item));
      if (result.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    }
    return result;
  }

  /**
   * 把附件复制进工作项目录，返回 Agent 可读的绝对路径。
   * 文件名前加内容 id 的前 8 位，同名不同内容的附件不会互相覆盖；已复制过的不再复制。
   */
  deliver(workItemId: string, attachments: readonly AttachmentMeta[]): DeliveredAttachment[] {
    if (!attachments.length) return [];
    const dir = this.workItemDir(workItemId);
    return attachments.map(meta => {
      const path = join(dir, `${meta.id.slice(0, 8)}-${meta.name}`);
      if (!existsSync(path)) {
        const source = join(this.blobDir(meta.id), 'content');
        if (!existsSync(source)) throw new AttachmentError(404, `附件「${meta.name}」已过期，请重新上传`);
        copyFileSync(source, `${path}.tmp`);
        renameSync(`${path}.tmp`, path);
      }
      return { ...publicAttachment(meta), path };
    });
  }

  /** 清掉上传区里 30 天没被引用的内容；默认节流（5 分钟一次）并限制单次扫描条目数，失败的跳过 */
  prune(options?: { force?: boolean; maxScan?: number }): number {
    const current = this.now();
    if (!options?.force && this.lastPrunedAt !== undefined && current - this.lastPrunedAt < PRUNE_THROTTLE_MS) {
      return 0;
    }
    this.lastPrunedAt = current;
    const blobs = join(this.root, 'blobs');
    if (!existsSync(blobs)) return 0;
    const cutoff = current - BLOB_TTL_MS;
    const maxScan = Math.max(1, options?.maxScan ?? PRUNE_MAX_SCAN_ENTRIES);
    let scanned = 0;
    let removed = 0;
    let dir;
    try { dir = opendirSync(blobs); } catch { return 0; }
    try {
      while (scanned < maxScan) {
        const entry = dir.readSync();
        if (!entry) break;
        scanned++;
        try {
          if (statSync(join(blobs, entry.name)).mtimeMs < cutoff) {
            rmSync(join(blobs, entry.name), { recursive: true, force: true });
            removed++;
          }
        } catch { /* 跳过 */ }
      }
    } finally {
      dir.closeSync();
    }
    return removed;
  }
}

/**
 * 附件里的图片读成 Claude Code 与 agy 的原生图片块（base64）；读不到的只留在附件说明的路径里。
 * Codex 不走这里，它以 localImage 直接读路径。
 */
export function inlineImages(attachments: readonly DeliveredAttachment[]): InlineImage[] {
  return attachments.flatMap(item => {
    if (item.kind !== 'image') return [];
    try { return [{ mediaType: item.mediaType, data: readFileSync(item.path).toString('base64') }]; } catch { return []; }
  });
}
