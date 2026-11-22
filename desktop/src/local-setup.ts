/**
 * 本机 CLI 导入与按角色推荐（纯函数）：把检测结果与接入配置变成表单草稿。
 *
 * 草稿只含非机密项（地址、鉴权方式、Key 的环境变量名、模型），Key 仍由管理员在表单里填写；
 * 导入的 Agent 照常在核心的 Worker 容器中经模型代理执行，不在本机直接调用 CLI。
 */
import type { LocalCli, ModelProvider, SetupAgent, SetupSnapshot } from './types.js';
import { ENGINE_NAMES, ENGINE_PROVIDER, PROVIDER_ENGINE, PROVIDER_NAMES, type CliEngine } from './engines.js';

/** 即将失去可用资格的现有绑定；保留其历史与配置，不自动切换。 */
/**
 * 账号登录（订阅）不用于无人值守执行（D25）：订阅令牌进容器会暴露个人账号，由核心代为转发又触及厂商对第三方产品的限制；
 * Worker 只用 API Key 或中转 Key，账号登录留给本机交互使用。
 */
export const LOGIN_NOTE = '本机使用账号登录；账号登录（订阅）不用于无人值守执行，Worker 只经模型代理使用 API Key 或中转 Key。请为连接填写 Key，本机 CLI 仍可照常用账号交互。';

export function affectedAgents(data: SetupSnapshot, id: string, enabled: boolean, models?: string[]): SetupAgent[] {
  const old = data.connections.find(connection => connection.id === id);
  if (!old || old.enabled === false) return [];
  return data.agents.filter(agent => agent.connectionId === id && [agent.model, agent.smallModel].some(model =>
    model && (old.enabledModels === undefined || old.enabledModels.includes(model)) && (!enabled || (models !== undefined && !models.includes(model)))));
}

/** 切换供应商时保留原值并提示失效，避免悄悄把小模型改成主模型。 */
export function smallModelChoice(previous: string, models: string[]): { models: string[]; unavailable: boolean } {
  const unavailable = Boolean(previous && !models.includes(previous));
  return { models: unavailable ? [...models, previous] : [...models], unavailable };
}

export type AgentEngineChoice = SetupAgent['engine'];

/** 连接表单的预填值 */
export interface ConnectionDraft {
  id: string;
  provider: ModelProvider;
  baseUrl?: string;
  auth?: 'bearer' | 'x-api-key';
  apiKeyEnv?: string;
}

/** Agent 表单的预填值 */
export interface AgentDraft {
  id: string;
  role: string;
  capabilities: string[];
  engine: AgentEngineChoice;
  provider: ModelProvider;
  model: string;
  smallModel?: string;
  connectionId?: string;
  permissionMode?: import('./types.js').PermissionMode;
}

/** 打开表单时带上的草稿：连接保存后可接着用 agent 草稿添加 Agent */
export interface SetupDraft {
  connection?: ConnectionDraft;
  agent?: AgentDraft;
  /** 需要管理员注意的事项，显示在表单顶部 */
  notes: string[];
}

/** 某个本机 CLI 的导入建议 */
export interface LocalImport {
  engine: CliEngine;
  /** 列表里展示的一行摘要 */
  summary: string;
  /** 不能导入的原因；有值时不提供导入 */
  blocker?: string;
  draft?: SetupDraft;
}

/** Claude Code 的模型别名不是具体模型 ID，价格表里查不到 */
const CLAUDE_ALIASES = new Set(['default', 'opus', 'sonnet', 'haiku', 'opusplan', 'best']);

/** Gemini CLI 的模型别名（自动路由或按档位挑选），不是具体模型 ID */
const GEMINI_ALIASES = new Set(['auto', 'pro', 'flash', 'flash-lite', 'auto-gemini-2.5', 'auto-gemini-3']);

/** 导入时生成的连接 ID 前缀 */
const IMPORT_ID: Record<CliEngine, string> = { 'claude-code': 'local-claude', codex: 'local-codex', 'gemini-cli': 'local-gemini', agy: 'local-agy' };

/** 在已有 ID 之外取一个不冲突的 ID：base、base-2、base-3… */
export function uniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** 官方价格表里某厂商的模型 ID；只用于折算费用与推荐，不限制能否执行（D21） */
export function pricedModels(data: SetupSnapshot, provider: ModelProvider): string[] {
  return [...new Set(data.pricing.filter(price => price.provider === provider).map(price => price.model))];
}

