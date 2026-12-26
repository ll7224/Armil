/**
 * 无损局部 TOML 块解析与定向编辑引擎（面向 Codex 等 `[mcp_servers.*]` 原生配置）。
 *
 * 设计约束：
 * 1. 仅使用 Node 标准库零外部依赖；完整处理 bare/basic/literal 引号键、含点号名称、
 *    嵌套与非连续子表（如 `[mcp_servers."a.b".env]`）、dotted key、inline table、
 *    多行字符串、多行数组、字符串内 `#`、注释与原行尾风格（LF/CRLF）；
 * 2. 所有写操作均基于精确源码字节区间替换，绝不重写或格式化 `[[skills.config]]`、
 *    `[model_providers.*]`、`[features.*]` 等非目标表与注释；
 * 3. 每次编辑后强制全量重新解析，校验零语法错误且全部非目标表结构与语义完全不变；
 *    解析失败或遇不支持修改的复杂语法（如顶层 dotted `mcp_servers.*`、重复键）一律降级只读，绝不按空配置覆写。
 */

const TOML_RAW_SCALAR_BRAND = Symbol('TomlRawScalar');

export interface TomlRawScalar {
  readonly [TOML_RAW_SCALAR_BRAND]: true;
  readonly __tomlRaw: string;
  readonly __tomlType: 'datetime' | 'float' | 'bigint';
}

export type TomlValue =
  | string
  | number
  | boolean
  | TomlRawScalar
  | TomlValue[]
  | { [key: string]: TomlValue };

function makeTomlRawScalar(type: 'datetime' | 'float' | 'bigint', raw: string): TomlRawScalar {
  return Object.freeze({
    [TOML_RAW_SCALAR_BRAND]: true,
    __tomlType: type,
    __tomlRaw: raw,
  } as const);
}

/** 仅通过不可被配置文本构造的私有 Symbol 品牌识别内部标量，杜绝与合法用户表碰撞 */
function isTomlRawScalar(v: unknown): v is TomlRawScalar {
  return Boolean(v)
    && typeof v === 'object'
    && (v as Record<symbol, unknown>)[TOML_RAW_SCALAR_BRAND] === true;
}

export interface TomlMcpServerRecord {
  name: string;
  enabled: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  bearerTokenEnvVar?: string;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  cwd?: string;
  /** 保留未由表单显式编辑的扩展原始键值对（如 startup_timeout_sec、enabled_tools 等） */
  extraFields?: Record<string, TomlValue>;
  /** 本条目是否可以无损编辑（若来自顶层 dotted key 或重复定义则降级只读） */
  writable: boolean;
  readOnlyReason?: string;
}

export interface TomlMcpParseResult {
  ok: boolean;
  writable: boolean;
  error?: string;
  readOnlyReason?: string;
  servers: Record<string, TomlMcpServerRecord>;
  /** 非 `mcp_servers` 顶层语义树，用于编辑后断言非目标字段 100% 未变化 */
  nonMcpSemantics: Record<string, unknown>;
}

export interface TomlMcpUpsertInput {
  enabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  bearerTokenEnvVar?: string;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  cwd?: string;
}

interface ParsedHeader {
  kind: 'table' | 'array_table';
  path: string[];
  headerStart: number;
  headerEnd: number;
  sectionEnd: number;
  trailingComment: string;
}

interface ParsedKvStatement {
  sectionIndex: number; // -1 = top-level
  path: string[];
  rawKey: string;
  value: TomlValue;
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  trailingComment: string;
  indent: string;
}

interface ParsedTomlDoc {
  ok: boolean;
  error?: string;
  eol: '\n' | '\r\n';
  sections: ParsedHeader[];
  statements: ParsedKvStatement[];
  root: Record<string, unknown>;
  /** 是否存在 `[mcp_servers]` 容器表或顶层 `mcp_servers.*` 写法 */
  hasTopLevelDottedMcp: boolean;
  hasContainerMcpTable: boolean;
  duplicateKeys: string[];
}

export class TomlEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TomlEditError';
  }
}

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

function detectEol(source: string): '\n' | '\r\n' {
  const idx = source.indexOf('\n');
  if (idx > 0 && source[idx - 1] === '\r') return '\r\n';
  return '\n';
}

