/** 桌面接入：配置保存为核心主机的受限覆盖文件，变更在核心重启后生效。 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod/v4';
import type { BillingChange, TaskStore } from './store.js';
import type { CodeHost, RepoRef } from './code-host.js';
import { ModelConnectionSchema, parseTaskCenterConfig, type ModelConnection, type TaskCenterConfig } from './config.js';
import { managedKeyEnv, mergeSetupOverlay, readSetupOverlay, setupRevision, writeSetupOverlay, type SetupOverlay } from './setup-overrides.js';

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(64);
const name = z.string().trim().min(1).max(200);
const operation = { mode: z.enum(['create', 'edit']), expectedId: id.optional() };
const money = z.number().positive().finite();
const price = z.object({ model: name, inputPerMTok: money, outputPerMTok: money,
  cacheReadPerMTok: z.number().nonnegative().optional(), cacheWritePerMTok: z.number().nonnegative().optional(),
  cacheWrite1hPerMTok: z.number().nonnegative().optional() }).strict();
export const SetupConnectionSchema = z.object({ id: id.optional(), name: name.optional(), provider: z.enum(['anthropic', 'openai']),
  baseUrl: z.string().url().nullable().optional(), auth: z.enum(['bearer', 'x-api-key']).nullable().optional(),
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(), headers: z.record(z.string(), z.string()).optional(),
  pricing: z.array(price).optional(), models: z.array(name).max(500).optional(), enabled: z.boolean().optional(),
  enabledModels: z.array(name).max(500).optional(), billing: z.enum(['metered', 'subscription']).optional() }).strict();
export const SetupKeySchema = z.string().min(1).max(8192).regex(/^[^\r\n]+$/);
export const ConnectionDraftSchema = z.object({ ...operation, revision: z.string().min(1), connection: SetupConnectionSchema,
  apiKey: SetupKeySchema.optional(), idempotencyKey: z.string().uuid().optional(), confirmImpact: z.boolean().optional() }).strict();
export type ConnectionDraft = z.infer<typeof ConnectionDraftSchema>;
export const SetupChangeSchema = z.discriminatedUnion('kind', [
  ConnectionDraftSchema.extend({ kind: z.literal('connection') }),
  z.object({ ...operation, revision: z.string().min(1), kind: z.literal('agent'), agent: z.object({ id, role: name, capabilities: z.array(name).min(1),
    engine: z.enum(['direct', 'claude-code', 'codex']), provider: z.enum(['anthropic', 'openai']), model: name,
    smallModel: name.nullable().optional(), connectionId: id.nullable().optional(), projects: z.array(id).nullable().optional(), maxConcurrency: z.number().int().min(1).max(100).optional() }).strict(), catalogSelection: z.boolean().optional() }).strict(),
  z.object({ ...operation, revision: z.string().min(1), kind: z.literal('project'), project: z.object({ id, name, workspaceDir: name,
    limitUsd: money, repositoryUrl: z.string().trim().max(512), baseBranch: name, issuesEnabled: z.boolean().optional(),
    subscriptionMetering: z.boolean().optional() }).strict(), confirmImpact: z.boolean().optional() }).strict(),
]).meta({ id: 'SetupChange' });
export type SetupChange = z.infer<typeof SetupChangeSchema>;

export class SetupError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** 只支持 GitHub；GitLab 不应当被误记为 GitHub 仓库。 */
export function parseRepository(value: string): RepoRef {
  let url: URL;
  try { url = new URL(value); } catch { throw new SetupError(400, '请填写完整的 GitHub 仓库地址，例如 https://github.com/owner/repo'); }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || url.search || url.hash) {
    throw new SetupError(400, '目前只支持 GitHub HTTPS 仓库地址；GitLab 接入尚未实现');
  }
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.pathname);
  if (!match || ['.', '..'].includes(match[1]) || ['.', '..'].includes(match[2])) throw new SetupError(400, '仓库地址应为 https://github.com/owner/repo');
  return { owner: match[1], repo: match[2] };
}

/** 任务和收录状态都绑定仓库身份，不能随项目编辑转移。 */
export function projectHasHistory(store: Pick<TaskStore, 'listWorkItems' | 'listCandidates' | 'intakeCursor' | 'getIntakeState'> & Partial<Pick<TaskStore,'listProjectDiscussion'>>, projectId: string): boolean {
  return (store.listProjectDiscussion?.(projectId).length ?? 0) > 0 || store.listWorkItems(projectId).length > 0 || store.listCandidates({ projectId }).length > 0
    || Boolean(store.intakeCursor(projectId) || store.getIntakeState(projectId));
}

