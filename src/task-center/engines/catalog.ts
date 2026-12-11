/**
 * 开放式 Agent 目录（AgentCatalog，MA-01）。
 *
 * 职责：
 * - 统一合并 33 个内置声明式 Preset 与数据库持久化的自定义 / ACP Registry 引擎；
 * - 对外提供稳定的展示元数据、能力说明书（EngineCapabilities）、启动参数与安装指引；
 * - 安全解析环境变量模板（支持 `${env:NAME}` / `${NAME}` 从登录 Shell 惰性读取，绝不把密钥写进配置库）；
 * - 统一应用 T3 Code 风格的模型偏好（defaultModel / customModels / hiddenModels / modelOrder）。
 */
import {
  defaultAcpCapabilities,
  defaultPiRpcCapabilities,
  isValidEngineId,
  type AgentLaunchSpec,
  type EngineCapabilities,
  type EngineId,
  type EngineModelPreferences,
  type EngineProtocol,
  type StoredEngineSpec,
} from './types.js';
import { ALL_BUILTIN_AGENT_SPECS, getBuiltinAgentSpec } from './presets/index.js';

const ENV_TEMPLATE_REF_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,127})\}/g;

/**
 * 惰性解析环境变量模板中的 `${env:NAME}` 或 `${NAME}` 引用。
 * 仅在启动子进程前于内存中展开，绝不持久化展开后的密钥值。
 */
export function resolveEnvTemplate(
  template: Readonly<Record<string, string>> | undefined,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (!template) return {};
  const resolved: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(template)) {
    if (typeof rawValue !== 'string') continue;
    const expanded = rawValue.replace(ENV_TEMPLATE_REF_RE, (_match, varName: string) => hostEnv[varName] ?? '');
    if (expanded.length > 0 || !rawValue.includes('${')) {
      resolved[key] = expanded;
    }
  }
  return resolved;
}

/** 构造自定义或 Registry 引擎的完整运行时 AgentLaunchSpec */
export function buildCustomAgentSpec(input: {
  engine: EngineId;
  displayName: string;
  protocol: EngineProtocol;
  kind?: string;
  customCommand?: readonly string[];
  spec?: StoredEngineSpec;
  sortOrder?: number;
}): AgentLaunchSpec {
  const baseCaps: EngineCapabilities = input.protocol === 'pi-rpc'
    ? defaultPiRpcCapabilities()
    : defaultAcpCapabilities({
      ...(input.kind === 'custom-acp' || input.kind === 'custom' ? { nativeResume: 'none' } : {}),
    });
  const mergedCaps: EngineCapabilities = {
    ...baseCaps,
    ...(input.spec?.capabilities ?? {}),
    collaboration: {
      ...baseCaps.collaboration,
      ...(input.spec?.capabilities?.collaboration ?? {}),
    },
  };
  const binary = input.customCommand?.[0] ?? input.engine;
  const defaultArgs = input.spec?.defaultArgs ?? (input.customCommand && input.customCommand.length > 1 ? input.customCommand.slice(1) : []);
  const shortName = input.spec?.shortName?.trim() || input.displayName.slice(0, 16);
  const safeAgentSlug = input.engine.replace(/[^a-z0-9-]+/gi, '-').replace(/^-+|-+$/g, '') || 'custom';
  return {
    id: input.engine,
    source: input.kind === 'acp-registry' ? 'acp-registry' : 'custom',
    protocol: input.protocol,
    defaultAgentId: `local-${safeAgentSlug}`,
    defaultSortOrder: input.sortOrder ?? 900,
    meta: {
      displayName: input.displayName,
      shortName,
      vendor: input.spec?.vendor?.trim() || (input.kind === 'acp-registry' ? 'ACP Registry' : 'Custom'),
      category: input.spec?.category ?? 'custom',
      iconKey: input.spec?.iconKey?.trim() || (input.protocol === 'pi-rpc' ? 'omp' : 'custom'),
      docsUrl: input.spec?.docsUrl ?? 'https://agentclientprotocol.com',
      installHint: input.spec?.installHint ?? {
        command: input.customCommand?.join(' ') || binary,
        docsUrl: input.spec?.docsUrl ?? 'https://agentclientprotocol.com',
        note: '用户自定义本地命令，支持标准 ACP 或 Pi RPC 协议',
      },
      ...(input.spec?.authHint ? { authHint: input.spec.authHint } : {}),
    },
    detect: {
      binaries: [binary],
      versionArgs: ['--version'],
    },
    launch: {
      defaultArgs,
      ...(input.spec?.envTemplate ? { envTemplate: input.spec.envTemplate } : {}),
    },
    ...(input.spec?.quirks ? { quirks: input.spec.quirks } : {}),
    capabilities: mergedCaps,
  };
}

export interface ModelPreferenceOptionLike {
  value: string;
  label: string;
  source?: string;
}

