/**
 * 本机驾驶舱三引擎（Claude Code / Codex / agy）的 Skill 发现、诊断、分层启停与统一 `/` 目录。
 *
 * 设计约束（见 docs/superpowers/specs/2026-11-24-cockpit-skills-and-slash-commands-design.md）：
 * 1. 尊重各 CLI 原生目录为真相源，绝不搬动、重命名或破坏用户原有 SKILL.md 文件；
 * 2. agy 探测仅做只读磁盘扫描，绝不调用 session/new，零空会话污染；运行中通过 ACP available_commands_update 校准；
 * 3. 三引擎启停按真实能力分层：Codex 走原生 skills/config/write；Claude 走偃师禁用清单（--disallowedTools）；
 *    agy 单条仅支持在 / 菜单中隐藏并如实标注边界。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { listDescendantPids, processAlive, processStartedAt, type ProcessDescendant } from './process-identity.js';
import { resolveCodexCommand } from './codex-bin.js';
import type { SessionModelEngine } from './session-model.js';
import { withSystemProxyEnv } from './system-proxy.js';

export type SkillEngine = SessionModelEngine;
export const SKILL_SUPPORTED_ENGINES = ['claude-code', 'codex', 'agy'] as const;
export type NativeSkillEngine = typeof SKILL_SUPPORTED_ENGINES[number];
export function isSkillSupportedEngine(engine: string): engine is NativeSkillEngine {
  return engine === 'claude-code' || engine === 'codex' || engine === 'agy';
}

export type SkillScope = 'project' | 'user' | 'plugin' | 'builtin';
export type SkillOrigin =
  | 'user_installed'
  | 'project_repo'
  | 'third_party_plugin'
  | 'agent_builtin'
  | 'system_managed'
  | 'armil_bundled'
  | 'unknown';
export type SkillToggleCapability =
  | 'native_global'
  | 'cockpit_session'
  | 'menu_hide_only';

/** 管理视图是否应展示该 Skill（Q2=A：隐藏全部 Agent 内置/系统自带、Armil 内置及未知内置来源，保留外部安装、外部插件与项目仓库技能） */
export function isManagedSkillOrigin(origin: SkillOrigin | undefined, scope: SkillScope): boolean {
  if (scope === 'builtin') return false;
  if (origin === 'agent_builtin' || origin === 'system_managed' || origin === 'armil_bundled' || origin === 'unknown') {
    return false;
  }
  return true;
}

export interface SkillExtraFile {
  relativePath: string;
  kind: 'reference' | 'script' | 'example' | 'resource' | 'other';
  size: number;
}

export interface SkillShadowRef {
  id: string;
  scope: SkillScope;
  originPath: string;
}

export interface DiscoveredSkill {
  id: string;
  engine: SkillEngine;
  name: string;
  displayName?: string;
  description: string;
  shortDescription?: string;
  scope: SkillScope;
  /** 独立来源分类，用于区分用户外部安装、项目仓库、第三方插件与各类内置/系统自带技能 */
  origin?: SkillOrigin;
  /** 发现时的路径（目录或 SKILL.md，可能是软链） */
  originPath: string;
  /** realpath 解析后的真实目录（或单文件命令的真实路径） */
  resolvedPath: string;
  /** 实际 SKILL.md / 命令文件路径（Codex UserInput.skill 使用） */
  entryFilePath: string;
  /** Codex skills/list 返回的原始 path（未经 realpath 展开，用于 skills/config/write 精确写回） */
  nativePath?: string;
  isSymlink: boolean;
  projectId?: string;
  pluginId?: string;
  enabled: boolean;
  hiddenInMenu: boolean;
  toggleCapability: SkillToggleCapability;
  shadowedBy?: SkillShadowRef;
  shadows?: SkillShadowRef[];
  loadError?: string;
  extraFiles?: SkillExtraFile[];
  argumentHint?: string;
}

export interface SkillDiagnosticError {
  engine: SkillEngine;
  path: string;
  message: string;
  origin?: SkillOrigin;
}

export type SlashCommandCategory = 'ui_submenu' | 'engine_native';

export interface SlashCommandDescriptor {
  name: string;
  label: string;
  description: string;
  category: SlashCommandCategory;
  submenuKind?: 'model' | 'effort' | 'mode';
  requiresActiveSession: boolean;
  blockedWhileRunning: boolean;
  argumentHint?: string;
  isMaintenanceCommand: boolean;
  probeVerified: boolean;
}

export interface SkillEngineSummary {
  probedAt?: string;
  refreshing?: boolean;
  error?: string;
  /** 技能目录内容版本（与 /api/v1/cockpit 引擎状态的 skillVersion 同口径），桌面端据此判断列表是否过期 */
  skillVersion?: string;
  counts: {
    total: number;
    enabled: number;
    disabled: number;
    errors: number;
    shadowed: number;
  };
}

export interface CockpitSkillsSnapshot {
  projects: Array<{ id: string; name: string }>;
  selectedProjectId?: string;
  engines: Record<SkillEngine, SkillEngineSummary>;
  skills: DiscoveredSkill[];
  diagnostics: SkillDiagnosticError[];
}

export interface SlashSkillItem {
  id: string;
  name: string;
  displayName?: string;
  description: string;
  shortDescription?: string;
  scope: SkillScope;
  originPath: string;
  resolvedPath: string;
  entryFilePath: string;
  pluginId?: string;
  argumentHint?: string;
  overridesGlobal?: boolean;
}

export interface CockpitSlashCatalog {
  engine: SkillEngine;
  skills: SlashSkillItem[];
  commands: SlashCommandDescriptor[];
  catalogVersion: string;
}

export interface SkillContentResult {
  skillId: string;
  file: string;
  content: string;
  size: number;
  truncated?: boolean;
  resolvedPath: string;
  rootPath: string;
}

export interface SkillToggleResult {
  skill: DiscoveredSkill;
  effectScope: SkillToggleCapability;
  notice?: string;
}

export interface SkillRef {
  name: string;
  path: string;
  displayName?: string;
  scope?: SkillScope;
}

export interface RuntimeCommandInfo {
  name: string;
  description?: string;
  argumentHint?: string;
}

interface CodexSkillRow {
  name: string;
  description: string;
  shortDescription?: string | null;
  path: string;
  scope: 'user' | 'repo' | 'system' | 'admin' | string;
  enabled: boolean;
  pluginId?: string | null;
  interface?: {
    displayName?: string | null;
    shortDescription?: string | null;
  } | null;
}

interface CodexSkillsProbeResult {
  skills: CodexSkillRow[];
  errors: Array<{ path: string; message: string }>;
}

interface ClaudeCommandsProbeResult {
  commands: RuntimeCommandInfo[];
}

interface PersistedSkillPrefs {
  version: number;
  claudeDisabledSkills: string[];
  codexHiddenSkills: string[];
  agyHiddenSkills: string[];
  updatedAt: string;
}

interface PersistedSkillCache {
  codex?: {
    probedAt?: string;
    cwd?: string;
    skills: CodexSkillRow[];
    errors: Array<{ path: string; message: string }>;
    error?: string;
  };
  claude?: {
    probedAt?: string;
    commands: RuntimeCommandInfo[];
    runtimeSlashCommands?: string[];
    runtimeSkills?: string[];
    error?: string;
  };
  agy?: {
    probedAt?: string;
    runtimeCommands: RuntimeCommandInfo[];
    error?: string;
  };
}

export interface SkillProjectInfo {
  id: string;
  name: string;
  workspaceDir: string;
}

export interface LocalSkillCatalogOptions {
  claudeCommand?: string[];
  codexCommand?: string[];
  agyCommand?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  watchIntervalMs?: number;
  watchDebounceMs?: number;
  probeCodex?: (cwds: string[]) => Promise<CodexSkillsProbeResult | undefined>;
  toggleCodex?: (params: { path?: string; name?: string; enabled: boolean }) => Promise<{ effectiveEnabled: boolean }>;
  probeClaude?: (cwd?: string) => Promise<ClaudeCommandsProbeResult | undefined>;
}

const CACHE_FILE = 'local-skill-catalog.json';
const PREFS_FILE = 'cockpit-skill-prefs.json';
const PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_WATCH_INTERVAL_MS = 3_000;
const DEFAULT_WATCH_DEBOUNCE_MS = 2_500;
const MAX_CONTENT_BYTES = 256 * 1024;
const MAX_EXTRA_FILES = 50;
const MAX_MANIFEST_ENTRIES = 32;
const MAX_SCAN_CACHE_ENTRIES = 32;

const SCOPE_PRIORITY: Record<SkillScope, number> = {
  project: 4,
  plugin: 3,
  user: 2,
  builtin: 1,
};

/** 已被第一层 UI 联动子菜单接管的命令名，不重复作为引擎原生命令出现 */
export const UI_SUBMENU_COMMAND_NAMES = new Set(['model', 'effort', 'mode', 'permissions', 'fast']);

/** 纯 TUI 交互命令黑名单（无头协议下无效或会异常） */
const TUI_ONLY_COMMANDS = new Set([
  'vim', 'theme', 'login', 'logout', 'statusline', 'terminal-setup', 'help', 'exit', 'quit',
  'config', 'doctor', 'mcp', 'hooks', 'ide', 'bug', 'memory', 'init', 'permissions',
  'add-dir', 'agents', 'chrome', 'desktop', 'install-github-app', 'keybindings', 'plugin', 'plugins',
  'release-notes', 'rename', 'resume', 'rewind', 'sandbox', 'settings', 'skills', 'status',
  'stickers', 'tasks', 'teleport', 'todos', 'upgrade', 'usage', 'voice', 'export', 'copy',
  'color', 'branch', 'fork', 'diff', 'undo', 'redo', 'auth', 'about', 'feedback', 'reload',
]);

/** 经无头协议设计核验的原生命令白名单及元数据 */
const CLAUDE_VERIFIED_NATIVE_COMMANDS: Record<string, Omit<SlashCommandDescriptor, 'name' | 'category' | 'probeVerified'>> = {
  compact: {
    label: '压缩上下文',
    description: '压缩当前对话历史，释放上下文窗口',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    argumentHint: '[保留重点说明]',
    isMaintenanceCommand: true,
  },
  clear: {
    label: '清空上下文',
    description: '清空当前会话上下文重新开始',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    isMaintenanceCommand: true,
  },
  context: {
    label: '查看上下文占用',
    description: '查看当前会话的上下文窗口使用分布',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    isMaintenanceCommand: true,
  },
  cost: {
    label: '查看本次费用',
    description: '显示当前会话的 token 与费用统计',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    isMaintenanceCommand: true,
  },
  review: {
    label: '代码评审',
    description: '评审当前分支或工作区代码改动',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    argumentHint: '[评审范围或重点]',
    isMaintenanceCommand: false,
  },
  goal: {
    label: '目标模式',
    description: '设定持续完成目标，Claude Code 会在每轮结束自动校验直到满足条件',
    requiresActiveSession: false,
    blockedWhileRunning: false,
    argumentHint: '[目标描述 | clear]',
    isMaintenanceCommand: false,
  },
};

const CODEX_VERIFIED_NATIVE_COMMANDS: SlashCommandDescriptor[] = [
  {
    name: 'compact',
    label: '压缩上下文',
    description: '调用 Codex 原生 thread/compact/start 压缩当前线程上下文',
    category: 'engine_native',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    isMaintenanceCommand: true,
    probeVerified: true,
  },
  {
    name: 'review',
    label: '代码评审',
    description: '调用 Codex 原生 review/start 评审当前改动（可附分支/提交/说明）',
    category: 'engine_native',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    argumentHint: '[base:分支 | commit:SHA | 评审说明]',
    isMaintenanceCommand: false,
    probeVerified: true,
  },
  {
    name: 'goal',
    label: '目标模式',
    description: '调用 Codex 原生 Goal Mode 自主多轮推进，支持暂停、恢复与预算上限',
    category: 'engine_native',
    requiresActiveSession: false,
    blockedWhileRunning: false,
    argumentHint: '[目标描述 | pause | resume | clear]',
    isMaintenanceCommand: false,
    probeVerified: true,
  },
];

const AGY_VERIFIED_NATIVE_COMMANDS: Record<string, Omit<SlashCommandDescriptor, 'name' | 'category' | 'probeVerified'>> = {
  compact: {
    label: '压缩上下文',
    description: '压缩当前对话上下文，保留关键结论',
    requiresActiveSession: true,
    blockedWhileRunning: true,
    isMaintenanceCommand: true,
  },
  plan: {
    label: '制定方案',
    description: '让 agy 先产出分步实施计划再动手修改',
    requiresActiveSession: true,
    blockedWhileRunning: false,
    argumentHint: '[任务描述]',
    isMaintenanceCommand: false,
  },
  goal: {
    label: '目标模式',
    description: '启用 agy 原生目标模式，持续执行直到全部条件达成',
    requiresActiveSession: false,
    blockedWhileRunning: false,
    argumentHint: '[目标描述 | clear]',
    isMaintenanceCommand: false,
  },
};

