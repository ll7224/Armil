/**
 * Agent 注册表 (Agent Registry)
 *
 * 根据阶段所需能力与所属项目挑选可执行的 Agent：
 * - 没有任何合格 Agent → 给出原因，阶段保持就绪并在看板上展示原因（不会降级为高权限执行）；
 * - 有合格 Agent 但并发都已占满 → 本轮跳过，等待空闲。
 */
import type { AgentConfig, AgentEngine, ModelConnection, ModelPrice, ModelRoute, ProjectConfig } from './config.js';

/** 挑选结果 */
export type AgentPick =
  | { kind: 'picked'; agent: AgentConfig }
  /** 有合格 Agent，但都已达到各自的并发上限 */
  | { kind: 'busy' }
  /** 没有合格 Agent；reason 会写到阶段上供管理员查看 */
  | { kind: 'none'; reason: string };

/** 核心内置 Agent：执行 core 引擎的确定性步骤，不调用模型、不受配置影响 */
export const BUILTIN_AGENTS: readonly AgentConfig[] = [{
  id: 'core-delivery',
  role: '交付',
  capabilities: ['deliver'],
  engine: 'core',
  // 内置步骤不调用模型，厂商与模型字段只为满足类型
  provider: 'anthropic',
  model: '-',
  skills: [],
  maxConcurrency: 4,
}, {
  id: 'core-ci',
  role: 'CI 核对',
  capabilities: ['ci'],
  engine: 'core',
  provider: 'anthropic',
  model: '-',
  skills: [],
  // 轮询等待期间不占模型资源，允许较多并发
  maxConcurrency: 8,
}, {
  id: 'core-merge',
  role: '合并门禁',
  capabilities: ['merge'],
  engine: 'core',
  provider: 'anthropic',
  model: '-',
  skills: [],
  maxConcurrency: 4,
}, {
  id: 'core-release',
  role: '发布门禁',
  capabilities: ['release'],
  engine: 'core',
  provider: 'anthropic',
  model: '-',
  skills: [],
  // 等待发布运行期间只轮询，不占模型资源
  maxConcurrency: 4,
}];

export class AgentRegistry {
  private readonly agents: readonly AgentConfig[];
  private readonly projects: Map<string, ProjectConfig>;
  private readonly connections: Map<string, ModelConnection>;

  constructor(agents: readonly AgentConfig[], projects: readonly ProjectConfig[], connections: readonly ModelConnection[] = [], private readonly env: NodeJS.ProcessEnv = process.env, private readonly prices: readonly ModelPrice[] = []) {
    this.agents = agents;
    this.projects = new Map(projects.map(project => [project.id, project]));
    this.connections = new Map(connections.map(connection => [connection.id, connection]));
  }

  get(agentId: string): AgentConfig | undefined {
    return this.agents.find(agent => agent.id === agentId) ?? BUILTIN_AGENTS.find(agent => agent.id === agentId);
  }

  /** 独立连接的快照只包含环境变量名，不包含凭证值。 */
  connectionFor(agent: AgentConfig): ModelRoute | undefined {
    const connection = agent.connectionId ? this.connections.get(agent.connectionId) : undefined;
    if (!connection) return undefined;
    const { id, provider, pricing, models: _models, name: _name, enabled, enabledModels, billing, ...upstream } = connection;
    const allowedModels = enabledModels === undefined && enabled !== false ? undefined : enabled !== false
      ? [agent.model, ...(agent.smallModel ? [agent.smallModel] : [])].filter(model => enabledModels?.includes(model)) : [];
    const prices = allowedModels === undefined ? pricing.map(price => ({ ...price })) : allowedModels.flatMap(model => {
      const local = pricing.find(price => price.model === model);
      const global = this.prices.find(price => price.provider === provider && price.model === model);
      if (local) return [{ ...local }];
      if (!global) return [];
      const { provider: _provider, ...price } = global;
      return [price];
    });
    return { connectionId: id, provider, upstream: { ...upstream, headers: { ...upstream.headers } }, prices,
      ...(allowedModels === undefined ? {} : { pricesLocked: true }),
      ...(allowedModels === undefined ? {} : { allowedModels }),
      ...(billing === 'subscription' ? { billing } : {}) };
  }

  /** Agent 引用的供应商是否按订阅计费；订阅调用不受美元预算与按量封禁约束（D20） */
  isSubscription(agent: AgentConfig): boolean {
    return Boolean(agent.connectionId && this.connections.get(agent.connectionId)?.billing === 'subscription');
  }

