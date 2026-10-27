/**
 * 验收：前置条件自检 (`pnpm acceptance:preflight`)
 *
 * 真实端到端验收开始前，逐项核对配置、凭证、Docker 与两个沙箱仓库是否就绪：
 * - A 仓库（带 release 配置）：手动开发任务走完 PR → 测试 → 人工合并 → 受控发布；
 * - B 仓库（带 issues 配置）：高分含糊、低分、非维护者三类 Issue。
 * 只读：会调用 GitHub 接口查询仓库与工作流，不写任何东西。凭证只报告「已设置 / 未设置」，不打印取值。
 * 默认不调用模型；加 --probe 时用配置里的上游与 .env 里的 Key，对每个项目的 Agent 用到的模型各发一个最小请求
 * （只要 1 个 token 左右的输出），核对鉴权、模型名与响应里的用量字段。这几次调用直连上游、不经代理，不计入项目预算。
 * 有 ✗ 时退出码为 1。
 */
import { AgentRegistry } from '../../src/task-center/agents.js';
import { githubCodeHostFromEnv } from '../../src/task-center/code-host.js';
import { DEFAULT_PROVIDER_BASE_URLS, MODEL_PROVIDERS, modelEnvironment, upstreamAuthHeaders, type ModelProvider, type ProjectUpstream } from '../../src/task-center/config.js';
import { DockerCli } from '../../src/task-center/docker.js';
import { upstreamUrl } from '../../src/task-center/model-proxy.js';
import { extractUsage } from '../../src/task-center/model-usage.js';
import { parseWorkflowTriggers } from '../../src/task-center/workflow-triggers.js';
import { configPath, loadConfig } from './shared.js';

/** 每次验收建议的单项目预算上限（美元） */
const SUGGESTED_BUDGET_USD = 5;

let failed = 0;
const ok = (message: string) => console.log(`✓ ${message}`);
const warn = (message: string) => console.log(`! ${message}`);
const fail = (message: string) => {
  failed++;
  console.log(`✗ ${message}`);
};

console.log(`配置文件：${configPath}`);
const config = await loadConfig().catch((error: Error) => {
  console.log(`✗ ${error.message}`);
  process.exit(1);
});
const modelEnv = modelEnvironment(config);
ok(`配置校验通过：${config.projects.length} 个项目，${config.agents.length} 个 Agent，价格表 ${config.pricing.length} 项`);

// 两个沙箱仓库
const projectA = config.projects.find(project => project.repository && project.release);
const projectB = config.projects.find(project => project.repository && project.issues && project !== projectA);
if (projectA) ok(`A 仓库：项目 ${projectA.id} → ${projectA.repository!.owner}/${projectA.repository!.repo}，发布工作流 ${projectA.release!.workflow}`);
else fail('没有同时配置 repository 与 release 的项目（A 仓库：全链路含受控发布）');
if (projectB) ok(`B 仓库：项目 ${projectB.id} → ${projectB.repository!.owner}/${projectB.repository!.repo}，可信标签 ${projectB.issues!.trustedLabels.join('、') || '（无）'}`);
else fail('没有另一个同时配置 repository 与 issues 的项目（B 仓库：Issue 收录、建议区与产品澄清）');

