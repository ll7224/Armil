/**
 * 审批规则：总管代办（偃师大厅 L7，设计见 docs/superpowers/specs/2026-11-12-lobby-design.md 第 9 节）。
 *
 * 每类待决定事项选一个处理方式：你批准 / 总管代办。条件由核心按写死的规则判定，不由模型判定；
 * 默认全部关闭，按项目逐条打开；发布与「CI 配置、敏感文件、疑似密钥」两类锁定，不能打开。
 *
 * 代办分两步，留出撤销的时间：
 * 1. 条件满足时登记一条 scheduled 代办（命中的条件、当时的证据快照），同一对象同一版本只登记一次；
 * 2. 到执行时刻再核对一次（对象仍待定、版本没变、规则仍打开、条件仍满足）才执行，决定人记为 policy:<规则>；
 *    条件不再满足时记为 skipped 并写明原因，事情照样留给你。执行之前可以撤销。
 * 澄清问题的答案由总管只读地起草（见 coordination.ts），这里只负责登记与按时提交。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from './config.js';
import type { WorkItemControlAction, WorkItemControlInput } from './work-item-control.js';
import type { Escalation, GateApproval, StageTask, TaskStore } from './store.js';

/** 可以打开的规则 */
export const POLICY_RULES = ['clarification', 'merge-low-risk', 'escalation-known-host', 'blocked-retry'] as const;
export type PolicyRule = typeof POLICY_RULES[number];

/** 规则表：每类待决定事项的处理方式；rule 为空的只能由你决定，locked 的不能打开 */
export const POLICY_CATALOG: Array<{ category: string; rule?: PolicyRule; locked?: boolean; condition: string }> = [
  { category: '方案审核', condition: '方案决定任务做什么，始终由你批准' },
  { category: '澄清问题', rule: 'clarification', condition: '资料与历史里找得到答案的由总管回答，每题注明出处；有一题找不到就整轮留给你' },
  { category: '合并：低风险改动', rule: 'merge-low-risk', condition: 'CI 与测试都通过、只改允许路径（交付检查没有需要批准的发现）、没有被平台拒绝过、改动不超过 200 行' },
  { category: '合并：其他改动', condition: '不满足低风险条件的合并由你批准' },
  { category: '发布', locked: true, condition: '影响线上，锁定为你批准' },
  { category: '越界：以前批准过的主机', rule: 'escalation-known-host', condition: '同一项目里你批准过同一主机的网络访问' },
  { category: '越界：新主机', condition: '没批准过的主机由你批准' },
  { category: '越界：CI 配置、敏感文件、疑似密钥', locked: true, condition: '可能泄露凭证或改动流水线，锁定为你批准' },
  { category: '执行受阻（可重试）', rule: 'blocked-retry', condition: '上游限流、Worker 中断或失联等可重试的原因；同一阶段只代办一次重试' },
  { category: '任务关系：改变承诺的', condition: '改变目标、优先级或交付承诺，由你批准' },
];

/** 低风险合并的改动行数上限（新增 + 删除） */
export const LOW_RISK_LINES = 200;

/** 从登记到执行的间隔：这段时间里可以撤销 */
export const DEFAULT_GRACE_MS = 5 * 60_000;

/** 可以直接重试的受阻原因 */
const RETRYABLE = [/429/, /限流/, /rate.?limit/i, /Worker.{0,8}(中断|失联)/, /interrupted/i, /失去租约/, /连接.{0,6}(中断|断开)/];

export interface PolicyAction {
  id: string;
  projectId: string;
  workItemId: string;
  rule: PolicyRule;
  /** 对象及其版本：同一对象同一版本只代办一次 */
  objectKey: string;
  action: 'approve-gate' | 'approve-escalation' | 'retry' | 'answer';
  targetId: string;
  input?: Record<string, unknown>;
  /** 命中的条件（给人看的文字） */
  conditions: string[];
  /** 当时的证据快照 */
  evidence: Record<string, unknown>;
  status: 'scheduled' | 'done' | 'revoked' | 'skipped';
  executeAt: string;
  /** 跳过或撤销的原因 */
  reason?: string;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
}

