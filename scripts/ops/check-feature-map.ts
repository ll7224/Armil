/**
 * Feature Map 机械防漂移校验引擎（C1～C6）
 *
 * 零外部依赖（仅用 Node 内置模块），同时兼容 `pnpm map:check` / `pnpm test` (`tsx`) 与 Node 22.18+/24 直接运行。
 *
 * 校验内容：
 * - C1: Frontmatter Schema、文件名与 id 一致、标准标题完整性、README 索引闭环
 * - C2: Frontmatter 路径/glob、Markdown 相对链接与正文反引号仓库路径零死链
 * - C3: 巨型共享 Hub `touches[].anchors` 稳定符号/路由/DOM 锚点存在性
 * - C4: 受管生产源码 100% 归属覆盖（零孤儿文件、零重复 owns 冲突）
 * - C5: Active → Deprecated 相对 import 单向依赖棘轮（禁止新增、陈旧基线强制收紧）
 * - C6: 上下文体积预算硬上限（README / Active / Deprecated / AGENTS.md / CLAUDE.md）与 Skill 落盘校验
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FEATURE_MAP_BUDGETS = {
  readmeBytes: 8 * 1024,
  activeSliceBytes: 10 * 1024,
  deprecatedSliceBytes: 12 * 1024,
  agentsMdBytes: 4 * 1024,
  claudeMdBytes: 8 * 1024,
} as const;

const ACTIVE_REQUIRED_HEADINGS = [
  '## 1. 功能边界',
  '## 2. 架构不变量与防漂移红线',
  '## 3. 端到端代码导航',
  '## 4. 运行时如何到达',
  '## 5. 如何驱动与验证',
  '## 6. 活坑记录',
] as const;

const DEPRECATED_REQUIRED_HEADINGS = [
  '## 1. 隔离与冻结红线',
  '## 2. 资产范围与可整块删除清单',
  '## 3. 存量 Active → Deprecated 耦合接缝',
  '## 4. 删除时同步清理清单',
] as const;

export type FeatureStatus = 'active' | 'deprecated';
export type FeatureGroup = 'cockpit' | 'platform' | 'deprecated';

export interface HubTouchSpec {
  file: string;
  anchors: string[];
}

export interface FeatureFrontmatter {
  id: string;
  title: string;
  status: FeatureStatus;
  group: FeatureGroup;
  summary: string;
  keywords: string[];
  owns: string[];
  touches?: HubTouchSpec[];
  tests?: string[];
  probes?: string[];
  specs?: string[];
}

export interface QuarantineEdge {
  from: string;
  to: string;
  note?: string;
}

export interface FeatureMapIssue {
  code:
    | 'C1_MISSING_FILE'
    | 'C1_SCHEMA_ERROR'
    | 'C1_ID_MISMATCH'
    | 'C1_DUPLICATE_ID'
    | 'C1_MISSING_HEADING'
    | 'C1_INDEX_MISMATCH'
    | 'C2_DEAD_PATH'
    | 'C2_DEAD_LINK'
    | 'C3_MISSING_ANCHOR'
    | 'C4_ORPHAN_FILE'
    | 'C4_OVERLAP_OWNERSHIP'
    | 'C5_BASELINE_INVALID'
    | 'C5_NEW_DEPRECATED_IMPORT'
    | 'C5_STALE_BASELINE_EDGE'
    | 'C6_BUDGET_EXCEEDED'
    | 'C6_SKILL_MISSING';
  file?: string;
  message: string;
}

export interface VerifyFeatureMapOptions {
  enforceClaudeMdBudget?: boolean;
  enforceSkillPresence?: boolean;
  budgets?: Partial<typeof FEATURE_MAP_BUDGETS>;
}

export interface FeatureMapStats {
  activeSlices: number;
  deprecatedSlices: number;
  managedFiles: number;
  activeFiles: number;
  deprecatedFiles: number;
  activeToDeprecatedEdges: number;
  anchorsChecked: number;
  claudeMdBytes?: number;
}

export interface VerifyFeatureMapResult {
  ok: boolean;
  issues: FeatureMapIssue[];
  stats: FeatureMapStats;
}

function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

function isGlobPattern(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = toPosix(pattern).replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
    return trimmed.slice(1, -1).replaceAll('\'\'', '\'');
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = '';
  let quote: '"' | '\'' | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        i++;
        cur += inner[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      const val = unquoteScalar(cur);
      if (val) items.push(val);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const last = unquoteScalar(cur);
  if (last) items.push(last);
  return items;
}

/**
 * 轻量确定性 YAML Frontmatter 解析器：支持标量、行内数组、多行字符串列表及 touches 对象列表。
 */
