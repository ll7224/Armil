import type { SessionRound } from './cockpit.js';
import { DEFAULT_LOCAL_CORE_PORT, isLoopbackEndpoint } from './hosts.js';

/** 原样的可复制地址。通配监听地址只在可信点击的最后一步改写，不在解析时改写。 */
export interface PreviewPort {
  readonly url: string;
  readonly port: number;
  readonly listening: boolean;
}

export interface LocalPort extends PreviewPort {
  readonly confidence: 'high' | 'medium' | 'unknown';
  readonly processName?: string;
}

export interface PreviewService extends PreviewPort {
  readonly source: '会话输出' | '当前工作区' | '工作区父进程' | '本机其他端口';
  readonly confidence?: LocalPort['confidence'];
  readonly processName?: string;
}

export interface PreviewGroups {
  session: PreviewService[];
  other: PreviewService[];
}

export interface PreviewScope {
  hostId: string;
  connectionGeneration: number;
  workItemId: string;
  stageId: string;
  attempt: number;
  coreUrl: string;
}

export function previewScopeKey(scope: PreviewScope): string {
  return JSON.stringify([scope.hostId, scope.connectionGeneration, scope.workItemId, scope.stageId, scope.attempt, scope.coreUrl]);
}

const MAX_URL_LENGTH = 4096; // open_external::check_url
const ARMIL_DEV_PORT = 1420;
// 记录未结束的 OSC/CSI，而不是把控制序列内部的空白当成 URL 边界。
const ANSI = /(?:\x1b\]|\x9d)[\s\S]*?(\x07|\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*([@-~]|$)|\x1b$/g;
const URL_TOKEN = /\bhttps?:\/\/[^\s<>"'`，。；：！？、【】「」『』（）]*/giu;
const PROTOCOL_TAIL = /\b(?:h|ht|htt|https?(?::\/?)?)$/i;
const TRAILING = /[.,;:!?)}\]”’»…]+$/u;

function parseWebUrl(raw: string): URL | undefined {
  if (raw.length > MAX_URL_LENGTH || !/^https?:\/\/[^/]/i.test(raw) || /[\s\\\x00-\x1f\x7f-\x9f]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(raw)) return;
    return url;
  } catch { return; }
}

function localAddress(url: URL): 'loopback' | 'listening' | undefined {
  const host = url.hostname.replace(/\.+$/, '');
  if (host === '0.0.0.0' || host === '[::]') return 'listening';
  // URL 已规范化十进制/八进制 IPv4、IPv6 压缩等写法。子域 .localhost 也不能被远端当公网链接打开。
  if (host === 'localhost' || host.endsWith('.localhost') || isLoopbackEndpoint(url.href).loopback
    || /^\[::ffff:(?:7f[\da-f]{2}:[\da-f]+|0:0)\]$/i.test(host)) return 'loopback';
  return;
}

function allowedPreviewEndpoint(url: URL): boolean {
  const host = url.hostname.replace(/\.+$/, '');
  return !!host && host !== 'ipc.localhost' && host !== 'tauri.localhost' && url.port !== '0' && url.href.length <= MAX_URL_LENGTH;
}

function corePort(coreUrl?: string): number {
  if (!coreUrl) return DEFAULT_LOCAL_CORE_PORT;
  const url = parseWebUrl(coreUrl);
  return url ? Number(url.port || (url.protocol === 'https:' ? 443 : 80)) : DEFAULT_LOCAL_CORE_PORT;
}

export function previewExcludedPorts(coreUrl: string, sidecarPort?: number): number[] {
  const ports = [corePort(coreUrl)];
  if (sidecarPort && Number.isInteger(sidecarPort) && sidecarPort > 0 && sidecarPort <= 65535 && !ports.includes(sidecarPort)) {
    ports.push(sidecarPort);
  }
  return ports;
}