type Row = Record<string, any>;
const actionFrom = (r: Row): PolicyAction => ({ id: r.id, projectId: r.project_id, workItemId: r.work_item_id, rule: r.rule, objectKey: r.object_key, action: r.action,
  targetId: r.target_id, ...(r.input ? { input: JSON.parse(r.input) } : {}), conditions: JSON.parse(r.conditions), evidence: JSON.parse(r.evidence), status: r.status,
  executeAt: r.execute_at, ...(r.reason ? { reason: r.reason } : {}), createdAt: r.created_at, ...(r.decided_at ? { decidedAt: r.decided_at, decidedBy: r.decided_by } : {}) });

/** 规则引擎的业务错误（打开锁定的规则、撤销已执行的代办等） */
export class PolicyError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** 一件候选：条件满足时要登记的代办 */
interface Candidate { projectId: string; workItemId: string; rule: PolicyRule; objectKey: string; action: PolicyAction['action']; targetId: string; input?: Record<string, unknown>; conditions: string[]; evidence: Record<string, unknown> }

export interface PolicyEngineDeps {
  db: DatabaseSync;
  store: TaskStore;
  projects: readonly ProjectConfig[];
  /** 受阻任务的重试：经调度器确认旧执行已退出（与 API 相同）；缺省直接调用存储层 */
  control?: (workItemId: string, action: WorkItemControlAction, input: WorkItemControlInput, actor: string) => Promise<void>;
  /** 从登记到执行的间隔（毫秒），缺省 5 分钟 */
  graceMs?: number;
  now?: () => number;
}

export class PolicyEngine {
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private dirty = false;
  constructor(private readonly deps: PolicyEngineDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  // —— 规则开关 ——

  /** 各项目的规则开关（没有记录的为关闭） */
  policies(): Array<{ projectId: string; rule: PolicyRule; enabled: boolean; updatedAt?: string; updatedBy?: string }> {
    const rows = new Map((this.deps.db.prepare('SELECT * FROM approval_policies').all() as Row[]).map(r => [`${r.project_id}:${r.rule}`, r]));
    return this.deps.projects.flatMap(project => POLICY_RULES.map(rule => {
      const row = rows.get(`${project.id}:${rule}`);
      return { projectId: project.id, rule, enabled: Boolean(row?.enabled), ...(row ? { updatedAt: row.updated_at, updatedBy: row.updated_by } : {}) };
    }));
  }

  enabled(projectId: string, rule: PolicyRule): boolean {
    return Boolean((this.deps.db.prepare('SELECT enabled FROM approval_policies WHERE project_id = ? AND rule = ?').get(projectId, rule) as Row | undefined)?.enabled);
  }

  /**
   * 打开或关闭某个项目的一条规则；关闭时撤销这个项目这条规则还没执行的代办。
   * 锁定的类别不在 POLICY_RULES 里，传进来就是 400。
   */
  setPolicy(projectId: string, rule: string, enabled: boolean, actor: string): void {
    if (!(POLICY_RULES as readonly string[]).includes(rule)) throw new PolicyError(400, `没有这条可以打开的规则：${rule}（发布与 CI 配置 / 敏感文件 / 疑似密钥类越界锁定为你批准）`);
    if (!this.deps.projects.some(project => project.id === projectId)) throw new PolicyError(404, `项目未配置: ${projectId}`);
    const at = new Date(this.now()).toISOString();
    this.deps.db.prepare(`INSERT INTO approval_policies (project_id, rule, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (project_id, rule) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .run(projectId, rule, enabled ? 1 : 0, at, actor);
    if (!enabled) {
      for (const row of this.deps.db.prepare("SELECT id FROM policy_actions WHERE project_id = ? AND rule = ? AND status = 'scheduled'").all(projectId, rule) as Row[]) {
        this.settle(row.id, 'revoked', '规则已关闭', actor);
      }
    }
    this.wake();
  }

  // —— 代办记录 ——

  /** 代办记录，新的在前；可按任务、状态筛选 */
  actions(filter: { workItemId?: string; status?: PolicyAction['status']; limit?: number } = {}): PolicyAction[] {
    const where = [...(filter.workItemId ? ['work_item_id = ?'] : []), ...(filter.status ? ['status = ?'] : [])];
    const args = [filter.workItemId, filter.status].filter((value): value is string => Boolean(value));
    return (this.deps.db.prepare(`SELECT * FROM policy_actions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...args, filter.limit ?? 200) as Row[]).map(actionFrom);
  }

