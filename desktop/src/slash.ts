/**
 * 驾驶舱统一 `/` 补全引擎、二级子菜单状态机、模糊排序与最近使用记录。
 * 纯函数 + 经 credentials.ts 的界面偏好轻量持久化（不含任何敏感凭证），便于全量单元测试。
 */
import { loadPreference, savePreference } from './credentials.js';
import type {
  CockpitSlashCatalog,
  SessionModelOption,
  SkillEngine,
  SlashCommandDescriptor,
  SlashSkillItem,
} from './cockpit.js';

export type SlashSubmenuKind = 'model' | 'effort' | 'mode';

export interface SlashTriggerMatch {
  /** 触发的 `/` 字符在文本中的索引 */
  start: number;
  /** 当前光标位置 */
  end: number;
  /** 紧跟 `/` 之后的原始文本（不含 `/`） */
  rawQuery: string;
  /** 是否位于整个文本行首（前置仅允许空白） */
  atLineStart: boolean;
  /** 若用户已输入 `/model xxx` / `/effort xxx` / `/mode xxx`，直接定位到对应子菜单与筛选词 */
  directSubmenu?: { kind: SlashSubmenuKind; filter: string };
}

export type SlashCandidate =
  | {
    kind: 'command';
    key: string;
    name: string;
    label: string;
    description: string;
    command: SlashCommandDescriptor;
    recent?: boolean;
    disabled?: boolean;
    disabledReason?: string;
  }
  | {
    kind: 'skill';
    key: string;
    name: string;
    label: string;
    description: string;
    skill: SlashSkillItem;
    recent?: boolean;
  };

export interface RecentModelPreset {
  model: string;
  label: string;
  effort?: string;
  usedAt: number;
}

const MAX_RECENT_SLASH = 5;
const MAX_RECENT_MODELS = 5;

const EFFORT_LABELS: Record<string, string> = {
  low: '轻度',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: 'Max',
  ultra: 'Ultra',
  default: '默认',
};

export function effortDisplayLabel(level: string): string {
  return EFFORT_LABELS[level.trim().toLowerCase()] ?? level;
}

/**
 * 解析输入框光标前的 `/` 触发段：
 * - 仅在文本起点或紧跟空白后触发；
 * - 遇第二个 `/`（如 `/Users/Apple/...`、`/api/v1/cockpit`）自动返回 undefined 退出补全；
 * - 支持行首 `/model opus`、`/effort high`、`/mode auto` 直接下钻子菜单实时过滤。
 */
export function detectSlashTrigger(text: string, cursor: number): SlashTriggerMatch | undefined {
  if (cursor < 1 || cursor > text.length) return undefined;
  const before = text.slice(0, cursor);

  // 优先识别行首带空格参数的二级子菜单指令（例如 "/model opus"、"/MODEL "）
  const direct = /^(\s*)\/(model|effort|mode)\s+([^\n]*)$/i.exec(before);
  if (direct) {
    const filter = direct[3];
    if (filter.includes('/')) return undefined;
    return {
      start: direct[1].length,
      end: cursor,
      rawQuery: `${direct[2]} ${filter}`,
      atLineStart: true,
      directSubmenu: { kind: direct[2].toLowerCase() as SlashSubmenuKind, filter: filter.trim() },
    };
  }

  // 查找光标前最近的空白边界
  let tokenStart = cursor;
  while (tokenStart > 0 && !/\s/.test(before[tokenStart - 1])) tokenStart--;
  const token = before.slice(tokenStart);
  if (!token.startsWith('/')) return undefined;
  const rawQuery = token.slice(1);
  // 含第二个 `/`（路径）或非法字符时退出补全
  if (rawQuery.includes('/')) return undefined;
  if (rawQuery.length > 0 && !/^[A-Za-z0-9_.:-]+$/.test(rawQuery)) return undefined;

  const prefixBeforeToken = before.slice(0, tokenStart);
  const atLineStart = prefixBeforeToken.trim().length === 0;
  return { start: tokenStart, end: cursor, rawQuery, atLineStart };
}

export const SKILL_TOKEN_BOUNDARY_RE = /(^|\s)(\/([A-Za-z0-9_.:-]+))(?=\s|$|[，。！？、,;；:：)])/g;

const SKILL_CANDIDATE = new RegExp(SKILL_TOKEN_BOUNDARY_RE.source);
const LEADING_NATIVE_COMMAND = /^\/([A-Za-z0-9_.:-]+)(?:\s+([\s\S]*))?$/;

export function hasSkillCandidate(text: string): boolean {
  return text.includes('/') && SKILL_CANDIDATE.test(text) && !parseLeadingGoalCommand(text);
}

export function hasNativeCommandCandidate(text: string): boolean {
  return LEADING_NATIVE_COMMAND.test(text.trim()) && !parseLeadingGoalCommand(text);
}

