/**
 * Worker 容器内的 CLI 命令 (Worker Command)
 *
 * 与宿主机上飞书路径使用的适配器参数不同：Worker 是无人值守执行，
 * 不使用 --dangerously-skip-permissions / --yolo / --dangerously-bypass-approvals-and-sandbox，
 * 而是显式声明权限（Claude Code 的 dontAsk + 工具白名单、Codex 的沙箱模式、Gemini CLI 的非交互默认拒绝 + 镜像内的管理员策略白名单），
 * 执行边界由容器与核心代理共同保证。
 */
import { CONTROL_MOUNT } from './live-input.js';
import type { AgentConfig, TaskCenterConfig } from './config.js';
import type { ModelAccess } from './executor.js';
import { GATEWAY_EGRESS_PORT, GATEWAY_MODEL_PORT } from './gateway.js';

/** 容器内的提交身份：Worker 的提交与人的提交在历史里一眼可分 */
export const WORKER_GIT_IDENTITY = { name: 'Agent OS Worker', email: 'worker@agent-os.local' };

/** 追加在阶段提示词之后的 Worker 约定 */
export const WORKER_PROMPT_SUFFIX = [
  '',
  '工作约定：',
  '- 当前目录是该任务专属的 git worktree，只在这里修改文件；',
  '- 完成后用 git add 与 git commit 提交你的改动，提交说明写清楚改了什么；不要 push，也不要切换分支；',
  '- 网络只能访问项目白名单内的依赖源；需要访问其他域名或进行其他越界操作时，运行 agent-os-escalate "一句话说明" "详细原因" 申请，提交后本次执行会暂停，批准后任务会重新开始；',
  '- 最后用一两句话总结结果。',
].join('\n');

/**
 * Codex 提交的补充约定：Codex 的沙箱把 .git 设成只读，镜像的执行策略只放行纯 git 命令（docker/worker/codex/rules/agent-os.rules）。
 * 一条命令里夹带 npm test 等其他命令时整条留在沙箱里、提交失败（2026-11-15 真实验收里遇到），所以要求单独提交。
 */
export const CODEX_COMMIT_NOTE = '- 提交时单独运行一条只含 git 的命令（例如 git add -A && git commit -m "说明"），不要和 npm test 等其他命令连在同一条命令里：只有纯 git 命令才能写入仓库的 git 目录。';

/** 只读阶段（产品分析）的 Worker 约定：可以阅读与运行只读命令，但不修改、不提交 */
export const READ_ONLY_WORKER_PROMPT_SUFFIX = [
  '',
  '工作约定：',
  '- 当前目录是该任务专属的 git worktree，只用来阅读代码；不要修改文件，不要 git commit，也不要 push；',
  '- 网络只能访问项目白名单内的依赖源；需要访问其他域名时，运行 agent-os-escalate "一句话说明" "详细原因" 申请，提交后本次执行会暂停；',
  '- 按上面的输出约定给出最终结果。',
].join('\n');

/**
 * 开发模板测试阶段的 Worker 约定：检验研发已推送的提交，可以装依赖、构建、运行测试，但不改动仓库、不提交。
 * 结束后核心会核对工作区，改动过已跟踪文件或新增了提交的结论不作数（见 executor.ts 的 verificationChanges）。
 */
export const VERIFY_WORKER_PROMPT_SUFFIX = [
  '',
  '工作约定：',
  '- 当前目录是该任务专属的 git worktree，里面就是待检验的提交；只检验、不修改：不要改动、删除或新增仓库里的文件，不要 git commit，也不要 push；',
  '- 可以安装依赖（用不改动锁文件的方式，例如 npm ci、pnpm install --frozen-lockfile）、构建、运行测试、启动服务；临时脚本与测试数据写到 /tmp 下；',
  '- 发现问题不要自己修，在结论里写清楚现象、复现步骤与原因，由研发阶段修复；',
  '- 网络只能访问项目白名单内的依赖源；需要访问其他域名时，运行 agent-os-escalate "一句话说明" "详细原因" 申请，提交后本次执行会暂停；',
  '- 按上面的要求最后单独输出一行 TEST_RESULT 结论。',
].join('\n');