const sameUrl = (a: string | undefined, b: string | undefined) => (a ?? '').replace(/\/+$/, '') === (b ?? '').replace(/\/+$/, '');

/** 把检测结果整理成导入建议；没有配置文件时只能「按引擎配置」，返回 undefined */
export function localImport(cli: LocalCli, data: SetupSnapshot): LocalImport | undefined {
  const config = cli.config;
  if (!config) return undefined;
  const provider: ModelProvider = ENGINE_PROVIDER[cli.engine];
  const name = ENGINE_NAMES[cli.engine];
  const notes: string[] = [];

  if (config.skipped.includes('base-url-unsafe')) {
    return { engine: cli.engine, summary: `${name} · 上游地址不能安全导入`, blocker: '本机上游地址可能包含凭证；请手动添加不含凭证的连接地址。' };
  }
  if (cli.engine === 'codex' && config.wireApi && config.wireApi !== 'responses') {
    return { engine: cli.engine, summary: `${name} · 使用不支持的协议`, blocker: '本机 Codex 使用的协议不是 Responses；核心模型代理只支持 Responses 协议，不能导入。' };
  }

  // 凭证：只说明本机用了哪种，值不导入
  let auth: ConnectionDraft['auth'];
  let apiKeyEnv: string | undefined;
  switch (config.credential) {
    case 'auth-token': auth = 'bearer'; notes.push('本机配置了 ANTHROPIC_AUTH_TOKEN，其值不会导入；请在下面填写 Key，或引用核心主机上的环境变量。'); break;
    case 'api-key': auth = 'x-api-key'; notes.push('本机配置了 ANTHROPIC_API_KEY，其值不会导入；请在下面填写 Key，或引用核心主机上的环境变量。'); break;
    case 'key-helper': notes.push('本机用 apiKeyHelper 动态获取 Key，不会导入；请在下面填写 Key，或引用核心主机上的环境变量。'); break;
    case 'env-key':
      apiKeyEnv = config.apiKeyEnv ?? undefined;
      notes.push(`本机 ${name} 从环境变量 ${config.apiKeyEnv} 读取 Key，已预填这个变量名；核心主机上需要有同名变量，否则请直接填写 Key。`);
      break;
    case 'inline-token': notes.push('本机 Codex 在配置文件里直接写了令牌，不会导入；请在下面填写 Key。'); break;
    case 'login': notes.push(LOGIN_NOTE); break;
    default: notes.push(`配置里没有发现 Key，本机可能使用账号登录。${LOGIN_NOTE.replace('本机使用账号登录；', '')}`);
  }
  if (config.skipped.includes('base-url-unsafe')) notes.push('本机上游地址含用户名密码、查询参数或片段，可能带有凭证，没有导入；请手动填写不含凭证的地址。');
  if (config.skipped.includes('query-params')) notes.push('本机 Codex 的上游需要查询参数，核心连接不支持，没有导入；请确认中转不依赖查询参数。');
  if (config.skipped.includes('extra-headers')) notes.push('本机配置了额外请求头，可能带有凭证，没有导入；如中转需要非机密的路由头，请在「中转请求头」中手动填写。');
  if (config.baseUrl && /^https?:\/\/(localhost|127\.|\[::1\])/i.test(config.baseUrl)) {
    notes.push('上游是本机回环地址，只有核心与桌面在同一台机器上时才能连通；核心在其他机器上时请改成核心能访问的地址。');
  } else if (config.baseUrl) notes.push('第三方中转可以看到提示词和项目代码；用于私有仓库前请确认数据外流范围。');

  // 模型：别名或不在价格表中都要提醒，调用会被代理拒绝
  const priced = new Set(pricedModels(data, provider));
  const alias = config.model && ((cli.engine === 'claude-code' && (CLAUDE_ALIASES.has(config.model) || config.model.includes('[')))
    || (cli.engine === 'gemini-cli' && GEMINI_ALIASES.has(config.model)));
  const model = config.model && !alias ? config.model : undefined;
  if (config.model && !model) notes.push(`本机模型「${config.model}」是别名或带有上下文后缀（如 [1m]），请选择价格表中的具体模型 ID。`);
  for (const value of [model, cli.engine === 'claude-code' ? config.smallModel ?? undefined : undefined]) {
    if (value && !priced.has(value)) notes.push(`模型 ${value} 不在官方价格表中：可以执行，费用记为未知。`);
  }

  const baseUrl = config.baseUrl ?? undefined;
  const existing = data.connections.find(connection => connection.provider === provider && sameUrl(connection.baseUrl, baseUrl));
  if (existing) notes.push(`已有连接 ${existing.id} 使用相同的上游地址，也可以不导入、直接在 Agent 里引用它。`);

  const connectionId = uniqueId(IMPORT_ID[cli.engine], data.connections.map(connection => connection.id));
  return {
    engine: cli.engine,
    summary: `${name} · ${baseUrl ?? '官方地址'}${model ? ` · ${model}` : ''}`,
    draft: {
      connection: { id: connectionId, provider, ...(baseUrl ? { baseUrl } : {}), ...(auth ? { auth } : {}), ...(apiKeyEnv ? { apiKeyEnv } : {}) },
      agent: {
        id: uniqueId('coder', data.agents.map(agent => agent.id)), role: '程序员', capabilities: ['develop'],
        engine: cli.engine, provider, model: model ?? '',
        ...(cli.engine === 'claude-code' && config.smallModel ? { smallModel: config.smallModel } : {}),
        connectionId,
      },
      notes,
    },
  };
}

