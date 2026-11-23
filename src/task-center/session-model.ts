/**
 * 本机驾驶舱按 CLI 引擎维护的会话模型目录、校验与轻量离线探测缓存。
 * 只服务本机执行器（executor: local），不触及工厂模式与远端 Worker 的模型配置与计费契约。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type SessionModelEngine = 'claude-code' | 'codex' | 'agy';
export type SessionModelOptionSource = 'default' | 'config' | 'cli' | 'builtin';

export interface SessionModelOption {
  value: string;
  label: string;
  source: SessionModelOptionSource;
}

export interface AgentModelCatalog {
  defaultModel: string;
  options: SessionModelOption[];
  allowCustom: boolean;
  probedAt?: string;
}

export interface CatalogEngineEntry {
  options: Array<{ value: string; label: string }>;
  detectedDefault?: string;
  probedAt?: string;
}

type PersistedCatalog = Partial<Record<SessionModelEngine, CatalogEngineEntry>>;

/** 允许模型名、别名及常见修饰符（例如 claude-opus-5-5[1m]、org/model:tag），禁止空白与控制字符 */
export const SESSION_MODEL_PATTERN = /^[^\s\x00-\x1f\x7f]{1,160}$/;

const PROBE_TIMEOUT_MS = 8_000;
const CATALOG_FILE = 'local-model-catalog.json';

export function isSessionModelEngine(engine: string): engine is SessionModelEngine {
  return engine === 'claude-code' || engine === 'codex' || engine === 'agy';
}

export function normalizeRequestedModel(model?: string | null): string {
  const trimmed = typeof model === 'string' ? model.trim() : '';
  return !trimmed || trimmed === 'default' ? 'default' : trimmed;
}

export function validateSessionModel(engine: string, model: string, knownAgyValues?: readonly string[]): string {
  if (/[\x00-\x1f\x7f]/.test(model)) {
    throw new Error('模型名称格式无效：须为 1 到 160 个非空白控制字符');
  }
  const trimmed = model.trim();
  if (!trimmed || trimmed === 'default') return 'default';
  if (!SESSION_MODEL_PATTERN.test(trimmed)) {
    throw new Error('模型名称格式无效：须为 1 到 160 个非空白控制字符');
  }
  if (engine === 'agy' && knownAgyValues?.length && !knownAgyValues.includes(trimmed)) {
    throw new Error(`agy ACP 当前不支持模型 ${trimmed}（可选：${knownAgyValues.join('、')}）`);
  }
  return trimmed;
}

export function builtinModelsForEngine(engine: SessionModelEngine): SessionModelOption[] {
  if (engine === 'claude-code') {
    return [
      { value: 'opus', label: 'Opus', source: 'builtin' },
      { value: 'sonnet', label: 'Sonnet', source: 'builtin' },
      { value: 'haiku', label: 'Haiku', source: 'builtin' },
    ];
  }
  if (engine === 'agy') {
    return [
      { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'builtin' },
      { value: 'gemini-4-argon', label: 'Gemini 4 Argon', source: 'builtin' },
      { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', source: 'builtin' },
    ];
  }
  return [];
}

/** 只读读取本机 ~/.claude/settings.json 的默认 model 字段 */
export function readClaudeConfiguredDefault(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
  const file = join(home, 'settings.json');
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { model?: unknown };
    if (typeof parsed.model === 'string' && parsed.model.trim() && parsed.model.trim() !== 'default') {
      return parsed.model.trim();
    }
  } catch { /* ignore absent or unreadable user config */ }
  return undefined;
}

/** 轻量读取 ~/.codex/config.toml 顶层 model = "..."（仅看首个 [section] 之前的顶层键） */
export function readCodexConfiguredDefault(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  const file = join(home, 'config.toml');
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const stripped = raw.replace(/#.*$/, '').trim();
      if (!stripped) continue;
      if (stripped.startsWith('[')) break;
      const match = /^model\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(stripped);
      const value = (match?.[1] ?? match?.[2])?.trim();
      if (value && value !== 'default') return value;
    }
  } catch { /* ignore absent or unreadable user config */ }
  return undefined;
}