function formatTomlKeySegment(segment: string): string {
  return BARE_KEY_RE.test(segment) ? segment : JSON.stringify(segment);
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function formatTomlValue(value: TomlValue): string {
  if (typeof value === 'string') return formatTomlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TomlEditError('TOML 不支持非有限数值');
    return String(value);
  }
  if (isTomlRawScalar(value)) {
    return value.__tomlRaw;
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => formatTomlValue(item)).join(', ')}]`;
  }
  const entries = Object.entries(value)
    .map(([k, v]) => `${formatTomlKeySegment(k)} = ${formatTomlValue(v)}`);
  return `{ ${entries.join(', ')} }`;
}

const FORBIDDEN_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function createNullProtoMap<T = unknown>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v) || isTomlRawScalar(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function assertSafeTomlKey(seg: string): void {
  if (FORBIDDEN_TOML_KEYS.has(seg)) {
    throw new Error('TOML 包含禁止使用的保留对象键名');
  }
}

class TomlScanner {
  pos = 0;
  readonly len: number;

  constructor(readonly src: string) {
    this.len = src.length;
  }

  lineNo(offset = this.pos): number {
    let line = 1;
    const end = Math.min(offset, this.len);
    for (let i = 0; i < end; i++) {
      if (this.src[i] === '\n') line++;
    }
    return line;
  }

  syntaxError(detail: string, offset = this.pos): Error {
    return new Error(`第 ${this.lineNo(offset)} 行：${detail}`);
  }

  peek(offset = 0): string {
    return this.src[this.pos + offset] ?? '';
  }

  eof(): boolean {
    return this.pos >= this.len;
  }

  skipInlineWs(): void {
    while (this.pos < this.len) {
      const ch = this.src[this.pos];
      if (ch === ' ' || ch === '\t') this.pos++;
      else break;
    }
  }

  skipWsAndComments(): void {
    while (this.pos < this.len) {
      const ch = this.src[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.pos++;
      } else if (ch === '#') {
        while (this.pos < this.len && this.src[this.pos] !== '\n') this.pos++;
      } else {
        break;
      }
    }
  }

  readLineRest(): { trailingComment: string; lineEnd: number } {
    const wsStart = this.pos;
    this.skipInlineWs();
    let trailingComment = '';
    if (this.peek() === '#') {
      const commentStart = wsStart;
      while (this.pos < this.len && this.src[this.pos] !== '\r' && this.src[this.pos] !== '\n') {
        this.pos++;
      }
      trailingComment = this.src.slice(commentStart, this.pos);
    } else if (!this.eof() && this.peek() !== '\r' && this.peek() !== '\n') {
      throw this.syntaxError('行尾存在非法字符');
    }
    if (this.peek() === '\r' && this.peek(1) === '\n') this.pos += 2;
    else if (this.peek() === '\n') this.pos += 1;
    else if (this.peek() === '\r') this.pos += 1;
    return { trailingComment, lineEnd: this.pos };
  }

  parseKeySegment(): string {
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString(false);
    if (ch === "'") return this.parseLiteralString(false);
    const start = this.pos;
    while (this.pos < this.len && /[A-Za-z0-9_-]/.test(this.src[this.pos])) {
      this.pos++;
    }
    if (this.pos === start) {
      throw this.syntaxError('预期合法键名');
    }
    return this.src.slice(start, this.pos);
  }

  parseDottedKey(): string[] {
    const parts: string[] = [];
    this.skipInlineWs();
    parts.push(this.parseKeySegment());
    while (true) {
      this.skipInlineWs();
      if (this.peek() !== '.') break;
      this.pos++;
      this.skipInlineWs();
      parts.push(this.parseKeySegment());
    }
    return parts;
  }

  parseBasicString(allowMultiline: boolean): string {
    if (allowMultiline && this.src.startsWith('"""', this.pos)) {
      this.pos += 3;
      if (this.peek() === '\r' && this.peek(1) === '\n') this.pos += 2;
      else if (this.peek() === '\n') this.pos += 1;
      let out = '';
      while (!this.eof()) {
        if (this.src.startsWith('"""', this.pos)) {
          // 处理紧邻结尾引号的 1~2 个额外双引号（TOML 1.0 规范）
          let quotes = 0;
          while (this.src[this.pos + quotes] === '"') quotes++;
          if (quotes > 5) throw new Error('多行基本字符串结尾引号数量非法');
          out += '"'.repeat(quotes - 3);
          this.pos += quotes;
          return out;
        }
        const ch = this.src[this.pos++];
        if (ch === '\\') {
          if (this.peek() === ' ' || this.peek() === '\t' || this.peek() === '\r' || this.peek() === '\n') {
            let sawNewline = false;
            while (!this.eof()) {
              const w = this.peek();
              if (w === ' ' || w === '\t') this.pos++;
              else if (w === '\r' || w === '\n') { sawNewline = true; this.pos++; }
              else break;
            }
            if (!sawNewline) throw new Error('多行字符串续行反斜杠后缺少换行');
            continue;
          }
          out += this.readEscapeChar();
        } else {
          out += ch;
        }
      }
      throw new Error('未闭合的多行基本字符串');
    }

    if (this.src[this.pos] !== '"') throw new Error('预期双引号字符串');
    this.pos++;
    let out = '';
    while (!this.eof()) {
      const ch = this.src[this.pos++];
      if (ch === '"') return out;
      if (ch === '\n' || ch === '\r') throw new Error('单行基本字符串不能跨行');
      if (ch === '\\') out += this.readEscapeChar();
      else out += ch;
    }
    throw new Error('未闭合的基本字符串');
  }

  private readEscapeChar(): string {
    if (this.eof()) throw this.syntaxError('字符串转义未结束');
    const esc = this.src[this.pos++];
    switch (esc) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'u': {
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw this.syntaxError('非法 \\u 转义序列');
        this.pos += 4;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      case 'U': {
        const hex = this.src.slice(this.pos, this.pos + 8);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw this.syntaxError('非法 \\U 转义序列');
        this.pos += 8;
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff) throw this.syntaxError('\\U 码点越界');
        return String.fromCodePoint(cp);
      }
      default:
        throw this.syntaxError('未知 TOML 转义字符');
    }
  }

  parseLiteralString(allowMultiline: boolean): string {
    if (allowMultiline && this.src.startsWith("'''", this.pos)) {
      this.pos += 3;
      if (this.peek() === '\r' && this.peek(1) === '\n') this.pos += 2;
      else if (this.peek() === '\n') this.pos += 1;
      let out = '';
      while (!this.eof()) {
        if (this.src.startsWith("'''", this.pos)) {
          let quotes = 0;
          while (this.src[this.pos + quotes] === "'") quotes++;
          if (quotes > 5) throw new Error('多行字面量字符串结尾引号数量非法');
          out += "'".repeat(quotes - 3);
          this.pos += quotes;
          return out;
        }
        out += this.src[this.pos++];
      }
      throw new Error('未闭合的多行字面量字符串');
    }

    if (this.src[this.pos] !== "'") throw new Error('预期单引号字符串');
    this.pos++;
    const start = this.pos;
    while (!this.eof()) {
      const ch = this.src[this.pos];
      if (ch === "'") {
        const out = this.src.slice(start, this.pos);
        this.pos++;
        return out;
      }
      if (ch === '\n' || ch === '\r') throw new Error('单行字面量字符串不能跨行');
      this.pos++;
    }
    throw new Error('未闭合的字面量字符串');
  }

  parseValue(duplicateTracker?: string[], prefixPath: readonly string[] = []): TomlValue {
    this.skipInlineWs();
    if (this.eof()) throw this.syntaxError('缺少键值');
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString(true);
    if (ch === "'") return this.parseLiteralString(true);
    if (ch === '[') return this.parseArray(duplicateTracker, prefixPath);
    if (ch === '{') return this.parseInlineTable(duplicateTracker, prefixPath);

    // 标量（布尔、数字、日期时间字面量）
    const start = this.pos;
    while (!this.eof()) {
      const c = this.src[this.pos];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '#' || c === ',' || c === ']' || c === '}') {
        break;
      }
      this.pos++;
    }
    // 支持带空格的 RFC3339 本地日期时间（如 2026-01-01 12:00:00）
    let raw = this.src.slice(start, this.pos);
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw) && this.peek() === ' ' && /^\d{2}:\d{2}/.test(this.src.slice(this.pos + 1))) {
      this.pos++;
      const tStart = this.pos;
      while (!this.eof()) {
        const c = this.src[this.pos];
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '#' || c === ',' || c === ']' || c === '}') break;
        this.pos++;
      }
      raw = `${raw} ${this.src.slice(tStart, this.pos)}`;
    }
    if (!raw) throw this.syntaxError('缺少键值', start);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+)$/.test(raw)) {
      const cleaned = raw.replace(/_/g, '');
      const sign = cleaned.startsWith('-') ? -1n : 1n;
      const body = cleaned.replace(/^[+-]/, '');
      try {
        const bi = sign * BigInt(body);
        if (bi > BigInt(Number.MAX_SAFE_INTEGER) || bi < BigInt(Number.MIN_SAFE_INTEGER)) {
          return makeTomlRawScalar('bigint', raw);
        }
        return Number(bi);
      } catch {
        throw this.syntaxError('无法解析的 TOML 进制整数', start);
      }
    }
    if (/^[+-]?\d[\d_]*$/.test(raw)) {
      const cleaned = raw.replace(/_/g, '');
      try {
        const bi = BigInt(cleaned);
        if (bi > BigInt(Number.MAX_SAFE_INTEGER) || bi < BigInt(Number.MIN_SAFE_INTEGER)) {
          return makeTomlRawScalar('bigint', raw);
        }
        return Number(bi);
      } catch {
        throw this.syntaxError('无法解析的 TOML 整数', start);
      }
    }
    if (/^[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|\d[\d_]*[eE][+-]?\d[\d_]*)$/.test(raw)) {
      const num = Number(raw.replace(/_/g, ''));
      if (!Number.isNaN(num)) {
        // 保留 float 原始字面量，防止 10.0 被静默改写为整数 10 或发生精度损失
        return makeTomlRawScalar('float', raw);
      }
    }
    if (/^[+-]?(?:inf|nan)$/.test(raw)) {
      return makeTomlRawScalar('float', raw);
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$|^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)) {
      // 保留 TOML 日期/时间原始字面量类型，防止被改写成带引号字符串
      return makeTomlRawScalar('datetime', raw);
    }
    throw this.syntaxError('无法解析的 TOML 标量值', start);
  }

  private parseArray(duplicateTracker?: string[], prefixPath: readonly string[] = []): TomlValue[] {
    this.pos++; // '['
    const items: TomlValue[] = [];
    while (true) {
      this.skipWsAndComments();
      if (this.eof()) throw this.syntaxError('未闭合的数组');
      if (this.peek() === ']') {
        this.pos++;
        return items;
      }
      items.push(this.parseValue(duplicateTracker, prefixPath));
      this.skipWsAndComments();
      if (this.peek() === ',') {
        this.pos++;
        continue;
      }
      if (this.peek() === ']') {
        this.pos++;
        return items;
      }
      throw this.syntaxError('数组元素后缺少逗号或 ]');
    }
  }

  private parseInlineTable(duplicateTracker?: string[], prefixPath: readonly string[] = []): { [key: string]: TomlValue } {
    this.pos++; // '{'
    const obj = createNullProtoMap<TomlValue>();
    while (true) {
      this.skipInlineWs();
      if (this.eof()) throw this.syntaxError('未闭合的 inline table');
      if (this.peek() === '}') {
        this.pos++;
        return obj;
      }
      const keyParts = this.parseDottedKey();
      this.skipInlineWs();
      if (this.peek() !== '=') throw this.syntaxError('inline table 键后缺少 =');
      this.pos++;
      const val = this.parseValue(duplicateTracker, [...prefixPath, ...keyParts]);
      setNestedObjectValue(obj, keyParts, val, duplicateTracker, prefixPath);
      this.skipInlineWs();
      if (this.peek() === ',') {
        this.pos++;
        continue;
      }
      if (this.peek() === '}') {
        this.pos++;
        return obj;
      }
      throw this.syntaxError('inline table 项后缺少逗号或 }');
    }
  }
}

function setNestedObjectValue(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
  duplicateTracker?: string[],
  prefixPath: readonly string[] = [],
): void {
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    assertSafeTomlKey(seg);
    const hasOwn = Object.prototype.hasOwnProperty.call(cursor, seg);
    const existing = hasOwn ? cursor[seg] : undefined;
    if (!hasOwn || existing === undefined) {
      const next = createNullProtoMap();
      cursor[seg] = next;
      cursor = next;
    } else if (Array.isArray(existing)) {
      const last = existing[existing.length - 1];
      if (!isPlainObject(last)) {
        throw new Error('TOML 嵌套键存在路径冲突');
      }
      cursor = last;
    } else if (isPlainObject(existing)) {
      cursor = existing;
    } else {
      throw new Error('TOML 嵌套键存在路径冲突');
    }
  }
  const leaf = path[path.length - 1];
  assertSafeTomlKey(leaf);
  if (Object.prototype.hasOwnProperty.call(cursor, leaf)) {
    duplicateTracker?.push([...prefixPath, ...path].join('.'));
  }
  cursor[leaf] = value;
}

function ensureTableAtPath(
  root: Record<string, unknown>,
  path: readonly string[],
  isArrayTable: boolean,
  definedTables: Set<string>,
  duplicateTracker: string[],
): Record<string, unknown> {
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    assertSafeTomlKey(seg);
    const hasOwn = Object.prototype.hasOwnProperty.call(cursor, seg);
    const existing = hasOwn ? cursor[seg] : undefined;
    if (!hasOwn || existing === undefined) {
      const next = createNullProtoMap();
      cursor[seg] = next;
      cursor = next;
    } else if (Array.isArray(existing)) {
      const last = existing[existing.length - 1];
      if (!isPlainObject(last)) throw new Error('TOML 表路径存在冲突');
      cursor = last;
    } else if (isPlainObject(existing)) {
      cursor = existing;
    } else {
      throw new Error('TOML 表路径存在冲突');
    }
  }
  const leaf = path[path.length - 1];
  assertSafeTomlKey(leaf);
  const fullKey = path.map(formatTomlKeySegment).join('.');
  const hasOwnLeaf = Object.prototype.hasOwnProperty.call(cursor, leaf);
  if (isArrayTable) {
    const existing = hasOwnLeaf ? cursor[leaf] : undefined;
    if (!hasOwnLeaf || existing === undefined) {
      const item = createNullProtoMap();
      cursor[leaf] = [item];
      return item;
    }
    if (!Array.isArray(existing)) throw new Error('TOML 表数组与普通表冲突');
    const item = createNullProtoMap();
    existing.push(item);
    return item;
  }
  if (definedTables.has(fullKey)) {
    duplicateTracker.push(fullKey);
  }
  definedTables.add(fullKey);
  const existing = hasOwnLeaf ? cursor[leaf] : undefined;
  if (!hasOwnLeaf || existing === undefined) {
    const next = createNullProtoMap();
    cursor[leaf] = next;
    return next;
  }
  if (isPlainObject(existing)) return existing;
  throw new Error('TOML 表与已有标量或数组冲突');
}

function parseTomlDocument(source: string): ParsedTomlDoc {
  const eol = detectEol(source);
  const scanner = new TomlScanner(source);
  const sections: ParsedHeader[] = [];
  const statements: ParsedKvStatement[] = [];
  const root = createNullProtoMap();
  const definedTables = new Set<string>();
  const duplicateKeys: string[] = [];
  let currentSectionIndex = -1;
  let currentTable: Record<string, unknown> = root;
  let currentPath: string[] = [];
  let hasTopLevelDottedMcp = false;
  let hasContainerMcpTable = false;

  try {
    while (!scanner.eof()) {
      const lineStart = scanner.pos;
      scanner.skipInlineWs();
      if (scanner.eof()) break;
      const ch = scanner.peek();
      if (ch === '\r' || ch === '\n' || ch === '#') {
        scanner.readLineRest();
        continue;
      }

      if (ch === '[') {
        if (currentSectionIndex >= 0) {
          sections[currentSectionIndex].sectionEnd = lineStart;
        }
        const isArrayTable = scanner.peek(1) === '[';
        scanner.pos += isArrayTable ? 2 : 1;
        const path = scanner.parseDottedKey();
        scanner.skipInlineWs();
        if (isArrayTable) {
          if (scanner.peek() !== ']' || scanner.peek(1) !== ']') {
            throw scanner.syntaxError('表数组头缺少闭合 ]]');
          }
          scanner.pos += 2;
        } else {
          if (scanner.peek() !== ']') {
            throw scanner.syntaxError('表头缺少闭合 ]');
          }
          scanner.pos += 1;
        }
        const { trailingComment, lineEnd } = scanner.readLineRest();
        currentTable = ensureTableAtPath(root, path, isArrayTable, definedTables, duplicateKeys);
        currentPath = path;
        if (!isArrayTable && path.length === 1 && path[0] === 'mcp_servers') {
          hasContainerMcpTable = true;
        }
        currentSectionIndex = sections.length;
        sections.push({
          kind: isArrayTable ? 'array_table' : 'table',
          path,
          headerStart: lineStart,
          headerEnd: lineEnd,
          sectionEnd: source.length,
          trailingComment,
        });
        continue;
      }

      // 键值对语句
      const indent = source.slice(lineStart, scanner.pos);
      const keyStart = scanner.pos;
      const keyPath = scanner.parseDottedKey();
      const rawKey = source.slice(keyStart, scanner.pos);
      scanner.skipInlineWs();
      if (scanner.peek() !== '=') {
        throw scanner.syntaxError('键名后缺少 =');
      }
      scanner.pos++;
      scanner.skipInlineWs();
      const valueStart = scanner.pos;
      const value = scanner.parseValue(duplicateKeys, [...currentPath, ...keyPath]);
      const valueEnd = scanner.pos;
      const { trailingComment, lineEnd } = scanner.readLineRest();

      if (currentSectionIndex === -1 && keyPath[0] === 'mcp_servers') {
        hasTopLevelDottedMcp = true;
      }
      setNestedObjectValue(currentTable, keyPath, value, duplicateKeys, currentPath);
      statements.push({
        sectionIndex: currentSectionIndex,
        path: keyPath,
        rawKey,
        value,
        start: lineStart,
        end: lineEnd,
        valueStart,
        valueEnd,
        trailingComment,
        indent,
      });
    }
    if (currentSectionIndex >= 0) {
      sections[currentSectionIndex].sectionEnd = source.length;
    }
  } catch (err) {
    return {
      ok: false,
      error: (err as Error).message,
      eol,
      sections,
      statements,
      root,
      hasTopLevelDottedMcp,
      hasContainerMcpTable,
      duplicateKeys,
    };
  }

  return {
    ok: true,
    eol,
    sections,
    statements,
    root,
    hasTopLevelDottedMcp,
    hasContainerMcpTable,
    duplicateKeys,
  };
}

function extractStringRecord(val: unknown): Record<string, string> | undefined {
  if (!isPlainObject(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}

const KNOWN_TOML_SERVER_FIELDS = new Set([
  'enabled',
  'command',
  'args',
  'env',
  'url',
  'bearer_token_env_var',
  'http_headers',
  'env_http_headers',
  'cwd',
]);

function extractNonMcpSemantics(root: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(root)) {
    if (k === 'mcp_servers') continue;
    out[k] = v;
  }
  return out;
}

/**
 * 解析 TOML 配置文件中的 `[mcp_servers.*]` 区块，并返回可写性诊断与非 MCP 语义快照。
 */
export function parseTomlMcpServers(source: string): TomlMcpParseResult {
  const doc = parseTomlDocument(source);
  if (!doc.ok) {
    return {
      ok: false,
      writable: false,
      error: `TOML 解析失败：${doc.error ?? '语法错误'}`,
      readOnlyReason: `配置文件存在 TOML 语法错误，已降级为只读：${doc.error ?? '语法错误'}`,
      servers: {},
      nonMcpSemantics: {},
    };
  }

  const hasAnyDuplicate = doc.duplicateKeys.length > 0;
  const hasArrayMcpContainer = doc.sections.some(sec => sec.kind === 'array_table' && sec.path.length === 1 && sec.path[0] === 'mcp_servers');
  const fileWritable = !hasAnyDuplicate && !doc.hasTopLevelDottedMcp && !hasArrayMcpContainer;
  const fileReadOnlyReason = hasAnyDuplicate
    ? '配置文件包含重复键定义，已降级为只读以避免覆盖'
    : hasArrayMcpContainer
      ? '配置文件包含 [[mcp_servers]] 表数组结构，已降级为只读以避免破坏格式'
      : doc.hasTopLevelDottedMcp
        ? '配置文件使用了顶层 dotted key（mcp_servers.*）写法，为避免破坏原结构已降级为只读'
        : undefined;

  const servers = createNullProtoMap<TomlMcpServerRecord>();
  const rawMap = Object.prototype.hasOwnProperty.call(doc.root, 'mcp_servers') ? doc.root.mcp_servers : undefined;

  // 收集在 `[mcp_servers]` 容器表内直接声明的服务器名称（inline table / dotted key）以及包含 `[[mcp_servers.<name>.*]]` 的服务器
  const containerDefinedServers = new Set<string>();
  const arrayTableServers = new Set<string>();
  for (const sec of doc.sections) {
    if (sec.kind === 'array_table' && sec.path[0] === 'mcp_servers' && sec.path[1]) {
      arrayTableServers.add(sec.path[1]);
    }
  }
  if (doc.hasContainerMcpTable) {
    for (const st of doc.statements) {
      if (st.sectionIndex >= 0 && doc.sections[st.sectionIndex].path.length === 1 && doc.sections[st.sectionIndex].path[0] === 'mcp_servers') {
        if (st.path[0]) containerDefinedServers.add(st.path[0]);
      }
    }
  }

  if (isPlainObject(rawMap)) {
    for (const [name, rawEntry] of Object.entries(rawMap)) {
      if (!isPlainObject(rawEntry)) continue;
      // 校验已知字段类型与传输互斥约束：混合类型或同时含 stdio 与远程字段时降级只读避免写回丢失
      const hasMixedArgs = Array.isArray(rawEntry.args) && rawEntry.args.some(a => typeof a !== 'string');
      const hasMixedTransport = Boolean(
        (rawEntry.command !== undefined && rawEntry.url !== undefined)
        || (rawEntry.url !== undefined && (rawEntry.args !== undefined || rawEntry.cwd !== undefined))
        || (rawEntry.command !== undefined && (
          rawEntry.bearer_token_env_var !== undefined
          || rawEntry.http_headers !== undefined
          || rawEntry.env_http_headers !== undefined
        )),
      );
      const hasInvalidKnownFieldType = hasMixedArgs
        || hasMixedTransport
        || (rawEntry.args !== undefined && !Array.isArray(rawEntry.args))
        || (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== 'boolean')
        || (rawEntry.command !== undefined && typeof rawEntry.command !== 'string')
        || (rawEntry.url !== undefined && typeof rawEntry.url !== 'string')
        || (rawEntry.cwd !== undefined && typeof rawEntry.cwd !== 'string')
        || (rawEntry.bearer_token_env_var !== undefined && typeof rawEntry.bearer_token_env_var !== 'string')
        || (rawEntry.env !== undefined && (!isPlainObject(rawEntry.env) || Object.values(rawEntry.env).some(v => typeof v !== 'string')))
        || (rawEntry.http_headers !== undefined && (!isPlainObject(rawEntry.http_headers) || Object.values(rawEntry.http_headers).some(v => typeof v !== 'string')))
        || (rawEntry.env_http_headers !== undefined && (!isPlainObject(rawEntry.env_http_headers) || Object.values(rawEntry.env_http_headers).some(v => typeof v !== 'string')));

      const enabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true;
      const command = typeof rawEntry.command === 'string' && rawEntry.command.trim() ? rawEntry.command : undefined;
      const args = Array.isArray(rawEntry.args)
        ? rawEntry.args.filter((a): a is string => typeof a === 'string')
        : undefined;
      const env = extractStringRecord(rawEntry.env);
      const url = typeof rawEntry.url === 'string' && rawEntry.url.trim() ? rawEntry.url : undefined;
      const bearerTokenEnvVar = typeof rawEntry.bearer_token_env_var === 'string' && rawEntry.bearer_token_env_var.trim()
        ? rawEntry.bearer_token_env_var
        : undefined;
      const httpHeaders = extractStringRecord(rawEntry.http_headers);
      const envHttpHeaders = extractStringRecord(rawEntry.env_http_headers);
      const cwd = typeof rawEntry.cwd === 'string' && rawEntry.cwd.trim() ? rawEntry.cwd : undefined;

      const extraFields = createNullProtoMap<TomlValue>();
      for (const [k, v] of Object.entries(rawEntry)) {
        if (!KNOWN_TOML_SERVER_FIELDS.has(k)) {
          extraFields[k] = v as TomlValue;
        }
      }

      const inContainer = containerDefinedServers.has(name);
      const hasArraySubtable = arrayTableServers.has(name);
      const entryWritable = fileWritable && !inContainer && !hasArraySubtable && !hasInvalidKnownFieldType;
      const entryReadOnlyReason = fileReadOnlyReason ?? (
        hasInvalidKnownFieldType
          ? '该条目包含非标准类型字段（如混合类型参数数组或非字符串环境变量），为避免写回丢失已降级为只读'
          : hasArraySubtable
            ? '该条目包含表数组（[[...]]）子结构，为保真原格式已降级为只读'
            : inContainer
              ? '该条目在 [mcp_servers] 内以行内/点号形式定义，为保真原格式已降级为只读'
              : undefined
      );

      servers[name] = {
        name,
        enabled,
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
        ...(url ? { url } : {}),
        ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
        ...(httpHeaders ? { httpHeaders } : {}),
        ...(envHttpHeaders ? { envHttpHeaders } : {}),
        ...(cwd ? { cwd } : {}),
        ...(Object.keys(extraFields).length ? { extraFields } : {}),
        writable: entryWritable,
        ...(entryReadOnlyReason ? { readOnlyReason: entryReadOnlyReason } : {}),
      };
    }
  } else if (rawMap !== undefined) {
    return {
      ok: true,
      writable: false,
      readOnlyReason: 'mcp_servers 不是有效的 TOML 表，已降级为只读',
      servers: createNullProtoMap<TomlMcpServerRecord>(),
      nonMcpSemantics: extractNonMcpSemantics(doc.root),
    };
  }

  return {
    ok: true,
    writable: fileWritable,
    ...(fileReadOnlyReason ? { readOnlyReason: fileReadOnlyReason } : {}),
    servers,
    nonMcpSemantics: extractNonMcpSemantics(doc.root),
  };
}

function stableCanonicalJson(value: unknown): string {
  if (isTomlRawScalar(value)) {
    return `@toml:${value.__tomlType}:${JSON.stringify(value.__tomlRaw)}`;
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`);
  return `{${entries.join(',')}}`;
}