export type ComposerSegment =
  | { kind: 'text'; text: string; start: number; end: number }
  | { kind: 'skill'; text: string; skill: SlashSkillItem; start: number; end: number };

/**
 * 将纯文本按命中的有效 Skill 切分为「普通文本 / 行内高亮 Skill」片段。
 * 当提供 `activeCursor` 时，若光标正落在某个 `/skill` 词内或紧贴其右端（用户可能仍在继续输入更长词或路径），
 * 暂不将其折叠为行内技能节点，待输入分隔符、从浮层选中或失焦后再折叠。
 */
export type LeadingGoalCommand =
  | { action: 'inspect' }
  | { action: 'set'; objective: string }
  | { action: 'clear' }
  | { action: 'pause' }
  | { action: 'resume' };

const GOAL_CLEAR_WORDS = new Set(['clear', 'stop', 'cancel', 'off']);

/**
 * 解析行首独占的 `/goal` 指令（必须位于整段正文起始处，前置仅允许空白）：
 * - `/goal`（无参数）→ `inspect`（展开/聚焦目标条）
 * - `/goal clear|stop|cancel|off` → `clear`
 * - `/goal pause` → `pause`（仅 Codex）
 * - `/goal resume` → `resume`（仅 Codex）
 * - `/goal <目标描述>` → `set`
 * 行中出现的 `/goal`、或 `/goal-foo` 均不命中，避免误伤普通文本或自定义技能。
 */
export function parseLeadingGoalCommand(text: string): LeadingGoalCommand | undefined {
  const match = /^\s*\/goal(?=$|\s)([\s\S]*)$/i.exec(text);
  if (!match) return undefined;
  const rest = match[1].trim();
  if (!rest) return { action: 'inspect' };
  const lower = rest.toLowerCase();
  if (GOAL_CLEAR_WORDS.has(lower)) return { action: 'clear' };
  if (lower === 'pause') return { action: 'pause' };
  if (lower === 'resume') return { action: 'resume' };
  return { action: 'set', objective: rest };
}

export function segmentTextWithSkills(
  text: string,
  skills: readonly SlashSkillItem[],
  options?: { activeCursor?: number; leadingBoundary?: boolean; trailingChar?: string },
): ComposerSegment[] {
  if (!text) return [];
  if (!skills.length) return [{ kind: 'text', text, start: 0, end: text.length }];
  if ((options?.leadingBoundary ?? true) && parseLeadingGoalCommand(text)) {
    return [{ kind: 'text', text, start: 0, end: text.length }];
  }

  const byName = new Map(skills.map(skill => [skill.name.toLowerCase(), skill]));
  const leadingBoundary = options?.leadingBoundary ?? true;
  const trailingChar = options?.trailingChar ?? '';
  const activeCursor = options?.activeCursor;
  const re = new RegExp(SKILL_TOKEN_BOUNDARY_RE.source, 'g');
  const segments: ComposerSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const lead = match[1];
    const rawToken = match[2];
    const tokenName = match[3];
    const tokenStart = match.index + lead.length;
    const tokenEnd = tokenStart + rawToken.length;

    if (tokenStart === 0 && !leadingBoundary) continue;
    if (tokenEnd === text.length && trailingChar && !/^[\s，。！？、,;；:：)]$/.test(trailingChar)) continue;
    const hit = byName.get(tokenName.toLowerCase());
    if (!hit) continue;
    if (activeCursor !== undefined && activeCursor >= tokenStart && activeCursor <= tokenEnd) continue;

    if (tokenStart > lastIndex) {
      segments.push({ kind: 'text', text: text.slice(lastIndex, tokenStart), start: lastIndex, end: tokenStart });
    }
    segments.push({ kind: 'skill', text: rawToken, skill: hit, start: tokenStart, end: tokenEnd });
    lastIndex = tokenEnd;
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', text: text.slice(lastIndex), start: lastIndex, end: text.length });
  }
  return segments;
}

/** 从文本中提取所有精确命中当前有效 Skill 列表的 `/skill-name` 引用（去重并保持出现顺序）；命中行首 `/goal` 时直接跳过 */
export function extractMatchedSkills(text: string, skills: readonly SlashSkillItem[]): SlashSkillItem[] {
  if (!text || !skills.length || parseLeadingGoalCommand(text)) return [];
  const byName = new Map(skills.map(skill => [skill.name.toLowerCase(), skill]));
  const matched: SlashSkillItem[] = [];
  const seen = new Set<string>();
  const re = new RegExp(SKILL_TOKEN_BOUNDARY_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const token = m[3];
    if (token.includes('/')) continue;
    const hit = byName.get(token.toLowerCase());
    if (!hit || seen.has(hit.name.toLowerCase())) continue;
    seen.add(hit.name.toLowerCase());
    matched.push(hit);
  }
  return matched;
}