export function parseClaudeModelsPayload(models: unknown): { options: Array<{ value: string; label: string }>; detectedDefault?: string } {
  if (!Array.isArray(models)) return { options: [] };
  const options: Array<{ value: string; label: string }> = [];
  let detectedDefault: string | undefined;
  for (const item of models) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as { value?: unknown; displayName?: unknown; name?: unknown; resolvedModel?: unknown };
    const value = typeof candidate.value === 'string' ? candidate.value.trim() : '';
    const resolved = typeof candidate.resolvedModel === 'string' ? candidate.resolvedModel.trim() : '';
    const display = typeof candidate.displayName === 'string' ? candidate.displayName.trim()
      : typeof candidate.name === 'string' ? candidate.name.trim() : '';
    if (!value) continue;
    if (value === 'default') {
      if (resolved && resolved !== 'default') detectedDefault = resolved;
      continue;
    }
    const label = display && resolved && !display.toLowerCase().includes(resolved.toLowerCase())
      ? `${display} (${resolved})`
      : display || resolved || value;
    options.push({ value, label });
  }
  return { options, ...(detectedDefault ? { detectedDefault } : {}) };
}

export function parseCodexModelsPayload(data: unknown): { options: Array<{ value: string; label: string }>; detectedDefault?: string } {
  if (!Array.isArray(data)) return { options: [] };
  const options: Array<{ value: string; label: string }> = [];
  let detectedDefault: string | undefined;
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as { id?: unknown; model?: unknown; displayName?: unknown; hidden?: unknown; isDefault?: unknown };
    if (candidate.hidden === true) continue;
    const value = (typeof candidate.model === 'string' && candidate.model.trim())
      || (typeof candidate.id === 'string' && candidate.id.trim())
      || '';
    if (!value) continue;
    if (candidate.isDefault === true && !detectedDefault) detectedDefault = value;
    const display = typeof candidate.displayName === 'string' ? candidate.displayName.trim() : '';
    const label = display && display.toLowerCase() !== value.toLowerCase() ? `${display} (${value})` : display || value;
    options.push({ value, label });
  }
  return { options, ...(detectedDefault ? { detectedDefault } : {}) };
}

/** 解析 ACP session/new / session/load / config_option_update 中的 configOptions 数组 */
export function parseAgyConfigOptions(options: unknown): {
  configId?: string;
  currentValue?: string;
  options: Array<{ value: string; name?: string }>;
} {
  if (!Array.isArray(options)) return { options: [] };
  const items = options as Array<Record<string, unknown>>;
  const modelOption = items.find(candidate =>
    candidate && typeof candidate === 'object'
    && (candidate.category === 'model' || (typeof candidate.id === 'string' && candidate.id.toLowerCase() === 'model')));
  if (!modelOption) return { options: [] };
  const configId = typeof modelOption.id === 'string' && modelOption.id ? modelOption.id : undefined;
  const currentValue = typeof modelOption.currentValue === 'string' && modelOption.currentValue.trim()
    ? modelOption.currentValue.trim() : undefined;
  const flattened: Array<{ value: string; name?: string }> = [];
  const collect = (rawList: unknown) => {
    if (!Array.isArray(rawList)) return;
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as { value?: unknown; name?: unknown; label?: unknown; options?: unknown };
      if (Array.isArray(obj.options)) {
        collect(obj.options);
        continue;
      }
      if (typeof obj.value === 'string' && obj.value.trim()) {
        const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim()
          : typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
        flattened.push({ value: obj.value.trim(), ...(name ? { name } : {}) });
      }
    }
  };
  collect(modelOption.options);
  return { ...(configId ? { configId } : {}), ...(currentValue ? { currentValue } : {}), options: flattened };
}