type TargetEditExpectation =
  | { kind: 'toggle'; enabled: boolean }
  | { kind: 'delete' }
  | {
    kind: 'upsert';
    expected: TomlMcpUpsertInput;
    preservedExtraFields?: Record<string, TomlValue>;
    preserveEmptyArgs?: boolean;
    preservedEmptyMaps?: readonly string[];
  };

function sectionBodyEnd(doc: ParsedTomlDoc, sectionIdx: number): number {
  let end = doc.sections[sectionIdx].headerEnd;
  for (const st of doc.statements) {
    if (st.sectionIndex === sectionIdx && st.end > end) {
      end = st.end;
    }
  }
  return end;
}

function assertEditPreservesInvariants(
  beforeDoc: ParsedTomlDoc,
  afterSource: string,
  targetServerName: string,
  expectation: TargetEditExpectation,
): ParsedTomlDoc {
  const afterDoc = parseTomlDocument(afterSource);
  if (!afterDoc.ok) {
    throw new TomlEditError(`写回校验失败：生成结果存在 TOML 语法错误（${afterDoc.error ?? '语法错误'}）`);
  }
  if (afterDoc.duplicateKeys.length > 0) {
    throw new TomlEditError('写回校验失败：生成结果检测到重复键定义');
  }
  const beforeNonMcp = stableCanonicalJson(extractNonMcpSemantics(beforeDoc.root));
  const afterNonMcp = stableCanonicalJson(extractNonMcpSemantics(afterDoc.root));
  if (beforeNonMcp !== afterNonMcp) {
    throw new TomlEditError('写回校验失败：检测到非 mcp_servers 配置节发生变化，已中止写入');
  }
  const beforeServers = isPlainObject(beforeDoc.root.mcp_servers) ? beforeDoc.root.mcp_servers : createNullProtoMap();
  const afterServers = isPlainObject(afterDoc.root.mcp_servers) ? afterDoc.root.mcp_servers : createNullProtoMap();
  for (const [name, value] of Object.entries(beforeServers)) {
    if (name === targetServerName) continue;
    const nextVal = Object.prototype.hasOwnProperty.call(afterServers, name) ? afterServers[name] : undefined;
    if (stableCanonicalJson(nextVal) !== stableCanonicalJson(value)) {
      throw new TomlEditError(`写回校验失败：检测到无关 MCP 条目 "${name}" 发生变化，已中止写入`);
    }
  }

  // 严格校验目标条目自身语义（含未编辑字段保真）
  const hasAfterTarget = Object.prototype.hasOwnProperty.call(afterServers, targetServerName);
  const afterTarget = hasAfterTarget && isPlainObject(afterServers[targetServerName])
    ? afterServers[targetServerName]
    : undefined;
  if (expectation.kind === 'delete') {
    if (hasAfterTarget) {
      throw new TomlEditError('写回校验失败：目标 MCP 条目未被完整删除');
    }
  } else if (expectation.kind === 'toggle') {
    const beforeTarget = Object.prototype.hasOwnProperty.call(beforeServers, targetServerName) && isPlainObject(beforeServers[targetServerName])
      ? beforeServers[targetServerName]
      : undefined;
    if (!afterTarget || afterTarget.enabled !== expectation.enabled) {
      throw new TomlEditError('写回校验失败：目标 MCP 启停状态未生效');
    }
    const normBefore = createNullProtoMap();
    const normAfter = createNullProtoMap();
    for (const [k, v] of Object.entries(beforeTarget ?? {})) if (k !== 'enabled') normBefore[k] = v;
    for (const [k, v] of Object.entries(afterTarget)) if (k !== 'enabled') normAfter[k] = v;
    if (stableCanonicalJson(normBefore) !== stableCanonicalJson(normAfter)) {
      throw new TomlEditError('写回校验失败：切换启停时目标 MCP 的其他字段发生变化');
    }
  } else if (expectation.kind === 'upsert') {
    if (!afterTarget) {
      throw new TomlEditError('写回校验失败：保存后未能解析到目标 MCP 条目');
    }
    const exp = expectation.expected;
    const expectedObj = createNullProtoMap();
    if (exp.enabled !== undefined) expectedObj.enabled = exp.enabled;
    if (exp.command) {
      expectedObj.command = exp.command;
      if (exp.args && exp.args.length > 0) expectedObj.args = exp.args;
      else if (expectation.preserveEmptyArgs) expectedObj.args = [];
      if (exp.cwd) expectedObj.cwd = exp.cwd;
    } else if (exp.url) {
      expectedObj.url = exp.url;
      if (exp.bearerTokenEnvVar) expectedObj.bearer_token_env_var = exp.bearerTokenEnvVar;
    }
    if (exp.env && Object.keys(exp.env).length > 0) expectedObj.env = exp.env;
    if (exp.httpHeaders && Object.keys(exp.httpHeaders).length > 0) expectedObj.http_headers = exp.httpHeaders;
    if (exp.envHttpHeaders && Object.keys(exp.envHttpHeaders).length > 0) expectedObj.env_http_headers = exp.envHttpHeaders;
    for (const emptyKey of expectation.preservedEmptyMaps ?? []) {
      if (!Object.prototype.hasOwnProperty.call(expectedObj, emptyKey)) {
        expectedObj[emptyKey] = createNullProtoMap();
      }
    }
    if (expectation.preservedExtraFields) {
      for (const [k, v] of Object.entries(expectation.preservedExtraFields)) {
        expectedObj[k] = v;
      }
    }
    if (stableCanonicalJson(afterTarget) !== stableCanonicalJson(expectedObj)) {
      throw new TomlEditError('写回校验失败：保存后的目标 MCP 语义与预期不一致，已中止写入');
    }
  }
  return afterDoc;
}