// 预算与模型凭证
if (config.budget.globalLimitUsd === undefined) warn('未配置全局预算上限 budget.globalLimitUsd');
for (const project of [projectA, projectB].filter(Boolean) as NonNullable<typeof projectA>[]) {
  const limit = project.budget?.limitUsd;
  if (limit === undefined) fail(`项目 ${project.id} 未配置预算，模型调用会全部被拒绝`);
  else if (limit > SUGGESTED_BUDGET_USD) warn(`项目 ${project.id} 预算 ${limit} 美元，高于建议的 ${SUGGESTED_BUDGET_USD} 美元`);
  else ok(`项目 ${project.id} 预算 ${limit} 美元`);
  for (const [provider, upstream] of Object.entries(project.models)) {
    if (!upstream) continue;
    // 若该厂商的 Agent 都显式使用独立连接，旧项目上游不再是本次验收的凭证前置条件。
    const matching = config.agents.filter(agent => agent.provider === provider && (!agent.projects || agent.projects.includes(project.id)));
    if (matching.length && matching.every(agent => agent.connectionId)) continue;
    if (modelEnv[upstream.apiKeyEnv]) ok(`项目 ${project.id} 的 ${provider} Key（${upstream.apiKeyEnv}）已设置${upstream.baseUrl ? `，上游 ${upstream.baseUrl}` : ''}`);
    else fail(`项目 ${project.id} 的 ${provider} Key 环境变量 ${upstream.apiKeyEnv} 未设置`);
  }
}
const acceptanceProjects = [projectA, projectB].filter(Boolean) as NonNullable<typeof projectA>[];
for (const connection of config.connections.filter(c => config.agents.some(agent => agent.connectionId === c.id
  && acceptanceProjects.some(project => !agent.projects || agent.projects.includes(project.id))))) {
  if (modelEnv[connection.apiKeyEnv]) ok(`Agent 连接 ${connection.id}（${connection.provider}）的 Key（${connection.apiKeyEnv}）已设置${connection.baseUrl ? `，上游 ${connection.baseUrl}` : ''}`);
  else fail(`Agent 连接 ${connection.id} 的 Key 环境变量 ${connection.apiKeyEnv} 未设置`);
}

// 每条路径需要的 Agent 能力（core 引擎的交付 / CI / 合并 / 发布由核心内置）
const agents = new AgentRegistry(config.agents, config.projects, config.connections, modelEnv);
const needs: Array<[typeof projectA, string[]]> = [[projectA, ['classify', 'develop', 'test']], [projectB, ['score', 'product']]];
for (const [project, capabilities] of needs) {
  if (!project) continue;
  for (const capability of capabilities) {
    const eligible = agents.eligible(capability, project.id);
    const available = eligible.filter(agent => !agents.connectionUnavailable(agent));
    if (available.length) ok(`项目 ${project.id} 的「${capability}」由 ${available.map(agent => agent.id).join('、')} 承担`);
    else if (eligible.length) fail(agents.connectionUnavailable(eligible[0])!);
    else fail(`项目 ${project.id} 没有能承担「${capability}」的 Agent`);
  }
}

// Docker Worker
if (config.executor !== 'docker') fail(`executor 为 ${config.executor}，真实验收需要 docker`);
else {
  const reason = await new DockerCli().unavailableReason(config.worker.image);
  if (reason) fail(reason);
  else ok(`Docker 可用，Worker 镜像 ${config.worker.image} 存在`);
}

// GitHub App 与仓库
const github = githubCodeHostFromEnv(config.github);
if ('unavailable' in github) fail(github.unavailable);
else {
  for (const project of [projectA, projectB].filter(Boolean) as NonNullable<typeof projectA>[]) {
    const repo = project.repository!;
    try {
      await github.host.repositoryId(repo);
      ok(`GitHub App 能访问 ${repo.owner}/${repo.repo}`);
    } catch (error) {
      fail(`GitHub App 访问 ${repo.owner}/${repo.repo} 失败（App 是否已安装到该仓库？）：${(error as Error).message}`);
      continue;
    }
    if (project === projectA) {
      const release = project.release!;
      const file = await github.host.getWorkflowFile(repo, `.github/workflows/${release.workflow}`, release.ref).catch(() => undefined);
      if (!file) fail(`A 仓库 ${release.ref} 上没有 .github/workflows/${release.workflow}`);
      else {
        const triggers = parseWorkflowTriggers(file.content);
        if (triggers.length === 1 && triggers[0] === 'workflow_dispatch') ok(`发布工作流只能手动触发（workflow_dispatch）`);
        else fail(`发布工作流的触发方式为 ${triggers.join('、') || '（解析不到）'}，只能是 workflow_dispatch`);
      }
    } else {
      const issues = await github.host.listIssuesUpdatedSince(repo).catch(() => []);
      const open = issues.filter(issue => issue.state === 'open');
      if (open.length >= 3) ok(`B 仓库有 ${open.length} 个打开的 Issue（应包含高分含糊、低分、非维护者三类）`);
      else warn(`B 仓库只有 ${open.length} 个打开的 Issue，请预置高分含糊、低分、非维护者三类`);
    }
  }
}

