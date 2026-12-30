/**
 * 管家 ST-09：成果审阅、样例与局部对比、受控预览引用与版本绑定反馈。
 *
 * 架构不变量（已融合独立方案质疑 6 Blocker + 7 High）：
 * 1. 强作用域隔离：全部读/写/预览/幂等重放强制校验 `host_id`、`enabled = 1`、双代次 `read_generation` + `manage_generation` 及 `canonical_dir`；
 * 2. 不可变版本 + 服务端真值：`steward_results` 按事务内自增 `result_seq` 不可变落盘；服务端自行计算实时 `artifact_version` 并重算相对上一版与最近保留版（`last_kept`）的局部差异及意外回归；
 * 3. 严格版本防串投：`POST /results/:id/feedback` 与直投均经 `withStageInputLock` 串行并重采工作区实时树，旧版或未登记漂移一律 409 保留草稿；`keep` 仅锁定当前版样例，绝不扩权、绝不解开主观项拦截、绝不触发代验结案；
 * 4. 槽位与返工/代验零冲突：使用 `owner_kind = 'result_feedback'` 隔离续办占位，不消耗 `steward_reworks` 自动返工额度，绝不调用 `priority.during(userFirst)`，并被 `acceptance.ts` 同步感知拦截；
 * 5. 受控只读预览引用：零原始 HTML 注入驾驶舱 DOM，`preview-refs` 走 `O_NOFOLLOW` 单次读 + SHA-256 校验 + 凭据路径拦截 + 核心/1420 端口拦截，绝不泄露本机绝对路径。
 */
import { constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, closeSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { DelegationCoordinator } from '../delegation-coordinator.js';
import type { IntakeQueueService } from '../intake-queue.js';
import type { LocalStageExecutor } from '../local-executor.js';
import { SessionFollowUpQueueStore } from '../session-followup-queue.js';
import type { StageTask, TaskStore, WorkItem } from '../store.js';
import { normalizeRelPath, sha256Hex } from './checks.js';
import {
  StewardResultDirectFeedbackSchema,
  StewardResultFeedbackSchema,
  StewardResultPublishSchema,
  type StewardResultChange,
  type StewardResultFeedbackRecord,
  type StewardResultFeedbackResponse,
  type StewardResultItemInput,
  type StewardResultKind,
  type StewardResultPreviewRef,
  type StewardResultPreviewRefContent,
  type StewardResultRecord,
  type StewardResultRegression,
} from './contract.js';
import { hasInvisibleFormatChars, interpret } from './intent.js';
import type { StewardMandates } from './mandates.js';
import { StewardError, type StewardPreferences } from './settings.js';

export const MAX_PREVIEW_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_PREVIEW_IMAGE_BYTES = 2 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const DIRECT_BLOCK_PATTERNS = [
  /[？?]/,
  /(先聊聊|先讨论|是不是|要不要|怎么样|行不行|合适吗|可以吗|吗\s*$|呢\s*$)/,
  /(如果|要是|假如|若|等到|等明天|等测试|等我看|下周|明天再|以后再|先放着|暂缓|算了|不改了|先别改|先不要|不要改|先不动|别动|别改|别做)/,
  /(同事说|客户说|老板说|产品说|对方说|他说|她说|有人说|小[王李张陈刘赵周吴]说|[\u4e00-\u9fa5]{1,3}说[：:，,])/,
];

function nowIso(ms: number): string {
  return new Date(ms).toISOString();
}

function redactText(raw: string): string {
  return raw
    .replace(/(sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{16,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[a-zA-Z0-9_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[a-zA-Z0-9._-]{12,})/gi, '[已脱敏凭证]')
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*\S+/gi, '$1=[已脱敏]')
    .trim();
}

function insideDir(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

/** 复用与 checks.ts 等价的逐段软链拦截 + O_NOFOLLOW 单次读，支持受控静态 HTML（UTF-8）与图片（二进制 base64）。 */
function readControlledPreviewFile(
  rootDir: string,
  rawRelPath: string,
  kind: 'static_html' | 'image',
): { relPath: string; bytes: Buffer; sha256: string; mimeType: string } {
  const relPath = normalizeRelPath(rawRelPath);
  const lower = relPath.toLowerCase();
  if (kind === 'static_html' && !/\.html?$/.test(lower)) {
    throw new StewardError(400, `静态预览引用仅支持 .html/.htm 文件：${relPath}`);
  }
  const ext = lower.slice(lower.lastIndexOf('.'));
  const mimeType = kind === 'static_html' ? 'text/html; charset=utf-8' : IMAGE_MIME[ext];
  if (!mimeType) {
    throw new StewardError(400, `图片预览仅支持 PNG/JPEG/WebP/GIF：${relPath}`);
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(rootDir));
  } catch {
    throw new StewardError(404, '工作区目录不可用');
  }
  const segments = relPath.split('/');
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    if (!insideDir(realRoot, cursor)) throw new StewardError(403, `路径越界：${relPath}`);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new StewardError(404, `找不到预览文件：${relPath}`);
    }
    if (st.isSymbolicLink()) throw new StewardError(403, `拒绝读取符号链接路径：${relPath}`);
    if (i < segments.length - 1 && !st.isDirectory()) throw new StewardError(400, `路径中间段不是目录：${relPath}`);
    if (i === segments.length - 1 && !st.isFile()) throw new StewardError(400, `预览目标不是普通文件：${relPath}`);
  }
  const maxBytes = kind === 'static_html' ? MAX_PREVIEW_HTML_BYTES : MAX_PREVIEW_IMAGE_BYTES;
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(cursor, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new StewardError(400, `预览目标不是普通文件：${relPath}`);
    if (st.size > maxBytes) throw new StewardError(400, `预览文件超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限：${relPath}`);
    const bytes = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, bytes, offset, st.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const content = offset === st.size ? bytes : bytes.subarray(0, offset);
    if (kind === 'static_html' && content.subarray(0, Math.min(content.length, 8000)).includes(0)) {
      throw new StewardError(400, `静态 HTML 预览不能是二进制文件：${relPath}`);
    }
    return { relPath, bytes: content, sha256: sha256Hex(content), mimeType };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function validatePreviewUrl(rawUrl: string, excludedPorts: ReadonlySet<number>): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new StewardError(400, '预览地址不是合法 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StewardError(400, '预览地址仅允许 http 或 https 协议');
  }
  if (parsed.username || parsed.password) {
    throw new StewardError(400, '预览地址禁止内嵌账号或凭证');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!isLoopback) {
    throw new StewardError(403, '受控本地预览仅允许本机回环地址，禁止指向远端或外部站点');
  }
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (port === 1420 || excludedPorts.has(port)) {
    throw new StewardError(403, `禁止预览指向核心或壳层端口（:${port}）`);
  }
  return parsed.toString();
}

interface StoredPreviewRef {
  refId: string;
  kind: 'static_html' | 'local_url' | 'image';
  label: string;
  relPath?: string;
  sha256?: string;
  url?: string;
  available: boolean;
  reason?: string;
}

function diffItems(
  prevItems: readonly StewardResultItemInput[],
  nextItems: readonly StewardResultItemInput[],
): StewardResultChange[] {
  const prevMap = new Map(prevItems.map(i => [i.anchorId, i]));
  const nextMap = new Map(nextItems.map(i => [i.anchorId, i]));
  const changes: StewardResultChange[] = [];

  for (const next of nextItems) {
    const prev = prevMap.get(next.anchorId);
    if (!prev) {
      changes.push({ anchorId: next.anchorId, kind: 'added', fields: ['item'], detail: `新增条目：${next.title}` });
      continue;
    }
    const fields: string[] = [];
    const details: string[] = [];
    if (prev.title !== next.title) { fields.push('title'); details.push(`标题「${prev.title}」→「${next.title}」`); }
    if ((prev.subtitle ?? '') !== (next.subtitle ?? '')) { fields.push('subtitle'); details.push(`副文案变更`); }
    if ((prev.statusLabel ?? '') !== (next.statusLabel ?? '')) { fields.push('statusLabel'); details.push(`状态「${prev.statusLabel ?? ''}」→「${next.statusLabel ?? ''}」`); }
    const keys = new Set([...Object.keys(prev.attributes ?? {}), ...Object.keys(next.attributes ?? {})]);
    for (const k of keys) {
      const pv = prev.attributes?.[k] ?? '';
      const nv = next.attributes?.[k] ?? '';
      if (pv !== nv) {
        fields.push(k);
        details.push(`${k}：${pv || '无'} → ${nv || '无'}`);
      }
    }
    if (fields.length) {
      changes.push({ anchorId: next.anchorId, kind: 'modified', fields, detail: details.join('；') });
    }
  }
  for (const prev of prevItems) {
    if (!nextMap.has(prev.anchorId)) {
      changes.push({ anchorId: prev.anchorId, kind: 'removed', fields: ['item'], detail: `移除条目：${prev.title}` });
    }
  }
  return changes;
}

function computeRegressions(params: {
  nextItems: readonly StewardResultItemInput[];
  base?: { id: string; seq: number; items: readonly StewardResultItemInput[] };
  lastKept?: { id: string; seq: number; items: readonly StewardResultItemInput[] };
  intendedTargets: ReadonlySet<string>;
}): StewardResultRegression[] {
  const regressions: StewardResultRegression[] = [];
  const nextMap = new Map(params.nextItems.map(i => [i.anchorId, i]));
  const seenKey = new Set<string>();

  const checkAgainst = (
    baseline: { id: string; seq: number; items: readonly StewardResultItemInput[] },
    baselineKind: 'previous' | 'last_kept',
  ) => {
    for (const prev of baseline.items) {
      const next = nextMap.get(prev.anchorId);
      if (!next) {
        if (!params.intendedTargets.has(`${prev.anchorId}.item`)) {
          const key = `${prev.anchorId}:item`;
          if (!seenKey.has(key)) {
            seenKey.add(key);
            regressions.push({
              anchorId: prev.anchorId,
              baselineResultId: baseline.id,
              baselineSeq: baseline.seq,
              baselineKind,
              field: 'item',
              expectedValue: prev.title,
              actualValue: '已缺失',
              detail: `相对第 ${baseline.seq} 版${baselineKind === 'last_kept' ? '（上次保留版）' : ''}意外移除「${prev.title}」`,
            });
          }
        }
        continue;
      }
      const checkField = (field: string, pv: string, nv: string) => {
        if (pv === nv) return;
        // 仅允许精确字段名或 anchorId.field 豁免；绝不允许整条 anchorId 豁免其他保留字段！
        const allowed = params.intendedTargets.size > 0
          && (params.intendedTargets.has(field) || params.intendedTargets.has(`${prev.anchorId}.${field}`));
        if (!allowed && (params.intendedTargets.size > 0 || baselineKind === 'last_kept')) {
          const key = `${prev.anchorId}:${field}`;
          if (!seenKey.has(key)) {
            seenKey.add(key);
            regressions.push({
              anchorId: prev.anchorId,
              baselineResultId: baseline.id,
              baselineSeq: baseline.seq,
              baselineKind,
              field,
              expectedValue: pv || '无',
              actualValue: nv || '无',
              detail: `${prev.title} 的 ${field} 相对第 ${baseline.seq} 版${baselineKind === 'last_kept' ? '（上次保留版）' : ''}发生范围外变化（${pv || '无'} → ${nv || '无'}）`,
            });
          }
        }
      };
      checkField('title', prev.title, next.title);
      checkField('subtitle', prev.subtitle ?? '', next.subtitle ?? '');
      checkField('statusLabel', prev.statusLabel ?? '', next.statusLabel ?? '');
      const prevAttrs = prev.attributes ?? {};
      const nextAttrs = next.attributes ?? {};
      const attrKeys = new Set([...Object.keys(prevAttrs), ...Object.keys(nextAttrs)]);
      for (const field of attrKeys) {
        checkField(field, prevAttrs[field] ?? '', nextAttrs[field] ?? '');
      }
    }
  };

  if (params.base) checkAgainst(params.base, 'previous');
  if (params.lastKept && params.lastKept.id !== params.base?.id) {
    checkAgainst(params.lastKept, 'last_kept');
  }
  return regressions;
}

export interface StewardResultServiceDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  mandates: StewardMandates;
  intakeQueue: IntakeQueueService;
  executor: LocalStageExecutor;
  projects: () => readonly ProjectConfig[];
  hostId: () => string;
  withStageInputLock: <T>(stageId: string, fn: () => Promise<T>) => Promise<T>;
  userBusy: (workItemId: string) => boolean;
  excludedPreviewPorts?: () => ReadonlySet<number>;
  coordinator?: DelegationCoordinator;
  now?: () => number;
}

