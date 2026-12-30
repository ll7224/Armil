/**
 * 通用推送中继服务（M-CORE-04：Push Relay）
 *
 * - 支持 `none` / `ntfy` / `bark` / `webhook` 四种通道，零 Apple 开发者付费依赖。
 * - 默认开启隐私脱敏（`redacted: true`）：只发 4 位会话呼号与事件类别，绝不外发命令正文、提示词或代码 Diff；
 *   关闭脱敏必须显式传 `confirmFullPreview: true`。
 * - 60 秒桌面活跃静默：桌面端聚焦上报 `/api/v1/desktop/activity` 后的 60s 内暂缓推送，
 *   窗口结束后重新核对事件是否仍待处理；已处理的自动丢弃，仍待处理的补发一次。
 * - SSRF 防护：强制 `https://`、拦截所有非公网 IPv4/IPv6（含 IPv4-mapped IPv6、CGNAT、Link-Local、回环与内网域名）、
 *   发请求前解析全部 DNS 地址并校验公网属性、生产连接绑定已校验 IP 防止 DNS 重绑定、禁止跟随 3xx 重定向、5s 超时。
 */
import type { DatabaseSync } from 'node:sqlite';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { DelegationRecord } from './delegation.js';
import type { SessionGoalStatus } from './session.js';
import type { HostIdentityService } from './host-identity.js';
import {
  approvalDedupKey,
  delegationApprovalDedupKey,
  goalAttentionDedupKey,
  planApprovalDedupKey,
  questionDedupKey,
} from './steward/attention-key.js';

const SETTINGS_KEY = 'push_relay';
const MAX_SEEN_KEYS = 500;
const MAX_DEFERRED_EVENTS = 200;
const REQUEST_TIMEOUT_MS = 5000;

export type PushRelayProvider = 'none' | 'ntfy' | 'bark' | 'webhook';

export type MobilePushEventKind =
  | 'approval'
  | 'question'
  | 'review'
  | 'interrupted'
  | 'goal_attention'
  | 'delegation_approval';

/** 与 desktop/src/notifications.ts 对齐的真实 Goal 受阻状态集合 */
export const GOAL_ATTENTION_STATUSES: ReadonlySet<SessionGoalStatus> = new Set<SessionGoalStatus>([
  'blocked',
  'usageLimited',
  'budgetLimited',
]);

export interface MobilePushEvent {
  key: string;
  workItemId: string;
  stageId?: string;
  kind: MobilePushEventKind;
  summary?: string;
}

export interface StoredPushRelaySettings {
  provider: PushRelayProvider;
  serverUrl: string;
  topic: string;
  secret: string; // ntfy bearer token / bark deviceKey / webhook bearer token
  redacted: boolean;
  includeHostName: boolean;
  suppressWhenDesktopActiveSeconds: number;
}

export interface PublicPushRelaySettings {
  provider: PushRelayProvider;
  serverUrl: string;
  topic: string;
  hasSecret: boolean;
  secretPreview: string;
  redacted: boolean;
  includeHostName: boolean;
  suppressWhenDesktopActiveSeconds: number;
}

export interface PushRelayPatchInput {
  provider?: PushRelayProvider;
  serverUrl?: string;
  topic?: string;
  secret?: string;
  clearSecret?: boolean;
  redacted?: boolean;
  confirmFullPreview?: boolean;
  includeHostName?: boolean;
  suppressWhenDesktopActiveSeconds?: number;
}

export interface PushRelaySendResult {
  ok: boolean;
  outcome: 'sent' | 'disabled' | 'duplicate' | 'suppressed_desktop_active' | 'suppressed_focus' | 'not_actionable' | 'failed';
  provider: PushRelayProvider;
  status?: number;
  latencyMs?: number;
  error?: string;
}

export interface ResolvedHostAddress {
  address: string;
  family: 4 | 6;
}

export class PushRelayError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export interface PushRelayOptions {
  db: DatabaseSync;
  hostIdentity?: Pick<HostIdentityService, 'getHostId' | 'getDisplayName'>;
  fetchImpl?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<ResolvedHostAddress[]>;
  /** 静默窗口结束后复查事件是否仍待处理；返回 false 时静默丢弃不再补发 */
  isStillActionable?: (event: MobilePushEvent) => boolean;
  /** 设为 true 时在立即发送前也调用 isStillActionable 复核（防止另一端已提前回答的竞态推送） */
  recheckBeforeDispatch?: boolean;
  /** 可选专注静默窗口判定：返回 true 时暂缓推送且不写入 seen，窗口结束后重新核对 */
  isFocusActive?: (event: MobilePushEvent) => boolean;
  /** 可选专注静默剩余毫秒数，用于准确安排专注结束后的延迟补发定时器 */
  remainingFocusQuietMs?: () => number;
  /** 可选持久化分通道（push_relay）去重查询与写入，仅隔离本通道，不受 steward 通道影响 */
  isAlreadySeen?: (key: string) => boolean;
  recordSeen?: (event: MobilePushEvent) => void;
  allowLoopbackHttp?: boolean;
  /** 单次投递（含 DNS + 连接 + TLS + 响应）整体截止时间，默认 5000ms */
  requestTimeoutMs?: number;
  now?: () => number;
}