export function parseSimpleFrontmatterYaml(yamlText: string): Record<string, unknown> {
  const lines = yamlText.split(/\r?\n/);
  const result: Record<string, unknown> = {};
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    if (/^\s/.test(rawLine)) {
      throw new Error(`第 ${i + 1} 行意外缩进：${rawLine}`);
    }
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx <= 0) {
      throw new Error(`第 ${i + 1} 行缺少键名分隔符 ':'：${rawLine}`);
    }
    const key = rawLine.slice(0, colonIdx).trim();
    const rest = rawLine.slice(colonIdx + 1).trim();

    if (rest) {
      if (rest.startsWith('[') && rest.endsWith(']')) {
        result[key] = parseInlineArray(rest);
      } else {
        result[key] = unquoteScalar(rest);
      }
      i++;
      continue;
    }

    // 块级列表（字符串列表或 touches 对象列表）
    i++;
    if (key === 'touches') {
      const touches: Array<{ file?: string; anchors?: string[] }> = [];
      while (i < lines.length) {
        const l = lines[i];
        const t = l.trim();
        if (!t || t.startsWith('#')) {
          i++;
          continue;
        }
        if (!/^\s/.test(l)) break;
        const fileMatch = /^\s+-\s+file:\s*(.+)$/.exec(l);
        if (fileMatch) {
          touches.push({ file: unquoteScalar(fileMatch[1]), anchors: [] });
          i++;
          continue;
        }
        if (/^\s+anchors:\s*\[.*\]\s*$/.test(l)) {
          const arrMatch = /anchors:\s*(\[.*\])\s*$/.exec(l)!;
          const current = touches.at(-1);
          if (!current) throw new Error(`第 ${i + 1} 行 anchors 缺少前置 file`);
          current.anchors = parseInlineArray(arrMatch[1]);
          i++;
          continue;
        }
        if (/^\s+anchors:\s*$/.test(l)) {
          const current = touches.at(-1);
          if (!current) throw new Error(`第 ${i + 1} 行 anchors 缺少前置 file`);
          i++;
          while (i < lines.length) {
            const al = lines[i];
            const at = al.trim();
            if (!at || at.startsWith('#')) {
              i++;
              continue;
            }
            const itemMatch = /^\s{4,}-\s+(.+)$/.exec(al);
            if (!itemMatch) break;
            current.anchors!.push(unquoteScalar(itemMatch[1]));
            i++;
          }
          continue;
        }
        throw new Error(`第 ${i + 1} 行无法解析 touches 条目：${l}`);
      }
      result[key] = touches;
    } else {
      const arr: string[] = [];
      while (i < lines.length) {
        const l = lines[i];
        const t = l.trim();
        if (!t || t.startsWith('#')) {
          i++;
          continue;
        }
        if (!/^\s/.test(l)) break;
        const itemMatch = /^\s+-\s+(.+)$/.exec(l);
        if (!itemMatch) {
          throw new Error(`第 ${i + 1} 行无法解析列表项：${l}`);
        }
        arr.push(unquoteScalar(itemMatch[1]));
        i++;
      }
      result[key] = arr;
    }
  }
  return result;
}

const ALLOWED_FRONTMATTER_KEYS = new Set([
  'id', 'title', 'status', 'group', 'summary', 'keywords', 'owns', 'touches', 'tests', 'probes', 'specs',
]);

