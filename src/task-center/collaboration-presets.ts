/**
 * 驾驶舱协作分工预设存储（MA-03 / SQLite v67 `collaboration_presets`）。
 *
 * 允许用户把高频的多 Agent 分工组合保存为一键预设（如「Claude 主写 + Codex / DSH 复核」），
 * 并在协作策略面板直接一键套用。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export class CollaborationPresetError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'CollaborationPresetError';
  }
}

export interface CollaborationPresetSlot {
  role: string;
  agentId?: string;
  engine: string;
  model?: string;
  effort?: string;
  mode?: 'readonly' | 'write';
}

export interface CollaborationPresetRecord {
  id: string;
  name: string;
  label?: string;
  description?: string;
  primaryEngine?: string;
  strategy: 'auto' | 'verify' | 'dual_review';
  defaultScope: 'turn' | 'session';
  slots: CollaborationPresetSlot[];
  isBuiltin: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface CollaborationPresetInput {
  id?: string;
  name?: string;
  label?: string;
  description?: string;
  primaryEngine?: string;
  strategy?: 'auto' | 'verify' | 'dual_review';
  defaultScope?: 'turn' | 'session';
  slots: CollaborationPresetSlot[];
  sortOrder?: number;
}

interface RawPresetRow {
  id: string;
  label: string;
  strategy: string;
  default_scope: string;
  reviewers_json: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

const DEFAULT_BUILTIN_PRESETS: ReadonlyArray<{
  id: string;
  name: string;
  description: string;
  primaryEngine: string;
  strategy: 'auto' | 'verify' | 'dual_review';
  defaultScope: 'turn' | 'session';
  slots: CollaborationPresetSlot[];
  sortOrder: number;
}> = [
  {
    id: 'builtin-dual-sota',
    name: 'Claude 主写 + Codex / DSH 复核',
    description: '高风险改动由 Claude 主控实现，Codex 与 DeepSeek DSH 并行只读双核复核',
    primaryEngine: 'claude-code',
    strategy: 'dual_review',
    defaultScope: 'turn',
    slots: [
      { role: '逻辑与回归复核', engine: 'codex', mode: 'readonly' },
      { role: '深度边界排查', engine: 'dsh', mode: 'readonly' },
    ],
    sortOrder: 10,
  },
  {
    id: 'builtin-verify-codex',
    name: '单核兜底校验（Codex）',
    description: '主会话完成后由 Codex 独立只读复核测试与边界条件',
    primaryEngine: 'claude-code',
    strategy: 'verify',
    defaultScope: 'turn',
    slots: [{ role: '独立只读校验', engine: 'codex', mode: 'readonly' }],
    sortOrder: 20,
  },
  {
    id: 'builtin-cn-fast',
    name: '国产双引擎快审（DSH + CodeBuddy）',
    description: '国产主力协作组合，由 DeepSeek DSH 与腾讯 CodeBuddy 并行只读快审代码与边界',
    primaryEngine: 'omp',
    strategy: 'dual_review',
    defaultScope: 'turn',
    slots: [
      { role: '深度排查', engine: 'dsh', mode: 'readonly' },
      { role: '实现审查', engine: 'codebuddy', mode: 'readonly' },
    ],
    sortOrder: 30,
  },
];

const BUILTIN_PRESET_IDS = new Set(DEFAULT_BUILTIN_PRESETS.map(p => p.id));

interface StoredReviewersPayload {
  slots: CollaborationPresetSlot[];
  description?: string;
  primaryEngine?: string;
}

function encodeReviewersJson(payload: StoredReviewersPayload): string {
  return JSON.stringify({
    slots: payload.slots,
    ...(payload.description ? { description: payload.description } : {}),
    ...(payload.primaryEngine ? { primaryEngine: payload.primaryEngine } : {}),
  });
}

function decodeReviewersJson(rawJson: string): StoredReviewersPayload {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed)) {
      return { slots: normalizeSlots(parsed) };
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      return {
        slots: normalizeSlots(obj.slots ?? obj.reviewers),
        ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
        ...(typeof obj.primaryEngine === 'string' && obj.primaryEngine.trim() ? { primaryEngine: obj.primaryEngine.trim() } : {}),
      };
    }
  } catch { /* empty */ }
  return { slots: [] };
}

function normalizeSlots(raw: unknown): CollaborationPresetSlot[] {
  if (!Array.isArray(raw)) return [];
  const out: CollaborationPresetSlot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const engine = typeof obj.engine === 'string' ? obj.engine.trim() : '';
    const role = typeof obj.role === 'string' && obj.role.trim() ? obj.role.trim().slice(0, 60) : '协作者';
    if (!engine) continue;
    out.push({
      role,
      engine,
      ...(typeof obj.agentId === 'string' && obj.agentId.trim() ? { agentId: obj.agentId.trim() } : {}),
      ...(typeof obj.model === 'string' && obj.model.trim() ? { model: obj.model.trim() } : {}),
      ...(typeof obj.effort === 'string' && obj.effort.trim() ? { effort: obj.effort.trim() } : {}),
      ...(obj.mode === 'write' || obj.mode === 'readonly' ? { mode: obj.mode } : { mode: 'readonly' }),
    });
  }
  return out;
}