export class SetupService {
  private readonly initialRevision: string;
  constructor(private readonly configPath: string, private readonly active: TaskCenterConfig, private readonly codeHost: CodeHost | string,
    private readonly env: NodeJS.ProcessEnv = process.env, startupRevision?: string, private readonly hasProjectHistory: (projectId: string) => boolean = () => true,
    /** 计费方式或项目订阅开关变更写入后的审计回调（D20） */
    private readonly onBillingChange?: (change: Omit<BillingChange, 'actor'>) => void) {
    this.initialRevision = startupRevision ?? this.current().revision;
  }

  private current(): { base: Record<string, unknown>; overlay: SetupOverlay; config: TaskCenterConfig; revision: string } {
    const base = JSON.parse(readFileSync(resolve(this.configPath), 'utf8')) as Record<string, unknown>;
    const initial = parseTaskCenterConfig(base, process.cwd());
    if (initial.dataDir !== this.active.dataDir) throw new SetupError(409, '核心数据目录已在文件中修改，请重启核心后再编辑接入配置');
    const overlay = readSetupOverlay(initial.dataDir);
    let config: TaskCenterConfig;
    try { config = parseTaskCenterConfig(mergeSetupOverlay(base, overlay), process.cwd()); }
    catch { throw new SetupError(409, '当前配置文件或桌面覆盖配置已无效，请先在核心主机修复后重试'); }
    return { base, overlay, config, revision: setupRevision(this.configPath, overlay) };
  }

  view() {
    const { config, overlay, revision } = this.current();
    return {
      revision, restartRequired: revision !== this.initialRevision, activeProjectIds: this.active.projects.map(project => project.id),
      connections: config.connections.map(connection => ({ ...connection,
        keyConfigured: Boolean(overlay.secrets[connection.apiKeyEnv] || this.env[connection.apiKeyEnv]),
        keySource: overlay.secrets[connection.apiKeyEnv] ? 'managed' : 'environment',
      })),
      agents: config.agents,
      projects: config.projects.map(project => ({ id: project.id, name: project.name, workspaceDir: project.workspaceDir,
        limitUsd: project.budget?.limitUsd ?? null, repository: project.repository ?? null, issuesEnabled: Boolean(project.issues),
        subscriptionMetering: project.subscriptionMetering })),
      pricing: config.pricing,
    };
  }

  /** 网络响应丢失后按创建请求标识查询结果；不返回密钥或原始请求。 */
  creationStatus(key: string): ReturnType<SetupService['view']> & { createdConnectionId?: string } {
    const { overlay } = this.current();
    const created = overlay.connectionCreations?.[key];
    return { ...this.view(), ...(created ? { createdConnectionId: created.id } : {}) };
  }

  /** 草稿只在本次管理请求中使用；不保存 Key、不改变运行中 Agent 配置。 */
  resolveConnectionDraft(input: ConnectionDraft): { connection: ModelConnection; apiKey: string } {
    const { config, overlay, revision } = this.current();
    if (revision !== input.revision) throw new SetupError(409, '配置已变化，请刷新后重新检测');
    const old = config.connections.find(item => item.id === input.connection.id);
    if (input.mode === 'edit' && (!old || input.expectedId !== old.id)) throw new SetupError(409, '编辑对象已变化，请刷新后重试');
    if (input.mode === 'create' && (old || input.expectedId)) throw new SetupError(409, '该连接 ID 已存在，请更换 ID 或编辑已有连接');
    const apiKeyEnv = input.connection.apiKeyEnv ?? old?.apiKeyEnv ?? 'SETUP_PROBE_KEY';
    const candidate = { ...(input.mode === 'edit' ? old : {}), ...input.connection, id: input.connection.id ?? 'draft', apiKeyEnv };
    if (candidate.baseUrl === null) delete candidate.baseUrl;
    if (candidate.auth === null) delete candidate.auth;
    const parsed = ModelConnectionSchema.safeParse(candidate);
    if (!parsed.success) {
      const fields = new Set(parsed.error.issues.map(issue => issue.path[0]));
      const messages = [fields.has('baseUrl') ? '连接地址须为不含凭证、查询参数或片段的 HTTP(S) 地址' : '',
        fields.has('headers') ? '请求头名称或值无效，且不能包含凭证类请求头' : '',
        fields.has('pricing') ? '单价格式无效，请检查模型和价格' : '',
        fields.has('models') || fields.has('enabledModels') ? '模型目录格式无效，请检查模型 ID 和数量' : ''].filter(Boolean);
      throw new SetupError(400, messages.join('；') || '连接配置格式无效，请检查输入');
    }
    if (!input.apiKey && !input.connection.apiKeyEnv && old && (old.provider !== parsed.data.provider || (old.baseUrl ?? '') !== (parsed.data.baseUrl ?? '')))
      throw new SetupError(400, '厂商或地址已变更，请重新填写 Key 或显式引用环境变量后检测');
    const apiKey = input.apiKey ?? overlay.secrets[apiKeyEnv] ?? this.env[apiKeyEnv];
    if (!apiKey) throw new SetupError(400, '请填写 API Key，或确认核心环境变量已设置');
    if (!SetupKeySchema.safeParse(apiKey).success) throw new SetupError(400, 'Key 格式无效，请检查核心环境变量或输入');
    return { connection: parsed.data, apiKey };
  }

