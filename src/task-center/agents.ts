/**
 * Agent 注册表 (Agent Registry)
 *
 * 根据阶段所需能力与所属项目挑选可执行的 Agent：
 * - 没有任何合格 Agent → 给出原因，阶段保持就绪并在看板上展示原因（不会降级为高权限执行）；
 * - 有合格 Agent 但并发都已占满 → 本轮跳过，等待空闲。
 */
import { isLocalCockpitProject, type AgentConfig, type AgentEngine, type ModelConnection, type ModelRoute, type ProjectConfig } from './config.js';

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
  permissionMode: 'auto',
  skills: [],
  maxConcurrency: 4,
}, {
  id: 'core-ci',
  role: 'CI 核对',
  capabilities: ['ci'],
  engine: 'core',
  provider: 'anthropic',
  model: '-',
  permissionMode: 'auto',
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
  permissionMode: 'auto',
  skills: [],
  maxConcurrency: 4,
}, {
  id: 'core-release',
  role: '发布门禁',
  capabilities: ['release'],
  engine: 'core',
  provider: 'anthropic',
  model: '-',
  permissionMode: 'auto',
  skills: [],
  // 等待发布运行期间只轮询，不占模型资源
  maxConcurrency: 4,
}];

export class AgentRegistry {
  private readonly getAgents: () => readonly AgentConfig[];
  private readonly getProjects: () => readonly ProjectConfig[];
  private readonly staticProjectsMap?: Map<string, ProjectConfig>;
  private readonly connections: Map<string, ModelConnection>;

  constructor(
    agents: readonly AgentConfig[] | (() => readonly AgentConfig[]),
    projects: readonly ProjectConfig[] | (() => readonly ProjectConfig[]),
    connections: readonly ModelConnection[] = [],
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly nativeCliAuth = false,
  ) {
    if (typeof agents === 'function') {
      this.getAgents = agents;
    } else {
      const snapshot = [...agents];
      this.getAgents = () => snapshot;
    }
    if (typeof projects === 'function') {
      this.getProjects = projects;
    } else {
      const snapshot = [...projects];
      this.staticProjectsMap = new Map(snapshot.map(project => [project.id, project]));
      this.getProjects = () => snapshot;
    }
    this.connections = new Map(connections.map(connection => [connection.id, connection]));
  }

  private projectById(projectId: string): ProjectConfig | undefined {
    if (this.staticProjectsMap) return this.staticProjectsMap.get(projectId);
    return this.getProjects().find(project => project.id === projectId);
  }

  /** 是否只有 ≤1 个静态本机项目（兼容历史单项目配置中残留的 agent.projects 白名单） */
  private isSingleStaticLocalSetup(): boolean {
    const staticLocal = this.getProjects().filter(project => isLocalCockpitProject(project) && project.origin !== 'cockpit');
    return staticLocal.length <= 1;
  }

  /** 已配置 Agent 声明的全部能力，按配置顺序去重；不含核心内置步骤 */
  capabilities(): string[] {
    return [...new Set(this.getAgents().flatMap(agent => agent.capabilities))];
  }

  get(agentId: string): AgentConfig | undefined {
    return this.getAgents().find(agent => agent.id === agentId) ?? BUILTIN_AGENTS.find(agent => agent.id === agentId);
  }

  /** 独立连接的快照只包含环境变量名，不包含凭证值。 */
  connectionFor(agent: AgentConfig): ModelRoute | undefined {
    if (this.nativeCliAuth && agent.engine !== 'direct' && agent.engine !== 'core') return undefined;
    const connection = agent.connectionId ? this.connections.get(agent.connectionId) : undefined;
    if (!connection) return undefined;
    const { id, provider, models: _models, name: _name, enabled, enabledModels, ...upstream } = connection;
    const allowedModels = enabledModels === undefined && enabled !== false ? undefined : enabled !== false
      ? [agent.model, ...(agent.smallModel ? [agent.smallModel] : [])].filter(model => enabledModels?.includes(model)) : [];
    return { connectionId: id, provider, upstream: { ...upstream, headers: { ...upstream.headers } },
      ...(allowedModels === undefined ? {} : { allowedModels }) };
  }