function candidate(raw: string, excludedPort: number): PreviewPort | undefined {
  // 显式端口才是开发服务候选；URL.port 会吃掉显式的 :80 和 :443。
  const explicit = /^https?:\/\/(?:\[[^\]]+\]|[^:/?#]+):(\d+)(?:[/?#]|$)/i.exec(raw);
  if (!explicit) return;
  const port = Number(explicit[1]);
  if (!port || port > 65535 || port === excludedPort || port === ARMIL_DEV_PORT) return;
  const url = parseWebUrl(raw);
  const kind = url && allowedPreviewEndpoint(url) ? localAddress(url) : undefined;
  return kind && Object.freeze({ url: raw, port, listening: kind === 'listening' });
}

interface FieldIndex {
  text: string;
  ansi: string;
  tail: string;
  complete: Map<string, PreviewPort>;
  partial?: PreviewPort;
}

/** 前缀未变时只处理追加片段和最后一个待定 URL。:51 → :5173 时替换而非累加候选。 */
function indexField(text: string, previous: FieldIndex | undefined, excludedPort: number): FieldIndex {
  if (text === previous?.text) return previous;
  const base = previous && text.startsWith(previous.text) ? previous : undefined;
  const appended = (base?.ansi ?? '') + text.slice(base?.text.length ?? 0);
  let ansi = '';
  const visible = (base?.tail ?? '') + appended.replace(ANSI, (seq, oscEnd, csiEnd) => {
    // 只保留等待的结束符类型，不缓存不可见的 OSC 内容。
    if (oscEnd === '') ansi = '\x1b]' + (seq.endsWith('\x1b') ? '\x1b' : '');
    else if (csiEnd === '') ansi = '\x1b[';
    else if (seq === '\x1b') ansi = seq;
    return '';
  });
  const complete = base?.complete ?? new Map<string, PreviewPort>();
  // 未完成的协议前缀最长为 https:/。其余长日志只需记住前一字符是否是单词边界。
  let tail = PROTOCOL_TAIL.exec(visible.slice(-9))?.[0] ?? (/\w$/.test(visible) ? '_' : '');
  let partial: PreviewPort | undefined;
  for (const match of visible.matchAll(URL_TOKEN)) {
    const raw = match[0];
    if (raw.length > MAX_URL_LENGTH) continue;
    const value = candidate(raw.replace(TRAILING, ''), excludedPort);
    if (match.index + raw.length === visible.length) {
      tail = raw;
      partial = value;
    } else if (value) complete.set(value.url, value);
  }
  return { text, ansi, tail, complete, partial };
}

function collect(field: FieldIndex, ports: Map<string, PreviewPort>): void {
  for (const [key, value] of field.complete) ports.set(key, value);
  if (field.partial) ports.set(field.partial.url, field.partial);
}

export function extractPreviewUrls(text: string, coreUrl?: string): PreviewPort[] {
  const ports = new Map<string, PreviewPort>();
  collect(indexField(text, undefined, corePort(coreUrl)), ports);
  return [...ports.values()];
}

/** 同端口优先保留输出的协议、路径和复制原文。系统采样不是探活结果，也不覆盖同端口不同路由。 */
export function mergePreviewPorts(output: readonly PreviewPort[], local: readonly LocalPort[], excluded: readonly number[]): PreviewGroups {
  const scans = new Map<number, LocalPort>();
  for (const entry of local) {
    if (!entry.listening || excluded.includes(entry.port) || candidate(entry.url, -1)?.port !== entry.port) continue;
    scans.set(entry.port, entry);
  }
  const session: PreviewService[] = [];
  const other: PreviewService[] = [];
  const printed = new Set<number>();
  for (const entry of output) {
    if (entry.port === ARMIL_DEV_PORT || excluded.includes(entry.port)) continue;
    const match = scans.get(entry.port);
    session.push({ ...entry, source: '会话输出', ...(match ? {
      confidence: match.confidence === 'high' ? 'high' : 'medium', processName: match.processName,
    } : {}) });
    printed.add(entry.port);
  }
  const ancestors: PreviewService[] = [];
  for (const entry of scans.values()) {
    if (printed.has(entry.port)) continue;
    if (entry.confidence === 'high') {
      session.push({ ...entry, source: '当前工作区' });
    } else if (entry.confidence === 'medium') {
      ancestors.push({ ...entry, source: '工作区父进程' });
    } else {
      other.push({ ...entry, source: '本机其他端口' });
    }
  }
  session.push(...ancestors);
  return { session, other };
}

/** 输入只接受合并后的会话投影；不遍历 DOM，不读取命令参数、用户输入、隐藏推理或其它会话的缓存。 */
export class PreviewPorts {
  private key = '';
  private fields = new Map<string, FieldIndex>();
  private readonly historyPorts = new Map<string, PreviewPort>();
  private rounds?: readonly SessionRound[];
  private ports: readonly PreviewPort[] = [];

  clear(): void {
    this.key = '';
    this.fields.clear();
    this.historyPorts.clear();
    this.rounds = undefined;
    this.ports = [];
  }

  update(scope: PreviewScope, rounds: readonly SessionRound[], tailOnly = false): readonly PreviewPort[] {
    const key = previewScopeKey(scope);
    if (this.key !== key) {
      this.clear();
      this.key = key;
    }
    if (this.rounds === rounds) return this.ports;
    const excluded = corePort(scope.coreUrl);
    const next = new Map<string, FieldIndex>();
    const tail = rounds.at(-1);
    const reuseHistory = tailOnly && this.rounds && this.rounds.length === rounds.length && this.rounds.at(-1)?.number === tail?.number;
    if (!reuseHistory) this.historyPorts.clear();
    let unique = this.historyPorts;
    const add = (id: string, text?: string) => {
      if (!text) return;
      const field = indexField(text, this.fields.get(id), excluded);
      if (unique !== this.historyPorts) next.set(id, field);
      collect(field, unique);
    };
    for (const round of reuseHistory && tail ? [tail] : rounds) {
      if (round === tail) unique = new Map(this.historyPorts);
      for (const step of round.steps) {
        if (step.kind === 'reasoning') continue;
        const id = round.number + ':' + step.id;
        if (step.kind === 'text') add(id + ':text', step.text);
        add(id + ':output', step.output);
      }
      add(round.number + ':conclusion', round.conclusion);
    }
    this.rounds = rounds;
    this.fields = next; // 重连快照删掉的 step 与旧候选在这一帧即失效。
    const ports = [...unique.values()];
    if (ports.length !== this.ports.length || ports.some((port, i) => port.url !== this.ports[i].url)) this.ports = ports;
    return this.ports;
  }
}

type OpenBrowser = (url: string) => Promise<void>;
function browserAddress(raw: string, url: URL): string {
  if (localAddress(url) !== 'listening') return raw;
  url.hostname = url.hostname === '[::]' ? '[::1]' : '127.0.0.1';
  return url.href;
}

/** 地址栏和偏好也走相同校验；mailto 仅限正文的系统浏览器路径。 */
export function previewAddress(raw: string, excluded: readonly number[]): string | undefined {
  const url = parseWebUrl(raw);
  if (!url || !allowedPreviewEndpoint(url)) return;
  if (localAddress(url)) {
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (port === ARMIL_DEV_PORT || excluded.includes(port)) return;
  }
  return browserAddress(raw, url);
}

/** 在点击时重新判定当前连接；普通公网链接保持原行为，不能从正文绕过预览菜单的回环限制。 */
export function scopedPreview(isLocal: () => boolean) {
  const remote = () => new Error('地址来自远端主机，只能复制，不能在本机打开。');
  return {
    get canOpen(): boolean { return isLocal(); },
    address(raw: string, excluded: readonly number[]): string {
      if (!isLocal()) throw remote();
      const result = previewAddress(raw, excluded);
      if (!result) throw new Error('请输入有效的 HTTP 或 HTTPS 预览地址');
      return result;
    },
    copyOnly(raw: string): boolean {
      if (isLocal() || /^mailto:/i.test(raw)) return false;
      const url = parseWebUrl(raw);
      // 未通过 URL 校验的远端正文也不能回落到浏览器原生菜单或中键导航。
      return !url || !!localAddress(url);
    },
    async open(raw: string, openBrowser: OpenBrowser, coreUrl?: string): Promise<void> {
      if (!isLocal()) throw remote();
      if (!candidate(raw, corePort(coreUrl))) throw new Error('此地址不能用于预览');
      await openBrowser(browserAddress(raw, new URL(raw)));
    },
    async openLink(raw: string, openBrowser: OpenBrowser): Promise<void> {
      if (/^mailto:/i.test(raw)) return openBrowser(raw);
      const url = parseWebUrl(raw);
      if (!url) throw new Error('链接地址无效');
      if (localAddress(url) && !isLocal()) throw remote();
      await openBrowser(browserAddress(raw, url));
    },
  };
}