export const UI_SUBMENU_COMMANDS: SlashCommandDescriptor[] = [
  {
    name: 'model',
    label: '模型',
    description: '切换当前会话模型或从最近使用的模型快速选择',
    category: 'ui_submenu',
    submenuKind: 'model',
    requiresActiveSession: false,
    blockedWhileRunning: false,
    isMaintenanceCommand: false,
    probeVerified: true,
  },
  {
    name: 'effort',
    label: '思考强度',
    description: '调节当前模型的思考强度档位',
    category: 'ui_submenu',
    submenuKind: 'effort',
    requiresActiveSession: false,
    blockedWhileRunning: false,
    isMaintenanceCommand: false,
    probeVerified: true,
  },
  {
    name: 'mode',
    label: '权限模式',
    description: '切换逐项询问、自动判断或全量放开权限模式',
    category: 'ui_submenu',
    submenuKind: 'mode',
    requiresActiveSession: false,
    blockedWhileRunning: false,
    isMaintenanceCommand: false,
    probeVerified: true,
  },
];

export class SkillCatalogError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function hashId(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function makeSkillId(engine: SkillEngine, scope: SkillScope, name: string, originPath: string, pluginId?: string): string {
  return `${engine}:${scope}:${pluginId ?? ''}:${name}:${hashId(originPath)}`;
}

function safeRealpath(target: string): string | undefined {
  try { return realpathSync(target); } catch { return undefined; }
}

function safeLstat(target: string) {
  try { return lstatSync(target); } catch { return undefined; }
}

function safeStat(target: string) {
  try { return statSync(target); } catch { return undefined; }
}

function expandHome(raw: string, home: string): string {
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return join(home, raw.slice(2));
  return raw;
}

export interface ParsedFrontmatter {
  name?: string;
  description?: string;
  shortDescription?: string;
  argumentHint?: string;
  body: string;
  error?: string;
}

/** 解析 SKILL.md 或命令 .md 的 YAML frontmatter，容错不抛异常。 */
export function parseSkillFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized);
  if (!match) {
    return { body: normalized };
  }
  const body = normalized.slice(match[0].length);
  try {
    const data = parseYaml(match[1]) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { body, error: 'frontmatter 不是有效的键值对象' };
    }
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : undefined;
    const description = typeof data.description === 'string' && data.description.trim()
      ? data.description.trim().replace(/\s+/g, ' ')
      : undefined;
    const shortDescription = typeof data['short_description'] === 'string' && data['short_description'].trim()
      ? data['short_description'].trim()
      : typeof data['short-description'] === 'string' && data['short-description'].trim()
        ? data['short-description'].trim()
        : undefined;
    const argumentHint = typeof data['argument-hint'] === 'string' && data['argument-hint'].trim()
      ? data['argument-hint'].trim()
      : typeof data['argument_hint'] === 'string' && data['argument_hint'].trim()
        ? data['argument_hint'].trim()
        : undefined;
    return {
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      ...(shortDescription ? { shortDescription } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      body,
    };
  } catch (err) {
    return { body, error: `YAML frontmatter 解析失败：${(err as Error).message}` };
  }
}

function firstParagraphSnippet(markdown: string): string {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('<!--')) continue;
    return line.length > 160 ? `${line.slice(0, 159)}…` : line;
  }
  return '';
}

function classifyExtraFile(relPath: string): SkillExtraFile['kind'] {
  const first = relPath.split('/')[0]?.toLowerCase() ?? '';
  if (first === 'references' || first === 'docs') return 'reference';
  if (first === 'scripts') return 'script';
  if (first === 'examples') return 'example';
  if (first === 'resources' || first === 'assets') return 'resource';
  return 'other';
}