  save(change: SetupChange): ReturnType<SetupService['view']> & { createdConnectionId?: string } {
    const { base, overlay, config, revision } = this.current();
    if (change.kind === 'connection' && change.mode === 'create' && !change.connection.id) {
      if (!change.idempotencyKey) throw new SetupError(400, '新建供应商需要创建请求标识');
      if (!change.connection.name) throw new SetupError(400, '请填写供应商名称');
      const request = JSON.stringify({ revision: change.revision, connection: change.connection });
      const prior = overlay.connectionCreations?.[change.idempotencyKey];
      if (prior) {
        const saved = config.connections.find(connection => connection.id === prior.id);
        if (prior.request !== request || prior.usedApiKey !== Boolean(change.apiKey) || !saved ||
          (change.apiKey !== undefined && overlay.secrets[saved.apiKeyEnv] !== change.apiKey))
          throw new SetupError(409, '创建请求标识已用于其他内容，请重新创建');
        return { ...this.view(), createdConnectionId: prior.id };
      }
    }
    if (revision !== change.revision) throw new SetupError(409, '配置已在别处修改，请刷新后重试');
    const item = change.kind === 'connection' ? change.connection : change.kind === 'agent' ? change.agent : change.project;
    const items = change.kind === 'connection' ? config.connections : change.kind === 'agent' ? config.agents : config.projects;
    const existing = items.some(entry => entry.id === item.id);
    if (change.mode === 'create' && (existing || change.expectedId !== undefined)) throw new SetupError(409, '该 ID 已存在，请更换 ID 或编辑已有配置');
    if (change.mode === 'edit' && (!change.expectedId || change.expectedId !== item.id)) throw new SetupError(400, '编辑时不能更改 ID');
    if (change.mode === 'edit' && !existing) throw new SetupError(404, '要编辑的配置不存在，请刷新后重试');
    const next: SetupOverlay = structuredClone(overlay);
    let createdConnectionId: string | undefined;
    /** 本次保存涉及的计费变更；写入成功后记审计事件 */
    let billingChange: Omit<BillingChange, 'actor'> | undefined;
    if (change.kind === 'connection') {
      const connectionId = change.connection.id ?? `provider-${randomUUID()}`;
      if (change.mode === 'create') createdConnectionId = connectionId;
      const old = config.connections.find(connection => connection.id === connectionId);
      if (old && (change.connection.enabled !== undefined || change.connection.enabledModels !== undefined)) {
        const models = change.connection.enabledModels ?? old.enabledModels;
        const enabled = change.connection.enabled ?? old.enabled;
        const affected = config.agents.filter(agent => agent.connectionId === old.id &&
          [agent.model, agent.smallModel].some(model => model && old.enabled && (old.enabledModels === undefined || old.enabledModels.includes(model)) &&
            (!enabled || (models !== undefined && !models.includes(model)))));
        if (affected.length && !change.confirmImpact) throw new SetupError(409, `此更改将影响 Agent：${affected.map(agent => agent.role).join('、')}；请确认后保存`);
      }
      if (change.connection.billing !== undefined && change.connection.billing !== (old?.billing ?? null)) {
        const agents = config.agents.filter(agent => old && agent.connectionId === old.id);
        const projects = config.projects.filter(project => agents.some(agent => !agent.projects || agent.projects.includes(project.id)));
        billingChange = { scope: 'connection', id: connectionId, from: old?.billing ?? null, to: change.connection.billing,
          affectedAgents: agents.map(agent => agent.id), affectedProjects: projects.map(project => project.id) };
        if (old && !change.confirmImpact) throw new SetupError(409, `更改计费方式将在重启核心后影响${agents.length ? ` Agent：${agents.map(agent => agent.role).join('、')}；项目：${projects.map(project => project.name).join('、') || '无'}` : '新尝试（当前没有 Agent 引用）'}；${change.connection.billing === 'subscription' ? '订阅调用不计入美元预算，只能在允许订阅计量的项目执行' : '按量调用须有单价并受美元预算约束'}。请确认后保存`);
      }
      if (old && Object.values(overlay.connectionCreations ?? {}).some(created => created.id === old.id) && !change.apiKey && !change.connection.apiKeyEnv &&
        (old.provider !== change.connection.provider || (change.connection.baseUrl !== undefined && (old.baseUrl ?? '') !== (change.connection.baseUrl ?? ''))))
        throw new SetupError(400, '接口类型或地址已变更，请重新填写 Key 或显式引用环境变量');
      let apiKeyEnv = change.connection.apiKeyEnv ?? old?.apiKeyEnv;
      if (change.apiKey) {
        apiKeyEnv = managedKeyEnv(connectionId);
        const collision = config.connections.some(connection => connection.id !== connectionId && connection.apiKeyEnv === apiKeyEnv)
          || config.projects.some(project => Object.values(project.models).some(upstream => upstream?.apiKeyEnv === apiKeyEnv))
          || Boolean(this.env[apiKeyEnv] && !overlay.secrets[apiKeyEnv]);
        if (collision) throw new SetupError(409, '自动生成的密钥变量名已被其他配置使用，请使用已有环境变量名');
        next.secrets[apiKeyEnv] = change.apiKey;
      }
      if (!apiKeyEnv) throw new SetupError(400, '请填写 API Key 或核心主机上的环境变量名');
      const previousManaged = old?.apiKeyEnv && overlay.secrets[old.apiKeyEnv] !== undefined ? old.apiKeyEnv : undefined;
      if (previousManaged && previousManaged !== apiKeyEnv) {
        const shared = config.connections.some(connection => connection.id !== old?.id && connection.apiKeyEnv === previousManaged)
          || config.projects.some(project => Object.values(project.models).some(upstream => upstream?.apiKeyEnv === previousManaged));
        if (!shared) delete next.secrets[previousManaged];
      }
      const entry = { ...old, ...change.connection, id: connectionId, apiKeyEnv,
        ...(change.connection.enabledModels ? { enabledModels: [...new Set(change.connection.enabledModels)] }
          : change.mode === 'create' && !change.connection.id ? { enabledModels: [] } : {}) };
      next.connections = next.connections.filter(item => item.id !== entry.id);
      next.connections.push(entry);
      if (change.mode === 'create' && !change.connection.id && change.idempotencyKey) {
        next.connectionCreations ??= {};
        next.connectionCreations[change.idempotencyKey] = { id: connectionId,
          request: JSON.stringify({ revision: change.revision, connection: change.connection }), usedApiKey: Boolean(change.apiKey) };
      }
    } else if (change.kind === 'agent') {
      const old = config.agents.find(agent => agent.id === change.agent.id);
      const connection = config.connections.find(item => item.id === change.agent.connectionId);
      if (change.catalogSelection && connection && connection.enabledModels === undefined &&
        (old?.connectionId !== connection.id || old.model !== change.agent.model || (old.smallModel ?? null) !== (change.agent.smallModel ?? null)))
        throw new SetupError(400, '旧版连接需先升级为启用目录，才能新建或更改模型绑定');
      if (connection?.enabledModels !== undefined) {
        for (const [field, model] of [['model', change.agent.model], ['smallModel', change.agent.smallModel]] as const) {
          if (!model || (old?.connectionId === connection.id && old[field] === model)) continue;
          if (!connection.enabled || !connection.enabledModels.includes(model))
            throw new SetupError(400, `供应商未启用模型 ${model}，无法新建绑定`);
        }
      }
      const entry = { ...old, ...change.agent };
      next.agents = next.agents.filter(item => item.id !== entry.id);
      next.agents.push(entry);
    } else {
      const old = config.projects.find(project => project.id === change.project.id);
      const repo = change.project.repositoryUrl ? parseRepository(change.project.repositoryUrl) : undefined;
      const repoChanged = Boolean(old?.repository) !== Boolean(repo) || Boolean(old?.repository && repo &&
        (old.repository.owner.toLowerCase() !== repo.owner.toLowerCase() || old.repository.repo.toLowerCase() !== repo.repo.toLowerCase()));
      if (old && this.hasProjectHistory(old.id) && (resolve(change.project.workspaceDir) !== old.workspaceDir || repoChanged)) {
        throw new SetupError(409, '该项目已有任务或收录记录，或已有项目对话，不能更换其仓库或工作区；请添加新项目，保留原记录归属');
      }
      if (change.project.issuesEnabled && !repo) throw new SetupError(400, '启用 Issue 收录前请先配置 GitHub 仓库');
      next.disabledIssues ??= {};
      if (change.project.issuesEnabled === false && old?.issues) next.disabledIssues[old.id] = old.issues;
      const issues = change.project.issuesEnabled === undefined ? old?.issues ?? (overlay.projects.find(item => item.id === change.project.id)?.issues === null ? null : undefined)
        : change.project.issuesEnabled ? old?.issues ?? next.disabledIssues[change.project.id] ?? {} : null;
      if (change.project.issuesEnabled) delete next.disabledIssues[change.project.id];
      const allowSubscription = change.project.subscriptionMetering ?? old?.subscriptionMetering ?? false;
      if (allowSubscription !== (old?.subscriptionMetering ?? false)) {
        const subscribed = new Set(config.connections.filter(connection => connection.billing === 'subscription').map(connection => connection.id));
        const agents = config.agents.filter(agent => agent.connectionId && subscribed.has(agent.connectionId) && (!agent.projects || agent.projects.includes(change.project.id)));
        billingChange = { scope: 'project', id: change.project.id, from: old?.subscriptionMetering ?? false, to: allowSubscription,
          affectedAgents: agents.map(agent => agent.id), affectedProjects: [change.project.id] };
        if (!change.confirmImpact) throw new SetupError(409, `${allowSubscription ? '开启订阅计量后，订阅供应商的调用额度由中转 Key 的上限保证，本系统不限制调用次数，也不计入美元预算' : '关闭订阅计量后，订阅供应商在该项目的新尝试将被拒绝'}；${agents.length ? `受影响 Agent：${agents.map(agent => agent.role).join('、')}` : '当前没有引用订阅供应商的 Agent'}。重启核心后生效，请确认后保存`);
      }
      const entry = { ...old, id: change.project.id, name: change.project.name, workspaceDir: change.project.workspaceDir,
        subscriptionMetering: allowSubscription,
        budget: { ...old?.budget, limitUsd: change.project.limitUsd },
        repository: repo ? { ...old?.repository, ...repo, baseBranch: change.project.baseBranch } : null,
        ...(issues === undefined ? {} : { issues }) };
      next.projects = next.projects.filter(item => item.id !== entry.id);
      next.projects.push(entry);
    }
    next.revision = randomUUID();
    try { parseTaskCenterConfig(mergeSetupOverlay(base, next), process.cwd()); }
    catch (error) { throw new SetupError(400, (error as Error).message); }
    // 检查后再次核对源文件，避免覆盖等待表单期间的外部改动。
    if (this.current().revision !== revision) throw new SetupError(409, '配置已在别处修改，请刷新后重试');
    writeSetupOverlay(this.active.dataDir, next);
    if (billingChange) this.onBillingChange?.(billingChange);
    return { ...this.view(), ...(createdConnectionId ? { createdConnectionId } : {}) };
  }

  async checkRepository(url: string): Promise<{ ok: boolean; message: string }> {
    const repo = parseRepository(url);
    if (typeof this.codeHost === 'string') return { ok: false, message: this.codeHost };
    try { await this.codeHost.repositoryId(repo); return { ok: true, message: `GitHub App 可以访问 ${repo.owner}/${repo.repo}` }; }
    catch { return { ok: false, message: `无法确认 GitHub App 对 ${repo.owner}/${repo.repo} 的访问；请检查仓库地址和 App 安装权限` }; }
  }
}