export function mergeAgentModelCatalog(params: {
  engine: SessionModelEngine;
  agentModel?: string;
  agentModels?: readonly string[];
  cliEntry?: CatalogEngineEntry;
  env?: NodeJS.ProcessEnv;
}): AgentModelCatalog {
  const env = params.env ?? process.env;
  const defaultModel = normalizeRequestedModel(params.agentModel);
  const configuredHint = params.engine === 'claude-code'
    ? readClaudeConfiguredDefault(env)
    : params.engine === 'codex'
      ? readCodexConfiguredDefault(env)
      : undefined;
  const effectiveDefaultHint = configuredHint ?? params.cliEntry?.detectedDefault;
  const seen = new Set<string>(['default']);
  const options: SessionModelOption[] = [{
    value: 'default',
    label: effectiveDefaultHint ? `跟随 CLI 默认（当前 ${effectiveDefaultHint}）` : '跟随 CLI 默认',
    source: 'default',
  }];
  const pushOption = (value: string, label: string, source: SessionModelOptionSource) => {
    const clean = value.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    options.push({ value: clean, label: label.trim() || clean, source });
  };

  if (defaultModel !== 'default') pushOption(defaultModel, defaultModel, 'config');
  for (const model of params.agentModels ?? []) {
    const clean = model.trim();
    if (clean && clean !== 'default') pushOption(clean, clean, 'config');
  }
  for (const item of params.cliEntry?.options ?? []) {
    pushOption(item.value, item.label, 'cli');
  }
  const useBuiltin = !(params.engine === 'agy' && (params.cliEntry?.options.length ?? 0) > 0);
  if (useBuiltin) {
    for (const item of builtinModelsForEngine(params.engine)) {
      pushOption(item.value, item.label, 'builtin');
    }
  }
  return {
    defaultModel,
    options,
    allowCustom: params.engine !== 'agy',
    ...(params.cliEntry?.probedAt ? { probedAt: params.cliEntry.probedAt } : {}),
  };
}

async function probeClaudeInitialize(command: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CatalogEngineEntry | undefined> {
  return new Promise(resolve => {
    const [bin, ...baseArgs] = command;
    if (!bin) { resolve(undefined); return; }
    const childEnv = { ...process.env, ...env };
    delete childEnv.CLAUDECODE;
    delete childEnv.CLAUDE_CODE_ENTRYPOINT;
    let settled = false;
    let buffer = '';
    const finish = (entry?: CatalogEngineEntry) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      resolve(entry);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, [
        ...baseArgs, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      ], { env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { resolve(undefined); return; }
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    child.once('error', () => finish(undefined));
    child.once('close', () => finish(undefined));
    child.stdout?.on('data', bytes => {
      buffer += String(bytes);
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as { type?: string; response?: { request_id?: string; subtype?: string; response?: { models?: unknown } } };
          if (msg.type === 'control_response' && msg.response?.request_id === 'catalog-init') {
            if (msg.response.subtype !== 'success') { finish(undefined); return; }
            const parsed = parseClaudeModelsPayload(msg.response.response?.models);
            finish(parsed.options.length || parsed.detectedDefault
              ? { options: parsed.options, ...(parsed.detectedDefault ? { detectedDefault: parsed.detectedDefault } : {}), probedAt: new Date().toISOString() }
              : undefined);
            return;
          }
        } catch { /* ignore non-JSON line */ }
      }
    });
    child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: 'catalog-init', request: { subtype: 'initialize' } })}\n`);
  });
}

async function probeCodexModelList(command: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CatalogEngineEntry | undefined> {
  return new Promise(resolve => {
    const [bin, ...baseArgs] = command;
    if (!bin) { resolve(undefined); return; }
    const childEnv = { ...process.env, ...env };
    const codexHome = childEnv.CODEX_HOME || join(childEnv.HOME || homedir(), '.codex');
    try { if (!existsSync(codexHome)) mkdirSync(codexHome, { recursive: true, mode: 0o700 }); } catch {}
    let settled = false;
    let buffer = '';
    const finish = (entry?: CatalogEngineEntry) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      resolve(entry);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, baseArgs, { env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { resolve(undefined); return; }
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    child.once('error', () => finish(undefined));
    child.once('close', () => finish(undefined));
    child.stdout?.on('data', bytes => {
      buffer += String(bytes);
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as { id?: number | string; result?: { data?: unknown }; error?: unknown };
          if (msg.id === 2) {
            if (msg.error) { finish(undefined); return; }
            const parsed = parseCodexModelsPayload(msg.result?.data);
            finish(parsed.options.length || parsed.detectedDefault
              ? { options: parsed.options, ...(parsed.detectedDefault ? { detectedDefault: parsed.detectedDefault } : {}), probedAt: new Date().toISOString() }
              : undefined);
            return;
          }
        } catch { /* ignore non-JSON line */ }
      }
    });
    child.stdin?.write(`${JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-os-catalog', version: '1.0.0' } } })}\n`);
    child.stdin?.write(`${JSON.stringify({ method: 'initialized' })}\n`);
    child.stdin?.write(`${JSON.stringify({ id: 2, method: 'model/list', params: {} })}\n`);
  });
}

