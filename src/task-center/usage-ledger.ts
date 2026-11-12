/**
 * 模型用量账本 (Usage Ledger)
 *
 * 只统计、不限额（D21）：
 * 1. 每次经模型代理或供应商诊断的调用写一行 model_usage，记录 token、供应商、项目、阶段与尝试；
 * 2. 费用按官方价格表折算（微美元整数）；模型不在表中或响应缺少用量时 cost_micros 为 NULL，SUM 自动跳过，不记作 $0；
 * 3. 不预留、不封禁、不因费用暂停任何调用；单次尝试的合计供执行异常提醒使用。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ModelProvider } from './config.js';
import { microsToUsd, type NormalizedUsage } from './model-usage.js';

/** 一次调用的归属：哪个项目、哪个工作项的哪个阶段的第几次尝试 */
export interface UsageAttribution {
  projectId?: string;
  scope?: 'project' | 'coordination';
  conversationId?: string;
  messageId?: string;
  workItemId?: string;
  stageId?: string;
  connectionId?: string;
  attempt?: number;
}

/** 写入账本的一条用量记录 */
export interface UsageRecord extends UsageAttribution {
  provider: ModelProvider;
  model: string;
  statusCode: number;
  usage: NormalizedUsage;
  /** 按官方价折算的费用（微美元）；模型不在官方价格表中或没有用量时为 null */
  costMicros: number | null;
  /** metered：按响应用量统计；estimated：连接中断，只有部分用量；unmeterable：成功响应却没有用量 */
  metering: 'metered' | 'estimated' | 'unmeterable';
}

/** 一组调用的 token 合计 */
export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** 用量汇总；costUsd 只含能按官方价折算的调用，unpriced 单独列出费用未知的调用（无单价或无用量） */
export interface UsageTotals {
  calls: number;
  costUsd: number;
  /** 全部调用的 token 合计（含费用未知的调用），供展示总用量与缓存率 */
  tokens: TokenTotals;
  /** 响应缺少用量、只能标记为无法计量的调用数 */
  unmeterableCalls: number;
  unpriced: TokenTotals & { calls: number };
}

/** 项目用量概览（对外接口用美元表示） */
export interface ProjectUsageSummary extends UsageTotals {
  projectId: string;
  global: UsageTotals;
  /** 最近的调用记录（新的在前） */
  recent: Array<Omit<UsageRecord, 'usage' | 'costMicros'> & NormalizedUsage & { costUsd: number | null; createdAt: string }>;
}

/** 用量总览：所有项目合计 + 各项目合计（只含有调用记录的项目） */
export interface UsageOverview {
  global: UsageTotals;
  coordination: UsageTotals;
  projects: Array<UsageTotals & { projectId: string }>;
}

/** 单次执行尝试的合计，供执行异常提醒判断 */
export interface AttemptTotals {
  costMicros: number;
  tokens: number;
  unpricedCalls: number;
}

export class UsageLedger {
  constructor(private readonly db: DatabaseSync) {}

  /** 写入一次调用的用量 */
  record(record: UsageRecord): void {
    this.db.prepare(`
      INSERT INTO model_usage (project_id, work_item_id, stage_id, connection_id, attempt, provider, model, status_code,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_micros, metering, created_at, scope, conversation_id, message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.projectId ?? null, record.workItemId ?? null, record.stageId ?? null, record.connectionId ?? null, record.attempt ?? null,
      record.provider, record.model, record.statusCode,
      record.usage.inputTokens, record.usage.outputTokens, record.usage.cacheReadTokens, record.usage.cacheWriteTokens,
      record.costMicros, record.metering, new Date().toISOString(), record.scope ?? 'project', record.conversationId ?? null, record.messageId ?? null,
    );
  }

  /** 某阶段某次尝试的费用、token 与费用未知的调用数 */
  attemptTotals(stageId: string, attempt: number): AttemptTotals {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(cost_micros), 0) AS cost,
        COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens,
        COALESCE(SUM(cost_micros IS NULL), 0) AS unpriced
      FROM model_usage WHERE stage_id = ? AND attempt = ?
    `).get(stageId, attempt) as { cost: number; tokens: number; unpriced: number };
    return { costMicros: row.cost, tokens: row.tokens, unpricedCalls: row.unpriced };
  }

