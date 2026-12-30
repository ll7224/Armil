/**
 * 管家 ST-13：可追溯的历史学习与遗忘。
 *
 * 架构不变量：
 * 1. 与协作大脑 Dream Mode 严格独立（不读不写 `collab_brain_*`，默认关闭且有独立每日条目/字符预算）；
 * 2. 强主机、强项目、强目录、强代次隔离：仅扫描与召回 `steward_access(purpose='read')` 有效且目录一致的项目；
 *    绝不跨项目泄漏（项目乙的决定绝不会在项目甲被召回），绝不把讨论或学到的历史当作派发授权（`canAuthorizeDispatch: false`）；
 * 3. 增量游标 + 幂等来源版本：逐条在同事务提交学习结果、来源版本、游标与当日预算，中途断电/崩溃后从上次完成处继续，不重读整库；
 * 4. 冲突与替代链：按 `(host_id, project_id, topic_key)` 识别提案/否决/生效演进，记录 `conflictsWith` 与 `supersededBy`；
 * 5. 彻底遗忘与防复活：用户纠正、撤回、删除条目或来源、项目撤权/隐藏/停用时，同步硬删明文并清空派生缓存与关联记忆，
 *    将指纹与来源哈希写入 `steward_learning_tombstones`，重复导入或重扫绝不复活已删内容；
 * 6. 敏感保护：全程经过 `isSensitiveCredentialPath` + `redactSessionSecrets` + `sanitizeMemoryText`，不跟随逃逸软链。
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import { isSensitiveCredentialPath } from '../delegation-safety.js';
import { redactSessionSecrets } from '../session.js';
import type { TaskStore } from '../store.js';
import {
  StewardLearningConfigPatchSchema,
  StewardLearningForgetSourceSchema,
  StewardLearningIngestSchema,
  StewardLearningItemPatchSchema,
  StewardLearningRecallSchema,
  StewardLearningScanSchema,
  type StewardLearningConfig,
  type StewardLearningCursor,
  type StewardLearningItem,
  type StewardLearningRecallResult,
  type StewardLearningSourceKind,
  type StewardLearningState,
  type StewardLearningStatus,
} from './contract.js';
import { sanitizeMemoryText, type StewardMemoryService } from './memory.js';
import { StewardError, type StewardPreferences } from './settings.js';

const MAX_DOC_BYTES = 24 * 1024;
const MAX_DOC_FILES_PER_PROJECT = 32;
const MAX_EXCERPT_CHARS = 800;
const MAX_SUMMARY_CHARS = 600;
const MAX_GIT_COMMITS_PER_SCAN = 20;

export interface StewardLearningDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  hostId: () => string;
  projects: () => readonly ProjectConfig[];
  canonicalDir: (dir: string) => string;
  memory?: StewardMemoryService;
  now?: () => number;
}

export interface StewardLearningScanHooks {
  /** 仅限测试注入中途断电/中断：每提交 1 条学习记录后回调，抛出异常模拟进程崩溃。 */
  onItemCommitted?: (committedCount: number, item: StewardLearningItem) => void;
}

export interface StewardLearningScanReport {
  scannedProjects: string[];
  added: number;
  updated: number;
  skippedUnchanged: number;
  skippedTombstoned: number;
  budgetReached: boolean;
  items: StewardLearningItem[];
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function normalizeTopicKey(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff._/-]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'general').slice(0, 120);
}

function makeItemFingerprint(projectId: string, topicKey: string, title: string, summary: string): string {
  return sha256(`${projectId}\0${normalizeTopicKey(topicKey)}\0${title.trim().toLowerCase()}\0${summary.trim().toLowerCase()}`);
}

function makeSourceHash(sourceKind: StewardLearningSourceKind, sourceId: string): string {
  return sha256(`${sourceKind}\0${sourceId.trim()}`);
}