export interface LocalModelCatalogOptions {
  claudeCommand?: string[];
  codexCommand?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  probe?: (engine: SessionModelEngine) => Promise<CatalogEngineEntry | undefined>;
}

/** 本机模型目录缓存：<dataDir>/local-model-catalog.json，同步供读接口消费、异步探测与运行时回写。 */
export class LocalModelCatalog {
  private readonly file: string;
  private cache: PersistedCatalog = {};
  private readonly inflight = new Map<SessionModelEngine, Promise<void>>();

  constructor(private readonly dataDir: string, private readonly options: LocalModelCatalogOptions = {}) {
    this.file = join(dataDir, CATALOG_FILE);
    this.cache = this.load();
  }

  private load(): PersistedCatalog {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as PersistedCatalog;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.cache, null, 2), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch { /* catalog cache is best-effort */ }
  }

  catalogForAgent(agent: { engine: string; model?: string; models?: readonly string[] }): AgentModelCatalog | undefined {
    if (!isSessionModelEngine(agent.engine)) return undefined;
    return mergeAgentModelCatalog({
      engine: agent.engine,
      agentModel: agent.model,
      agentModels: agent.models,
      cliEntry: this.cache[agent.engine],
      env: this.options.env ?? process.env,
    });
  }

  knownAgyModelValues(): string[] | undefined {
    const entries = this.cache.agy?.options;
    if (!entries?.length) return undefined;
    return entries.map(option => option.value);
  }

  recordRuntimeOptions(engine: SessionModelEngine, options: Array<{ value: string; label?: string; name?: string }>, detectedDefault?: string): void {
    const normalized = options
      .map(item => ({
        value: item.value.trim(),
        label: (item.label ?? item.name ?? item.value).trim() || item.value.trim(),
      }))
      .filter(item => item.value && item.value !== 'default');
    if (!normalized.length && !detectedDefault) return;
    const prev = this.cache[engine];
    const next: CatalogEngineEntry = {
      options: normalized.length ? normalized : prev?.options ?? [],
      ...(detectedDefault ?? prev?.detectedDefault ? { detectedDefault: detectedDefault ?? prev?.detectedDefault } : {}),
      probedAt: new Date().toISOString(),
    };
    const unchanged = prev
      && JSON.stringify(prev.options) === JSON.stringify(next.options)
      && prev.detectedDefault === next.detectedDefault;
    if (unchanged) return;
    this.cache = { ...this.cache, [engine]: next };
    this.save();
  }

  async warm(engines: readonly SessionModelEngine[]): Promise<void> {
    const unique = [...new Set(engines)].filter(engine => engine !== 'agy');
    await Promise.all(unique.map(engine => this.warmOne(engine)));
  }

  private async warmOne(engine: SessionModelEngine): Promise<void> {
    if (this.inflight.has(engine)) return this.inflight.get(engine);
    const task = (async () => {
      try {
        const timeoutMs = this.options.timeoutMs ?? PROBE_TIMEOUT_MS;
        const env = this.options.env ?? process.env;
        const run = async (): Promise<CatalogEngineEntry | undefined> => {
          if (this.options.probe) {
            return await Promise.race([
              this.options.probe(engine),
              new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), timeoutMs)),
            ]);
          }
          if (engine === 'claude-code') return probeClaudeInitialize(this.options.claudeCommand ?? ['claude'], env, timeoutMs);
          if (engine === 'codex') return probeCodexModelList(this.options.codexCommand ?? ['codex', 'app-server'], env, timeoutMs);
          return undefined;
        };
        const entry = await run();
        if (entry && (entry.options.length || entry.detectedDefault)) {
          this.cache = { ...this.cache, [engine]: entry };
          this.save();
        }
      } catch { /* failed probe degrades silently to builtin catalog */ }
      finally { this.inflight.delete(engine); }
    })();
    this.inflight.set(engine, task);
    return task;
  }
}