  /** 撤销还没执行的代办：事情留给你 */
  revoke(id: string, actor: string): PolicyAction {
    const row = this.deps.db.prepare('SELECT * FROM policy_actions WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new PolicyError(404, '代办不存在');
    if (row.status === 'revoked') return actionFrom(row);
    if (row.status !== 'scheduled') throw new PolicyError(409, row.status === 'done' ? '已经执行，不能撤销；需要时在任务详情里处理' : '这条代办已跳过');
    return this.settle(id, 'revoked', '你撤销了代办', actor)!;
  }

  /**
   * 登记一条澄清问题的代办（答案由总管起草）：规则打开、这一轮还没登记过时才登记。
   * @returns 登记的代办；没登记时 undefined
   */
  scheduleAnswer(artifactId: string, answers: Array<{ answer: string; source: string }>): PolicyAction | undefined {
    const artifact = this.deps.store.listArtifacts({ kind: 'clarification', status: 'pending' }).find(a => a.id === artifactId);
    if (!artifact || !this.enabled(artifact.projectId, 'clarification')) return undefined;
    if ((artifact.questions ?? []).length !== answers.length || answers.some(a => !a.answer.trim() || !a.source.trim())) return undefined;
    return this.schedule({ projectId: artifact.projectId, workItemId: artifact.workItemId, rule: 'clarification', objectKey: `clarification:${artifact.id}:${artifact.version}`,
      action: 'answer', targetId: artifact.id, input: { version: artifact.version, answers: answers.map(a => a.answer) },
      conditions: ['规则「澄清问题」已打开', `${answers.length} 个问题都在资料或历史里找到了答案`],
      evidence: { questions: artifact.questions, answers } });
  }

  /** 总管答不全一轮澄清：记一条 skipped，不再反复起草，事情留给你 */
  skipAnswer(artifactId: string, reason: string): void {
    const artifact = this.deps.store.listArtifacts({ kind: 'clarification', status: 'pending' }).find(a => a.id === artifactId);
    if (!artifact) return;
    const key = `clarification:${artifact.id}:${artifact.version}`;
    if (this.deps.db.prepare('SELECT 1 FROM policy_actions WHERE object_key = ?').get(key)) return;
    const at = new Date(this.now()).toISOString();
    this.deps.store.policyChange(() => {
      const id = randomUUID();
      this.deps.db.prepare(`INSERT INTO policy_actions (id, project_id, work_item_id, rule, object_key, action, target_id, conditions, evidence, status, execute_at, reason, created_at, decided_at, decided_by)
        VALUES (?, ?, ?, 'clarification', ?, 'answer', ?, '[]', ?, 'skipped', ?, ?, ?, ?, 'policy:clarification')`)
        .run(id, artifact.projectId, artifact.workItemId, key, artifact.id, JSON.stringify({ questions: artifact.questions }), at, reason.slice(0, 500), at, at);
      return actionFrom(this.deps.db.prepare('SELECT * FROM policy_actions WHERE id = ?').get(id) as Row);
    });
  }

  /** 这一轮澄清是否已经有代办记录（登记过或跳过过） */
  answered(artifactId: string, version: number): boolean {
    return Boolean(this.deps.db.prepare('SELECT 1 FROM policy_actions WHERE object_key = ?').get(`clarification:${artifactId}:${version}`));
  }

  // —— 运行 ——

  /** 订阅看板事件并每 15 秒检查一次到期的代办 */
  start(): void {
    this.unsubscribe = this.deps.store.onEvents(() => this.wake());
    this.timer = setInterval(() => this.wake(), 15_000);
    this.wake();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    clearInterval(this.timer);
    await this.running;
  }

  /** 等当前一轮处理完（测试用） */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** 发现候选、执行到期的代办；推迟到发出事件的事务之后 */
  wake(): void {
    this.dirty = true;
    if (this.running) return;
    this.running = Promise.resolve().then(async () => {
      while (this.dirty) { this.dirty = false; this.discover(); await this.executeDue(); }
    }).catch(error => console.error('[policies] 审批规则处理失败', (error as Error).message)).finally(() => { this.running = undefined; if (this.dirty) this.wake(); });
  }

  /** 按打开的规则找出条件满足的事项，登记 scheduled 代办 */
  discover(): void {
    for (const candidate of this.candidates()) this.schedule(candidate);
  }

  /** 当前满足条件的候选（只看打开了规则的项目） */
  private candidates(): Candidate[] {
    const { store } = this.deps;
    const on = (projectId: string, rule: PolicyRule) => this.enabled(projectId, rule);
    const out: Candidate[] = [];
    for (const gate of store.listGates({ status: 'pending' })) {
      if (gate.gate !== 'merge' || !on(gate.projectId, 'merge-low-risk')) continue;
      const check = this.lowRiskMerge(gate);
      if (check.ok) out.push({ projectId: gate.projectId, workItemId: gate.workItemId, rule: 'merge-low-risk', objectKey: `gate:${gate.id}:${gate.objectVersion}`,
        action: 'approve-gate', targetId: gate.id, input: { objectVersion: gate.objectVersion }, conditions: check.conditions, evidence: { subject: gate.subject, evidence: gate.evidence } });
    }
    for (const escalation of store.listEscalations({ status: 'pending' })) {
      if (escalation.kind !== 'network' || !on(escalation.projectId, 'escalation-known-host')) continue;
      const earlier = this.knownHost(escalation);
      if (earlier) out.push({ projectId: escalation.projectId, workItemId: escalation.workItemId, rule: 'escalation-known-host', objectKey: `escalation:${escalation.id}`,
        action: 'approve-escalation', targetId: escalation.id, conditions: [`同一项目里你在 ${earlier.decidedAt?.slice(0, 16).replace('T', ' ')} 批准过访问 ${escalation.subject}`],
        evidence: { subject: escalation.subject, detail: escalation.detail, approvedBefore: earlier.id } });
    }
    for (const item of store.listWorkItems()) {
      if (item.status !== 'needs_attention' || item.stoppedAt || !on(item.projectId, 'blocked-retry')) continue;
      const stage = store.listStageTasks(item.id).find(s => s.status === 'needs_attention');
      const reason = stage && this.retryable(stage);
      if (stage && reason) out.push({ projectId: item.projectId, workItemId: item.id, rule: 'blocked-retry', objectKey: `retry:${stage.id}`,
        action: 'retry', targetId: stage.id, input: { stageId: stage.id, attempt: stage.attempts }, conditions: [`受阻原因可以重试：${reason}`, '这个阶段还没有代办过重试', '没有等你作的具体决定'],
        evidence: { stage: stage.stageKey, attempt: stage.attempts, attentionReason: stage.attentionReason } });
    }
    return out;
  }

  /** 低风险合并的条件：CI 与测试通过、没被平台拒绝、交付检查没有需要批准的发现、改动不超过上限 */
  lowRiskMerge(gate: GateApproval): { ok: boolean; conditions: string[]; failed?: string } {
    const evidence = gate.evidence as Row;
    const diff = evidence.diff as { files?: number; lines?: number; binary?: boolean; headSha?: string } | undefined;
    const checks: Array<[boolean, string]> = [
      [evidence.ci?.state === 'success', 'CI 通过'],
      [evidence.test?.status === 'completed', '测试阶段通过'],
      [!evidence.mergeError, '没有被平台拒绝过合并'],
      [!this.deps.store.listEscalations({ workItemId: gate.workItemId }).some(e => e.kind === 'delivery'), '交付检查没有需要批准的发现（只改允许路径、没有受保护文件、敏感文件或疑似密钥）'],
      [Boolean(diff && !diff.binary && diff.headSha === gate.subject.headSha && typeof diff.lines === 'number' && diff.lines <= LOW_RISK_LINES),
        diff?.lines !== undefined ? `改动 ${diff.lines} 行（${diff.files ?? 0} 个文件），不超过 ${LOW_RISK_LINES} 行` : `改动不超过 ${LOW_RISK_LINES} 行`],
    ];
    const failed = checks.find(([ok]) => !ok);
    return { ok: !failed, conditions: checks.map(([, text]) => text), ...(failed ? { failed: failed[1] } : {}) };
  }

  /** 同一项目里由人（不是规则）批准过的同一主机的网络访问 */
  private knownHost(escalation: Escalation): Escalation | undefined {
    return this.deps.store.listEscalations({ status: 'approved' })
      .find(e => e.id !== escalation.id && e.kind === 'network' && e.projectId === escalation.projectId && e.subject.toLowerCase() === escalation.subject.toLowerCase()
        && !String(e.decidedBy ?? '').startsWith('policy:'));
  }

  /** 受阻阶段能否代办重试：原因可重试、没有等你作的具体决定；返回命中的原因 */
  private retryable(stage: StageTask): string | undefined {
    const { store } = this.deps;
    const reason = stage.attentionReason ?? stage.error ?? '';
    if (!RETRYABLE.some(pattern => pattern.test(reason))) return undefined;
    const pending = store.listGates({ workItemId: stage.workItemId, status: 'pending' }).length + store.listEscalations({ workItemId: stage.workItemId, status: 'pending' }).length
      + store.listArtifacts({ workItemId: stage.workItemId, kind: 'clarification', status: 'pending' }).length;
    return pending ? undefined : reason.slice(0, 120);
  }

  /** 登记一条 scheduled 代办；同一对象同一版本已有记录时不重复 */
  private schedule(candidate: Candidate): PolicyAction | undefined {
    if (this.deps.db.prepare('SELECT 1 FROM policy_actions WHERE object_key = ?').get(candidate.objectKey)) return undefined;
    const now = this.now();
    return this.deps.store.policyChange(() => {
      const id = randomUUID();
      const result = this.deps.db.prepare(`INSERT OR IGNORE INTO policy_actions (id, project_id, work_item_id, rule, object_key, action, target_id, input, conditions, evidence, status, execute_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`)
        .run(id, candidate.projectId, candidate.workItemId, candidate.rule, candidate.objectKey, candidate.action, candidate.targetId,
          candidate.input ? JSON.stringify(candidate.input) : null, JSON.stringify(candidate.conditions), JSON.stringify(candidate.evidence),
          new Date(now + (this.deps.graceMs ?? DEFAULT_GRACE_MS)).toISOString(), new Date(now).toISOString());
      return result.changes ? actionFrom(this.deps.db.prepare('SELECT * FROM policy_actions WHERE id = ?').get(id) as Row) : undefined;
    });
  }

  /** 把一条 scheduled 代办记为终态；已经不是 scheduled 时不动 */
  private settle(id: string, status: 'done' | 'revoked' | 'skipped', reason: string | undefined, actor: string): PolicyAction | undefined {
    return this.deps.store.policyChange(() => {
      const changed = this.deps.db.prepare("UPDATE policy_actions SET status = ?, reason = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'scheduled'")
        .run(status, reason ?? null, new Date(this.now()).toISOString(), actor, id);
      return changed.changes ? actionFrom(this.deps.db.prepare('SELECT * FROM policy_actions WHERE id = ?').get(id) as Row) : undefined;
    });
  }

  /** 执行到期的代办：再核对一次，满足才执行；对象已被处理（包括被这条代办自己处理过）时照实记下 */
  async executeDue(): Promise<void> {
    const due = this.deps.db.prepare("SELECT * FROM policy_actions WHERE status = 'scheduled' AND execute_at <= ? ORDER BY execute_at, rowid").all(new Date(this.now()).toISOString()) as Row[];
    for (const row of due.map(actionFrom)) {
      const actor = `policy:${row.rule}`;
      if (!this.enabled(row.projectId, row.rule)) { this.settle(row.id, 'skipped', '规则已关闭', actor); continue; }
      try {
        const outcome = await this.execute(row, actor);
        this.settle(row.id, outcome.done ? 'done' : 'skipped', outcome.reason, actor);
      } catch (error) {
        this.settle(row.id, 'skipped', `执行时被拒绝：${(error as Error).message}`.slice(0, 500), actor);
      }
    }
  }

  private async execute(action: PolicyAction, actor: string): Promise<{ done: boolean; reason?: string }> {
    const { store } = this.deps;
    if (action.action === 'approve-gate') {
      const gate = store.getGate(action.targetId);
      if (!gate) return { done: false, reason: '门禁已不存在' };
      if (gate.status !== 'pending') return gate.decidedBy === actor ? { done: true } : { done: false, reason: '已由其他决定处理' };
      if (gate.objectVersion !== action.input?.objectVersion) return { done: false, reason: '头提交已变化' };
      const check = this.lowRiskMerge(gate);
      if (!check.ok) return { done: false, reason: `条件不再满足：${check.failed}` };
      store.decideGate(gate.id, 'approved', actor, `按审批规则代办：${check.conditions.join('；')}`);
      return { done: true };
    }
    if (action.action === 'approve-escalation') {
      const escalation = store.getEscalation(action.targetId);
      if (!escalation) return { done: false, reason: '越界请求已不存在' };
      if (escalation.status !== 'pending') return escalation.decidedBy === actor ? { done: true } : { done: false, reason: '已由其他决定处理' };
      if (!this.knownHost(escalation)) return { done: false, reason: '条件不再满足：找不到你以前批准过的同一主机' };
      store.decideEscalation(escalation.id, 'approved', `按审批规则代办：${action.conditions.join('；')}`, actor);
      return { done: true };
    }
    if (action.action === 'retry') {
      const stage = store.getStageTask(action.targetId);
      if (!stage || stage.status !== 'needs_attention' || stage.attempts !== action.input?.attempt) return { done: false, reason: '阶段已不在等人处理，或已开始新的尝试' };
      if (!this.retryable(stage)) return { done: false, reason: '条件不再满足：出现了需要你决定的事，或受阻原因变了' };
      const input = { stageId: stage.id, attempt: stage.attempts, note: `按审批规则代办：${action.conditions[0]}` };
      if (this.deps.control) await this.deps.control(stage.workItemId, 'retry', input, actor);
      else store.controlWorkItem(stage.workItemId, 'retry', input, actor);
      return { done: true };
    }
    const artifact = store.listArtifacts({ kind: 'clarification' }).find(a => a.id === action.targetId);
    if (!artifact) return { done: false, reason: '澄清已不存在' };
    if (artifact.status !== 'pending') return { done: false, reason: '这一轮已经回答过' };
    if (artifact.version !== action.input?.version) return { done: false, reason: '澄清已换成新的一轮' };
    store.answerClarification(artifact.id, action.input.answers as string[], actor, artifact.version);
    return { done: true };
  }
}