function scrubText(raw: string, maxChars: number): string {
  return sanitizeMemoryText(redactSessionSecrets(raw), maxChars);
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function rowToItem(row: Record<string, unknown>, includeExcerpt: boolean): StewardLearningItem {
  const excerpt = typeof row.source_excerpt === 'string' && row.source_excerpt ? row.source_excerpt : undefined;
  return {
    id: String(row.id),
    hostId: String(row.host_id),
    projectId: String(row.project_id),
    sourceKind: row.source_kind as StewardLearningSourceKind,
    sourceId: String(row.source_id),
    sourceVersion: String(row.source_version),
    sourceLabel: String(row.source_label),
    ...(includeExcerpt && excerpt ? { sourceExcerpt: excerpt } : {}),
    topicKey: String(row.topic_key),
    scope: row.scope === 'personal' ? 'personal' : 'project',
    status: row.status as StewardLearningStatus,
    title: String(row.title),
    summary: String(row.summary),
    conflictsWith: parseJsonArray<string>(row.conflicts_with_json),
    ...(typeof row.superseded_by === 'string' && row.superseded_by ? { supersededBy: row.superseded_by } : {}),
    ...(typeof row.promoted_memory_id === 'string' && row.promoted_memory_id ? { promotedMemoryId: row.promoted_memory_id } : {}),
    ...(row.expires_at_ms != null ? { expiresAt: new Date(Number(row.expires_at_ms)).toISOString() } : {}),
    learnedAt: String(row.learned_at),
    updatedAt: String(row.updated_at),
  };
}

function tokenizeQuery(text: string): string[] {
  const lower = text.toLowerCase();
  const ascii = lower.match(/[a-z0-9_-]{2,}/g) ?? [];
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const tokens = new Set<string>(ascii);
  for (const run of cjkRuns) {
    tokens.add(run);
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

function collectSafeDocFiles(projectRoot: string): string[] {
  const realRoot = realpathSync(projectRoot);
  const found: string[] = [];
  const checkFile = (absPath: string) => {
    if (found.length >= MAX_DOC_FILES_PER_PROJECT) return;
    try {
      const lst = lstatSync(absPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return;
      const realFile = realpathSync(absPath);
      const rel = relative(realRoot, realFile).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
      if (isSensitiveCredentialPath(rel)) return;
      if (statSync(realFile).size > MAX_DOC_BYTES) return;
      found.push(rel);
    } catch { /* skip unreadable */ }
  };

  for (const top of ['README.md', 'AGENTS.md', 'CONTEXT.md', 'DESIGN.md']) {
    checkFile(join(realRoot, top));
  }

  const docsDir = join(realRoot, 'docs');
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || found.length >= MAX_DOC_FILES_PER_PROJECT) return;
    try {
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return;
      for (const entry of readdirSync(dir).sort()) {
        if (found.length >= MAX_DOC_FILES_PER_PROJECT) return;
        if (entry.startsWith('.') || entry === 'node_modules' || entry === 'dist') continue;
        const full = join(dir, entry);
        let childStat;
        try { childStat = lstatSync(full); } catch { continue; }
        if (childStat.isSymbolicLink()) continue;
        if (childStat.isDirectory()) walk(full, depth + 1);
        else if (childStat.isFile() && /\.md$/i.test(entry)) checkFile(full);
      }
    } catch { /* skip unreadable */ }
  };
  if (existsSync(docsDir)) walk(docsDir, 0);
  return found.sort();
}

export class StewardLearningService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  /** 按 (hostId, projectId, cacheEpoch) 缓存派生召回摘要；任何纠正、撤回、删除或撤权都会立即递增 cacheEpoch 失效。 */
  private cacheEpoch = 1;
  private readonly recallCache = new Map<string, { epoch: number; items: StewardLearningItem[] }>();
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: StewardLearningDeps) {
    this.db = deps.store.getDatabase();
    this.now = deps.now ?? Date.now;
    this.unsubscribe = deps.store.onEvents(() => {
      // 任何设置变更（如撤权、项目目录迁移、停用管家）都立即失效派生缓存
      this.invalidateCache();
    });
  }

  dispose(): void {
    this.unsubscribe();
    this.recallCache.clear();
  }

  invalidateCache(): void {
    this.cacheEpoch += 1;
    this.recallCache.clear();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private todayStr(): string {
    return this.nowIso().slice(0, 10);
  }

  private ensureConfigRow(): StewardLearningConfig {
    const hostId = this.deps.hostId();
    const row = this.db.prepare('SELECT * FROM steward_learning_config WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!row) {
      const at = this.nowIso();
      this.db.prepare(`INSERT OR IGNORE INTO steward_learning_config
        (id, host_id, version, enabled, project_ids_json, daily_item_budget, daily_char_budget, updated_at)
        VALUES (1, ?, 1, 0, '[]', 40, 80000, ?)`).run(hostId, at);
      return {
        hostId,
        version: 1,
        enabled: false,
        projectIds: [],
        dailyItemBudget: 40,
        dailyCharBudget: 80_000,
        updatedAt: at,
      };
    }
    if (String(row.host_id) !== hostId) {
      const at = this.nowIso();
      this.db.prepare(`UPDATE steward_learning_config SET host_id = ?, enabled = 0, project_ids_json = '[]', version = version + 1, updated_at = ? WHERE id = 1`)
        .run(hostId, at);
      return this.ensureConfigRow();
    }
    return {
      hostId,
      version: Number(row.version),
      enabled: Boolean(row.enabled),
      projectIds: parseJsonArray<string>(row.project_ids_json),
      dailyItemBudget: Number(row.daily_item_budget),
      dailyCharBudget: Number(row.daily_char_budget),
      updatedAt: String(row.updated_at),
    };
  }

  private readTodayUsage(config: StewardLearningConfig) {
    const day = this.todayStr();
    const row = this.db.prepare('SELECT * FROM steward_learning_usage WHERE day = ?').get(day) as Record<string, unknown> | undefined;
    return {
      day,
      itemsScanned: Number(row?.items_scanned ?? 0),
      charsScanned: Number(row?.chars_scanned ?? 0),
      runsCount: Number(row?.runs_count ?? 0),
      dailyItemBudget: config.dailyItemBudget,
      dailyCharBudget: config.dailyCharBudget,
    };
  }

  private addUsageInTx(itemsDelta: number, charsDelta: number, runsDelta = 0): void {
    const day = this.todayStr();
    const at = this.nowIso();
    this.db.prepare(`
      INSERT INTO steward_learning_usage(day, items_scanned, chars_scanned, runs_count, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET
        items_scanned = items_scanned + excluded.items_scanned,
        chars_scanned = chars_scanned + excluded.chars_scanned,
        runs_count = runs_count + excluded.runs_count,
        updated_at = excluded.updated_at
    `).run(day, itemsDelta, charsDelta, runsDelta, at);
  }

  private assertReadableProject(projectId: string): { project: ProjectConfig; canonicalDir: string; readGen: number } {
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '请先启用管家');
    const readGen = this.deps.preferences.generation(projectId, 'read');
    if (readGen === undefined || !settings.projectIds.includes(projectId)) {
      throw new StewardError(403, '项目未在管家可读授权范围内');
    }
    const project = this.deps.projects().find(p => p.id === projectId);
    if (!project) throw new StewardError(404, '项目不存在');
    const canonicalDir = this.deps.canonicalDir(project.workspaceDir);
    const grantRow = this.db.prepare("SELECT canonical_dir FROM steward_access WHERE project_id = ? AND purpose = 'read'").get(projectId) as { canonical_dir?: string } | undefined;
    if (!grantRow || grantRow.canonical_dir !== canonicalDir) {
      throw new StewardError(409, '项目工作区目录已变更，请重新授权');
    }
    return { project, canonicalDir, readGen };
  }

  private isTombstoned(hostId: string, projectId: string, fingerprint: string, sourceHash: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 FROM steward_learning_tombstones
      WHERE host_id = ? AND project_id = ? AND (fingerprint = ? OR (source_hash <> '' AND source_hash = ?))
      LIMIT 1
    `).get(hostId, projectId, fingerprint, sourceHash);
    return Boolean(row);
  }

  private expireOverdueInTx(): void {
    const nowMs = this.now();
    this.db.prepare(`
      UPDATE steward_learning_items
      SET status = 'expired', updated_at = ?
      WHERE status IN ('proposed', 'confirmed') AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?
    `).run(this.nowIso(), nowMs);
  }

  private readableProjectDirMap(): Map<string, { canonicalDir: string; readGen: number }> {
    const settings = this.deps.preferences.read();
    const out = new Map<string, { canonicalDir: string; readGen: number }>();
    if (!settings.enabled) return out;
    const byId = new Map(this.deps.projects().map(p => [p.id, p]));
    for (const pid of settings.projectIds) {
      const p = byId.get(pid);
      const gen = this.deps.preferences.generation(pid, 'read');
      if (!p || gen === undefined) continue;
      const dir = this.deps.canonicalDir(p.workspaceDir);
      const grant = this.db.prepare("SELECT canonical_dir FROM steward_access WHERE project_id = ? AND purpose = 'read'").get(pid) as { canonical_dir?: string } | undefined;
      if (grant?.canonical_dir === dir) out.set(pid, { canonicalDir: dir, readGen: gen });
    }
    return out;
  }

  getState(opts: { projectId?: string; includeExcerpt?: boolean } = {}): StewardLearningState {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    const config = this.ensureConfigRow();
    const readable = this.readableProjectDirMap();
    const filteredConfigIds = config.projectIds.filter(id => readable.has(id));
    const effectiveConfig: StewardLearningConfig = { ...config, projectIds: filteredConfigIds };
    const todayUsage = this.readTodayUsage(effectiveConfig);

    this.deps.store.runInTransaction(() => this.expireOverdueInTx());

    const rawItems = opts.projectId
      ? this.db.prepare('SELECT * FROM steward_learning_items WHERE host_id = ? AND project_id = ? ORDER BY updated_at DESC LIMIT 200').all(hostId, opts.projectId)
      : this.db.prepare('SELECT * FROM steward_learning_items WHERE host_id = ? ORDER BY updated_at DESC LIMIT 200').all(hostId);

    const items = (rawItems as Record<string, unknown>[])
      .filter(r => {
        const auth = readable.get(String(r.project_id));
        return Boolean(auth && auth.canonicalDir === String(r.canonical_dir) && auth.readGen === Number(r.read_generation));
      })
      .map(r => rowToItem(r, Boolean(opts.includeExcerpt)));

    const rawCursors = this.db.prepare('SELECT * FROM steward_learning_cursors WHERE host_id = ? ORDER BY project_id, source_kind').all(hostId) as Record<string, unknown>[];
    const cursors: StewardLearningCursor[] = rawCursors
      .filter(r => readable.has(String(r.project_id)))
      .map(r => ({
        projectId: String(r.project_id),
        sourceKind: r.source_kind as StewardLearningSourceKind,
        cursorValue: String(r.cursor_value),
        itemsProcessed: Number(r.items_processed),
        lastItemId: String(r.last_item_id),
        updatedAt: String(r.updated_at),
      }));

    const tombstonesCount = Number(
      (this.db.prepare('SELECT COUNT(*) AS n FROM steward_learning_tombstones WHERE host_id = ?').get(hostId) as { n?: number } | undefined)?.n ?? 0,
    );

    return {
      hostId,
      dreamIndependent: true,
      config: effectiveConfig,
      todayUsage,
      cursors,
      items,
      tombstonesCount,
    };
  }

  patchConfig(raw: unknown): StewardLearningConfig {
    const parsed = StewardLearningConfigPatchSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '学习配置无效');
    }
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '请先启用管家');
    const patch = parsed.data;

    return this.deps.store.runInTransaction(() => {
      const current = this.ensureConfigRow();
      if (current.version !== patch.version) {
        throw new StewardError(409, '历史学习配置已变化，请刷新后重试');
      }
      const nextProjectIds = patch.projectIds !== undefined ? [...new Set(patch.projectIds)] : current.projectIds;
      for (const pid of nextProjectIds) {
        if (!settings.projectIds.includes(pid)) {
          throw new StewardError(400, `只能为已授予读取权限的项目开启历史学习：${pid}`);
        }
      }
      const nextEnabled = patch.enabled ?? current.enabled;
      const nextItemBudget = patch.dailyItemBudget ?? current.dailyItemBudget;
      const nextCharBudget = patch.dailyCharBudget ?? current.dailyCharBudget;
      const at = this.nowIso();

      this.db.prepare(`
        UPDATE steward_learning_config
        SET enabled = ?, project_ids_json = ?, daily_item_budget = ?, daily_char_budget = ?, version = version + 1, updated_at = ?
        WHERE id = 1
      `).run(nextEnabled ? 1 : 0, JSON.stringify(nextProjectIds), nextItemBudget, nextCharBudget, at);

      // 若关闭了某项目的学习范围，立即停止引用其派生项
      const removedProjects = current.projectIds.filter(pid => !nextProjectIds.includes(pid));
      for (const pid of removedProjects) {
        this.db.prepare('DELETE FROM steward_learning_items WHERE host_id = ? AND project_id = ?').run(current.hostId, pid);
        this.db.prepare('DELETE FROM steward_learning_sources WHERE host_id = ? AND project_id = ?').run(current.hostId, pid);
        this.db.prepare('DELETE FROM steward_learning_cursors WHERE host_id = ? AND project_id = ?').run(current.hostId, pid);
      }
      this.invalidateCache();
      this.deps.store.recordStewardChanged('learning');
      return this.ensureConfigRow();
    });
  }

  /** 将一条带来源版本与冲突检测的历史理解写入学习库（防敏感泄漏、防墓碑复活）。 */
  private upsertLearnedItemInTx(params: {
    hostId: string;
    projectId: string;
    canonicalDir: string;
    readGen: number;
    sourceKind: StewardLearningSourceKind;
    sourceId: string;
    sourceVersion: string;
    sourceLabel: string;
    sourceExcerpt: string;
    topicKey: string;
    scope: 'project' | 'personal';
    status: 'proposed' | 'confirmed' | 'rejected';
    title: string;
    summary: string;
    expiresAtMs: number | null;
  }): { outcome: 'added' | 'updated' | 'skipped_tombstoned' | 'skipped_unchanged'; item?: StewardLearningItem; charsUsed: number } {
    const cleanTitle = scrubText(params.title, 160);
    const cleanSummary = scrubText(params.summary, MAX_SUMMARY_CHARS);
    const cleanLabel = scrubText(params.sourceLabel, 160);
    const cleanExcerpt = scrubText(params.sourceExcerpt, MAX_EXCERPT_CHARS);
    const topicKey = normalizeTopicKey(params.topicKey);
    if (!cleanTitle || !cleanSummary) return { outcome: 'skipped_unchanged', charsUsed: 0 };

    const fingerprint = makeItemFingerprint(params.projectId, topicKey, cleanTitle, cleanSummary);
    const sourceHash = makeSourceHash(params.sourceKind, params.sourceId);

    if (this.isTombstoned(params.hostId, params.projectId, fingerprint, sourceHash)) {
      return { outcome: 'skipped_tombstoned', charsUsed: 0 };
    }

    const existingSource = this.db.prepare(`
      SELECT source_version FROM steward_learning_sources
      WHERE host_id = ? AND project_id = ? AND source_kind = ? AND source_id = ?
    `).get(params.hostId, params.projectId, params.sourceKind, params.sourceId) as { source_version?: string } | undefined;

    const existingByFinger = this.db.prepare(`
      SELECT * FROM steward_learning_items
      WHERE host_id = ? AND project_id = ? AND source_kind = ? AND source_id = ? AND source_version = ? AND fingerprint = ?
      LIMIT 1
    `).get(params.hostId, params.projectId, params.sourceKind, params.sourceId, params.sourceVersion, fingerprint) as Record<string, unknown> | undefined;

    if (existingByFinger && existingSource?.source_version === params.sourceVersion) {
      return { outcome: 'skipped_unchanged', item: rowToItem(existingByFinger, false), charsUsed: 0 };
    }

    const at = this.nowIso();
    const id = `lrn_${randomUUID().slice(0, 12)}`;

    // 同项目同 topic_key 下的冲突与替代演进检测（严禁跨项目串用）
    const priorSameTopic = this.db.prepare(`
      SELECT id, status, fingerprint FROM steward_learning_items
      WHERE host_id = ? AND project_id = ? AND topic_key = ? AND status IN ('proposed', 'confirmed')
    `).all(params.hostId, params.projectId, topicKey) as Array<{ id: string; status: string; fingerprint: string }>;

    const conflictsWith: string[] = [];
    for (const prior of priorSameTopic) {
      if (prior.fingerprint === fingerprint && params.status !== 'rejected') continue;
      conflictsWith.push(prior.id);
      if (params.status === 'rejected' || params.status === 'confirmed') {
        // 明确否决或后续生效决定取代此前同主题提案/旧结论
        this.db.prepare(`
          UPDATE steward_learning_items
          SET status = 'superseded', superseded_by = ?, updated_at = ?
          WHERE id = ?
        `).run(id, at, prior.id);
      }
    }

    this.db.prepare(`
      INSERT INTO steward_learning_items (
        id, host_id, project_id, canonical_dir, read_generation,
        source_kind, source_id, source_version, source_label, source_excerpt,
        topic_key, scope, status, title, summary, fingerprint,
        conflicts_with_json, superseded_by, promoted_memory_id, expires_at_ms, learned_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
    `).run(
      id, params.hostId, params.projectId, params.canonicalDir, params.readGen,
      params.sourceKind, params.sourceId, params.sourceVersion, cleanLabel, cleanExcerpt,
      topicKey, params.scope, params.status, cleanTitle, cleanSummary, fingerprint,
      JSON.stringify(conflictsWith), params.expiresAtMs, at, at,
    );

    this.db.prepare(`
      INSERT INTO steward_learning_sources (host_id, project_id, source_kind, source_id, source_version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(host_id, project_id, source_kind, source_id) DO UPDATE SET
        source_version = excluded.source_version,
        updated_at = excluded.updated_at
    `).run(params.hostId, params.projectId, params.sourceKind, params.sourceId, params.sourceVersion, at);

    const saved = this.db.prepare('SELECT * FROM steward_learning_items WHERE id = ?').get(id) as Record<string, unknown>;
    const charsUsed = cleanTitle.length + cleanSummary.length + cleanExcerpt.length;
    return { outcome: existingSource ? 'updated' : 'added', item: rowToItem(saved, false), charsUsed };
  }

  /** 显式导入/重放一条历史记录（供样本回放与受控导入验证；遵循墓碑、预算与项目隔离）。 */
  ingest(raw: unknown): { outcome: 'added' | 'updated' | 'skipped_tombstoned' | 'skipped_unchanged'; item?: StewardLearningItem } {
    const parsed = StewardLearningIngestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '历史学习条目格式无效');
    }
    this.deps.preferences.reconcile();
    const input = parsed.data;
    if (input.sourceKind === 'doc' && isSensitiveCredentialPath(input.sourceId)) {
      throw new StewardError(403, '受限凭据路径不得进入历史学习');
    }
    const { canonicalDir, readGen } = this.assertReadableProject(input.projectId);
    const hostId = this.deps.hostId();
    const expiresAtMs = input.expiresAt ? Date.parse(input.expiresAt) : null;
    if (input.expiresAt && !Number.isFinite(expiresAtMs)) {
      throw new StewardError(400, '过期时间格式无效');
    }

    const res = this.deps.store.runInTransaction(() => {
      const config = this.ensureConfigRow();
      const usage = this.readTodayUsage(config);
      if (usage.itemsScanned >= config.dailyItemBudget || usage.charsScanned >= config.dailyCharBudget) {
        throw new StewardError(429, '今日历史学习后台预算已用完');
      }
      const up = this.upsertLearnedItemInTx({
        hostId,
        projectId: input.projectId,
        canonicalDir,
        readGen,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        sourceVersion: input.sourceVersion,
        sourceLabel: input.sourceLabel,
        sourceExcerpt: input.sourceExcerpt ?? '',
        topicKey: input.topicKey,
        scope: input.scope ?? 'project',
        status: input.status ?? 'proposed',
        title: input.title,
        summary: input.summary,
        expiresAtMs,
      });
      if (up.outcome === 'added' || up.outcome === 'updated') {
        this.addUsageInTx(1, up.charsUsed, 0);
        this.deps.store.recordStewardChanged('learning');
      }
      return up;
    });
    if (res.outcome === 'added' || res.outcome === 'updated') this.invalidateCache();
    return { outcome: res.outcome, ...(res.item ? { item: res.item } : {}) };
  }

  /** 按增量游标扫描获准项目的历史会话、项目文档、代码变更与用户反馈（逐条同事务落游标，断电续跑零重扫）。 */
  scanIncremental(raw: unknown = {}, hooks?: StewardLearningScanHooks): StewardLearningScanReport {
    const parsed = StewardLearningScanSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '扫描参数无效');
    }
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '请先启用管家');
    const config = this.ensureConfigRow();
    if (!config.enabled) throw new StewardError(409, '请先在历史学习设置中显式开启历史学习');

    const hostId = this.deps.hostId();
    const sources: StewardLearningSourceKind[] = parsed.data.sources ?? ['session', 'doc', 'code_change', 'feedback'];
    const targetProjects = parsed.data.projectId
      ? [parsed.data.projectId]
      : config.projectIds;
    const maxItems = parsed.data.maxItems ?? config.dailyItemBudget;

    const report: StewardLearningScanReport = {
      scannedProjects: [],
      added: 0,
      updated: 0,
      skippedUnchanged: 0,
      skippedTombstoned: 0,
      budgetReached: false,
      items: [],
    };

    const hasBudget = () => {
      const u = this.readTodayUsage(config);
      if (u.itemsScanned >= config.dailyItemBudget || u.charsScanned >= config.dailyCharBudget || (report.added + report.updated) >= maxItems) {
        report.budgetReached = true;
        return false;
      }
      return true;
    };

    this.deps.store.runInTransaction(() => this.addUsageInTx(0, 0, 1));

    let committedCount = 0;

    for (const projectId of targetProjects) {
      if (!hasBudget()) break;
      let auth;
      try {
        auth = this.assertReadableProject(projectId);
      } catch {
        continue;
      }
      if (!config.projectIds.includes(projectId)) continue;
      report.scannedProjects.push(projectId);

      const getCursor = (kind: StewardLearningSourceKind): string => {
        const row = this.db.prepare('SELECT cursor_value FROM steward_learning_cursors WHERE host_id = ? AND project_id = ? AND source_kind = ?')
          .get(hostId, projectId, kind) as { cursor_value?: string } | undefined;
        return String(row?.cursor_value ?? '');
      };

      const commitStep = (
        kind: StewardLearningSourceKind,
        nextCursor: string,
        lastItemId: string,
        payload: {
          sourceId: string;
          sourceVersion: string;
          sourceLabel: string;
          sourceExcerpt: string;
          topicKey: string;
          title: string;
          summary: string;
        },
      ) => {
        const res = this.deps.store.runInTransaction(() => {
          const up = this.upsertLearnedItemInTx({
            hostId,
            projectId,
            canonicalDir: auth.canonicalDir,
            readGen: auth.readGen,
            sourceKind: kind,
            sourceId: payload.sourceId,
            sourceVersion: payload.sourceVersion,
            sourceLabel: payload.sourceLabel,
            sourceExcerpt: payload.sourceExcerpt,
            topicKey: payload.topicKey,
            scope: 'project',
            status: 'proposed',
            title: payload.title,
            summary: payload.summary,
            expiresAtMs: null,
          });
          const at = this.nowIso();
          this.db.prepare(`
            INSERT INTO steward_learning_cursors(host_id, project_id, source_kind, cursor_value, items_processed, last_item_id, updated_at)
            VALUES (?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT(host_id, project_id, source_kind) DO UPDATE SET
              cursor_value = excluded.cursor_value,
              items_processed = items_processed + 1,
              last_item_id = excluded.last_item_id,
              updated_at = excluded.updated_at
          `).run(hostId, projectId, kind, nextCursor, lastItemId, at);
          if (up.outcome === 'added' || up.outcome === 'updated') {
            this.addUsageInTx(1, up.charsUsed, 0);
            this.deps.store.recordStewardChanged('learning');
          }
          return up;
        });

        if (res.outcome === 'added') report.added++;
        else if (res.outcome === 'updated') report.updated++;
        else if (res.outcome === 'skipped_tombstoned') report.skippedTombstoned++;
        else report.skippedUnchanged++;

        if (res.item && (res.outcome === 'added' || res.outcome === 'updated')) {
          report.items.push(res.item);
          committedCount++;
          this.invalidateCache();
          hooks?.onItemCommitted?.(committedCount, res.item);
        }
      };

      // 1) 增量扫描历史会话
      if (sources.includes('session') && hasBudget()) {
        const cursor = getCursor('session');
        const rows = this.db.prepare(`
          SELECT id, title, goal, status, updated_at
          FROM work_items
          WHERE project_id = ? AND deleted_at IS NULL AND parent_work_item_id IS NULL
            AND (updated_at || '|' || id) > ?
          ORDER BY updated_at ASC, id ASC
          LIMIT 50
        `).all(projectId, cursor) as Array<{ id: string; title: string; goal: string; status: string; updated_at: string }>;

        for (const wi of rows) {
          if (!hasBudget()) break;
          const nextCursor = `${wi.updated_at}|${wi.id}`;
          commitStep('session', nextCursor, wi.id, {
            sourceId: wi.id,
            sourceVersion: wi.updated_at,
            sourceLabel: `历史会话 · ${wi.title}`,
            sourceExcerpt: `${wi.title}\n${wi.goal}`,
            topicKey: `session:${wi.title.slice(0, 40)}`,
            title: `会话记录：${wi.title}`,
            summary: `历史会话（${wi.status}）目标：${wi.goal.slice(0, 260)}`,
          });
        }
      }

      // 2) 增量扫描项目文档（安全白名单 Markdown，按 SHA-256 变更跳过未变文件）
      if (sources.includes('doc') && hasBudget() && existsSync(auth.canonicalDir)) {
        const files = collectSafeDocFiles(auth.canonicalDir);
        for (const relPath of files) {
          if (!hasBudget()) break;
          let content: string;
          try {
            content = readFileSync(join(auth.canonicalDir, relPath), 'utf8');
          } catch {
            continue;
          }
          const versionHash = sha256(content).slice(0, 24);
          const prev = this.db.prepare(`
            SELECT source_version FROM steward_learning_sources
            WHERE host_id = ? AND project_id = ? AND source_kind = 'doc' AND source_id = ?
          `).get(hostId, projectId, relPath) as { source_version?: string } | undefined;
          if (prev?.source_version === versionHash) {
            report.skippedUnchanged++;
            continue;
          }
          const heading = content.split(/\r?\n/).find(l => /^#\s+/.test(l.trim()))?.replace(/^#+\s*/, '').trim() || relPath;
          const snippet = content.replace(/\r?\n+/g, ' ').trim().slice(0, 320);
          commitStep('doc', `${relPath}:${versionHash}`, relPath, {
            sourceId: relPath,
            sourceVersion: versionHash,
            sourceLabel: `项目文档 · ${relPath}`,
            sourceExcerpt: content.slice(0, MAX_EXCERPT_CHARS),
            topicKey: `doc:${relPath}`,
            title: `文档摘要：${heading}`,
            summary: snippet || `文档 ${relPath} 已更新`,
          });
        }
      }

      // 3) 增量扫描 Git 代码变更记录
      if (sources.includes('code_change') && hasBudget() && existsSync(join(auth.canonicalDir, '.git'))) {
        const lastSha = getCursor('code_change');
        try {
          const out = execFileSync(
            'git',
            ['-C', auth.canonicalDir, 'log', '--reverse', `-n`, String(MAX_GIT_COMMITS_PER_SCAN), '--format=%H%x1f%cI%x1f%s', ...(lastSha ? [`${lastSha}..HEAD`] : ['HEAD'])],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
          ).trim();
          const lines = out ? out.split('\n').filter(Boolean) : [];
          for (const line of lines) {
            if (!hasBudget()) break;
            const [sha, committedAt, subject] = line.split('\x1f');
            if (!sha || !subject) continue;
            commitStep('code_change', sha, sha.slice(0, 8), {
              sourceId: sha,
              sourceVersion: sha.slice(0, 12),
              sourceLabel: `代码提交 · ${sha.slice(0, 8)}`,
              sourceExcerpt: `${sha.slice(0, 12)} (${committedAt ?? ''}): ${subject}`,
              topicKey: `commit:${subject.slice(0, 40)}`,
              title: `代码演进：${subject.slice(0, 100)}`,
              summary: `提交 ${sha.slice(0, 8)}：${subject}`,
            });
          }
        } catch { /* non-git or empty repo or unknown base sha */ }
      }

      // 4) 增量扫描已确认的用户成果反馈
      if (sources.includes('feedback') && hasBudget()) {
        const cursor = getCursor('feedback');
        const rows = this.db.prepare(`
          SELECT id, result_id, action, anchor_id, feedback_text, created_at
          FROM steward_result_feedback
          WHERE project_id = ? AND delivery_status IN ('sent', 'settled')
            AND (created_at || '|' || id) > ?
          ORDER BY created_at ASC, id ASC
          LIMIT 50
        `).all(projectId, cursor) as Array<{ id: string; result_id: string; action: string; anchor_id: string; feedback_text: string; created_at: string }>;

        for (const fb of rows) {
          if (!hasBudget()) break;
          const nextCursor = `${fb.created_at}|${fb.id}`;
          const text = fb.feedback_text.trim() || (fb.action === 'keep' ? '用户确认保留该版成果' : '用户提交局部修改意见');
          commitStep('feedback', nextCursor, fb.id, {
            sourceId: fb.id,
            sourceVersion: fb.created_at,
            sourceLabel: `成果反馈 · ${fb.anchor_id || fb.result_id}`,
            sourceExcerpt: text,
            topicKey: `feedback:${fb.anchor_id || fb.result_id}`,
            title: fb.action === 'keep' ? `已认可成果：${fb.anchor_id || fb.result_id}` : `用户修改反馈：${fb.anchor_id || fb.result_id}`,
            summary: text,
          });
        }
      }
    }

    return report;
  }

  /** 带依据追溯的受限召回：严禁跨项目、严禁返回已否决/替代/过期项，且绝不作为派发授权。 */
  recall(raw: unknown): StewardLearningRecallResult {
    const parsed = StewardLearningRecallSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '召回查询参数无效');
    }
    this.deps.preferences.reconcile();
    const input = parsed.data;
    const { canonicalDir, readGen } = this.assertReadableProject(input.projectId);
    const hostId = this.deps.hostId();
    const includeProposed = input.includeProposed ?? true;
    const includeRawExcerpt = Boolean(input.includeRawExcerpt);
    const limit = input.limit ?? 8;

    this.deps.store.runInTransaction(() => this.expireOverdueInTx());

    const cacheKey = `${hostId}\0${input.projectId}\0${readGen}\0${canonicalDir}\0${includeRawExcerpt ? '1' : '0'}`;
    const cached = this.recallCache.get(cacheKey);
    let pool: StewardLearningItem[];
    let cacheHit = false;
    if (cached && cached.epoch === this.cacheEpoch) {
      pool = cached.items;
      cacheHit = true;
    } else {
      const rows = this.db.prepare(`
        SELECT * FROM steward_learning_items
        WHERE host_id = ? AND project_id = ? AND canonical_dir = ? AND read_generation = ?
        ORDER BY updated_at DESC
      `).all(hostId, input.projectId, canonicalDir, readGen) as Record<string, unknown>[];
      pool = rows.map(r => rowToItem(r, includeRawExcerpt));
      this.recallCache.set(cacheKey, { epoch: this.cacheEpoch, items: pool });
    }

    const nowMs = this.now();
    const rejectedOrSupersededCount = pool.filter(i => i.status === 'rejected' || i.status === 'superseded' || i.status === 'expired').length;
    const active = pool.filter(i => {
      if (i.status === 'rejected' || i.status === 'superseded' || i.status === 'expired') return false;
      if (!includeProposed && i.status === 'proposed') return false;
      if (i.expiresAt && Date.parse(i.expiresAt) <= nowMs) return false;
      return true;
    });

    const tokens = tokenizeQuery(input.query);
    const scored = active.map(item => {
      const hay = `${item.title} ${item.summary} ${item.topicKey} ${item.sourceLabel}`.toLowerCase();
      let score = item.status === 'confirmed' ? 10 : 3;
      for (const tok of tokens) {
        if (hay.includes(tok)) score += tok.length >= 3 ? 4 : 2;
      }
      return { item, score };
    });

    const matched = tokens.length
      ? scored.filter(s => s.score > (s.item.status === 'confirmed' ? 10 : 3))
      : scored;
    const effective = (matched.length ? matched : scored)
      .sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt))
      .slice(0, limit)
      .map(s => s.item);

    return {
      hostId,
      projectId: input.projectId,
      query: input.query,
      canAuthorizeDispatch: false,
      cacheHit,
      effective,
      rejectedOrSupersededCount,
      citations: effective.map(item => ({
        itemId: item.id,
        title: item.title,
        status: item.status,
        sourceKind: item.sourceKind,
        sourceId: item.sourceId,
        sourceVersion: item.sourceVersion,
        sourceLabel: item.sourceLabel,
        ...(includeRawExcerpt && item.sourceExcerpt ? { excerpt: item.sourceExcerpt } : {}),
      })),
    };
  }

  patchItem(id: string, raw: unknown): StewardLearningItem {
    const parsed = StewardLearningItemPatchSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '更新学习条目参数无效');
    }
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    const input = parsed.data;

    const updated = this.deps.store.runInTransaction(() => {
      const row = this.db.prepare('SELECT * FROM steward_learning_items WHERE id = ? AND host_id = ?').get(id, hostId) as Record<string, unknown> | undefined;
      if (!row) throw new StewardError(404, '学习条目不存在');
      const projectId = String(row.project_id);
      this.assertReadableProject(projectId);

      const at = this.nowIso();
      let nextStatus = String(row.status) as StewardLearningStatus;
      let nextTitle = input.title ? scrubText(input.title, 160) : String(row.title);
      let nextSummary = input.summary ? scrubText(input.summary, MAX_SUMMARY_CHARS) : String(row.summary);
      let nextExpires = input.expiresAt !== undefined
        ? (input.expiresAt ? Date.parse(input.expiresAt) : null)
        : (row.expires_at_ms != null ? Number(row.expires_at_ms) : null);
      if (input.expiresAt && !Number.isFinite(nextExpires)) {
        throw new StewardError(400, '过期时间格式无效');
      }
      let promotedMemoryId = typeof row.promoted_memory_id === 'string' && row.promoted_memory_id ? row.promoted_memory_id : null;

      if (input.action === 'confirm') {
        nextStatus = 'confirmed';
        // 确认当前条目时，把同项目同主题的其他待证/旧确认项标为 superseded
        this.db.prepare(`
          UPDATE steward_learning_items
          SET status = 'superseded', superseded_by = ?, updated_at = ?
          WHERE host_id = ? AND project_id = ? AND topic_key = ? AND id <> ? AND status IN ('proposed', 'confirmed')
        `).run(id, at, hostId, projectId, String(row.topic_key), id);
        if (input.promoteToMemory && this.deps.memory && !promotedMemoryId) {
          const mem = this.deps.memory.create({
            scope: 'project',
            projectId,
            kind: 'decision',
            status: 'confirmed',
            title: nextTitle,
            content: nextSummary,
            sourceLabel: `历史学习 · ${String(row.source_label)}`,
            sharedEnabled: true,
          });
          promotedMemoryId = mem.item?.id ?? null;
        }
      } else if (input.action === 'reject' || input.action === 'withdraw') {
        nextStatus = 'rejected';
        if (promotedMemoryId) {
          this.db.prepare('DELETE FROM steward_memories WHERE id = ? AND host_id = ?').run(promotedMemoryId, hostId);
          promotedMemoryId = null;
        }
        // 撤回或否决时写指纹墓碑防相同条目被重复导入复活
        this.db.prepare(`
          INSERT OR IGNORE INTO steward_learning_tombstones(host_id, project_id, fingerprint, source_hash, reason, created_at)
          VALUES (?, ?, ?, '', ?, ?)
        `).run(hostId, projectId, String(row.fingerprint), input.action, at);
      } else if (input.action === 'expire') {
        nextStatus = 'expired';
        nextExpires = this.now();
        if (promotedMemoryId) {
          this.db.prepare('DELETE FROM steward_memories WHERE id = ? AND host_id = ?').run(promotedMemoryId, hostId);
          promotedMemoryId = null;
        }
      } else if (input.action === 'correct') {
        if (!input.summary && !input.title) throw new StewardError(400, '请提供纠正后的标题或摘要');
        if (nextStatus === 'rejected') nextStatus = 'confirmed';
        if (promotedMemoryId) {
          this.db.prepare(`
            UPDATE steward_memories SET title = ?, content = ?, version = version + 1, updated_at = ?
            WHERE id = ? AND host_id = ?
          `).run(nextTitle, nextSummary, at, promotedMemoryId, hostId);
        }
      }

      const nextFingerprint = makeItemFingerprint(projectId, String(row.topic_key), nextTitle, nextSummary);
      this.db.prepare(`
        UPDATE steward_learning_items
        SET status = ?, title = ?, summary = ?, fingerprint = ?, promoted_memory_id = ?, expires_at_ms = ?, updated_at = ?
        WHERE id = ?
      `).run(nextStatus, nextTitle, nextSummary, nextFingerprint, promotedMemoryId, nextExpires, at, id);

      this.deps.store.recordStewardChanged('learning');
      const fresh = this.db.prepare('SELECT * FROM steward_learning_items WHERE id = ?').get(id) as Record<string, unknown>;
      return rowToItem(fresh, true);
    });

    this.invalidateCache();
    return updated;
  }

  /** 彻底遗忘单条学习记录：硬删明文、清理关联共享记忆、清空派生缓存、写入防复活墓碑。 */
  forgetItem(id: string, reason = 'user_deleted'): { deleted: true; id: string; tombstoned: true } {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    const result = this.deps.store.runInTransaction(() => {
      const row = this.db.prepare('SELECT * FROM steward_learning_items WHERE id = ? AND host_id = ?').get(id, hostId) as Record<string, unknown> | undefined;
      if (!row) throw new StewardError(404, '学习条目不存在');
      const projectId = String(row.project_id);
      const at = this.nowIso();
      if (typeof row.promoted_memory_id === 'string' && row.promoted_memory_id) {
        this.db.prepare('DELETE FROM steward_memories WHERE id = ? AND host_id = ?').run(row.promoted_memory_id, hostId);
      }
      this.db.prepare(`
        INSERT OR IGNORE INTO steward_learning_tombstones(host_id, project_id, fingerprint, source_hash, reason, created_at)
        VALUES (?, ?, ?, '', ?, ?)
      `).run(hostId, projectId, String(row.fingerprint), scrubText(reason, 80) || 'user_deleted', at);
      this.db.prepare('DELETE FROM steward_learning_items WHERE id = ? AND host_id = ?').run(id, hostId);
      this.deps.store.recordStewardChanged('learning');
      return { deleted: true as const, id, tombstoned: true as const };
    });
    this.invalidateCache();
    return result;
  }

  /** 彻底遗忘某个来源（如某历史会话或某份文档）：删除全部派生记录并写来源墓碑，重复扫描/导入绝不复活。 */
  forgetSource(raw: unknown): { deletedCount: number; tombstonedSource: true } {
    const parsed = StewardLearningForgetSourceSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '遗忘来源参数无效');
    }
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    const input = parsed.data;
    const sourceHash = makeSourceHash(input.sourceKind, input.sourceId);

    const out = this.deps.store.runInTransaction(() => {
      const rows = this.db.prepare(`
        SELECT id, fingerprint, promoted_memory_id FROM steward_learning_items
        WHERE host_id = ? AND project_id = ? AND source_kind = ? AND source_id = ?
      `).all(hostId, input.projectId, input.sourceKind, input.sourceId) as Array<{ id: string; fingerprint: string; promoted_memory_id?: string | null }>;
      const at = this.nowIso();
      const reason = scrubText(input.reason ?? 'source_forgotten', 80) || 'source_forgotten';
      for (const r of rows) {
        if (r.promoted_memory_id) {
          this.db.prepare('DELETE FROM steward_memories WHERE id = ? AND host_id = ?').run(r.promoted_memory_id, hostId);
        }
        this.db.prepare(`
          INSERT OR IGNORE INTO steward_learning_tombstones(host_id, project_id, fingerprint, source_hash, reason, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(hostId, input.projectId, r.fingerprint, sourceHash, reason, at);
      }
      // 即使当前尚未扫描到，也登记来源级墓碑，防止后续扫描学回
      this.db.prepare(`
        INSERT OR IGNORE INTO steward_learning_tombstones(host_id, project_id, fingerprint, source_hash, reason, created_at)
        VALUES (?, ?, '', ?, ?, ?)
      `).run(hostId, input.projectId, sourceHash, reason, at);

      const deleted = this.db.prepare(`
        DELETE FROM steward_learning_items
        WHERE host_id = ? AND project_id = ? AND source_kind = ? AND source_id = ?
      `).run(hostId, input.projectId, input.sourceKind, input.sourceId).changes;
      this.db.prepare(`
        DELETE FROM steward_learning_sources
        WHERE host_id = ? AND project_id = ? AND source_kind = ? AND source_id = ?
      `).run(hostId, input.projectId, input.sourceKind, input.sourceId);
      this.deps.store.recordStewardChanged('learning');
      return { deletedCount: Number(deleted), tombstonedSource: true as const };
    });

    this.invalidateCache();
    return out;
  }
}