/** 角色模板：能力、执行引擎与模型档位（strong 用最强的，standard 用中档） */
const ROLES: Array<{ role: string; id: string; capabilities: string[]; engine: AgentEngineChoice; tier: 'strong' | 'standard'; why: string }> = [
  { role: '分类员', id: 'classifier', capabilities: ['classify', 'score'], engine: 'direct', tier: 'standard', why: '判断任务类型、给 Issue 评分；只由核心直连模型，不启动 CLI' },
  { role: '产品经理', id: 'pm', capabilities: ['product'], engine: 'claude-code', tier: 'strong', why: '把含糊需求整理成方案或澄清问题，需要阅读代码' },
  { role: '程序员', id: 'coder', capabilities: ['develop'], engine: 'claude-code', tier: 'strong', why: '实现需求并补充测试' },
  { role: '测试工程师', id: 'tester', capabilities: ['test', 'report'], engine: 'claude-code', tier: 'standard', why: '按提交独立验证并给出测试报告' },
];

/** 按「系列 + 版本号」挑价格表里最新的 Claude 模型；带日期的快照排在同版本别名之后 */
export function latestClaude(models: string[], family: 'opus' | 'sonnet' | 'haiku'): string | undefined {
  const parsed = models.flatMap(model => {
    const match = new RegExp(`^claude-${family}-(\\d+)(?:-(\\d{1,2}))?(?:-(\\d{8}))?$`).exec(model);
    return match ? [{ model, major: Number(match[1]), minor: Number(match[2] ?? 0), dated: Boolean(match[3]) }] : [];
  });
  parsed.sort((a, b) => b.major - a.major || b.minor - a.minor || Number(a.dated) - Number(b.dated));
  return parsed[0]?.model;
}

/** 某个角色的推荐 */
export interface RoleRecommendation {
  role: string;
  /** 尚无 Agent 承担、这条推荐要补上的能力 */
  capabilities: string[];
  why: string;
  draft: SetupDraft;
}

/** 为还没有 Agent 承担的能力推荐角色与「引擎 + 模型」；全都覆盖时返回空数组 */
export function recommendRoles(data: SetupSnapshot): RoleRecommendation[] {
  const covered = new Set(data.agents.flatMap(agent => agent.capabilities));
  const connection = data.connections.find(c => c.provider === 'anthropic' && c.keyConfigured);
  const anthropic = modelsForConnection(data, 'anthropic', connection?.id);
  const takenIds = data.agents.map(agent => agent.id);
  return ROLES.flatMap(template => {
    const missing = template.capabilities.filter(capability => !covered.has(capability));
    if (missing.length === 0) return [];
    const notes: string[] = [];
    const model = template.tier === 'strong'
      ? latestClaude(anthropic, 'opus') ?? latestClaude(anthropic, 'sonnet')
      : latestClaude(anthropic, 'sonnet') ?? latestClaude(anthropic, 'opus');
    if (!model) notes.push('官方价格表中没有 Claude 模型，请手动选择模型。');
    const smallModel = template.engine === 'claude-code' ? latestClaude(anthropic, 'haiku') : undefined;
    if (!connection) notes.push('还没有配好 Key 的 Anthropic 连接；可先添加连接，或沿用项目级上游。');
    if (template.engine !== 'direct') notes.push('Claude Code、Codex 与 Gemini CLI 已内置于核心的 Worker 镜像（pnpm center:worker-image），不需要安装到本机。');
    const id = uniqueId(template.id, takenIds);
    takenIds.push(id);
    return [{
      role: template.role, capabilities: missing, why: template.why,
      draft: {
        agent: { id, role: template.role, capabilities: missing, engine: template.engine, provider: 'anthropic', model: model ?? '',
          ...(smallModel ? { smallModel } : {}), ...(connection ? { connectionId: connection.id } : {}) },
        notes,
      },
    }];
  });
}