const DEFAULT_SETTINGS: StoredPushRelaySettings = {
  provider: 'none',
  serverUrl: '',
  topic: '',
  secret: '',
  redacted: true,
  includeHostName: false,
  suppressWhenDesktopActiveSeconds: 60,
};

const REDACTED_KIND_TEXT: Record<MobilePushEventKind, string> = {
  approval: 'Approval needed',
  question: 'Question waiting',
  review: 'Ready for review',
  interrupted: 'Session interrupted',
  goal_attention: 'Goal needs attention',
  delegation_approval: 'Sub-task approval needed',
};

export function callsignOf(workItemId: string): string {
  const clean = workItemId.replace(/[^a-zA-Z0-9]/g, '');
  return (clean.slice(-4) || workItemId.slice(0, 4) || 'task').toLowerCase();
}

export function armilDeepLink(workItemId: string, kind: MobilePushEventKind, hostId?: string): string {
  const base = `armil://session/${encodeURIComponent(workItemId)}?event=${encodeURIComponent(kind)}`;
  return hostId ? `${base}&host=${encodeURIComponent(hostId)}` : base;
}

/** 仅纯 ASCII 可打印字符走 X-Title Header；含非 ASCII（如 `·`、重音字符、中文、Emoji）一律走 ntfy 原生 UTF-8 JSON 发布，防止 Go ntfy 解析 Latin-1 乱码或 Node 抛 ERR_INVALID_CHAR */
function hasNonHeaderSafeChars(value: string): boolean {
  return /[^\x20-\x7e]/.test(value);
}