function validateFrontmatter(obj: Record<string, unknown>): { ok: true; data: FeatureFrontmatter } | { ok: false; error: string } {
  const errors: string[] = [];
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_FRONTMATTER_KEYS.has(k)) errors.push(`未知字段 ${k}`);
  }
  const reqStr = (k: string): string => {
    const v = obj[k];
    if (typeof v !== 'string' || !v.trim()) {
      errors.push(`${k} 必须为非空字符串`);
      return '';
    }
    return v;
  };
  const optStrArr = (k: string, required: boolean): string[] | undefined => {
    const v = obj[k];
    if (v === undefined) {
      if (required) errors.push(`${k} 必填且不能为空数组`);
      return undefined;
    }
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) {
      errors.push(`${k} 必须为非空字符串数组`);
      return undefined;
    }
    if (required && v.length === 0) errors.push(`${k} 至少包含 1 项`);
    return v as string[];
  };

  const id = reqStr('id');
  if (id && !/^[a-z0-9][a-z0-9-]*$/.test(id)) errors.push('id 必须为 kebab-case');
  const title = reqStr('title');
  const status = reqStr('status');
  if (status && status !== 'active' && status !== 'deprecated') errors.push('status 必须为 active 或 deprecated');
  const group = reqStr('group');
  if (group && group !== 'cockpit' && group !== 'platform' && group !== 'deprecated') {
    errors.push('group 必须为 cockpit、platform 或 deprecated');
  }
  if (status === 'deprecated' && group !== 'deprecated') errors.push('status 为 deprecated 时 group 必须为 deprecated');
  if (status === 'active' && group === 'deprecated') errors.push('status 为 active 时 group 不能为 deprecated');

  const summary = reqStr('summary');
  const keywords = optStrArr('keywords', true) ?? [];
  const owns = optStrArr('owns', true) ?? [];
  const tests = optStrArr('tests', false);
  const probes = optStrArr('probes', false);
  const specs = optStrArr('specs', false);

  let touches: HubTouchSpec[] | undefined;
  if (obj.touches !== undefined) {
    if (!Array.isArray(obj.touches)) {
      errors.push('touches 必须为数组');
    } else {
      touches = [];
      for (const [idx, item] of obj.touches.entries()) {
        if (!item || typeof item !== 'object') {
          errors.push(`touches[${idx}] 必须为对象`);
          continue;
        }
        const rec = item as Record<string, unknown>;
        if (typeof rec.file !== 'string' || !rec.file.trim()) {
          errors.push(`touches[${idx}].file 必须为非空字符串`);
          continue;
        }
        if (!Array.isArray(rec.anchors) || rec.anchors.length === 0 || rec.anchors.some((a) => typeof a !== 'string' || !a.trim())) {
          errors.push(`touches[${idx}].anchors 必须为非空字符串数组`);
          continue;
        }
        touches.push({ file: rec.file, anchors: rec.anchors as string[] });
      }
    }
  }

  if (errors.length > 0) return { ok: false, error: errors.join('；') };
  return {
    ok: true,
    data: {
      id,
      title,
      status: status as FeatureStatus,
      group: group as FeatureGroup,
      summary,
      keywords,
      owns,
      ...(touches ? { touches } : {}),
      ...(tests ? { tests } : {}),
      ...(probes ? { probes } : {}),
      ...(specs ? { specs } : {}),
    },
  };
}

function validateBaseline(raw: unknown): { ok: true; edges: QuarantineEdge[] } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '根节点必须为对象' };
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return { ok: false, error: 'version 必须为 1' };
  if (!Array.isArray(obj.edges)) return { ok: false, error: 'edges 必须为数组' };
  const edges: QuarantineEdge[] = [];
  for (const [idx, item] of obj.edges.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `edges[${idx}] 必须为对象` };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.from !== 'string' || !rec.from.trim() || typeof rec.to !== 'string' || !rec.to.trim()) {
      return { ok: false, error: `edges[${idx}] 必须包含非空字符串 from 与 to` };
    }
    if (rec.note !== undefined && typeof rec.note !== 'string') {
      return { ok: false, error: `edges[${idx}].note 必须为字符串` };
    }
    edges.push({ from: rec.from, to: rec.to, ...(rec.note !== undefined ? { note: rec.note } : {}) });
  }
  return { ok: true, edges };
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', '.git', 'coverage']);

function walkRepoFiles(rootDir: string, relDir: string, out: string[]): void {
  const absDir = join(rootDir, relDir);
  if (!existsSync(absDir)) return;
  const entries = readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkRepoFiles(rootDir, relDir ? `${relDir}/${entry.name}` : entry.name, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(relDir ? `${relDir}/${entry.name}` : entry.name);
    }
  }
}

function collectAllFilesUnder(rootDir: string, roots: readonly string[]): string[] {
  const files: string[] = [];
  for (const r of roots) {
    const abs = join(rootDir, r);
    if (!existsSync(abs)) continue;
    const st = lstatSync(abs);
    if (st.isDirectory()) walkRepoFiles(rootDir, r, files);
    else if (st.isFile() || st.isSymbolicLink()) files.push(r);
  }
  return [...new Set(files)].sort();
}

export function collectManagedSourceFiles(rootDir: string): string[] {
  const result = new Set<string>();
  const addWalk = (relDir: string, predicate: (relPath: string) => boolean) => {
    const files: string[] = [];
    walkRepoFiles(rootDir, relDir, files);
    for (const f of files) {
      if (predicate(f)) result.add(f);
    }
  };

  addWalk('src', (f) => f.endsWith('.ts'));
  addWalk('desktop/src', (f) => f.endsWith('.ts'));
  addWalk('desktop/src-tauri/src', (f) => f.endsWith('.rs'));
  addWalk('scripts/cockpit', (f) => f.endsWith('.cjs'));
  addWalk('scripts/ops', (f) => f.endsWith('.ts') || f.endsWith('.sh'));

  for (const exact of ['docker/worker/agent-os-relay', 'docker/worker/local-snapshots.cjs']) {
    if (existsSync(join(rootDir, exact))) result.add(exact);
  }

  return [...result].sort();
}