/** 把宿主机视角的代理地址（127.0.0.1:端口/路径）改写为容器经网关访问的地址（网关:固定端口/路径） */
export function viaGateway(url: string, gateway: string, port: number): string {
  const parsed = new URL(url);
  parsed.hostname = gateway;
  parsed.port = String(port);
  return parsed.toString().replace(/\/$/, '');
}

/**
 * 容器的环境变量：只有经网关的代理地址与本次尝试的临时令牌，没有任何真实 API Key 或 GitHub 凭证。
 * @param access 调度器签发的模型访问入口（地址为宿主机视角）
 * @param gateway 网关容器名
 */
export function workerEnv(access: ModelAccess, gateway: string): Record<string, string> {
  const anthropic = viaGateway(access.anthropicBaseUrl, gateway, GATEWAY_MODEL_PORT);
  const openai = viaGateway(access.openaiBaseUrl, gateway, GATEWAY_MODEL_PORT);
  /** 依赖代理：令牌放在代理 URL 的密码位，npm / pip / git / curl 都会带上 Proxy-Authorization */
  const egress = `http://agent-os:${access.token}@${gateway}:${GATEWAY_EGRESS_PORT}`;
  const noProxy = [gateway, 'localhost', '127.0.0.1', '::1'].join(',');
  return {
    HTTP_PROXY: egress,
    HTTPS_PROXY: egress,
    http_proxy: egress,
    https_proxy: egress,
    // 网关与容器自身回环地址直连；不会放开外网代理或宿主机访问
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    AGENT_OS_ESCALATION_URL: `http://${gateway}:${GATEWAY_EGRESS_PORT}/agent-os/escalations`,
    AGENT_OS_TOKEN: access.token,
    ANTHROPIC_BASE_URL: anthropic,
    ANTHROPIC_API_KEY: access.token,
    OPENAI_BASE_URL: openai,
    OPENAI_API_KEY: access.token,
    // Gemini CLI：设置了 GOOGLE_GEMINI_BASE_URL 后经代理调用，令牌以 x-goog-api-key 携带（见 docker/worker/gemini/settings.json）
    ...(access.googleBaseUrl ? { GOOGLE_GEMINI_BASE_URL: viaGateway(access.googleBaseUrl, gateway, GATEWAY_MODEL_PORT), GEMINI_API_KEY: access.token } : {}),
    GIT_AUTHOR_NAME: WORKER_GIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: WORKER_GIT_IDENTITY.email,
    GIT_COMMITTER_NAME: WORKER_GIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: WORKER_GIT_IDENTITY.email,
    // 宿主机挂载进来的目录属主与容器用户不同，git 默认会拒绝操作，这里显式信任
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
  };
}

/**
 * 构造容器内执行的命令。
 * @param prompt 完整提示词（已含角色说明与 Worker 约定）
 * @param openaiBaseUrl 容器视角的 OpenAI 代理地址，Codex 通过 -c 覆盖模型提供方指向它
 */
