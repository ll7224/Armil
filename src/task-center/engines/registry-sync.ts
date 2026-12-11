/**
 * 官方 ACP Registry 只读发现与本地缓存同步服务（MA-05 / D2）。
 *
 * 严格遵循安全边界：
 * - 仅按需只读拉取 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` 元数据并缓存到本地磁盘；
 * - 绝不自动下载、解压或静默执行任何远程二进制，仅向用户展示官方安装命令与文档链接；
 * - 离线、超时或网络受限时优雅回退本地缓存或内置快照，不阻塞驾驶舱使用。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const OFFICIAL_ACP_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

export interface AcpRegistryItem {
  id: string;
  name: string;
  description: string;
  vendor?: string;
  version?: string;
  homepage?: string;
  installCommand?: string;
  suggestedCommand?: string[];
  protocol: 'acp';
  source: 'acp-registry';
}

export interface AcpRegistryCacheState {
  syncedAt: string;
  source: 'remote' | 'cache' | 'fallback';
  registryUrl: string;
  items: AcpRegistryItem[];
  lastError?: string;
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const FALLBACK_ACP_REGISTRY_ITEMS: readonly AcpRegistryItem[] = [
  {
    id: 'claude-code-acp',
    name: 'Claude Code ACP Adapter',
    description: 'Zed 社区维护的 Claude Code 标准 ACP 适配桥接（Armil 内置原生流驱动更佳，亦可作为 ACP 参考对照）。',
    vendor: 'Zed / Community',
    homepage: 'https://agentclientprotocol.com',
    installCommand: 'npx -y @zed-industries/claude-code-acp',
    suggestedCommand: ['npx', '-y', '@zed-industries/claude-code-acp'],
    protocol: 'acp',
    source: 'acp-registry',
  },
  {
    id: 'codex-acp',
    name: 'Codex ACP Adapter',
    description: 'OpenAI Codex 的社区标准 ACP 适配桥接。',
    vendor: 'Zed / Community',
    homepage: 'https://agentclientprotocol.com',
    installCommand: 'npx -y @zed-industries/codex-acp',
    suggestedCommand: ['npx', '-y', '@zed-industries/codex-acp'],
    protocol: 'acp',
    source: 'acp-registry',
  },
  {
    id: 'aider-acp',
    name: 'Aider ACP Bridge',
    description: '社区维护的 Aider 标准 ACP 桥接，让传统终端 Aider 以结构化协议接入 Armil。',
    vendor: 'Community',
    homepage: 'https://agentclientprotocol.com',
    installCommand: 'uvx aider-acp',
    suggestedCommand: ['uvx', 'aider-acp'],
    protocol: 'acp',
    source: 'acp-registry',
  },
  {
    id: 'goose-acp',
    name: 'Goose ACP',
    description: 'Block 开源 Goose Coding Agent 的官方 ACP 入口。',
    vendor: 'Block',
    homepage: 'https://block.github.io/goose',
    installCommand: 'brew install block-goose-cli',
    suggestedCommand: ['goose', 'acp'],
    protocol: 'acp',
    source: 'acp-registry',
  },
  {
    id: 'opencode-acp',
    name: 'OpenCode ACP',
    description: 'OpenCode 官方内置 ACP 服务入口，支持多模型供应与本地 Ollama。',
    vendor: 'SST / OpenCode',
    homepage: 'https://opencode.ai',
    installCommand: 'brew install opencode',
    suggestedCommand: ['opencode', 'acp'],
    protocol: 'acp',
    source: 'acp-registry',
  },
];

function sanitizeUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  } catch { /* ignore */ }
  return undefined;
}

function sanitizeInstallFromDistribution(rawDist: unknown): { installCommand?: string; suggestedCommand?: string[] } {
  if (!rawDist || typeof rawDist !== 'object' || Array.isArray(rawDist)) return {};
  const dist = rawDist as Record<string, unknown>;
  const npx = dist.npx as Record<string, unknown> | undefined;
  if (npx && typeof npx.package === 'string' && npx.package.trim()) {
    const pkg = npx.package.trim();
    const args = Array.isArray(npx.args) ? npx.args.map(String).filter(Boolean) : [];
    return {
      installCommand: `npx -y ${pkg}${args.length ? ` ${args.join(' ')}` : ''}`,
      suggestedCommand: ['npx', '-y', pkg, ...args],
    };
  }
  const uvx = dist.uvx as Record<string, unknown> | undefined;
  if (uvx && typeof uvx.package === 'string' && uvx.package.trim()) {
    const pkg = uvx.package.trim();
    const args = Array.isArray(uvx.args) ? uvx.args.map(String).filter(Boolean) : [];
    return {
      installCommand: `uvx ${pkg}${args.length ? ` ${args.join(' ')}` : ''}`,
      suggestedCommand: ['uvx', pkg, ...args],
    };
  }
  return {};
}