function collectExtraFiles(skillDir: string): SkillExtraFile[] {
  const results: SkillExtraFile[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 2 || results.length >= MAX_EXTRA_FILES) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (results.length >= MAX_EXTRA_FILES) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      const rel = relative(skillDir, full).replace(/\\/g, '/');
      if (depth === 0 && entry.name === 'SKILL.md') continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const st = safeStat(full);
        if (!st?.isFile()) continue;
        results.push({ relativePath: rel, kind: classifyExtraFile(rel), size: st.size });
      }
    }
  };
  walk(skillDir, 0);
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** 安全通配符匹配（仅支持字面量及 * / ? 通配，避免外部 skills.json 触发 ReDoS） */
function matchesSkillPattern(name: string, patterns?: readonly string[]): boolean {
  if (!patterns?.length) return false;
  return patterns.some(rawPattern => {
    if (typeof rawPattern !== 'string' || !rawPattern || rawPattern.length > 128) return false;
    if (rawPattern === name) return true;
    if (!rawPattern.includes('*') && !rawPattern.includes('?')) return false;
    const escaped = rawPattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`).test(name);
  });
}

const BUNDLED_COLLAB_SKILLS_DIR = fileURLToPath(new URL('../../agent/skills', import.meta.url));
const BUNDLED_COLLAB_SKILL_NAMES = ['collab-verify', 'collab-dual-review'] as const;

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const realParent = safeRealpath(parentDir) ?? resolve(parentDir);
  const realTarget = safeRealpath(targetPath) ?? resolve(targetPath);
  const rel = relative(realParent, realTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isCodexSystemSkillPath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/');
  return /(?:^|\/)\.codex\/skills\/\.system(?:\/|$)/.test(normalized)
    || /(?:^|\/)skills\/\.system(?:\/|$)/.test(normalized);
}

function isAgyBuiltinSkillPath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/');
  return /(?:^|\/)\.gemini\/antigravity-cli\/builtin\/skills(?:\/|$)/.test(normalized);
}

function resolveBuiltinOriginOverride(
  resolvedPath: string,
  defaultScope: SkillScope,
  defaultOrigin: SkillOrigin,
  resolvedEntryPath?: string,
): { scope: SkillScope; origin: SkillOrigin } {
  const candidates = resolvedEntryPath && resolvedEntryPath !== resolvedPath
    ? [resolvedPath, resolvedEntryPath]
    : [resolvedPath];
  for (const p of candidates) {
    if (isInsideDir(BUNDLED_COLLAB_SKILLS_DIR, p)) {
      return { scope: 'builtin', origin: 'armil_bundled' };
    }
    if (isAgyBuiltinSkillPath(p) || isCodexSystemSkillPath(p)) {
      return { scope: 'builtin', origin: 'agent_builtin' };
    }
  }
  return { scope: defaultScope, origin: defaultOrigin };
}

function defaultOriginForScope(scope: SkillScope): SkillOrigin {
  if (scope === 'project') return 'project_repo';
  if (scope === 'plugin') return 'third_party_plugin';
  if (scope === 'builtin') return 'agent_builtin';
  return 'user_installed';
}

function scanBundledCollabSkills(engine: SkillEngine): DiscoveredSkill[] {
  return scanSkillDirectory({
    engine,
    dir: BUNDLED_COLLAB_SKILLS_DIR,
    scope: 'builtin',
    origin: 'armil_bundled',
    toggleCapability: engine === 'claude-code' ? 'cockpit_session' : 'menu_hide_only',
    includeOnly: BUNDLED_COLLAB_SKILL_NAMES,
    diagnostics: [],
  });
}

/** 技能/命令发现阶段仅需 frontmatter 与首段描述，限制单次同步读取上限避免超大 SKILL.md 阻塞事件循环 */
const MAX_SKILL_DISCOVERY_READ_BYTES = 16 * 1024;

function readBoundedUtf8Prefix(filePath: string, maxBytes = MAX_SKILL_DISCOVERY_READ_BYTES): string {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function scanSkillDirectory(params: {
  engine: SkillEngine;
  dir: string;
  scope: SkillScope;
  origin?: SkillOrigin;
  toggleCapability: SkillToggleCapability;
  projectId?: string;
  pluginId?: string;
  includeOnly?: readonly string[];
  exclude?: readonly string[];
  diagnostics: SkillDiagnosticError[];
}): DiscoveredSkill[] {
  const { engine, dir, scope, toggleCapability, projectId, pluginId, includeOnly, exclude, diagnostics } = params;
  const origin = params.origin ?? defaultOriginForScope(scope);
  if (!existsSync(dir)) return [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (err) {
    diagnostics.push({ engine, path: dir, message: `无法读取技能目录：${(err as Error).message}`, origin });
    return [];
  }

  const skills: DiscoveredSkill[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (includeOnly?.length && !matchesSkillPattern(entry.name, includeOnly)) continue;
    if (exclude?.length && matchesSkillPattern(entry.name, exclude)) continue;

    const candidateDir = join(dir, entry.name);
    const lst = safeLstat(candidateDir);
    if (!lst) continue;
    const isSymlink = lst.isSymbolicLink();
    const resolvedDir = safeRealpath(candidateDir);
    if (!resolvedDir) {
      diagnostics.push({ engine, path: candidateDir, message: '悬空符号链接，目标目录不存在', origin });
      continue;
    }
    const resolvedStat = safeStat(resolvedDir);
    if (!resolvedStat?.isDirectory()) continue;

    const candidateSkillMd = join(resolvedDir, 'SKILL.md');
    if (!existsSync(candidateSkillMd)) {
      diagnostics.push({ engine, path: candidateDir, message: '目录缺少 SKILL.md 文件', origin });
      continue;
    }
    const skillMdLst = safeLstat(candidateSkillMd);
    const resolvedSkillMd = safeRealpath(candidateSkillMd) ?? candidateSkillMd;
    const effectiveIsSymlink = isSymlink || Boolean(skillMdLst?.isSymbolicLink());

    let raw = '';
    try { raw = readBoundedUtf8Prefix(resolvedSkillMd); }
    catch (err) {
      diagnostics.push({ engine, path: resolvedSkillMd, message: `无法读取 SKILL.md：${(err as Error).message}`, origin });
      continue;
    }

    const effective = resolveBuiltinOriginOverride(resolvedDir, scope, origin, resolvedSkillMd);
    const effectiveToggle: SkillToggleCapability = effective.origin === 'armil_bundled'
      ? (engine === 'claude-code' ? 'cockpit_session' : 'menu_hide_only')
      : toggleCapability;
    const parsed = parseSkillFrontmatter(raw);
    const name = parsed.name || entry.name;
    const description = parsed.description || firstParagraphSnippet(parsed.body) || '（未填写技能描述）';
    const extraFiles = collectExtraFiles(resolvedDir);
    const loadError = parsed.error ?? (!parsed.description ? 'SKILL.md frontmatter 缺少 description 字段' : undefined);
    if (parsed.error) {
      diagnostics.push({ engine, path: resolvedSkillMd, message: parsed.error, origin: effective.origin });
    }
    skills.push({
      id: makeSkillId(engine, effective.scope, name, candidateDir, pluginId),
      engine,
      name,
      description,
      ...(parsed.shortDescription ? { shortDescription: parsed.shortDescription } : {}),
      ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
      scope: effective.scope,
      origin: effective.origin,
      originPath: candidateDir,
      resolvedPath: resolvedDir,
      entryFilePath: resolvedSkillMd,
      isSymlink: effectiveIsSymlink,
      ...(projectId ? { projectId } : {}),
      ...(pluginId ? { pluginId } : {}),
      enabled: true,
      hiddenInMenu: false,
      toggleCapability: effectiveToggle,
      ...(loadError ? { loadError } : {}),
      ...(extraFiles.length ? { extraFiles } : {}),
    });
  }
  return skills;
}

/** 扫描 Claude Code 的 .claude/commands/*.md 自定义命令目录 */
function scanClaudeCommandsDirectory(params: {
  dir: string;
  scope: SkillScope;
  origin?: SkillOrigin;
  toggleCapability: SkillToggleCapability;
  projectId?: string;
  pluginId?: string;
  diagnostics: SkillDiagnosticError[];
}): DiscoveredSkill[] {
  const { dir, scope, toggleCapability, projectId, pluginId, diagnostics } = params;
  const origin = params.origin ?? defaultOriginForScope(scope);
  if (!existsSync(dir)) return [];
  const skills: DiscoveredSkill[] = [];
  const walk = (current: string, prefixParts: string[], depth: number) => {
    if (depth > 3) return;
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(current, entry.name);
      const lst = safeLstat(full);
      if (!lst) continue;
      const isSymlink = lst.isSymbolicLink();
      const resolved = safeRealpath(full);
      if (!resolved) {
        diagnostics.push({ engine: 'claude-code', path: full, message: '悬空符号链接，目标文件不存在', origin });
        continue;
      }
      const st = safeStat(resolved);
      if (st?.isDirectory()) {
        walk(full, [...prefixParts, entry.name], depth + 1);
        continue;
      }
      if (!st?.isFile() || !entry.name.endsWith('.md')) continue;
      let raw = '';
      try { raw = readBoundedUtf8Prefix(resolved); } catch { continue; }
      const effective = resolveBuiltinOriginOverride(resolved, scope, origin, resolved);
      const parsed = parseSkillFrontmatter(raw);
      const base = entry.name.replace(/\.md$/i, '');
      const defaultName = prefixParts.length ? `${prefixParts.join(':')}:${base}` : base;
      const name = pluginId ? `${pluginId}:${parsed.name || defaultName}` : (parsed.name || defaultName);
      const description = parsed.description || firstParagraphSnippet(parsed.body) || 'Claude 自定义斜杠命令';
      if (parsed.error) diagnostics.push({ engine: 'claude-code', path: resolved, message: parsed.error, origin: effective.origin });
      skills.push({
        id: makeSkillId('claude-code', effective.scope, name, full, pluginId),
        engine: 'claude-code',
        name,
        description,
        ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
        scope: effective.scope,
        origin: effective.origin,
        originPath: full,
        resolvedPath: resolved,
        entryFilePath: resolved,
        isSymlink,
        ...(projectId ? { projectId } : {}),
        ...(pluginId ? { pluginId } : {}),
        enabled: true,
        hiddenInMenu: false,
        toggleCapability,
        ...(parsed.error ? { loadError: parsed.error } : {}),
      });
    }
  };
  walk(dir, [], 0);
  return skills;
}

/** 读取 agy 的 skills.json 配置（支持 entries + inherits + include_only + exclude） */
function loadAgySkillsManifest(params: {
  manifestPath: string;
  baseDir: string;
  repoRoot?: string;
  home: string;
  scope: SkillScope;
  projectId?: string;
  visited: Set<string>;
  diagnostics: SkillDiagnosticError[];
}): DiscoveredSkill[] {
  const { manifestPath, baseDir, repoRoot, home, scope, projectId, visited, diagnostics } = params;
  const realManifest = safeRealpath(manifestPath);
  if (!realManifest || visited.has(realManifest)) return [];
  visited.add(realManifest);

  let parsed: {
    inherits?: Array<{ path?: string; include_only?: string[]; exclude?: string[] }>;
    entries?: Array<{ path?: string; include_only?: string[]; exclude?: string[] }>;
  };
  try {
    parsed = JSON.parse(readFileSync(realManifest, 'utf8')) as typeof parsed;
  } catch (err) {
    diagnostics.push({ engine: 'agy', path: manifestPath, message: `skills.json 解析失败：${(err as Error).message}` });
    return [];
  }

  const resolveRef = (rawPath: string): string => {
    const expanded = expandHome(rawPath, home);
    if (isAbsolute(expanded)) return expanded;
    const fromBase = resolve(baseDir, expanded);
    if (existsSync(fromBase)) return fromBase;
    return repoRoot ? resolve(repoRoot, expanded) : fromBase;
  };

  const realRepoRoot = scope === 'project' && repoRoot ? (safeRealpath(repoRoot) ?? repoRoot) : undefined;
  const isInsideRepo = (target: string): boolean => {
    if (!realRepoRoot) return true;
    const realTarget = safeRealpath(target) ?? target;
    const rel = relative(realRepoRoot, realTarget);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };

  const results: DiscoveredSkill[] = [];
  for (const entry of (parsed.entries ?? []).slice(0, MAX_MANIFEST_ENTRIES)) {
    if (!entry?.path || typeof entry.path !== 'string') continue;
    const targetDir = resolveRef(entry.path);
    if (scope === 'project' && !isInsideRepo(targetDir)) {
      diagnostics.push({ engine: 'agy', path: manifestPath, message: `已忽略项目 skills.json 中越界路径：${entry.path}` });
      continue;
    }
    results.push(...scanSkillDirectory({
      engine: 'agy',
      dir: targetDir,
      scope,
      toggleCapability: 'menu_hide_only',
      projectId,
      includeOnly: entry.include_only,
      exclude: entry.exclude,
      diagnostics,
    }));
  }
  for (const inh of (parsed.inherits ?? []).slice(0, MAX_MANIFEST_ENTRIES)) {
    if (!inh?.path || typeof inh.path !== 'string') continue;
    const childManifest = resolveRef(inh.path);
    if (scope === 'project' && !isInsideRepo(childManifest)) {
      diagnostics.push({ engine: 'agy', path: manifestPath, message: `已忽略项目 skills.json 中越界继承路径：${inh.path}` });
      continue;
    }
    const inherited = loadAgySkillsManifest({
      manifestPath: childManifest,
      baseDir: dirname(childManifest),
      repoRoot,
      home,
      scope,
      projectId,
      visited,
      diagnostics,
    });
    const filtered = inherited.filter(skill => {
      const dirName = basename(skill.originPath);
      if (inh.include_only?.length && !matchesSkillPattern(dirName, inh.include_only) && !matchesSkillPattern(skill.name, inh.include_only)) return false;
      if (inh.exclude?.length && (matchesSkillPattern(dirName, inh.exclude) || matchesSkillPattern(skill.name, inh.exclude))) return false;
      return true;
    });
    results.push(...filtered);
  }
  return results;
}

function readAgyDisabledPlugins(home: string): Record<string, boolean> {
  const candidates = [
    join(home, '.gemini', 'antigravity-cli', 'config.json'),
    join(home, '.gemini', 'antigravity', 'config.json'),
    join(home, '.config', 'antigravity', 'config.json'),
  ];
  const map: Record<string, boolean> = {};
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { plugins?: Record<string, { enabled?: boolean }> };
      if (parsed?.plugins && typeof parsed.plugins === 'object') {
        for (const [k, v] of Object.entries(parsed.plugins)) {
          if (typeof v?.enabled === 'boolean') map[k] = v.enabled;
        }
      }
    } catch { /* optional */ }
  }
  return map;
}

function scanAgyPluginsDir(params: {
  pluginsDir: string;
  pluginOverrides: Record<string, boolean>;
  projectId?: string;
  diagnostics: SkillDiagnosticError[];
}): DiscoveredSkill[] {
  const { pluginsDir, pluginOverrides, projectId, diagnostics } = params;
  if (!existsSync(pluginsDir)) return [];
  let entries;
  try { entries = readdirSync(pluginsDir, { withFileTypes: true }); } catch { return []; }
  const out: DiscoveredSkill[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const pluginDir = join(pluginsDir, entry.name);
    const resolved = safeRealpath(pluginDir);
    if (!resolved || !safeStat(resolved)?.isDirectory()) continue;
    let defaultDisabled = false;
    let pluginName = entry.name;
    const manifestPath = join(resolved, 'plugin.json');
    if (existsSync(manifestPath)) {
      try {
        const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string; disabled?: boolean };
        if (typeof m.name === 'string' && m.name.trim()) pluginName = m.name.trim();
        if (m.disabled === true) defaultDisabled = true;
      } catch { /* ignore */ }
    }
    const enabled = pluginOverrides[entry.name] ?? !defaultDisabled;
    if (!enabled) continue;
    const skillsDir = join(resolved, 'skills');
    if (existsSync(skillsDir)) {
      out.push(...scanSkillDirectory({
        engine: 'agy',
        dir: skillsDir,
        scope: 'plugin',
        toggleCapability: 'menu_hide_only',
        projectId,
        pluginId: pluginName,
        diagnostics,
      }));
    }
  }
  return out;
}

function readCodexDisabledConfig(env: NodeJS.ProcessEnv): { disabledPaths: Set<string>; disabledNames: Set<string> } {
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  const file = join(codexHome, 'config.toml');
  const disabledPaths = new Set<string>();
  const disabledNames = new Set<string>();
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    let inSkillsConfig = false;
    let curPath: string | undefined;
    let curName: string | undefined;
    let curEnabled: boolean | undefined;
    const flush = () => {
      if (!inSkillsConfig || curEnabled !== false) return;
      if (curPath) {
        disabledPaths.add(curPath);
        const resolved = safeRealpath(curPath);
        if (resolved) disabledPaths.add(resolved);
      }
      if (curName) disabledNames.add(curName);
    };
    for (const raw of lines) {
      const stripped = raw.replace(/#.*$/, '').trim();
      if (!stripped) continue;
      if (stripped.startsWith('[')) {
        flush();
        inSkillsConfig = stripped === '[[skills.config]]';
        curPath = undefined;
        curName = undefined;
        curEnabled = undefined;
        continue;
      }
      if (!inSkillsConfig) continue;
      const pm = /^path\s*=\s*"([^"]+)"/.exec(stripped);
      if (pm) curPath = pm[1];
      const nm = /^name\s*=\s*"([^"]+)"/.exec(stripped);
      if (nm) curName = nm[1];
      const em = /^enabled\s*=\s*(true|false)/.exec(stripped);
      if (em) curEnabled = em[1] === 'true';
    }
    flush();
  } catch { /* optional */ }
  return { disabledPaths, disabledNames };
}

/** 扫描 agy 本机全部 Skill（按官方优先级：项目 → 全局 → 插件 → 内置；绝不调用 session/new） */
export function scanAgySkills(params: {
  env: NodeJS.ProcessEnv;
  project?: SkillProjectInfo;
  worktree?: string;
}): { skills: DiscoveredSkill[]; diagnostics: SkillDiagnosticError[] } {
  const home = params.env.HOME || homedir();
  const diagnostics: SkillDiagnosticError[] = [];
  const raw: DiscoveredSkill[] = [];
  const visitedManifests = new Set<string>();
  const pluginOverrides = readAgyDisabledPlugins(home);
  const repoRoot = params.worktree || params.project?.workspaceDir;

  // 1. 项目/worktree 级（.agents / .agent）
  if (repoRoot && existsSync(repoRoot)) {
    for (const dotDir of ['.agents', '.agent']) {
      const root = join(repoRoot, dotDir);
      if (!existsSync(root)) continue;
      raw.push(...scanSkillDirectory({
        engine: 'agy',
        dir: join(root, 'skills'),
        scope: 'project',
        toggleCapability: 'menu_hide_only',
        projectId: params.project?.id,
        diagnostics,
      }));
      const manifest = join(root, 'skills.json');
      if (existsSync(manifest)) {
        raw.push(...loadAgySkillsManifest({
          manifestPath: manifest,
          baseDir: root,
          repoRoot,
          home,
          scope: 'project',
          projectId: params.project?.id,
          visited: visitedManifests,
          diagnostics,
        }));
      }
      raw.push(...scanAgyPluginsDir({
        pluginsDir: join(root, 'plugins'),
        pluginOverrides,
        projectId: params.project?.id,
        diagnostics,
      }));
    }
  }

  // 2. 用户全局目录（~/.gemini/config/skills、~/.gemini/config/skills.json、~/.agents/skills）
  const globalConfigDir = join(home, '.gemini', 'config');
  raw.push(...scanSkillDirectory({
    engine: 'agy',
    dir: join(globalConfigDir, 'skills'),
    scope: 'user',
    toggleCapability: 'menu_hide_only',
    diagnostics,
  }));
  const globalManifest = join(globalConfigDir, 'skills.json');
  if (existsSync(globalManifest)) {
    raw.push(...loadAgySkillsManifest({
      manifestPath: globalManifest,
      baseDir: globalConfigDir,
      home,
      scope: 'user',
      visited: visitedManifests,
      diagnostics,
    }));
  }
  raw.push(...scanSkillDirectory({
    engine: 'agy',
    dir: join(home, '.agents', 'skills'),
    scope: 'user',
    toggleCapability: 'menu_hide_only',
    diagnostics,
  }));

  // 3. 全局插件
  raw.push(...scanAgyPluginsDir({
    pluginsDir: join(globalConfigDir, 'plugins'),
    pluginOverrides,
    diagnostics,
  }));

  // 4. 内置技能
  raw.push(...scanSkillDirectory({
    engine: 'agy',
    dir: join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'),
    scope: 'builtin',
    origin: 'agent_builtin',
    toggleCapability: 'menu_hide_only',
    diagnostics,
  }));

  return { skills: deduplicateByResolvedPath(raw), diagnostics };
}

/** 扫描 Claude Code 磁盘 Skill 与自定义命令，并结合 initialize 命令元数据补齐描述与参数提示 */
export function scanClaudeDiskSkills(params: {
  env: NodeJS.ProcessEnv;
  project?: SkillProjectInfo;
  worktree?: string;
  initCommands?: readonly RuntimeCommandInfo[];
}): { skills: DiscoveredSkill[]; diagnostics: SkillDiagnosticError[] } {
  const home = params.env.HOME || homedir();
  const claudeHome = params.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const diagnostics: SkillDiagnosticError[] = [];
  const raw: DiscoveredSkill[] = [];
  const repoRoot = params.worktree || params.project?.workspaceDir;

  // 1. 项目级 .claude/skills & .claude/commands
  if (repoRoot && existsSync(repoRoot)) {
    raw.push(...scanSkillDirectory({
      engine: 'claude-code',
      dir: join(repoRoot, '.claude', 'skills'),
      scope: 'project',
      toggleCapability: 'cockpit_session',
      projectId: params.project?.id,
      diagnostics,
    }));
    raw.push(...scanClaudeCommandsDirectory({
      dir: join(repoRoot, '.claude', 'commands'),
      scope: 'project',
      toggleCapability: 'cockpit_session',
      projectId: params.project?.id,
      diagnostics,
    }));
  }

  // 2. 用户全局 ~/.claude/skills & ~/.claude/commands
  raw.push(...scanSkillDirectory({
    engine: 'claude-code',
    dir: join(claudeHome, 'skills'),
    scope: 'user',
    toggleCapability: 'cockpit_session',
    diagnostics,
  }));
  raw.push(...scanClaudeCommandsDirectory({
    dir: join(claudeHome, 'commands'),
    scope: 'user',
    toggleCapability: 'cockpit_session',
    diagnostics,
  }));

  // 3. Claude 已启用插件目录（读取 settings.json enabledPlugins + ~/.claude/plugins/cache 或 installed_plugins.json）
  const { skills: pluginSkills, pluginIds: installedPluginIds } = scanClaudeInstalledPlugins(claudeHome, diagnostics);
  raw.push(...pluginSkills);

  // 4. 用 initialize 返回的 commands 补充磁盘未扫描到的插件/用户技能（保留其描述与 argumentHint）
  const deduped = deduplicateByResolvedPath(raw);
  const byName = new Map(deduped.map(skill => [skill.name, skill]));
  for (const cmd of params.initCommands ?? []) {
    const cleanName = cmd.name.trim();
    if (!cleanName) continue;
    const existing = byName.get(cleanName);
    if (existing) {
      if (cmd.argumentHint && !existing.argumentHint) existing.argumentHint = cmd.argumentHint;
      continue;
    }
    const desc = cmd.description?.trim() ?? '';
    const isBuiltinTag = /\((?:bundled|builtin|built-in|system)\)\s*$/i.test(desc);
    const isUserTag = /\((?:user|project|plugin:[^)]+)\)\s*$/i.test(desc);
    const hasPluginPrefix = cleanName.includes(':');
    // 保持底层完整发现与基线一致（不丢弃 / 菜单可用命令），仅通过 origin 在管理视图投影层过滤内置项
    if (!isUserTag && !hasPluginPrefix && !isBuiltinTag) continue;
    if (TUI_ONLY_COMMANDS.has(cleanName.toLowerCase()) || UI_SUBMENU_COMMAND_NAMES.has(cleanName.toLowerCase())) continue;

    const isExplicitProjectTag = /\(project\)\s*$/i.test(desc);
    const isExplicitUserTag = /\(user\)\s*$/i.test(desc);
    const isExplicitPluginTag = /\(plugin:[^)]+\)\s*$/i.test(desc);
    const pluginPrefix = hasPluginPrefix ? cleanName.split(':')[0] : undefined;
    const isVerifiedPlugin = Boolean(
      isExplicitPluginTag
      || (pluginPrefix && installedPluginIds.has(pluginPrefix)),
    );
    const isBuiltinNamespace = Boolean(pluginPrefix && /^(?:claude|builtin|system|internal)$/i.test(pluginPrefix));

    // 明确的 (project) / (user) 来源标记优先于名称中的冒号推断，避免用户自建命名空间命令被误归为未验证插件
    const scope: SkillScope = isBuiltinTag || (!isExplicitUserTag && !isExplicitProjectTag && isBuiltinNamespace && !isVerifiedPlugin)
      ? 'builtin'
      : isExplicitProjectTag
        ? 'project'
        : isExplicitUserTag
          ? 'user'
          : hasPluginPrefix ? 'plugin' : 'user';
    const origin: SkillOrigin = scope === 'builtin'
      ? 'agent_builtin'
      : scope === 'project'
        ? 'project_repo'
        : scope === 'plugin'
          ? (isVerifiedPlugin ? 'third_party_plugin' : 'unknown')
          : 'user_installed';
    const pluginId = scope === 'plugin' ? pluginPrefix : undefined;
    const cleanDesc = desc.replace(/\s*\((?:user|project|plugin:[^)]+|bundled|builtin|built-in|system)\)\s*$/i, '').trim() || 'Claude 技能';
    const virtualPath = join(claudeHome, 'skills', cleanName);
    deduped.push({
      id: makeSkillId('claude-code', scope, cleanName, virtualPath, pluginId),
      engine: 'claude-code',
      name: cleanName,
      description: cleanDesc,
      ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
      scope,
      origin,
      originPath: virtualPath,
      resolvedPath: virtualPath,
      entryFilePath: virtualPath,
      isSymlink: false,
      ...(pluginId ? { pluginId } : {}),
      enabled: true,
      hiddenInMenu: false,
      toggleCapability: 'cockpit_session',
    });
  }

  return { skills: deduped, diagnostics };
}

function scanClaudeInstalledPlugins(claudeHome: string, diagnostics: SkillDiagnosticError[]): { skills: DiscoveredSkill[]; pluginIds: Set<string> } {
  const out: DiscoveredSkill[] = [];
  const pluginIds = new Set<string>();
  const installedFile = join(claudeHome, 'plugins', 'installed_plugins.json');
  if (!existsSync(installedFile)) return { skills: out, pluginIds };
  let enabledPlugins: Record<string, boolean> = {};
  try {
    const settings = JSON.parse(readFileSync(join(claudeHome, 'settings.json'), 'utf8')) as { enabledPlugins?: Record<string, boolean> };
    if (settings?.enabledPlugins && typeof settings.enabledPlugins === 'object') enabledPlugins = settings.enabledPlugins;
  } catch { /* optional */ }
  try {
    const parsed = JSON.parse(readFileSync(installedFile, 'utf8')) as {
      plugins?: Record<string, Array<{ installPath?: string }>>;
    };
    for (const [pluginKey, entries] of Object.entries(parsed?.plugins ?? {})) {
      if (enabledPlugins[pluginKey] === false) continue;
      const installPath = entries?.[0]?.installPath;
      if (!installPath || !existsSync(installPath)) continue;
      const pluginId = pluginKey.split('@')[0] || pluginKey;
      pluginIds.add(pluginId);
      out.push(...scanSkillDirectory({
        engine: 'claude-code',
        dir: join(installPath, 'skills'),
        scope: 'plugin',
        origin: 'third_party_plugin',
        toggleCapability: 'cockpit_session',
        pluginId,
        diagnostics,
      }));
      out.push(...scanClaudeCommandsDirectory({
        dir: join(installPath, 'commands'),
        scope: 'plugin',
        origin: 'third_party_plugin',
        toggleCapability: 'cockpit_session',
        pluginId,
        diagnostics,
      }));
    }
  } catch { /* ignore malformed plugin registry */ }
  return { skills: out, pluginIds };
}

function applyCodexDisabledConfig(skills: readonly DiscoveredSkill[], env: NodeJS.ProcessEnv): void {
  const { disabledPaths, disabledNames } = readCodexDisabledConfig(env);
  for (const skill of skills) {
    const rawEntryPath = join(skill.originPath, 'SKILL.md');
    const disabled = disabledPaths.has(skill.entryFilePath)
      || disabledPaths.has(skill.originPath)
      || disabledPaths.has(rawEntryPath)
      || disabledNames.has(skill.name);
    if (disabled) {
      skill.enabled = false;
      skill.hiddenInMenu = true;
    }
  }
}

function scanCodexRepoSkills(
  repoRoot: string,
  projectId: string | undefined,
  env: NodeJS.ProcessEnv,
  diagnostics: SkillDiagnosticError[],
): DiscoveredSkill[] {
  const raw: DiscoveredSkill[] = [];
  for (const dotDir of ['.agents', '.codex']) {
    raw.push(...scanSkillDirectory({
      engine: 'codex',
      dir: join(repoRoot, dotDir, 'skills'),
      scope: 'project',
      toggleCapability: 'native_global',
      projectId,
      diagnostics,
    }));
  }
  const deduped = deduplicateByResolvedPath(raw);
  applyCodexDisabledConfig(deduped, env);
  return deduped;
}

/** Codex 磁盘回落扫描（在未探测到 app-server 响应或 skills/list 因配置重载失败返回空列表时使用） */
export function scanCodexFallbackDiskSkills(params: {
  env: NodeJS.ProcessEnv;
  project?: SkillProjectInfo;
  worktree?: string;
}): { skills: DiscoveredSkill[]; diagnostics: SkillDiagnosticError[] } {
  const home = params.env.HOME || homedir();
  const codexHome = params.env.CODEX_HOME || join(home, '.codex');
  const diagnostics: SkillDiagnosticError[] = [];
  const raw: DiscoveredSkill[] = [];
  const repoRoot = params.worktree || params.project?.workspaceDir;

  if (repoRoot && existsSync(repoRoot)) {
    for (const dotDir of ['.agents', '.codex']) {
      raw.push(...scanSkillDirectory({
        engine: 'codex',
        dir: join(repoRoot, dotDir, 'skills'),
        scope: 'project',
        toggleCapability: 'native_global',
        projectId: params.project?.id,
        diagnostics,
      }));
    }
  }
  raw.push(...scanSkillDirectory({
    engine: 'codex',
    dir: join(codexHome, 'skills'),
    scope: 'user',
    toggleCapability: 'native_global',
    diagnostics,
  }));
  raw.push(...scanSkillDirectory({
    engine: 'codex',
    dir: join(home, '.agents', 'skills'),
    scope: 'user',
    toggleCapability: 'native_global',
    diagnostics,
  }));
  raw.push(...scanSkillDirectory({
    engine: 'codex',
    dir: join(codexHome, 'skills', '.system'),
    scope: 'builtin',
    origin: 'agent_builtin',
    toggleCapability: 'native_global',
    diagnostics,
  }));

  const deduped = deduplicateByResolvedPath(raw);
  applyCodexDisabledConfig(deduped, params.env);
  return { skills: deduped, diagnostics };
}

/** 将 Codex app-server skills/list 响应归一化为 DiscoveredSkill[] */
export function normalizeCodexSkills(
  rows: readonly CodexSkillRow[],
  projectId?: string,
): DiscoveredSkill[] {
  const out: DiscoveredSkill[] = [];
  for (const row of rows) {
    if (!row?.name || !row?.path) continue;
    const entryPath = row.path;
    const rawDir = basename(entryPath).toLowerCase() === 'skill.md' ? dirname(entryPath) : entryPath;
    const lst = safeLstat(rawDir);
    const isSymlink = Boolean(lst?.isSymbolicLink() || safeLstat(entryPath)?.isSymbolicLink());
    const resolvedDir = safeRealpath(rawDir) ?? rawDir;
    const resolvedEntry = safeRealpath(entryPath) ?? entryPath;

    // 优先识别 system / admin 与 .system 内置路径，避免带 pluginId 的系统自带技能被误分为第三方插件
    let scope: SkillScope;
    let origin: SkillOrigin;
    if (row.scope === 'admin') {
      scope = 'builtin';
      origin = 'system_managed';
    } else if (row.scope === 'system' || isCodexSystemSkillPath(entryPath) || isCodexSystemSkillPath(resolvedEntry)) {
      scope = 'builtin';
      origin = 'agent_builtin';
    } else if (isInsideDir(BUNDLED_COLLAB_SKILLS_DIR, resolvedDir) || isInsideDir(BUNDLED_COLLAB_SKILLS_DIR, resolvedEntry)) {
      scope = 'builtin';
      origin = 'armil_bundled';
    } else if (isAgyBuiltinSkillPath(resolvedDir) || isAgyBuiltinSkillPath(resolvedEntry)) {
      scope = 'builtin';
      origin = 'agent_builtin';
    } else if (row.pluginId) {
      scope = 'plugin';
      origin = 'third_party_plugin';
    } else if (row.scope === 'repo') {
      scope = 'project';
      origin = 'project_repo';
    } else if (row.scope === 'user') {
      scope = 'user';
      origin = 'user_installed';
    } else {
      scope = 'user';
      origin = 'unknown';
    }

    const extraFiles = safeStat(resolvedDir)?.isDirectory() ? collectExtraFiles(resolvedDir) : [];
    const displayName = row.interface?.displayName?.trim() || undefined;
    const shortDescription = row.interface?.shortDescription?.trim() || row.shortDescription?.trim() || undefined;

    out.push({
      id: makeSkillId('codex', scope, row.name, entryPath, row.pluginId ?? undefined),
      engine: 'codex',
      name: row.name,
      ...(displayName ? { displayName } : {}),
      description: row.description?.trim() || shortDescription || '（未填写技能描述）',
      ...(shortDescription ? { shortDescription } : {}),
      scope,
      origin,
      originPath: rawDir,
      resolvedPath: resolvedDir,
      entryFilePath: resolvedEntry,
      nativePath: entryPath,
      isSymlink,
      ...(scope === 'project' && projectId ? { projectId } : {}),
      ...(row.pluginId ? { pluginId: row.pluginId } : {}),
      enabled: row.enabled !== false,
      hiddenInMenu: row.enabled === false,
      toggleCapability: 'native_global',
      ...(extraFiles.length ? { extraFiles } : {}),
    });
  }
  return out;
}

function deduplicateDiagnostics(diagnostics: readonly SkillDiagnosticError[]): SkillDiagnosticError[] {
  const seen = new Set<string>();
  const result: SkillDiagnosticError[] = [];
  for (const diag of diagnostics) {
    const key = `${diag.engine}\0${diag.path}\0${diag.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(diag);
  }
  return result;
}

/** 同一引擎内若同一真实路径通过多个扫描根重复发现（如 ~/.gemini/config/skills 与 ~/.agents/skills 软链相同），保留最先/高优先级条目 */
function deduplicateByResolvedPath(skills: DiscoveredSkill[]): DiscoveredSkill[] {
  const seen = new Set<string>();
  const result: DiscoveredSkill[] = [];
  for (const skill of skills) {
    const key = `${skill.engine}:${skill.name}:${skill.resolvedPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(skill);
  }
  return result;
}

/** 计算同引擎内同名覆盖关系（项目 > 插件 > 全局 > 内置） */
export function annotateShadowing(skills: DiscoveredSkill[]): DiscoveredSkill[] {
  const byEngineName = new Map<string, DiscoveredSkill[]>();
  for (const skill of skills) {
    const key = `${skill.engine}::${skill.name.toLowerCase()}`;
    const bucket = byEngineName.get(key) ?? [];
    bucket.push(skill);
    byEngineName.set(key, bucket);
  }
  for (const group of byEngineName.values()) {
    if (group.length <= 1) continue;
    group.sort((a, b) => SCOPE_PRIORITY[b.scope] - SCOPE_PRIORITY[a.scope]);
    const winner = group[0];
    const losers = group.slice(1);
    winner.shadows = losers.map(item => ({ id: item.id, scope: item.scope, originPath: item.originPath }));
    for (const loser of losers) {
      loser.shadowedBy = { id: winner.id, scope: winner.scope, originPath: winner.originPath };
    }
  }
  return skills;
}

const activeSkillProbeChildren = new Set<ReturnType<typeof spawn>>();

function signalEscapedSkillDescendants(escaped: readonly ProcessDescendant[], sig: NodeJS.Signals): boolean {
  let anyAlive = false;
  for (const desc of escaped) {
    if (!desc.identity || !processAlive(desc.pid) || processStartedAt(desc.pid) !== desc.identity) continue;
    anyAlive = true;
    try { process.kill(desc.pid, sig); } catch {}
  }
  return anyAlive;
}

function killSkillProbeChild(child: ReturnType<typeof spawn>): void {
  activeSkillProbeChildren.delete(child);
  const escaped = child.pid && process.platform !== 'win32'
    ? listDescendantPids([child.pid], { includeIdentity: true }).filter(d => Boolean(d.identity) && d.pgid !== child.pid)
    : [];
  try { child.stdin?.end(); } catch {}
  try { child.stdout?.destroy(); } catch {}
  const signalTree = (sig: NodeJS.Signals) => {
    if (child.pid && process.platform !== 'win32') {
      try { process.kill(-child.pid, sig); return; } catch { /* fallback */ }
    }
    try { child.kill(sig); } catch {}
  };
  signalTree('SIGTERM');
  const hadAliveEscaped = signalEscapedSkillDescendants(escaped, 'SIGTERM');
  if ((child.exitCode === null && child.signalCode === null) || hadAliveEscaped) {
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) signalTree('SIGKILL');
      signalEscapedSkillDescendants(escaped, 'SIGKILL');
    }, 1_500);
    force.unref?.();
  }
  try { child.unref(); } catch {}
}

/** 通用 JSON-line 子进程探测/写回执行器，统一缓冲、超时与进程组清理逻辑 */
function runJsonLineSubprocess<T>(params: {
  bin: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  requests: string[];
  onMessage: (msg: Record<string, unknown>, done: (result: T) => void, fail: (err: Error) => void) => void;
  timeoutError: string;
  closeError: string;
}): Promise<T> {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let buffer = '';
    const finish = (err?: Error, result?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killSkillProbeChild(child);
      if (err) reject(err);
      else resolvePromise(result as T);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(params.bin, params.args, {
        ...(params.cwd && existsSync(params.cwd) ? { cwd: params.cwd } : {}),
        env: withSystemProxyEnv(params.env),
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      activeSkillProbeChildren.add(child);
      const untrack = () => { activeSkillProbeChildren.delete(child); };
      child.once('close', untrack);
      child.once('exit', untrack);
      child.once('error', untrack);
    } catch (err) {
      reject(err as Error);
      return;
    }
    child.stdin?.on('error', () => {});
    const timer = setTimeout(() => finish(new Error(params.timeoutError)), params.timeoutMs);
    timer.unref?.();
    child.once('error', err => finish(err as Error));
    child.once('close', () => finish(new Error(params.closeError)));
    child.stdout?.on('data', bytes => {
      buffer += String(bytes);
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          params.onMessage(msg, res => finish(undefined, res), err => finish(err));
          if (settled) return;
        } catch { /* ignore non-JSON line */ }
      }
    });
    for (const line of params.requests) {
      try { child.stdin?.write(`${line}\n`); } catch { /* handled by close/error */ }
    }
  });
}

async function probeCodexSkillsCli(
  command: string[],
  cwds: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CodexSkillsProbeResult | undefined> {
  const [bin, ...baseArgs] = command;
  if (!bin) return undefined;
  const childEnv = { ...process.env, ...env };
  const codexHome = childEnv.CODEX_HOME || join(childEnv.HOME || homedir(), '.codex');
  try { if (!existsSync(codexHome)) mkdirSync(codexHome, { recursive: true, mode: 0o700 }); } catch {}
  try {
    return await runJsonLineSubprocess<CodexSkillsProbeResult>({
      bin,
      args: baseArgs,
      env: childEnv,
      timeoutMs,
      timeoutError: 'Codex skills/list 超时',
      closeError: 'Codex app-server 在返回 skills/list 前退出',
      requests: [
        JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-os-skills', version: '1.0.0' } } }),
        JSON.stringify({ method: 'initialized' }),
        JSON.stringify({ id: 2, method: 'skills/list', params: { ...(cwds.length ? { cwds } : {}), forceReload: true } }),
      ],
      onMessage(msg, done, fail) {
        if (msg.id !== 2) return;
        const result = msg.result as { data?: Array<{ skills?: CodexSkillRow[]; errors?: Array<{ path: string; message: string }> }> } | undefined;
        if (msg.error || !Array.isArray(result?.data)) { fail(new Error('Codex skills/list 响应无效')); return; }
        const skills: CodexSkillRow[] = [];
        const errors: Array<{ path: string; message: string }> = [];
        for (const entry of result.data) {
          if (Array.isArray(entry.skills)) skills.push(...entry.skills);
          if (Array.isArray(entry.errors)) errors.push(...entry.errors);
        }
        done({ skills, errors });
      },
    });
  } catch {
    return undefined;
  }
}

async function writeCodexSkillConfigCli(
  command: string[],
  params: { path?: string; name?: string; enabled: boolean },
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ effectiveEnabled: boolean }> {
  const [bin, ...baseArgs] = command;
  if (!bin) throw new Error('未配置 Codex CLI 命令');
  return runJsonLineSubprocess<{ effectiveEnabled: boolean }>({
    bin,
    args: baseArgs,
    env: { ...process.env, ...env },
    timeoutMs,
    timeoutError: 'Codex skills/config/write 超时',
    closeError: 'Codex app-server 在写回 Skill 配置前退出',
    requests: [
      JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-os-skills', version: '1.0.0' } } }),
      JSON.stringify({ method: 'initialized' }),
      JSON.stringify({
        id: 2,
        method: 'skills/config/write',
        params: {
          enabled: params.enabled,
          ...(params.path ? { path: params.path } : {}),
          ...(!params.path && params.name ? { name: params.name } : {}),
        },
      }),
    ],
    onMessage(msg, done, fail) {
      if (msg.id !== 2) return;
      const err = msg.error as { message?: unknown } | undefined;
      if (err) { fail(new Error(String(err.message ?? 'Codex 拒绝修改 Skill 状态'))); return; }
      const result = msg.result as { effectiveEnabled?: unknown } | undefined;
      const effectiveEnabled = typeof result?.effectiveEnabled === 'boolean' ? result.effectiveEnabled : params.enabled;
      done({ effectiveEnabled });
    },
  });
}

async function probeClaudeCommandsCli(
  command: string[],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ClaudeCommandsProbeResult | undefined> {
  const [bin, ...baseArgs] = command;
  if (!bin) return undefined;
  const childEnv = { ...process.env, ...env };
  delete childEnv.CLAUDECODE;
  delete childEnv.CLAUDE_CODE_ENTRYPOINT;
  try {
    return await runJsonLineSubprocess<ClaudeCommandsProbeResult>({
      bin,
      args: [
        ...baseArgs, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      ],
      cwd,
      env: childEnv,
      timeoutMs,
      timeoutError: 'Claude initialize 超时',
      closeError: 'Claude CLI 在返回 initialize 响应前退出',
      requests: [
        JSON.stringify({ type: 'control_request', request_id: 'skills-init', request: { subtype: 'initialize' } }),
      ],
      onMessage(msg, done, fail) {
        const resp = msg.response as { request_id?: string; subtype?: string; response?: { commands?: unknown } } | undefined;
        if (msg.type !== 'control_response' || resp?.request_id !== 'skills-init') return;
        if (resp.subtype !== 'success') { fail(new Error('Claude initialize 失败')); return; }
        const raw = Array.isArray(resp.response?.commands) ? resp.response.commands : [];
        const commands: RuntimeCommandInfo[] = [];
        for (const item of raw) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as { name?: unknown; description?: unknown; argumentHint?: unknown };
          if (typeof obj.name !== 'string' || !obj.name.trim()) continue;
          commands.push({
            name: obj.name.trim().replace(/^\//, ''),
            ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
            ...(typeof obj.argumentHint === 'string' && obj.argumentHint.trim() ? { argumentHint: obj.argumentHint.trim() } : {}),
          });
        }
        done({ commands });
      },
    });
  } catch {
    return undefined;
  }
}

function watchedSkillPathsForEngine(engine: SkillEngine, env: NodeJS.ProcessEnv, projectDirs: readonly string[]): string[] {
  if (!isSkillSupportedEngine(engine)) return [];
  const home = env.HOME || homedir();
  const paths: string[] = [];
  if (engine === 'claude-code') {
    const dir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    paths.push(join(dir, 'settings.json'), join(dir, 'skills'), join(dir, 'commands'), join(dir, 'plugins', 'installed_plugins.json'));
    for (const p of projectDirs) paths.push(join(p, '.claude', 'skills'), join(p, '.claude', 'commands'));
  } else if (engine === 'codex') {
    const dir = env.CODEX_HOME || join(home, '.codex');
    paths.push(join(dir, 'config.toml'), join(dir, 'skills'), join(home, '.agents', 'skills'));
    for (const p of projectDirs) paths.push(join(p, '.agents', 'skills'), join(p, '.codex', 'skills'));
  } else {
    paths.push(
      join(home, '.gemini', 'config', 'skills'),
      join(home, '.gemini', 'config', 'skills.json'),
      join(home, '.gemini', 'antigravity-cli', 'config.json'),
      join(home, '.agents', 'skills'),
    );
    for (const p of projectDirs) paths.push(join(p, '.agents', 'skills'), join(p, '.agents', 'skills.json'));
  }
  return paths;
}

function pathsFingerprint(paths: readonly string[]): string {
  return paths.map(p => {
    try {
      const st = statSync(p);
      return `${p}:${st.mtimeMs}:${st.size}`;
    } catch {
      return `${p}:-`;
    }
  }).join('|');
}

/**
 * 技能目录内容版本：只按技能页与 `/` 浮层展示的内容计算，不含探测时间，例行探测不会改变它；
 * 按 id 排序后再算，Codex skills/list 返回顺序变化也不算变化。随扫描结果缓存，驾驶舱 1.5 秒轮询直接取用。
 */
function skillListVersion(skills: readonly DiscoveredSkill[], diagnostics: readonly SkillDiagnosticError[]): string {
  const rows = skills.map(skill => [
    skill.id, skill.name, skill.displayName ?? null, skill.description, skill.shortDescription ?? null,
    skill.argumentHint ?? null, skill.resolvedPath, skill.entryFilePath, skill.enabled, skill.hiddenInMenu,
    skill.shadowedBy?.id ?? null, skill.loadError ?? null,
    (skill.extraFiles ?? []).map(file => [file.relativePath, file.size]),
  ] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const issues = diagnostics.map(item => `${item.path}\n${item.message}`).sort();
  return hashId(JSON.stringify([rows, issues]));
}

/**
 * 管理视图投影：不修改底层完整目录缓存，只过滤内置/自带技能与归属内置目录的诊断，
 * 同时清理指向被隐藏内置项的 shadows 引用（保留运行时完整覆盖语义不变）。
 */
function projectManagedView(
  skills: readonly DiscoveredSkill[],
  diagnostics: readonly SkillDiagnosticError[],
): { skills: DiscoveredSkill[]; diagnostics: SkillDiagnosticError[]; version: string } {
  const visible = skills.filter(skill => isManagedSkillOrigin(skill.origin, skill.scope));
  const visibleIds = new Set(visible.map(skill => skill.id));
  const projectedSkills = visible.map(skill => {
    const nextShadows = skill.shadows?.filter(ref => visibleIds.has(ref.id));
    const nextShadowedBy = skill.shadowedBy && visibleIds.has(skill.shadowedBy.id) ? skill.shadowedBy : undefined;
    const clone: DiscoveredSkill = { ...skill };
    if (nextShadows?.length) clone.shadows = nextShadows;
    else delete clone.shadows;
    if (nextShadowedBy) clone.shadowedBy = nextShadowedBy;
    else delete clone.shadowedBy;
    return clone;
  });
  const projectedDiagnostics = diagnostics.filter(diag => {
    if (diag.origin === 'agent_builtin' || diag.origin === 'system_managed' || diag.origin === 'armil_bundled') return false;
    if (isAgyBuiltinSkillPath(diag.path) || isCodexSystemSkillPath(diag.path) || isInsideDir(BUNDLED_COLLAB_SKILLS_DIR, diag.path)) {
      return false;
    }
    return true;
  });
  const version = skillListVersion(projectedSkills, projectedDiagnostics);
  return { skills: projectedSkills, diagnostics: projectedDiagnostics, version };
}

interface EngineSkillScanEntry {
  generation: number;
  fingerprint: string;
  skills: DiscoveredSkill[];
  diagnostics: SkillDiagnosticError[];
  version: string;
  managedSkills: DiscoveredSkill[];
  managedDiagnostics: SkillDiagnosticError[];
  managedVersion: string;
}

export class LocalSkillCatalog {
  private readonly cacheFile: string;
  private readonly prefsFile: string;
  private cache: PersistedSkillCache;
  private prefs: PersistedSkillPrefs;
  private readonly inflight = new Map<SkillEngine, Promise<void>>();
  private readonly watchedFingerprints = new Map<SkillEngine, string>();
  private readonly debounceTimers = new Map<SkillEngine, ReturnType<typeof setTimeout>>();
  private readonly scanCache = new Map<string, EngineSkillScanEntry>();
  private catalogGeneration = 0;
  private watchTimer?: ReturnType<typeof setInterval>;
  private monitoredEngines: SkillEngine[] = [];
  private monitoredProjects: SkillProjectInfo[] = [];
  private stopped = false;

  constructor(private readonly dataDir: string, private readonly options: LocalSkillCatalogOptions = {}) {
    this.cacheFile = join(dataDir, CACHE_FILE);
    this.prefsFile = join(dataDir, PREFS_FILE);
    this.cache = this.loadCache();
    this.prefs = this.loadPrefs();
  }

  private invalidateScanCache(): void {
    this.catalogGeneration++;
    this.scanCache.clear();
  }

  private loadCache(): PersistedSkillCache {
    try {
      const parsed = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as PersistedSkillCache;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  }

  private saveCache(): void {
    this.invalidateScanCache();
    try {
      mkdirSync(dirname(this.cacheFile), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.cacheFile}.tmp`, JSON.stringify(this.cache, null, 2), { mode: 0o600 });
      renameSync(`${this.cacheFile}.tmp`, this.cacheFile);
    } catch { /* best-effort cache */ }
  }

  private loadPrefs(): PersistedSkillPrefs {
    try {
      const parsed = JSON.parse(readFileSync(this.prefsFile, 'utf8')) as Partial<PersistedSkillPrefs>;
      return {
        version: 1,
        claudeDisabledSkills: Array.isArray(parsed.claudeDisabledSkills) ? [...new Set(parsed.claudeDisabledSkills.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())))] : [],
        codexHiddenSkills: Array.isArray(parsed.codexHiddenSkills) ? [...new Set(parsed.codexHiddenSkills.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())))] : [],
        agyHiddenSkills: Array.isArray(parsed.agyHiddenSkills) ? [...new Set(parsed.agyHiddenSkills.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())))] : [],
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    } catch {
      return { version: 1, claudeDisabledSkills: [], codexHiddenSkills: [], agyHiddenSkills: [], updatedAt: new Date().toISOString() };
    }
  }

  private savePrefs(): void {
    this.invalidateScanCache();
    mkdirSync(dirname(this.prefsFile), { recursive: true, mode: 0o700 });
    this.prefs.updatedAt = new Date().toISOString();
    writeFileSync(`${this.prefsFile}.tmp`, JSON.stringify(this.prefs, null, 2), { mode: 0o600 });
    renameSync(`${this.prefsFile}.tmp`, this.prefsFile);
  }

  /** 返回当前在偃师内被禁用的 Claude 单条 Skill 名称（用于 --disallowedTools） */
  claudeDisabledSkills(): string[] {
    return [...this.prefs.claudeDisabledSkills];
  }

  /** 消费活跃会话上报的运行中命令（Claude system/init 或 agy ACP available_commands_update） */
  recordRuntimeCommands(engine: 'claude-code' | 'agy', commands: readonly RuntimeCommandInfo[]): void {
    const clean = commands
      .filter(c => typeof c.name === 'string' && c.name.trim())
      .map(c => ({
        name: c.name.trim().replace(/^\//, ''),
        ...(c.description?.trim() ? { description: c.description.trim() } : {}),
        ...(c.argumentHint?.trim() ? { argumentHint: c.argumentHint.trim() } : {}),
      }));
    if (engine === 'agy') {
      const prev = this.cache.agy?.runtimeCommands ?? [];
      if (JSON.stringify(prev) === JSON.stringify(clean)) return;
      this.cache = { ...this.cache, agy: { ...this.cache.agy, runtimeCommands: clean, probedAt: new Date().toISOString() } };
      this.saveCache();
    } else {
      const prev = this.cache.claude?.commands ?? [];
      if (!clean.length || JSON.stringify(prev) === JSON.stringify(clean)) return;
      this.cache = { ...this.cache, claude: { ...this.cache.claude, commands: clean, probedAt: new Date().toISOString() } };
      this.saveCache();
    }
  }

  /** 消费 Claude system/init 里的 slash_commands 与 skills 数组 */
  recordClaudeSystemInit(slashCommands?: readonly string[], skills?: readonly string[]): void {
    const nextSlash = (slashCommands ?? []).map(s => s.trim().replace(/^\//, '')).filter(Boolean);
    const nextSkills = (skills ?? []).map(s => s.trim().replace(/^\//, '')).filter(Boolean);
    const prev = this.cache.claude;
    if (JSON.stringify(prev?.runtimeSlashCommands ?? []) === JSON.stringify(nextSlash)
      && JSON.stringify(prev?.runtimeSkills ?? []) === JSON.stringify(nextSkills)) return;
    this.cache = {
      ...this.cache,
      claude: {
        commands: prev?.commands ?? [],
        ...prev,
        runtimeSlashCommands: nextSlash,
        runtimeSkills: nextSkills,
        probedAt: new Date().toISOString(),
      },
    };
    this.saveCache();
  }

  startMonitoring(engines: readonly SkillEngine[], projects: readonly SkillProjectInfo[]): void {
    this.monitoredEngines = [...new Set(engines.filter(isSkillSupportedEngine))];
    this.monitoredProjects = [...projects];
    this.stopped = false;
    const env = this.options.env ?? process.env;
    const currentProjectDirs = () => this.monitoredProjects.map(p => p.workspaceDir);
    const initialDirs = currentProjectDirs();
    for (const engine of this.monitoredEngines) {
      this.watchedFingerprints.set(engine, pathsFingerprint(watchedSkillPathsForEngine(engine, env, initialDirs)));
    }
    if (this.watchTimer) clearInterval(this.watchTimer);
    const watchIntervalMs = this.options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
    const debounceMs = this.options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
    if (watchIntervalMs > 0) {
      this.watchTimer = setInterval(() => {
        if (this.stopped) return;
        const projectDirs = currentProjectDirs();
        for (const engine of this.monitoredEngines) {
          const nextFp = pathsFingerprint(watchedSkillPathsForEngine(engine, env, projectDirs));
          const prevFp = this.watchedFingerprints.get(engine);
          if (prevFp !== undefined && nextFp !== prevFp) {
            this.watchedFingerprints.set(engine, nextFp);
            this.invalidateScanCache();
            const existing = this.debounceTimers.get(engine);
            if (existing) clearTimeout(existing);
            const timer = setTimeout(() => {
              this.debounceTimers.delete(engine);
              const latestDirs = currentProjectDirs();
              if (!this.stopped) void this.warmOne(engine, latestDirs[0]);
            }, debounceMs);
            timer.unref?.();
            this.debounceTimers.set(engine, timer);
          } else if (prevFp === undefined) {
            this.watchedFingerprints.set(engine, nextFp);
          }
        }
      }, watchIntervalMs);
      this.watchTimer.unref?.();
    }
  }

  /** 运行中热增删或重定位本地项目后同步更新技能监听目录并失效扫描缓存（LP-01） */
  updateMonitoredProjects(projects: readonly SkillProjectInfo[]): void {
    this.monitoredProjects = [...projects];
    const env = this.options.env ?? process.env;
    const projectDirs = this.monitoredProjects.map(p => p.workspaceDir);
    for (const engine of this.monitoredEngines) {
      this.watchedFingerprints.set(engine, pathsFingerprint(watchedSkillPathsForEngine(engine, env, projectDirs)));
    }
    this.invalidateScanCache();
  }

  stop(): void {
    this.stopped = true;
    if (this.watchTimer) { clearInterval(this.watchTimer); this.watchTimer = undefined; }
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const child of [...activeSkillProbeChildren]) killSkillProbeChild(child);
  }

  async warm(engines: readonly SkillEngine[], projectDir?: string): Promise<void> {
    const unique = [...new Set(engines.filter(isSkillSupportedEngine))];
    await Promise.all(unique.map(engine => this.warmOne(engine, projectDir)));
  }

  async refresh(engines: readonly SkillEngine[], projectDir?: string): Promise<void> {
    this.invalidateScanCache();
    const unique = [...new Set(engines.filter(isSkillSupportedEngine))];
    await Promise.all(unique.map(engine => this.warmOne(engine, projectDir, true)));
  }

  private async warmOne(engine: SkillEngine, projectDir?: string, explicit = false): Promise<void> {
    if (!isSkillSupportedEngine(engine)) return;
    if (this.inflight.has(engine)) return this.inflight.get(engine);
    const task = (async () => {
      const env = this.options.env ?? process.env;
      const timeoutMs = this.options.timeoutMs ?? PROBE_TIMEOUT_MS;
      try {
        if (engine === 'codex') {
          const cwds = projectDir ? [projectDir] : [];
          const res = this.options.probeCodex
            ? await this.options.probeCodex(cwds)
            : await probeCodexSkillsCli(resolveCodexCommand(this.options.codexCommand, env), cwds, env, timeoutMs);
          if (res) {
            this.cache = {
              ...this.cache,
              codex: { probedAt: new Date().toISOString(), ...(projectDir ? { cwd: projectDir } : {}), skills: res.skills, errors: res.errors },
            };
            this.saveCache();
          } else if (explicit) {
            this.cache = {
              ...this.cache,
              codex: { skills: this.cache.codex?.skills ?? [], errors: this.cache.codex?.errors ?? [], ...this.cache.codex, error: '未探测到 Codex app-server 响应，已回落磁盘扫描' },
            };
            this.invalidateScanCache();
          }
        } else if (engine === 'claude-code') {
          const res = this.options.probeClaude
            ? await this.options.probeClaude(projectDir)
            : await probeClaudeCommandsCli(this.options.claudeCommand ?? ['claude'], projectDir, env, timeoutMs);
          if (res) {
            this.cache = {
              ...this.cache,
              claude: { ...this.cache.claude, probedAt: new Date().toISOString(), commands: res.commands },
            };
            delete this.cache.claude!.error;
            this.saveCache();
          } else if (explicit) {
            this.cache = {
              ...this.cache,
              claude: { commands: this.cache.claude?.commands ?? [], ...this.cache.claude, error: '未探测到 Claude initialize 响应，已展示磁盘扫描结果' },
            };
            this.invalidateScanCache();
          }
        } else {
          // agy：仅记录刷新时间，保持零 session/new 污染
          this.cache = {
            ...this.cache,
            agy: { runtimeCommands: this.cache.agy?.runtimeCommands ?? [], ...this.cache.agy, probedAt: new Date().toISOString() },
          };
          delete this.cache.agy!.error;
          this.saveCache();
        }
      } catch (err) {
        if (explicit) {
          const message = (err as Error).message || '探测失败';
          if (engine === 'codex') this.cache = { ...this.cache, codex: { skills: this.cache.codex?.skills ?? [], errors: this.cache.codex?.errors ?? [], ...this.cache.codex, error: message } };
          else if (engine === 'claude-code') this.cache = { ...this.cache, claude: { commands: this.cache.claude?.commands ?? [], ...this.cache.claude, error: message } };
          else this.cache = { ...this.cache, agy: { runtimeCommands: this.cache.agy?.runtimeCommands ?? [], ...this.cache.agy, error: message } };
          this.invalidateScanCache();
        }
      } finally {
        this.inflight.delete(engine);
      }
    })();
    this.inflight.set(engine, task);
    return task;
  }

  /** 按引擎实时汇总当前 Skill 与诊断（带目录指纹 + 代际缓存，避免高频 1.5s 轮询阻塞磁盘 I/O）；同时缓存完整目录与管理视图投影 */
  private collectEngineSkills(
    engine: SkillEngine,
    project?: SkillProjectInfo,
    worktree?: string,
    opts?: { fastMemoryOnly?: boolean },
  ): {
    skills: DiscoveredSkill[];
    diagnostics: SkillDiagnosticError[];
    version: string;
    managedSkills: DiscoveredSkill[];
    managedDiagnostics: SkillDiagnosticError[];
    managedVersion: string;
  } {
    if (!isSkillSupportedEngine(engine)) {
      const emptyVersion = skillListVersion([], []);
      return {
        skills: [],
        diagnostics: [],
        version: emptyVersion,
        managedSkills: [],
        managedDiagnostics: [],
        managedVersion: emptyVersion,
      };
    }
    const env = this.options.env ?? process.env;
    const repoRoot = worktree || project?.workspaceDir;
    const cacheKey = `${engine}|${project?.id ?? ''}|${repoRoot ?? ''}`;
    const cached = this.scanCache.get(cacheKey);
    if (cached && cached.generation === this.catalogGeneration) {
      if (opts?.fastMemoryOnly) {
        return {
          skills: cached.skills,
          diagnostics: cached.diagnostics,
          version: cached.version,
          managedSkills: cached.managedSkills,
          managedDiagnostics: cached.managedDiagnostics,
          managedVersion: cached.managedVersion,
        };
      }
      const fp = pathsFingerprint(watchedSkillPathsForEngine(engine, env, repoRoot ? [repoRoot] : []));
      if (cached.fingerprint === fp) {
        return {
          skills: cached.skills,
          diagnostics: cached.diagnostics,
          version: cached.version,
          managedSkills: cached.managedSkills,
          managedDiagnostics: cached.managedDiagnostics,
          managedVersion: cached.managedVersion,
        };
      }
    }

    const result = this.scanEngineSkillsUncached(engine, env, project, worktree);
    const fingerprint = pathsFingerprint(watchedSkillPathsForEngine(engine, env, repoRoot ? [repoRoot] : []));
    const version = skillListVersion(result.skills, result.diagnostics);
    const managed = projectManagedView(result.skills, result.diagnostics);
    this.scanCache.delete(cacheKey);
    this.scanCache.set(cacheKey, {
      generation: this.catalogGeneration,
      fingerprint,
      skills: result.skills,
      diagnostics: result.diagnostics,
      version,
      managedSkills: managed.skills,
      managedDiagnostics: managed.diagnostics,
      managedVersion: managed.version,
    });
    if (this.scanCache.size > MAX_SCAN_CACHE_ENTRIES) {
      const oldest = this.scanCache.keys().next().value;
      if (oldest !== undefined) this.scanCache.delete(oldest);
    }
    return {
      ...result,
      version,
      managedSkills: managed.skills,
      managedDiagnostics: managed.diagnostics,
      managedVersion: managed.version,
    };
  }

  private scanEngineSkillsUncached(
    engine: SkillEngine,
    env: NodeJS.ProcessEnv,
    project?: SkillProjectInfo,
    worktree?: string,
  ): { skills: DiscoveredSkill[]; diagnostics: SkillDiagnosticError[] } {
    if (!isSkillSupportedEngine(engine)) {
      return { skills: [], diagnostics: [] };
    }
    if (engine === 'agy') {
      const scanned = scanAgySkills({ env, project, worktree });
      const merged = deduplicateByResolvedPath([...scanned.skills, ...scanBundledCollabSkills('agy')]);
      const hidden = new Set(this.prefs.agyHiddenSkills);
      for (const skill of merged) {
        skill.hiddenInMenu = hidden.has(skill.name);
        skill.enabled = true;
      }
      return { skills: annotateShadowing(merged), diagnostics: scanned.diagnostics };
    }
    if (engine === 'claude-code') {
      const scanned = scanClaudeDiskSkills({
        env,
        project,
        worktree,
        initCommands: this.cache.claude?.commands,
      });
      const merged = deduplicateByResolvedPath([...scanned.skills, ...scanBundledCollabSkills('claude-code')]);
      const disabled = new Set(this.prefs.claudeDisabledSkills);
      for (const skill of merged) {
        if (disabled.has(skill.name)) {
          skill.enabled = false;
          skill.hiddenInMenu = true;
        }
      }
      return { skills: annotateShadowing(merged), diagnostics: scanned.diagnostics };
    }
    // Codex：优先用缓存的 skills/list（如 cwd 匹配或无特定 worktree），再叠合 worktree 仓库技能；
    // 若 skills/list 因配置重载失败等报错返回空列表，则回落磁盘扫描并保留原始诊断提示，避免技能全空。
    const cachedCodex = this.cache.codex;
    const repoRoot = worktree || project?.workspaceDir;
    const codexDiagnostics: SkillDiagnosticError[] = (cachedCodex?.errors ?? []).map(err => ({
      engine: 'codex',
      path: err.path,
      message: err.message,
    }));
    const codexUsableCache = Boolean(
      cachedCodex
      && (
        cachedCodex.skills.length > 0
        || (cachedCodex.probedAt && codexDiagnostics.length === 0 && !cachedCodex.error)
      ),
    );
    const codexHidden = new Set(this.prefs.codexHiddenSkills);
    const applyCodexBundledPrefs = (items: DiscoveredSkill[]): DiscoveredSkill[] => items.map(skill => {
      if (skill.origin !== 'armil_bundled') return skill;
      return {
        ...skill,
        hiddenInMenu: codexHidden.has(skill.name),
        toggleCapability: 'menu_hide_only',
      };
    });
    const bundledCodex = scanBundledCollabSkills('codex');
    if (cachedCodex && codexUsableCache) {
      const diagnostics: SkillDiagnosticError[] = [...codexDiagnostics];
      let list = normalizeCodexSkills(cachedCodex.skills, project?.id);
      // 如果指定了与缓存不同的 worktree/project，补充扫描该仓库的 .agents/skills 与 .codex/skills
      if (repoRoot && cachedCodex.cwd && safeRealpath(repoRoot) !== safeRealpath(cachedCodex.cwd)) {
        const nonRepo = list.filter(item => item.scope !== 'project');
        const repoSkills = scanCodexRepoSkills(repoRoot, project?.id, env, diagnostics);
        list = [...repoSkills, ...nonRepo];
      }
      return { skills: annotateShadowing(applyCodexBundledPrefs(deduplicateByResolvedPath([...list, ...bundledCodex]))), diagnostics };
    }
    const fallback = scanCodexFallbackDiskSkills({ env, project, worktree });
    const diagnostics = deduplicateDiagnostics([...codexDiagnostics, ...fallback.diagnostics]);
    return { skills: annotateShadowing(applyCodexBundledPrefs(deduplicateByResolvedPath([...fallback.skills, ...bundledCodex]))), diagnostics };
  }

  /** 返回供 /api/v1/cockpit 引擎状态卡片使用的轻量计数与目录版本（计数用管理视图口径，skillVersion 沿用完整目录版本以确保 / 菜单缓存零回归） */
  engineSkillCounts(engine: SkillEngine, project?: SkillProjectInfo): { skillCount: number; skillErrorCount: number; skillVersion: string } | undefined {
    if (!isSkillSupportedEngine(engine)) return undefined;
    const { managedSkills, managedDiagnostics, version } = this.collectEngineSkills(engine, project, undefined, { fastMemoryOnly: true });
    const active = managedSkills.filter(skill => !skill.shadowedBy && skill.enabled && !skill.hiddenInMenu);
    return { skillCount: active.length, skillErrorCount: managedDiagnostics.length, skillVersion: version };
  }

  /** 返回技能管理页快照；默认仅返回管理视图投影（隐藏 Agent/系统/Armil 内置技能），传 includeBuiltin: true 可访问底层完整目录 */
  snapshot(params: {
    engines: readonly SkillEngine[];
    projects: readonly SkillProjectInfo[];
    selectedProjectId?: string;
    worktree?: string;
    includeBuiltin?: boolean;
  }): CockpitSkillsSnapshot {
    const selectedProject = params.projects.find(p => p.id === params.selectedProjectId) ?? params.projects[0];
    const includeBuiltin = params.includeBuiltin === true;
    const allSkills: DiscoveredSkill[] = [];
    const allDiagnostics: SkillDiagnosticError[] = [];
    const engineMap = {} as Record<SkillEngine, SkillEngineSummary>;

    for (const engine of SKILL_SUPPORTED_ENGINES) {
      if (!params.engines.includes(engine)) {
        engineMap[engine] = { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } };
        continue;
      }
      const collected = this.collectEngineSkills(engine, selectedProject, params.worktree);
      const skills = includeBuiltin ? collected.skills : collected.managedSkills;
      const diagnostics = includeBuiltin ? collected.diagnostics : collected.managedDiagnostics;
      const version = collected.version;
      allSkills.push(...skills);
      allDiagnostics.push(...diagnostics);
      const cacheEntry = engine === 'codex' ? this.cache.codex : engine === 'claude-code' ? this.cache.claude : this.cache.agy;
      const enabledCount = skills.filter(s => !s.shadowedBy && s.enabled && !s.hiddenInMenu).length;
      const disabledCount = skills.filter(s => !s.shadowedBy && (!s.enabled || s.hiddenInMenu)).length;
      const shadowedCount = skills.filter(s => Boolean(s.shadowedBy)).length;
      engineMap[engine] = {
        ...(cacheEntry?.probedAt ? { probedAt: cacheEntry.probedAt } : {}),
        ...(this.inflight.has(engine) ? { refreshing: true } : {}),
        ...(cacheEntry?.error ? { error: cacheEntry.error } : {}),
        skillVersion: version,
        counts: {
          total: skills.length,
          enabled: enabledCount,
          disabled: disabledCount,
          errors: diagnostics.length,
          shadowed: shadowedCount,
        },
      };
    }

    return {
      projects: params.projects.map(({ id, name }) => ({ id, name })),
      ...(selectedProject ? { selectedProjectId: selectedProject.id } : {}),
      engines: engineMap,
      skills: allSkills,
      diagnostics: allDiagnostics,
    };
  }

  /** 返回指定引擎的原生实测命令 + 第一层 UI 联动子菜单命令 */
  commandsForEngine(engine: SkillEngine, scope: 'new' | 'session', sessionRuntimeCommands?: readonly RuntimeCommandInfo[]): SlashCommandDescriptor[] {
    const list: SlashCommandDescriptor[] = [...UI_SUBMENU_COMMANDS];
    if (!isSkillSupportedEngine(engine)) {
      return list;
    }
    if (scope === 'new') {
      if (engine === 'codex') {
        list.push(...CODEX_VERIFIED_NATIVE_COMMANDS.filter(cmd => !cmd.requiresActiveSession));
      } else if (engine === 'claude-code') {
        for (const [name, meta] of Object.entries(CLAUDE_VERIFIED_NATIVE_COMMANDS)) {
          if (!meta.requiresActiveSession) list.push({ name, ...meta, category: 'engine_native', probeVerified: true });
        }
      } else {
        for (const [name, meta] of Object.entries(AGY_VERIFIED_NATIVE_COMMANDS)) {
          if (!meta.requiresActiveSession) list.push({ name, ...meta, category: 'engine_native', probeVerified: true });
        }
      }
      return list;
    }

    if (engine === 'codex') {
      list.push(...CODEX_VERIFIED_NATIVE_COMMANDS);
      return list;
    }

    if (engine === 'claude-code') {
      const discovered = new Map<string, RuntimeCommandInfo>();
      for (const cmd of this.cache.claude?.commands ?? []) discovered.set(cmd.name.toLowerCase(), cmd);
      for (const name of this.cache.claude?.runtimeSlashCommands ?? []) {
        if (!discovered.has(name.toLowerCase())) discovered.set(name.toLowerCase(), { name });
      }
      const hasDiscovery = discovered.size > 0;
      for (const [name, meta] of Object.entries(CLAUDE_VERIFIED_NATIVE_COMMANDS)) {
        if (hasDiscovery && !discovered.has(name) && name !== 'compact' && name !== 'clear' && name !== 'goal') continue;
        const found = discovered.get(name);
        list.push({
          name,
          ...meta,
          ...(found?.argumentHint ? { argumentHint: found.argumentHint } : {}),
          category: 'engine_native',
          probeVerified: true,
        });
      }
      return list;
    }

    // agy：优先用活跃会话 ACP 上报的 available_commands，其次用缓存
    const reported = sessionRuntimeCommands?.length ? sessionRuntimeCommands : (this.cache.agy?.runtimeCommands ?? []);
    const reportedMap = new Map(reported.map(cmd => [cmd.name.toLowerCase(), cmd]));
    const hasReported = reportedMap.size > 0;
    for (const [name, meta] of Object.entries(AGY_VERIFIED_NATIVE_COMMANDS)) {
      if (hasReported && !reportedMap.has(name) && name !== 'compact' && name !== 'goal') continue;
      const found = reportedMap.get(name);
      list.push({
        name,
        ...meta,
        ...(found?.description ? { description: found.description } : {}),
        ...(found?.argumentHint ? { argumentHint: found.argumentHint } : {}),
        category: 'engine_native',
        probeVerified: true,
      });
    }
    return list;
  }

  /** 返回供前端 `/` 浮层消费的精简有效目录 */
  slashCatalog(params: {
    engine: SkillEngine;
    scope: 'new' | 'session';
    project?: SkillProjectInfo;
    worktree?: string;
    sessionRuntimeCommands?: readonly RuntimeCommandInfo[];
  }): CockpitSlashCatalog {
    const { skills } = this.collectEngineSkills(params.engine, params.project, params.worktree);
    const activeSkills: SlashSkillItem[] = skills
      .filter(skill => !skill.shadowedBy && skill.enabled && !skill.hiddenInMenu)
      .map(skill => ({
        id: skill.id,
        name: skill.name,
        ...(skill.displayName ? { displayName: skill.displayName } : {}),
        description: skill.description,
        ...(skill.shortDescription ? { shortDescription: skill.shortDescription } : {}),
        scope: skill.scope,
        originPath: skill.originPath,
        resolvedPath: skill.resolvedPath,
        entryFilePath: skill.entryFilePath,
        ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
        ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
        ...(skill.shadows?.some(item => item.scope !== 'project') && skill.scope === 'project' ? { overridesGlobal: true } : {}),
      }));
    const commands = this.commandsForEngine(params.engine, params.scope, params.sessionRuntimeCommands);
    const catalogVersion = hashId(JSON.stringify([
      params.engine,
      params.scope,
      activeSkills.map(s => [s.id, s.name, s.entryFilePath]),
      commands.map(c => c.name),
    ]));
    return { engine: params.engine, skills: activeSkills, commands, catalogVersion };
  }

  /** 校验前端传来的 skills[] 是否均属于该引擎+上下文的合法已发现 Skill（防止伪造任意路径） */
  resolveAllowedSkills(params: {
    engine: SkillEngine;
    requested?: readonly { name: string; path?: string }[];
    project?: SkillProjectInfo;
    worktree?: string;
  }): SkillRef[] {
    if (!params.requested?.length) return [];
    const { skills } = this.collectEngineSkills(params.engine, params.project, params.worktree);
    const active = skills.filter(s => !s.shadowedBy && s.enabled && !s.hiddenInMenu);
    const byName = new Map(active.map(s => [s.name.toLowerCase(), s]));
    const resolved: SkillRef[] = [];
    const seen = new Set<string>();
    for (const item of params.requested) {
      const cleanName = item.name?.trim().replace(/^\//, '');
      if (!cleanName || seen.has(cleanName.toLowerCase())) continue;
      const matched = byName.get(cleanName.toLowerCase());
      if (!matched) continue;
      seen.add(cleanName.toLowerCase());
      resolved.push({
        name: matched.name,
        path: matched.entryFilePath,
        ...(matched.displayName ? { displayName: matched.displayName } : {}),
        scope: matched.scope,
      });
    }
    return resolved;
  }

  /** 只读安全读取指定 Skill 的 SKILL.md 或附属文件（严格限制在 resolvedPath 根内） */
  readSkillContent(params: {
    skillId: string;
    file?: string;
    engines: readonly SkillEngine[];
    projects: readonly SkillProjectInfo[];
    selectedProjectId?: string;
    worktree?: string;
  }): SkillContentResult {
    const snap = this.snapshot({ ...params, includeBuiltin: true });
    const skill = snap.skills.find(candidate => candidate.id === params.skillId);
    if (!skill) throw new SkillCatalogError(404, '找不到指定的技能');
    const rootStat = safeStat(skill.resolvedPath);
    if (!rootStat) throw new SkillCatalogError(404, '该技能对应的本机文件不存在（可能仅由运行时协议上报）');

    const isSingleFile = rootStat.isFile();
    const rootDir = isSingleFile ? dirname(skill.resolvedPath) : skill.resolvedPath;
    const requestedFile = params.file?.trim();

    let targetPath: string;
    let displayFile: string;
    if (!requestedFile) {
      targetPath = isSingleFile ? skill.resolvedPath : join(skill.resolvedPath, 'SKILL.md');
      displayFile = isSingleFile ? basename(skill.resolvedPath) : 'SKILL.md';
    } else {
      if (requestedFile.includes('\0') || isAbsolute(requestedFile) || isSingleFile) {
        throw new SkillCatalogError(400, '非法的文件路径');
      }
      targetPath = resolve(rootDir, requestedFile);
      const lexicalRel = relative(rootDir, targetPath);
      if (!lexicalRel || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
        throw new SkillCatalogError(403, '路径超出该技能目录范围，已拒绝访问');
      }
      displayFile = requestedFile.replace(/\\/g, '/');
    }

    const realTarget = safeRealpath(targetPath);
    if (!realTarget) throw new SkillCatalogError(404, `找不到文件：${displayFile}`);
    const realRoot = safeRealpath(rootDir) ?? rootDir;
    const rel = relative(realRoot, realTarget);
    if (isSingleFile) {
      if (realTarget !== skill.resolvedPath) throw new SkillCatalogError(403, '路径超出该技能文件范围');
    } else if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new SkillCatalogError(403, '路径超出该技能目录范围，已拒绝访问');
    }

    const st = safeStat(realTarget);
    if (!st?.isFile()) throw new SkillCatalogError(415, '只能预览普通文本文件');
    // 严格有界读取：仅读取前 MAX_CONTENT_BYTES（256 KB），避免大文件 OOM
    const readLen = Math.min(st.size, MAX_CONTENT_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    const fd = openSync(realTarget, 'r');
    try {
      while (bytesRead < readLen) {
        const n = readSync(fd, buf, bytesRead, readLen - bytesRead, bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
    } finally {
      closeSync(fd);
    }
    const rawBytes = buf.subarray(0, bytesRead);
    const sample = rawBytes.subarray(0, Math.min(rawBytes.length, 4096));
    if (sample.includes(0)) throw new SkillCatalogError(415, '二进制文件不支持在偃师内预览');
    const truncated = st.size > MAX_CONTENT_BYTES;
    const content = rawBytes.toString('utf8');

    return {
      skillId: skill.id,
      file: displayFile,
      content,
      size: st.size,
      ...(truncated ? { truncated: true } : {}),
      resolvedPath: realTarget,
      rootPath: isSingleFile ? dirname(skill.resolvedPath) : skill.resolvedPath,
    };
  }

  /** 按三引擎真实能力分层切换启用/禁用或菜单显隐 */
  async toggleSkill(params: {
    engine: SkillEngine;
    skillId: string;
    enabled: boolean;
    engines: readonly SkillEngine[];
    projects: readonly SkillProjectInfo[];
    selectedProjectId?: string;
    worktree?: string;
  }): Promise<SkillToggleResult> {
    const snap = this.snapshot({ ...params, includeBuiltin: true });
    const skill = snap.skills.find(candidate => candidate.id === params.skillId && candidate.engine === params.engine);
    if (!skill) throw new SkillCatalogError(404, '找不到指定的技能');
    const env = this.options.env ?? process.env;
    const timeoutMs = this.options.timeoutMs ?? PROBE_TIMEOUT_MS;

    if (params.engine === 'codex') {
      // 偃师自带 builtin 技能（如 /collab-*）绝不写入 ~/.codex/config.toml，仅在偃师 / 菜单显隐
      if (skill.toggleCapability === 'menu_hide_only') {
        const hidden = new Set(this.prefs.codexHiddenSkills);
        if (params.enabled) hidden.delete(skill.name);
        else hidden.add(skill.name);
        this.prefs.codexHiddenSkills = [...hidden].sort();
        this.savePrefs();
        const refreshed = this.snapshot({ ...params, includeBuiltin: true }).skills.find(candidate => candidate.id === skill.id) ?? {
          ...skill,
          enabled: true,
          hiddenInMenu: !params.enabled,
        };
        return {
          skill: refreshed,
          effectScope: 'menu_hide_only',
          notice: params.enabled
            ? '已恢复在偃师 / 菜单显示。'
            : '已从偃师 / 菜单隐藏（不改动 ~/.codex/config.toml）。',
        };
      }
      const targetConfigPath = skill.nativePath ?? skill.entryFilePath;
      const result = this.options.toggleCodex
        ? await this.options.toggleCodex({ path: targetConfigPath, name: skill.name, enabled: params.enabled })
        : await writeCodexSkillConfigCli(
          resolveCodexCommand(this.options.codexCommand, env),
          { path: targetConfigPath, enabled: params.enabled },
          env,
          timeoutMs,
        );
      // 仅精确更新目标路径对应的缓存行，不误伤同名不同作用域的 Skill
      if (this.cache.codex) {
        this.cache.codex.skills = this.cache.codex.skills.map(row =>
          (row.path === targetConfigPath || safeRealpath(row.path) === skill.entryFilePath)
            ? { ...row, enabled: result.effectiveEnabled }
            : row,
        );
        this.saveCache();
      } else {
        this.invalidateScanCache();
      }
      const refreshed = this.snapshot({ ...params, includeBuiltin: true }).skills.find(candidate => candidate.id === skill.id) ?? {
        ...skill,
        enabled: result.effectiveEnabled,
        hiddenInMenu: !result.effectiveEnabled,
      };
      return {
        skill: refreshed,
        effectScope: 'native_global',
        notice: result.effectiveEnabled
          ? '已写入 Codex 全局配置并启用，新轮次与 / 菜单即时生效。'
          : '已写入 Codex 全局配置并禁用，新轮次与 / 菜单即时生效。',
      };
    }

    if (params.engine === 'claude-code') {
      const next = new Set(this.prefs.claudeDisabledSkills);
      if (params.enabled) next.delete(skill.name);
      else next.add(skill.name);
      this.prefs.claudeDisabledSkills = [...next].sort();
      this.savePrefs();
      const refreshed = this.snapshot({ ...params, includeBuiltin: true }).skills.find(candidate => candidate.id === skill.id) ?? {
        ...skill,
        enabled: params.enabled,
        hiddenInMenu: !params.enabled,
      };
      return {
        skill: refreshed,
        effectScope: 'cockpit_session',
        notice: params.enabled
          ? '已在偃师重新启用；/ 菜单已立即更新，已运行中的 Claude 会话需续接或新开后对模型生效。'
          : '已在偃师禁用（不改动 ~/.claude/settings.json）；/ 菜单已立即隐藏，已运行中的 Claude 会话需续接或新开后对模型生效。',
      };
    }

    // agy：仅在偃师 / 菜单中隐藏，不修改原生文件
    const hidden = new Set(this.prefs.agyHiddenSkills);
    if (params.enabled) hidden.delete(skill.name);
    else hidden.add(skill.name);
    this.prefs.agyHiddenSkills = [...hidden].sort();
    this.savePrefs();
    const refreshed = this.snapshot({ ...params, includeBuiltin: true }).skills.find(candidate => candidate.id === skill.id) ?? {
      ...skill,
      enabled: true,
      hiddenInMenu: !params.enabled,
    };
    return {
      skill: refreshed,
      effectScope: 'menu_hide_only',
      notice: params.enabled
        ? '已恢复在偃师 / 菜单显示。'
        : '已从偃师 / 菜单隐藏（agy 暂无单条原生禁用开关，模型仍可能在自然语言任务中自动发现）。',
    };
  }
}