function rowToPreset(row: RawPresetRow): CollaborationPresetRecord {
  const decoded = decodeReviewersJson(row.reviewers_json);
  const strategy = row.strategy === 'verify' || row.strategy === 'dual_review' ? row.strategy : 'auto';
  const defaultScope = row.default_scope === 'session' ? 'session' : 'turn';
  return {
    id: row.id,
    name: row.label,
    label: row.label,
    ...(decoded.description ? { description: decoded.description } : {}),
    ...(decoded.primaryEngine ? { primaryEngine: decoded.primaryEngine } : {}),
    strategy,
    defaultScope,
    slots: decoded.slots,
    isBuiltin: BUILTIN_PRESET_IDS.has(row.id),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CollaborationPresetStore {
  constructor(private readonly db: DatabaseSync) {
    this.seedBuiltinsIfEmpty();
  }

  private seedBuiltinsIfEmpty(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM collaboration_presets').get() as { cnt: number } | undefined;
    if ((countRow?.cnt ?? 0) > 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO collaboration_presets (
        id, label, strategy, default_scope, reviewers_json, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const preset of DEFAULT_BUILTIN_PRESETS) {
      stmt.run(
        preset.id,
        preset.name,
        preset.strategy,
        preset.defaultScope,
        encodeReviewersJson({
          slots: preset.slots,
          description: preset.description,
          primaryEngine: preset.primaryEngine,
        }),
        preset.sortOrder,
        now,
        now,
      );
    }
  }

  listPresets(): CollaborationPresetRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM collaboration_presets ORDER BY sort_order ASC, created_at ASC',
    ).all() as unknown as RawPresetRow[];
    return rows.map(rowToPreset);
  }

  getPreset(id: string): CollaborationPresetRecord | undefined {
    const row = this.db.prepare('SELECT * FROM collaboration_presets WHERE id = ?').get(id) as unknown as RawPresetRow | undefined;
    return row ? rowToPreset(row) : undefined;
  }

  createPreset(input: CollaborationPresetInput): CollaborationPresetRecord {
    const name = (input.name ?? input.label)?.trim();
    if (!name || name.length > 80) throw new CollaborationPresetError(400, '预设名称须为 1–80 个字符');
    const slots = normalizeSlots(input.slots);
    if (slots.length === 0) throw new CollaborationPresetError(400, '协作预设至少需要 1 个协作者槽位');
    const strategy = input.strategy === 'verify' || input.strategy === 'dual_review' ? input.strategy : 'auto';
    const defaultScope = input.defaultScope === 'session' ? 'session' : 'turn';
    const rawId = input.id?.trim();
    if (rawId && !PRESET_ID_PATTERN.test(rawId)) {
      throw new CollaborationPresetError(400, '预设 ID 仅支持字母、数字、连字符和下划线（最多 64 字符）');
    }
    const id = rawId || `preset-${randomUUID().slice(0, 8)}`;
    if (this.getPreset(id)) {
      throw new CollaborationPresetError(409, `协作预设已存在：${id}`);
    }
    const now = new Date().toISOString();
    const maxOrder = (this.db.prepare('SELECT MAX(sort_order) AS m FROM collaboration_presets').get() as { m: number | null } | undefined)?.m ?? 100;
    const sortOrder = typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder) ? Math.trunc(input.sortOrder) : maxOrder + 10;
    this.db.prepare(`
      INSERT INTO collaboration_presets (
        id, label, strategy, default_scope, reviewers_json, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      name,
      strategy,
      defaultScope,
      encodeReviewersJson({
        slots,
        description: input.description?.trim() || undefined,
        primaryEngine: input.primaryEngine?.trim() || undefined,
      }),
      sortOrder,
      now,
      now,
    );
    return this.getPreset(id)!;
  }

  updatePreset(id: string, patch: Partial<CollaborationPresetInput>): CollaborationPresetRecord {
    const existing = this.getPreset(id);
    if (!existing) throw new CollaborationPresetError(404, `协作预设不存在：${id}`);
    const nextLabel = patch.name !== undefined ? patch.name : patch.label;
    const name = nextLabel !== undefined ? nextLabel.trim() : existing.name;
    if (!name || name.length > 80) throw new CollaborationPresetError(400, '预设名称须为 1–80 个字符');
    const slots = patch.slots !== undefined ? normalizeSlots(patch.slots) : existing.slots;
    if (slots.length === 0) throw new CollaborationPresetError(400, '协作预设至少需要 1 个协作者槽位');
    const strategy = patch.strategy !== undefined
      ? (patch.strategy === 'verify' || patch.strategy === 'dual_review' ? patch.strategy : 'auto')
      : existing.strategy;
    const defaultScope = patch.defaultScope !== undefined
      ? (patch.defaultScope === 'session' ? 'session' : 'turn')
      : existing.defaultScope;
    const description = patch.description !== undefined ? (patch.description.trim() || undefined) : existing.description;
    const primaryEngine = patch.primaryEngine !== undefined ? (patch.primaryEngine.trim() || undefined) : existing.primaryEngine;
    const sortOrder = typeof patch.sortOrder === 'number' && Number.isFinite(patch.sortOrder) ? Math.trunc(patch.sortOrder) : existing.sortOrder;
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE collaboration_presets
      SET label = ?, strategy = ?, default_scope = ?, reviewers_json = ?, sort_order = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name,
      strategy,
      defaultScope,
      encodeReviewersJson({ slots, description, primaryEngine }),
      sortOrder,
      now,
      id,
    );
    return this.getPreset(id)!;
  }

  deletePreset(id: string): { deleted: true; id: string } {
    const existing = this.getPreset(id);
    if (!existing) throw new CollaborationPresetError(404, `协作预设不存在：${id}`);
    if (existing.isBuiltin) throw new CollaborationPresetError(400, '内置协作预设不可删除');
    this.db.prepare('DELETE FROM collaboration_presets WHERE id = ?').run(id);
    return { deleted: true, id };
  }
}