function splitFrontmatter(raw: string): { yaml: string; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return null;
  return { yaml: match[1], body: match[2] };
}

function matchPattern(pattern: string, candidatePool: readonly string[], rootDir: string): string[] {
  const clean = toPosix(pattern).replace(/^\.\//, '');
  if (!isGlobPattern(clean)) {
    const abs = join(rootDir, clean);
    if (!existsSync(abs)) return [];
    const st = statSync(abs);
    if (st.isDirectory()) {
      const prefix = clean.endsWith('/') ? clean : `${clean}/`;
      return candidatePool.filter((f) => f.startsWith(prefix));
    }
    return [clean];
  }
  const rx = globToRegExp(clean);
  return candidatePool.filter((f) => rx.test(f));
}

function stripJsComments(source: string): string {
  const chunks: string[] = [];
  let i = 0;
  let segStart = 0;
  const n = source.length;
  while (i < n) {
    const ch = source.charCodeAt(i);
    if (ch === 39 || ch === 34 || ch === 96) {
      // ' " `
      const quote = ch;
      i++;
      while (i < n) {
        const c = source.charCodeAt(i);
        if (c === 92) {
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === 47) {
      const next = source.charCodeAt(i + 1);
      if (next === 47) {
        if (i > segStart) chunks.push(source.slice(segStart, i));
        i += 2;
        while (i < n && source.charCodeAt(i) !== 10) i++;
        segStart = i;
        continue;
      }
      if (next === 42) {
        if (i > segStart) chunks.push(source.slice(segStart, i));
        i += 2;
        while (i < n && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) i++;
        i += 2;
        segStart = i;
        continue;
      }
    }
    i++;
  }
  if (segStart < n) chunks.push(source.slice(segStart));
  return chunks.join('');
}

const RELATIVE_IMPORT_PATTERNS = [
  /(?:^|[^\w$])(?:import|export)\s+(?:type\s+)?(?:[^;'"`]*?\s+from\s+)?['"]([^'"]+)['"]/gm,
  /(?:^|[^\w$])import\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
  /(?:^|[^\w$])require\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
];

function extractRelativeImportSpecifiers(source: string): string[] {
  const cleaned = stripJsComments(source);
  const found = new Set<string>();
  for (const rx of RELATIVE_IMPORT_PATTERNS) {
    rx.lastIndex = 0;
    for (const m of cleaned.matchAll(rx)) {
      const spec = m[1];
      if (spec && spec.startsWith('.')) found.add(spec);
    }
  }
  return [...found];
}

function resolveRelativeModule(rootDir: string, fromFile: string, specifier: string): string | null {
  const baseDir = dirname(fromFile);
  const rawJoined = toPosix(normalize(join(baseDir, specifier)));
  const candidates: string[] = [rawJoined];

  if (rawJoined.endsWith('.js')) {
    candidates.push(rawJoined.slice(0, -3) + '.ts');
    candidates.push(rawJoined.slice(0, -3) + '.tsx');
  } else if (rawJoined.endsWith('.mjs')) {
    candidates.push(rawJoined.slice(0, -4) + '.mts');
    candidates.push(rawJoined.slice(0, -4) + '.ts');
  } else if (!/\.[a-z0-9]+$/i.test(rawJoined)) {
    candidates.push(`${rawJoined}.ts`, `${rawJoined}.js`, `${rawJoined}.cjs`, `${rawJoined}.mjs`, `${rawJoined}/index.ts`, `${rawJoined}/index.js`);
  }

  for (const cand of candidates) {
    const abs = join(rootDir, cand);
    if (existsSync(abs) && statSync(abs).isFile()) return cand;
  }
  return null;
}

const LITERAL_PATH_PREFIXES = ['src/', 'desktop/', 'scripts/', 'docker/', 'tests/', 'docs/', '.agents/', '.claude/'];

function extractBodyRepoPaths(body: string): string[] {
  const withoutFences = body.replace(/```[\s\S]*?```/g, '');
  const found = new Set<string>();
  for (const m of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    const token = m[1].trim();
    if (!LITERAL_PATH_PREFIXES.some((p) => token.startsWith(p))) continue;
    if (/[\s*?<>:{}$|]/.test(token)) continue;
    if (token.endsWith('/') || token.includes('...')) continue;
    if (token.includes('#')) continue;
    found.add(token);
  }
  return [...found];
}

function extractRelativeMarkdownLinks(markdown: string): string[] {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  const links = new Set<string>();
  for (const m of withoutFences.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const href = m[1].trim();
    if (!href || href.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    const pathOnly = href.split('#')[0];
    if (pathOnly) links.add(pathOnly);
  }
  return [...links];
}

export function verifyFeatureMap(rootDir: string, options: VerifyFeatureMapOptions = {}): VerifyFeatureMapResult {
  const budgets = { ...FEATURE_MAP_BUDGETS, ...options.budgets };
  const enforceClaudeMdBudget = options.enforceClaudeMdBudget ?? true;
  const enforceSkillPresence = options.enforceSkillPresence ?? true;
  const issues: FeatureMapIssue[] = [];

  const mapDir = join(rootDir, 'docs/feature-map');
  const readmePath = join(mapDir, 'README.md');
  const featuresDir = join(mapDir, 'features');
  const baselinePath = join(mapDir, 'quarantine-baseline.json');

  const stats: FeatureMapStats = {
    activeSlices: 0,
    deprecatedSlices: 0,
    managedFiles: 0,
    activeFiles: 0,
    deprecatedFiles: 0,
    activeToDeprecatedEdges: 0,
    anchorsChecked: 0,
  };

  if (!existsSync(readmePath)) {
    issues.push({ code: 'C1_MISSING_FILE', file: 'docs/feature-map/README.md', message: '缺少总索引 docs/feature-map/README.md' });
  }
  if (!existsSync(featuresDir)) {
    issues.push({ code: 'C1_MISSING_FILE', file: 'docs/feature-map/features', message: '缺少切片目录 docs/feature-map/features/' });
  }
  if (!existsSync(baselinePath)) {
    issues.push({ code: 'C1_MISSING_FILE', file: 'docs/feature-map/quarantine-baseline.json', message: '缺少隔离棘轮基线 docs/feature-map/quarantine-baseline.json' });
  }

  const repoFilePool = collectAllFilesUnder(rootDir, [
    'src', 'desktop', 'scripts', 'docker', 'tests', 'docs', '.agents', '.claude', 'agent', 'config', 'deploy',
  ]);
  const managedFiles = collectManagedSourceFiles(rootDir);
  stats.managedFiles = managedFiles.length;

  interface ParsedSlice {
    relPath: string;
    frontmatter: FeatureFrontmatter;
    body: string;
    bytes: number;
  }

  const slices: ParsedSlice[] = [];
  const seenIds = new Set<string>();

  if (existsSync(featuresDir)) {
    const entries = readdirSync(featuresDir).filter((name) => name.endsWith('.md')).sort();
    for (const fileName of entries) {
      const relPath = `docs/feature-map/features/${fileName}`;
      const absPath = join(featuresDir, fileName);
      const raw = readFileSync(absPath, 'utf8');
      const bytes = Buffer.byteLength(raw, 'utf8');
      const split = splitFrontmatter(raw);
      if (!split) {
        issues.push({ code: 'C1_SCHEMA_ERROR', file: relPath, message: '缺少合法的 YAML frontmatter（必须以 --- 包裹）' });
        continue;
      }

      let parsedYaml: Record<string, unknown>;
      try {
        parsedYaml = parseSimpleFrontmatterYaml(split.yaml);
      } catch (err) {
        issues.push({ code: 'C1_SCHEMA_ERROR', file: relPath, message: `YAML 解析失败：${err instanceof Error ? err.message : String(err)}` });
        continue;
      }

      const validated = validateFrontmatter(parsedYaml);
      if (!validated.ok) {
        issues.push({ code: 'C1_SCHEMA_ERROR', file: relPath, message: `Frontmatter Schema 校验失败：${validated.error}` });
        continue;
      }

      const fm = validated.data;
      const expectedId = fileName.slice(0, -3);
      if (fm.id !== expectedId) {
        issues.push({ code: 'C1_ID_MISMATCH', file: relPath, message: `frontmatter.id (${fm.id}) 与文件名 (${expectedId}) 不一致` });
      }
      if (seenIds.has(fm.id)) {
        issues.push({ code: 'C1_DUPLICATE_ID', file: relPath, message: `重复的切片 id：${fm.id}` });
      }
      seenIds.add(fm.id);

      const requiredHeadings = fm.status === 'active' ? ACTIVE_REQUIRED_HEADINGS : DEPRECATED_REQUIRED_HEADINGS;
      const headingLines = split.body.split(/\r?\n/).filter((l) => l.startsWith('## '));
      for (const prefix of requiredHeadings) {
        if (!headingLines.some((h) => h.startsWith(prefix))) {
          issues.push({ code: 'C1_MISSING_HEADING', file: relPath, message: `缺少必需章节标题：${prefix}` });
        }
      }

      const limit = fm.status === 'active' ? budgets.activeSliceBytes : budgets.deprecatedSliceBytes;
      if (bytes > limit) {
        issues.push({
          code: 'C6_BUDGET_EXCEEDED',
          file: relPath,
          message: `切片体积超标：${bytes} bytes > 上限 ${limit} bytes（请精简历史叙事或拆分）`,
        });
      }

      if (fm.status === 'active') stats.activeSlices++;
      else stats.deprecatedSlices++;

      slices.push({ relPath, frontmatter: fm, body: split.body, bytes });
    }
  }

  // C1 & C2 & C6: README.md 索引闭环、链接与体积
  if (existsSync(readmePath)) {
    const readmeRaw = readFileSync(readmePath, 'utf8');
    const readmeBytes = Buffer.byteLength(readmeRaw, 'utf8');
    if (readmeBytes > budgets.readmeBytes) {
      issues.push({
        code: 'C6_BUDGET_EXCEEDED',
        file: 'docs/feature-map/README.md',
        message: `总索引体积超标：${readmeBytes} bytes > 上限 ${budgets.readmeBytes} bytes`,
      });
    }

    const readmeLinks = extractRelativeMarkdownLinks(readmeRaw);
    const linkedFeatureIds = new Set<string>();
    for (const href of readmeLinks) {
      const targetAbs = resolve(dirname(readmePath), href);
      if (!existsSync(targetAbs)) {
        issues.push({ code: 'C2_DEAD_LINK', file: 'docs/feature-map/README.md', message: `总索引存在死链接：${href}` });
        continue;
      }
      const targetRel = toPosix(relative(rootDir, targetAbs));
      const m = /^docs\/feature-map\/features\/([^/]+)\.md$/.exec(targetRel);
      if (m) linkedFeatureIds.add(m[1]);
    }
    for (const slice of slices) {
      if (!linkedFeatureIds.has(slice.frontmatter.id)) {
        issues.push({
          code: 'C1_INDEX_MISMATCH',
          file: 'docs/feature-map/README.md',
          message: `总索引未链接切片：features/${slice.frontmatter.id}.md`,
        });
      }
    }
    for (const bodyPath of extractBodyRepoPaths(readmeRaw)) {
      if (!existsSync(join(rootDir, bodyPath))) {
        issues.push({ code: 'C2_DEAD_PATH', file: 'docs/feature-map/README.md', message: `总索引引用了不存在的路径：${bodyPath}` });
      }
    }
  }

  // C2 & C3: 切片内路径、链接与 Hub 符号锚点校验
  const fileCache = new Map<string, string>();
  const readCached = (relPath: string): string => {
    let content = fileCache.get(relPath);
    if (content === undefined) {
      content = readFileSync(join(rootDir, relPath), 'utf8');
      fileCache.set(relPath, content);
    }
    return content;
  };

  for (const slice of slices) {
    const fm = slice.frontmatter;

    const checkPatterns = (field: string, patterns: readonly string[] | undefined) => {
      if (!patterns) return;
      for (const pat of patterns) {
        const matched = matchPattern(pat, repoFilePool, rootDir);
        if (matched.length === 0) {
          issues.push({ code: 'C2_DEAD_PATH', file: slice.relPath, message: `frontmatter.${field} 未匹配到任何真实文件：${pat}` });
        }
      }
    };

    checkPatterns('owns', fm.owns);
    checkPatterns('tests', fm.tests);
    checkPatterns('probes', fm.probes);
    checkPatterns('specs', fm.specs);

    if (fm.touches) {
      for (const touch of fm.touches) {
        const abs = join(rootDir, touch.file);
        if (!existsSync(abs) || !statSync(abs).isFile()) {
          issues.push({ code: 'C2_DEAD_PATH', file: slice.relPath, message: `frontmatter.touches.file 不存在：${touch.file}` });
          continue;
        }
        const targetContent = readCached(touch.file);
        for (const anchor of touch.anchors) {
          stats.anchorsChecked++;
          if (!targetContent.includes(anchor)) {
            issues.push({
              code: 'C3_MISSING_ANCHOR',
              file: slice.relPath,
              message: `共享 Hub ${touch.file} 中找不到锚点「${anchor}」（代码可能已重构，请更新切片）`,
            });
          }
        }
      }
    }

    for (const href of extractRelativeMarkdownLinks(slice.body)) {
      const targetAbs = resolve(dirname(join(rootDir, slice.relPath)), href);
      if (!existsSync(targetAbs)) {
        issues.push({ code: 'C2_DEAD_LINK', file: slice.relPath, message: `正文存在死链接：${href}` });
      }
    }

    for (const bodyPath of extractBodyRepoPaths(slice.body)) {
      if (!existsSync(join(rootDir, bodyPath))) {
        issues.push({ code: 'C2_DEAD_PATH', file: slice.relPath, message: `正文反引号引用了不存在的路径：${bodyPath}` });
      }
    }
  }

  // C4: 全仓受管源码 100% 唯一归属覆盖
  const fileOwners = new Map<string, ParsedSlice[]>();
  for (const f of managedFiles) fileOwners.set(f, []);

  for (const slice of slices) {
    const matchedManaged = new Set<string>();
    for (const pat of slice.frontmatter.owns) {
      for (const f of matchPattern(pat, managedFiles, rootDir)) {
        matchedManaged.add(f);
      }
    }
    for (const f of matchedManaged) {
      fileOwners.get(f)?.push(slice);
    }
  }

  const activeOwnedFiles = new Set<string>();
  const deprecatedOwnedFiles = new Set<string>();

  for (const [file, owners] of fileOwners.entries()) {
    if (owners.length === 0) {
      issues.push({
        code: 'C4_ORPHAN_FILE',
        file,
        message: `未归属的受管源码文件：${file}（请将其加入对应 docs/feature-map/features/*.md 的 owns）`,
      });
    } else if (owners.length > 1) {
      issues.push({
        code: 'C4_OVERLAP_OWNERSHIP',
        file,
        message: `源码归属冲突：${file} 同时被多个切片 owns 声明（${owners.map((o) => o.frontmatter.id).join(', ')}）`,
      });
    } else {
      if (owners[0].frontmatter.status === 'active') activeOwnedFiles.add(file);
      else deprecatedOwnedFiles.add(file);
    }
  }

  stats.activeFiles = activeOwnedFiles.size;
  stats.deprecatedFiles = deprecatedOwnedFiles.size;

  // C5: Active → Deprecated 单向依赖棘轮
  const actualEdges = new Map<string, { from: string; to: string }>();
  for (const activeFile of activeOwnedFiles) {
    if (!/\.(ts|js|mjs|cjs)$/.test(activeFile)) continue;
    const src = readCached(activeFile);
    for (const spec of extractRelativeImportSpecifiers(src)) {
      const target = resolveRelativeModule(rootDir, activeFile, spec);
      if (target && deprecatedOwnedFiles.has(target)) {
        const key = `${activeFile} -> ${target}`;
        actualEdges.set(key, { from: activeFile, to: target });
      }
    }
  }
  stats.activeToDeprecatedEdges = actualEdges.size;

  if (existsSync(baselinePath)) {
    let baselineJson: unknown = null;
    try {
      baselineJson = JSON.parse(readFileSync(baselinePath, 'utf8'));
    } catch (err) {
      issues.push({
        code: 'C5_BASELINE_INVALID',
        file: 'docs/feature-map/quarantine-baseline.json',
        message: `基线 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }

    if (baselineJson !== null) {
      const parsedBaseline = validateBaseline(baselineJson);
      if (!parsedBaseline.ok) {
        issues.push({ code: 'C5_BASELINE_INVALID', file: 'docs/feature-map/quarantine-baseline.json', message: `基线 Schema 无效：${parsedBaseline.error}` });
      } else {
        const baselineSet = new Set<string>();
        for (const edge of parsedBaseline.edges) {
          const key = `${edge.from} -> ${edge.to}`;
          if (baselineSet.has(key)) {
            issues.push({ code: 'C5_BASELINE_INVALID', file: 'docs/feature-map/quarantine-baseline.json', message: `基线存在重复依赖边：${key}` });
          }
          baselineSet.add(key);
        }

        for (const key of [...actualEdges.keys()].sort()) {
          if (!baselineSet.has(key)) {
            issues.push({
              code: 'C5_NEW_DEPRECATED_IMPORT',
              file: actualEdges.get(key)!.from,
              message: `禁止新增 Active → Deprecated 依赖：${key}（请勿引入新历史包袱；若确需共享纯工具，请先提取至 Active 域）`,
            });
          }
        }

        for (const key of [...baselineSet].sort()) {
          if (!actualEdges.has(key)) {
            issues.push({
              code: 'C5_STALE_BASELINE_EDGE',
              file: 'docs/feature-map/quarantine-baseline.json',
              message: `基线中已消除的旧依赖边未收紧：${key}（请从 quarantine-baseline.json 删除该条以锁紧棘轮）`,
            });
          }
        }
      }
    }
  }

  // C6: 顶层入口体积、链接与 Skill 落盘校验
  const agentsMdPath = join(rootDir, 'AGENTS.md');
  if (!existsSync(agentsMdPath)) {
    issues.push({ code: 'C1_MISSING_FILE', file: 'AGENTS.md', message: '缺少跨引擎薄入口 AGENTS.md' });
  } else {
    const raw = readFileSync(agentsMdPath, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > budgets.agentsMdBytes) {
      issues.push({ code: 'C6_BUDGET_EXCEEDED', file: 'AGENTS.md', message: `AGENTS.md 体积超标：${bytes} bytes > 上限 ${budgets.agentsMdBytes} bytes` });
    }
    for (const href of extractRelativeMarkdownLinks(raw)) {
      if (!existsSync(resolve(rootDir, href))) {
        issues.push({ code: 'C2_DEAD_LINK', file: 'AGENTS.md', message: `AGENTS.md 存在死链接：${href}` });
      }
    }
  }

  const claudeMdPath = join(rootDir, 'CLAUDE.md');
  if (existsSync(claudeMdPath)) {
    const raw = readFileSync(claudeMdPath, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    stats.claudeMdBytes = bytes;
    if (enforceClaudeMdBudget && bytes > budgets.claudeMdBytes) {
      issues.push({
        code: 'C6_BUDGET_EXCEEDED',
        file: 'CLAUDE.md',
        message: `CLAUDE.md 体积超标：${bytes} bytes > 上限 ${budgets.claudeMdBytes} bytes（细节请下沉至 docs/feature-map/features/*.md）`,
      });
    }
    for (const href of extractRelativeMarkdownLinks(raw)) {
      if (!existsSync(resolve(rootDir, href))) {
        issues.push({ code: 'C2_DEAD_LINK', file: 'CLAUDE.md', message: `CLAUDE.md 存在死链接：${href}` });
      }
    }
  } else if (enforceClaudeMdBudget) {
    issues.push({ code: 'C1_MISSING_FILE', file: 'CLAUDE.md', message: '缺少 CLAUDE.md' });
  }

  if (enforceSkillPresence) {
    const canonicalSkill = join(rootDir, '.agents/skills/feature-map/SKILL.md');
    const claudeSkillDir = join(rootDir, '.claude/skills/feature-map');
    const claudeSkillMd = join(claudeSkillDir, 'SKILL.md');
    if (!existsSync(canonicalSkill)) {
      issues.push({ code: 'C6_SKILL_MISSING', file: '.agents/skills/feature-map/SKILL.md', message: '缺少标准维护 Skill：.agents/skills/feature-map/SKILL.md' });
    }
    if (!existsSync(claudeSkillMd)) {
      issues.push({ code: 'C6_SKILL_MISSING', file: '.claude/skills/feature-map', message: '缺少 .claude/skills/feature-map 软链或 SKILL.md' });
    } else if (existsSync(canonicalSkill) && realpathSync(claudeSkillMd) !== realpathSync(canonicalSkill)) {
      issues.push({
        code: 'C6_SKILL_MISSING',
        file: '.claude/skills/feature-map',
        message: '.claude/skills/feature-map 应软链至 ../../.agents/skills/feature-map 保持单一事实来源',
      });
    }
  }

  return { ok: issues.length === 0, issues, stats };
}

function runCli(): void {
  const rootDir = process.cwd();
  const result = verifyFeatureMap(rootDir);
  if (result.ok) {
    const s = result.stats;
    console.log(
      `feature-map 校验通过：${s.activeSlices} Active + ${s.deprecatedSlices} Deprecated 切片，` +
      `${s.managedFiles} 个受管源码（Active ${s.activeFiles} / Deprecated ${s.deprecatedFiles}），` +
      `${s.anchorsChecked} 个 Hub 锚点，${s.activeToDeprecatedEdges} 条隔离基线边` +
      (s.claudeMdBytes !== undefined ? `，CLAUDE.md ${s.claudeMdBytes} bytes` : ''),
    );
    return;
  }

  console.error(`feature-map 校验失败（共 ${result.issues.length} 项）：`);
  for (const issue of result.issues) {
    console.error(`- [${issue.code}]${issue.file ? ` ${issue.file}:` : ''} ${issue.message}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
