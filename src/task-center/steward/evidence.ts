import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { ProjectConfig } from '../config.js';
import type { DelegationCoordinator } from '../delegation-coordinator.js';
import type { LocalStageExecutor } from '../local-executor.js';
import { processAlive, processStartedAt } from '../process-identity.js';
import type { StageTask, TaskStore } from '../store.js';
import {
  hashSafeArtifactPath,
  normalizeRelPath,
  readSafeGitRefFile,
  readSafeWorkspaceFile,
  sha256Hex,
  type StewardChecks,
} from './checks.js';
import {
  StewardVerifyRequestSchema,
  type StewardCheck,
  type StewardEvidenceCaseResult,
  type StewardEvidenceRecord,
  type StewardEvidenceRefContent,
  type StewardEvidenceRefMeta,
  type StewardEvidenceReport,
  type StewardMandate,
  type StewardOverallVerdict,
  type StewardRecordedVerdict,
  type StewardRequirementEvaluation,
} from './contract.js';
import type { StewardMandates } from './mandates.js';
import { StewardError, type StewardPreferences } from './settings.js';
import { runNodeTestCheck } from './verify-runner.js';

interface EvidenceRow {
  id: string;
  request_id: string;
  mandate_id: string;
  project_id: string;
  work_item_id: string;
  stage_id: string;
  access_generation: number;
  mandate_revision: number;
  mandate_epoch: number;
  attempt: number;
  round_number: number;
  artifact_version: string;
  workspace_tree: string;
  snapshot_ref: string | null;
  artifact_hashes_json: string;
  ignored_notice: string;
  check_id: string;
  check_definition_version: number;
  definition_hash: string;
  definition_snapshot_json: string;
  adapter: string;
  isolation_level: 'isolated_blackbox' | 'in_process';
  state: 'running' | 'completed' | 'interrupted' | 'aborted';
  recorded_verdict: StewardRecordedVerdict;
  failure_kind: string | null;
  summary: string;
  exit_code: number | null;
  timed_out: number;
  passed_count: number;
  failed_count: number;
  skipped_count: number;
  todo_count: number;
  cases_json: string;
  changed_files_json: string | null;
  receipt_json: string;
  receipt_sha256: string;
  runner_pid: number | null;
  runner_started_at: string | null;
  created_at: string;
  finished_at: string | null;
}

interface RefRow {
  ref_id: string;
  evidence_id: string;
  mandate_id: string;
  project_id: string;
  access_generation: number;
  work_item_id: string;
  stage_id: string;
  attempt: number;
  artifact_version: string;
  workspace_tree: string;
  snapshot_ref: string | null;
  kind: 'receipt' | 'check_file';
  label: string;
  rel_path: string | null;
  expected_sha256: string;
  created_at: string;
}

interface ActiveRun {
  evidenceId: string;
  mandateId: string;
  workItemId: string;
  stageId: string;
  abort: AbortController;
  promise: Promise<void>;
}

const MAX_RECEIPT_BYTES = 128 * 1024;

function sameCasePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function shortVer(hash?: string): string {
  if (!hash) return '未知版本';
  return hash.startsWith('fs:') ? hash.slice(0, 11) : hash.slice(0, 8);
}

function ignoredNoticeFor(isGit: boolean, artifactPaths: readonly string[]): string {
  const extra = artifactPaths.length ? `已额外纳入产物校验：${artifactPaths.join('、')}。` : '未指定额外忽略产物（artifactPaths）。';
  return isGit
    ? `Git 仓库树快照不含 .gitignore 忽略目录（如 node_modules / dist 等）；${extra}`
    : `非 Git 目录快照忽略 node_modules / .git / .cache 等缓存目录；${extra}`;
}