export class StewardResultService {
  private readonly db: DatabaseSync;
  private readonly followUpQueue: SessionFollowUpQueueStore;
  private readonly now: () => number;
  private readonly inFlightActionKeys = new Set<string>();
  private reconcileTimer?: ReturnType<typeof setTimeout>;
  private readonly unsubscribeSession?: () => void;
  private readonly unsubscribeStore?: () => void;

  constructor(private readonly deps: StewardResultServiceDeps) {
    this.db = deps.store.getDatabase();
    this.followUpQueue = new SessionFollowUpQueueStore(this.db);
    this.now = deps.now ?? (() => Date.now());
    const scheduleReconcile = () => {
      if (this.reconcileTimer) return;
      this.reconcileTimer = setTimeout(() => {
        this.reconcileTimer = undefined;
        try { this.reconcileSlots(); } catch { /* ignore */ }
      }, 20);
    };
    this.unsubscribeSession = deps.executor.subscribeAnySession?.(stageId => {
      const stage = this.deps.store.getStageTask(stageId);
      if (stage) this.reconcileSlots(stage.workItemId);
    });
    this.unsubscribeStore = deps.store.onEvents(() => {
      const hasOpen = this.db.prepare("SELECT 1 FROM steward_continuation_slots WHERE owner_kind = 'result_feedback' LIMIT 1").get()
        || this.db.prepare("SELECT 1 FROM steward_result_feedback WHERE delivery_status = 'sent' LIMIT 1").get();
      if (hasOpen) scheduleReconcile();
    });
  }