/** 从输入框正文移除指定的 `/skill-name` token，并清理多余空白 */
export function removeSkillToken(text: string, skillName: string): string {
  const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|\\s)\\/${escaped}(?=\\s|$|[，。！？、,;；:：)])`, 'gi');
  return text.replace(re, (_match, lead: string) => lead).replace(/[ \t]{2,}/g, ' ').replace(/^\s+/, '');
}

/** 检测整条待发送文本是否为行首原生命令（如 `/compact` 或 `/review base:main`） */
export function parseLeadingNativeCommand(
  text: string,
  commands: readonly SlashCommandDescriptor[],
): { command: SlashCommandDescriptor; args?: string } | undefined {
  const trimmed = text.trim();
  const match = LEADING_NATIVE_COMMAND.exec(trimmed);
  if (!match) return undefined;
  const name = match[1].toLowerCase();
  // `/goal` 由专门的 parseLeadingGoalCommand + 目标模式 API 承接，绝不误入通用原生命令通道
  if (name === 'goal') return undefined;
  const hit = commands.find(cmd => cmd.category === 'engine_native' && cmd.name.toLowerCase() === name);
  if (!hit) return undefined;
  const args = match[2]?.trim();
  return { command: hit, ...(args ? { args } : {}) };
}

function scoreMatch(query: string, name: string, label: string, description: string): number {
  const q = query.toLowerCase();
  const n = name.toLowerCase();
  const l = label.toLowerCase();
  const d = description.toLowerCase();
  if (n === q || l === q) return 1000;
  if (n.startsWith(q)) return 800 - (n.length - q.length);
  if (l.startsWith(q)) return 750 - (l.length - q.length);
  const idxN = n.indexOf(q);
  if (idxN >= 0) return 600 - idxN * 2;
  const idxL = l.indexOf(q);
  if (idxL >= 0) return 550 - idxL * 2;
  const idxD = d.indexOf(q);
  if (idxD >= 0) return 300 - Math.min(idxD, 200);
  // 简单子序列匹配（方便敲首字母如 gm 匹配 grill-me）
  let qi = 0;
  for (let i = 0; i < n.length && qi < q.length; i++) if (n[i] === q[qi]) qi++;
  if (qi === q.length) return 200;
  return 0;
}

export interface RankCandidatesParams {
  catalog?: CockpitSlashCatalog;
  query: string;
  atLineStart: boolean;
  running: boolean;
  canEditModel: boolean;
  canEditEffort: boolean;
  canEditPermission: boolean;
  recentKeys?: readonly string[];
  modelDisabledReason?: string;
  effortDisabledReason?: string;
}

export interface RankedSlashSection {
  id: 'recent' | 'commands' | 'project' | 'skills';
  title: string;
  items: SlashCandidate[];
}

export function buildSlashSections(params: RankCandidatesParams): RankedSlashSection[] {
  const { catalog, query, atLineStart, running, canEditModel, canEditEffort, canEditPermission, recentKeys = [] } = params;
  if (!catalog) return [];
  const cleanQuery = query.trim();

  const commandCandidates: SlashCandidate[] = atLineStart
    ? catalog.commands.map(command => {
      let disabled = false;
      let disabledReason: string | undefined;
      if (command.category === 'ui_submenu') {
        if (command.submenuKind === 'model' && !canEditModel) {
          disabled = true;
          disabledReason = params.modelDisabledReason || '当前会话暂不支持切换模型';
        } else if (command.submenuKind === 'effort' && !canEditEffort) {
          disabled = true;
          disabledReason = params.effortDisabledReason || '当前模型不支持调节思考强度';
        } else if (command.submenuKind === 'mode' && !canEditPermission) {
          disabled = true;
          disabledReason = '当前状态暂不可切换权限模式';
        }
      } else if (command.blockedWhileRunning && running) {
        disabled = true;
        disabledReason = '等待当前轮结束';
      }
      return {
        kind: 'command' as const,
        key: `cmd:${command.name}`,
        name: command.name,
        label: command.label,
        description: command.description,
        command,
        ...(disabled ? { disabled: true, ...(disabledReason ? { disabledReason } : {}) } : {}),
      };
    })
    : [];

  const skillCandidates: SlashCandidate[] = catalog.skills.map(skill => ({
    kind: 'skill' as const,
    key: `skill:${skill.name}`,
    name: skill.name,
    label: skill.displayName || skill.name,
    description: skill.shortDescription || skill.description,
    skill,
  }));

  if (cleanQuery) {
    const scored: Array<{ item: SlashCandidate; score: number }> = [];
    for (const item of [...commandCandidates, ...skillCandidates]) {
      const score = scoreMatch(cleanQuery, item.name, item.label, item.description);
      if (score <= 0) continue;
      // 同分时命令排在技能之前，项目级 Skill 略优先于全局
      const tieBreak = item.kind === 'command' ? 30 : item.skill.scope === 'project' ? 15 : 0;
      scored.push({ item, score: score + tieBreak });
    }
    scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
    const commands = scored.filter(entry => entry.item.kind === 'command').map(entry => entry.item);
    const skills = scored.filter(entry => entry.item.kind === 'skill').map(entry => entry.item);
    const sections: RankedSlashSection[] = [];
    if (commands.length) sections.push({ id: 'commands', title: '命令', items: commands });
    if (skills.length) sections.push({ id: 'skills', title: '技能', items: skills });
    return sections;
  }

  // 无关键词：最近常用 → 命令（仅行首）→ 项目级 Skill → 全局 / 插件 / 内置 Skill
  const allByKey = new Map<string, SlashCandidate>();
  for (const item of [...commandCandidates, ...skillCandidates]) allByKey.set(item.key, item);

  const recentItems: SlashCandidate[] = [];
  const usedInRecent = new Set<string>();
  for (const key of recentKeys.slice(0, MAX_RECENT_SLASH)) {
    const hit = allByKey.get(key);
    if (!hit) continue;
    recentItems.push({ ...hit, recent: true });
    usedInRecent.add(hit.key);
  }

  const remainingCommands = commandCandidates.filter(item => !usedInRecent.has(item.key));
  const projectSkills = skillCandidates.filter(item => item.kind === 'skill' && item.skill.scope === 'project' && !usedInRecent.has(item.key));
  const otherSkills = skillCandidates.filter(item => item.kind === 'skill' && item.skill.scope !== 'project' && !usedInRecent.has(item.key));

  const sections: RankedSlashSection[] = [];
  if (recentItems.length) sections.push({ id: 'recent', title: '最近常用', items: recentItems });
  if (remainingCommands.length) sections.push({ id: 'commands', title: '命令', items: remainingCommands });
  if (projectSkills.length) sections.push({ id: 'project', title: '项目技能', items: projectSkills });
  if (otherSkills.length) sections.push({ id: 'skills', title: '可用技能', items: otherSkills });
  return sections;
}

export function loadRecentSlashKeys(engine: string): string[] {
  const all = loadPreference<Record<string, string[]>>('recentSlash', {});
  const list = all[engine];
  return Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string').slice(0, MAX_RECENT_SLASH) : [];
}

export function recordRecentSlashKey(engine: string, key: string): void {
  const all = loadPreference<Record<string, string[]>>('recentSlash', {});
  const prev = Array.isArray(all[engine]) ? all[engine] : [];
  all[engine] = [key, ...prev.filter(item => item !== key)].slice(0, MAX_RECENT_SLASH);
  savePreference('recentSlash', all);
}

export function loadRecentModels(engine: string): RecentModelPreset[] {
  const all = loadPreference<Record<string, RecentModelPreset[]>>('recentModels', {});
  const list = all[engine];
  return Array.isArray(list)
    ? list.filter(item => Boolean(item && typeof item.model === 'string' && item.model)).slice(0, MAX_RECENT_MODELS)
    : [];
}

export function recordRecentModel(engine: string, preset: { model: string; label: string; effort?: string }): void {
  if (!preset.model || preset.model === 'default') return;
  const all = loadPreference<Record<string, RecentModelPreset[]>>('recentModels', {});
  const prev = Array.isArray(all[engine]) ? all[engine] : [];
  const effortClean = preset.effort && preset.effort !== 'default' ? preset.effort : undefined;
  const next: RecentModelPreset = {
    model: preset.model,
    label: preset.label || preset.model,
    ...(effortClean ? { effort: effortClean } : {}),
    usedAt: Date.now(),
  };
  all[engine] = [
    next,
    ...prev.filter(item => !(item.model === next.model && (item.effort ?? '') === (next.effort ?? ''))),
  ].slice(0, MAX_RECENT_MODELS);
  savePreference('recentModels', all);
}

export function filterModelOptions(options: readonly SessionModelOption[], filter: string): SessionModelOption[] {
  const q = filter.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(opt => opt.value.toLowerCase().includes(q) || opt.label.toLowerCase().includes(q));
}

export function scopeBadgeLabel(scope: SlashSkillItem['scope'] | string, overridesGlobal?: boolean): string {
  if (overridesGlobal) return '项目覆盖';
  if (scope === 'project') return '项目';
  if (scope === 'plugin') return '插件';
  if (scope === 'builtin') return '内置';
  return '全局';
}

export function engineSkillDisplayName(engine: SkillEngine | string): string {
  return engine === 'agy' ? 'Antigravity' : engine === 'codex' ? 'Codex' : 'Claude';
}
