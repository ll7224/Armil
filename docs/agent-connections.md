# 给 Agent 配置模型连接

当分类员和程序员需要使用不同的 API Key 或中转时，在任务中心配置中分别建立连接，再让 Agent 引用连接。连接可以被多个 Agent 和项目复用；每次调用的费用仍计入发起任务或评分的项目预算。

例如，在现有 `config/task-center.json` 的顶层添加 `connections`，并给相关 Agent 加上 `connectionId`：

```json
{
  "connections": [
    {
      "id": "anthropic-official",
      "provider": "anthropic",
      "apiKeyEnv": "CLASSIFIER_MODEL_KEY"
    },
    {
      "id": "anthropic-relay",
      "provider": "anthropic",
      "baseUrl": "https://relay.example.com",
      "apiKeyEnv": "CODER_MODEL_KEY",
      "auth": "bearer",
      "headers": { "x-route": "coding" },
      "pricing": [
        { "model": "claude-opus-5-5", "inputPerMTok": 4, "outputPerMTok": 20 }
      ]
    }
  ],
  "agents": [
    {
      "id": "classifier", "role": "分类员", "capabilities": ["classify", "score"],
      "engine": "direct", "provider": "anthropic", "model": "claude-opus-5-5",
      "connectionId": "anthropic-official"
    },
    {
      "id": "coder", "role": "程序员", "capabilities": ["develop"],
      "engine": "claude-code", "provider": "anthropic", "model": "claude-opus-5-5",
      "connectionId": "anthropic-relay", "projects": ["sandbox-a"]
    }
  ]
}
```

这是需要合入现有配置的片段；项目、预算和其余 Agent 仍保留在原文件中。把 `CLASSIFIER_MODEL_KEY`、`CODER_MODEL_KEY` 的实际值写入被 Git 忽略的 `.env`，不要写入连接配置或 `headers`。配置生效需要重启核心；不要为生效而中断正在使用的核心，先确认当前任务状态。

## 连接规则

- `provider` 必须和 Agent 厂商一致。连接 ID 必须唯一；重复、引用不存在的连接、厂商不匹配或在连接中填写未知字段会在启动校验时报错。支持的厂商是 `anthropic` 和 `openai`。
- `baseUrl` 可省略以使用厂商官方地址；Anthropic 地址不带 `/v1`，OpenAI 地址带 `/v1`。地址不能包含用户名、密码、查询参数或片段。`auth` 可选 `x-api-key` 或 `bearer`，缺省按厂商协议。`headers` 只能放非机密固定路由头，不能覆盖鉴权、请求体或连接头。第三方中转可看到提示词和项目代码，使用私有仓库前请确认数据外流范围。
- `pricing` 是可选的连接级价格表，格式与全局价格表相同，但不填写 `provider`；单价单位为美元 / 百万 token。优先使用连接中同名模型的价格，未覆盖时使用全局 `pricing`。请按实际上游价格填写输入、输出和适用的缓存单价；`model` 与可选 `smallModel` 都必须能找到价格。
- Agent 未设置 `projects` 时，可在所有项目中使用自己的连接；设置后只参与列出的项目。连接缺少 Key 时，Agent 不参与新任务调度，界面显示缺少的环境变量；Issue 评分会选择其他可用评分 Agent，若没有则保留候选并显示原因。
- 不带 `connectionId` 的旧 Agent 仍使用项目 `models.<provider>`，参与项目的条件与以前相同。新连接缺失或厂商不匹配时不会退回项目 Key。
- 计量失败的厂商封禁仍按项目和厂商生效；在该项目中，同厂商的所有连接都会暂停，直到管理员确认并解除封禁。
- 核心重启后接回运行中的 Worker 时，继续使用该次尝试原来的连接地址、鉴权方式、环境变量名与单价；Key 值只从新核心的环境读取，不写入执行记录。旧版本执行记录继续使用原项目上游。

