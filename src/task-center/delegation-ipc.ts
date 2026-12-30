/**
 * 驾驶舱协作 File-Box 原子文件 IPC 协议（CD-01）。
 *
 * 三引擎隔离探针实测结论（2026-12-04）：
 * - Codex workspace-write (networkAccess: false) 会拦截 Loopback HTTP 与 Unix Domain Socket (EPERM)；
 * - 控制目录 File-Box (writableRoots: [collabDir]) 在 Claude / Codex / agy 三家均零网络、零弹窗畅通。
 *
 * 协议：
 * - 客户端原子写入 `<dir>/<reqId>.req.json`（先写 `.tmp` 再 `rename`），轮询等待 `<dir>/<reqId>.res.json`；
 * - 宿主核心轮询 `<dir>` 消费 `.req.json`，校验 `nonce` 后串行处理并原子写回 `<reqId>.res.json`；
 * - 定期回收超过 TTL 的已处理请求/响应文件，避免控制目录堆积。
 */
import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import type { DeliverIpcParams, PlanStepIpcParams, PlanSubmitIpcParams } from './collaboration-v4.js';
import {
  COLLABORATION_COMPLEXITIES,
  COLLABORATION_DECISION_STAGES,
  type DelegationMode,
} from './delegation.js';

function safeEqualString(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const bufA = Buffer.from(actual, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export type DelegationIpcAction = 'delegate' | 'agents' | 'status' | 'receipt' | 'plan' | 'plan_step' | 'deliver' | 'decide';

export const DecisionAgentChoiceSchema = z.object({
  agentId: z.string().trim().min(1).max(64),
  agentName: z.string().trim().min(1).max(120).optional(),
  engine: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  role: z.string().trim().min(1).max(120).optional(),
  reason: z.string().trim().min(1).max(400),
  selected: z.boolean().optional(),
}).strict();

export const DecisionIpcSchema = z.object({
  stage: z.enum(COLLABORATION_DECISION_STAGES),
  decision: z.string().trim().min(1).max(240),
  rationale: z.string().trim().min(1).max(2000),
  complexity: z.enum(COLLABORATION_COMPLEXITIES).optional(),
  agentChoices: z.array(DecisionAgentChoiceSchema).max(8).optional(),
  evidence: z.array(z.string().trim().min(1).max(300)).max(12).optional(),
  delegationId: z.string().trim().min(1).max(128).optional(),
}).strict();
export type DecisionIpcParams = z.infer<typeof DecisionIpcSchema>;

export const FindingSchema = z.object({
  decision: z.enum(['adopted', 'rejected', 'pending']), evidence: z.string().trim().min(1).max(500),
  reason: z.string().trim().min(1).max(1000), verification: z.string().trim().min(1).max(500).optional(),
}).strict();

// 父 Agent 只可提交本会话的处理回执，不允许它选择控制动作或自报操作者。
export const ReceiptSchema = z.object({
  delegationId: z.string().min(1).max(128), revision: z.number().int().positive(),
  runNo: z.number().int().positive(), attemptNo: z.number().int().positive(),
  findings: z.array(FindingSchema).min(1).max(100),
}).strict();
export type DelegationReceipt = z.infer<typeof ReceiptSchema>;

export interface DelegationIpcDelegateParams {
  intent?: string;
  expected?: string;
  evidence?: string;
  to?: string;
  title?: string;
  task: string;
  reason?: string;
  mode?: DelegationMode;
  model?: string;
  effort?: string;
  files?: string[];
  includeContext?: boolean;
  continueDelegationId?: string;
  /** v4 全流程闭环：关联已批准方案中的子任务 ID */
  subtaskId?: string;
}

export interface DelegationIpcStatusParams {
  delegationId?: string;
}

export type DelegationIpcParams =
  | DelegationIpcDelegateParams
  | DelegationIpcStatusParams
  | DelegationReceipt
  | PlanSubmitIpcParams
  | PlanStepIpcParams
  | DeliverIpcParams
  | DecisionIpcParams;

export interface DelegationIpcRequest {
  version: 1;
  requestId: string;
  nonce: string;
  stageId: string;
  action: DelegationIpcAction;
  params?: DelegationIpcParams;
  createdAt: string;
}

export interface DelegationIpcResponse {
  ok: boolean;
  requestId: string;
  code?: string;
  error?: string;
  data?: Record<string, unknown>;
}

export function writeJsonAtomic(filePath: string, payload: unknown, mode = 0o600): void {
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode });
  renameSync(tmp, filePath);
}

export function ensureCollabDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export interface FileBoxClientOptions {
  dir: string;
  nonce: string;
  stageId: string;
  timeoutMs?: number;
  pollMs?: number;
}