/**
 * 直连上游发一个最小请求。
 * @returns 失败原因；成功时返回用量说明
 */
async function probeModel(provider: ModelProvider, upstream: ProjectUpstream, apiKey: string, model: string): Promise<{ ok: boolean; detail: string }> {
  const anthropic = provider === 'anthropic';
  const url = upstreamUrl(upstream.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[provider], anthropic ? '/v1/messages' : '/responses', '');
  const body = anthropic
    ? { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
    : { model, max_output_tokens: 16, input: 'ping' };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(anthropic ? { 'anthropic-version': '2023-06-01' } : {}), ...upstreamAuthHeaders(provider, upstream, apiKey) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    let payload: Record<string, unknown> | undefined;
    try { payload = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
    if (!res.ok) {
      const error = payload?.error as { message?: string } | string | undefined;
      const message = typeof error === 'string' ? error : error?.message ?? text;
      return { ok: false, detail: `HTTP ${res.status}：${message.slice(0, 200)}` };
    }
    const usage = payload && extractUsage(provider, payload);
    if (!usage) return { ok: false, detail: '响应里没有用量字段，代理会判定「无法计量」并暂停该项目的调用' };
    return { ok: true, detail: `用量：输入 ${usage.inputTokens ?? 0}，输出 ${usage.outputTokens ?? 0}` };
  } catch (error) {
    return { ok: false, detail: `请求失败：${(error as Error).message}` };
  }
}

// 模型连通性（--probe）
if (process.argv.includes('--probe')) {
  for (const project of [projectA, projectB].filter(Boolean) as NonNullable<typeof projectA>[]) {
    for (const provider of MODEL_PROVIDERS) {
      const upstream = project.models[provider];
      const apiKey = upstream && modelEnv[upstream.apiKeyEnv];
      if (!upstream || !apiKey) continue;
      const models = new Set(config.agents
        .filter(agent => !agent.connectionId && agent.provider === provider && (!agent.projects || agent.projects.includes(project.id)))
        .map(agent => agent.model));
      for (const model of models) {
        const { ok: passed, detail } = await probeModel(provider, upstream, apiKey, model);
        (passed ? ok : fail)(`项目 ${project.id} 调用 ${provider}/${model}：${detail}`);
      }
    }
    for (const connection of config.connections) {
      const apiKey = modelEnv[connection.apiKeyEnv];
      if (!apiKey) continue;
      const models = new Set(config.agents
        .filter(agent => agent.connectionId === connection.id && (!agent.projects || agent.projects.includes(project.id)))
        .flatMap(agent => [agent.model, ...(agent.smallModel ? [agent.smallModel] : [])]));
      for (const model of models) {
        const { ok: passed, detail } = await probeModel(connection.provider, connection, apiKey, model);
        (passed ? ok : fail)(`项目 ${project.id} 经连接 ${connection.id} 调用 ${connection.provider}/${model}：${detail}`);
      }
    }
  }
} else {
  warn('未加 --probe：没有实际调用模型，鉴权、模型名与用量字段未核对');
}

// 飞书通知（可选）
const feishu = config.channels.feishu;
if (!feishu) warn('未配置 channels.feishu：验收中不会收到飞书通知');
else if (process.env[feishu.appIdEnv] && process.env[feishu.appSecretEnv]) ok(`飞书通知已配置，发到 ${feishu.receiveIdType} ${feishu.receiveId}`);
else warn(`飞书通知凭证 ${feishu.appIdEnv} / ${feishu.appSecretEnv} 未设置，核心会跳过通知`);

console.log(failed ? `\n${failed} 项未就绪` : '\n前置条件全部就绪，可以开始验收');
process.exit(failed ? 1 : 0);