支持的是 API Key 和兼容对应厂商协议的中转。订阅账号登录用于无人值守时的计费与隔离方式仍待确定；不要把登录令牌填进连接。

## 检查配置

核心启动时会校验连接与 Agent 的引用。按需运行 `pnpm acceptance:preflight` 检查验收环境的 Key；只有主动添加 `--probe` 才会向各上游发最小模型请求，该请求直接调用上游、可能产生费用且不计入项目预算。

## 在桌面端配置

在偃师的「接入」中选择「添加模型连接」，填写厂商和 Key；保存后选择「继续添加 Agent」，选择角色与模型。桌面不需要安装 CLI。价格表没有所选模型时，在连接表单中填写模型的输入、输出单价以及上游适用的缓存单价（美元 / 百万 token）；缓存单价留空按输入价计算，可能低估实际费用。项目仍需配置预算。可以直接填写 API Key，或引用核心主机已有的环境变量。桌面填写的 Key 保存在核心数据目录的 `desktop-setup.json`，文件权限为 `0600`，不会在管理接口中回显；它只传给核心内的模型路由，不注入进程全局环境。请保护该数据目录及其备份。配置保存后需要在合适时间重启核心才生效，界面不会自动中断当前任务。

已有项目的任务或 Issue 收录记录绑定其仓库和工作区，有记录后不可改指向；请新建项目。关闭 Issue 收录会保留规则，重新开启时恢复。仓库访问检查是可选操作；开始交付前应确认 GitHub App 已安装并有访问权限。没有仓库的项目可以保存预算，但不能开启 Issue 收录。

### 导入本机 CLI 配置

「检测本机 CLI」查找桌面所在机器上的 `claude`、`codex` 程序，并读取它们的配置文件（`~/.claude/settings.json`、`~/.codex/config.toml`，可由 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 改位置）。点击检测后会读取完整配置文件，其中可能包含凭证；只将以下非机密项返回界面：

- Claude Code：`ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL`（或顶层 `model`）、`ANTHROPIC_DEFAULT_HAIKU_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL`；鉴权方式按配置了 `ANTHROPIC_AUTH_TOKEN`（Bearer）还是 `ANTHROPIC_API_KEY`（x-api-key）判断，只看有没有，不取值。
- Codex：`model`、`model_provider`（含 `profile` 覆盖）以及所选 provider 的 `base_url`、`env_key`（只是变量名）、`wire_api`。`auth.json` 只看是否存在，用来提示本机是账号登录。

Key、令牌和 `apiKeyHelper` 命令不会作为结果展示、保存或上传；Codex 登录文件内容不会读取。地址里含用户名密码、查询参数或片段的，以及额外请求头，都可能夹带凭证，整项不导入，表单里会说明。Codex 用 Chat Completions 协议（`wire_api = "chat"`）的不能导入，因为模型代理只支持 Responses 协议。

点「导入为连接」会打开预填好的连接表单，仍需填写 Key 或引用核心主机上的环境变量；保存后可以「继续添加 Agent」，用本机的模型预填一个程序员。导入的 Agent 照常在核心的 Worker 容器里经模型代理执行，检测结果也不能证明 Worker 镜像中的 CLI 已登录。模型是别名（如 `opus`）或不在价格表中时，表单会提醒补充。

### 按角色推荐

接入页会为还没有 Agent 承担的能力（classify、score、product、develop、test、report）推荐角色：分类员用核心直连，产品经理、程序员、测试工程师用 Claude Code。模型从价格表（含各连接单价）里按系列取最新版本：分类员与测试工程师用 Sonnet，产品经理与程序员用 Opus，Claude Code 的小模型用 Haiku；连接默认选一个已配好 Key 的 Anthropic 连接。推荐只是预填表单，保存前可以改。Claude Code 与 Codex 已内置于 Worker 镜像（`pnpm center:worker-image`），不需要装到本机。

GitLab 平台适配尚未实现，当前只支持 GitHub 仓库。账号登录能否用于无人值守仍待确定。