  dispose(): void {
    if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); this.reconcileTimer = undefined; }
    this.unsubscribeSession?.();
    this.unsubscribeStore?.();
  }

  private excludedPorts(): ReadonlySet<number> {
    return this.deps.excludedPreviewPorts?.() ?? new Set<number>([1420]);
  }

  private resolveMandateAuth(mandateId: string): {
    mandate: { id: string; projectId: string; workItemId: string; stageId: string; state: string; epoch: number; revision: number };
    readGen: number;
    manageGen: number;
    canonicalDir: string;
    project: ProjectConfig;
  } {
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(409, '管家当前已停用');
    const row = this.db.prepare(`SELECT m.id, m.project_id, m.work_item_id, m.stage_id, m.state, m.epoch, m.revision,
        r.generation AS read_gen, mg.generation AS manage_gen, r.canonical_dir AS canonical_dir
      FROM steward_mandates m
      JOIN steward_access r ON r.project_id = m.project_id AND r.purpose = 'read'
      JOIN steward_access mg ON mg.project_id = m.project_id AND mg.purpose = 'manage'
      WHERE m.id = ? AND r.canonical_dir = mg.canonical_dir`).get(mandateId) as Record<string, unknown> | undefined;
    if (!row) throw new StewardError(403, '托管事项不存在或项目未同时持有读取与托管授权');
    const project = this.deps.projects().find(p => p.id === String(row.project_id));
    if (!project) throw new StewardError(404, '对应项目已不可用');
    return {
      mandate: {
        id: String(row.id),
        projectId: String(row.project_id),
        workItemId: String(row.work_item_id),
        stageId: String(row.stage_id),
        state: String(row.state),
        epoch: Number(row.epoch),
        revision: Number(row.revision),
      },
      readGen: Number(row.read_gen),
      manageGen: Number(row.manage_gen),
      canonicalDir: String(row.canonical_dir),
      project,
    };
  }

  private async captureWorkspace(worktree: string, previewHashes: Record<string, string>): Promise<{
    artifactVersion: string;
    workspaceTree: string;
    snapshotRef?: string;
    ignoredNotice: string;
  }> {
    if (!worktree || !existsSync(worktree)) {
      throw new StewardError(409, '会话工作区目录不存在或已卸载，无法采集当前成果版本');
    }
    const snap = await this.deps.executor.captureStewardTreeAsync(worktree);
    if (!snap || !snap.tree) {
      throw new StewardError(409, '无法采集当前成果版本：工作区快照不可用');
    }
    const sortedHashes = Object.keys(previewHashes).sort().map(k => [k, previewHashes[k]]);
    const artifactVersion = sha256Hex(JSON.stringify({
      tree: snap.tree,
      head: snap.snapshotRef ?? '',
      previews: sortedHashes,
    }));
    const ignoredNotice = snap.nestedRepos?.length
      ? `含嵌套仓库 ${snap.nestedRepos.slice(0, 3).join('、')}（未纳入外层树哈希）；默认忽略构建产物目录`
      : '仅纳入工作区当前源码树与已绑定预览引用哈希';
    return {
      artifactVersion,
      workspaceTree: snap.tree,
      ...(snap.snapshotRef ? { snapshotRef: snap.snapshotRef } : {}),
      ignoredNotice,
    };
  }

  private worktreeFor(item: WorkItem, stage: StageTask, project: ProjectConfig): string {
    const wt = this.deps.executor.sessionWorktree?.(stage);
    return wt || project.workspaceDir;
  }

  private mapFeedbackRow(raw: Record<string, unknown>): StewardResultFeedbackRecord {
    return {
      id: String(raw.id),
      hostId: String(raw.host_id),
      mandateId: String(raw.mandate_id),
      projectId: String(raw.project_id),
      resultId: String(raw.result_id),
      resultSeq: Number(raw.result_seq),
      artifactVersion: String(raw.artifact_version),
      ...(typeof raw.base_result_id === 'string' && raw.base_result_id ? { baseResultId: raw.base_result_id } : {}),
      ...(typeof raw.base_artifact_version === 'string' && raw.base_artifact_version ? { baseArtifactVersion: raw.base_artifact_version } : {}),
      ...(typeof raw.anchor_id === 'string' && raw.anchor_id ? { anchorId: raw.anchor_id } : {}),
      anchorLabel: String(raw.anchor_label ?? ''),
      action: raw.action as 'revise' | 'keep',
      feedbackText: String(raw.feedback_text ?? ''),
      deliveryStatus: raw.delivery_status as StewardResultFeedbackRecord['deliveryStatus'],
      ...(raw.input_seq != null ? { inputSeq: Number(raw.input_seq) } : {}),
      ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
      createdAt: String(raw.created_at),
      updatedAt: String(raw.updated_at),
    };
  }

  private toPublicPreviewRefs(rawRefs: StoredPreviewRef[]): StewardResultPreviewRef[] {
    return rawRefs.map(r => ({
      refId: r.refId,
      kind: r.kind,
      label: r.label,
      available: r.available,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.sha256 ? { sha256: r.sha256 } : {}),
      ...(r.kind === 'local_url' && r.url ? { url: r.url } : {}),
      ...(r.kind === 'static_html' ? { sandboxNotice: '静态沙箱预览（已禁用脚本与外链）' } : {}),
    }));
  }

  private hydrateResults(rows: Array<Record<string, unknown>>): StewardResultRecord[] {
    if (!rows.length) return [];
    const hostId = this.deps.hostId();
    const projectNames = new Map(this.deps.projects().map(p => [p.id, p.name]));
    const maxSeqByMandate = new Map<string, number>();
    for (const r of rows) {
      const mid = String(r.mandate_id);
      const seq = Number(r.result_seq);
      if (seq > (maxSeqByMandate.get(mid) ?? 0)) maxSeqByMandate.set(mid, seq);
    }
    const resultIds = rows.map(r => String(r.id));
    const placeholders = resultIds.map(() => '?').join(',');
    const fbRows = this.db.prepare(`SELECT f.*
      FROM steward_result_feedback f
      JOIN steward_access r ON r.project_id = f.project_id AND r.purpose = 'read' AND r.generation = f.read_generation
      JOIN steward_access mg ON mg.project_id = f.project_id AND mg.purpose = 'manage' AND mg.generation = f.manage_generation
      WHERE f.host_id = ? AND f.result_id IN (${placeholders}) AND r.canonical_dir = mg.canonical_dir
      ORDER BY f.created_at DESC, f.id DESC`).all(hostId, ...resultIds) as Array<Record<string, unknown>>;
    const fbByResult = new Map<string, StewardResultFeedbackRecord[]>();
    for (const f of fbRows) {
      const rec = this.mapFeedbackRow(f);
      let list = fbByResult.get(rec.resultId);
      if (!list) { list = []; fbByResult.set(rec.resultId, list); }
      list.push(rec);
    }

    return rows.map(raw => {
      const id = String(raw.id);
      const mandateId = String(raw.mandate_id);
      const projectId = String(raw.project_id);
      const seq = Number(raw.result_seq);
      const feedbacks = fbByResult.get(id) ?? [];
      const kept = feedbacks.find(f => f.action === 'keep');
      const storedRefs = JSON.parse(String(raw.preview_refs_json || '[]')) as StoredPreviewRef[];
      return {
        id,
        hostId: String(raw.host_id),
        mandateId,
        projectId,
        projectName: projectNames.get(projectId) ?? projectId,
        workItemId: String(raw.work_item_id),
        stageId: String(raw.stage_id),
        attempt: Number(raw.attempt),
        roundNumber: Number(raw.round_number),
        mandateEpoch: Number(raw.mandate_epoch),
        mandateRevision: Number(raw.mandate_revision),
        resultSeq: seq,
        kind: raw.kind as StewardResultKind,
        title: String(raw.title),
        summary: String(raw.summary),
        artifactVersion: String(raw.artifact_version),
        workspaceTree: String(raw.workspace_tree),
        ignoredNotice: String(raw.ignored_notice ?? ''),
        ...(typeof raw.base_result_id === 'string' && raw.base_result_id ? { baseResultId: raw.base_result_id } : {}),
        ...(typeof raw.base_artifact_version === 'string' && raw.base_artifact_version ? { baseArtifactVersion: raw.base_artifact_version } : {}),
        ...(typeof raw.kept_against_result_id === 'string' && raw.kept_against_result_id ? { keptAgainstResultId: raw.kept_against_result_id } : {}),
        isLatest: seq === maxSeqByMandate.get(mandateId),
        ...(kept ? { keptByFeedbackId: kept.id } : {}),
        items: JSON.parse(String(raw.items_json || '[]')) as StewardResultItemInput[],
        changes: JSON.parse(String(raw.changes_json || '[]')) as StewardResultChange[],
        regressions: JSON.parse(String(raw.regressions_json || '[]')) as StewardResultRegression[],
        previewRefs: this.toPublicPreviewRefs(storedRefs),
        feedbacks,
        createdAt: String(raw.created_at),
      };
    });
  }

  /** 列出当前主机且当前双代次授权有效的全部成果版本（可按 mandateId 过滤）。 */
  list(mandateId?: string): { hostId: string; items: StewardResultRecord[] } {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    if (!this.deps.preferences.read().enabled) return { hostId, items: [] };
    const sql = `SELECT sr.*
      FROM steward_results sr
      JOIN steward_access r ON r.project_id = sr.project_id AND r.purpose = 'read' AND r.generation = sr.read_generation
      JOIN steward_access mg ON mg.project_id = sr.project_id AND mg.purpose = 'manage' AND mg.generation = sr.manage_generation
      JOIN steward_mandates m ON m.id = sr.mandate_id AND m.state <> 'released'
      WHERE sr.host_id = ? AND r.canonical_dir = mg.canonical_dir${mandateId ? ' AND sr.mandate_id = ?' : ''}
      ORDER BY sr.created_at DESC, sr.result_seq DESC LIMIT 100`;
    const rows = (mandateId
      ? this.db.prepare(sql).all(hostId, mandateId)
      : this.db.prepare(sql).all(hostId)) as Array<Record<string, unknown>>;
    return { hostId, items: this.hydrateResults(rows) };
  }

  get(resultId: string): StewardResultRecord {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    if (!this.deps.preferences.read().enabled) throw new StewardError(409, '管家当前已停用');
    const row = this.db.prepare(`SELECT sr.*
      FROM steward_results sr
      JOIN steward_access r ON r.project_id = sr.project_id AND r.purpose = 'read' AND r.generation = sr.read_generation
      JOIN steward_access mg ON mg.project_id = sr.project_id AND mg.purpose = 'manage' AND mg.generation = sr.manage_generation
      JOIN steward_mandates m ON m.id = sr.mandate_id AND m.state <> 'released'
      WHERE sr.id = ? AND sr.host_id = ? AND r.canonical_dir = mg.canonical_dir`).get(resultId, hostId) as Record<string, unknown> | undefined;
    if (!row) throw new StewardError(404, '成果版本不存在或项目授权已变更');
    // 为保证 isLatest 准确，取同 mandate 的最大 result_seq
    const maxSeq = Number((this.db.prepare('SELECT MAX(result_seq) AS s FROM steward_results WHERE mandate_id = ? AND host_id = ?')
      .get(String(row.mandate_id), hostId) as { s?: number } | undefined)?.s ?? 0);
    const [rec] = this.hydrateResults([row]);
    return { ...rec!, isLatest: rec!.resultSeq === maxSeq };
  }

  /** 登记一版新的样例或最终交付：服务端实采 artifactVersion，强校验唯一 anchorId 与同域 baseResultId，确定性重算局部变化与意外回归。 */
  async publish(mandateId: string, raw: unknown, runtimePort?: number): Promise<StewardResultRecord> {
    const parsed = StewardResultPublishSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查成果版本参数');
    const p = parsed.data;
    const auth = this.resolveMandateAuth(mandateId);
    if (auth.mandate.state === 'released') throw new StewardError(409, '该托管事项已收回，不能登记新成果');

    // 校验唯一 anchorId
    const anchorSet = new Set<string>();
    for (const item of p.items) {
      if (anchorSet.has(item.anchorId)) throw new StewardError(400, `条目锚点重复：${item.anchorId}`);
      anchorSet.add(item.anchorId);
    }

    const workItem = this.deps.store.getWorkItem(auth.mandate.workItemId);
    const stage = this.deps.store.getStageTask(auth.mandate.stageId);
    if (!workItem || !stage) throw new StewardError(404, '关联原会话不存在');
    const snap = this.deps.executor.sessionSnapshotForRuntime(stage);
    const roundNumber = snap.rounds.at(-1)?.number ?? 1;
    const worktree = this.worktreeFor(workItem, stage, auth.project);

    // 校验并采集受控预览引用哈希（拒绝越界、软链、敏感凭据、核心/1420端口与非回环 URL）
    const previewRefs: StoredPreviewRef[] = [];
    const previewHashes: Record<string, string> = {};
    const seenRefIds = new Set<string>();
    const excludedPorts = new Set<number>(this.excludedPorts());
    if (runtimePort && Number.isInteger(runtimePort) && runtimePort > 0) excludedPorts.add(runtimePort);
    for (const ref of p.previewRefs ?? []) {
      if (seenRefIds.has(ref.refId)) throw new StewardError(400, `预览引用标识重复：${ref.refId}`);
      seenRefIds.add(ref.refId);
      if (ref.kind === 'local_url') {
        if (!ref.url) throw new StewardError(400, `本地服务预览 ${ref.refId} 缺少 url`);
        const safeUrl = validatePreviewUrl(ref.url, excludedPorts);
        previewRefs.push({ refId: ref.refId, kind: 'local_url', label: redactText(ref.label), url: safeUrl, available: true });
      } else {
        if (!ref.relPath) throw new StewardError(400, `文件预览 ${ref.refId} 缺少相对路径 relPath`);
        // 先校验路径安全性（禁止越界/敏感文件）；若图片缺失允许诚实标为 available:false 而非伪装正常
        const rel = normalizeRelPath(ref.relPath);
        try {
          const loaded = readControlledPreviewFile(worktree, rel, ref.kind);
          previewHashes[ref.refId] = loaded.sha256;
          previewRefs.push({
            refId: ref.refId,
            kind: ref.kind,
            label: redactText(ref.label),
            relPath: loaded.relPath,
            sha256: loaded.sha256,
            available: true,
          });
        } catch (err) {
          if (err instanceof StewardError && err.status === 404 && ref.kind === 'image') {
            previewHashes[ref.refId] = 'missing';
            previewRefs.push({
              refId: ref.refId,
              kind: 'image',
              label: redactText(ref.label),
              relPath: rel,
              available: false,
              reason: '预览图片文件缺失，请确认生成产物是否完整',
            });
          } else {
            throw err;
          }
        }
      }
    }

    const ws = await this.captureWorkspace(worktree, previewHashes);
    if (p.expectedArtifactVersion && p.expectedArtifactVersion !== ws.artifactVersion) {
      throw new StewardError(409, '工作区成果版本已变化，请基于最新文件重新登记成果');
    }

    // 二次校验授权与托管状态（await 后防 TOCTOU）
    const freshAuth = this.resolveMandateAuth(mandateId);
    if (freshAuth.mandate.state === 'released') throw new StewardError(409, '该托管事项已收回，取消成果登记');
    if (freshAuth.readGen !== auth.readGen || freshAuth.manageGen !== auth.manageGen) {
      throw new StewardError(409, '项目授权代次已变化，请重试');
    }

    const hostId = this.deps.hostId();
    const cleanedItems: StewardResultItemInput[] = p.items.map(i => ({
      anchorId: i.anchorId,
      title: redactText(i.title),
      ...(i.subtitle !== undefined ? { subtitle: redactText(i.subtitle) } : {}),
      ...(i.statusLabel !== undefined ? { statusLabel: redactText(i.statusLabel) } : {}),
      ...(i.attributes ? { attributes: Object.fromEntries(Object.entries(i.attributes).map(([k, v]) => [k, redactText(v)])) } : {}),
    }));

    const id = randomUUID();
    const at = nowIso(this.now());

    this.deps.store.runInTransaction(() => {
      // 校验 baseResultId 必属同一 host_id / mandate_id / project_id / 双代次
      let baseRow: Record<string, unknown> | undefined;
      if (p.baseResultId) {
        baseRow = this.db.prepare(`SELECT * FROM steward_results
          WHERE id = ? AND host_id = ? AND mandate_id = ? AND project_id = ? AND read_generation = ? AND manage_generation = ?`)
          .get(p.baseResultId, hostId, mandateId, freshAuth.mandate.projectId, freshAuth.readGen, freshAuth.manageGen) as Record<string, unknown> | undefined;
        if (!baseRow) throw new StewardError(400, '指定的基准版本不存在或不属于同一托管事项/当前授权代次');
      } else {
        baseRow = this.db.prepare(`SELECT * FROM steward_results
          WHERE host_id = ? AND mandate_id = ? AND project_id = ? AND read_generation = ? AND manage_generation = ?
          ORDER BY result_seq DESC LIMIT 1`)
          .get(hostId, mandateId, freshAuth.mandate.projectId, freshAuth.readGen, freshAuth.manageGen) as Record<string, unknown> | undefined;
      }

      // 查找最近一次用户「保留这版」基线，确保连续修改不漏报对已保留版本的回归
      const lastKeptRow = this.db.prepare(`SELECT sr.*
        FROM steward_results sr
        JOIN steward_result_feedback fb ON fb.result_id = sr.id AND fb.action = 'keep'
        WHERE sr.host_id = ? AND sr.mandate_id = ? AND sr.project_id = ? AND sr.read_generation = ? AND sr.manage_generation = ?
        ORDER BY sr.result_seq DESC LIMIT 1`)
        .get(hostId, mandateId, freshAuth.mandate.projectId, freshAuth.readGen, freshAuth.manageGen) as Record<string, unknown> | undefined;

      // 仅使用调用方显式指定的目标字段/anchor.field，绝不自动把整条 anchorId 并入豁免列表（防吞掉同条目被改坏的保留属性）
      const intended = new Set<string>(p.intendedTargets ?? []);

      const baseItems = baseRow ? (JSON.parse(String(baseRow.items_json || '[]')) as StewardResultItemInput[]) : [];
      const lastKeptItems = lastKeptRow ? (JSON.parse(String(lastKeptRow.items_json || '[]')) as StewardResultItemInput[]) : [];

      const changes = baseRow ? diffItems(baseItems, cleanedItems) : [];
      const regressions = computeRegressions({
        nextItems: cleanedItems,
        ...(baseRow ? { base: { id: String(baseRow.id), seq: Number(baseRow.result_seq), items: baseItems } } : {}),
        ...(lastKeptRow ? { lastKept: { id: String(lastKeptRow.id), seq: Number(lastKeptRow.result_seq), items: lastKeptItems } } : {}),
        intendedTargets: intended,
      });

      const nextSeq = Number((this.db.prepare('SELECT COALESCE(MAX(result_seq), 0) AS s FROM steward_results WHERE mandate_id = ?')
        .get(mandateId) as { s: number }).s) + 1;

      this.db.prepare(`INSERT INTO steward_results (
        id, host_id, mandate_id, project_id, read_generation, manage_generation,
        work_item_id, stage_id, attempt, round_number, mandate_epoch, mandate_revision,
        result_seq, kind, title, summary, artifact_version, workspace_tree, snapshot_ref,
        artifact_hashes_json, ignored_notice, base_result_id, base_artifact_version,
        kept_against_result_id, items_json, changes_json, regressions_json, preview_refs_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id, hostId, mandateId, freshAuth.mandate.projectId, freshAuth.readGen, freshAuth.manageGen,
          freshAuth.mandate.workItemId, freshAuth.mandate.stageId, stage.attempts, roundNumber,
          freshAuth.mandate.epoch, freshAuth.mandate.revision,
          nextSeq, p.kind, redactText(p.title), redactText(p.summary),
          ws.artifactVersion, ws.workspaceTree, ws.snapshotRef ?? null,
          JSON.stringify(previewHashes), ws.ignoredNotice,
          baseRow ? String(baseRow.id) : null, baseRow ? String(baseRow.artifact_version) : null,
          lastKeptRow ? String(lastKeptRow.id) : null,
          JSON.stringify(cleanedItems), JSON.stringify(changes), JSON.stringify(regressions),
          JSON.stringify(previewRefs), at,
        );
      this.deps.store.recordStewardChanged('results');
      this.deps.store.recordCompanionResultUpdated({
        hostId,
        resultId: id,
        projectId: freshAuth.mandate.projectId,
        workItemId: freshAuth.mandate.workItemId,
        artifactVersion: ws.artifactVersion,
        resultSeq: nextSeq,
        action: 'published',
      });
    });

    return this.get(id);
  }

  /** 受控只读预览引用端点：按 SHA-256 核对未变、拒绝软链与敏感路径、二次核验本地 URL 端口、绝不暴露本机绝对路径或回落到其他版本。 */
  readPreviewRef(resultId: string, refId: string, runtimePort?: number): StewardResultPreviewRefContent {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    if (!this.deps.preferences.read().enabled) throw new StewardError(409, '管家当前已停用');
    const row = this.db.prepare(`SELECT sr.*
      FROM steward_results sr
      JOIN steward_access r ON r.project_id = sr.project_id AND r.purpose = 'read' AND r.generation = sr.read_generation
      JOIN steward_access mg ON mg.project_id = sr.project_id AND mg.purpose = 'manage' AND mg.generation = sr.manage_generation
      JOIN steward_mandates m ON m.id = sr.mandate_id AND m.state <> 'released'
      WHERE sr.id = ? AND sr.host_id = ? AND r.canonical_dir = mg.canonical_dir`).get(resultId, hostId) as Record<string, unknown> | undefined;
    if (!row) throw new StewardError(404, '成果版本不存在或项目授权已变更');

    const storedRefs = JSON.parse(String(row.preview_refs_json || '[]')) as StoredPreviewRef[];
    const ref = storedRefs.find(r => r.refId === refId);
    if (!ref) throw new StewardError(404, '预览引用不存在');
    const sandboxNotice = ref.kind === 'static_html'
      ? '静态沙箱预览（已禁用脚本与外链，绝不插入驾驶舱主界面）'
      : ref.kind === 'image'
        ? '受控只读图片快照（按发布时 SHA-256 核验）'
        : '受控本机服务地址（仅限本机点击在独立预览窗打开）';

    if (ref.kind === 'local_url') {
      const excluded = new Set<number>(this.excludedPorts());
      if (runtimePort && Number.isInteger(runtimePort) && runtimePort > 0) excluded.add(runtimePort);
      let safeUrl: string | undefined;
      let reason = '本地服务地址不可用';
      if (ref.available && ref.url) {
        try {
          safeUrl = validatePreviewUrl(ref.url, excluded);
        } catch (err) {
          reason = err instanceof StewardError ? err.message : '预览地址当前不可用';
        }
      }
      return {
        refId: ref.refId,
        resultId,
        kind: 'local_url',
        label: ref.label,
        artifactVersion: String(row.artifact_version),
        available: Boolean(safeUrl),
        ...(safeUrl ? { url: safeUrl } : { reason }),
        sandboxNotice,
      };
    }

    if (!ref.available || !ref.relPath || !ref.sha256) {
      return {
        refId: ref.refId,
        resultId,
        kind: ref.kind,
        label: ref.label,
        artifactVersion: String(row.artifact_version),
        available: false,
        reason: ref.reason ?? '该版预览文件缺失',
        sandboxNotice,
      };
    }

    const project = this.deps.projects().find(p => p.id === String(row.project_id));
    const item = this.deps.store.getWorkItem(String(row.work_item_id));
    const stage = this.deps.store.getStageTask(String(row.stage_id));
    if (!project || !item || !stage) {
      return {
        refId: ref.refId,
        resultId,
        kind: ref.kind,
        label: ref.label,
        artifactVersion: String(row.artifact_version),
        available: false,
        reason: '原会话或工作区不可用',
        sandboxNotice,
      };
    }
    const worktree = this.worktreeFor(item, stage, project);
    if (!existsSync(worktree)) {
      return {
        refId: ref.refId,
        resultId,
        kind: ref.kind,
        label: ref.label,
        artifactVersion: String(row.artifact_version),
        available: false,
        reason: '会话工作区已卸载，无法读取该版预览文件',
        sandboxNotice,
      };
    }
    try {
      const loaded = readControlledPreviewFile(worktree, ref.relPath, ref.kind);
      if (loaded.sha256 !== ref.sha256) {
        return {
          refId: ref.refId,
          resultId,
          kind: ref.kind,
          label: ref.label,
          artifactVersion: String(row.artifact_version),
          available: false,
          reason: '磁盘文件已发生变化，与该成果版本不一致（拒绝以新文件冒充旧版）',
          sandboxNotice,
        };
      }
      return {
        refId: ref.refId,
        resultId,
        kind: ref.kind,
        label: ref.label,
        artifactVersion: String(row.artifact_version),
        available: true,
        mimeType: loaded.mimeType,
        content: ref.kind === 'static_html' ? loaded.bytes.toString('utf8') : loaded.bytes.toString('base64'),
        sandboxNotice,
      };
    } catch (err) {
      return {
        refId: ref.refId,
        resultId,
        kind: ref.kind,
        label: ref.label,
        artifactVersion: String(row.artifact_version),
        available: false,
        reason: err instanceof StewardError ? err.message : '预览文件当前不可读取',
        sandboxNotice,
      };
    }
  }

  /** 对指定成果版本提交「提修改意见」或「保留这版」：严格校验最新版本、实时工作区未漂移、并发互斥与控制围栏。 */
  async submitFeedback(resultId: string, raw: unknown): Promise<StewardResultFeedbackResponse> {
    const parsed = StewardResultFeedbackSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查反馈参数');
    const p = parsed.data;
    const hostId = this.deps.hostId();
    if (p.hostId && p.hostId !== hostId) {
      throw new StewardError(409, '主机标识已变化，反馈未提交，原草稿已保留');
    }
    if (p.action === 'revise' && (!p.feedbackText || !p.feedbackText.trim())) {
      throw new StewardError(400, '提交修改意见时请填写具体意见内容');
    }
    if (p.feedbackText && hasInvisibleFormatChars(p.feedbackText)) {
      throw new StewardError(400, '反馈内容包含不可见控制字符，请清理后再提交');
    }

    // 先查授权与目标成果行（强制 host_id + 双代次 + canonical_dir）
    this.deps.preferences.reconcile();
    if (!this.deps.preferences.read().enabled) throw new StewardError(409, '管家当前已停用');
    const row = this.db.prepare(`SELECT sr.*
      FROM steward_results sr
      JOIN steward_access r ON r.project_id = sr.project_id AND r.purpose = 'read' AND r.generation = sr.read_generation
      JOIN steward_access mg ON mg.project_id = sr.project_id AND mg.purpose = 'manage' AND mg.generation = sr.manage_generation
      WHERE sr.id = ? AND sr.host_id = ? AND r.canonical_dir = mg.canonical_dir`).get(resultId, hostId) as Record<string, unknown> | undefined;
    if (!row) throw new StewardError(404, '成果版本不存在或项目授权已变更');

    const mandateId = String(row.mandate_id);
    const projectId = String(row.project_id);
    const readGen = Number(row.read_generation);
    const manageGen = Number(row.manage_generation);
    const stageId = String(row.stage_id);
    const items = JSON.parse(String(row.items_json || '[]')) as StewardResultItemInput[];
    const anchorItem = p.anchorId ? items.find(i => i.anchorId === p.anchorId) : undefined;
    if (p.anchorId && !anchorItem) {
      throw new StewardError(400, `指定的定位锚点 ${p.anchorId} 不在该成果版本中`);
    }
    const anchorLabel = p.anchorLabel?.trim() || anchorItem?.title || '';

    const requestPayload = JSON.stringify({
      resultId,
      action: p.action,
      epoch: p.epoch,
      mandateRevision: p.mandateRevision,
      expectedArtifactVersion: p.expectedArtifactVersion,
      anchorId: p.anchorId ?? null,
      anchorLabel,
      feedbackText: p.feedbackText ?? '',
    });

    // 同作用域 requestId 幂等重放（严格核对 host_id + 双代次，防跨授权探测）
    const existingReq = this.db.prepare(`SELECT * FROM steward_result_feedback
      WHERE request_id = ? AND host_id = ? AND project_id = ? AND read_generation = ? AND manage_generation = ?`)
      .get(p.requestId, hostId, projectId, readGen, manageGen) as Record<string, unknown> | undefined;
    if (existingReq) {
      if (String(existingReq.request_json) !== requestPayload) {
        throw new StewardError(409, '重复的请求编号对应不同反馈内容，请刷新后重试');
      }
      return {
        ok: existingReq.delivery_status !== 'blocked' && existingReq.delivery_status !== 'failed' && existingReq.delivery_status !== 'cancelled',
        replayed: true,
        acknowledged: false,
        record: this.mapFeedbackRow(existingReq),
        result: this.get(resultId),
      };
    }
    if (this.db.prepare('SELECT 1 FROM steward_result_feedback WHERE request_id = ? LIMIT 1').get(p.requestId)) {
      throw new StewardError(409, '该请求编号已被其他项目或历史授权使用，请使用新的请求编号');
    }

    // 全部 keep 与 revise 均在 stageId 独占锁内串行，杜绝并发互斥漏洞与 TOCTOU
    return this.deps.withStageInputLock(stageId, async () => {
      // 锁内再次检查同 requestId（并发同键）
      const recheckReq = this.db.prepare(`SELECT * FROM steward_result_feedback
        WHERE request_id = ? AND host_id = ? AND project_id = ? AND read_generation = ? AND manage_generation = ?`)
        .get(p.requestId, hostId, projectId, readGen, manageGen) as Record<string, unknown> | undefined;
      if (recheckReq) {
        if (String(recheckReq.request_json) !== requestPayload) {
          throw new StewardError(409, '重复的请求编号对应不同反馈内容，请刷新后重试');
        }
        return {
          ok: recheckReq.delivery_status !== 'blocked' && recheckReq.delivery_status !== 'failed' && recheckReq.delivery_status !== 'cancelled',
          replayed: true,
          acknowledged: false,
          record: this.mapFeedbackRow(recheckReq),
          result: this.get(resultId),
        };
      }

      const auth = this.resolveMandateAuth(mandateId);
      if (auth.readGen !== readGen || auth.manageGen !== manageGen) {
        throw new StewardError(409, '项目授权代次已变化，反馈未提交');
      }
      if (auth.mandate.state !== 'tracking') {
        throw new StewardError(409, auth.mandate.state === 'paused' ? '该托管事项已暂停，请先恢复或到原会话处理' : '该托管事项已收回，请到原会话处理');
      }
      if (auth.mandate.epoch !== p.epoch || auth.mandate.revision !== p.mandateRevision) {
        throw new StewardError(409, '托管约定或控制代次已变化，请刷新后再提交反馈');
      }

      if (!p.requestId.startsWith('cmp:')) {
        const otherEnd = this.db.prepare(`SELECT actor FROM steward_companion_decisions
          WHERE result_id = ? AND artifact_version = ? AND status = 'applied' LIMIT 1`)
          .get(resultId, String(row.artifact_version)) as { actor?: string } | undefined;
        if (otherEnd?.actor) {
          throw new StewardError(409, `该成果版本已由其他端（${otherEnd.actor}）处理，当前操作已失效`);
        }
      }

      // 校验必须是最新的 result_seq（旧版绝不可确认新版或静默改投！）
      const latestRow = this.db.prepare(`SELECT id, result_seq FROM steward_results
        WHERE host_id = ? AND mandate_id = ? AND read_generation = ? AND manage_generation = ?
        ORDER BY result_seq DESC LIMIT 1`).get(hostId, mandateId, readGen, manageGen) as { id: string; result_seq: number } | undefined;
      if (!latestRow || latestRow.id !== resultId) {
        throw new StewardError(409, `已有更新的第 ${latestRow?.result_seq ?? '?'} 版成果，旧版不可确认或改投，原草稿已保留`);
      }

      const item = this.deps.store.getWorkItem(auth.mandate.workItemId);
      const stage = this.deps.store.getStageTask(stageId);
      if (!item || !stage || item.archivedAt || item.stoppedAt) {
        throw new StewardError(409, '原会话已归档或已停止，请到原会话查看');
      }
      if (stage.attempts !== Number(row.attempt)) {
        throw new StewardError(409, '原会话已开始新的尝试，旧成果版本已过期');
      }
      const snap = this.deps.executor.sessionSnapshotForRuntime(stage);
      const liveRound = snap.rounds.at(-1)?.number ?? 1;
      if (liveRound !== Number(row.round_number)) {
        throw new StewardError(409, '原会话已产生新一轮结果，请刷新最新成果后再操作');
      }

      // 重采工作区实时树与预览文件哈希，拦截未登记的磁盘漂移！
      const worktree = this.worktreeFor(item, stage, auth.project);
      const storedRefs = JSON.parse(String(row.preview_refs_json || '[]')) as StoredPreviewRef[];
      const livePreviewHashes: Record<string, string> = {};
      for (const ref of storedRefs) {
        if (ref.kind === 'local_url') continue;
        if (!ref.relPath) continue;
        try {
          livePreviewHashes[ref.refId] = readControlledPreviewFile(worktree, ref.relPath, ref.kind).sha256;
        } catch {
          livePreviewHashes[ref.refId] = 'missing';
        }
      }
      const liveWs = await this.captureWorkspace(worktree, livePreviewHashes);
      if (liveWs.artifactVersion !== String(row.artifact_version) || p.expectedArtifactVersion !== String(row.artifact_version)) {
        throw new StewardError(409, '当前工作区代码或产物已相对该成果版本发生变化，原草稿已保留，请刷新后再确认');
      }

      // ==================== 分支 A：保留这版（只锁定当前样例，绝不扩权、绝不代验） ====================
      if (p.action === 'keep') {
        const fbId = randomUUID();
        const actionKey = `steward:result-keep:${mandateId}:${resultId}:${fbId.slice(0, 8)}`;
        const at = nowIso(this.now());
        this.deps.store.runInTransaction(() => {
          // 锁内再次确认仍为最新且无在途 revise
          const latestAgain = this.db.prepare(`SELECT id FROM steward_results
            WHERE host_id = ? AND mandate_id = ? AND read_generation = ? AND manage_generation = ?
            ORDER BY result_seq DESC LIMIT 1`).get(hostId, mandateId, readGen, manageGen) as { id: string } | undefined;
          if (!latestAgain || latestAgain.id !== resultId) {
            throw new StewardError(409, '成果版本刚刚更新，请核对最新版后再决定是否保留');
          }
          const activeRevise = this.db.prepare(`SELECT 1 FROM steward_result_feedback
            WHERE result_id = ? AND action = 'revise' AND delivery_status IN ('pending', 'sent') LIMIT 1`).get(resultId);
          if (activeRevise) {
            throw new StewardError(409, '当前版本已有正在执行的修改意见，不能同时标记为保留这版');
          }
          const existingKeep = this.db.prepare(`SELECT 1 FROM steward_result_feedback
            WHERE result_id = ? AND action = 'keep' LIMIT 1`).get(resultId);
          if (existingKeep) {
            throw new StewardError(409, '当前成果版本已经标记为保留，无需重复确认');
          }
          this.db.prepare(`INSERT INTO steward_result_feedback (
            id, host_id, mandate_id, project_id, read_generation, manage_generation,
            work_item_id, stage_id, attempt, round_number, mandate_epoch, mandate_revision,
            result_id, result_seq, artifact_version, base_result_id, base_artifact_version,
            anchor_id, anchor_label, action, feedback_text, request_id, action_key, client_message_id,
            delivery_status, slot_source, queue_item_id, input_seq, request_json, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'keep', ?, ?, ?, NULL, 'not_applicable', NULL, NULL, NULL, ?, '', ?, ?)`)
            .run(
              fbId, hostId, mandateId, projectId, readGen, manageGen,
              item.id, stageId, stage.attempts, liveRound, auth.mandate.epoch, auth.mandate.revision,
              resultId, Number(row.result_seq), String(row.artifact_version),
              typeof row.base_result_id === 'string' && row.base_result_id ? row.base_result_id : null,
              typeof row.base_artifact_version === 'string' && row.base_artifact_version ? row.base_artifact_version : null,
              p.anchorId ?? null, anchorLabel, p.feedbackText?.trim() ?? '',
              p.requestId, actionKey, requestPayload, at, at,
            );
          this.deps.store.recordStewardChanged('results');
          if (!p.requestId.startsWith('cmp:')) {
            this.deps.store.recordCompanionResultUpdated({
              hostId,
              resultId,
              projectId,
              workItemId: item.id,
              artifactVersion: String(row.artifact_version),
              resultSeq: Number(row.result_seq),
              action: 'decided',
              resolvedByScope: 'local_admin',
            });
          }
        });
        const saved = this.db.prepare('SELECT * FROM steward_result_feedback WHERE id = ?').get(fbId) as Record<string, unknown>;
        return {
          ok: true,
          acknowledged: true,
          record: this.mapFeedbackRow(saved),
          result: this.get(resultId),
        };
      }

      // ==================== 分支 B：提修改意见（全量控制围栏 + 同步复检，只回对应单项目会话，不消耗自动返工额度） ====================
      const assertSafeReviseGuards = (curItem: WorkItem | undefined, curStage: StageTask | undefined) => {
        if (!curItem || !curStage || curItem.archivedAt || curItem.stoppedAt) {
          throw new StewardError(409, '原会话已归档或已停止，请到原会话查看');
        }
        if (this.deps.userBusy(curItem.id)) {
          throw new StewardError(409, '你正在操作原会话，反馈暂未投递，原草稿已保留');
        }
        if (this.deps.executor.isParked(curStage)) {
          throw new StewardError(409, '原会话当前已休眠，为避免丢回执请先在原会话唤醒后再投递修改意见');
        }
        if (curStage.status !== 'claimed' || curStage.attempts !== stage.attempts) {
          throw new StewardError(409, '原会话当前未处于可接收输入状态，请到原会话查看');
        }
        if (this.deps.executor.isSessionLeaving?.(curStage) || this.deps.executor.hasExternalProcessForStage?.(curStage)) {
          throw new StewardError(409, '原会话正在交接或已交由外部终端控制，不能插入成果修改意见');
        }
        const openAcc = this.db.prepare("SELECT 1 FROM steward_acceptances WHERE mandate_id = ? AND outcome IN ('pending', 'accepted') LIMIT 1").get(mandateId);
        if (openAcc) {
          throw new StewardError(409, '该托管事项正在验收结案中，不能同时插入修改意见');
        }
        const curSnap = this.deps.executor.sessionSnapshotForRuntime(curStage, { retain: false });
        if (curSnap.state === 'accepted') throw new StewardError(409, '原会话已验收结案，请通过新任务跟进');
        if (curSnap.state === 'running' || curSnap.pendingInputs.length > 0 || curSnap.systemEvents?.some(e => e.status === 'running')) {
          throw new StewardError(409, '原会话仍在执行上一轮任务，请等待本轮结束后再发送修改意见');
        }
        if (curSnap.state === 'question' || curSnap.approvals.some(a => a.status === 'pending')) {
          throw new StewardError(409, '原会话存在待你处理的提问或权限审批，请先处理后再发修改意见');
        }
        if (curSnap.goal && curSnap.goal.status !== 'complete') {
          throw new StewardError(409, '原会话处于目标模式运行或受阻状态，不绕过目标模式插入修改意见');
        }
        const fqState = this.followUpQueue.getState(stageId);
        if (this.followUpQueue.hasActiveItems(stageId) || fqState?.pausedReason || fqState?.redirectQueueId) {
          throw new StewardError(409, '原会话存在待发用户输入队列，不绕过用户输入插入反馈');
        }
        if (this.deps.store.listActiveDelegations(curItem.id).length > 0) {
          throw new StewardError(409, '原会话仍有活跃协作子任务运行中，请等待子任务完成后再发送反馈');
        }
        if (this.deps.coordinator?.buildCollaborationSummary(curItem.id)?.pendingApprovals?.length) {
          throw new StewardError(409, '原会话存在待审批的协作子任务，请先处理后再发送反馈');
        }
        const curChain = this.deps.store.getLatestDelegationChain(curItem.id);
        if (curChain && this.deps.store.getCollaborationLifecycle(curChain.chainId)?.phase === 'awaiting_plan_approval') {
          throw new StewardError(409, '原会话正在等待执行方案审批，请先处理审批');
        }
      };

      assertSafeReviseGuards(item, stage);

      const fbId = randomUUID();
      const actionKey = `steward:result-feedback:${mandateId}:${resultId}:${fbId.slice(0, 8)}`;
      // 强制使用服务端命名空间隔离的 deliveryKey，杜绝与普通消息/自动返工撞键！
      const deliveryKey = actionKey;
      const slot = this.deps.intakeQueue.acquireContinuationSlot({
        workItemId: item.id,
        mandateId,
        projectId,
        stageId,
        attempt: stage.attempts,
        actionKey,
        epoch: auth.mandate.epoch,
        revision: auth.mandate.revision,
        ownerKind: 'result_feedback',
        holdSending: true,
      });
      if (!slot.ok) {
        throw new StewardError(409, slot.reason);
      }

      this.inFlightActionKeys.add(actionKey);
      const at = nowIso(this.now());
      const feedbackText = p.feedbackText!.trim();
      const promptText = [
        `【成果修改意见｜${auth.project.name} · 第 ${Number(row.result_seq)} 版（${String(row.kind) === 'sample' ? '样例' : '交付'}，版本 ${String(row.artifact_version).slice(0, 8)}）】`,
        anchorLabel ? `目标位置：${anchorLabel}${p.anchorId ? `（${p.anchorId}）` : ''}` : '目标位置：当前版本整体',
        `用户意见：${feedbackText}`,
        '约束：仅围绕上述指定位置与意见局部调整，保持本版已认可的其他部分不变，不要改动无关文件或页面。',
      ].join('\n');

      let preRecorded = false;
      try {
        this.deps.store.runInTransaction(() => {
          const dupPending = this.db.prepare(`SELECT 1 FROM steward_result_feedback
            WHERE work_item_id = ? AND delivery_status = 'pending' LIMIT 1`).get(item.id);
          if (dupPending) throw new StewardError(409, '该会话已有在途成果修改意见，请稍候');
          this.db.prepare(`INSERT INTO steward_actions (action_key, mandate_id, epoch, revision, attempt, state)
            VALUES (?, ?, ?, ?, ?, 'pending')`).run(actionKey, mandateId, auth.mandate.epoch, auth.mandate.revision, stage.attempts);
          this.db.prepare(`INSERT INTO steward_result_feedback (
            id, host_id, mandate_id, project_id, read_generation, manage_generation,
            work_item_id, stage_id, attempt, round_number, mandate_epoch, mandate_revision,
            result_id, result_seq, artifact_version, base_result_id, base_artifact_version,
            anchor_id, anchor_label, action, feedback_text, request_id, action_key, client_message_id,
            delivery_status, slot_source, queue_item_id, input_seq, request_json, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'revise', ?, ?, ?, ?, 'pending', ?, ?, NULL, ?, '', ?, ?)`)
            .run(
              fbId, hostId, mandateId, projectId, readGen, manageGen,
              item.id, stageId, stage.attempts, liveRound, auth.mandate.epoch, auth.mandate.revision,
              resultId, Number(row.result_seq), String(row.artifact_version),
              typeof row.base_result_id === 'string' && row.base_result_id ? row.base_result_id : null,
              typeof row.base_artifact_version === 'string' && row.base_artifact_version ? row.base_artifact_version : null,
              p.anchorId ?? null, anchorLabel, feedbackText,
              p.requestId, actionKey, deliveryKey,
              slot.source, slot.queueItemId ?? null, requestPayload, at, at,
            );
          preRecorded = true;
        });

        const assertBeforeWrite = () => {
          this.deps.preferences.reconcile();
          if (!this.deps.preferences.read().enabled) throw new StewardError(409, '管家已停用，已中止发送修改意见');
          if (this.deps.intakeQueue.getSettings().paused) throw new StewardError(409, '值守队列已全局暂停，已中止发送修改意见');
          if (this.deps.preferences.generation(projectId, 'read') !== readGen
            || this.deps.preferences.generation(projectId, 'manage') !== manageGen) {
            throw new StewardError(409, '项目授权已变更，已中止发送修改意见');
          }
          const mRow = this.db.prepare('SELECT state, epoch, revision FROM steward_mandates WHERE id = ?').get(mandateId) as { state?: string; epoch?: number; revision?: number } | undefined;
          const fbRow = this.db.prepare('SELECT delivery_status FROM steward_result_feedback WHERE id = ?').get(fbId) as { delivery_status?: string } | undefined;
          const latestNow = this.db.prepare(`SELECT id FROM steward_results
            WHERE host_id = ? AND mandate_id = ? AND read_generation = ? AND manage_generation = ?
            ORDER BY result_seq DESC LIMIT 1`).get(hostId, mandateId, readGen, manageGen) as { id: string } | undefined;
          const curStage = this.deps.store.getStageTask(stageId);
          if (!mRow || mRow.state !== 'tracking' || mRow.epoch !== auth.mandate.epoch || mRow.revision !== auth.mandate.revision) {
            throw new StewardError(409, '发送前托管状态或约定代次已变化');
          }
          if (fbRow?.delivery_status !== 'pending') {
            throw new StewardError(409, '发送前反馈动作已被取消');
          }
          if (!latestNow || latestNow.id !== resultId) {
            throw new StewardError(409, '发送前已有更新版本成果到达');
          }
          const curItem = this.deps.store.getWorkItem(item.id);
          assertSafeReviseGuards(curItem, curStage);
          if (slot.source === 'queue_promoted') {
            if (!slot.queueItemId || !this.deps.intakeQueue.isQueueItemRunning(slot.queueItemId, item.id)) {
              throw new StewardError(409, '发送前队列执行占位已释放');
            }
          } else {
            const activated = this.deps.intakeQueue.activateContinuationSlot(item.id, actionKey);
            if (!activated) {
              throw new StewardError(409, '发送前续办占位已被撤销');
            }
          }
        };

        let inputSeq: number;
        try {
          inputSeq = await this.deps.executor.sendInput(
            stage,
            promptText,
            'steward',
            [],
            [],
            deliveryKey,
            undefined,
            deliveryKey,
            false,
            { midTurnSteer: false, assertBeforeWrite },
          );
        } catch (sendErr) {
          const written = this.deps.executor.findInputByDeliveryKeyForAttempt(stage.id, stage.attempts, deliveryKey);
          if (written) {
            inputSeq = written.seq;
          } else {
            throw sendErr;
          }
        }

        const sentAt = nowIso(this.now());
        this.deps.executor.recordClientInput?.(stage.id, deliveryKey, inputSeq);
        // 严禁伪造人工介入：intervention 明确为 undefined
        this.deps.store.recordStageInput(stage, inputSeq, promptText, 'steward', undefined);
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
          this.db.prepare("UPDATE steward_result_feedback SET delivery_status = 'sent', input_seq = ?, updated_at = ? WHERE id = ?")
            .run(inputSeq, sentAt, fbId);
          this.deps.store.recordStewardChanged('results');
          if (!p.requestId.startsWith('cmp:')) {
            this.deps.store.recordCompanionResultUpdated({
              hostId,
              resultId,
              projectId,
              workItemId: item.id,
              artifactVersion: String(row.artifact_version),
              resultSeq: Number(row.result_seq),
              action: 'decided',
              resolvedByScope: 'local_admin',
            });
          }
        });
        const saved = this.db.prepare('SELECT * FROM steward_result_feedback WHERE id = ?').get(fbId) as Record<string, unknown>;
        return {
          ok: true,
          acknowledged: true,
          record: this.mapFeedbackRow(saved),
          result: this.get(resultId),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '发送修改意见失败';
        if (preRecorded) {
          const failAt = nowIso(this.now());
          this.deps.store.runInTransaction(() => {
            this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
            this.db.prepare(`UPDATE steward_result_feedback SET delivery_status = 'cancelled', error = ?, updated_at = ?
              WHERE id = ? AND delivery_status = 'pending'`).run(msg, failAt, fbId);
            this.deps.store.recordStewardChanged('results');
          });
        }
        this.deps.intakeQueue.releaseContinuationSlot(item.id, {
          actionKey,
          rollbackQueueFromWaiting: slot.source === 'queue_promoted',
          queueItemId: slot.queueItemId,
        });
        throw err instanceof StewardError ? err : new StewardError(409, msg);
      } finally {
        this.inFlightActionKeys.delete(actionKey);
        if (slot.holdingSending) this.deps.intakeQueue.releaseSendingHold(item.id);
      }
    });
  }

  /**
   * 管家主输入框「唯一指向当前样例」的受控直投入口：
   * 必须由前端显式锁定 expectedResultId / expectedArtifactVersion / epoch / revision / hostId，
   * 并复用 intent.ts 反引用/反跨项目/反不可见字符/反疑问条件守门；任何歧义、新版到达或越界一律拒绝自动投递。
   */
  async directFeedback(raw: unknown): Promise<{ routed: boolean; reason?: string; feedback?: StewardResultFeedbackResponse }> {
    const parsed = StewardResultDirectFeedbackSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查直投反馈参数');
    const p = parsed.data;
    if (p.askModel || p.directDispatch) {
      return { routed: false, reason: '当前启用了模型建议或直接派发开关，不自动路由为样例反馈' };
    }
    if (hasInvisibleFormatChars(p.text)) {
      return { routed: false, reason: '输入包含不可见格式字符，已拦截自动投递' };
    }
    if (DIRECT_BLOCK_PATTERNS.some(re => re.test(p.text))) {
      return { routed: false, reason: '检测到疑问、条件、延后或转述措辞，请使用明确的修改意见按钮提交' };
    }

    const hostId = this.deps.hostId();
    if (p.hostId !== hostId) {
      throw new StewardError(409, '主机标识不匹配，未投递反馈');
    }

    // 独立无上限 SQL 查询当前全部活跃最新样例（严禁受 list() LIMIT 100 截断导致假唯一）
    this.deps.preferences.reconcile();
    if (!this.deps.preferences.read().enabled) throw new StewardError(409, '管家当前已停用');
    const latestSampleRows = this.db.prepare(`SELECT sr.id, sr.mandate_id, sr.project_id, sr.artifact_version
      FROM steward_results sr
      JOIN steward_access r ON r.project_id = sr.project_id AND r.purpose = 'read' AND r.generation = sr.read_generation
      JOIN steward_access mg ON mg.project_id = sr.project_id AND mg.purpose = 'manage' AND mg.generation = sr.manage_generation
      JOIN steward_mandates m ON m.id = sr.mandate_id AND m.state <> 'released'
      WHERE sr.host_id = ? AND r.canonical_dir = mg.canonical_dir AND sr.kind = 'sample'
        AND sr.result_seq = (SELECT MAX(sr2.result_seq) FROM steward_results sr2 WHERE sr2.mandate_id = sr.mandate_id AND sr2.host_id = sr.host_id)`)
      .all(hostId) as Array<{ id: string; mandate_id: string; project_id: string; artifact_version: string }>;

    const target = this.list().items.find(r => r.id === p.expectedResultId) ?? (() => {
      try { return this.get(p.expectedResultId); } catch { return undefined; }
    })();
    if (!target) {
      throw new StewardError(409, '目标样例不存在或已失效，原草稿已保留');
    }
    if (!target.isLatest || target.artifactVersion !== p.expectedArtifactVersion) {
      throw new StewardError(409, '样例已有新版本，不会把旧版草稿静默改投到新版');
    }
    if (p.targetProjectId && p.targetProjectId !== target.projectId) {
      return { routed: false, reason: '已选择其他项目，不自动路由到当前样例' };
    }
    // 无论是否传 targetProjectId，当前限定范围内只要存在 >1 个活跃样例均拒绝直投
    const scopedSamples = p.targetProjectId
      ? latestSampleRows.filter(s => s.project_id === p.targetProjectId)
      : latestSampleRows;
    if (scopedSamples.length !== 1 || scopedSamples[0]!.id !== target.id) {
      return { routed: false, reason: '当前存在多个活跃样例，请明确点击对应项目的「提修改意见」' };
    }

    // 复用 intent.ts 严格守门：必须是 draft、零 unassigned、零 foreign、零他项片段
    const projects = this.deps.projects().map(pr => ({ id: pr.id, name: pr.name }));
    const readable = this.deps.preferences.read().projectIds;
    const analyzed = interpret(p.text, projects, readable, target.projectId);
    if (analyzed.draft.kind !== 'draft' || (analyzed.draft.unassigned?.length ?? 0) > 0 || analyzed.draft.inference.includes('引用')) {
      return { routed: false, reason: '识别为讨论、设计、引用或含未归属转述，不自动投递为样例修改意见' };
    }
    if (analyzed.foreign || analyzed.draft.parts.length !== 1 || analyzed.draft.parts[0]!.projectId !== target.projectId) {
      return { routed: false, reason: '反馈涉及其他项目或范围不明确，为防跨项目串用请显式确认后再发' };
    }

    const feedback = await this.submitFeedback(target.id, {
      requestId: p.requestId,
      hostId: p.hostId,
      epoch: p.expectedMandateEpoch,
      mandateRevision: p.expectedMandateRevision,
      expectedArtifactVersion: p.expectedArtifactVersion,
      action: 'revise',
      ...(p.anchorId ? { anchorId: p.anchorId } : {}),
      ...(p.anchorLabel ? { anchorLabel: p.anchorLabel } : {}),
      feedbackText: p.text,
      ...(p.clientMessageId ? { clientMessageId: p.clientMessageId } : {}),
    });
    return { routed: true, feedback };
  }

  reconcileOnStartup(): { backfilled: number; cancelled: number; slotsReleased: number } {
    return this.reconcilePendingAndSlots(true);
  }

  reconcileRuntime(): { backfilled: number; cancelled: number; slotsReleased: number } {
    return this.reconcilePendingAndSlots(false);
  }

  private isSessionActivelyRunning(item: WorkItem | undefined, stage: StageTask | undefined, attempt: number): { running: boolean; roundNumber: number } {
    if (!item || !stage || item.archivedAt || item.stoppedAt || stage.attempts !== attempt) return { running: false, roundNumber: 1 };
    if (stage.status === 'completed' || stage.status === 'failed' || stage.status === 'needs_attention') {
      const snap = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
      return { running: false, roundNumber: snap.rounds.at(-1)?.number ?? 1 };
    }
    if (this.deps.executor.isParked(stage)) {
      const snap = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
      return { running: false, roundNumber: snap.rounds.at(-1)?.number ?? 1 };
    }
    const snap = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
    const running = snap.state === 'running' || snap.pendingInputs.length > 0;
    return { running, roundNumber: snap.rounds.at(-1)?.number ?? 1 };
  }

  private reconcilePendingAndSlots(isStartup: boolean): { backfilled: number; cancelled: number; slotsReleased: number } {
    let backfilled = 0;
    let cancelled = 0;
    let slotsReleased = 0;
    const at = nowIso(this.now());

    const pendings = this.db.prepare("SELECT * FROM steward_result_feedback WHERE delivery_status = 'pending'").all() as Array<Record<string, unknown>>;
    for (const row of pendings) {
      const actionKey = String(row.action_key);
      if (!isStartup && this.inFlightActionKeys.has(actionKey)) continue;
      const id = String(row.id);
      const workItemId = String(row.work_item_id);
      const stageId = String(row.stage_id);
      const attempt = Number(row.attempt);
      const deliveryKey = String(row.client_message_id ?? actionKey);
      const slotSource = String(row.slot_source ?? 'continuation_slot');
      const queueItemId = typeof row.queue_item_id === 'string' && row.queue_item_id ? row.queue_item_id : undefined;

      const stage = this.deps.store.getStageTask(stageId);
      const item = this.deps.store.getWorkItem(workItemId);
      const found = stage ? this.deps.executor.findInputByDeliveryKeyForAttempt(stage.id, attempt, deliveryKey) : undefined;
      if (found) {
        const live = this.isSessionActivelyRunning(item, stage, attempt);
        const nextStatus = live.running ? 'sent' : 'settled';
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
          this.db.prepare('UPDATE steward_result_feedback SET delivery_status = ?, input_seq = ?, updated_at = ? WHERE id = ?')
            .run(nextStatus, found.seq, at, id);
          if (live.running) {
            this.db.prepare(`UPDATE steward_continuation_slots SET state = 'active', activated_at = COALESCE(activated_at, ?)
              WHERE work_item_id = ? AND action_key = ?`).run(at, workItemId, actionKey);
          } else {
            this.db.prepare('DELETE FROM steward_continuation_slots WHERE work_item_id = ? AND action_key = ?').run(workItemId, actionKey);
          }
        });
        backfilled++;
        if (!live.running) slotsReleased++;
      } else {
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
          this.db.prepare(`UPDATE steward_result_feedback SET delivery_status = 'cancelled', error = ?, updated_at = ?
            WHERE id = ? AND delivery_status = 'pending'`)
            .run(isStartup ? 'core_restarted_before_send' : 'reconciled_unsent_feedback', at, id);
          this.db.prepare("DELETE FROM steward_continuation_slots WHERE work_item_id = ? AND action_key = ? AND state = 'reserved'")
            .run(workItemId, actionKey);
        });
        if (slotSource === 'queue_promoted') {
          if (this.deps.intakeQueue.releaseContinuationSlot(workItemId, { rollbackQueueFromWaiting: true, queueItemId })) slotsReleased++;
        }
        cancelled++;
      }
    }

    const reservedRows = this.db.prepare("SELECT work_item_id, action_key FROM steward_continuation_slots WHERE state = 'reserved' AND owner_kind = 'result_feedback'")
      .all() as Array<{ work_item_id: string; action_key: string }>;
    for (const r of reservedRows) {
      if (!isStartup && this.inFlightActionKeys.has(r.action_key)) continue;
      if (this.deps.intakeQueue.releaseContinuationSlot(r.work_item_id, { actionKey: r.action_key })) slotsReleased++;
    }
    slotsReleased += this.reconcileSlots();
    if (backfilled > 0 || cancelled > 0 || slotsReleased > 0) {
      this.deps.intakeQueue.dispatchAvailable();
      this.deps.intakeQueue.reconcileKeepAwake();
    }
    return { backfilled, cancelled, slotsReleased };
  }

  reconcileSlots(onlyWorkItemId?: string): number {
    let released = 0;
    let changed = false;
    const at = nowIso(this.now());
    const toRelease: Array<{ workItemId: string; actionKey: string }> = [];

    const slots = this.deps.intakeQueue.listContinuationSlots('result_feedback').filter(s => !onlyWorkItemId || s.workItemId === onlyWorkItemId);
    for (const slot of slots) {
      if (slot.state === 'reserved') continue;
      const item = this.deps.store.getWorkItem(slot.workItemId);
      const stage = this.deps.store.getStageTask(slot.stageId);
      const live = this.isSessionActivelyRunning(item, stage, slot.attempt);
      if (!live.running) {
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_result_feedback SET delivery_status = 'settled', updated_at = ? WHERE action_key = ? AND delivery_status = 'sent'")
            .run(at, slot.actionKey);
        });
        toRelease.push({ workItemId: slot.workItemId, actionKey: slot.actionKey });
        changed = true;
      }
    }

    const sentRows = (onlyWorkItemId
      ? this.db.prepare("SELECT id, work_item_id, stage_id, attempt, action_key FROM steward_result_feedback WHERE delivery_status = 'sent' AND work_item_id = ?").all(onlyWorkItemId)
      : this.db.prepare("SELECT id, work_item_id, stage_id, attempt, action_key FROM steward_result_feedback WHERE delivery_status = 'sent'").all()
    ) as Array<{ id: string; work_item_id: string; stage_id: string; attempt: number; action_key: string }>;
    for (const row of sentRows) {
      const item = this.deps.store.getWorkItem(row.work_item_id);
      const stage = this.deps.store.getStageTask(row.stage_id);
      const live = this.isSessionActivelyRunning(item, stage, row.attempt);
      if (!live.running) {
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_result_feedback SET delivery_status = 'settled', updated_at = ? WHERE id = ? AND delivery_status = 'sent'")
            .run(at, row.id);
        });
        toRelease.push({ workItemId: row.work_item_id, actionKey: row.action_key });
        changed = true;
      }
    }

    for (const rel of toRelease) {
      if (this.deps.intakeQueue.releaseContinuationSlot(rel.workItemId, { actionKey: rel.actionKey })) released++;
    }
    if (changed) this.deps.store.recordStewardChanged('results');
    return released;
  }
}
