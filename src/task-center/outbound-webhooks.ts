/**
 * 通用出站 Webhook 原语（支柱 3）：
 * - 零厂商绑定：向任意外部桥接（飞书 / GitLab / GitHub / Slack / 自建服务）发送结构化 JSON 事件；
 * - 安全守卫：复用 Push Relay 同等 SSRF 校验（HTTPS、非私网公网校验、禁 3xx 重定向，显式配置时可放行本机 loopback 桥接）；
 * - 签名与脱敏：配置 secret 时附带 `X-Armil-Signature: sha256=<hmac>`，查询接口永不回显明文密钥；
 * - 幂等与重试：按 `(webhook_id, event_key)` 已送达去重，失败最多退避重试 3 次，落盘投递审计日志。
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  isPublicIpAddress,
  postWithPinnedIp,
  PushRelayError,
  resolveAndVerifyPublicTarget,
  validatePushRelayUrl,
  type ResolvedHostAddress,
} from './push-relay.js';

export const OUTBOUND_WEBHOOK_EVENTS = [
  'queue.dispatched',
  'session.needs_human',
  'session.delivered',
  'session.failed',
] as const;
export type OutboundWebhookEventType = (typeof OUTBOUND_WEBHOOK_EVENTS)[number];
export type OutboundWebhookDispatchEventType = OutboundWebhookEventType | 'webhook.test';

export interface OutboundWebhookRecord {
  id: string;
  label: string;
  url: string;
  events: OutboundWebhookEventType[];
  enabled: boolean;
  hasSecret: boolean;
  secretPreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface OutboundWebhookDeliveryRecord {
  id: string;
  webhookId: string;
  eventType: string;
  eventKey: string;
  status: 'delivered' | 'failed';
  httpStatus?: number;
  attempts: number;
  latencyMs?: number;
  error?: string;
  createdAt: string;
}

export interface OutboundWebhookCreateInput {
  label: string;
  url: string;
  secret?: string;
  events?: OutboundWebhookEventType[];
  enabled?: boolean;
}

export interface OutboundWebhookPatchInput {
  label?: string;
  url?: string;
  secret?: string;
  clearSecret?: boolean;
  events?: OutboundWebhookEventType[];
  enabled?: boolean;
}

export interface OutboundWebhookEventPayload {
  eventType: OutboundWebhookDispatchEventType;
  eventKey: string;
  timestamp?: string;
  hostId?: string;
  hostName?: string;
  data: Record<string, unknown>;
}

export class OutboundWebhookError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'OutboundWebhookError';
  }
}

type DeliveryGuard = (row: { id: string; url: string }) => boolean;

export interface OutboundWebhookServiceOptions {
  db: DatabaseSync;
  fetchImpl?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<ResolvedHostAddress[]>;
  allowLoopbackHttp?: boolean;
  requestTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
  now?: () => number;
}

interface StoredWebhookRow {
  id: string;
  label: string;
  url: string;
  secret: string;
  events_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event_type: string;
  event_key: string;
  status: 'delivered' | 'failed';
  http_status: number | null;
  attempts: number;
  latency_ms: number | null;
  error: string | null;
  created_at: string;
}

const VALID_EVENT_SET = new Set<string>(OUTBOUND_WEBHOOK_EVENTS);
const MAX_DELIVERY_HISTORY = 200;
const MAX_DEDUP_RECORDS = 5_000;
const STALE_IN_FLIGHT_MS = 120_000;
const DISPATCH_CONCURRENCY = 4;

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length >= 8) return `••••${secret.slice(-4)}`;
  return '••••';
}

function normalizeEvents(raw?: readonly string[]): OutboundWebhookEventType[] {
  if (!raw || raw.length === 0) return [...OUTBOUND_WEBHOOK_EVENTS];
  const filtered = [...new Set(raw.filter((e): e is OutboundWebhookEventType => VALID_EVENT_SET.has(e)))];
  if (filtered.length === 0) {
    throw new OutboundWebhookError(400, '至少订阅一个有效的 Webhook 事件类型', 'WEBHOOK_INVALID_EVENTS');
  }
  return filtered;
}

export function signWebhookPayload(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

export class OutboundWebhookService {
  private readonly db: DatabaseSync;
  private readonly fetchImpl?: typeof fetch;
  private readonly resolveHost?: (hostname: string) => Promise<ResolvedHostAddress[]>;
  private readonly allowLoopbackHttp: boolean;
  private readonly requestTimeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly now: () => number;

  constructor(options: OutboundWebhookServiceOptions) {
    this.db = options.db;
    this.fetchImpl = options.fetchImpl;
    this.resolveHost = options.resolveHost;
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? (process.env.ARMIL_ALLOW_LOOPBACK_WEBHOOKS === '1');
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.retryDelaysMs = options.retryDelaysMs ?? [0, 800, 2_500];
    this.now = options.now ?? (() => Date.now());
  }

  private validateUrl(raw: string): string {
    try {
      const cleaned = validatePushRelayUrl(raw, this.allowLoopbackHttp);
      const parsed = new URL(cleaned);
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
      if (!isLoopback && /^\d+\.\d+\.\d+\.\d+$/.test(host) && !isPublicIpAddress(host)) {
        throw new OutboundWebhookError(400, 'Webhook 地址禁止指向私网或内网 IP', 'WEBHOOK_SSRF_BLOCKED');
      }
      return cleaned;
    } catch (error) {
      if (error instanceof OutboundWebhookError) throw error;
      throw new OutboundWebhookError(400, (error as Error).message, 'WEBHOOK_INVALID_URL');
    }
  }

  private toPublic(row: StoredWebhookRow): OutboundWebhookRecord {
    let events: OutboundWebhookEventType[] = [...OUTBOUND_WEBHOOK_EVENTS];
    try {
      const parsed = JSON.parse(row.events_json) as string[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        events = parsed.filter((e): e is OutboundWebhookEventType => VALID_EVENT_SET.has(e));
      }
    } catch { /* fallback to all */ }
    return {
      id: row.id,
      label: row.label,
      url: row.url,
      events,
      enabled: Boolean(row.enabled),
      hasSecret: Boolean(row.secret),
      secretPreview: maskSecret(row.secret),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  list(): OutboundWebhookRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM outbound_webhooks ORDER BY created_at ASC, rowid ASC')
      .all() as unknown as StoredWebhookRow[];
    return rows.map(row => this.toPublic(row));
  }

  get(id: string): OutboundWebhookRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM outbound_webhooks WHERE id = ?')
      .get(id) as StoredWebhookRow | undefined;
    return row ? this.toPublic(row) : undefined;
  }

  create(input: OutboundWebhookCreateInput): OutboundWebhookRecord {
    const label = input.label.trim().slice(0, 80);
    if (!label) throw new OutboundWebhookError(400, 'Webhook 名称不能为空');
    const url = this.validateUrl(input.url);
    const events = normalizeEvents(input.events);
    const secret = input.secret?.trim() ?? '';
    const enabled = input.enabled !== false;
    const id = `wh_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const at = new Date(this.now()).toISOString();
    this.db.prepare(
      `INSERT INTO outbound_webhooks (id, label, url, secret, events_json, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, label, url, secret, JSON.stringify(events), enabled ? 1 : 0, at, at);
    return this.get(id)!;
  }

  update(id: string, patch: OutboundWebhookPatchInput): OutboundWebhookRecord {
    const existing = this.db
      .prepare('SELECT * FROM outbound_webhooks WHERE id = ?')
      .get(id) as StoredWebhookRow | undefined;
    if (!existing) throw new OutboundWebhookError(404, `Webhook 不存在：${id}`);
    const nextLabel = patch.label !== undefined ? patch.label.trim().slice(0, 80) : existing.label;
    if (!nextLabel) throw new OutboundWebhookError(400, 'Webhook 名称不能为空');
    const nextUrl = patch.url !== undefined ? this.validateUrl(patch.url) : existing.url;
    const urlChanged = nextUrl !== existing.url;
    let nextSecret = existing.secret;
    if (patch.clearSecret || (urlChanged && !patch.secret?.trim())) {
      nextSecret = '';
    } else if (patch.secret !== undefined && patch.secret.trim()) {
      nextSecret = patch.secret.trim();
    }
    const nextEvents = patch.events !== undefined
      ? normalizeEvents(patch.events)
      : (JSON.parse(existing.events_json) as OutboundWebhookEventType[]);
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : Boolean(existing.enabled);
    const at = new Date(this.now()).toISOString();
    this.db.prepare(
      `UPDATE outbound_webhooks
       SET label = ?, url = ?, secret = ?, events_json = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextLabel, nextUrl, nextSecret, JSON.stringify(nextEvents), nextEnabled ? 1 : 0, at, id);
    return this.get(id)!;
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM outbound_webhooks WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  listDeliveries(limit = 50): OutboundWebhookDeliveryRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare('SELECT * FROM outbound_webhook_deliveries ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(safeLimit) as unknown as DeliveryRow[];
    return rows.map(row => ({
      id: row.id,
      webhookId: row.webhook_id,
      eventType: row.event_type,
      eventKey: row.event_key,
      status: row.status,
      ...(row.http_status != null ? { httpStatus: row.http_status } : {}),
      attempts: row.attempts,
      ...(row.latency_ms != null ? { latencyMs: row.latency_ms } : {}),
      ...(row.error != null ? { error: row.error } : {}),
      createdAt: row.created_at,
    }));
  }

  async sendTest(id: string, meta?: { hostId?: string; hostName?: string }): Promise<OutboundWebhookDeliveryRecord> {
    const row = this.db
      .prepare('SELECT * FROM outbound_webhooks WHERE id = ?')
      .get(id) as StoredWebhookRow | undefined;
    if (!row) throw new OutboundWebhookError(404, `Webhook 不存在：${id}`);
    return this.deliverToRow(row, {
      eventType: 'webhook.test',
      eventKey: `test:${id}:${this.now()}`,
      hostId: meta?.hostId,
      hostName: meta?.hostName,
      data: { message: 'Armil outbound webhook test event' },
    }, 1);
  }

  /**
   * 原子领取 `(webhook_id, event_key)` 投递权（独立于 200 条展示日志，防止并发重发及裁剪后重发）：
   * - 已送达（`delivered`）直接跳过；
   * - 未过期 `in_flight` 跳过避免并发重复投递；
   * - 超时陈旧的 `in_flight`（进程崩溃遗留）允许接管重试。
   */
  private claimDeliveryKey(webhookId: string, eventKey: string): boolean {
    const nowMs = this.now();
    const at = new Date(nowMs).toISOString();
    const inserted = this.db.prepare(
      `INSERT OR IGNORE INTO outbound_webhook_dedup (webhook_id, event_key, status, created_at, updated_at)
       VALUES (?, ?, 'in_flight', ?, ?)`,
    ).run(webhookId, eventKey, at, at);
    if (Number(inserted.changes ?? 0) > 0) return true;

    const existing = this.db.prepare(
      'SELECT status, updated_at FROM outbound_webhook_dedup WHERE webhook_id = ? AND event_key = ?',
    ).get(webhookId, eventKey) as { status: 'in_flight' | 'delivered'; updated_at: string } | undefined;
    if (!existing) return false;
    if (existing.status === 'delivered') return false;
    const ageMs = nowMs - Date.parse(existing.updated_at);
    if (Number.isFinite(ageMs) && ageMs < STALE_IN_FLIGHT_MS) return false;

    const taken = this.db.prepare(
      `UPDATE outbound_webhook_dedup SET updated_at = ? WHERE webhook_id = ? AND event_key = ? AND status = 'in_flight' AND updated_at = ?`,
    ).run(at, webhookId, eventKey, existing.updated_at);
    return Number(taken.changes ?? 0) > 0;
  }

  private finalizeDeliveryKey(webhookId: string, eventKey: string, delivered: boolean): void {
    const at = new Date(this.now()).toISOString();
    try {
      if (delivered) {
        this.db.prepare(
          `UPDATE outbound_webhook_dedup SET status = 'delivered', updated_at = ? WHERE webhook_id = ? AND event_key = ?`,
        ).run(at, webhookId, eventKey);
        this.db.prepare(
          `DELETE FROM outbound_webhook_dedup
           WHERE rowid NOT IN (SELECT rowid FROM outbound_webhook_dedup ORDER BY updated_at DESC, rowid DESC LIMIT ?)`,
        ).run(MAX_DEDUP_RECORDS);
      } else {
        this.db.prepare(
          `DELETE FROM outbound_webhook_dedup WHERE webhook_id = ? AND event_key = ? AND status = 'in_flight'`,
        ).run(webhookId, eventKey);
      }
    } catch { /* ignore cleanup race */ }
  }

  /** 向所有已启用且订阅该事件的 Webhook 有限并发分发（已送达或投递中的 eventKey 自动幂等跳过） */
  async dispatch(event: OutboundWebhookEventPayload, isAllowed?: DeliveryGuard): Promise<OutboundWebhookDeliveryRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM outbound_webhooks WHERE enabled = 1 ORDER BY created_at ASC')
      .all() as unknown as StoredWebhookRow[];
    const matching = rows.filter(row => {
      if (event.eventType === 'webhook.test') return true;
      try {
        const events = JSON.parse(row.events_json) as string[];
        return Array.isArray(events) && events.includes(event.eventType);
      } catch {
        return false;
      }
    });
    const claimed = matching.filter(row => {
      const legacyDelivered = this.db
        .prepare("SELECT 1 FROM outbound_webhook_deliveries WHERE webhook_id = ? AND event_key = ? AND status = 'delivered' LIMIT 1")
        .get(row.id, event.eventKey);
      if (legacyDelivered || (isAllowed && !isAllowed({ id:row.id, url:row.url }))) return false;
      return this.claimDeliveryKey(row.id, event.eventKey);
    });
    if (claimed.length === 0) return [];

    const results: OutboundWebhookDeliveryRecord[] = [];
    for (let i = 0; i < claimed.length; i += DISPATCH_CONCURRENCY) {
      const slice = claimed.slice(i, i + DISPATCH_CONCURRENCY);
      const settled = await Promise.all(slice.map(async row => {
        const rec = await this.deliverToRow(row, event, undefined, isAllowed);
        this.finalizeDeliveryKey(row.id, event.eventKey, rec.status === 'delivered');
        return rec;
      }));
      results.push(...settled);
    }
    return results;
  }

  private async deliverToRow(
    row: StoredWebhookRow,
    event: OutboundWebhookEventPayload,
    maxAttempts = Math.max(1, this.retryDelaysMs.length),
    isAllowed?: DeliveryGuard,
  ): Promise<OutboundWebhookDeliveryRecord> {
    const deliveryId = `whd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const timestamp = event.timestamp ?? new Date(this.now()).toISOString();
    const body = JSON.stringify({
      source: 'armil-core',
      deliveryId,
      event: event.eventType,
      eventKey: event.eventKey,
      timestamp,
      ...(event.hostId ? { hostId: event.hostId } : {}),
      ...(event.hostName ? { hostName: event.hostName } : {}),
      data: event.data,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'x-armil-event': event.eventType,
      'x-armil-delivery': deliveryId,
      'x-armil-timestamp': timestamp,
    };
    if (row.secret) {
      headers['x-armil-signature'] = signWebhookPayload(row.secret, body);
    }

    let lastStatus: number | undefined;
    let lastError: string | undefined;
    let delivered = false;
    let attempts = 0;
    const started = this.now();

    const allowed = () => {
      if (!isAllowed) return true;
      const live = this.db.prepare('SELECT id,url FROM outbound_webhooks WHERE id=? AND enabled=1').get(row.id);
      return live?.url === row.url && isAllowed({ id:row.id, url:live.url });
    };
    for (let i = 0; i < maxAttempts; i++) {
      const delay = this.retryDelaysMs[i] ?? 0;
      if (i > 0 && delay > 0) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      if (!allowed()) { lastError = '外发授权或地址已变更'; break; }
      attempts = i + 1;
      const attemptDeadline = Date.now() + this.requestTimeoutMs;
      const remainingMs = () => Math.max(0, attemptDeadline - Date.now());
      try {
        // P1-01：每次投递（含重试）均重新做运行时 DNS 公网解析校验并绑定公网 IP，防止 DNS 重绑定绕过
        const pinned = await resolveAndVerifyPublicTarget(row.url, {
          allowLoopbackHttp: this.allowLoopbackHttp,
          remainingMs: remainingMs(),
          requestTimeoutMs: this.requestTimeoutMs,
          resolveHost: this.resolveHost,
          skipDnsWhenCustomFetch: Boolean(this.fetchImpl && !this.resolveHost),
        });
        if (!allowed()) { lastError = '外发授权或地址已变更'; break; }
        const httpBudgetMs = remainingMs();
        if (httpBudgetMs <= 0) {
          throw new Error(`Webhook 请求超时（>${this.requestTimeoutMs}ms）`);
        }
        let res: { ok: boolean; status: number };
        if (this.fetchImpl) {
          res = await this.fetchImpl(row.url, {
            method: 'POST',
            headers,
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(httpBudgetMs),
          });
        } else {
          if (!pinned) {
            throw new OutboundWebhookError(400, '无法确认 Webhook 目标网络地址', 'WEBHOOK_DNS_FAILED');
          }
          res = await postWithPinnedIp(row.url, pinned, headers, body, httpBudgetMs);
        }
        lastStatus = res.status;
        if (res.ok) {
          delivered = true;
          lastError = undefined;
          break;
        }
        lastError = `HTTP ${res.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        // SSRF / 禁止重定向类安全拦截不重试，直接失败
        if (error instanceof PushRelayError && (error.code === 'PUSH_SSRF_BLOCKED' || error.code === 'PUSH_REDIRECT_BLOCKED')) {
          break;
        }
        if (error instanceof OutboundWebhookError && error.code === 'WEBHOOK_SSRF_BLOCKED') {
          break;
        }
      }
    }

    const latencyMs = Math.max(0, this.now() - started);
    const createdAt = new Date(this.now()).toISOString();
    const record: OutboundWebhookDeliveryRecord = {
      id: deliveryId,
      webhookId: row.id,
      eventType: event.eventType,
      eventKey: event.eventKey,
      status: delivered ? 'delivered' : 'failed',
      ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
      attempts,
      latencyMs,
      ...(lastError ? { error: lastError.slice(0, 500) } : {}),
      createdAt,
    };
    try {
      this.db.prepare(
        `INSERT INTO outbound_webhook_deliveries (id, webhook_id, event_type, event_key, status, http_status, attempts, latency_ms, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.webhookId,
        record.eventType,
        record.eventKey,
        record.status,
        record.httpStatus ?? null,
        record.attempts,
        record.latencyMs ?? null,
        record.error ?? null,
        record.createdAt,
      );
      this.db.prepare(
        `DELETE FROM outbound_webhook_deliveries
         WHERE id NOT IN (SELECT id FROM outbound_webhook_deliveries ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
      ).run(MAX_DELIVERY_HISTORY);
    } catch {
      // Ignore dedup race if concurrent worker already logged delivery
    }
    return record;
  }
}