  /** 项目级限制：订阅供应商只能在开启了订阅计量的项目中使用 */
  projectUnavailable(agent: AgentConfig, projectId: string): string | undefined {
    if (!this.isSubscription(agent) || this.projects.get(projectId)?.subscriptionMetering) return undefined;
    return `项目 ${projectId} 未允许订阅计量，Agent ${agent.id} 的供应商按订阅计费，不能在此项目执行`;
  }

  /** 旧项目级用法仍由代理检查，不引入新的 Key 前置条件。 */
  connectionUnavailable(agent: AgentConfig): string | undefined {
    if (!agent.connectionId) return undefined;
    const connection = this.connections.get(agent.connectionId);
    if (!connection) return `Agent ${agent.id} 的连接 ${agent.connectionId} 未配置`;
    if (connection.provider !== agent.provider) return `Agent ${agent.id} 的连接 ${connection.id} 厂商不匹配`;
    if (connection.enabled === false) return `Agent ${agent.id} 的供应商已停用`;
    if (connection.enabledModels !== undefined) for (const model of [agent.model, ...(agent.smallModel ? [agent.smallModel] : [])]) {
      if (!connection.enabledModels.includes(model)) return `Agent ${agent.id} 的模型 ${model} 未启用`;
      if (connection.billing !== 'subscription' && !connection.pricing.some(price => price.model === model) && !this.prices.some(price => price.provider === agent.provider && price.model === model))
        return `Agent ${agent.id} 的模型 ${model} 缺少单价，不能执行`;
    }
    if (!this.env[connection.apiKeyEnv]) return `Agent ${agent.id} 的连接 ${connection.id} 缺少环境变量 ${connection.apiKeyEnv}`;
    return undefined;
  }

  /**
   * 某项目里能执行某能力的全部 Agent。
   * Agent 未显式列出项目时，独立连接可用于所有项目；旧配置仅参与配置了其厂商上游的项目。
   */
  eligible(capability: string, projectId: string): AgentConfig[] {
    const project = this.projects.get(projectId);
    if (!project) return [];
    const builtin = BUILTIN_AGENTS.filter(agent => agent.capabilities.includes(capability));
    if (builtin.length > 0) return [...builtin];
    return this.agents.filter(agent =>
      agent.capabilities.includes(capability)
      && (agent.projects ? agent.projects.includes(projectId) : Boolean(agent.connectionId || project.models[agent.provider])),
    );
  }

  /**
   * 挑一个有空闲并发的 Agent；多个都空闲时取当前负载最低的，负载相同按配置顺序。
   * @param running 每个 Agent 当前在执行的阶段数（agentId → 数量）
   * @param engineUnavailable 引擎当前不可用的原因（例如没有 Docker 时 CLI 引擎不可用）；可用时返回 undefined
   * @param usable 优先条件（例如厂商未被封禁、预算未耗尽）：有满足的 Agent 时只在其中挑，即使它们都在忙也等待，
   *   不退而选会被模型代理拒绝的 Agent；都不满足时照常挑选，由模型代理给出拒绝原因
   */
  pick(
    capability: string,
    projectId: string,
    running: ReadonlyMap<string, number>,
    engineUnavailable: (engine: AgentEngine) => string | undefined = () => undefined,
    usable: (agent: AgentConfig) => boolean = () => true,
  ): AgentPick {
    const eligible = this.eligible(capability, projectId);
    if (eligible.length === 0) {
      return { kind: 'none', reason: `没有可执行「${capability}」的 Agent（项目 ${projectId}），请在配置中添加` };
    }
    const unavailable = (agent: AgentConfig) => this.connectionUnavailable(agent) ?? this.projectUnavailable(agent, projectId);
    const connected = eligible.filter(agent => !unavailable(agent));
    if (connected.length === 0) return { kind: 'none', reason: unavailable(eligible[0])! };
    const candidates = connected.filter(agent => !engineUnavailable(agent.engine));
    // 合格 Agent 的引擎全都不可用：不降级到别的执行方式，直接说明原因
    if (candidates.length === 0) return { kind: 'none', reason: engineUnavailable(connected[0].engine)! };
    const preferred = candidates.filter(usable);
    const pool = preferred.length > 0 ? preferred : candidates;
    const free = pool.filter(agent => (running.get(agent.id) ?? 0) < agent.maxConcurrency);
    if (free.length === 0) return { kind: 'busy' };
    const load = (agent: AgentConfig) => (running.get(agent.id) ?? 0) / agent.maxConcurrency;
    const agent = free.reduce((best, candidate) => (load(candidate) < load(best) ? candidate : best));
    return { kind: 'picked', agent };
  }
}
