import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isOwnerActor } from '../auth.js';
import type { ProjectConfig } from '../config.js';
import type { DelegationCoordinator } from '../delegation-coordinator.js';
import { isTerminalDelegationStatus, type DelegationRecord } from '../delegation.js';
import { IntakeQueueError, type IntakeQueueService } from '../intake-queue.js';
import { checkAnswers, type ApprovalAnswers, type ApprovalQuestion, type ApprovalView } from '../live-input.js';
import type { LocalStageExecutor } from '../local-executor.js';
import { SessionFollowUpQueueStore } from '../session-followup-queue.js';
import { WorkItemControlError } from '../stage-control.js';
import type { StageTask, TaskStore, WorkItem } from '../store.js';

const ADMIN_ACTOR = 'admin' as const;
import {
  StewardDecisionActSchema,
  StewardDecisionBatchAnswerSchema,
  StewardSettledAnswersPutSchema,
  type StewardDecisionAct,
  type StewardDecisionActResponse,
  type StewardDecisionBatchResponse,
  type StewardDecisionDelivery,
  type StewardDecisionItem,
  type StewardDecisionKind,
  type StewardDecisionScope,
  type StewardDecisionsResponse,
  type StewardQuestionGroup,
  type StewardSettledAnswerRecord,
} from './contract.js';
import { StewardError, type StewardPreferences } from './settings.js';

export interface StewardDecisionDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  projects: () => readonly ProjectConfig[];
  executor: LocalStageExecutor;
  intakeQueue: IntakeQueueService;
  hostId: () => string;
  withStageInputLock: <T>(stageId: string, fn: () => Promise<T>) => Promise<T>;
  wakeWithSlot: <T>(item: WorkItem, stage: StageTask, queue: () => T, actor?: string) => Promise<T>;
  restartWithInput?: (item: WorkItem, stage: StageTask, body: string, actor: string, clientMessageId?: string) => Promise<void>;
  coordinator?: DelegationCoordinator;
  agents?: () => ReadonlyArray<{ id: string; name?: string; role?: string; engine: string }>;
  userBusy?: (workItemId: string) => boolean;
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const nowIso = () => new Date().toISOString();

const RISK_LABELS: Record<'low' | 'medium' | 'high', string> = { low: '低风险', medium: '中风险', high: '高风险' };

/** 严禁自动答复或合并任何涉及权限申请、审批授权、鉴权变更、破坏性操作、密钥凭证、外部推送/通信、迁移、账务、方案或审美判断的提问。 */
const NON_ORDINARY_QUESTION = /(?:(?:授予|放宽|申请|请求|开启|切换|需要|提升).{0,6}权限|(?:批准|允许|放行|同意).{0,6}(?:执行|运行|修改|删除|推送|发布|部署|合并|方案|开工|命令|工具|访问)|(?:请|需要你?)(?:批准|授权|审批方案)|(?:鉴权|认证|关闭校验|跳过校验|关闭检查|提权|强推|提\s*pr|pull\s*request|合并分支|数据库迁移|表结构迁移|私钥|证书|环境变量|发邮件|对外发送|外发|账单|退款|计费|扣费)|(?:密钥|密码|口令|凭证)|(?:删除|清空|覆盖|强制|推送|发布|发版|部署|合并|回滚|轮换|跳过测试|免测|危险|生产环境)|(?:好不好看|配色|排版|视觉|满意|保留这版|确认开工|执行方案|是否继续执行)|\b(?:permiss\w*|approv\w*|authoriz\w*|delet\w*|remov\w*|drop\b|truncat\w*|deploy\w*|merg\w*|rollback|rotat\w*|skip\s*test\w*|production|bypass|sudo|chmod|chown|rm\s+-rf|reset\s+--hard|force\s+push|git\s+push|publish\w*|releas\w*|migrat\w*|credential\w*|secret\w*|token\w*|password\w*|api[_ -]?key|jwt|oauth|cookie\w*|disable\s+auth\w*|grant\w*|allow\s+access|upload\w*|send\s+email|email\w*|billing|refund\w*|overwrite\w*)\b)/i;

const MULTI_CLAUSE_QUESTION = /(?:[;；]|\n\s*(?:[-*•]|\d+[.、)])|(?:[。！!]\s*(?:顺便|另外|同时|还有|以及|并且))|(?:顺便|另外).{0,40}[？?吗])/;

const QUESTION_LEAD_STRIP = /^(?:请问|请确认|需要确认|请决定|请告知|麻烦确认|确认一下|想确认一下|先确认一下|问一下|请先确认)[：:\s，,]*/;
const STATUS_TAIL_STRIP = /\n状态：[ \t]*(?:等你回答|完成|进行中)\s*$/;

function stripProjectPrefix(text: string, projectNames: readonly string[]): string {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  for (const name of projectNames) {
    const key = name.trim().toLowerCase();
    if (!key) continue;
    if (lower.startsWith(key)) {
      const rest = trimmed.slice(key.length);
      if (/^(?:项目)?[\s：:，,]/.test(rest)) {
        return rest.replace(/^(?:项目)?[\s：:，,]+/, '').trim();
      }
    }
  }
  return trimmed;
}