function unbracketHost(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isLoopbackHost(hostname: string): boolean {
  const h = unbracketHost(hostname).replace(/\.$/, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isPublicIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return false; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

function parseIpv6Groups(raw: string): number[] | null {
  if (raw.includes('%')) return null; // reject zone-scoped link-local addresses
  const lower = raw.toLowerCase();
  const doubleColonParts = lower.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes('.')) {
        const octets = tok.split('.').map(v => (/^\d+$/.test(v) ? Number(v) : -1));
        if (octets.length !== 4 || octets.some(n => n < 0 || n > 255)) return null;
        out.push((octets[0]! << 8) | octets[1]!);
        out.push((octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0]!, false);
  const right = parseSide(doubleColonParts[1]!, true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 严格判断 IPv4 / IPv6（含 IPv4-mapped IPv6）是否为公网单播地址 */
export function isPublicIpAddress(ip: string): boolean {
  const clean = unbracketHost(ip);
  const family = isIP(clean);
  if (family === 4) {
    const octets = clean.split('.').map(Number);
    if (octets.length !== 4) return false;
    return isPublicIpv4Octets(octets[0]!, octets[1]!, octets[2]!, octets[3]!);
  }
  if (family === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return false;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    // IPv4-mapped IPv6 ::ffff:a.b.c.d -> 校验内嵌 IPv4
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPublicIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
    }
    // 仅放行全局单播 2000::/3，并排除 Teredo / 6to4 / 文档 / 基准 / ORCHID
    if (g0 < 0x2000 || g0 > 0x3fff) return false;
    if (g0 === 0x2002) return false; // 6to4
    if (g0 === 0x2001) {
      if (g1 === 0x0000) return false; // Teredo 2001::/32
      if (g1 === 0x0db8) return false; // Documentation 2001:db8::/32
      if (g1 === 0x0002 && g2 === 0x0000) return false; // Benchmarking 2001:2::/48
      if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return false; // ORCHID
    }
    return true;
  }
  return false;
}

function isBlockedPrivateHostname(hostname: string): boolean {
  const clean = unbracketHost(hostname).replace(/\.$/, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.localhost')) return true;
  if (clean.endsWith('.local') || clean.endsWith('.localdomain') || clean.endsWith('.internal') || clean.endsWith('.home.arpa')) {
    return true;
  }
  // 无点号的单段主机名（非 IP 字面量）通常指向内网主机
  if (isIP(clean) === 0 && !clean.includes('.')) return true;
  return false;
}

export function validatePushRelayUrl(raw: string, allowLoopbackHttp: boolean): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PushRelayError(400, '推送服务地址无效，请填写合法的 https:// 地址');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackAllowed = allowLoopbackHttp && isLoopbackHost(parsed.hostname);
  const isLoopbackHttp = isLoopbackAllowed && parsed.protocol === 'http:';
  if (!isHttps && !isLoopbackHttp) {
    throw new PushRelayError(400, '推送服务地址必须使用 https://');
  }
  if (parsed.username || parsed.password) {
    throw new PushRelayError(400, '推送服务地址不得包含内嵌账号密码');
  }
  if (parsed.hash) {
    throw new PushRelayError(400, '推送服务地址不得包含锚点');
  }

  const host = unbracketHost(parsed.hostname);
  if (!isLoopbackAllowed) {
    if (isIP(host) !== 0) {
      if (!isPublicIpAddress(host)) {
        throw new PushRelayError(400, '推送服务地址禁止指向本机或内网 IP 地址', 'PUSH_SSRF_BLOCKED');
      }
    } else if (isBlockedPrivateHostname(host)) {
      throw new PushRelayError(400, '推送服务地址禁止指向本机或内网域名', 'PUSH_SSRF_BLOCKED');
    }
  }
  return trimmed.replace(/\/+$/, '');
}

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length >= 8) return `••••${secret.slice(-4)}`;
  return '••••';
}

export interface PushCandidateInput {
  workItemId: string;
  stageId?: string;
  archived?: boolean;
  attempt: number;
  sessionState: string;
  waitingForDelegations?: boolean;
  childDelegation?: Pick<DelegationRecord, 'effectivePermissionMode' | 'task'>;
  pendingApproval?: { id: string; tool: string; detail?: string };
  pendingQuestion?: { id: string; prompt?: string };
  pendingDelegationApproval?: { delegationId: string; approvalId: string; title: string; tool?: string; detail?: string };
  pendingPlanApproval?: { chainId: string; planVersion: number; goalSummary: string; riskLevel: string; escalationReasons?: string[] };
  goal?: { status: SessionGoalStatus; objective: string; statusDetail?: string; updatedAt: string };
  /** 兼容旧调用方的布尔开关（优先使用带类型约束的 goal 字段） */
  goalNeedsAttention?: boolean;
  goalObjective?: string;
  roundNumber?: number;
}

/** 从驾驶舱会话状态提取移动端推送候选（与 desktop/src/notifications.ts 语义对齐） */
export function extractCockpitPushCandidate(input: PushCandidateInput): MobilePushEvent | undefined {
  if (input.archived || input.sessionState === 'accepted' || input.sessionState === 'elsewhere') {
    return undefined;
  }
  const baseStage = input.stageId ? { stageId: input.stageId } : {};
  if (input.pendingApproval) {
    return {
      key: approvalDedupKey(input.workItemId, input.attempt, input.pendingApproval.id),
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'approval',
      summary: input.pendingApproval.detail
        ? `${input.pendingApproval.tool}: ${input.pendingApproval.detail}`
        : input.pendingApproval.tool,
    };
  }
  if (input.pendingPlanApproval) {
    const p = input.pendingPlanApproval;
    const reason = p.escalationReasons?.[0];
    return {
      key: planApprovalDedupKey(input.workItemId, p.chainId, p.planVersion),
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'approval',
      summary: reason ? `方案 v${p.planVersion}（${reason}）：${p.goalSummary}` : `方案 v${p.planVersion} 等待确认：${p.goalSummary}`,
    };
  }
  if (input.pendingDelegationApproval) {
    const d = input.pendingDelegationApproval;
    return {
      key: delegationApprovalDedupKey(input.workItemId, d.delegationId, d.approvalId),
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'delegation_approval',
      summary: d.detail ? `${d.title} · ${d.detail}` : d.title,
    };
  }
  // 全量子任务的文本澄清由主 Agent 接收，不能冒充主会话向用户发推送。真实卡片和人工接管照常通知。
  const child = input.childDelegation;
  if (!input.pendingQuestion && input.sessionState === 'question'
    && child?.effectivePermissionMode === 'bypassPermissions' && child.task?.owner !== 'user') return undefined;
  if (input.pendingQuestion || input.sessionState === 'question') {
    const qid = input.pendingQuestion?.id ?? (input.roundNumber ?? 0);
    return {
      key: questionDedupKey(input.workItemId, input.attempt, qid),
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'question',
      summary: input.pendingQuestion?.prompt,
    };
  }
  if (input.goal && GOAL_ATTENTION_STATUSES.has(input.goal.status)) {
    return {
      key: goalAttentionDedupKey(input.workItemId, input.attempt, input.goal.status, input.goal.updatedAt),
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'goal_attention',
      summary: input.goal.statusDetail || input.goal.objective,
    };
  }
  if (input.goalNeedsAttention) {
    return {
      key: `${input.workItemId}:${input.attempt}:goal_attention:r${input.roundNumber ?? 0}`,
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'goal_attention',
      summary: input.goalObjective,
    };
  }
  if (input.waitingForDelegations && input.sessionState !== 'interrupted') {
    return undefined;
  }
  if (input.sessionState === 'review') {
    return {
      key: `${input.workItemId}:${input.attempt}:review:r${input.roundNumber ?? 0}`,
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'review',
    };
  }
  if (input.sessionState === 'interrupted') {
    return {
      key: `${input.workItemId}:${input.attempt}:interrupted:r${input.roundNumber ?? 0}`,
      workItemId: input.workItemId,
      ...baseStage,
      kind: 'interrupted',
    };
  }
  return undefined;
}

/** 为 DNS 等无法传入 AbortSignal 的异步阶段套上硬截止时间，超时立即拒绝并吞掉迟到结果避免 unhandledRejection */
function withDeadline<T>(promise: Promise<T>, remainingMs: number, message: string): Promise<T> {
  if (remainingMs <= 0) {
    promise.catch(() => undefined);
    return Promise.reject(new Error(message));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, remainingMs);
    timer.unref?.();
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 生产直连传输：将 socket 连接严格绑定到已校验的公网 IP，防止 DNS 重绑定，且拒绝一切 3xx 重定向；使用整体截止定时器覆盖连接/TLS/响应 */
export function postWithPinnedIp(
  urlStr: string,
  pinned: ResolvedHostAddress,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number }> {
  if (timeoutMs <= 0) {
    return Promise.reject(new Error('推送中继请求超时'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val: { ok: boolean; status: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(val);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      reject(err);
    };

    const parsed = new URL(urlStr);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const payloadBuf = Buffer.from(body, 'utf8');
    const customLookup = (
      _hostname: string,
      options: unknown,
      callback: (err: NodeJS.ErrnoException | null, address: string | ResolvedHostAddress[], family?: number) => void,
    ) => {
      if (typeof options === 'object' && options !== null && (options as { all?: boolean }).all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...headers,
          host: parsed.host,
          'content-length': String(payloadBuf.byteLength),
        },
        lookup: customLookup as unknown as typeof http.request extends (o: infer O) => unknown ? O extends { lookup?: infer L } ? L : never : never,
        ...(isHttps ? { servername: unbracketHost(parsed.hostname), rejectUnauthorized: true } : {}),
      },
      res => {
        res.resume();
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          finishReject(new PushRelayError(400, '推送中继不允许 HTTP 重定向', 'PUSH_REDIRECT_BLOCKED'));
          return;
        }
        finishResolve({ ok: status >= 200 && status < 300, status });
      },
    );

    const deadlineTimer = setTimeout(() => {
      req.destroy(new Error(`推送中继请求超时（>${timeoutMs}ms）`));
    }, timeoutMs);
    deadlineTimer.unref?.();
    req.on('error', finishReject);
    req.end(payloadBuf);
  });
}

/**
 * 复用 Push Relay 同等运行时 SSRF 与 DNS 防护：
 * 校验协议/域名/字面量 IP，实时解析全部 A/AAAA 记录并确认全为公网地址，返回可固定连接的 IP。
 */
export async function resolveAndVerifyPublicTarget(
  urlStr: string,
  options: {
    allowLoopbackHttp: boolean;
    remainingMs: number;
    requestTimeoutMs: number;
    resolveHost?: (hostname: string) => Promise<ResolvedHostAddress[]>;
    skipDnsWhenCustomFetch?: boolean;
  },
): Promise<ResolvedHostAddress | undefined> {
  const validated = validatePushRelayUrl(urlStr, options.allowLoopbackHttp);
  const parsed = new URL(validated);
  const host = unbracketHost(parsed.hostname);
  const loopbackAllowed = options.allowLoopbackHttp && isLoopbackHost(host);

  const ipFamily = isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    if (!loopbackAllowed && !isPublicIpAddress(host)) {
      throw new PushRelayError(400, '目标服务地址禁止指向本机或内网 IP 地址', 'PUSH_SSRF_BLOCKED');
    }
    return { address: host, family: ipFamily };
  }

  if (loopbackAllowed) {
    return { address: '127.0.0.1', family: 4 };
  }

  if (options.skipDnsWhenCustomFetch) {
    return undefined;
  }

  const resolver = options.resolveHost ?? (async (h: string) => {
    const records = await dnsLookup(h, { all: true, verbatim: true });
    return records
      .filter(r => r.family === 4 || r.family === 6)
      .map(r => ({ address: r.address, family: r.family as 4 | 6 }));
  });

  const addrs = await withDeadline(
    resolver(host),
    options.remainingMs,
    `目标域名解析超时（>${options.requestTimeoutMs}ms）`,
  );
  if (!addrs.length) {
    throw new PushRelayError(400, '无法解析目标服务域名', 'PUSH_DNS_FAILED');
  }
  for (const addr of addrs) {
    if (!isPublicIpAddress(addr.address)) {
      throw new PushRelayError(400, '目标域名解析到本机或内网地址，已拦截', 'PUSH_SSRF_BLOCKED');
    }
  }
  return addrs[0];
}

export class PushRelayService {
  private readonly db: DatabaseSync;
  private readonly hostIdentity?: Pick<HostIdentityService, 'getHostId' | 'getDisplayName'>;
  private readonly fetchImpl?: typeof fetch;
  private readonly resolveHost?: (hostname: string) => Promise<ResolvedHostAddress[]>;
  private readonly isStillActionable?: (event: MobilePushEvent) => boolean;
  private readonly recheckBeforeDispatch: boolean;
  private isFocusActiveFn?: (event: MobilePushEvent) => boolean;
  private remainingFocusQuietMsFn?: () => number;
  private isAlreadySeenFn?: (key: string) => boolean;
  private recordSeenFn?: (event: MobilePushEvent) => void;
  private readonly allowLoopbackHttp: boolean;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private readonly seenKeys: string[] = [];
  private readonly seenSet = new Set<string>();
  private readonly inFlightKeys = new Set<string>();
  private readonly deferredEvents = new Map<string, MobilePushEvent>();
  private deferredTimer: ReturnType<typeof setTimeout> | undefined;
  private lastDesktopActivityAt = 0;

  constructor(options: PushRelayOptions) {
    this.db = options.db;
    this.hostIdentity = options.hostIdentity;
    this.fetchImpl = options.fetchImpl;
    this.resolveHost = options.resolveHost;
    this.isStillActionable = options.isStillActionable;
    this.recheckBeforeDispatch = Boolean(options.recheckBeforeDispatch);
    this.isFocusActiveFn = options.isFocusActive;
    this.remainingFocusQuietMsFn = options.remainingFocusQuietMs;
    this.isAlreadySeenFn = options.isAlreadySeen;
    this.recordSeenFn = options.recordSeen;
    this.allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
    this.requestTimeoutMs = Math.max(10, Math.trunc(options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS));
    this.now = options.now ?? (() => Date.now());
  }

  /** 绑定管家专注静默窗口与 push_relay 分通道持久化去重（传 undefined 可在销毁时解绑） */
  setStewardAttentionHooks(hooks?: {
    isFocusActive?: (event: MobilePushEvent) => boolean;
    remainingFocusQuietMs?: () => number;
    isAlreadySeen?: (key: string) => boolean;
    recordSeen?: (event: MobilePushEvent) => void;
  }): void {
    this.isFocusActiveFn = hooks?.isFocusActive;
    this.remainingFocusQuietMsFn = hooks?.remainingFocusQuietMs;
    this.isAlreadySeenFn = hooks?.isAlreadySeen;
    this.recordSeenFn = hooks?.recordSeen;
  }

  stop(): void {
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = undefined;
    }
  }

  /** 记录桌面端窗口活跃心跳（仅驻留内存，用于 60 秒桌面静默抑制） */
  recordDesktopActivity(atMs = this.now()): void {
    this.lastDesktopActivityAt = atMs;
    if (this.deferredEvents.size > 0) {
      this.scheduleDeferredFlush();
    }
  }

  private remainingDesktopQuietMs(nowMs = this.now()): number {
    const settings = this.readSettings();
    if (settings.suppressWhenDesktopActiveSeconds <= 0 || this.lastDesktopActivityAt <= 0) return 0;
    const expiresAt = this.lastDesktopActivityAt + settings.suppressWhenDesktopActiveSeconds * 1000;
    return Math.max(0, expiresAt - nowMs);
  }

  isDesktopActive(nowMs = this.now()): boolean {
    return this.remainingDesktopQuietMs(nowMs) > 0;
  }

  getPublicSettings(): PublicPushRelaySettings {
    const s = this.readSettings();
    return {
      provider: s.provider,
      serverUrl: s.serverUrl,
      topic: s.topic,
      hasSecret: Boolean(s.secret),
      secretPreview: maskSecret(s.secret),
      redacted: s.redacted,
      includeHostName: s.includeHostName,
      suppressWhenDesktopActiveSeconds: s.suppressWhenDesktopActiveSeconds,
    };
  }

  /** 远端桌面只读脱敏视图：不回显完整推送目标地址、Topic 与密钥掩码 */
  getRemoteDesktopSettings(): PublicPushRelaySettings {
    const s = this.readSettings();
    return {
      provider: s.provider,
      serverUrl: '',
      topic: '',
      hasSecret: Boolean(s.secret),
      secretPreview: '',
      redacted: s.redacted,
      includeHostName: s.includeHostName,
      suppressWhenDesktopActiveSeconds: s.suppressWhenDesktopActiveSeconds,
    };
  }

  updateSettings(patch: PushRelayPatchInput): PublicPushRelaySettings {
    const current = this.readSettings();
    const nextProvider = patch.provider ?? current.provider;
    const nextRedacted = patch.redacted ?? current.redacted;
    if (nextRedacted === false && patch.redacted === false && patch.confirmFullPreview !== true) {
      throw new PushRelayError(400, '关闭推送脱敏必须显式二次确认（confirmFullPreview: true）', 'CONFIRM_FULL_PREVIEW_REQUIRED');
    }

    let nextServerUrl = patch.serverUrl !== undefined ? patch.serverUrl.trim() : current.serverUrl;
    const nextTopic = patch.topic !== undefined ? patch.topic.trim() : current.topic;
    const nextSuppress = patch.suppressWhenDesktopActiveSeconds !== undefined
      ? Math.max(0, Math.min(600, Math.trunc(patch.suppressWhenDesktopActiveSeconds)))
      : current.suppressWhenDesktopActiveSeconds;

    if (nextProvider === 'ntfy') {
      nextServerUrl = validatePushRelayUrl(nextServerUrl || 'https://ntfy.sh', this.allowLoopbackHttp);
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(nextTopic)) {
        throw new PushRelayError(400, 'ntfy 通道必须提供合法的 topic（字母、数字、._-）');
      }
    } else if (nextProvider === 'bark') {
      nextServerUrl = validatePushRelayUrl(nextServerUrl || 'https://api.day.app', this.allowLoopbackHttp);
    } else if (nextProvider === 'webhook') {
      if (!nextServerUrl) {
        throw new PushRelayError(400, '自定义 Webhook 通道必须提供 https:// 地址');
      }
      nextServerUrl = validatePushRelayUrl(nextServerUrl, this.allowLoopbackHttp);
    } else if (nextServerUrl) {
      nextServerUrl = validatePushRelayUrl(nextServerUrl, this.allowLoopbackHttp);
    }

    // 切换推送通道或变更目标服务地址时，禁止静默沿用旧服务密钥，防止凭据外发到新供应商
    const providerChanged = nextProvider !== current.provider;
    const serverChanged = nextProvider !== 'none'
      && current.provider !== 'none'
      && nextServerUrl !== current.serverUrl;
    const hasExplicitSecret = patch.secret !== undefined && patch.secret.trim() !== '';

    let nextSecret = current.secret;
    if (patch.clearSecret || ((providerChanged || serverChanged) && !hasExplicitSecret)) {
      nextSecret = '';
    } else if (hasExplicitSecret) {
      nextSecret = patch.secret!.trim();
    }

    if (nextProvider === 'bark' && !nextSecret) {
      throw new PushRelayError(400, 'Bark 通道必须提供 deviceKey（secret）');
    }

    const saved: StoredPushRelaySettings = {
      provider: nextProvider,
      serverUrl: nextServerUrl,
      topic: nextTopic,
      secret: nextSecret,
      redacted: nextRedacted,
      includeHostName: patch.includeHostName !== undefined ? Boolean(patch.includeHostName) : current.includeHostName,
      suppressWhenDesktopActiveSeconds: nextSuppress,
    };
    this.writeSettings(saved);
    return this.getPublicSettings();
  }

  /** 分发可行动事件推送（含并发/持久化分通道去重 + 桌面静默与专注窗口延后复查 + 发送前实时复核 + 隐私脱敏） */
  async dispatchEvent(event: MobilePushEvent): Promise<PushRelaySendResult> {
    const settings = this.readSettings();
    if (settings.provider === 'none') {
      return { ok: false, outcome: 'disabled', provider: 'none' };
    }
    if (this.seenSet.has(event.key) || this.inFlightKeys.has(event.key) || this.isAlreadySeenFn?.(event.key)) {
      return { ok: true, outcome: 'duplicate', provider: settings.provider };
    }
    if (this.recheckBeforeDispatch && this.isStillActionable && !this.isStillActionable(event)) {
      this.deferredEvents.delete(event.key);
      return { ok: true, outcome: 'not_actionable', provider: settings.provider };
    }
    if (this.isFocusActiveFn?.(event)) {
      // H1 / P1-1：专注静默期间仅暂缓受管家托管的会话且不写入 seen，按专注剩余时长安排定时器自动复核补发
      this.deferEvent(event);
      return { ok: true, outcome: 'suppressed_focus', provider: settings.provider };
    }
    if (this.isDesktopActive()) {
      // 暂存待静默窗口结束后复查：若仍未处理则补发一次，若桌面已处理则自动丢弃
      this.deferEvent(event);
      return { ok: true, outcome: 'suppressed_desktop_active', provider: settings.provider };
    }

    this.deferredEvents.delete(event.key);
    this.inFlightKeys.add(event.key);
    try {
      const payload = this.buildPayload(event, settings);
      const result = await this.deliver(settings, payload);
      if (result.ok) {
        this.rememberKey(event.key);
        this.recordSeenFn?.(event);
      }
      return result;
    } finally {
      this.inFlightKeys.delete(event.key);
    }
  }

  /** 桌面活跃或专注静默窗口结束后，复查并补发仍待处理的事件 */
  async flushDeferred(): Promise<PushRelaySendResult[]> {
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = undefined;
    }
    if (this.deferredEvents.size === 0) return [];
    if (this.isDesktopActive()) {
      this.scheduleDeferredFlush();
      return [];
    }
    const pending = [...this.deferredEvents.values()];
    this.deferredEvents.clear();
    const results: PushRelaySendResult[] = [];
    let hasFocusDeferred = false;
    for (const event of pending) {
      if (this.seenSet.has(event.key) || this.inFlightKeys.has(event.key) || this.isAlreadySeenFn?.(event.key)) continue;
      if (this.isStillActionable && !this.isStillActionable(event)) continue;
      if (this.isFocusActiveFn?.(event)) {
        this.deferredEvents.set(event.key, event);
        hasFocusDeferred = true;
        continue;
      }
      results.push(await this.dispatchEvent(event));
    }
    if (hasFocusDeferred) this.scheduleDeferredFlush();
    return results;
  }

  /** 发送测试推送（主动触发，跳过 60 秒桌面静默，始终发送脱敏内容；关闭 includeHostName 时不外发主机名） */
  async sendTest(): Promise<PushRelaySendResult> {
    const settings = this.readSettings();
    if (settings.provider === 'none') {
      throw new PushRelayError(400, '请先配置并启用推送通道再发送测试推送', 'PUSH_PROVIDER_DISABLED');
    }
    const hostId = this.hostIdentity?.getHostId();
    const hostLabel = settings.includeHostName ? this.hostIdentity?.getDisplayName().trim().slice(0, 24) : '';
    return this.deliver(settings, {
      title: hostLabel ? `Armil · ${hostLabel} · Test` : 'Armil · Test',
      body: 'Push Relay connected (redacted)',
      deepLink: hostId ? `armil://host?host=${encodeURIComponent(hostId)}` : 'armil://host',
      kind: 'review',
      ...(hostId ? { hostId } : {}),
      ...(hostLabel ? { hostName: hostLabel } : {}),
    });
  }

  private deferEvent(event: MobilePushEvent): void {
    this.deferredEvents.set(event.key, event);
    while (this.deferredEvents.size > MAX_DEFERRED_EVENTS) {
      const oldest = this.deferredEvents.keys().next().value;
      if (oldest === undefined) break;
      this.deferredEvents.delete(oldest);
    }
    this.scheduleDeferredFlush();
  }

  private scheduleDeferredFlush(): void {
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = undefined;
    }
    const desktopMs = this.remainingDesktopQuietMs();
    const focusMs = Math.max(0, this.remainingFocusQuietMsFn?.() ?? 0);
    // 按队列内各条事件的最小等待时长排期：非托管普通会话只等桌面静默结束，不被管家专注窗口误拖延
    let waitMs: number | undefined;
    for (const ev of this.deferredEvents.values()) {
      const evWait = this.isFocusActiveFn?.(ev) ? Math.max(desktopMs, focusMs) : desktopMs;
      waitMs = waitMs === undefined ? evWait : Math.min(waitMs, evWait);
    }
    // 单次 setTimeout 上限 2_147_483_000ms（32 位有符号整数上限），防止超长延迟溢出为 1ms 忙循环
    const delay = Math.min(2_147_483_000, (waitMs ?? desktopMs) + 50);
    this.deferredTimer = setTimeout(() => {
      this.deferredTimer = undefined;
      void this.flushDeferred().catch(() => {});
    }, delay);
    this.deferredTimer.unref?.();
  }

  private buildPayload(
    event: MobilePushEvent,
    settings: Pick<StoredPushRelaySettings, 'redacted' | 'includeHostName'>,
  ): { title: string; body: string; deepLink: string; kind: MobilePushEventKind; hostId?: string; hostName?: string } {
    const tag = callsignOf(event.workItemId);
    const hostId = this.hostIdentity?.getHostId();
    const hostLabel = settings.includeHostName ? this.hostIdentity?.getDisplayName().trim().slice(0, 24) : '';
    const title = hostLabel ? `Armil · ${hostLabel} · #${tag}` : `Armil · #${tag}`;
    const baseText = REDACTED_KIND_TEXT[event.kind];
    const body = settings.redacted || !event.summary?.trim()
      ? baseText
      : `${baseText} — ${event.summary.trim().replace(/\s+/g, ' ').slice(0, 180)}`;
    return {
      title,
      body,
      deepLink: armilDeepLink(event.workItemId, event.kind, hostId),
      kind: event.kind,
      ...(hostId ? { hostId } : {}),
      ...(hostLabel ? { hostName: hostLabel } : {}),
    };
  }

  private async resolveAndVerifyTarget(urlStr: string, remainingMs: number): Promise<ResolvedHostAddress | undefined> {
    const validated = validatePushRelayUrl(urlStr, this.allowLoopbackHttp);
    const parsed = new URL(validated);
    const host = unbracketHost(parsed.hostname);
    const loopbackAllowed = this.allowLoopbackHttp && isLoopbackHost(host);

    const ipFamily = isIP(host);
    if (ipFamily === 4 || ipFamily === 6) {
      if (!loopbackAllowed && !isPublicIpAddress(host)) {
        throw new PushRelayError(400, '推送服务地址禁止指向本机或内网 IP 地址', 'PUSH_SSRF_BLOCKED');
      }
      return { address: host, family: ipFamily };
    }

    if (loopbackAllowed) {
      return { address: '127.0.0.1', family: 4 };
    }

    // 注入测试 fetchImpl 且未显式提供 resolveHost 时，跳过离线 DNS 查询（字面量 IP 与内网域名已由 validatePushRelayUrl 拦截）
    if (this.fetchImpl && !this.resolveHost) {
      return undefined;
    }

    const resolver = this.resolveHost ?? (async (h: string) => {
      const records = await dnsLookup(h, { all: true, verbatim: true });
      return records
        .filter(r => r.family === 4 || r.family === 6)
        .map(r => ({ address: r.address, family: r.family as 4 | 6 }));
    });

    const addrs = await withDeadline(
      resolver(host),
      remainingMs,
      `推送中继域名解析超时（>${this.requestTimeoutMs}ms）`,
    );
    if (!addrs.length) {
      throw new PushRelayError(400, '无法解析推送服务域名', 'PUSH_DNS_FAILED');
    }
    for (const addr of addrs) {
      if (!isPublicIpAddress(addr.address)) {
        throw new PushRelayError(400, '推送服务域名解析到本机或内网地址，已拦截', 'PUSH_SSRF_BLOCKED');
      }
    }
    return addrs[0];
  }

  private async deliver(
    settings: StoredPushRelaySettings,
    payload: { title: string; body: string; deepLink: string; kind: MobilePushEventKind; hostId?: string; hostName?: string },
  ): Promise<PushRelaySendResult> {
    const started = this.now();
    const deadlineWallMs = Date.now() + this.requestTimeoutMs;
    const remainingBudgetMs = () => Math.max(0, deadlineWallMs - Date.now());
    try {
      let url = settings.serverUrl;
      const headers: Record<string, string> = {};
      let body: string;

      if (settings.provider === 'ntfy') {
        if (settings.secret) headers.authorization = `Bearer ${settings.secret}`;
        if (hasNonHeaderSafeChars(payload.title)) {
          // 含中文/Emoji 等非 Latin-1 字符时走 ntfy 原生 UTF-8 JSON Publish，避免 Node HTTP Header 抛 ERR_INVALID_CHAR
          url = settings.serverUrl;
          headers['content-type'] = 'application/json; charset=utf-8';
          body = JSON.stringify({
            topic: settings.topic,
            title: payload.title,
            message: payload.body,
            click: payload.deepLink,
            tags: [payload.kind],
          });
        } else {
          url = `${settings.serverUrl}/${encodeURIComponent(settings.topic)}`;
          headers['content-type'] = 'text/plain; charset=utf-8';
          headers['x-title'] = payload.title;
          headers['x-click'] = payload.deepLink;
          headers['x-tags'] = payload.kind;
          body = payload.body;
        }
      } else if (settings.provider === 'bark') {
        url = `${settings.serverUrl}/push`;
        headers['content-type'] = 'application/json; charset=utf-8';
        body = JSON.stringify({
          device_key: settings.secret,
          title: payload.title,
          body: payload.body,
          url: payload.deepLink,
          group: 'Armil',
        });
      } else {
        // webhook (含自建 APNs Relay)
        headers['content-type'] = 'application/json; charset=utf-8';
        if (settings.secret) headers.authorization = `Bearer ${settings.secret}`;
        body = JSON.stringify({
          source: 'armil-core',
          title: payload.title,
          body: payload.body,
          deepLink: payload.deepLink,
          kind: payload.kind,
          redacted: settings.redacted,
          ...(payload.hostId ? { hostId: payload.hostId } : {}),
          ...(payload.hostName ? { hostName: payload.hostName } : {}),
        });
      }

      const pinned = await this.resolveAndVerifyTarget(url, remainingBudgetMs());
      const httpBudgetMs = remainingBudgetMs();
      if (httpBudgetMs <= 0) {
        throw new Error(`推送中继请求超时（>${this.requestTimeoutMs}ms）`);
      }
      let res: { ok: boolean; status: number };
      if (this.fetchImpl) {
        res = await withDeadline(
          this.fetchImpl(url, {
            method: 'POST',
            headers,
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(httpBudgetMs),
          }),
          httpBudgetMs,
          `推送中继请求超时（>${this.requestTimeoutMs}ms）`,
        );
      } else {
        if (!pinned) {
          throw new PushRelayError(400, '无法确认推送目标网络地址', 'PUSH_DNS_FAILED');
        }
        res = await postWithPinnedIp(url, pinned, headers, body, httpBudgetMs);
      }

      const latencyMs = Math.max(0, this.now() - started);
      if (!res.ok) {
        return {
          ok: false,
          outcome: 'failed',
          provider: settings.provider,
          status: res.status,
          latencyMs,
          error: `推送中继返回 HTTP ${res.status}`,
        };
      }
      return {
        ok: true,
        outcome: 'sent',
        provider: settings.provider,
        status: res.status,
        latencyMs,
      };
    } catch (error) {
      return {
        ok: false,
        outcome: 'failed',
        provider: settings.provider,
        latencyMs: Math.max(0, this.now() - started),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private rememberKey(key: string): void {
    if (this.seenSet.has(key)) return;
    this.seenSet.add(key);
    this.seenKeys.push(key);
    while (this.seenKeys.length > MAX_SEEN_KEYS) {
      const oldest = this.seenKeys.shift();
      if (oldest) this.seenSet.delete(oldest);
    }
  }

  private readSettings(): StoredPushRelaySettings {
    try {
      const row = this.db.prepare('SELECT value_json FROM mobile_host_settings WHERE key = ?')
        .get(SETTINGS_KEY) as { value_json: string } | undefined;
      if (!row) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(row.value_json) as Partial<StoredPushRelaySettings>;
      const provider: PushRelayProvider =
        parsed.provider === 'ntfy' || parsed.provider === 'bark' || parsed.provider === 'webhook'
          ? parsed.provider
          : 'none';
      return {
        provider,
        serverUrl: typeof parsed.serverUrl === 'string' ? parsed.serverUrl : '',
        topic: typeof parsed.topic === 'string' ? parsed.topic : '',
        secret: typeof parsed.secret === 'string' ? parsed.secret : '',
        redacted: parsed.redacted !== false,
        includeHostName: parsed.includeHostName === true,
        suppressWhenDesktopActiveSeconds:
          typeof parsed.suppressWhenDesktopActiveSeconds === 'number'
            ? parsed.suppressWhenDesktopActiveSeconds
            : 60,
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  private writeSettings(settings: StoredPushRelaySettings): void {
    const now = new Date(this.now()).toISOString();
    this.db.prepare(
      `INSERT INTO mobile_host_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(SETTINGS_KEY, JSON.stringify(settings), now);
  }
}