export class StewardEvidenceService {
  private readonly db;
  private activeRun?: ActiveRun;
  private startingRequestId?: string;
  private readonly inFlightReads = new Map<string, Promise<StewardEvidenceReport>>();
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly store: TaskStore,
    private readonly preferences: StewardPreferences,
    private readonly mandates: StewardMandates,
    private readonly checks: StewardChecks,
    private readonly projects: () => readonly ProjectConfig[],
    private readonly executor: LocalStageExecutor,
    private readonly coordinator?: DelegationCoordinator,
  ) {
    this.db = store.getDatabase();
    this.reconcileInterruptedRuns();
    if (typeof executor.registerLruExemption === 'function') {
      this.cleanups.push(executor.registerLruExemption(wid => this.activeRun?.workItemId === wid));
    }
    this.cleanups.push(store.onEvents(() => this.guardActiveRun()));
    if (executor.subscribeAnySession) {
      this.cleanups.push(executor.subscribeAnySession(stageId => {
        if (this.activeRun?.stageId === stageId) this.guardActiveRun(true);
      }));
    }
  }

  dispose(): void {
    for (const off of this.cleanups) off();
    this.cleanups.length = 0;
    this.activeRun?.abort.abort('dispose');
  }

  /** 核心启动时收尾遗留的 running 检查记录，并终止对应残留进程（防止崩溃后永远卡在运行中）。 */
  private reconcileInterruptedRuns(): void {
    const stale = this.db.prepare("SELECT id,runner_pid,runner_started_at FROM steward_evidence WHERE state='running'").all() as Array<Record<string, unknown>>;
    if (!stale.length) return;
    const at = new Date().toISOString();
    for (const row of stale) {
      const pid = typeof row.runner_pid === 'number' ? row.runner_pid : undefined;
      const recordedStart = typeof row.runner_started_at === 'string' ? row.runner_started_at : undefined;
      if (pid && pid > 0 && processAlive(pid)) {
        const actualStart = processStartedAt(pid);
        if (!recordedStart || !actualStart || actualStart === recordedStart) {
          try { process.kill(-pid, 'SIGKILL'); } catch {
            try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
          }
        }
      }
    }
    this.store.runInTransaction(() => {
      this.db.prepare(`UPDATE steward_evidence SET
        state='interrupted', recorded_verdict='interrupted', failure_kind='core_restarted',
        summary='核心重启导致检查中断，结果无效', finished_at=?
        WHERE state='running'`).run(at);
      this.store.recordStewardChanged('evidence');
    });
  }

  private guardActiveRun(sessionChanged = false): void {
    const run = this.activeRun;
    if (!run || run.abort.signal.aborted) return;
    try {
      const row = this.db.prepare('SELECT mandate_epoch,mandate_revision,attempt,round_number FROM steward_evidence WHERE id=?')
        .get(run.evidenceId) as Record<string, unknown> | undefined;
      if (!row) return run.abort.abort('missing');
      const ok = this.mandates.canConsume(
        run.mandateId,
        Number(row.mandate_epoch),
        Number(row.mandate_revision),
        Number(row.attempt),
      );
      if (!ok || this.store.listActiveDelegations(run.workItemId).length > 0) {
        run.abort.abort('revoked');
        return;
      }
      if (sessionChanged) {
        const stage = this.store.getStageTask(run.stageId);
        if (!stage || stage.attempts !== Number(row.attempt)) {
          run.abort.abort('attempt_changed');
          return;
        }
        const snap = this.executor.sessionSnapshotForRuntime(stage, { retain: false });
        const latestRound = snap.rounds.at(-1)?.number ?? 0;
        if (snap.state === 'running' || snap.pendingInputs.length > 0 || latestRound !== Number(row.round_number)) {
          run.abort.abort('session_activity');
        }
      }
    } catch {
      run.abort.abort('revoked');
    }
  }

  private resolveExecutionDirs(stage: StageTask, projectId: string): {
    runCwd: string;
    repoRootHint: string;
    relativeSubdir: string;
    worktreeLabel: string;
  } | undefined {
    const ws = this.executor.workspaceContextForWorkItem?.(stage);
    const project = this.projects().find(p => p.id === projectId);
    const worktree = ws?.worktree ?? project?.workspaceDir;
    if (!worktree || !existsSync(worktree)) return undefined;
    const relativeSubdir = ws?.relativeSubdir ? normalizeRelPath(ws.relativeSubdir) : '';
    const runCwd = ws?.sessionCwd && existsSync(ws.sessionCwd)
      ? ws.sessionCwd
      : (relativeSubdir ? join(worktree, relativeSubdir) : worktree);
    if (!existsSync(runCwd)) return undefined;
    const projectName = project?.name ?? projectId;
    const worktreeLabel = ws?.workspaceMode === 'worktree'
      ? `${projectName} / 隔离工作区${relativeSubdir ? ` (${relativeSubdir})` : ''}`
      : `${projectName} / 本地目录${relativeSubdir ? ` (${relativeSubdir})` : ''}`;
    return { runCwd, repoRootHint: worktree, relativeSubdir, worktreeLabel };
  }

  private computeArtifactHashesSafe(runCwd: string, artifactPaths: readonly string[]): {
    hashes: Record<string, string | null>;
    errors: string[];
  } {
    const hashes: Record<string, string | null> = {};
    const errors: string[] = [];
    for (const rel of [...new Set(artifactPaths)].sort()) {
      try {
        hashes[rel] = hashSafeArtifactPath(runCwd, rel);
      } catch (err) {
        hashes[rel] = null;
        errors.push(`${rel}（${err instanceof Error ? err.message : '无法计算产物校验和'}）`);
      }
    }
    return { hashes, errors };
  }

  private compositeArtifactVersion(workspaceTree: string, artifactHashes: Readonly<Record<string, string | null>>): string {
    const sortedEntries = Object.keys(artifactHashes).sort().map(k => [k, artifactHashes[k]]);
    return sha256Hex(JSON.stringify({ tree: workspaceTree, artifacts: sortedEntries }));
  }

  private checkLiveIntegrity(runCwd: string | undefined, check: StewardCheck): {
    liveIntegrity: 'intact' | 'changed' | 'missing' | 'unavailable';
    changedFiles: string[];
  } {
    if (!runCwd) return { liveIntegrity: 'unavailable', changedFiles: [] };
    const changed: string[] = [];
    let missing = false;
    for (const [relPath, expectedSha] of Object.entries(check.baselineHashes)) {
      try {
        const read = readSafeWorkspaceFile(runCwd, relPath);
        if (read.sha256 !== expectedSha) changed.push(relPath);
      } catch (error) {
        if (error instanceof StewardError && error.status === 404) missing = true;
        changed.push(relPath);
      }
    }
    if (!changed.length) return { liveIntegrity: 'intact', changedFiles: [] };
    return { liveIntegrity: missing ? 'missing' : 'changed', changedFiles: changed.sort() };
  }

  private refsForEvidence(evidenceId: string): StewardEvidenceRefMeta[] {
    const rows = this.db.prepare(`SELECT ref_id AS refId,kind,label,rel_path AS relPath
      FROM steward_evidence_refs WHERE evidence_id=? ORDER BY kind DESC, label ASC`).all(evidenceId) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      refId: String(r.refId),
      kind: r.kind as 'receipt' | 'check_file',
      label: String(r.label),
      ...(r.relPath ? { relPath: String(r.relPath) } : {}),
    }));
  }

  private presentEvidence(row: EvidenceRow): StewardEvidenceRecord {
    let checkName = row.check_id;
    try {
      const snap = JSON.parse(row.definition_snapshot_json) as { name?: string };
      if (snap?.name) checkName = snap.name;
    } catch { /* ignore */ }
    return {
      id: row.id,
      requestId: row.request_id,
      mandateId: row.mandate_id,
      projectId: row.project_id,
      workItemId: row.work_item_id,
      stageId: row.stage_id,
      mandateRevision: row.mandate_revision,
      mandateEpoch: row.mandate_epoch,
      attempt: row.attempt,
      roundNumber: row.round_number,
      artifactVersion: row.artifact_version,
      workspaceTree: row.workspace_tree,
      ...(row.snapshot_ref ? { snapshotRef: row.snapshot_ref } : {}),
      artifactHashes: JSON.parse(row.artifact_hashes_json) as Record<string, string | null>,
      ignoredNotice: row.ignored_notice,
      checkId: row.check_id,
      checkName,
      checkDefinitionVersion: row.check_definition_version,
      definitionHash: row.definition_hash,
      adapter: row.adapter,
      isolationLevel: row.isolation_level,
      state: row.state,
      recordedVerdict: row.recorded_verdict,
      ...(row.failure_kind ? { failureKind: row.failure_kind } : {}),
      summary: row.summary,
      exitCode: row.exit_code,
      timedOut: Boolean(row.timed_out),
      passedCount: row.passed_count,
      failedCount: row.failed_count,
      skippedCount: row.skipped_count,
      todoCount: row.todo_count,
      cases: JSON.parse(row.cases_json) as StewardEvidenceCaseResult[],
      ...(row.changed_files_json ? { changedFiles: JSON.parse(row.changed_files_json) as string[] } : {}),
      receiptSha256: row.receipt_sha256,
      refs: this.refsForEvidence(row.id),
      createdAt: row.created_at,
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    };
  }

  /**
   * 纯 SQLite 查询各托管项上次记录的核验结论（零 git 调用，供托管列表快速渲染）：
   * - 按项目当前全部启用的受信检查汇总最差结果；
   * - 未对当前工作区实时核对前绝不直接输出 `verified`，而是如实注明「上次核验，当前版本未核对」。
   */
  cachedSummaries(mandateIds: readonly string[]): Map<string, NonNullable<StewardMandate['verification']>> {
    const out = new Map<string, NonNullable<StewardMandate['verification']>>();
    if (!mandateIds.length) return out;
    const mandateStmt = this.db.prepare('SELECT id,project_id,generation,revision,epoch FROM steward_mandates WHERE id=?');
    const checksStmt = this.db.prepare(`SELECT id,name,definition_version,definition_hash
      FROM steward_checks WHERE project_id=? AND access_generation=? AND enabled=1 ORDER BY created_at ASC, id`);
    const latestForCheckStmt = this.db.prepare(`SELECT state,recorded_verdict,failure_kind,summary,created_at,finished_at,
        mandate_revision,mandate_epoch,check_definition_version,definition_hash
      FROM steward_evidence WHERE mandate_id=? AND access_generation=? AND check_id=?
      ORDER BY created_at DESC, id DESC LIMIT 1`);
    const anyRunningStmt = this.db.prepare(`SELECT created_at FROM steward_evidence
      WHERE mandate_id=? AND access_generation=? AND state='running' ORDER BY created_at DESC LIMIT 1`);

    for (const id of mandateIds) {
      const m = mandateStmt.get(id) as Record<string, unknown> | undefined;
      if (!m) continue;
      const projectId = String(m.project_id);
      const gen = Number(m.generation);
      const rev = Number(m.revision);
      const epoch = Number(m.epoch);

      const runningRow = anyRunningStmt.get(id, gen) as Record<string, unknown> | undefined;
      if (runningRow) {
        out.set(id, {
          verdict: 'running',
          oneLineSummary: '正在运行受信检查…',
          checkedAt: String(runningRow.created_at),
          running: true,
        });
        continue;
      }

      const enabledChecks = checksStmt.all(projectId, gen) as Array<Record<string, unknown>>;
      if (!enabledChecks.length) {
        out.set(id, {
          verdict: 'cannot_auto_accept',
          oneLineSummary: '尚未固定受信检查 · 点「验收依据」查看',
          checkedAt: new Date().toISOString(),
        });
        continue;
      }

      let hasCheckChanged = false;
      let firstFailed: string | undefined;
      let hasStale = false;
      let hasMissingOrIncomplete = false;
      let hasInProcess = false;
      let latestAt = '';

      for (const chk of enabledChecks) {
        const row = latestForCheckStmt.get(id, gen, String(chk.id)) as Record<string, unknown> | undefined;
        if (!row) {
          hasMissingOrIncomplete = true;
          continue;
        }
        const at = String(row.finished_at ?? row.created_at);
        if (at > latestAt) latestAt = at;
        const staleByMeta = Number(row.mandate_revision) !== rev
          || Number(row.mandate_epoch) !== epoch
          || Number(row.check_definition_version) !== Number(chk.definition_version)
          || String(row.definition_hash) !== String(chk.definition_hash)
          || String(row.failure_kind ?? '') === 'workspace_changed';
        if (staleByMeta) {
          hasStale = true;
          continue;
        }
        const rv = String(row.recorded_verdict);
        if (rv === 'check_changed') hasCheckChanged = true;
        else if (rv === 'failed') firstFailed ??= String(row.summary);
        else if (rv === 'passed_in_process') hasInProcess = true;
        else if (rv !== 'verified') hasMissingOrIncomplete = true;
      }

      if (!latestAt) continue;
      if (hasCheckChanged) {
        out.set(id, { verdict: 'check_changed', oneLineSummary: '上次核验：检查文件已变化，不能自动验收', checkedAt: latestAt });
      } else if (firstFailed) {
        out.set(id, { verdict: 'failed', oneLineSummary: `上次核验失败：${firstFailed}`, checkedAt: latestAt });
      } else if (hasStale) {
        out.set(id, { verdict: 'stale', oneLineSummary: '约定、控制权或检查定义已变更，旧核验已过期，需重新核对', checkedAt: latestAt });
      } else if (hasMissingOrIncomplete) {
        out.set(id, { verdict: 'unverified', oneLineSummary: '尚有受信检查未通过或未运行 · 点「验收依据」实时核对', checkedAt: latestAt });
      } else if (hasInProcess) {
        out.set(id, { verdict: 'passed_in_process', oneLineSummary: '上次核验：同进程通过（当前版本未核对，不能自动验收）', checkedAt: latestAt });
      } else {
        out.set(id, { verdict: 'unverified', oneLineSummary: '上次黑盒实测通过（当前版本未核对，点「验收依据」实时核对）', checkedAt: latestAt });
      }
    }
    return out;
  }

  private evaluateStaleness(
    record: StewardEvidenceRecord,
    live: {
      mandate: StewardMandate;
      stage: StageTask;
      roundNumber: number;
      sessionState: string;
      artifactVersion?: string;
      liveCheck?: StewardCheck;
      liveIntegrity?: 'intact' | 'changed' | 'missing' | 'unavailable';
    },
  ): { currentStatus: 'valid' | 'stale' | 'running'; staleReasons: string[] } {
    if (record.state === 'running') return { currentStatus: 'running', staleReasons: [] };
    const reasons: string[] = [];
    if (record.failureKind === 'workspace_changed') reasons.push('检查运行期间工作区或产物发生变化，该回执已永久作废');
    if (record.mandateRevision !== live.mandate.revision) reasons.push(`跟踪约定已升至第 ${live.mandate.revision} 版（原为第 ${record.mandateRevision} 版）`);
    if (record.mandateEpoch !== live.mandate.epoch) reasons.push(`控制代次已变为 ${live.mandate.epoch}（原为 ${record.mandateEpoch}）`);
    if (record.attempt !== live.stage.attempts) reasons.push(`会话已切换至第 ${live.stage.attempts} 次尝试（原为第 ${record.attempt} 次）`);
    if (live.sessionState === 'running') reasons.push('会话正在运行当前轮次');
    if (record.roundNumber !== live.roundNumber) reasons.push(`会话已进入第 ${live.roundNumber} 轮（原为第 ${record.roundNumber} 轮）`);
    if (!live.artifactVersion) reasons.push('当前工作区快照不可得');
    else if (record.artifactVersion !== live.artifactVersion) reasons.push(`工作区或产物已变化（原版本 ${shortVer(record.artifactVersion)}）`);
    if (!live.liveCheck || !live.liveCheck.enabled) reasons.push('对应受信检查定义已停用或移除');
    else if (record.checkDefinitionVersion !== live.liveCheck.definitionVersion || record.definitionHash !== live.liveCheck.definitionHash) {
      reasons.push(`检查定义已更新至第 ${live.liveCheck.definitionVersion} 版（原为第 ${record.checkDefinitionVersion} 版）`);
    }
    if (live.liveIntegrity && live.liveIntegrity !== 'intact') reasons.push('检查文件与固定基线不一致');
    return { currentStatus: reasons.length ? 'stale' : 'valid', staleReasons: reasons };
  }

  /**
   * 仅在打开「验收依据」抽屉或点击「重新核对」时调用：
   * - 合并前与异步采集后各复查一次授权，防止停用/撤权在途仍返回旧托管信息；
   * - fresh=true（「重新核对」）绝不并入更早发起的在途请求，确保拿到最新工作区快照。
   */
  async getEvidence(mandateId: string, options: { fresh?: boolean } = {}): Promise<StewardEvidenceReport> {
    this.preferences.reconcile();
    const authBefore = this.mandates.get(mandateId);
    const manageGenBefore = this.preferences.generation(authBefore.projectId, 'manage');
    const existing = !options.fresh ? this.inFlightReads.get(mandateId) : undefined;
    if (existing) {
      const report = await existing;
      this.preferences.reconcile();
      const authAfter = this.mandates.get(mandateId);
      if (this.preferences.generation(authAfter.projectId, 'manage') !== manageGenBefore) {
        throw new StewardError(404, '没有可见的托管记录');
      }
      return report;
    }
    const task = this.computeEvidence(mandateId, manageGenBefore).finally(() => {
      if (this.inFlightReads.get(mandateId) === task) this.inFlightReads.delete(mandateId);
    });
    this.inFlightReads.set(mandateId, task);
    return task;
  }

  private async computeEvidence(mandateId: string, expectedManageGen?: number): Promise<StewardEvidenceReport> {
    const mandate = this.mandates.get(mandateId);
    const manageGenAtStart = expectedManageGen ?? this.preferences.generation(mandate.projectId, 'manage');
    const stage = this.store.getStageTask(mandate.stageId);
    if (!stage) throw new StewardError(404, '关联会话阶段不存在');
    const checkedAt = new Date().toISOString();
    const projectChecks = this.checks.list(mandate.projectId).items.filter(c => c.enabled);
    const allArtifactPaths = [...new Set(projectChecks.flatMap(c => c.artifactPaths))].sort();

    let sessionState = 'unknown';
    let roundNumber = 0;
    let pendingApprovals = 0;
    try {
      const snap = this.executor.sessionSnapshotForRuntime(stage, { retain: false });
      sessionState = snap.state;
      roundNumber = snap.rounds.at(-1)?.number ?? 0;
      pendingApprovals = (snap.approvals ?? []).filter(a => a.status === 'pending').length;
    } catch {
      sessionState = 'unavailable';
    }

    const dirs = this.resolveExecutionDirs(stage, mandate.projectId);
    const treeSnap = dirs ? await this.executor.captureStewardTreeAsync(dirs.runCwd) : undefined;
    // 异步采集返回后立即再次核对授权，防止在途停用或撤权后仍泄露托管内容。
    this.preferences.reconcile();
    const liveMandate = this.mandates.get(mandateId);
    if (!manageGenAtStart || this.preferences.generation(liveMandate.projectId, 'manage') !== manageGenAtStart) {
      throw new StewardError(404, '没有可见的托管记录');
    }

    const artifactScan = dirs ? this.computeArtifactHashesSafe(dirs.runCwd, allArtifactPaths) : { hashes: {}, errors: [] };
    const artifactHashes = artifactScan.hashes;
    const artifactErrors = artifactScan.errors;
    const artifactVersion = treeSnap ? this.compositeArtifactVersion(treeSnap.tree, artifactHashes) : undefined;
    const ignoredNotice = ignoredNoticeFor(treeSnap?.isGit ?? true, allArtifactPaths);

    // 按每个检查各自声明的 artifactPaths 计算独立成果版本，避免多个检查因 artifactPaths 不同而互相判为过期。
    const checkArtifactVersions = new Map<string, string | undefined>();
    const missingArtifacts = new Set<string>();
    for (const [ap, h] of Object.entries(artifactHashes)) {
      if (h === null) missingArtifacts.add(ap);
    }
    for (const check of projectChecks) {
      if (!treeSnap) {
        checkArtifactVersions.set(check.id, undefined);
      } else {
        const perHashes: Record<string, string | null> = {};
        for (const ap of check.artifactPaths) perHashes[ap] = artifactHashes[ap] ?? null;
        checkArtifactVersions.set(check.id, this.compositeArtifactVersion(treeSnap.tree, perHashes));
      }
    }

    const collab: {
      active: boolean;
      policyVersion?: number;
      phase?: string;
      gap?: string;
      reviewRequired: number;
      reviewCompleted: number;
      unresolvedFindingsCount: number;
      selfReportedTests: Array<{ command: string; passed: boolean; summary?: string }>;
      verificationWaiverReason?: string;
    } = this.coordinator
      ? this.coordinator.assessDeliveryWithSnapshot(liveMandate.workItemId, treeSnap?.tree)
      : { active: false, reviewRequired: 0, reviewCompleted: 0, unresolvedFindingsCount: 0, selfReportedTests: [] };

    const activeDelegations = this.store.listActiveDelegations(liveMandate.workItemId).length;
    const rawHistory = this.db.prepare(`SELECT * FROM steward_evidence
      WHERE mandate_id=? AND access_generation=(SELECT generation FROM steward_mandates WHERE id=?)
      ORDER BY created_at DESC, id DESC LIMIT 30`).all(mandateId, mandateId) as unknown as EvidenceRow[];
    const checkMap = new Map(projectChecks.map(c => [c.id, c]));
    const checkIntegrity = new Map<string, { liveIntegrity: 'intact' | 'changed' | 'missing' | 'unavailable'; changedFiles: string[] }>();
    for (const check of projectChecks) {
      checkIntegrity.set(check.id, this.checkLiveIntegrity(dirs?.runCwd, check));
    }

    const fileDoneByEvidence = new Map<string, Set<string>>();
    for (const row of rawHistory) {
      const done = new Set<string>();
      try {
        const parsed = JSON.parse(row.receipt_json) as {
          files?: Array<{ file?: string; driverDone?: boolean; timedOut?: boolean; summarySuccess?: boolean; suiteFailures?: number; driverError?: string }>;
        };
        for (const f of parsed.files ?? []) {
          if (
            f.file && f.driverDone && !f.timedOut && !f.driverError
            && !(f.suiteFailures && f.suiteFailures > 0)
            && (f.summarySuccess !== false || row.failed_count > 0)
          ) {
            done.add(f.file);
          }
        }
      } catch { /* ignore malformed receipt */ }
      fileDoneByEvidence.set(row.id, done);
    }

    const history = rawHistory.map(row => {
      const rec = this.presentEvidence(row);
      const liveCheck = checkMap.get(rec.checkId);
      const integrity = liveCheck ? checkIntegrity.get(liveCheck.id)?.liveIntegrity : undefined;
      const expectedVer = liveCheck ? checkArtifactVersions.get(liveCheck.id) : artifactVersion;
      const stale = this.evaluateStaleness(rec, {
        mandate: liveMandate, stage, roundNumber, sessionState, artifactVersion: expectedVer, liveCheck, liveIntegrity: integrity,
      });
      return { ...rec, ...stale };
    });

    const checksView = projectChecks.map(check => {
      const integrity = checkIntegrity.get(check.id)!;
      const latest = history.find(h => h.checkId === check.id);
      return { check, ...integrity, ...(latest ? { latest } : {}) };
    });

    const storedReqs = this.checks.listRequirements(mandateId, liveMandate.revision);
    const effectiveReqs = storedReqs.length
      ? storedReqs
      : projectChecks.flatMap((check, ci) => check.cases.map((c, idx) => ({
        id: `${check.id}:${c.id}`,
        mandateId,
        mandateRevision: liveMandate.revision,
        sortOrder: ci * 100 + idx + 1,
        label: c.label,
        kind: 'objective' as const,
        checkId: check.id,
        caseId: c.id,
        createdAt: check.pinnedAt,
      })));

    const gaps: string[] = [];
    const risks: string[] = [];
    let cannotAutoAccept = false;
    let cannotAutoAcceptReason: string | undefined;
    const setCannot = (reason: string) => {
      cannotAutoAccept = true;
      cannotAutoAcceptReason ??= reason;
    };

    if (!treeSnap || !artifactVersion) {
      gaps.push('当前工作区快照不可得（工作区可能已卸载、不存在或 Git 状态异常）');
      setCannot('无法取得当前成果版本快照，不能自动验收');
    }
    if (treeSnap?.nestedRepos?.length) {
      gaps.push(`发现嵌套 Git 仓库或子模块（${treeSnap.nestedRepos.join('、')}），其内部未提交改动无法纳入仓库根树快照，不能自动验收`);
      setCannot('工作区存在嵌套 Git 仓库或子模块，不能自动验收');
    }
    if (artifactErrors.length > 0) {
      gaps.push(`产物校验异常：${artifactErrors.join('；')}`);
      setCannot('声明的构建产物目录或文件存在异常（如软链接或超限），不能自动验收');
    }
    if (missingArtifacts.size > 0 && artifactErrors.length === 0) {
      gaps.push(`声明的产物路径缺失：${[...missingArtifacts].sort().join('、')}`);
      setCannot('声明的构建产物缺失，不能自动验收');
    }
    if (sessionState === 'running') {
      gaps.push('原会话正在运行当前轮次，尚无稳定版本');
    }
    if (sessionState === 'question' || pendingApprovals > 0) {
      gaps.push('原会话仍有待你处理的审批或提问');
      setCannot('原会话存在未决审批或提问');
    }
    if (activeDelegations > 0) {
      gaps.push(`原会话仍有 ${activeDelegations} 个未结束的协作子任务`);
      setCannot('仍有活动协作子任务未完成');
    }
    if (collab.gap) {
      gaps.push(`协作交付缺口：${collab.gap}`);
      setCannot(`协作交付未闭环：${collab.gap}`);
    }
    if (collab.verificationWaiverReason) {
      risks.push(`交付声明含免测理由（「${collab.verificationWaiverReason}」），不可替代必需证据`);
    }
    if (collab.selfReportedTests.length > 0) {
      risks.push(`协作报告含 ${collab.selfReportedTests.length} 条 AI 自述测试声明，不作为实测通过依据且绝不自动执行其命令`);
    }
    if (mandate.state !== 'tracking') {
      risks.push(`当前托管状态为「${mandate.state === 'paused' ? '已暂停' : '已收回'}」`);
    }

    const requirements: StewardRequirementEvaluation[] = [];
    for (const req of effectiveReqs) {
      if (req.kind === 'subjective') {
        requirements.push({
          id: req.id, label: req.label, kind: 'subjective',
          status: 'cannot_auto_accept', detail: '主观要求须由你直接体验确认，不能自动验收',
        });
        risks.push(`主观要求「${req.label}」须人工确认`);
        setCannot('包含需人工判断的主观要求');
        continue;
      }
      if (!req.checkId || !req.caseId) {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective',
          status: 'unverified', detail: '尚未绑定受信检查用例，未验证',
        });
        gaps.push(`要求「${req.label}」尚未绑定受信检查`);
        setCannot('存在未绑定受信检查的要求');
        continue;
      }
      const checkView = checksView.find(c => c.check.id === req.checkId);
      const caseDef = checkView?.check.cases.find(c => c.id === req.caseId);
      if (!checkView || !caseDef) {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective', checkId: req.checkId, caseId: req.caseId,
          status: 'unverified', detail: '关联的受信检查定义不可用或已被移除',
        });
        gaps.push(`要求「${req.label}」关联的检查定义不可用`);
        setCannot('受信检查定义缺失');
        continue;
      }
      if (checkView.liveIntegrity !== 'intact') {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
          checkName: checkView.check.name, status: 'check_changed',
          detail: `检查文件已变化（${checkView.changedFiles.join('、') || '文件缺失'}），与固定基线不一致，不能自动放行`,
          ...(checkView.latest ? { evidenceId: checkView.latest.id, recordedVersion: shortVer(checkView.latest.artifactVersion) } : {}),
        });
        gaps.push(`检查「${checkView.check.name}」的锁定文件已变化，须核对并重新固定基线`);
        setCannot('检查文件已变化');
        continue;
      }
      const latest = checkView.latest;
      if (!latest) {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
          checkName: checkView.check.name, status: 'unverified', detail: '尚未针对当前版本运行受信检查',
        });
        gaps.push(`要求「${req.label}」尚未运行受信检查`);
        continue;
      }
      const matchingCases = latest.cases.filter(c => c.file === caseDef.file && sameCasePath(c.casePath, caseDef.casePath));
      const matched = matchingCases.length === 1 ? matchingCases[0] : undefined;
      const recordedVersion = shortVer(latest.artifactVersion);
      if (latest.currentStatus === 'running') {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
          checkName: checkView.check.name, status: 'unverified', detail: '受信检查正在运行中…',
          evidenceId: latest.id, recordedVersion,
        });
        continue;
      }
      if (latest.currentStatus === 'stale') {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
          checkName: checkView.check.name, status: 'stale',
          detail: `旧证据已过期（原版本 ${recordedVersion}，当时结论：${latest.recordedVerdict}）：${latest.staleReasons.join('；')}`,
          evidenceId: latest.id, recordedVersion, ...(matched ? { caseResult: matched } : {}),
        });
        gaps.push(`要求「${req.label}」的证据已过期（原版本 ${recordedVersion}），需在当前版本重验`);
        continue;
      }
      if (latest.recordedVerdict === 'check_changed') {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
          checkName: checkView.check.name, status: 'check_changed',
          detail: `检查文件已变化：${(latest.changedFiles ?? []).join('、')}`,
          evidenceId: latest.id, recordedVersion,
        });
        gaps.push(`要求「${req.label}」对应检查文件已变化`);
        setCannot('检查文件已变化');
        continue;
      }
      const fileCompletedCleanly = latest.state === 'completed'
        && !latest.timedOut
        && latest.failureKind !== 'workspace_changed'
        && latest.recordedVerdict !== 'unavailable'
        && latest.recordedVerdict !== 'interrupted'
        && latest.recordedVerdict !== 'aborted'
        && !(latest.recordedVerdict === 'failed' && latest.failedCount === 0)
        && (fileDoneByEvidence.get(latest.id)?.has(caseDef.file) ?? false);

      if (matched?.status === 'failed' || (latest.recordedVerdict === 'failed' && (!fileCompletedCleanly || matched?.status !== 'passed'))) {
        requirements.push({
          id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
          checkName: checkView.check.name, status: 'failed',
          detail: matched?.error ? `实测失败：${matched.error}` : latest.summary,
          evidenceId: latest.id, recordedVersion, ...(matched ? { caseResult: matched } : {}),
        });
        gaps.push(`要求「${req.label}」实测失败`);
        continue;
      }
      if (fileCompletedCleanly && matched?.status === 'passed') {
        if (latest.isolationLevel === 'isolated_blackbox') {
          requirements.push({
            id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
            checkName: checkView.check.name, status: 'verified',
            detail: `黑盒隔离实测通过（版本 ${recordedVersion}，耗时 ${matched.durationMs ?? 0}ms）`,
            evidenceId: latest.id, recordedVersion, caseResult: matched,
          });
        } else {
          requirements.push({
            id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
            checkName: checkView.check.name, status: 'passed_in_process',
            detail: `实测通过，可受被测代码影响（同进程检查，版本 ${recordedVersion}，不能自动验收）`,
            evidenceId: latest.id, recordedVersion, caseResult: matched,
          });
          risks.push(`要求「${req.label}」为同进程检查，可受被测代码影响，不能自动验收`);
          setCannot('检查与被测代码同进程运行，可受被测代码影响，不能自动验收');
        }
        continue;
      }
      // incomplete / skipped / todo / expected_failure / missing / interrupted / aborted / unavailable
      const why = matched?.status === 'skipped'
        ? '用例被跳过（skip），不构成通过证据'
        : matched?.status === 'todo'
          ? '用例标记为 todo，不构成通过证据'
          : matched?.status === 'expected_failure'
            ? '用例标记为 expectFailure，不构成通过证据'
            : !matched
              ? '回执中缺失该必需用例（或出现重名冲突）'
              : latest.summary;
      requirements.push({
        id: req.id, label: req.label, kind: 'objective', checkId: checkView.check.id, caseId: caseDef.id,
        checkName: checkView.check.name, status: 'unverified', detail: why,
        evidenceId: latest.id, recordedVersion, ...(matched ? { caseResult: matched } : {}),
      });
      gaps.push(`要求「${req.label}」未满足：${why}`);
    }

    if (!projectChecks.length && !requirements.length) {
      gaps.push('该项目尚未固定受信检查，仅有自述或执行状态，不能自动验收');
      setCannot('无受信检查定义，仅能拿到自述，不能自动验收');
    }

    // 总体通过的强门槛：所涉检查的整份回执本身也必须为当前有效的 `verified`（防止另一必需用例失败/跳过或 after 钩子抛错被静默放行）。
    const involvedCheckIds = new Set(
      requirements.map(r => r.checkId).filter((id): id is string => Boolean(id)),
    );
    let involvedCheckFailed = false;
    let involvedCheckIncomplete = false;
    let involvedCheckInProcess = false;
    for (const cid of involvedCheckIds) {
      const cv = checksView.find(c => c.check.id === cid);
      const latest = cv?.latest;
      if (!cv || !latest || latest.currentStatus !== 'valid') continue;
      if (latest.recordedVerdict === 'failed') {
        involvedCheckFailed = true;
        gaps.push(`检查「${cv.check.name}」整份回执未通过（${latest.summary}）`);
        setCannot(`检查「${cv.check.name}」整体失败`);
      } else if (latest.recordedVerdict === 'passed_in_process') {
        involvedCheckInProcess = true;
        setCannot(`检查「${cv.check.name}」为同进程检查，可受被测代码影响，不能自动验收`);
      } else if (latest.recordedVerdict !== 'verified') {
        involvedCheckIncomplete = true;
        gaps.push(`检查「${cv.check.name}」整份回执未完整通过（${latest.summary}）`);
        setCannot(`检查「${cv.check.name}」证据不完整`);
      }
    }

    const runningEv = history.find(h => h.state === 'running');
    let verdict: StewardOverallVerdict;
    let oneLineSummary: string;
    const total = requirements.length;
    const verifiedCount = requirements.filter(r => r.status === 'verified').length;
    const inProcessCount = requirements.filter(r => r.status === 'passed_in_process').length;

    if (runningEv) {
      verdict = 'running';
      oneLineSummary = '正在运行受信检查，等待真实回执…';
    } else if (requirements.some(r => r.status === 'check_changed') || checksView.some(c => c.liveIntegrity !== 'intact')) {
      verdict = 'check_changed';
      oneLineSummary = '检查文件已变化（与固定基线不一致），不能自动验收';
    } else if (requirements.some(r => r.status === 'failed') || involvedCheckFailed) {
      const failedLabels = requirements.filter(r => r.status === 'failed').map(r => `「${r.label}」`).join('、');
      verdict = 'failed';
      oneLineSummary = failedLabels ? `实测失败：${failedLabels} 未通过` : `实测失败：${gaps[0] ?? '检查整份回执失败'}`;
    } else if (!total || (!projectChecks.length && cannotAutoAccept)) {
      verdict = 'cannot_auto_accept';
      oneLineSummary = cannotAutoAcceptReason ?? '仅拿到自述或缺少受信检查，不能自动验收';
    } else if (requirements.some(r => r.status === 'stale')) {
      verdict = 'stale';
      oneLineSummary = `旧核验证据已过期（当前版本 ${shortVer(artifactVersion)}），需重新核验`;
    } else if (requirements.some(r => r.status === 'unverified')) {
      const missingCount = requirements.filter(r => r.status === 'unverified').length;
      verdict = 'unverified';
      oneLineSummary = `尚有 ${missingCount}/${total} 项要求未验证${gaps[0] ? `（${gaps[0]}）` : ''}`;
    } else if (involvedCheckIncomplete || missingArtifacts.size > 0) {
      verdict = 'incomplete';
      oneLineSummary = `存在核验缺口：${gaps[0] ?? '整份检查回执或产物不完整'}`;
    } else if (cannotAutoAccept) {
      verdict = (inProcessCount > 0 || involvedCheckInProcess) && verifiedCount + inProcessCount === total && !treeSnap?.nestedRepos?.length && !collab.gap
        ? 'passed_in_process'
        : 'cannot_auto_accept';
      oneLineSummary = verdict === 'passed_in_process'
        ? `${verifiedCount + inProcessCount}/${total} 项实测通过（含同进程检查，可受被测代码影响，不能自动验收）`
        : (cannotAutoAcceptReason ?? gaps[0] ?? '存在不可自动验收的限制或缺口');
    } else if (gaps.length > 0) {
      verdict = 'incomplete';
      oneLineSummary = `存在核验缺口：${gaps[0]}`;
    } else {
      verdict = 'verified';
      oneLineSummary = `${verifiedCount}/${total} 项受信检查均在当前版本（${shortVer(artifactVersion)}）实测通过（待你验收）`;
    }

    return {
      mandate: liveMandate,
      checkedAt,
      verdict,
      oneLineSummary,
      cannotAutoAccept: verdict !== 'verified',
      ...(verdict !== 'verified' ? { cannotAutoAcceptReason: cannotAutoAcceptReason ?? gaps[0] ?? oneLineSummary } : {}),
      gaps: [...new Set(gaps)],
      risks: [...new Set(risks)],
      delivery: {
        workItemId: liveMandate.workItemId,
        stageId: liveMandate.stageId,
        attempt: stage.attempts,
        roundNumber,
        sessionState,
        ...(artifactVersion ? { artifactVersion } : {}),
        ...(treeSnap?.tree ? { workspaceTree: treeSnap.tree } : {}),
        ...(treeSnap?.nestedRepos?.length ? { nestedRepos: [...treeSnap.nestedRepos] } : {}),
        ...(artifactErrors.length ? { artifactErrors: [...artifactErrors] } : {}),
        ...(missingArtifacts.size ? { missingArtifacts: [...missingArtifacts].sort() } : {}),
        ...(checkArtifactVersions.size ? { perCheckArtifactVersions: Object.fromEntries([...checkArtifactVersions.entries()].filter((entry): entry is [string, string] => typeof entry[1] === 'string').sort(([a], [b]) => a.localeCompare(b))) } : {}),
        artifactHashes,
        ignoredNotice,
        worktreeLabel: dirs?.worktreeLabel ?? liveMandate.projectId,
        collaboration: {
          active: collab.active,
          ...(collab.policyVersion !== undefined ? { policyVersion: collab.policyVersion } : {}),
          ...(collab.phase ? { phase: collab.phase } : {}),
          ...(collab.gap ? { deliveryGap: collab.gap } : {}),
          reviewRequired: collab.reviewRequired,
          reviewCompleted: collab.reviewCompleted,
          unresolvedFindingsCount: collab.unresolvedFindingsCount,
          selfReportedTests: collab.selfReportedTests,
          ...(collab.verificationWaiverReason ? { verificationWaiverReason: collab.verificationWaiverReason } : {}),
        },
      },
      requirements,
      checks: checksView,
      history,
      ...(runningEv ? { runningVerificationId: runningEv.id } : {}),
    };
  }

  /**
   * 显式启动一次受信检查（POST /api/v1/steward/mandates/:id/verify）：
   * - 同步完成前置守卫与 running 记录落库并返回 202；
   * - 全局限 1 个并发检查，同 requestId 幂等；
   * - 后台异步运行，受 store.onEvents / subscribeAnySession 监听与 LRU 豁免保护。
   */
  async startVerification(mandateId: string, raw: unknown): Promise<{ evidence: StewardEvidenceRecord; accepted: boolean }> {
    const parsed = StewardVerifyRequestSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查验证请求参数');
    const p = parsed.data;
    this.preferences.reconcile();

    const lookupReplay = (): { evidence: StewardEvidenceRecord; accepted: boolean } | undefined => {
      const replay = this.db.prepare('SELECT * FROM steward_evidence WHERE request_id=?').get(p.requestId) as unknown as EvidenceRow | undefined;
      if (!replay) return undefined;
      if (replay.mandate_id !== mandateId || replay.mandate_epoch !== p.epoch || replay.mandate_revision !== p.revision
        || (p.checkId && replay.check_id !== p.checkId)) {
        throw new StewardError(409, '重复的验证请求标识与当前托管参数不匹配');
      }
      this.mandates.get(mandateId);
      return { evidence: this.presentEvidence(replay), accepted: replay.state === 'running' };
    };

    const existingReplay = lookupReplay();
    if (existingReplay) return existingReplay;

    if (this.activeRun || this.startingRequestId) {
      if (this.startingRequestId === p.requestId) {
        // 相同 requestId 在异步快照采集中并发到达：短等启动落盘后幂等返回原记录
        for (let i = 0; i < 40 && this.startingRequestId === p.requestId; i++) {
          await new Promise(r => setTimeout(r, 25));
        }
        const settled = lookupReplay();
        if (settled) return settled;
      }
      throw new StewardError(409, '已有另一项受信检查正在运行，请等待当前检查结束');
    }

    const mandate = this.mandates.get(mandateId);
    if (mandate.state !== 'tracking' || mandate.epoch !== p.epoch || mandate.revision !== p.revision) {
      throw new StewardError(409, '托管状态、控制代次或约定版本已变更，请刷新后再运行检查');
    }
    const stage = this.store.getStageTask(mandate.stageId);
    if (!stage || !this.mandates.canConsume(mandateId, p.epoch, p.revision, stage.attempts)) {
      throw new StewardError(409, '原会话正忙、存在排队输入或托管状态不可运行检查');
    }
    if (this.store.listActiveDelegations(mandate.workItemId).length > 0) {
      throw new StewardError(409, '原会话存在活动协作子任务，请等待子任务结束后再运行检查');
    }
    const snap = this.executor.sessionSnapshotForRuntime(stage, { retain: false });
    if (snap.state === 'running' || snap.pendingInputs.length > 0) {
      throw new StewardError(409, '原会话正在运行或存在未送达输入，不能同时运行检查');
    }
    const roundNumber = snap.rounds.at(-1)?.number ?? 0;

    const projectChecks = this.checks.list(mandate.projectId).items.filter(c => c.enabled);
    const check = p.checkId
      ? projectChecks.find(c => c.id === p.checkId)
      : projectChecks[0];
    if (!check) throw new StewardError(404, '当前项目尚未固定可用的受信检查定义');
    const checkRow = this.checks.getRow(check.id);
    const baselineContents = JSON.parse(checkRow.baseline_contents_json) as Record<string, string>;

    const dirs = this.resolveExecutionDirs(stage, mandate.projectId);
    if (!dirs) throw new StewardError(409, '会话工作区目录不可用或已卸载，不能运行检查');

    this.startingRequestId = p.requestId;
    const evidenceId = randomUUID();
    const anchorRef = `refs/agent-os/snapshots/${stage.id}-a${stage.attempts}/evidence-${evidenceId}`;
    let createdAnchor: { repoRoot: string; ref: string } | undefined;
    const cleanupAnchor = () => {
      if (!createdAnchor) return;
      const { repoRoot, ref } = createdAnchor;
      createdAnchor = undefined;
      execFile('git', ['-C', repoRoot, 'update-ref', '-d', ref], { timeout: 5000 }, () => {});
    };

    try {
      const beforeSnap = await this.executor.captureStewardTreeAsync(dirs.runCwd, { anchorRef });
      if (!beforeSnap) throw new StewardError(409, '无法采集当前工作区快照，不能运行受信检查');
      if (beforeSnap.isGit && beforeSnap.snapshotRef) {
        createdAnchor = { repoRoot: beforeSnap.repoRoot, ref: beforeSnap.snapshotRef };
      }

      // 异步采集后再复查一次控制权、并发和会话状态；失败时清理刚创建的快照引用。
      if (this.activeRun) {
        cleanupAnchor();
        throw new StewardError(409, '已有另一项受信检查正在运行');
      }
      if (!this.mandates.canConsume(mandateId, p.epoch, p.revision, stage.attempts)
        || this.store.listActiveDelegations(mandate.workItemId).length > 0) {
        cleanupAnchor();
        throw new StewardError(409, '检查启动前托管状态或会话状态已变更');
      }
      const manageGen = this.preferences.generation(mandate.projectId, 'manage');
      if (!manageGen) {
        cleanupAnchor();
        throw new StewardError(403, '项目托管授权已失效');
      }

      const beforeArtifactScan = this.computeArtifactHashesSafe(dirs.runCwd, check.artifactPaths);
      const beforeArtifactHashes = beforeArtifactScan.hashes;
      const beforeArtifactVersion = this.compositeArtifactVersion(beforeSnap.tree, beforeArtifactHashes);
      const ignoredNotice = ignoredNoticeFor(beforeSnap.isGit, check.artifactPaths);
      const integrity = this.checkLiveIntegrity(dirs.runCwd, check);
      const at = new Date().toISOString();
      const definitionSnapshot = JSON.stringify(check);

      // 若锁定文件已变化，绝不执行篡改后的测试代码，直接同步落盘 check_changed 记录。
      if (integrity.liveIntegrity !== 'intact') {
        const receiptPayload = JSON.stringify({
          adapter: check.adapter,
          isolationLevel: check.isolationLevel,
          reason: 'check_changed',
          changedFiles: integrity.changedFiles,
          artifactVersion: beforeArtifactVersion,
        });
        const receiptSha = sha256Hex(receiptPayload);
        const summary = `检查文件已变化（${integrity.changedFiles.join('、')}），未执行检查且不能自动验收`;
        try {
          const row = this.store.runInTransaction(() => {
            this.db.prepare(`INSERT INTO steward_evidence
              (id,request_id,mandate_id,project_id,work_item_id,stage_id,access_generation,mandate_revision,mandate_epoch,
               attempt,round_number,artifact_version,workspace_tree,snapshot_ref,artifact_hashes_json,ignored_notice,
               check_id,check_definition_version,definition_hash,definition_snapshot_json,adapter,isolation_level,
               state,recorded_verdict,failure_kind,summary,cases_json,changed_files_json,receipt_json,receipt_sha256,created_at,finished_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'completed','check_changed','check_changed',?,'[]',?,?,?,?,?)`).run(
              evidenceId, p.requestId, mandateId, mandate.projectId, mandate.workItemId, mandate.stageId,
              manageGen, p.revision, p.epoch, stage.attempts, roundNumber,
              beforeArtifactVersion, beforeSnap.tree, beforeSnap.snapshotRef ?? null, JSON.stringify(beforeArtifactHashes), ignoredNotice,
              check.id, check.definitionVersion, check.definitionHash, definitionSnapshot, check.adapter, check.isolationLevel,
              summary, JSON.stringify(integrity.changedFiles), receiptPayload, receiptSha, at, at,
            );
            this.insertRefs(evidenceId, mandateId, mandate.projectId, manageGen, mandate.workItemId, mandate.stageId,
              stage.attempts, beforeArtifactVersion, beforeSnap.tree, beforeSnap.snapshotRef, receiptSha, check, at);
            this.store.recordStewardChanged('evidence');
            return this.db.prepare('SELECT * FROM steward_evidence WHERE id=?').get(evidenceId) as unknown as EvidenceRow;
          });
          createdAnchor = undefined;
          return { evidence: this.presentEvidence(row), accepted: false };
        } catch (err) {
          cleanupAnchor();
          const collided = lookupReplay();
          if (collided) return collided;
          throw err;
        }
      }

      const initialReceipt = JSON.stringify({ adapter: check.adapter, state: 'running', artifactVersion: beforeArtifactVersion });
      let runningRow: EvidenceRow;
      try {
        runningRow = this.store.runInTransaction(() => {
          this.db.prepare(`INSERT INTO steward_evidence
            (id,request_id,mandate_id,project_id,work_item_id,stage_id,access_generation,mandate_revision,mandate_epoch,
             attempt,round_number,artifact_version,workspace_tree,snapshot_ref,artifact_hashes_json,ignored_notice,
             check_id,check_definition_version,definition_hash,definition_snapshot_json,adapter,isolation_level,
             state,recorded_verdict,summary,cases_json,receipt_json,receipt_sha256,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'running','running','正在运行受信检查…','[]',?,?,?)`).run(
            evidenceId, p.requestId, mandateId, mandate.projectId, mandate.workItemId, mandate.stageId,
            manageGen, p.revision, p.epoch, stage.attempts, roundNumber,
            beforeArtifactVersion, beforeSnap.tree, beforeSnap.snapshotRef ?? null, JSON.stringify(beforeArtifactHashes), ignoredNotice,
            check.id, check.definitionVersion, check.definitionHash, definitionSnapshot, check.adapter, check.isolationLevel,
            initialReceipt, sha256Hex(initialReceipt), at,
          );
          this.store.recordStewardChanged('evidence');
          return this.db.prepare('SELECT * FROM steward_evidence WHERE id=?').get(evidenceId) as unknown as EvidenceRow;
        });
        createdAnchor = undefined;
      } catch (err) {
        cleanupAnchor();
        const collided = lookupReplay();
        if (collided) return collided;
        throw err;
      }

      const abort = new AbortController();
      const runPromise = this.executeInBackground({
        evidenceId,
        mandateId,
        projectId: mandate.projectId,
        workItemId: mandate.workItemId,
        stageId: mandate.stageId,
        manageGen,
        epoch: p.epoch,
        revision: p.revision,
        attempt: stage.attempts,
        roundNumber,
        runCwd: dirs.runCwd,
        beforeTree: beforeSnap.tree,
        snapshotRef: beforeSnap.snapshotRef,
        beforeArtifactVersion,
        check,
        baselineContents,
        abort,
      });
      this.activeRun = {
        evidenceId,
        mandateId,
        workItemId: mandate.workItemId,
        stageId: mandate.stageId,
        abort,
        promise: runPromise,
      };
      return { evidence: this.presentEvidence(runningRow), accepted: true };
    } catch (error) {
      cleanupAnchor();
      throw error;
    } finally {
      if (this.startingRequestId === p.requestId) this.startingRequestId = undefined;
    }
  }

  /** 供测试等待当前后台检查落盘（不改变生产异步语义）。 */
  async waitForActiveRun(): Promise<void> {
    await this.activeRun?.promise;
  }

  private insertRefs(
    evidenceId: string,
    mandateId: string,
    projectId: string,
    manageGen: number,
    workItemId: string,
    stageId: string,
    attempt: number,
    artifactVersion: string,
    workspaceTree: string,
    snapshotRef: string | undefined,
    receiptSha: string,
    check: StewardCheck,
    at: string,
  ): void {
    const stmt = this.db.prepare(`INSERT INTO steward_evidence_refs
      (ref_id,evidence_id,mandate_id,project_id,access_generation,work_item_id,stage_id,attempt,
       artifact_version,workspace_tree,snapshot_ref,kind,label,rel_path,expected_sha256,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    stmt.run(
      randomUUID(), evidenceId, mandateId, projectId, manageGen, workItemId, stageId, attempt,
      artifactVersion, workspaceTree, snapshotRef ?? null, 'receipt', `${check.name} · 原始执行回执`, null, receiptSha, at,
    );
    for (const relPath of check.testFiles) {
      const expected = check.baselineHashes[relPath];
      if (!expected) continue;
      stmt.run(
        randomUUID(), evidenceId, mandateId, projectId, manageGen, workItemId, stageId, attempt,
        artifactVersion, workspaceTree, snapshotRef ?? null, 'check_file', `检查文件 · ${relPath}`, relPath, expected, at,
      );
    }
  }

  private async executeInBackground(ctx: {
    evidenceId: string;
    mandateId: string;
    projectId: string;
    workItemId: string;
    stageId: string;
    manageGen: number;
    epoch: number;
    revision: number;
    attempt: number;
    roundNumber: number;
    runCwd: string;
    beforeTree: string;
    snapshotRef?: string;
    beforeArtifactVersion: string;
    check: StewardCheck;
    baselineContents: Record<string, string>;
    abort: AbortController;
  }): Promise<void> {
    try {
      const result = await runNodeTestCheck({
        cwd: ctx.runCwd,
        testFiles: ctx.check.testFiles,
        lockedFiles: ctx.check.lockedFiles,
        baselineContents: ctx.baselineContents,
        requiredCases: ctx.check.cases,
        isolationLevel: ctx.check.isolationLevel,
        timeoutMs: ctx.check.timeoutMs,
        signal: ctx.abort.signal,
        verifyWorkspaceLockedFiles: () => this.checkLiveIntegrity(ctx.runCwd, ctx.check).changedFiles,
        onSpawn: (pid, startedAt) => {
          try {
            this.db.prepare("UPDATE steward_evidence SET runner_pid=?, runner_started_at=? WHERE id=? AND state='running'")
              .run(pid, startedAt, ctx.evidenceId);
          } catch { /* ignore */ }
        },
      });

      const afterSnap = !ctx.abort.signal.aborted ? await this.executor.captureStewardTreeAsync(ctx.runCwd) : undefined;
      const afterHashes = !ctx.abort.signal.aborted ? this.computeArtifactHashesSafe(ctx.runCwd, ctx.check.artifactPaths).hashes : undefined;
      const afterArtifactVersion = afterSnap && afterHashes ? this.compositeArtifactVersion(afterSnap.tree, afterHashes) : undefined;
      const afterIntegrity = !ctx.abort.signal.aborted ? this.checkLiveIntegrity(ctx.runCwd, ctx.check) : undefined;

      this.preferences.reconcile();
      const finishedAt = new Date().toISOString();
      this.store.runInTransaction(() => {
        const current = this.db.prepare('SELECT state FROM steward_evidence WHERE id=?').get(ctx.evidenceId) as Record<string, unknown> | undefined;
        if (!current || current.state !== 'running') return;

        const stage = this.store.getStageTask(ctx.stageId);
        let latestRound = ctx.roundNumber;
        let sessionRunning = false;
        if (stage) {
          try {
            const snap = this.executor.sessionSnapshotForRuntime(stage, { retain: false });
            latestRound = snap.rounds.at(-1)?.number ?? 0;
            sessionRunning = snap.state === 'running' || snap.pendingInputs.length > 0;
          } catch { sessionRunning = true; }
        }
        const stillAuthorized = !ctx.abort.signal.aborted
          && this.preferences.generation(ctx.projectId, 'manage') === ctx.manageGen
          && this.mandates.canConsume(ctx.mandateId, ctx.epoch, ctx.revision, ctx.attempt)
          && this.store.listActiveDelegations(ctx.workItemId).length === 0
          && !sessionRunning
          && latestRound === ctx.roundNumber;

        let checkStillSame = false;
        try {
          const freshCheck = this.checks.get(ctx.check.id);
          checkStillSame = freshCheck.enabled
            && freshCheck.definitionVersion === ctx.check.definitionVersion
            && freshCheck.definitionHash === ctx.check.definitionHash;
        } catch { checkStillSame = false; }

        let finalState: EvidenceRow['state'] = 'completed';
        let finalVerdict: StewardRecordedVerdict = result.verdict;
        let failureKind: string | null = result.failureKind ?? null;
        let summary = result.summary;
        let changedFiles: string[] | null = result.changedFiles?.length ? result.changedFiles : null;

        if (!stillAuthorized || !checkStillSame || result.aborted) {
          finalState = 'aborted';
          finalVerdict = 'aborted';
          failureKind = 'aborted';
          summary = '检查运行期间托管控制权、授权、检查定义或会话状态已变更，结果已作废';
        } else if (finalVerdict === 'check_changed' || (afterIntegrity && afterIntegrity.liveIntegrity !== 'intact')) {
          finalVerdict = 'check_changed';
          failureKind = 'check_changed';
          changedFiles = changedFiles ?? afterIntegrity?.changedFiles ?? [];
          summary = `检查运行期间锁定文件发生变化（${changedFiles.join('、')}），结果不可采用`;
        } else if (!afterSnap || afterArtifactVersion !== ctx.beforeArtifactVersion) {
          finalVerdict = 'incomplete';
          failureKind = 'workspace_changed';
          summary = '检查运行期间工作区或产物发生变化，无法保证版本一致';
        }

        let receiptJson = JSON.stringify({ ...result.receipt, finalVerdict, failureKind });
        if (Buffer.byteLength(receiptJson, 'utf8') > MAX_RECEIPT_BYTES) {
          receiptJson = JSON.stringify({
            adapter: result.receipt.adapter,
            nodeVersion: result.receipt.nodeVersion,
            isolationLevel: result.effectiveIsolationLevel,
            runtimeGuardSupported: result.receipt.runtimeGuardSupported,
            isolationBreaches: result.receipt.isolationBreaches,
            finalVerdict,
            failureKind,
            truncated: true,
            files: result.receipt.files.map(f => ({
              file: f.file, exitCode: f.exitCode, driverDone: f.driverDone,
              summarySuccess: f.summarySuccess, suiteFailures: f.suiteFailures,
              ...(f.driverError ? { driverError: f.driverError } : {}),
              timedOut: f.timedOut,
            })),
            counts: {
              passed: result.passedCount, failed: result.failedCount,
              skipped: result.skippedCount, todo: result.todoCount,
            },
            missingCases: result.receipt.missingCases,
          });
        }
        const receiptSha = sha256Hex(receiptJson);
        this.db.prepare(`UPDATE steward_evidence SET
          isolation_level=?, state=?, recorded_verdict=?, failure_kind=?, summary=?, exit_code=?, timed_out=?,
          passed_count=?, failed_count=?, skipped_count=?, todo_count=?,
          cases_json=?, changed_files_json=?, receipt_json=?, receipt_sha256=?,
          runner_pid=NULL, finished_at=?
          WHERE id=? AND state='running'`).run(
          result.effectiveIsolationLevel, finalState, finalVerdict, failureKind, summary, result.exitCode, Number(result.timedOut),
          result.passedCount, result.failedCount, result.skippedCount, result.todoCount,
          JSON.stringify(result.cases), changedFiles ? JSON.stringify(changedFiles) : null,
          receiptJson, receiptSha, finishedAt, ctx.evidenceId,
        );
        if (finalState === 'completed') {
          this.insertRefs(
            ctx.evidenceId, ctx.mandateId, ctx.projectId, ctx.manageGen, ctx.workItemId, ctx.stageId,
            ctx.attempt, ctx.beforeArtifactVersion, ctx.beforeTree, ctx.snapshotRef, receiptSha, ctx.check, finishedAt,
          );
        }
        this.store.recordStewardChanged('evidence');
      });
    } catch {
      const finishedAt = new Date().toISOString();
      try {
        this.store.runInTransaction(() => {
          this.db.prepare(`UPDATE steward_evidence SET
            state='aborted', recorded_verdict='unavailable', failure_kind='runner_exception',
            summary='受信检查执行异常中断', runner_pid=NULL, finished_at=?
            WHERE id=? AND state='running'`).run(finishedAt, ctx.evidenceId);
          this.store.recordStewardChanged('evidence');
        });
      } catch { /* db may be closing */ }
    } finally {
      if (this.activeRun?.evidenceId === ctx.evidenceId) this.activeRun = undefined;
    }
  }

  /**
   * 受控证据引用读取（GET /api/v1/steward/evidence-refs/:refId）：
   * - 复用与 mandates.current() 等价的可见性校验（enabled=1 + read/manage 有效代次），停用再启用绝不复活；
   * - 严禁直传任意路径；单次读字节校验 SHA-256；拒绝所有符号链接与敏感凭据路径；
   * - 产物已变化或已清理时返回 available:false，绝不指向其他版本。
   */
  readRef(refId: string): StewardEvidenceRefContent {
    this.preferences.reconcile();
    const row = this.db.prepare(`SELECT rf.*
      FROM steward_evidence_refs rf
      JOIN steward_mandates m ON m.id = rf.mandate_id
      JOIN steward_access a ON a.generation = m.generation AND a.generation = rf.access_generation AND a.purpose = 'manage' AND a.project_id = m.project_id
      JOIN steward_access r ON r.project_id = m.project_id AND r.purpose = 'read'
      WHERE (SELECT enabled FROM steward_settings) = 1 AND rf.ref_id = ?`).get(refId) as unknown as RefRow | undefined;
    if (!row) throw new StewardError(404, '没有可见的证据引用');

    if (row.kind === 'receipt') {
      const ev = this.db.prepare('SELECT receipt_json,receipt_sha256 FROM steward_evidence WHERE id=?').get(row.evidence_id) as Record<string, unknown> | undefined;
      if (!ev || typeof ev.receipt_json !== 'string' || !ev.receipt_json) {
        return {
          refId: row.ref_id, kind: 'receipt', label: row.label, artifactVersion: row.artifact_version,
          available: false, reason: '执行回执已清理，不可查看',
        };
      }
      const sha = sha256Hex(ev.receipt_json);
      if (sha !== row.expected_sha256) {
        return {
          refId: row.ref_id, kind: 'receipt', label: row.label, artifactVersion: row.artifact_version,
          available: false, reason: '回执校验和不一致，无法展示',
        };
      }
      return {
        refId: row.ref_id, kind: 'receipt', label: row.label, artifactVersion: row.artifact_version,
        available: true, content: ev.receipt_json, sha256: sha,
      };
    }

    // kind === 'check_file'
    if (!row.rel_path) {
      return {
        refId: row.ref_id, kind: 'check_file', label: row.label, artifactVersion: row.artifact_version,
        available: false, reason: '缺少受控文件相对路径',
      };
    }
    const relPath = normalizeRelPath(row.rel_path);
    const stage = this.store.getStageTask(row.stage_id);
    const dirs = stage ? this.resolveExecutionDirs(stage, row.project_id) : undefined;
    if (dirs) {
      try {
        const liveRead = readSafeWorkspaceFile(dirs.runCwd, relPath);
        if (liveRead.sha256 === row.expected_sha256) {
          return {
            refId: row.ref_id, kind: 'check_file', label: row.label, relPath,
            artifactVersion: row.artifact_version, available: true, content: liveRead.text, sha256: liveRead.sha256,
          };
        }
      } catch { /* 工作区文件已改动、已卸载或被替换成软链，回退核对精确快照版本 */ }
    }
    // 尝试从该版本精确 Git 快照（snapshot_ref 或 workspace_tree）读取并严格核对 expected_sha256
    const project = this.projects().find(p => p.id === row.project_id);
    const gitBase = dirs?.runCwd ?? project?.workspaceDir;
    const gitRef = row.snapshot_ref ?? (!row.workspace_tree.startsWith('fs:') ? row.workspace_tree : undefined);
    if (gitBase && gitRef && existsSync(gitBase)) {
      try {
        const fromSnap = readSafeGitRefFile(gitBase, gitRef, relPath);
        if (fromSnap.sha256 === row.expected_sha256) {
          return {
            refId: row.ref_id, kind: 'check_file', label: row.label, relPath,
            artifactVersion: row.artifact_version, available: true, content: fromSnap.text, sha256: fromSnap.sha256,
          };
        }
      } catch { /* 快照已清理或不存在 */ }
    }
    return {
      refId: row.ref_id, kind: 'check_file', label: row.label, relPath,
      artifactVersion: row.artifact_version, available: false,
      reason: '该版本文件已变化或快照已清理，不可查看且不指向其他版本',
    };
  }
}