/** 只找到程序、没有可导入配置时：按该引擎预填一个程序员 */
export function engineDraft(engine: CliEngine, data: SetupSnapshot): SetupDraft {
  const provider: ModelProvider = ENGINE_PROVIDER[engine];
  const models = pricedModels(data, provider);
  const model = provider === 'anthropic' ? latestClaude(models, 'opus') ?? latestClaude(models, 'sonnet') : models[0];
  const connection = data.connections.find(c => c.provider === provider && c.keyConfigured);
  const notes = ['CLI 在核心的 Worker 容器中运行；请确认模型和连接。'];
  if (!model) notes.push(`价格表中没有 ${provider === 'anthropic' ? 'Claude' : PROVIDER_NAMES[provider]} 模型；请先补充价格，再选择模型。`);
  return {
    agent: { id: uniqueId('coder', data.agents.map(agent => agent.id)), role: '程序员', capabilities: ['develop'], engine, provider, model: model ?? '',
      ...(connection ? { connectionId: connection.id } : {}) },
    notes,
  };
}


/** 可选模型：启用目录优先，其次是旧版推荐目录，都没有时用官方价格表里的模型。 */
export function modelsForConnection(data: SetupSnapshot, provider: ModelProvider, connectionId?: string): string[] {
  const connection = data.connections.find(item => item.id === connectionId && item.provider === provider);
  if (connection?.enabledModels !== undefined) return connection.enabled === false ? [] : [...connection.enabledModels];
  if (connection?.models?.length) return [...new Set(connection.models)];
  return pricedModels(data, provider);
}

/** 手动连接创建后，以已保存的厂商和连接预填 Agent；优先选官方价格表中有单价的模型，便于折算费用。 */
export function agentDraftForConnection(data: SetupSnapshot, connectionId: string): SetupDraft {
  const connection = data.connections.find(item => item.id === connectionId);
  if (!connection) throw new Error('连接不存在，请刷新后重试');
  const models = modelsForConnection(data, connection.provider, connectionId);
  const priced = models.filter(model => data.pricing.some(p => p.provider === connection.provider && p.model === model));
  const model = connection.enabledModels !== undefined || connection.models?.length ? priced[0] ?? models[0]
    : connection.provider === 'anthropic' ? latestClaude(priced, 'opus') ?? latestClaude(priced, 'sonnet') ?? priced[0] : priced[0];
  return { agent: { id: uniqueId('coder', data.agents.map(a => a.id)), role: '程序员', capabilities: ['develop'],
    engine: PROVIDER_ENGINE[connection.provider], provider: connection.provider, model: model ?? '', connectionId },
    notes: model ? [priced.includes(model) ? '请选择该上游实际支持的模型；官方价格表中有单价只用于折算费用，不代表上游已验证。' : '模型不在官方价格表中：可以执行，费用记为未知。'] : ['供应商尚未开放模型，请先在供应商目录中启用。'] };
}

export const ROLE_PRESETS = [
  { id: 'coordinator', role: '研发协调员', capabilities: ['coordinate'] },
  { id: 'classifier', role: '分类员', capabilities: ['classify', 'score'] },
  { id: 'pm', role: '产品经理', capabilities: ['product'] },
  { id: 'coder', role: '程序员', capabilities: ['develop'] },
  { id: 'tester', role: '测试工程师', capabilities: ['test', 'report'] },
] as const;