/**
 * 将用户保存的 EngineModelPreferences 投影到探测出的模型目录（借鉴 T3 Code）：
 * - 追加用户声明的 customModels（去重，不覆盖已有探测项）
 * - 按 modelOrder 排序（未列出的保持原相对顺序）
 * - 过滤掉 hiddenModels（但永远保留 'default' 与当前置顶的 defaultModel）
 */
export function applyModelPreferences<T extends ModelPreferenceOptionLike>(
  options: readonly T[],
  prefs?: EngineModelPreferences,
  createCustom?: (modelId: string) => T,
): { options: T[]; defaultModel?: string } {
  if (!prefs) return { options: [...options] };
  const hidden = new Set((prefs.hiddenModels ?? []).map(m => m.trim()).filter(Boolean));
  const pinnedDefault = prefs.defaultModel?.trim() || undefined;
  const list: T[] = [...options];
  const seen = new Set(list.map(opt => opt.value));

  for (const rawCustom of prefs.customModels ?? []) {
    const id = rawCustom.trim();
    if (!id || id === 'default' || seen.has(id)) continue;
    seen.add(id);
    list.push(createCustom ? createCustom(id) : ({ value: id, label: id, source: 'config' } as T));
  }

  const orderIndex = new Map<string, number>();
  (prefs.modelOrder ?? []).forEach((id, idx) => {
    const clean = id.trim();
    if (clean && !orderIndex.has(clean)) orderIndex.set(clean, idx);
  });

  const filtered = list.filter(opt => {
    if (opt.value === 'default' || (pinnedDefault && opt.value === pinnedDefault)) return true;
    return !hidden.has(opt.value);
  });

  if (orderIndex.size > 0) {
    const head = filtered.filter(opt => opt.value === 'default');
    const rest = filtered.filter(opt => opt.value !== 'default').map((opt, idx) => ({ opt, idx }));
    rest.sort((a, b) => {
      const oa = orderIndex.get(a.opt.value);
      const ob = orderIndex.get(b.opt.value);
      if (oa !== undefined && ob !== undefined) return oa - ob;
      if (oa !== undefined) return -1;
      if (ob !== undefined) return 1;
      return a.idx - b.idx;
    });
    return {
      options: [...head, ...rest.map(item => item.opt)],
      ...(pinnedDefault ? { defaultModel: pinnedDefault } : {}),
    };
  }

  return {
    options: filtered,
    ...(pinnedDefault ? { defaultModel: pinnedDefault } : {}),
  };
}

export interface CustomSpecProvider {
  listCustomSpecs(): readonly AgentLaunchSpec[];
  getCustomSpec(engine: EngineId): AgentLaunchSpec | undefined;
}

export class AgentCatalog {
  private readonly customProvider?: CustomSpecProvider;

  constructor(customProvider?: CustomSpecProvider) {
    this.customProvider = customProvider;
  }

  /** 返回合并后的完整 Spec 列表（内置 33 项 + 数据库自定义/Registry 项），按 defaultSortOrder 排序 */
  listAll(): AgentLaunchSpec[] {
    const map = new Map<EngineId, AgentLaunchSpec>();
    for (const spec of ALL_BUILTIN_AGENT_SPECS) map.set(spec.id, spec);
    for (const custom of this.customProvider?.listCustomSpecs() ?? []) {
      map.set(custom.id, custom);
    }
    return [...map.values()].sort(
      (a, b) => a.defaultSortOrder - b.defaultSortOrder || a.id.localeCompare(b.id),
    );
  }

  get(engine: string): AgentLaunchSpec | undefined {
    if (!isValidEngineId(engine)) return undefined;
    return this.customProvider?.getCustomSpec(engine) ?? getBuiltinAgentSpec(engine);
  }

  has(engine: string): boolean {
    return this.get(engine) !== undefined;
  }

  capabilitiesFor(engine: string): EngineCapabilities {
    return this.get(engine)?.capabilities ?? defaultAcpCapabilities();
  }

  protocolFor(engine: string): EngineProtocol {
    return this.get(engine)?.protocol ?? 'acp';
  }

  defaultCommandArgsFor(engine: string): readonly string[] {
    return this.get(engine)?.launch.defaultArgs ?? [];
  }

  /** 依据候选二进制路径拼接建议启动命令（处理 Magpie 特殊包装与各 Preset 默认参数） */
  suggestedCommandFor(engine: string, binaryPath: string, wrapper?: string): string[] {
    if (engine === 'agy' && wrapper === 'magpie') {
      return [binaryPath, 'agy', 'run', 'acp'];
    }
    const spec = this.get(engine);
    const args = spec?.launch.defaultArgs ?? [];
    return [binaryPath, ...args];
  }
}

/** 进程级默认只读内置目录实例（无自定义数据库扩展时使用） */
export const DEFAULT_AGENT_CATALOG = new AgentCatalog();