interface PreservedSectionTrivia {
  headerTrailing: Map<string, string>;
  standaloneComments: Map<string, string[]>;
  fieldTrailing: Map<string, string>;
  rawValueSlices: Map<string, string>;
  emptyMapKeys: Set<string>;
  existingArgs?: string[];
}

function triviaSectionKey(subPath: readonly string[]): string {
  return subPath.length === 0 ? '' : JSON.stringify(subPath);
}

function triviaFieldKey(subPath: readonly string[], fieldName: string): string {
  return JSON.stringify([...subPath, fieldName]);
}

function collectPreservedServerTrivia(
  source: string,
  doc: ParsedTomlDoc,
  serverName: string,
  matchingIndices: readonly number[],
  existingArgs?: string[],
): PreservedSectionTrivia {
  const headerTrailing = new Map<string, string>();
  const standaloneComments = new Map<string, string[]>();
  const fieldTrailing = new Map<string, string>();
  const rawValueSlices = new Map<string, string>();
  const emptyMapKeys = new Set<string>();

  const rawServers = isPlainObject(doc.root.mcp_servers) ? doc.root.mcp_servers : undefined;
  const rawServer = rawServers && Object.prototype.hasOwnProperty.call(rawServers, serverName) && isPlainObject(rawServers[serverName])
    ? (rawServers[serverName] as Record<string, unknown>)
    : undefined;
  if (rawServer) {
    for (const mapKey of ['env', 'http_headers', 'env_http_headers']) {
      if (Object.prototype.hasOwnProperty.call(rawServer, mapKey) && isPlainObject(rawServer[mapKey]) && Object.keys(rawServer[mapKey] as Record<string, unknown>).length === 0) {
        emptyMapKeys.add(mapKey);
      }
    }
  }

  for (const idx of matchingIndices) {
    const sec = doc.sections[idx];
    const subPath = sec.path.slice(2);
    const secKey = triviaSectionKey(subPath);
    if (sec.trailingComment) {
      headerTrailing.set(secKey, sec.trailingComment);
    }
    const secStmts = doc.statements
      .filter(st => st.sectionIndex === idx)
      .sort((a, b) => a.start - b.start);
    const comments: string[] = [];
    let gapStart = sec.headerEnd;
    for (const st of secStmts) {
      if (st.start > gapStart) {
        for (const line of source.slice(gapStart, st.start).split(/\r?\n/)) {
          if (/^\s*#/.test(line)) comments.push(line);
        }
      }
      if (st.path.length >= 1) {
        const fieldSubPath = st.path.length > 1 ? [...subPath, ...st.path.slice(0, -1)] : subPath;
        const fieldLeaf = st.path[st.path.length - 1];
        const fKey = triviaFieldKey(fieldSubPath, fieldLeaf);
        if (st.trailingComment) fieldTrailing.set(fKey, st.trailingComment);
        rawValueSlices.set(fKey, source.slice(st.valueStart, st.valueEnd));
      }
      if (st.end > gapStart) gapStart = st.end;
    }
    if (comments.length > 0) {
      standaloneComments.set(secKey, comments);
    }
  }
  return { headerTrailing, standaloneComments, fieldTrailing, rawValueSlices, emptyMapKeys, existingArgs };
}

function renderTomlMcpServerBlock(
  name: string,
  entry: TomlMcpUpsertInput,
  extraFields: Record<string, TomlValue> | undefined,
  eol: '\n' | '\r\n',
  trivia?: PreservedSectionTrivia,
): { block: string; preserveEmptyArgs: boolean; preservedEmptyMaps: string[] } {
  const keySeg = formatTomlKeySegment(name);
  const withHeaderComment = (header: string, subPath: readonly string[]): string => {
    const c = trivia?.headerTrailing.get(triviaSectionKey(subPath));
    return c ? `${header}${/^\s/.test(c) ? '' : ' '}${c}` : header;
  };
  const withFieldComment = (line: string, subPath: readonly string[], field: string): string => {
    const c = trivia?.fieldTrailing.get(triviaFieldKey(subPath, field));
    return c ? `${line}${/^\s/.test(c) ? '' : ' '}${c}` : line;
  };

  const lines: string[] = [withHeaderComment(`[mcp_servers.${keySeg}]`, [])];
  for (const commentLine of trivia?.standaloneComments.get('') ?? []) {
    lines.push(commentLine);
  }
  if (entry.enabled !== undefined) {
    lines.push(withFieldComment(`enabled = ${entry.enabled ? 'true' : 'false'}`, [], 'enabled'));
  }
  let preserveEmptyArgs = false;
  if (entry.command) {
    lines.push(withFieldComment(`command = ${formatTomlString(entry.command)}`, [], 'command'));
    const rawArgsSlice = trivia?.rawValueSlices.get(triviaFieldKey([], 'args'));
    const argsUnchanged = trivia?.existingArgs !== undefined
      && stableCanonicalJson(trivia.existingArgs) === stableCanonicalJson(entry.args ?? []);
    if (entry.args && entry.args.length > 0) {
      const renderedArgs = (argsUnchanged && rawArgsSlice) ? rawArgsSlice : `[${entry.args.map(formatTomlString).join(', ')}]`;
      lines.push(withFieldComment(`args = ${renderedArgs}`, [], 'args'));
    } else if (argsUnchanged && rawArgsSlice && (rawArgsSlice.includes('#') || trivia?.fieldTrailing.has(triviaFieldKey([], 'args')))) {
      // 保留未变更的空数组内部注释或行尾注释（如 args = [\n # comment\n]）
      preserveEmptyArgs = true;
      lines.push(withFieldComment(`args = ${rawArgsSlice}`, [], 'args'));
    }
    if (entry.cwd) {
      lines.push(withFieldComment(`cwd = ${formatTomlString(entry.cwd)}`, [], 'cwd'));
    }
  } else if (entry.url) {
    lines.push(withFieldComment(`url = ${formatTomlString(entry.url)}`, [], 'url'));
    if (entry.bearerTokenEnvVar) {
      lines.push(withFieldComment(`bearer_token_env_var = ${formatTomlString(entry.bearerTokenEnvVar)}`, [], 'bearer_token_env_var'));
    }
  }

  // 保留原有未知标量/数组/内联表字段（原样复用源码切片与行尾注释，保证内联扩展表与注释无损）
  const extraSubtables: Array<[string, Record<string, TomlValue>]> = [];
  if (extraFields) {
    for (const [k, v] of Object.entries(extraFields)) {
      const rawSlice = trivia?.rawValueSlices.get(triviaFieldKey([], k));
      if (isPlainObject(v)) {
        if (rawSlice !== undefined) {
          lines.push(withFieldComment(`${formatTomlKeySegment(k)} = ${rawSlice}`, [], k));
        } else {
          extraSubtables.push([k, v as Record<string, TomlValue>]);
        }
      } else {
        lines.push(withFieldComment(`${formatTomlKeySegment(k)} = ${rawSlice ?? formatTomlValue(v)}`, [], k));
      }
    }
  }

  // 若原配置包含空内联表及注释（如 env = {} # comment）且本次编辑仍为空，在主表内原样保真
  const preservedEmptyMaps: string[] = [];
  const maybePreserveEmptyInlineMap = (subName: string, map: Record<string, string> | undefined, allowInTransport: boolean) => {
    if (!allowInTransport) return;
    if (map && Object.keys(map).length > 0) return;
    if (!trivia?.emptyMapKeys.has(subName)) return;
    const rawSlice = trivia.rawValueSlices.get(triviaFieldKey([], subName));
    if (rawSlice && (rawSlice.includes('#') || trivia.fieldTrailing.has(triviaFieldKey([], subName)))) {
      lines.push(withFieldComment(`${formatTomlKeySegment(subName)} = ${rawSlice}`, [], subName));
      preservedEmptyMaps.push(subName);
    }
  };
  maybePreserveEmptyInlineMap('env', entry.env, true);
  maybePreserveEmptyInlineMap('http_headers', entry.httpHeaders, Boolean(entry.url));
  maybePreserveEmptyInlineMap('env_http_headers', entry.envHttpHeaders, Boolean(entry.url));

  const pushStringMapSubtable = (subName: string, map: Record<string, string> | undefined, allowInTransport: boolean) => {
    if (!allowInTransport) return;
    if (!map || Object.keys(map).length === 0) {
      if (
        !preservedEmptyMaps.includes(subName)
        && trivia?.emptyMapKeys.has(subName)
        && (trivia.headerTrailing.has(triviaSectionKey([subName])) || (trivia.standaloneComments.get(triviaSectionKey([subName]))?.length ?? 0) > 0)
      ) {
        const subPath = [subName];
        lines.push('');
        lines.push(withHeaderComment(`[mcp_servers.${keySeg}.${formatTomlKeySegment(subName)}]`, subPath));
        for (const commentLine of trivia.standaloneComments.get(triviaSectionKey(subPath)) ?? []) {
          lines.push(commentLine);
        }
        preservedEmptyMaps.push(subName);
      }
      return;
    }
    const subPath = [subName];
    lines.push('');
    // 若原配置使用内联表写法（如 env = { ... } # comment）且无子表表头尾注，继承原字段行尾注释
    const headerBase = `[mcp_servers.${keySeg}.${formatTomlKeySegment(subName)}]`;
    const subHeaderComment = trivia?.headerTrailing.get(triviaSectionKey(subPath))
      ?? trivia?.fieldTrailing.get(triviaFieldKey([], subName));
    lines.push(subHeaderComment ? `${headerBase}${/^\s/.test(subHeaderComment) ? '' : ' '}${subHeaderComment}` : headerBase);
    for (const commentLine of trivia?.standaloneComments.get(triviaSectionKey(subPath)) ?? []) {
      lines.push(commentLine);
    }
    for (const [k, v] of Object.entries(map)) {
      lines.push(withFieldComment(`${formatTomlKeySegment(k)} = ${formatTomlString(v)}`, subPath, k));
    }
  };

  pushStringMapSubtable('env', entry.env, true);
  pushStringMapSubtable('http_headers', entry.httpHeaders, Boolean(entry.url));
  pushStringMapSubtable('env_http_headers', entry.envHttpHeaders, Boolean(entry.url));

  const pushExtraSubtableRecursive = (subPath: string[], subObj: Record<string, TomlValue>) => {
    const nested: Array<[string, Record<string, TomlValue>]> = [];
    const headerSegs = subPath.map(formatTomlKeySegment).join('.');
    const hasOwnInlineOrScalars = Object.entries(subObj).some(([k, v]) =>
      !isPlainObject(v) || trivia?.rawValueSlices.has(triviaFieldKey(subPath, k)),
    );
    const hasOwnTrivia = Boolean(
      trivia?.headerTrailing.has(triviaSectionKey(subPath))
      || (trivia?.standaloneComments.get(triviaSectionKey(subPath))?.length ?? 0) > 0,
    );
    if (hasOwnInlineOrScalars || hasOwnTrivia || Object.keys(subObj).length === 0) {
      lines.push('');
      lines.push(withHeaderComment(`[mcp_servers.${keySeg}.${headerSegs}]`, subPath));
      for (const commentLine of trivia?.standaloneComments.get(triviaSectionKey(subPath)) ?? []) {
        lines.push(commentLine);
      }
    }
    for (const [k, v] of Object.entries(subObj)) {
      const rawSlice = trivia?.rawValueSlices.get(triviaFieldKey(subPath, k));
      if (isPlainObject(v)) {
        if (rawSlice !== undefined) {
          lines.push(withFieldComment(`${formatTomlKeySegment(k)} = ${rawSlice}`, subPath, k));
        } else {
          nested.push([k, v as Record<string, TomlValue>]);
        }
      } else {
        lines.push(withFieldComment(`${formatTomlKeySegment(k)} = ${rawSlice ?? formatTomlValue(v)}`, subPath, k));
      }
    }
    for (const [childKey, childObj] of nested) {
      pushExtraSubtableRecursive([...subPath, childKey], childObj);
    }
  };

  for (const [subKey, subObj] of extraSubtables) {
    pushExtraSubtableRecursive([subKey], subObj);
  }
  return { block: `${lines.join(eol)}${eol}`, preserveEmptyArgs, preservedEmptyMaps };
}

/** 局部切换 `[mcp_servers.<name>]` 的 `enabled` 字段，保留其余内容与注释 100% 不动 */
export function toggleTomlMcpServer(source: string, serverName: string, enabled: boolean): string {
  const parsed = parseTomlMcpServers(source);
  if (!parsed.ok || !parsed.writable) {
    throw new TomlEditError(parsed.readOnlyReason ?? parsed.error ?? 'TOML 配置文件当前为只读状态');
  }
  const existing = Object.prototype.hasOwnProperty.call(parsed.servers, serverName)
    ? parsed.servers[serverName]
    : undefined;
  if (!existing) {
    throw new TomlEditError(`未在配置中找到 MCP 服务器：${serverName}`);
  }
  if (!existing.writable) {
    throw new TomlEditError(existing.readOnlyReason ?? `MCP 服务器 "${serverName}" 当前为只读状态`);
  }

  const doc = parseTomlDocument(source);
  const primarySectionIdx = doc.sections.findIndex(
    sec => sec.kind === 'table' && sec.path.length === 2 && sec.path[0] === 'mcp_servers' && sec.path[1] === serverName,
  );
  if (primarySectionIdx < 0) {
    throw new TomlEditError(`MCP 服务器 "${serverName}" 缺少标准 [mcp_servers.${formatTomlKeySegment(serverName)}] 表头，已拒绝修改`);
  }

  const enabledStmt = doc.statements.find(
    st => st.sectionIndex === primarySectionIdx && st.path.length === 1 && st.path[0] === 'enabled',
  );
  const nextVal = enabled ? 'true' : 'false';
  let nextSource: string;
  if (enabledStmt) {
    nextSource = source.slice(0, enabledStmt.valueStart) + nextVal + source.slice(enabledStmt.valueEnd);
  } else {
    const sec = doc.sections[primarySectionIdx];
    const insertPos = sec.headerEnd;
    const needsLeadingEol = insertPos > 0 && source[insertPos - 1] !== '\n';
    const inserted = `${needsLeadingEol ? doc.eol : ''}enabled = ${nextVal}${doc.eol}`;
    nextSource = source.slice(0, insertPos) + inserted + source.slice(insertPos);
  }

  assertEditPreservesInvariants(doc, nextSource, serverName, { kind: 'toggle', enabled });
  return nextSource;
}

/** 局部新增或更新 `[mcp_servers.<name>]`（及其非连续子表），保留所有无关表与注释 */
export function upsertTomlMcpServer(source: string, serverName: string, input: TomlMcpUpsertInput): string {
  if (!serverName.trim()) throw new TomlEditError('MCP 服务器名称不能为空');
  if (FORBIDDEN_TOML_KEYS.has(serverName)) throw new TomlEditError('MCP 服务器名称包含保留关键字');
  const parsed = parseTomlMcpServers(source);
  if (!parsed.ok || !parsed.writable) {
    throw new TomlEditError(parsed.readOnlyReason ?? parsed.error ?? 'TOML 配置文件当前为只读状态');
  }
  const existing = Object.prototype.hasOwnProperty.call(parsed.servers, serverName)
    ? parsed.servers[serverName]
    : undefined;
  if (existing && !existing.writable) {
    throw new TomlEditError(existing.readOnlyReason ?? `MCP 服务器 "${serverName}" 当前为只读状态`);
  }

  const doc = parseTomlDocument(source);
  const eol = doc.eol;
  const effectiveInput: TomlMcpUpsertInput = { ...input, enabled: input.enabled ?? existing?.enabled ?? true };

  // 收集该服务器的所有段（主表 + 非连续子表如 .env / .http_headers / .env_http_headers / 扩展子表）
  const matchingIndices: number[] = [];
  for (let i = 0; i < doc.sections.length; i++) {
    const sec = doc.sections[i];
    if (sec.kind === 'table' && sec.path.length >= 2 && sec.path[0] === 'mcp_servers' && sec.path[1] === serverName) {
      matchingIndices.push(i);
    }
  }

  // 收集目标主表及全部子表的表头尾注、语句间隙独立注释、字段行尾注释与未修改数组/扩展字段原始源码切片
  const preservedTrivia = matchingIndices.length > 0
    ? collectPreservedServerTrivia(source, doc, serverName, matchingIndices, existing?.args)
    : undefined;

  const { block, preserveEmptyArgs, preservedEmptyMaps } = renderTomlMcpServerBlock(
    serverName,
    effectiveInput,
    existing?.extraFields,
    eol,
    preservedTrivia,
  );

  let nextSource: string;
  if (matchingIndices.length === 0) {
    if (!source.trim()) {
      nextSource = block;
    } else {
      const endsWithNl = source.endsWith('\n');
      const endsWithBlank = source.endsWith(`${eol}${eol}`) || source.endsWith('\n\n');
      const sep = endsWithBlank ? '' : endsWithNl ? eol : `${eol}${eol}`;
      nextSource = `${source}${sep}${block}`;
    }
  } else {
    // 精准替换到每个匹配段的最后一条语句末尾（sectionBodyEnd），绝不吞掉下一表头之前的注释
    const primaryIdx = matchingIndices[0];
    const spans = matchingIndices.map(idx => ({
      idx,
      start: doc.sections[idx].headerStart,
      end: sectionBodyEnd(doc, idx),
    }));
    nextSource = source;
    for (let i = spans.length - 1; i >= 0; i--) {
      const span = spans[i];
      if (span.idx === primaryIdx) {
        const after = nextSource.slice(span.end);
        const replacement = after.length > 0 && !after.startsWith(eol) && !after.startsWith('\n')
          ? `${block}${eol}`
          : block;
        nextSource = nextSource.slice(0, span.start) + replacement + after;
      } else {
        // 删除非连续旧子表（已在主块重新渲染），仅顺带清理紧随该段的一条多余空行，绝不触碰后续注释或其他节
        let deleteEnd = span.end;
        if (nextSource.startsWith('\r\n', deleteEnd)) deleteEnd += 2;
        else if (nextSource.startsWith('\n', deleteEnd)) deleteEnd += 1;
        nextSource = nextSource.slice(0, span.start) + nextSource.slice(deleteEnd);
      }
    }
  }

  assertEditPreservesInvariants(doc, nextSource, serverName, {
    kind: 'upsert',
    expected: effectiveInput,
    preservedExtraFields: existing?.extraFields,
    preserveEmptyArgs,
    preservedEmptyMaps,
  });
  return nextSource;
}

/** 局部删除 `[mcp_servers.<name>]` 及其全部子表，保留所有其他表与注释 */
export function deleteTomlMcpServer(source: string, serverName: string): string {
  const parsed = parseTomlMcpServers(source);
  if (!parsed.ok || !parsed.writable) {
    throw new TomlEditError(parsed.readOnlyReason ?? parsed.error ?? 'TOML 配置文件当前为只读状态');
  }
  const existing = Object.prototype.hasOwnProperty.call(parsed.servers, serverName)
    ? parsed.servers[serverName]
    : undefined;
  if (!existing) {
    throw new TomlEditError(`未在配置中找到 MCP 服务器：${serverName}`);
  }
  if (!existing.writable) {
    throw new TomlEditError(existing.readOnlyReason ?? `MCP 服务器 "${serverName}" 当前为只读状态`);
  }

  const doc = parseTomlDocument(source);
  const matchingSpans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < doc.sections.length; i++) {
    const sec = doc.sections[i];
    if (sec.kind === 'table' && sec.path.length >= 2 && sec.path[0] === 'mcp_servers' && sec.path[1] === serverName) {
      matchingSpans.push({ start: sec.headerStart, end: sectionBodyEnd(doc, i) });
    }
  }

  if (matchingSpans.length === 0) {
    throw new TomlEditError(`未找到可删除的 [mcp_servers.${formatTomlKeySegment(serverName)}] 表节`);
  }

  // 仅局部移除目标段与紧邻的单条分隔空行，绝不全局改写无关多行字符串或后续节前置注释
  let nextSource = source;
  for (let i = matchingSpans.length - 1; i >= 0; i--) {
    const span = matchingSpans[i];
    let deleteEnd = span.end;
    if (nextSource.startsWith('\r\n', deleteEnd)) deleteEnd += 2;
    else if (nextSource.startsWith('\n', deleteEnd)) deleteEnd += 1;
    let before = nextSource.slice(0, span.start);
    const after = nextSource.slice(deleteEnd);
    if (!after.trim()) {
      before = before.replace(/(\r?\n)+$/, before.trim() ? doc.eol : '');
    }
    nextSource = before + after;
  }

  assertEditPreservesInvariants(doc, nextSource, serverName, { kind: 'delete' });
  return nextSource;
}