export function workerCommand(
  agent: AgentConfig,
  prompt: string,
  worker: TaskCenterConfig['worker'],
  openaiBaseUrl: string,
  live = false,
  /** 会话（PC-07 第五片）：新会话由核心预先指定 id；resume 时接着这个 id 的会话 */
  session?: { id: string; resume: boolean },
): string[] {
  if (agent.engine === 'claude-code' && live) {
    // 运行中输入（PC-07）：由 agent-os-relay 启动，stdin 改为 stream-json 输入；提示词作为第 1 条输入写进控制目录，
    // 人补充的消息并入当前一轮。其余参数与非交互时相同：dontAsk + 白名单，不跳过权限检查。
    // --permission-prompt-tool stdio 在 dontAsk 下不起作用（白名单外直接拒绝、不会来问）；接管时核心切到 default，
    // 白名单外的调用才经它交给核心审批（PC-07 第三片）
    return [
      'agent-os-relay', CONTROL_MOUNT, '--',
      'claude', '-p', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--verbose',
      '--model', agent.model,
      '--permission-mode', 'dontAsk',
      '--permission-prompt-tool', 'stdio',
      ...(session ? [session.resume ? '--resume' : '--session-id', session.id] : []),
      '--allowedTools', ...worker.claudeAllowedTools,
    ];
  }
  if (agent.engine === 'claude-code') {
    return [
      'claude', '-p', prompt,
      '--output-format', 'stream-json', '--verbose',
      '--model', agent.model,
      // dontAsk：不在白名单里的工具直接拒绝，而不是等待人工确认或跳过权限检查
      '--permission-mode', 'dontAsk',
      // 可变长参数放在最后，避免吞掉其他参数
      '--allowedTools', ...worker.claudeAllowedTools,
    ];
  }
  if (agent.engine === 'codex') {
    const provider = 'agent_os';
    const providerArgs = [
      '-c', `model_provider="${provider}"`,
      '-c', `model_providers.${provider}.name="Agent OS 模型代理"`,
      '-c', `model_providers.${provider}.base_url="${openaiBaseUrl}"`,
      '-c', `model_providers.${provider}.env_key="OPENAI_API_KEY"`,
      '-c', `model_providers.${provider}.wire_api="responses"`,
    ];
    if (live) {
      // 运行中输入（PC-07）：由 agent-os-relay 启动 app-server，核心经控制目录作为唯一的 JSON-RPC 客户端（见 codex-live.ts）。
      // 沙箱与审批策略由核心在 thread/start、turn/start 里给出：沙箱同非交互时，无人值守的轮 never，接管的人开的轮 on-request
      return [
        'agent-os-relay', CONTROL_MOUNT, '--',
        'codex', '--disable', 'plugins', 'app-server',
        '-c', 'sandbox_workspace_write.network_access=true',
        '-c', `model="${agent.model}"`,
        '-c', 'otel.metrics_exporter="none"',
        ...providerArgs,
      ];
    }
    return [
      // Worker 不使用插件；禁止 CLI 启动时同步插件目录触发无关外联和越界暂停。
      'codex', '--disable', 'plugins', 'exec', '--json', '--skip-git-repo-check',
      '--sandbox', worker.codexSandbox,
      // 工具命令须经依赖代理装依赖；容器只接内部网络、出站只经代理白名单，不扩大网络边界
      '-c', 'sandbox_workspace_write.network_access=true',
      '--model', agent.model,
      '-c', 'approval_policy="never"',
      // 关闭 Codex 每轮结束后向 ab.chatgpt.com 上报的 OTLP 指标，避免无关外联触发越界暂停；须放在 exec 之后才生效
      '-c', 'otel.metrics_exporter="none"',
      ...providerArgs,
      prompt,
    ];
  }
  if (agent.engine === 'gemini-cli') {
    return [
      // -p：非交互模式。没有被策略放行的工具一律拒绝（不会等待确认，也不使用 --yolo）；
      // 白名单与鉴权、关闭遥测和自动更新的设置都在镜像的 /etc/gemini-cli（系统级，仓库内的 .gemini 配置无法覆盖）
      'gemini', '-p', prompt,
      '--output-format', 'stream-json',
      '--model', agent.model,
      '--approval-mode', 'default',
      // 非交互模式要求目录受信任；信任后会读取仓库内的 .gemini 配置，但同名设置以系统级为准，执行边界仍由容器与代理保证
      '--skip-trust',
    ];
  }
  throw new Error(`引擎 ${agent.engine} 不在 Worker 中运行`);
}