  /** 旧项目级用法仍由代理检查，不引入新的 Key 前置条件。费用与单价不影响能否执行（D21） */
  connectionUnavailable(agent: AgentConfig): string | undefined {
    if (this.nativeCliAuth && agent.engine !== 'direct' && agent.engine !== 'core') return undefined;
    if (!agent.connectionId) return undefined;
    const connection = this.connections.get(agent.connectionId);
    if (!connection) return `Agent ${agent.id} 的连接 ${agent.connectionId} 未配置`;
    if (connection.provider !== agent.provider) return `Agent ${agent.id} 的连接 ${connection.id} 厂商不匹配`;
    if (connection.enabled === false) return `Agent ${agent.id} 的供应商已停用`;
    if (connection.enabledModels !== undefined) for (const model of [agent.model, ...(agent.smallModel ? [agent.smallModel] : [])]) {
      if (!connection.enabledModels.includes(model)) return `Agent ${agent.id} 的模型 ${model} 未启用`;
    }
    if (!this.env[connection.apiKeyEnv]) return `Agent ${agent.id} 的连接 ${connection.id} 缺少环境变量 ${connection.apiKeyEnv}`;
    return undefined;
  }

  /**
   * 某项目里能执行某能力的全部 Agent。
   * - 驾驶舱本机模式（nativeCliAuth）下，热添加的本地项目（origin: 'cockpit'）与单静态项目历史配置自动向三家本机 CLI 引擎全局开放（LP-01）；
   * - Agent 未显式列出项目时，独立连接可用于所有项目；旧配置仅参与配置了其厂商上游的项目。
   */
  eligible(capability: string, projectId: string): AgentConfig[] {
    const project = this.projectById(projectId);
    if (!project) return [];
    const builtin = BUILTIN_AGENTS.filter(agent => agent.capabilities.includes(capability));
    if (builtin.length > 0) return [...builtin];
    const singleStaticLocal = this.nativeCliAuth ? this.isSingleStaticLocalSetup() : false;
    return this.getAgents().filter(agent => {
      if (!agent.capabilities.includes(capability)) return false;
      const isLocalCockpitEngine = agent.engine === 'claude-code' || agent.engine === 'codex' || agent.engine === 'agy';
      if (this.nativeCliAuth && isLocalCockpitEngine && isLocalCockpitProject(project) && (project.origin === 'cockpit' || singleStaticLocal)) {
        return true;
      }
      return agent.projects
        ? agent.projects.includes(projectId)
        : Boolean(agent.connectionId || project.models[agent.provider] || (this.nativeCliAuth && agent.engine !== 'direct'));
    });
  }

  /**
   * 挑一个有空闲并发的 Agent；多个都空闲时取当前负载最低的，负载相同按配置顺序。
   * @param running 每个 Agent 当前在执行的阶段数（agentId → 数量）
   * @param engineUnavailable 引擎当前不可用的原因（例如没有 Docker 时 CLI 引擎不可用）；可用时返回 undefined
   */
  pick(
    capability: string,
    projectId: string,
    running: ReadonlyMap<string, number>,
    engineUnavailable: (engine: AgentEngine) => string | undefined = () => undefined,
  ): AgentPick {
    const eligible = this.eligible(capability, projectId);
    if (eligible.length === 0) {
      return { kind: 'none', reason: `没有可执行「${capability}」的 Agent（项目 ${projectId}），请在配置中添加` };
    }
    const connected = eligible.filter(agent => !this.connectionUnavailable(agent));
    if (connected.length === 0) return { kind: 'none', reason: this.connectionUnavailable(eligible[0])! };
    const candidates = connected.filter(agent => !engineUnavailable(agent.engine));
    // 合格 Agent 的引擎全都不可用：不降级到别的执行方式，直接说明原因
    if (candidates.length === 0) return { kind: 'none', reason: engineUnavailable(connected[0].engine)! };
    const free = candidates.filter(agent => (running.get(agent.id) ?? 0) < agent.maxConcurrency);
    if (free.length === 0) return { kind: 'busy' };
    const load = (agent: AgentConfig) => (running.get(agent.id) ?? 0) / agent.maxConcurrency;
    const agent = free.reduce((best, candidate) => (load(candidate) < load(best) ? candidate : best));
    return { kind: 'picked', agent };
  }
}