export function parseAcpRegistryPayload(payload: unknown): AcpRegistryItem[] {
  const root = payload && typeof payload === 'object' ? payload as Record<string, unknown> : undefined;
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.agents)
      ? root.agents
      : Array.isArray(root?.items)
        ? root.items
        : [];
  const items: AcpRegistryItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawId = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
    if (!rawId || !SAFE_ID_RE.test(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 80) : rawId;
    const description = typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 240)
      : '官方 ACP Registry 收录的兼容 Agent';
    const vendor = typeof obj.vendor === 'string' && obj.vendor.trim()
      ? obj.vendor.trim().slice(0, 60)
      : typeof obj.author === 'string' && obj.author.trim()
        ? obj.author.trim().slice(0, 60)
        : undefined;
    const version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim().slice(0, 40) : undefined;
    const homepage = sanitizeUrl(obj.homepage ?? obj.repository ?? obj.docsUrl);
    const fromDist = sanitizeInstallFromDistribution(obj.distribution);
    const installCommand = typeof obj.installCommand === 'string' && obj.installCommand.trim()
      ? obj.installCommand.trim().slice(0, 200)
      : fromDist.installCommand;
    const suggestedCommand = Array.isArray(obj.suggestedCommand) && obj.suggestedCommand.every(v => typeof v === 'string' && v.trim())
      ? obj.suggestedCommand.map(v => String(v).trim())
      : fromDist.suggestedCommand;
    items.push({
      id: rawId,
      name,
      description,
      ...(vendor ? { vendor } : {}),
      ...(version ? { version } : {}),
      ...(homepage ? { homepage } : {}),
      ...(installCommand ? { installCommand } : {}),
      ...(suggestedCommand?.length ? { suggestedCommand } : {}),
      protocol: 'acp',
      source: 'acp-registry',
    });
  }
  return items;
}

export interface AcpRegistrySyncOptions {
  dataDir?: string;
  registryUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export class AcpRegistrySyncService {
  private readonly cachePath?: string;
  private readonly registryUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private cached?: AcpRegistryCacheState;

  constructor(options: AcpRegistrySyncOptions = {}) {
    this.cachePath = options.dataDir ? join(options.dataDir, 'acp-registry-cache.json') : undefined;
    this.registryUrl = options.registryUrl ?? OFFICIAL_ACP_REGISTRY_URL;
    this.timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 5_000, 15_000));
    this.fetchFn = options.fetchFn ?? fetch;
    this.cached = this.loadFromDisk();
  }

  private loadFromDisk(): AcpRegistryCacheState | undefined {
    if (!this.cachePath || !existsSync(this.cachePath)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as Partial<AcpRegistryCacheState>;
      const items = parseAcpRegistryPayload(raw.items);
      if (!items.length) return undefined;
      return {
        syncedAt: typeof raw.syncedAt === 'string' ? raw.syncedAt : new Date().toISOString(),
        source: 'cache',
        registryUrl: this.registryUrl,
        items,
      };
    } catch {
      return undefined;
    }
  }

  private saveToDisk(state: AcpRegistryCacheState): void {
    if (!this.cachePath) return;
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.cachePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ syncedAt: state.syncedAt, items: state.items }, null, 2), { mode: 0o600 });
      renameSync(tmp, this.cachePath);
    } catch { /* best-effort cache */ }
  }

  /** 只读获取当前可用 Registry 列表（绝不阻塞发起网络请求） */
  getCached(): AcpRegistryCacheState {
    if (this.cached) return { ...this.cached, items: [...this.cached.items] };
    return {
      syncedAt: new Date(0).toISOString(),
      source: 'fallback',
      registryUrl: this.registryUrl,
      items: [...FALLBACK_ACP_REGISTRY_ITEMS],
    };
  }

  /** 手动触发只读同步官方 ACP Registry；失败时自动保留上次缓存或回退内置快照 */
  async syncNow(): Promise<AcpRegistryCacheState> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(this.registryUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const items = parseAcpRegistryPayload(json);
      if (!items.length) throw new Error('远端 Registry 未返回有效 Agent 条目');
      const next: AcpRegistryCacheState = {
        syncedAt: new Date().toISOString(),
        source: 'remote',
        registryUrl: this.registryUrl,
        items,
      };
      this.cached = next;
      this.saveToDisk(next);
      return { ...next, items: [...next.items] };
    } catch (error) {
      const base = this.getCached();
      return {
        ...base,
        lastError: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