function normalizeQuestionStem(raw: string, projectNames: readonly string[]): string {
  const cleaned = stripProjectPrefix(raw.replace(STATUS_TAIL_STRIP, '').trim(), projectNames)
    .replace(QUESTION_LEAD_STRIP, '')
    .replace(/[？?！!。.;；，,：:\s]+$/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
  return cleaned;
}

export function isOrdinaryQuestionText(text: string, options?: readonly string[]): boolean {
  const trimmed = text.replace(STATUS_TAIL_STRIP, '').trim();
  if (!trimmed || trimmed.length > 500) return false;
  if (NON_ORDINARY_QUESTION.test(trimmed)) return false;
  if (options?.some(opt => NON_ORDINARY_QUESTION.test(opt))) return false;
  return true;
}

/** 确定性主题键：单题、无敏感词、无多问混杂才生成 topicKey；相同规范题干与相同选项集得同一 topicKey。 */
export function computeQuestionTopic(
  questionText: string,
  options?: readonly string[],
  projectNames: readonly string[] = [],
): { topicKey: string; topicLabel: string } | undefined {
  const stripped = questionText.replace(STATUS_TAIL_STRIP, '').trim();
  if (!isOrdinaryQuestionText(stripped, options)) return undefined;
  const qMarks = stripped.match(/[？?]/g)?.length ?? 0;
  if (qMarks > 1) return undefined;
  if (MULTI_CLAUSE_QUESTION.test(stripped)) return undefined;
  const stem = normalizeQuestionStem(stripped, projectNames);
  if (!stem || stem.length < 3 || stem.length > 180) return undefined;
  const label = stripProjectPrefix(stripped, projectNames).replace(/\s+/g, ' ').slice(0, 120);
  if (options && options.length >= 2) {
    const sorted = [...new Set(options.map(o => o.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean))].sort();
    if (sorted.length < 2) return undefined;
    return { topicKey: `opt:${digest(`${stem}|${sorted.join('|')}`).slice(0, 24)}`, topicLabel: label };
  }
  return { topicKey: `q:${digest(stem).slice(0, 24)}`, topicLabel: label };
}

export function decisionIdentityKey(p: {
  kind: StewardDecisionKind;
  stageId: string;
  attempt: number;
  approvalId?: string;
  roundNumber?: number;
  delegationId?: string;
  childStageId?: string;
  childAttempt?: number;
  revision?: number;
  runNo?: number;
  attemptNo?: number;
  legacy?: boolean;
  chainId?: string;
  planVersion?: number;
}): string {
  switch (p.kind) {
    case 'approval':
      return `approval:${p.stageId}:${p.attempt}:${p.approvalId}`;
    case 'question':
      return `question:${p.stageId}:${p.attempt}:${p.approvalId}`;
    case 'text_question':
      return `text_question:${p.stageId}:${p.attempt}:${p.roundNumber}`;
    case 'child_approval':
      return `child_approval:${p.delegationId}:${p.childStageId}:${p.childAttempt}:${p.approvalId}:${p.revision ?? 0}:${p.runNo ?? 0}:${p.attemptNo ?? 0}`;
    case 'child_question':
      return `child_question:${p.delegationId}:${p.childStageId}:${p.childAttempt}:${p.approvalId}:${p.revision ?? 0}:${p.runNo ?? 0}:${p.attemptNo ?? 0}`;
    case 'delegation_start':
      return `delegation_start:${p.delegationId}:${p.legacy ? 'legacy' : p.revision ?? 'legacy'}:${p.runNo ?? 0}:${p.attemptNo ?? 0}`;
    case 'plan':
      return `plan:${p.stageId}:${p.chainId}:v${p.planVersion}`;
  }
}

function engineDisplayName(engine: string): string {
  if (engine === 'claude-code') return 'Claude';
  if (engine === 'codex') return 'Codex';
  if (engine === 'agy') return 'Antigravity';
  if (engine === 'gemini-cli') return 'Gemini';
  return engine;
}

function describeApprovalScope(detail: {
  tool: string;
  method?: string;
  protocol: string;
  scope?: 'turn';
  hasAllowOnce: boolean;
  questions?: ApprovalQuestion[];
}): { scope: StewardDecisionScope; allowOnceBlockedReason?: string } {
  if (detail.questions?.length) {
    return { scope: { known: true, rawScope: 'question', label: '仅回答本次提问（不授予额外权限）', protocol: detail.protocol } };
  }
  if (detail.protocol === 'claude-stream') {
    if (detail.tool === 'AskUserQuestion') {
      return {
        scope: { known: false, rawScope: 'unknown', label: '范围未知（Claude 提问型工具请求）', protocol: detail.protocol },
        allowOnceBlockedReason: 'Claude 提问型工具需到原会话作答，不能在管家里直接允许',
      };
    }
    return { scope: { known: true, rawScope: 'once', label: '仅这一次（单次工具调用）', protocol: detail.protocol } };
  }
  if (detail.protocol === 'codex-rpc') {
    if (detail.method === 'item/permissions/requestApproval' || detail.scope === 'turn') {
      return { scope: { known: true, rawScope: 'turn', label: '本轮有效（当前轮次结束失效）', protocol: detail.protocol } };
    }
    if (detail.method === 'item/commandExecution/requestApproval' || detail.method === 'item/fileChange/requestApproval') {
      return { scope: { known: true, rawScope: 'once', label: '仅这一次（单次操作）', protocol: detail.protocol } };
    }
    return { scope: { known: false, rawScope: 'unknown', label: '范围未知（未识别的 Codex 协议请求）', protocol: detail.protocol } };
  }
  if (detail.protocol === 'acp') {
    if (detail.hasAllowOnce) {
      return { scope: { known: true, rawScope: 'once', label: '仅这一次（ACP 单次允许）', protocol: detail.protocol } };
    }
    return {
      scope: { known: false, rawScope: 'unknown', label: '范围未知（ACP 协议未提供单次允许选项）', protocol: detail.protocol },
      allowOnceBlockedReason: 'ACP 协议未提供单次允许选项，不能在管家里放宽为始终允许，请到原会话核对',
    };
  }
  return { scope: { known: false, rawScope: 'unknown', label: `范围未知（${detail.protocol} 协议请求）`, protocol: detail.protocol } };
}

function workspaceSummary(worktree: string | undefined, mode: 'worktree' | 'local' | undefined): { path?: string; label: string; mode?: 'worktree' | 'local' } {
  if (!worktree) return { label: '会话工作区未确认' };
  const name = basename(worktree) || worktree;
  const tag = mode === 'worktree' ? '隔离 Worktree' : mode === 'local' ? '本地目录' : '会话工作区';
  return { path: worktree, label: `${name} · ${tag}`, ...(mode ? { mode } : {}) };
}

function parseActiveMandate(db: DatabaseSync, workItemId: string): { id: string; epoch: number; revision: number; state: 'tracking' | 'paused'; generation: number } | undefined {
  const row = db.prepare(`SELECT m.id, m.epoch, m.revision, m.state, m.generation
    FROM steward_mandates m
    JOIN steward_access a ON a.generation = m.generation AND a.purpose = 'manage' AND a.project_id = m.project_id
    JOIN steward_access r ON r.project_id = m.project_id AND r.purpose = 'read'
    WHERE (SELECT enabled FROM steward_settings) = 1 AND m.work_item_id = ? AND m.state <> 'released'`).get(workItemId);
  if (!row) return undefined;
  return {
    id: String(row.id),
    epoch: Number(row.epoch),
    revision: Number(row.revision),
    state: row.state as 'tracking' | 'paused',
    generation: Number(row.generation),
  };
}

function resolveStructuredAnswerFromText(question: ApprovalQuestion, answerText: string): ApprovalAnswers | undefined {
  const trimmed = answerText.trim();
  if (!trimmed) return undefined;
  if (question.options?.length) {
    const exact = question.options.find(o => o.label === trimmed)
      ?? question.options.find(o => o.label.trim().toLowerCase() === trimmed.toLowerCase());
    if (exact) return { [question.id]: [exact.label] };
    if (!question.isOther) return undefined;
  }
  return { [question.id]: [trimmed] };
}

const DECISION_ORDER: Record<StewardDecisionKind, number> = {
  approval: 0,
  child_approval: 1,
  delegation_start: 2,
  plan: 3,
  question: 4,
  child_question: 5,
  text_question: 6,
};

export class StewardDecisionService {
  private readonly db: DatabaseSync;
  private readonly followUpQueue: SessionFollowUpQueueStore;
  private readonly unsubscribe: (() => void)[];
  private disposed = false;
  private reconcileInFlight?: Promise<StewardDecisionDelivery[]>;
  private reconcileQueued = false;
  private reconcileTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: StewardDecisionDeps) {
    this.db = deps.store.getDatabase();
    this.followUpQueue = new SessionFollowUpQueueStore(this.db);
    let eventSeq = deps.store.latestEventSeq();
    // 严禁监听 steward.* 事件，杜绝自激循环；仅在存在 tracking 托管且出现原生会话变化时异步防抖核对已定答案。
    this.unsubscribe = [
      deps.store.onEvents(() => {
        if (this.disposed) return;
        const latest = deps.store.latestEventSeq();
        const oldest = deps.store.oldestEventSeq();
        let interesting = false;
        if (eventSeq > latest) {
          eventSeq = 0;
          interesting = true;
        } else if (oldest !== undefined && eventSeq < oldest - 1) {
          interesting = true;
        }
        while (true) {
          const events = deps.store.listEventsAfter(eventSeq, 500);
          if (!events.length) break;
          for (const event of events) {
            eventSeq = event.seq;
            if (event.type.startsWith('steward.')) continue;
            if (event.type === 'stage_task.updated' || event.type === 'stage_task.approval' || event.type === 'work_item.updated') {
              interesting = true;
            }
          }
          if (events.length < 500) break;
        }
        if (interesting) this.scheduleReconcile();
      }),
      deps.executor.subscribeAnySession?.(() => {
        if (!this.disposed) this.scheduleReconcile();
      }) ?? (() => {}),
    ];
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = undefined;
    for (const stop of this.unsubscribe) stop();
  }

  private scheduleReconcile(): void {
    if (this.disposed || this.reconcileTimer) return;
    const hasSettled = this.db.prepare(`SELECT 1 FROM steward_settled_answers a
      JOIN steward_mandates m ON m.id = a.mandate_id AND m.revision = a.mandate_revision AND m.state = 'tracking'
      JOIN steward_access r ON r.project_id = a.project_id AND r.purpose = 'read' AND r.generation = a.read_generation
      JOIN steward_access mg ON mg.project_id = a.project_id AND mg.purpose = 'manage' AND mg.generation = a.manage_generation
      WHERE (SELECT enabled FROM steward_settings) = 1 LIMIT 1`).get();
    if (!hasSettled) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined;
      if (!this.disposed) void this.reconcileSettledQuestions().catch(() => {});
    }, 30);
  }

  private agentLabel(agentId: string | undefined, fallbackEngine: string): { label: string; engine: string } {
    const found = agentId ? this.deps.agents?.().find(a => a.id === agentId) : undefined;
    const engine = found?.engine ?? fallbackEngine;
    return { label: found?.name ?? found?.role ?? engineDisplayName(engine), engine };
  }

  private lookupSettled(mandateId: string, mandateRevision: number, topicKey: string): { answerText: string; sourceQuote: string; sourceKind: 'contract' | 'user_answer' } | undefined {
    const row = this.db.prepare(`SELECT a.answer_text, a.source_quote, a.source_kind
      FROM steward_settled_answers a
      JOIN steward_mandates m ON m.id = a.mandate_id AND m.revision = a.mandate_revision AND m.state = 'tracking'
      JOIN steward_access r ON r.project_id = a.project_id AND r.purpose = 'read' AND r.generation = a.read_generation
      JOIN steward_access mg ON mg.project_id = a.project_id AND mg.purpose = 'manage' AND mg.generation = a.manage_generation
      WHERE (SELECT enabled FROM steward_settings) = 1
        AND a.mandate_id = ? AND a.mandate_revision = ? AND a.topic_key = ?`).get(mandateId, mandateRevision, topicKey);
    if (!row) return undefined;
    return {
      answerText: String(row.answer_text),
      sourceQuote: String(row.source_quote),
      sourceKind: row.source_kind as 'contract' | 'user_answer',
    };
  }

  private alreadyAutoAnswered(mandateId: string, mandateRevision: number, topicKey: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM steward_decision_deliveries
      WHERE mandate_id = ? AND mandate_revision = ? AND topic_key = ? AND mode = 'auto_settled' AND status = 'delivered'`).get(mandateId, mandateRevision, topicKey));
  }

  listSettledAnswers(mandateId: string): StewardSettledAnswerRecord[] {
    this.deps.preferences.reconcile();
    const row = this.db.prepare(`SELECT m.id, m.revision FROM steward_mandates m
      JOIN steward_access mg ON mg.generation = m.generation AND mg.purpose = 'manage' AND mg.project_id = m.project_id
      JOIN steward_access r ON r.project_id = m.project_id AND r.purpose = 'read'
      WHERE (SELECT enabled FROM steward_settings) = 1 AND m.id = ? AND m.state <> 'released'`).get(mandateId);
    if (!row) throw new StewardError(404, '没有可见的托管记录');
    const rev = Number(row.revision);
    return this.db.prepare(`SELECT id, mandate_id, mandate_revision, topic_key, question_summary, answer_text, source_kind, source_quote, created_at
      FROM steward_settled_answers WHERE mandate_id = ? AND mandate_revision = ? ORDER BY created_at DESC, rowid DESC`)
      .all(mandateId, rev)
      .map(r => ({
        id: String(r.id),
        mandateId: String(r.mandate_id),
        mandateRevision: Number(r.mandate_revision),
        topicKey: String(r.topic_key),
        questionSummary: String(r.question_summary),
        answerText: String(r.answer_text),
        sourceKind: r.source_kind as 'contract' | 'user_answer',
        sourceQuote: String(r.source_quote),
        createdAt: String(r.created_at),
      }));
  }

  setSettledAnswers(mandateId: string, raw: unknown): StewardSettledAnswerRecord[] {
    const parsed = StewardSettledAnswersPutSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查约定已定答案');
    const p = parsed.data;
    this.deps.preferences.reconcile();
    const projectNames = this.deps.projects().map(pr => pr.name);
    this.deps.store.runInTransaction(() => {
      const m = this.db.prepare(`SELECT m.id, m.project_id, m.epoch, m.revision, m.state, m.generation
        FROM steward_mandates m
        JOIN steward_access mg ON mg.generation = m.generation AND mg.purpose = 'manage' AND mg.project_id = m.project_id
        JOIN steward_access r ON r.project_id = m.project_id AND r.purpose = 'read'
        WHERE (SELECT enabled FROM steward_settings) = 1 AND m.id = ? AND m.state <> 'released'`).get(mandateId);
      if (!m) throw new StewardError(404, '没有可见的托管记录');
      if (Number(m.epoch) !== p.epoch || Number(m.revision) !== p.revision) {
        throw new StewardError(409, '托管版本已变化，请刷新后再保存');
      }
      const projectId = String(m.project_id);
      const readGen = this.deps.preferences.generation(projectId, 'read');
      const manageGen = this.deps.preferences.generation(projectId, 'manage');
      if (!readGen || !manageGen) throw new StewardError(403, '项目缺少读取或托管授权');
      this.db.prepare('DELETE FROM steward_settled_answers WHERE mandate_id = ? AND mandate_revision = ?').run(mandateId, p.revision);
      const at = nowIso();
      const insert = this.db.prepare(`INSERT OR REPLACE INTO steward_settled_answers
        (id, project_id, read_generation, manage_generation, mandate_id, mandate_revision, topic_key, question_summary, answer_text, source_kind, source_quote, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'contract', ?, ?)`);
      for (const item of p.items) {
        if (!isOrdinaryQuestionText(item.questionText, item.options) || !isOrdinaryQuestionText(item.answerText)) {
          throw new StewardError(400, '仅普通非风险询问可保存约定已定答案，权限、审批、密钥与高风险决定不能预设');
        }
        const computed = computeQuestionTopic(item.questionText, item.options, projectNames);
        if (!computed) throw new StewardError(400, `无法为「${item.questionText.slice(0, 40)}」生成唯一普通询问主题`);
        if (item.topicKey && item.topicKey !== computed.topicKey) {
          throw new StewardError(400, 'topicKey 与提问题干或选项不匹配，禁止越权指定任意主题键');
        }
        const topicKey = computed.topicKey;
        insert.run(
          randomUUID(), projectId, readGen, manageGen, mandateId, p.revision,
          topicKey, item.questionText.trim(), item.answerText.trim(),
          (item.sourceQuote ?? item.answerText).trim(), at,
        );
      }
      this.deps.store.recordStewardChanged('decisions');
    });
    return this.listSettledAnswers(mandateId);
  }

  private recentDeliveries(projectIds: readonly string[], names: ReadonlyMap<string, string>): StewardDecisionDelivery[] {
    if (!projectIds.length) return [];
    const allowed = new Set(projectIds);
    const rows = this.db.prepare(`SELECT d.*, w.title
      FROM steward_decision_deliveries d
      JOIN steward_access r ON r.project_id = d.project_id AND r.purpose = 'read' AND r.generation = d.read_generation
      LEFT JOIN work_items w ON w.id = d.work_item_id
      WHERE (SELECT enabled FROM steward_settings) = 1
      ORDER BY d.created_at DESC, d.rowid DESC LIMIT 30`).all();
    const out: StewardDecisionDelivery[] = [];
    for (const r of rows) {
      const pid = String(r.project_id);
      if (!allowed.has(pid)) continue;
      out.push({
        id: String(r.id),
        batchId: String(r.batch_id),
        requestId: String(r.request_id),
        identityKey: String(r.identity_key),
        decisionKind: r.decision_kind as StewardDecisionDelivery['decisionKind'],
        mode: r.mode as StewardDecisionDelivery['mode'],
        projectId: pid,
        project: names.get(pid) ?? pid,
        workItemId: String(r.work_item_id),
        stageId: String(r.stage_id),
        title: String(r.title ?? ''),
        attempt: Number(r.attempt),
        ...(r.topic_key ? { topicKey: String(r.topic_key) } : {}),
        answerPreview: String(r.answer_preview),
        sourceQuote: String(r.source_quote),
        status: r.status as StewardDecisionDelivery['status'],
        reason: String(r.reason),
        ...(r.input_seq != null ? { inputSeq: Number(r.input_seq) } : {}),
        createdAt: String(r.created_at),
      });
    }
    return out;
  }

  /** 只读投影：从原生源实时读取全部可读项目的待决请求、合并普通询问组与近期回执，绝不修改状态。 */
  async list(): Promise<StewardDecisionsResponse> {
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    const hostId = this.deps.hostId();
    const checkedAt = nowIso();
    if (!settings.enabled || !settings.projectIds.length) {
      return { hostId, settingsVersion: settings.version, checkedAt, partial: false, items: [], questionGroups: [], recentDeliveries: [] };
    }
    const allowed = new Set(settings.projectIds);
    const activeProjects = this.deps.projects().filter(p => allowed.has(p.id));
    const names = new Map(activeProjects.map(p => [p.id, p.name]));
    const projectNames = activeProjects.map(p => p.name);
    const candidates = this.deps.store.listSessionWorkItemsPaged([...names.keys()], { archived: false });
    const stages = this.deps.store.listPrimaryStageTasksByWorkItemIds(candidates.map(i => i.id));
    const incomplete = new Set<string>();
    const summaries = this.deps.coordinator?.buildCollaborationSummariesBatch(candidates, {
      retainSessionCache: false,
      onUnavailable: id => incomplete.add(id),
    });
    const missingCollabIds = candidates.filter(i => !i.archivedAt && !i.parentWorkItemId && !summaries?.has(i.id)).map(i => i.id);
    const fallbackChains = missingCollabIds.length ? this.deps.store.listLatestDelegationChainsByParentIds(missingCollabIds) : undefined;
    const fallbackChainIds = fallbackChains ? [...fallbackChains.values()].map(c => c.chainId) : [];
    const fallbackLifecycles = fallbackChainIds.length ? this.deps.store.listCollaborationLifecyclesByChainIds(fallbackChainIds) : undefined;

    const items: StewardDecisionItem[] = [];
    for (const item of candidates) {
      if (item.archivedAt || item.parentWorkItemId) continue;
      const stage = stages.get(item.id);
      if (!stage || stage.status === 'completed') continue;
      const project = names.get(item.projectId);
      if (!project) continue;
      const mandateRow = parseActiveMandate(this.db, item.id);
      const mandate = mandateRow ? { id: mandateRow.id, epoch: mandateRow.epoch, revision: mandateRow.revision, state: mandateRow.state } : undefined;
      const collab = summaries?.get(item.id);

      let view;
      try {
        view = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
      } catch {
        incomplete.add(item.id);
      }
      if (view?.state === 'accepted') continue;

      const leaving = stage.attempts > 0 && (Boolean(this.deps.executor.isSessionLeaving?.(stage)) || Boolean(this.deps.executor.hasExternalProcessForStage?.(stage)));
      const ownerOk = Boolean(stage.takeover?.by && isOwnerActor(stage.takeover.by));
      const parentLive = stage.attempts > 0 ? await this.deps.executor.liveState(stage).catch(() => ({ available: false, reason: '暂时无法核对会话状态' })) : { available: false, reason: '会话尚未启动' };
      const parentActionable = !leaving && ownerOk && parentLive.available;
      const parentReason = leaving ? '当前会话正在交接或被外部终端占用'
        : !ownerOk ? (stage.takeover ? `这次执行由 ${stage.takeover.by} 接管` : '会话未处于可审批状态')
          : (!parentLive.available ? parentLive.reason ?? '会话当前不可直接操作' : undefined);

      // 1. 父会话原生工具审批 / 结构化提问（从脱敏原始审批元数据实时投影，不依赖 ApprovalView 丢弃的字段）
      const pendingDetails = stage.attempts > 0 ? this.deps.executor.pendingApprovalDetails(stage) : [];
      const pendingQuestionTexts = new Set<string>();
      for (const detail of pendingDetails) {
        if (detail.unsupported) continue;
        const isQ = Boolean(detail.questions?.length);
        const kind: StewardDecisionKind = isQ ? 'question' : 'approval';
        const identityKey = decisionIdentityKey({ kind, stageId: stage.id, attempt: stage.attempts, approvalId: detail.id });
        const { scope, allowOnceBlockedReason } = describeApprovalScope(detail);
        const requesterInfo = this.agentLabel(stage.agentId ?? item.requestedAgents?.develop, detail.engine);
        const safetyHits = detail.safetyHits ?? [];
        const hasSecret = Boolean(detail.questions?.some(q => q.isSecret));
        const singleQ = isQ && detail.questions!.length === 1 && !hasSecret && !safetyHits.length ? detail.questions![0] : undefined;
        const topic = singleQ
          ? computeQuestionTopic(singleQ.header ? `${singleQ.header}：${singleQ.question}` : singleQ.question, singleQ.options?.map(o => o.label), projectNames)
          : undefined;
        if (isQ) pendingQuestionTexts.add(detail.detail.trim());
        const settled = topic && mandate?.state === 'tracking' ? this.lookupSettled(mandate.id, mandate.revision, topic.topicKey) : undefined;
        const settledOk = settled && singleQ ? Boolean(resolveStructuredAnswerFromText(singleQ, settled.answerText)) : false;
        items.push({
          identityKey, kind, hostId, projectId: item.projectId, project, workItemId: item.id, stageId: stage.id, attempt: stage.attempts,
          title: item.title, createdAt: detail.at, approvalId: detail.id,
          requester: { label: requesterInfo.label, engine: requesterInfo.engine, isChild: false },
          sessionWorkspace: workspaceSummary(detail.worktree ?? view?.worktree, detail.workspaceMode),
          ...(detail.declaredWorkdir ? { declaredWorkdir: detail.declaredWorkdir } : {}),
          tool: detail.tool,
          commandSummary: detail.detail,
          scope,
          safetyHits,
          actionable: parentActionable,
          ...(parentReason ? { unactionableReason: parentReason } : {}),
          ...(allowOnceBlockedReason ? { allowOnceBlockedReason } : {}),
          persistent: false,
          ...(detail.questions?.length ? { questions: detail.questions } : {}),
          ...(mandate ? { mandate } : {}),
          mergeable: Boolean(topic && !hasSecret && !safetyHits.length),
          ...(topic ? { topicKey: topic.topicKey, topicLabel: topic.topicLabel } : {}),
          ...(settled && settledOk ? { settledMatch: settled } : {}),
        });
      }

      // 2. 协作子会话待审批 / 子会话提问 / 子任务启动确认
      for (const pending of collab?.pendingApprovals ?? []) {
        const d = collab?.delegations.find(x => x.id === pending.delegationId);
        if (!d) continue;
        const isStart = pending.kind === 'write_delegation' || pending.kind === 'delegation_start';
        const childReq = this.agentLabel(pending.targetAgentId, pending.targetEngine);
        if (isStart) {
          const isLegacy = !d.task;
          const rev = d.task?.revision;
          const runNo = d.task?.runNo;
          const attemptNo = d.task?.attemptNo;
          const identityKey = decisionIdentityKey({
            kind: 'delegation_start', stageId: stage.id, attempt: stage.attempts,
            delegationId: d.id, revision: rev, runNo, attemptNo, legacy: isLegacy,
          });
          const focus = d.focusFiles?.length ? `限定文件：${d.focusFiles.slice(0, 4).join('、')}${d.focusFiles.length > 4 ? '…' : ''}` : '未限定文件列表';
          items.push({
            identityKey, kind: 'delegation_start', hostId, projectId: item.projectId, project,
            workItemId: item.id, stageId: stage.id, attempt: stage.attempts,
            title: item.title, createdAt: pending.createdAt,
            delegationId: d.id, childStageId: d.childStageId,
            ...(rev != null ? { revision: rev } : {}),
            ...(runNo != null ? { runNo } : {}),
            ...(attemptNo != null ? { attemptNo } : {}),
            ...(isLegacy ? { legacy: true } : {}),
            requester: { label: `子任务 ${childReq.label} · ${d.title}`, engine: childReq.engine, isChild: true, delegationId: d.id, delegationTitle: d.title },
            sessionWorkspace: workspaceSummary(view?.worktree, undefined),
            tool: pending.tool,
            commandSummary: pending.detail || d.title,
            scope: {
              known: true,
              rawScope: 'delegation_start',
              label: d.mode === 'write' ? `单次可写委派启动（${focus}）` : '单次只读委派启动',
            },
            safetyHits: pending.safetyHits ?? [],
            actionable: !leaving && d.startApprovalStatus === 'pending' && d.status === 'waiting_approval',
            ...(leaving ? { unactionableReason: '父会话正在交接或被外部终端占用' } : {}),
            persistent: true,
            ...(mandate ? { mandate } : {}),
            mergeable: false,
          });
          continue;
        }

        const childStage = this.deps.store.getStageTask(pending.childStageId);
        if (!childStage || !childStage.attempts) continue;
        const childDetails = this.deps.executor.pendingApprovalDetails(childStage);
        const rawDetail = childDetails.find(x => x.id === pending.approvalId);
        if (!rawDetail || rawDetail.unsupported) continue;
        const isQ = Boolean(rawDetail.questions?.length);
        const kind: StewardDecisionKind = isQ ? 'child_question' : 'child_approval';
        const rev = d.task?.revision;
        const runNo = d.task?.runNo;
        const attemptNo = d.task?.attemptNo;
        const identityKey = decisionIdentityKey({
          kind, stageId: stage.id, attempt: stage.attempts,
          delegationId: d.id, childStageId: childStage.id, childAttempt: childStage.attempts,
          approvalId: rawDetail.id, revision: rev, runNo, attemptNo,
        });
        const childLive = await this.deps.executor.liveState(childStage).catch(() => ({ available: false, reason: '暂时无法核对子会话状态' }));
        const childOwnerOk = Boolean(childStage.takeover?.by && isOwnerActor(childStage.takeover.by));
        const childActionable = !leaving && childOwnerOk && childLive.available && !isTerminalDelegationStatus(d.status);
        const childReason = leaving ? '父会话正在交接或被外部终端占用'
          : !childOwnerOk ? '子会话未处于可审批状态'
            : !childLive.available ? (childLive.reason ?? '子会话当前不可直接操作') : undefined;
        const { scope, allowOnceBlockedReason } = describeApprovalScope(rawDetail);
        const safetyHits = rawDetail.safetyHits?.length ? rawDetail.safetyHits : (pending.safetyHits ?? []);
        const hasSecret = Boolean(rawDetail.questions?.some(q => q.isSecret));
        const singleQ = isQ && rawDetail.questions!.length === 1 && !hasSecret && !safetyHits.length ? rawDetail.questions![0] : undefined;
        const topic = singleQ
          ? computeQuestionTopic(singleQ.header ? `${singleQ.header}：${singleQ.question}` : singleQ.question, singleQ.options?.map(o => o.label), projectNames)
          : undefined;
        const settled = topic && mandate?.state === 'tracking' ? this.lookupSettled(mandate.id, mandate.revision, topic.topicKey) : undefined;
        const settledOk = settled && singleQ ? Boolean(resolveStructuredAnswerFromText(singleQ, settled.answerText)) : false;
        items.push({
          identityKey, kind, hostId, projectId: item.projectId, project, workItemId: item.id, stageId: stage.id, attempt: stage.attempts,
          title: item.title, createdAt: rawDetail.at,
          approvalId: rawDetail.id, delegationId: d.id, childStageId: childStage.id, childAttempt: childStage.attempts,
          ...(rev != null ? { revision: rev } : {}),
          ...(runNo != null ? { runNo } : {}),
          ...(attemptNo != null ? { attemptNo } : {}),
          requester: { label: `子任务 ${childReq.label} · ${d.title}`, engine: childReq.engine, isChild: true, delegationId: d.id, delegationTitle: d.title },
          sessionWorkspace: workspaceSummary(rawDetail.worktree ?? view?.worktree, rawDetail.workspaceMode),
          ...(rawDetail.declaredWorkdir ? { declaredWorkdir: rawDetail.declaredWorkdir } : {}),
          tool: rawDetail.tool,
          commandSummary: rawDetail.detail,
          scope,
          safetyHits,
          actionable: childActionable,
          ...(childReason ? { unactionableReason: childReason } : {}),
          ...(allowOnceBlockedReason ? { allowOnceBlockedReason } : {}),
          persistent: false,
          ...(rawDetail.questions?.length ? { questions: rawDetail.questions } : {}),
          ...(mandate ? { mandate } : {}),
          mergeable: Boolean(topic && !hasSecret && !safetyHits.length),
          ...(topic ? { topicKey: topic.topicKey, topicLabel: topic.topicLabel } : {}),
          ...(settled && settledOk ? { settledMatch: settled } : {}),
        });
      }

      // 3. v4 全流程执行方案审批（持久化，永不合并）
      const fallbackCid = fallbackChains?.get(item.id)?.chainId;
      const life = collab?.lifecycle ?? (fallbackCid ? fallbackLifecycles?.get(fallbackCid) : undefined);
      if (life?.phase === 'awaiting_plan_approval' && life.plan?.approvalStatus === 'pending_user') {
        const plan = life.plan;
        const identityKey = decisionIdentityKey({ kind: 'plan', stageId: stage.id, attempt: stage.attempts, chainId: life.chainId, planVersion: plan.version });
        const requesterInfo = this.agentLabel(stage.agentId ?? item.requestedAgents?.develop, 'claude-code');
        items.push({
          identityKey, kind: 'plan', hostId, projectId: item.projectId, project, workItemId: item.id, stageId: stage.id, attempt: stage.attempts,
          title: item.title, createdAt: plan.updatedAt || life.updatedAt,
          chainId: life.chainId, planVersion: plan.version,
          requester: { label: requesterInfo.label, engine: requesterInfo.engine, isChild: false },
          sessionWorkspace: workspaceSummary(view?.worktree, undefined),
          commandSummary: plan.goalSummary,
          scope: { known: true, rawScope: 'plan', label: `方案 v${plan.version}（${RISK_LABELS[plan.riskLevel]}）` },
          safetyHits: plan.escalationReasons.map((reason, idx) => ({ code: `plan_risk_${idx}`, label: `方案门控 · ${RISK_LABELS[plan.riskLevel]}`, reason })),
          actionable: !leaving,
          ...(leaving ? { unactionableReason: '会话正在交接或被外部终端占用' } : {}),
          persistent: true,
          plan: {
            chainId: life.chainId,
            version: plan.version,
            riskLevel: plan.riskLevel,
            goalSummary: plan.goalSummary,
            escalationReasons: plan.escalationReasons,
            affectedAreas: plan.affectedAreas,
            subtasks: plan.subtasks.map(s => ({ id: s.id, title: s.title, status: s.status })),
            openQuestions: plan.openQuestions.map(q => ({
              id: q.id, question: q.question,
              ...(q.options?.length ? { options: q.options } : {}),
              ...(q.recommendation ? { recommendation: q.recommendation } : {}),
              ...(q.answer ? { answer: q.answer } : {}),
            })),
            ...(plan.challengeVerdict ? { challengeVerdict: plan.challengeVerdict } : {}),
            ...(plan.challengeSummary ? { challengeSummary: plan.challengeSummary } : {}),
            ...(plan.challengeDelegationId ? { challengeDelegationId: plan.challengeDelegationId } : {}),
          },
          ...(mandate ? { mandate } : {}),
          mergeable: false,
        });
      }

      // 4. 父会话普通文本提问（仅当 session.state === 'question' 且当前轮有独立问题文本）
      const lastRound = view?.rounds.at(-1);
      if (view?.state === 'question' && lastRound?.state === 'question' && lastRound.conclusion?.trim()
        && !pendingQuestionTexts.has(lastRound.conclusion.trim())) {
        const cleanText = lastRound.conclusion.replace(STATUS_TAIL_STRIP, '').trim();
        const identityKey = decisionIdentityKey({ kind: 'text_question', stageId: stage.id, attempt: stage.attempts, roundNumber: lastRound.number });
        const requesterInfo = this.agentLabel(stage.agentId ?? item.requestedAgents?.develop, 'codex');
        const canWakeOrRestart = Boolean(this.deps.executor.isParked(stage) || this.deps.executor.canWakeResume?.(stage) || this.deps.executor.canRestartWithInput?.(stage));
        const textActionable = !leaving && (parentLive.available || canWakeOrRestart);
        const textReason = leaving ? '当前会话正在交接或被外部终端占用' : (!textActionable ? (parentLive.reason ?? '会话当前不可直接回复') : undefined);
        const topic = computeQuestionTopic(cleanText, undefined, projectNames);
        const settled = topic && mandate?.state === 'tracking' ? this.lookupSettled(mandate.id, mandate.revision, topic.topicKey) : undefined;
        items.push({
          identityKey, kind: 'text_question', hostId, projectId: item.projectId, project, workItemId: item.id, stageId: stage.id, attempt: stage.attempts,
          title: item.title, createdAt: item.updatedAt, roundNumber: lastRound.number,
          requester: { label: requesterInfo.label, engine: requesterInfo.engine, isChild: false },
          sessionWorkspace: workspaceSummary(view.worktree, undefined),
          commandSummary: cleanText,
          scope: { known: true, rawScope: 'question', label: '仅回复本轮提问（不授予额外权限）' },
          safetyHits: [],
          actionable: textActionable,
          ...(textReason ? { unactionableReason: textReason } : {}),
          persistent: false,
          ...(mandate ? { mandate } : {}),
          mergeable: Boolean(topic && !pendingDetails.length),
          ...(topic ? { topicKey: topic.topicKey, topicLabel: topic.topicLabel } : {}),
          ...(settled ? { settledMatch: settled } : {}),
        });
      }
    }

    items.sort((a, b) => DECISION_ORDER[a.kind] - DECISION_ORDER[b.kind] || a.createdAt.localeCompare(b.createdAt));

    // 构建合并普通询问组（严格仅合并 mergeable === true 且同 topicKey 且 >= 2 项的普通询问；权限/方案/委派启动永不进入）
    const byTopic = new Map<string, StewardDecisionItem[]>();
    for (const item of items) {
      if (!item.mergeable || !item.topicKey) continue;
      if (item.kind !== 'question' && item.kind !== 'child_question' && item.kind !== 'text_question') continue;
      const groupBucketKey = `${item.kind === 'text_question' ? 'text' : 'structured'}:${item.topicKey}`;
      const bucket = byTopic.get(groupBucketKey) ?? [];
      bucket.push(item);
      byTopic.set(groupBucketKey, bucket);
    }
    const questionGroups: StewardQuestionGroup[] = [];
    for (const [groupKey, groupItems] of byTopic) {
      if (groupItems.length < 2) continue;
      const first = groupItems[0]!;
      questionGroups.push({
        groupKey,
        topicKey: first.topicKey!,
        topicLabel: first.topicLabel ?? first.commandSummary.slice(0, 120),
        questionKind: first.kind === 'text_question' ? 'text_question' : 'structured_question',
        ...(first.questions?.length ? { questions: first.questions } : {}),
        items: groupItems,
      });
    }

    return {
      hostId,
      settingsVersion: settings.version,
      checkedAt,
      partial: incomplete.size > 0,
      ...(incomplete.size > 0 ? { incompleteWorkItemIds: [...incomplete] } : {}),
      items,
      questionGroups,
      recentDeliveries: this.recentDeliveries(settings.projectIds, names),
    };
  }

  /** 校验项目读取权限、会话存活与非归档/非交接/非外部占用状态（所有原生审批与回答共用守卫）。 */
  private assertReadableWorkItem(workItemId: string): { item: WorkItem; readGen: number } {
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(409, '管家当前已停用');
    const item = this.deps.store.getWorkItem(workItemId);
    if (!item || item.template !== 'session' || item.parentWorkItemId) throw new StewardError(404, '会话不存在');
    if (item.archivedAt) throw new StewardError(409, '会话已归档，无法继续操作');
    const readGen = this.deps.preferences.generation(item.projectId, 'read');
    if (!readGen || !settings.projectIds.includes(item.projectId)) throw new StewardError(403, '该项目不在管家可读范围内');
    return { item, readGen };
  }

  private assertStageActionable(item: WorkItem, stage: StageTask | undefined, expectedAttempt: number, requireTakeover: boolean, actor: string): StageTask {
    if (!stage || stage.status === 'completed') throw new StewardError(409, '会话已结束或不可操作');
    if (stage.attempts !== expectedAttempt) throw new StewardError(409, '执行尝试已变化，旧按钮已失效，请刷新后操作');
    if (this.deps.executor.isSessionLeaving?.(stage) || this.deps.executor.hasExternalProcessForStage?.(stage)) {
      throw new StewardError(409, '当前会话正在交接、已结束或被外部终端占用');
    }
    if (requireTakeover) {
      const ownerOk = item.template === 'session'
        ? Boolean(stage.takeover?.by && isOwnerActor(stage.takeover.by) && (actor === 'steward' || isOwnerActor(actor)))
        : stage.takeover?.by === ADMIN_ACTOR;
      if (!ownerOk) throw new StewardError(409, stage.takeover ? `这次执行由 ${stage.takeover.by} 接管` : '只有接管之后才能审批');
    }
    return stage;
  }

  private assertChildDelegationActionable(
    parentWorkItemId: string,
    delegationId: string,
    childStageId: string,
    childAttempt: number,
    expected?: { revision?: number; runNo?: number; attemptNo?: number },
  ): { delegation: DelegationRecord; childItem: WorkItem; childStage: StageTask } {
    const d = this.deps.store.getDelegation(delegationId);
    if (!d || d.parentWorkItemId !== parentWorkItemId || d.childStageId !== childStageId) {
      throw new StewardError(409, '协作子任务已变化，旧按钮已失效');
    }
    if (isTerminalDelegationStatus(d.status) || d.deliveredToParent || d.task?.waived) {
      throw new StewardError(409, '协作子任务已结束或已撤销');
    }
    if (d.task) {
      if (expected?.revision !== d.task.revision || expected?.runNo !== d.task.runNo || expected?.attemptNo !== d.task.attemptNo) {
        throw new StewardError(409, '子任务已改派或进入新尝试，旧按钮已失效，请刷新后操作');
      }
    }
    const childItem = this.deps.store.getWorkItem(d.childWorkItemId);
    if (!childItem || childItem.archivedAt) throw new StewardError(409, '子会话已归档或不可用');
    const childStage = this.deps.store.getStageTask(childStageId);
    this.assertStageActionable(childItem, childStage, childAttempt, true, ADMIN_ACTOR);
    return { delegation: d, childItem, childStage: childStage! };
  }

  private async deliverTextAnswer(
    item: WorkItem,
    stage: StageTask,
    expectedRoundNumber: number,
    text: string,
    actor: 'admin' | 'steward',
    clientMessageId: string,
    deliveryKey?: string,
  ): Promise<number> {
    const view = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
    const lastRound = view.rounds.at(-1);
    if (view.state !== 'question' || lastRound?.state !== 'question' || lastRound.number !== expectedRoundNumber) {
      throw new StewardError(409, '该提问已回答或会话状态已变化');
    }
    if (view.approvals.some(a => a.status === 'pending')) {
      throw new StewardError(409, '当前会话存在待处理审批，请先逐条处理审批');
    }
    const recordIntervention = actor === 'admin' ? {
      sourceKey: `input:${stage.id}:${stage.attempts}:${clientMessageId}`,
      projectId: item.projectId,
      workItemId: item.id,
      stageId: stage.id,
      attempt: stage.attempts,
      agentId: stage.agentId ?? item.requestedAgents?.develop,
      category: 'called' as const,
      subtype: 'answer_question' as const,
      permissionMode: view.permissionMode,
      actor,
    } : undefined;

    if (this.deps.executor.isParked(stage) || Boolean(this.deps.executor.canWakeResume?.(stage))) {
      await this.deps.wakeWithSlot(
        item,
        stage,
        () => this.deps.executor.queueWakeupInput(stage, text, actor, [], [], clientMessageId),
        actor,
      );
      this.deps.executor.recordClientInput?.(stage.id, clientMessageId, 0);
      this.deps.store.recordStageInput(stage, 0, text, actor, recordIntervention);
      return 0;
    }
    if (Boolean(this.deps.executor.canRestartWithInput?.(stage))) {
      if (!this.deps.restartWithInput) throw new StewardError(409, '核心未启用调度，无法重启该会话');
      await this.deps.restartWithInput(item, stage, text, actor, clientMessageId);
      this.deps.executor.recordClientInput?.(stage.id, clientMessageId, 0);
      this.deps.store.recordStageInput(stage, 0, text, actor, recordIntervention);
      return 0;
    }
    const seq = await this.deps.intakeQueue.withExecutionSlot(item.id, () =>
      this.deps.executor.sendInput(stage, text, actor, [], [], clientMessageId, undefined, deliveryKey),
    );
    this.deps.executor.recordClientInput?.(stage.id, clientMessageId, seq);
    if (recordIntervention) recordIntervention.sourceKey = `input:${stage.id}:${stage.attempts}:${seq}`;
    this.deps.store.recordStageInput(stage, seq, text, actor, recordIntervention);
    return seq;
  }

  private saveRememberedAnswer(
    workItemId: string,
    mandateId: string | undefined,
    mandateEpoch: number | undefined,
    mandateRevision: number | undefined,
    topicKey: string | undefined,
    questionSummary: string,
    answerText: string,
    options?: readonly string[],
  ): boolean {
    if (!mandateId || !topicKey || !isOrdinaryQuestionText(questionSummary, options) || !isOrdinaryQuestionText(answerText)) return false;
    const live = parseActiveMandate(this.db, workItemId);
    if (!live || live.id !== mandateId || live.state !== 'tracking') return false;
    if (mandateEpoch != null && live.epoch !== mandateEpoch) return false;
    if (mandateRevision != null && live.revision !== mandateRevision) return false;
    const item = this.deps.store.getWorkItem(workItemId);
    if (!item) return false;
    const readGen = this.deps.preferences.generation(item.projectId, 'read');
    const manageGen = this.deps.preferences.generation(item.projectId, 'manage');
    if (!readGen || !manageGen) return false;
    const at = nowIso();
    this.db.prepare(`INSERT OR REPLACE INTO steward_settled_answers
      (id, project_id, read_generation, manage_generation, mandate_id, mandate_revision, topic_key, question_summary, answer_text, source_kind, source_quote, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'user_answer', ?, ?)`)
      .run(randomUUID(), item.projectId, readGen, manageGen, live.id, live.revision, topicKey, questionSummary.slice(0, 400), answerText.trim(), answerText.trim(), at);
    return true;
  }

  /** 执行单个原生决定：不存第二份审批结论，直接核验请求身份并经原生路径落盘。 */
  async act(raw: unknown): Promise<StewardDecisionActResponse> {
    const parsed = StewardDecisionActSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '决定参数无效');
    const p: StewardDecisionAct = parsed.data;
    if (p.hostId && p.hostId !== this.deps.hostId()) {
      throw new StewardError(409, '主机已切换，旧按钮已失效，请重新核对');
    }
    const expectedKey = decisionIdentityKey(p);
    if (p.identityKey !== expectedKey) {
      throw new StewardError(400, '请求身份与参数不匹配');
    }
    const { item } = this.assertReadableWorkItem(p.workItemId);

    // 1. 方案审批（v4 持久化）
    if (p.kind === 'plan') {
      if (!this.deps.coordinator) throw new StewardError(409, '当前核心未启用自主协作');
      if (!p.chainId || !p.planVersion) throw new StewardError(400, '缺少方案链或版本号');
      if (p.decision !== 'approve' && p.decision !== 'request_changes' && p.decision !== 'reject') {
        throw new StewardError(400, '方案决定仅支持 approve / request_changes / reject');
      }
      await this.deps.withStageInputLock(p.stageId, async () => {
        const latestItem = this.assertReadableWorkItem(p.workItemId).item;
        const primaryStage = this.deps.store.listPrimaryStageTasksByWorkItemIds([latestItem.id]).get(latestItem.id);
        if (!primaryStage || primaryStage.id !== p.stageId || primaryStage.attempts !== p.attempt) {
          throw new StewardError(409, '会话阶段或执行尝试已变化，旧按钮已失效');
        }
        if (this.deps.executor.isSessionLeaving?.(primaryStage) || this.deps.executor.hasExternalProcessForStage?.(primaryStage)) {
          throw new StewardError(409, '当前会话正在交接或被外部终端占用');
        }
        try {
          await this.deps.coordinator!.decidePlan(latestItem.id, {
            action: p.decision as 'approve' | 'request_changes' | 'reject',
            chainId: p.chainId!,
            planVersion: p.planVersion!,
            ...(p.planAnswers && Object.keys(p.planAnswers).length ? { answers: p.planAnswers } : {}),
            ...(p.message?.trim() ? { note: p.message.trim() } : {}),
          }, ADMIN_ACTOR);
        } catch (error) {
          if (error instanceof WorkItemControlError) throw new StewardError(error.status as 400 | 403 | 404 | 409, error.message);
          throw error;
        }
      });
      this.deps.store.recordStewardChanged('decisions');
      const queued = this.deps.intakeQueue.getItemByWorkItemId(item.id)?.status === 'queued'
        || this.deps.store.listPendingDelegationDeliveries(item.id).length > 0;
      return { ok: true, identityKey: p.identityKey, kind: p.kind, persistent: true, acknowledged: false, ...(queued ? { queued: true } : {}) };
    }

    // 2. 协作子任务启动确认（v3 版本化或 legacy v2）
    if (p.kind === 'delegation_start') {
      if (!this.deps.coordinator) throw new StewardError(409, '当前核心未启用自主协作');
      if (!p.delegationId) throw new StewardError(400, '缺少子任务标识');
      if (p.decision !== 'allow' && p.decision !== 'deny' && p.decision !== 'approve' && p.decision !== 'reject') {
        throw new StewardError(400, '委派确认仅支持允许或拒绝');
      }
      const allow = p.decision === 'allow' || p.decision === 'approve';
      const reason = p.message?.trim();
      if (!allow && !reason) throw new StewardError(400, '拒绝启动委派时请填写说明');
      await this.deps.withStageInputLock(p.stageId, async () => {
        const latestItem = this.assertReadableWorkItem(p.workItemId).item;
        const primaryStage = this.deps.store.listPrimaryStageTasksByWorkItemIds([latestItem.id]).get(latestItem.id);
        if (!primaryStage || primaryStage.id !== p.stageId || primaryStage.attempts !== p.attempt) {
          throw new StewardError(409, '父会话阶段或执行尝试已变化，旧按钮已失效');
        }
        if (this.deps.executor.isSessionLeaving?.(primaryStage) || this.deps.executor.hasExternalProcessForStage?.(primaryStage)) {
          throw new StewardError(409, '父会话正在交接或被外部终端占用');
        }
        const d = this.deps.store.getDelegation(p.delegationId!);
        if (!d || d.parentWorkItemId !== latestItem.id) throw new StewardError(404, '协作子任务不存在');
        try {
          if (d.task) {
            if (p.legacy || p.revision !== d.task.revision || p.runNo !== d.task.runNo || p.attemptNo !== d.task.attemptNo) {
              throw new StewardError(409, '子任务已改派或状态已变化，旧按钮已失效');
            }
            await this.deps.coordinator!.control(d.id, {
              requestId: p.requestId,
              action: allow ? 'approve' : 'deny',
              revision: p.revision,
              runNo: p.runNo,
              attemptNo: p.attemptNo,
              ...(reason ? { reason } : {}),
            }, ADMIN_ACTOR);
          } else {
            await this.deps.coordinator!.resolveStartApproval(d.id, allow, reason, ADMIN_ACTOR);
          }
        } catch (error) {
          if (error instanceof StewardError) throw error;
          if (error instanceof WorkItemControlError) throw new StewardError(error.status as 400 | 403 | 404 | 409, error.message);
          throw error;
        }
      });
      this.deps.store.recordStewardChanged('decisions');
      return { ok: true, identityKey: p.identityKey, kind: p.kind, persistent: true, acknowledged: false };
    }

    // 3. 父会话普通文本提问回答
    if (p.kind === 'text_question') {
      if (p.decision !== 'answer') throw new StewardError(400, '文本提问请使用 answer 动作');
      const answerText = p.message?.trim() ?? '';
      if (!answerText) throw new StewardError(400, '请填写回答内容');
      if (!p.roundNumber) throw new StewardError(400, '缺少提问轮次号');
      let questionText = '';
      const seq = await this.deps.withStageInputLock(p.stageId, async () => {
        const latestItem = this.assertReadableWorkItem(p.workItemId).item;
        const stage = this.assertStageActionable(latestItem, this.deps.store.getStageTask(p.stageId), p.attempt, false, ADMIN_ACTOR);
        const preView = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
        questionText = preView.rounds.find(r => r.number === p.roundNumber)?.conclusion ?? '';
        try {
          return await this.deliverTextAnswer(latestItem, stage, p.roundNumber!, answerText, ADMIN_ACTOR, p.requestId, p.requestId);
        } catch (error) {
          if (error instanceof IntakeQueueError || error instanceof StewardError) throw error;
          throw new StewardError(409, (error as Error).message);
        }
      });
      let settledSaved = false;
      if (p.rememberForMandate) {
        const computed = computeQuestionTopic(questionText, undefined, this.deps.projects().map(pr => pr.name));
        if (computed && (!p.topicKey || p.topicKey === computed.topicKey)) {
          settledSaved = this.saveRememberedAnswer(item.id, p.mandateId, p.mandateEpoch, p.mandateRevision, computed.topicKey, questionText, answerText);
        }
      }
      this.deps.store.recordStewardChanged('decisions');
      return { ok: true, identityKey: p.identityKey, kind: p.kind, persistent: false, acknowledged: true, seq, ...(settledSaved ? { settledSaved: true } : {}) };
    }

    // 4. 父/子会话原生工具审批与结构化提问
    const isChild = p.kind === 'child_approval' || p.kind === 'child_question';
    const isQuestion = p.kind === 'question' || p.kind === 'child_question';
    if (p.decision !== 'allow' && p.decision !== 'deny') throw new StewardError(400, '请明确选择允许或拒绝');
    if (!p.approvalId) throw new StewardError(400, '缺少原请求 ID');
    const allow = p.decision === 'allow';
    const reason = p.message?.trim();
    if (!allow && !isQuestion && !reason) throw new StewardError(400, '拒绝工具审批时请填写拒绝理由');
    const targetStageId = isChild ? p.childStageId : p.stageId;
    const targetAttempt = isChild ? p.childAttempt : p.attempt;
    if (!targetStageId || !targetAttempt) throw new StewardError(400, '缺少目标阶段或尝试号');

    let questionSummary = '';
    let singleOrdinaryQ: ApprovalQuestion | undefined;
    const decided = await this.deps.withStageInputLock(targetStageId, async () => {
      const latestParent = this.assertReadableWorkItem(p.workItemId).item;
      let targetItem = latestParent;
      let targetStage: StageTask;
      if (isChild) {
        if (!p.delegationId) throw new StewardError(400, '缺少子任务标识');
        const checked = this.assertChildDelegationActionable(latestParent.id, p.delegationId, targetStageId, targetAttempt, {
          revision: p.revision, runNo: p.runNo, attemptNo: p.attemptNo,
        });
        targetItem = checked.childItem;
        targetStage = checked.childStage;
      } else {
        targetStage = this.assertStageActionable(latestParent, this.deps.store.getStageTask(targetStageId), targetAttempt, true, ADMIN_ACTOR);
      }

      const rawMeta = this.deps.executor.pendingApprovalDetails(targetStage).find(x => x.id === p.approvalId);
      if (!rawMeta) throw new StewardError(409, '该请求已处理、已作废或不存在');
      if (isQuestion !== Boolean(rawMeta.questions?.length)) throw new StewardError(409, '请求类型已变化，请刷新');
      questionSummary = rawMeta.detail;
      if (isQuestion && rawMeta.questions?.length === 1 && !rawMeta.questions.some(q => q.isSecret) && !rawMeta.safetyHits?.length) {
        singleOrdinaryQ = rawMeta.questions[0];
      }

      let result: { seq: number; request: ApprovalView };
      try {
        result = await this.deps.intakeQueue.withExecutionSlot(latestParent.id, () =>
          this.deps.executor.decide(
            targetStage,
            p.approvalId!,
            allow,
            ADMIN_ACTOR,
            allow ? undefined : reason,
            allow && isQuestion ? p.answers : undefined,
            { allowOnceOnly: true },
          ),
        );
      } catch (error) {
        if (error instanceof IntakeQueueError) throw error;
        throw new StewardError(409, (error as Error).message);
      }

      const session = this.deps.executor.sessionSnapshotForRuntime(targetStage, { retain: false });
      const parentStage = isChild ? this.deps.store.listStageTasks(latestParent.id)[0] : targetStage;
      const subtype = isChild
        ? (result.request.questions?.length ? 'delegation_question' : 'delegation_approval')
        : 'tool_approval';
      this.deps.store.recordApproval(targetStage, {
        requestId: result.request.id,
        tool: result.request.tool,
        detail: result.request.detail,
        scope: result.request.scope,
        allowed: allow,
        inputSeq: result.seq,
      }, ADMIN_ACTOR, {
        sourceKey: `approval:${targetStage.id}:${targetStage.attempts}:${result.request.id}`,
        projectId: targetItem.projectId,
        workItemId: latestParent.id,
        stageId: parentStage?.id ?? targetStage.id,
        attempt: parentStage?.attempts ?? targetStage.attempts,
        agentId: targetStage.agentId ?? targetItem.requestedAgents?.develop,
        category: 'called',
        subtype,
        permissionMode: session.permissionMode,
        actor: ADMIN_ACTOR,
        ...(!allow && reason ? { reason } : {}),
      });
      if (isChild && parentStage) {
        this.deps.executor.notifySessionChange(parentStage.id, { immediate: true });
      }
      return result;
    });

    let settledSaved = false;
    if (allow && isQuestion && p.rememberForMandate && singleOrdinaryQ) {
      const vals = p.answers?.[singleOrdinaryQ.id] ?? Object.values(p.answers ?? {}).flat();
      if (vals.length === 1 && vals[0]?.trim()) {
        const qOptions = singleOrdinaryQ.options?.map(o => o.label);
        const qLabel = singleOrdinaryQ.header ? `${singleOrdinaryQ.header}：${singleOrdinaryQ.question}` : singleOrdinaryQ.question;
        const computed = computeQuestionTopic(qLabel, qOptions, this.deps.projects().map(pr => pr.name));
        if (computed && (!p.topicKey || p.topicKey === computed.topicKey)) {
          settledSaved = this.saveRememberedAnswer(
            item.id, p.mandateId, p.mandateEpoch, p.mandateRevision,
            computed.topicKey, qLabel || questionSummary, vals[0], qOptions,
          );
        }
      }
    }
    this.deps.store.recordStewardChanged('decisions');
    // ST-11：原生工具/子任务权限审批不播放管家应答动画，仅普通提问回答首次受理成功时返回 acknowledged: true
    return { ok: true, identityKey: p.identityKey, kind: p.kind, persistent: false, acknowledged: isQuestion, seq: decided.seq, ...(settledSaved ? { settledSaved: true } : {}) };
  }

  /** 对同主题合并的普通询问一次答复：逐项独立验权、验活与投递；单项失效仅跳过该项并如实回报每项状态。 */
  async answerBatch(raw: unknown): Promise<StewardDecisionBatchResponse> {
    const parsed = StewardDecisionBatchAnswerSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '批量答复参数无效');
    const p = parsed.data;
    if (p.hostId && p.hostId !== this.deps.hostId()) {
      throw new StewardError(409, '主机已切换，旧按钮已失效，请重新核对');
    }
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(409, '管家当前已停用');
    const allowedProjects = new Set(settings.projectIds);
    const projectMap = new Map(this.deps.projects().filter(pr => allowedProjects.has(pr.id)).map(pr => [pr.id, pr.name]));
    const projectNames = [...projectMap.values()];

    const payloadJson = JSON.stringify(p);
    const existingAny = this.db.prepare('SELECT batch_id, request_json FROM steward_decision_deliveries WHERE request_id = ? LIMIT 1').get(p.requestId);
    if (existingAny) {
      if (existingAny.request_json !== payloadJson) {
        throw new StewardError(409, '批量答复请求 ID 已用于其他内容');
      }
      // 重放查询必须联表校验当前 steward_access，绝不泄漏已撤权项目或未授权会话标题
      const existingRows = this.db.prepare(`SELECT d.*, w.title FROM steward_decision_deliveries d
        JOIN steward_access r ON r.project_id = d.project_id AND r.purpose = 'read' AND r.generation = d.read_generation
        LEFT JOIN work_items w ON w.id = d.work_item_id
        WHERE d.request_id = ? ORDER BY d.rowid`).all(p.requestId);
      return {
        batchId: String(existingAny.batch_id),
        requestId: p.requestId,
        acknowledged: false,
        replayed: true,
        results: existingRows.filter(r => allowedProjects.has(String(r.project_id))).map(r => ({
          id: String(r.id),
          batchId: String(r.batch_id),
          requestId: String(r.request_id),
          identityKey: String(r.identity_key),
          decisionKind: r.decision_kind as StewardDecisionDelivery['decisionKind'],
          mode: r.mode as StewardDecisionDelivery['mode'],
          projectId: String(r.project_id),
          project: projectMap.get(String(r.project_id)) ?? String(r.project_id),
          workItemId: String(r.work_item_id),
          stageId: String(r.stage_id),
          title: String(r.title ?? ''),
          attempt: Number(r.attempt),
          ...(r.topic_key ? { topicKey: String(r.topic_key) } : {}),
          answerPreview: String(r.answer_preview),
          sourceQuote: String(r.source_quote),
          status: r.status as StewardDecisionDelivery['status'],
          reason: String(r.reason),
          ...(r.input_seq != null ? { inputSeq: Number(r.input_seq) } : {}),
          createdAt: String(r.created_at),
        })),
      };
    }

    // 严格校验 answerText 与 answers 的全部值，防止通过 answers 绕过敏感词校验或伪造审计记录
    const answersFlat = p.answers ? Object.values(p.answers).flat().map(v => v.trim()).filter(Boolean) : [];
    const answersJoined = answersFlat.join('；');
    if (p.answers) {
      if (!answersFlat.length || answersFlat.some(v => !isOrdinaryQuestionText(v))) {
        throw new StewardError(400, '批量答复选项内容包含受限词或为空，请逐条到原会话处理');
      }
      if (p.answerText?.trim() && p.answerText.trim() !== answersJoined) {
        throw new StewardError(400, '批量答复的文本与选项内容不一致');
      }
    }
    const answerPreview = (answersJoined || p.answerText?.trim() || '').slice(0, 300);
    if (!answerPreview || !isOrdinaryQuestionText(answerPreview)) {
      throw new StewardError(400, '批量答复仅适用于普通非风险询问');
    }

    const batchId = randomUUID();
    const results: StewardDecisionDelivery[] = [];
    const seenKeys = new Set<string>();

    const recordDelivery = (
      entry: Omit<StewardDecisionDelivery, 'id' | 'batchId' | 'requestId' | 'createdAt'>,
      readGen: number,
      mandateId?: string,
      mandateEpoch?: number,
      mandateRevision?: number,
    ) => {
      const id = randomUUID();
      const createdAt = nowIso();
      if (readGen > 0) {
        this.db.prepare(`INSERT OR IGNORE INTO steward_decision_deliveries
          (id, batch_id, request_id, identity_key, decision_kind, mode, project_id, read_generation, work_item_id, stage_id, attempt, mandate_id, mandate_epoch, mandate_revision, topic_key, answer_preview, source_quote, status, reason, input_seq, request_json, created_at)
          VALUES (?, ?, ?, ?, ?, 'batch_user', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            id, batchId, p.requestId, entry.identityKey, entry.decisionKind,
            entry.projectId, readGen, entry.workItemId, entry.stageId, entry.attempt,
            mandateId ?? null, mandateEpoch ?? null, mandateRevision ?? null,
            p.topicKey, entry.answerPreview, entry.sourceQuote, entry.status, entry.reason,
            entry.inputSeq ?? null, payloadJson, createdAt,
          );
      }
      results.push({ id, batchId, requestId: p.requestId, createdAt, ...entry });
    };

    for (const target of p.targets) {
      if (seenKeys.has(target.identityKey)) continue;
      seenKeys.add(target.identityKey);
      const expectedKey = decisionIdentityKey(target);
      const item = this.deps.store.getWorkItem(target.workItemId);
      const projectId = item?.projectId ?? '';
      this.deps.preferences.reconcile();
      const currentSettings = this.deps.preferences.read();
      const readGen = projectId && currentSettings.projectIds.includes(projectId)
        ? this.deps.preferences.generation(projectId, 'read')
        : undefined;

      // 对未授权或不存在的目标统一脱敏且不持久化，绝不泄漏真实项目名/会话标题或留下孤儿回执
      if (!item || !readGen) {
        recordDelivery({
          identityKey: target.identityKey, decisionKind: target.kind, mode: 'batch_user',
          projectId: 'unauthorized', project: '未授权项目', workItemId: target.workItemId, stageId: target.stageId,
          title: '', attempt: target.attempt, topicKey: p.topicKey, answerPreview, sourceQuote: answerPreview,
          status: 'skipped_unauthorized', reason: '项目不在可读范围或已撤权',
        }, 0);
        continue;
      }
      const project = projectMap.get(projectId) ?? projectId;
      const title = item.title;
      if (target.identityKey !== expectedKey || item.archivedAt) {
        recordDelivery({
          identityKey: target.identityKey, decisionKind: target.kind, mode: 'batch_user',
          projectId, project, workItemId: item.id, stageId: target.stageId, title, attempt: target.attempt,
          topicKey: p.topicKey, answerPreview, sourceQuote: answerPreview,
          status: 'skipped_stale', reason: item.archivedAt ? '会话已归档' : '请求身份无效',
        }, readGen, target.mandateId, target.mandateEpoch, target.mandateRevision);
        continue;
      }

      const lockStageId = target.kind === 'child_question' ? (target.childStageId ?? target.stageId) : target.stageId;
      try {
        const outcome = await this.deps.withStageInputLock(lockStageId, async () => {
          this.deps.preferences.reconcile();
          const curGen = this.deps.preferences.generation(item.projectId, 'read');
          if (!curGen || !this.deps.preferences.read().enabled) {
            return { status: 'skipped_unauthorized' as const, reason: '授权已撤回', deliveredPreview: answerPreview };
          }
          if (target.kind === 'text_question') {
            if (!target.roundNumber) return { status: 'skipped_stale' as const, reason: '缺少提问轮次', deliveredPreview: answerPreview };
            const stage = this.deps.store.getStageTask(target.stageId);
            if (!stage || stage.status === 'completed' || stage.attempts !== target.attempt) {
              return { status: 'skipped_stale' as const, reason: '执行尝试已变化或会话已结束', deliveredPreview: answerPreview };
            }
            if (this.deps.executor.isSessionLeaving?.(stage) || this.deps.executor.hasExternalProcessForStage?.(stage)) {
              return { status: 'skipped_stale' as const, reason: '会话正在交接或被外部终端占用', deliveredPreview: answerPreview };
            }
            const view = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
            const lastRound = view.rounds.at(-1);
            if (view.state !== 'question' || lastRound?.state !== 'question' || lastRound.number !== target.roundNumber) {
              return { status: 'skipped_stale' as const, reason: '提问已在其他端处理或进入下一轮', deliveredPreview: answerPreview };
            }
            if (view.approvals.some(a => a.status === 'pending')) {
              return { status: 'skipped_stale' as const, reason: '存在待处理的原生审批，已跳过合并回复', deliveredPreview: answerPreview };
            }
            const topic = computeQuestionTopic(lastRound.conclusion ?? '', undefined, projectNames);
            if (!topic || topic.topicKey !== p.topicKey) {
              return { status: 'skipped_stale' as const, reason: '提问内容已变化，与本次主题不匹配', deliveredPreview: answerPreview };
            }
            const deliveryKey = `${p.requestId}:${target.identityKey}`;
            const seq = await this.deliverTextAnswer(item, stage, target.roundNumber, answerPreview, ADMIN_ACTOR, deliveryKey, deliveryKey);
            if (p.rememberForMandate) {
              this.saveRememberedAnswer(item.id, target.mandateId, target.mandateEpoch, target.mandateRevision, topic.topicKey, lastRound.conclusion ?? '', answerPreview);
            }
            return { status: 'delivered' as const, reason: '', inputSeq: seq, deliveredPreview: answerPreview };
          }

          // Structured question (parent or child)
          const isChild = target.kind === 'child_question';
          let targetItem = item;
          let targetStage: StageTask;
          try {
            if (isChild) {
              if (!target.delegationId || !target.childStageId || !target.childAttempt) {
                return { status: 'skipped_stale' as const, reason: '子任务参数不完整', deliveredPreview: answerPreview };
              }
              const checked = this.assertChildDelegationActionable(item.id, target.delegationId, target.childStageId, target.childAttempt, {
                revision: target.revision, runNo: target.runNo, attemptNo: target.attemptNo,
              });
              targetItem = checked.childItem;
              targetStage = checked.childStage;
            } else {
              targetStage = this.assertStageActionable(item, this.deps.store.getStageTask(target.stageId), target.attempt, true, ADMIN_ACTOR);
            }
          } catch (error) {
            return { status: 'skipped_stale' as const, reason: (error as Error).message, deliveredPreview: answerPreview };
          }

          const rawMeta = this.deps.executor.pendingApprovalDetails(targetStage).find(x => x.id === target.approvalId);
          if (!rawMeta || !rawMeta.questions?.length) {
            return { status: 'skipped_stale' as const, reason: '提问已在其他端回答或已作废', deliveredPreview: answerPreview };
          }
          if (rawMeta.questions.length !== 1 || rawMeta.questions.some(q => q.isSecret) || rawMeta.safetyHits?.length) {
            return { status: 'skipped_stale' as const, reason: '含敏感字段、多题或安全命中，不能合并答复', deliveredPreview: answerPreview };
          }
          const singleQ = rawMeta.questions[0]!;
          const qOptions = singleQ.options?.map(o => o.label);
          const qLabel = singleQ.header ? `${singleQ.header}：${singleQ.question}` : singleQ.question;
          const topic = computeQuestionTopic(qLabel, qOptions, projectNames);
          if (!topic || topic.topicKey !== p.topicKey) {
            return { status: 'skipped_stale' as const, reason: '提问主题已变化', deliveredPreview: answerPreview };
          }
          const resolvedAnswers = p.answers?.[singleQ.id]?.length
            ? { [singleQ.id]: p.answers[singleQ.id]! }
            : resolveStructuredAnswerFromText(singleQ, answerPreview);
          if (!resolvedAnswers) {
            return { status: 'skipped_stale' as const, reason: '答复内容不在该提问可选范围内', deliveredPreview: answerPreview };
          }
          const checkedAnswers = checkAnswers(rawMeta.questions, resolvedAnswers);
          const actualVals = Object.values(checkedAnswers).flat().map(v => v.trim()).filter(Boolean);
          if (!actualVals.length || actualVals.some(v => !isOrdinaryQuestionText(v, qOptions))) {
            return { status: 'skipped_stale' as const, reason: '答复内容包含受限词，不能合并答复', deliveredPreview: answerPreview };
          }
          const deliveredPreview = actualVals.join('；').slice(0, 300);
          const decided = await this.deps.intakeQueue.withExecutionSlot(item.id, () =>
            this.deps.executor.decide(targetStage, target.approvalId!, true, ADMIN_ACTOR, undefined, checkedAnswers, { allowOnceOnly: true }),
          );
          const session = this.deps.executor.sessionSnapshotForRuntime(targetStage, { retain: false });
          const parentStage = isChild ? this.deps.store.listStageTasks(item.id)[0] : targetStage;
          this.deps.store.recordApproval(targetStage, {
            requestId: decided.request.id, tool: decided.request.tool, detail: decided.request.detail,
            scope: decided.request.scope, allowed: true, inputSeq: decided.seq,
          }, ADMIN_ACTOR, {
            sourceKey: `approval:${targetStage.id}:${targetStage.attempts}:${decided.request.id}`,
            projectId: targetItem.projectId,
            workItemId: item.id,
            stageId: parentStage?.id ?? targetStage.id,
            attempt: parentStage?.attempts ?? targetStage.attempts,
            agentId: targetStage.agentId ?? targetItem.requestedAgents?.develop,
            category: 'called',
            subtype: isChild ? 'delegation_question' : 'tool_approval',
            permissionMode: session.permissionMode,
            actor: ADMIN_ACTOR,
          });
          if (isChild && parentStage) this.deps.executor.notifySessionChange(parentStage.id, { immediate: true });
          if (p.rememberForMandate && actualVals.length === 1) {
            this.saveRememberedAnswer(item.id, target.mandateId, target.mandateEpoch, target.mandateRevision, topic.topicKey, qLabel || rawMeta.detail, actualVals[0]!, qOptions);
          }
          return { status: 'delivered' as const, reason: '', inputSeq: decided.seq, deliveredPreview };
        });

        recordDelivery({
          identityKey: target.identityKey, decisionKind: target.kind, mode: 'batch_user',
          projectId, project, workItemId: item.id, stageId: target.stageId, title, attempt: target.attempt,
          topicKey: p.topicKey, answerPreview: outcome.deliveredPreview, sourceQuote: outcome.deliveredPreview,
          status: outcome.status, reason: outcome.reason,
          ...('inputSeq' in outcome && outcome.inputSeq !== undefined ? { inputSeq: outcome.inputSeq } : {}),
        }, outcome.status === 'skipped_unauthorized' ? 0 : readGen, target.mandateId, target.mandateEpoch, target.mandateRevision);
      } catch (error) {
        const isNoSlot = error instanceof IntakeQueueError && error.code === 'INTAKE_CAPACITY_BUSY';
        recordDelivery({
          identityKey: target.identityKey, decisionKind: target.kind, mode: 'batch_user',
          projectId, project, workItemId: item.id, stageId: target.stageId, title, attempt: target.attempt,
          topicKey: p.topicKey, answerPreview, sourceQuote: answerPreview,
          status: isNoSlot ? 'no_slot' : 'failed',
          reason: error instanceof Error ? error.message : '答复失败',
        }, readGen, target.mandateId, target.mandateEpoch, target.mandateRevision);
      }
    }

    this.deps.store.recordStewardChanged('decisions');
    return { batchId, requestId: p.requestId, acknowledged: results.some(r => r.status === 'delivered'), results };
  }

  /**
   * 对正在跟踪（tracking）的托管会话中、明确匹配约定已定答案（steward_settled_answers）的普通询问执行幂等自动答复：
   * - 单飞锁防重入；
   * - 每 (mandate_id, mandate_revision, topic_key) 数据库级唯一索引限制最多自动答复 1 次，杜绝死循环；
   * - 进入 withStageInputLock 后二次校验授权、epoch、revision、队列与实时状态；
   * - actor = 'steward'，绝不写入 interventions（不伪造人工介入），透传 deliveryKey 防崩溃重发。
   */
  async reconcileSettledQuestions(): Promise<StewardDecisionDelivery[]> {
    if (this.disposed) return [];
    if (this.reconcileInFlight) {
      this.reconcileQueued = true;
      return this.reconcileInFlight;
    }
    const run = async (): Promise<StewardDecisionDelivery[]> => {
      const delivered: StewardDecisionDelivery[] = [];
      try {
        do {
          this.reconcileQueued = false;
          const batch = await this.reconcileSettledPass();
          delivered.push(...batch);
        } while (this.reconcileQueued && !this.disposed);
      } finally {
        this.reconcileInFlight = undefined;
      }
      return delivered;
    };
    this.reconcileInFlight = run();
    return this.reconcileInFlight;
  }

  private async reconcileSettledPass(): Promise<StewardDecisionDelivery[]> {
    const snapshot = await this.list();
    const candidates = snapshot.items.filter(item =>
      item.actionable
      && item.mergeable
      && item.topicKey
      && item.settledMatch
      && item.mandate?.state === 'tracking'
      && (item.kind === 'question' || item.kind === 'child_question' || item.kind === 'text_question'),
    );
    if (!candidates.length) return [];

    const delivered: StewardDecisionDelivery[] = [];
    const batchId = randomUUID();
    const projectNames = this.deps.projects().map(pr => pr.name);

    for (const candidate of candidates) {
      const mandateSnap = candidate.mandate!;
      const topicKey = candidate.topicKey!;
      const settled = candidate.settledMatch!;
      if (this.alreadyAutoAnswered(mandateSnap.id, mandateSnap.revision, topicKey)) continue;
      const actionKey = `steward:auto_answer:${digest(candidate.identityKey).slice(0, 32)}`;
      // 严禁 INSERT OR REPLACE：已被 epoch++ 取消或已送出的动作永不复活
      if (this.db.prepare('SELECT 1 FROM steward_actions WHERE action_key = ?').get(actionKey)) continue;

      const lockStageId = candidate.kind === 'child_question' ? (candidate.childStageId ?? candidate.stageId) : candidate.stageId;
      const delivery = await this.deps.withStageInputLock(lockStageId, async (): Promise<StewardDecisionDelivery | undefined> => {
        this.deps.preferences.reconcile();
        const settings = this.deps.preferences.read();
        if (!settings.enabled) return undefined;
        const readGen = this.deps.preferences.generation(candidate.projectId, 'read');
        const manageGen = this.deps.preferences.generation(candidate.projectId, 'manage');
        if (!readGen || !manageGen) return undefined;
        const liveMandate = parseActiveMandate(this.db, candidate.workItemId);
        if (!liveMandate || liveMandate.id !== mandateSnap.id || liveMandate.state !== 'tracking'
          || liveMandate.epoch !== mandateSnap.epoch || liveMandate.revision !== mandateSnap.revision) return undefined;
        if (this.deps.userBusy?.(candidate.workItemId) || this.followUpQueue.hasActiveItems(candidate.stageId) || (lockStageId !== candidate.stageId && this.followUpQueue.hasActiveItems(lockStageId))) return undefined;
        if (this.alreadyAutoAnswered(liveMandate.id, liveMandate.revision, topicKey)) return undefined;
        const latestSettled = this.lookupSettled(liveMandate.id, liveMandate.revision, topicKey);
        if (!latestSettled || latestSettled.answerText !== settled.answerText) return undefined;

        const parentItem = this.deps.store.getWorkItem(candidate.workItemId);
        if (!parentItem || parentItem.archivedAt) return undefined;

        const reserved = this.db.prepare(`INSERT OR IGNORE INTO steward_actions
          (action_key, mandate_id, epoch, revision, attempt, state) VALUES (?, ?, ?, ?, ?, 'pending')`)
          .run(actionKey, liveMandate.id, liveMandate.epoch, liveMandate.revision, candidate.attempt);
        if (!reserved.changes) return undefined;

        let seq: number;
        try {
          if (candidate.kind === 'text_question') {
            const stage = this.assertStageActionable(parentItem, this.deps.store.getStageTask(candidate.stageId), candidate.attempt, false, 'steward');
            const view = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
            const lastRound = view.rounds.at(-1);
            const liveTopic = computeQuestionTopic(lastRound?.conclusion ?? '', undefined, projectNames);
            if (!liveTopic || liveTopic.topicKey !== topicKey || lastRound?.number !== candidate.roundNumber) {
              throw new StewardError(409, '提问内容已变更');
            }
            seq = await this.deliverTextAnswer(parentItem, stage, candidate.roundNumber!, latestSettled.answerText, 'steward', actionKey, actionKey);
          } else {
            const isChild = candidate.kind === 'child_question';
            let targetStage: StageTask;
            if (isChild) {
              const checked = this.assertChildDelegationActionable(parentItem.id, candidate.delegationId!, candidate.childStageId!, candidate.childAttempt!, {
                revision: candidate.revision, runNo: candidate.runNo, attemptNo: candidate.attemptNo,
              });
              targetStage = checked.childStage;
            } else {
              targetStage = this.assertStageActionable(parentItem, this.deps.store.getStageTask(candidate.stageId), candidate.attempt, true, 'steward');
            }
            const rawMeta = this.deps.executor.pendingApprovalDetails(targetStage).find(x => x.id === candidate.approvalId);
            if (!rawMeta || rawMeta.questions?.length !== 1 || rawMeta.questions.some(q => q.isSecret) || rawMeta.safetyHits?.length) {
              throw new StewardError(409, '提问已不可自动答复');
            }
            const singleQ = rawMeta.questions[0]!;
            const liveTopic = computeQuestionTopic(singleQ.header ? `${singleQ.header}：${singleQ.question}` : singleQ.question, singleQ.options?.map(o => o.label), projectNames);
            if (!liveTopic || liveTopic.topicKey !== topicKey) throw new StewardError(409, '提问主题已变化');
            const mapped = resolveStructuredAnswerFromText(singleQ, latestSettled.answerText);
            if (!mapped) throw new StewardError(409, '约定答案不在可选项内');
            const checkedAnswers = checkAnswers(rawMeta.questions, mapped);
            const decided = await this.deps.intakeQueue.withExecutionSlot(parentItem.id, () =>
              this.deps.executor.decide(targetStage, candidate.approvalId!, true, 'steward', undefined, checkedAnswers, { allowOnceOnly: true }),
            );
            seq = decided.seq;
            // 自动答复严禁写入 interventions 表（不冒充人工介入），仅写 stage_task.approval 事实事件
            this.deps.store.recordApproval(targetStage, {
              requestId: decided.request.id, tool: decided.request.tool, detail: decided.request.detail,
              scope: decided.request.scope, allowed: true, inputSeq: decided.seq,
            }, 'steward', undefined);
            if (isChild) {
              const parentStage = this.deps.store.listStageTasks(parentItem.id)[0];
              if (parentStage) this.deps.executor.notifySessionChange(parentStage.id, { immediate: true });
            }
          }
        } catch (error) {
          if (error instanceof IntakeQueueError && error.code === 'INTAKE_CAPACITY_BUSY') {
            // 槽位不足时未写任何 inbox，释放 pending 占位以便后续或人工重试
            this.db.prepare("DELETE FROM steward_actions WHERE action_key = ? AND state = 'pending'").run(actionKey);
          } else {
            this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
          }
          return undefined;
        }

        const id = randomUUID();
        const createdAt = nowIso();
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
          this.db.prepare(`INSERT OR IGNORE INTO steward_decision_deliveries
            (id, batch_id, request_id, identity_key, decision_kind, mode, project_id, read_generation, manage_generation, work_item_id, stage_id, attempt, mandate_id, mandate_epoch, mandate_revision, topic_key, answer_preview, source_quote, status, reason, input_seq, request_json, created_at)
            VALUES (?, ?, ?, ?, ?, 'auto_settled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'delivered', '', ?, NULL, ?)`)
            .run(
              id, batchId, actionKey, candidate.identityKey, candidate.kind,
              candidate.projectId, readGen, manageGen, candidate.workItemId, candidate.stageId, candidate.attempt,
              liveMandate.id, liveMandate.epoch, liveMandate.revision, topicKey,
              latestSettled.answerText.slice(0, 300), latestSettled.sourceQuote.slice(0, 300), seq, createdAt,
            );
          this.deps.store.recordStewardChanged('decisions');
        });
        return {
          id, batchId, requestId: actionKey, identityKey: candidate.identityKey,
          decisionKind: candidate.kind as StewardDecisionDelivery['decisionKind'],
          mode: 'auto_settled',
          projectId: candidate.projectId, project: candidate.project,
          workItemId: candidate.workItemId, stageId: candidate.stageId, title: candidate.title,
          attempt: candidate.attempt, topicKey,
          answerPreview: latestSettled.answerText.slice(0, 300),
          sourceQuote: latestSettled.sourceQuote.slice(0, 300),
          status: 'delivered', reason: '', inputSeq: seq, createdAt,
        };
      });
      if (delivery) delivered.push(delivery);
    }
    return delivered;
  }
}