/** 供测试或 Node 客户端向指定 File-Box 目录发送一次请求并等待响应 */
export async function sendFileBoxRequest(
  options: FileBoxClientOptions,
  action: DelegationIpcAction,
  params?: DelegationIpcParams,
  requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
): Promise<DelegationIpcResponse> {
  const reqPath = join(options.dir, `${requestId}.req.json`);
  const resPath = join(options.dir, `${requestId}.res.json`);
  const request: DelegationIpcRequest = {
    version: 1,
    requestId,
    nonce: options.nonce,
    stageId: options.stageId,
    action,
    ...(params ? { params } : {}),
    createdAt: new Date().toISOString(),
  };
  writeJsonAtomic(reqPath, request, 0o600);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(resPath)) {
      try {
        const parsed = JSON.parse(readFileSync(resPath, 'utf8')) as DelegationIpcResponse;
        return parsed;
      } catch {
        // atomic rename guarantees completeness; retry once if transient
      }
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return {
    ok: false,
    requestId,
    code: 'IPC_TIMEOUT',
    error: `等待核心处理协作请求超时（${timeoutMs}ms），请确认驾驶舱核心正在运行`,
  };
}

export type FileBoxHandler = (
  request: DelegationIpcRequest,
) => Promise<Omit<DelegationIpcResponse, 'requestId'>> | Omit<DelegationIpcResponse, 'requestId'>;

export interface FileBoxWatcherOptions {
  dir: string;
  expectedNonce: string;
  expectedStageId: string;
  pollMs?: number;
  gcTtlMs?: number;
  handler: FileBoxHandler;
}

/**
 * 宿主核心对单个活跃父会话协作目录的 File-Box 监听消费者。
 * - 单飞防重入；
 * - 已写 `.res.json` 的请求绝不重复执行；
 * - 校验 nonce 与 stageId，拒绝跨会话或伪造请求。
 */
export class FileBoxHostWatcher {
  private timer?: ReturnType<typeof setInterval>;
  private pumping = false;
  private closed = false;
  private readonly inFlight = new Set<string>();
  private lastGcAt = 0;

  constructor(private readonly options: FileBoxWatcherOptions) {
    ensureCollabDir(options.dir);
  }

  start(): void {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.options.pollMs ?? 40);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 主动消费一轮目录内待处理请求（便于单测与核心停机前冲刷） */
  async tick(): Promise<void> {
    if (this.closed || this.pumping) return;
    this.pumping = true;
    try {
      let names: string[];
      try {
        names = readdirSync(this.options.dir).filter(name => name.endsWith('.req.json')).sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (this.closed) break;
        const reqId = name.slice(0, -'.req.json'.length);
        if (!reqId || this.inFlight.has(reqId)) continue;
        const reqPath = join(this.options.dir, name);
        const resPath = join(this.options.dir, `${reqId}.res.json`);
        if (existsSync(resPath)) continue;
        this.inFlight.add(reqId);
        try {
          await this.processOne(reqId, reqPath, resPath);
        } finally {
          this.inFlight.delete(reqId);
        }
      }
      this.maybeGc();
    } finally {
      this.pumping = false;
    }
  }

  private async processOne(reqId: string, reqPath: string, resPath: string): Promise<void> {
    let request: DelegationIpcRequest;
    try {
      request = JSON.parse(readFileSync(reqPath, 'utf8')) as DelegationIpcRequest;
    } catch {
      writeJsonAtomic(resPath, {
        ok: false,
        requestId: reqId,
        code: 'INVALID_JSON',
        error: '协作请求 JSON 无法解析',
      } satisfies DelegationIpcResponse);
      return;
    }
    if (request.version !== 1 || typeof request.action !== 'string') {
      writeJsonAtomic(resPath, {
        ok: false,
        requestId: reqId,
        code: 'INVALID_REQUEST',
        error: '协作请求协议版本或动作无效',
      } satisfies DelegationIpcResponse);
      return;
    }
    if (!safeEqualString(request.nonce, this.options.expectedNonce) || request.stageId !== this.options.expectedStageId) {
      writeJsonAtomic(resPath, {
        ok: false,
        requestId: request.requestId || reqId,
        code: 'UNAUTHORIZED',
        error: '协作会话凭据无效或已过期',
      } satisfies DelegationIpcResponse);
      return;
    }
    try {
      const reply = await this.options.handler(request);
      writeJsonAtomic(resPath, {
        ...reply,
        requestId: request.requestId || reqId,
      } satisfies DelegationIpcResponse);
    } catch (error) {
      writeJsonAtomic(resPath, {
        ok: false,
        requestId: request.requestId || reqId,
        code: 'INTERNAL_ERROR',
        error: error instanceof Error ? error.message : String(error),
      } satisfies DelegationIpcResponse);
    }
  }

  private maybeGc(): void {
    const ttlMs = this.options.gcTtlMs ?? 10 * 60_000;
    const now = Date.now();
    if (now - this.lastGcAt < 60_000) return;
    this.lastGcAt = now;
    try {
      for (const name of readdirSync(this.options.dir)) {
        if (!name.endsWith('.req.json') && !name.endsWith('.res.json')) continue;
        const full = join(this.options.dir, name);
        const st = statSync(full);
        if (now - st.mtimeMs > ttlMs) {
          // Only prune req if res also exists (or is very stale)
          if (name.endsWith('.req.json')) {
            const resPath = join(this.options.dir, name.replace(/\.req\.json$/, '.res.json'));
            if (!existsSync(resPath) && now - st.mtimeMs < ttlMs * 3) continue;
          }
          try { unlinkSync(full); } catch {}
        }
      }
    } catch {}
  }
}