  summary(projectId: string, recentLimit = 20): ProjectUsageSummary {
    const recent = (this.db.prepare('SELECT * FROM model_usage WHERE project_id = ? ORDER BY id DESC LIMIT ?')
      .all(projectId, recentLimit) as Array<Record<string, unknown>>)
      .map(row => ({
        projectId: row.project_id as string,
        ...(row.work_item_id != null ? { workItemId: row.work_item_id as string } : {}),
        ...(row.stage_id != null ? { stageId: row.stage_id as string } : {}),
        ...(row.connection_id != null ? { connectionId: row.connection_id as string } : {}),
        ...(row.attempt != null ? { attempt: row.attempt as number } : {}),
        provider: row.provider as ModelProvider,
        model: row.model as string,
        statusCode: row.status_code as number,
        inputTokens: row.input_tokens as number,
        outputTokens: row.output_tokens as number,
        cacheReadTokens: row.cache_read_tokens as number,
        cacheWriteTokens: row.cache_write_tokens as number,
        costUsd: row.cost_micros === null ? null : microsToUsd(row.cost_micros as number),
        metering: row.metering as UsageRecord['metering'],
        createdAt: row.created_at as string,
      }));
    return { projectId, ...this.totals(projectId), global: this.totals(), recent };
  }

  /**
   * 所有项目合计与各项目合计，供侧栏按所选项目展示。
   * @param since 只统计这个时刻（ISO 时间）及之后的调用，例如桌面端顶栏的「今日花费」传本机当天 0 点；缺省为全部
   */
  overview(since?: string): UsageOverview {
    const range = since ? ' AND created_at >= ?' : '';
    const args = since ? [since] : [];
    const rows = this.db.prepare(`SELECT project_id AS projectId, ${TOTALS_COLUMNS} FROM model_usage WHERE scope = 'project'${range} GROUP BY project_id ORDER BY project_id`)
      .all(...args) as Array<Record<string, number> & { projectId: string }>;
    const coordination = this.db.prepare(`SELECT ${TOTALS_COLUMNS} FROM model_usage WHERE scope = 'coordination'${range}`).get(...args) as Record<string, number>;
    return { global: this.totals(undefined, since), coordination: totalsFromRow(coordination), projects: rows.map(row => ({ projectId: row.projectId, ...totalsFromRow(row) })) };
  }

  /** 用量合计；不传 projectId 时为全局，传 since 时只统计该时刻及之后的调用 */
  private totals(projectId?: string, since?: string): UsageTotals {
    const where = [...(projectId ? ['project_id = ?'] : []), ...(since ? ['created_at >= ?'] : [])];
    const sql = `SELECT ${TOTALS_COLUMNS} FROM model_usage${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
    const row = this.db.prepare(sql).get(...[projectId, since].filter((value): value is string => value !== undefined)) as Record<string, number>;
    return totalsFromRow(row);
  }
}

/** 合计查询的列：调用数、已折算费用、全部 token，以及费用未知调用的 token */
const TOTALS_COLUMNS = `COUNT(*) AS calls, COALESCE(SUM(cost_micros), 0) AS cost, COALESCE(SUM(metering = 'unmeterable'), 0) AS unmeterable,
  COALESCE(SUM(input_tokens), 0) AS allInput, COALESCE(SUM(output_tokens), 0) AS allOutput,
  COALESCE(SUM(cache_read_tokens), 0) AS allCacheRead, COALESCE(SUM(cache_write_tokens), 0) AS allCacheWrite,
  COALESCE(SUM(cost_micros IS NULL), 0) AS unpricedCalls,
  COALESCE(SUM(CASE WHEN cost_micros IS NULL THEN input_tokens END), 0) AS input,
  COALESCE(SUM(CASE WHEN cost_micros IS NULL THEN output_tokens END), 0) AS output,
  COALESCE(SUM(CASE WHEN cost_micros IS NULL THEN cache_read_tokens END), 0) AS cacheRead,
  COALESCE(SUM(CASE WHEN cost_micros IS NULL THEN cache_write_tokens END), 0) AS cacheWrite`;

function totalsFromRow(row: Record<string, number>): UsageTotals {
  return {
    calls: row.calls, costUsd: microsToUsd(row.cost), unmeterableCalls: row.unmeterable,
    tokens: { inputTokens: row.allInput, outputTokens: row.allOutput, cacheReadTokens: row.allCacheRead, cacheWriteTokens: row.allCacheWrite },
    unpriced: { calls: row.unpricedCalls, inputTokens: row.input, outputTokens: row.output, cacheReadTokens: row.cacheRead, cacheWriteTokens: row.cacheWrite },
  };
}
