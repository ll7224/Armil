# 给 Agent 配置模型连接

当分类员和程序员需要使用不同的 API Key 或中转时，在任务中心配置中分别建立连接，再让 Agent 引用连接。连接可以被多个 Agent 和项目复用；每次调用的用量计入发起任务或评分的项目统计，只统计、不限额（架构 D21）。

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
      "headers": { "x-route": "coding" }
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

这是需要合入现有配置的片段；项目和其余 Agent 仍保留在原文件中。把 `CLASSIFIER_MODEL_KEY`、`CODER_MODEL_KEY` 的实际值写入被 Git 忽略的 `.env`，不要写入连接配置或 `headers`。配置生效需要重启核心；不要为生效而中断正在使用的核心，先确认当前任务状态。

## 连接规则

- `provider` 必须和 Agent 厂商一致。连接 ID 必须唯一；重复、引用不存在的连接、厂商不匹配或在连接中填写未知字段会在启动校验时报错。支持的厂商是 `anthropic`、`openai` 和 `google`（Gemini）。
- `baseUrl` 可省略以使用厂商官方地址；Anthropic 地址不带 `/v1`，OpenAI 地址带 `/v1`，Gemini 地址不带版本号（官方为 `https://generativelanguage.googleapis.com`）。地址不能包含用户名、密码、查询参数或片段。`auth` 可选 `x-api-key`、`bearer` 或 `x-goog-api-key`，缺省按厂商协议（Gemini 为 `x-goog-api-key`）。`headers` 只能放非机密固定路由头，不能覆盖鉴权、请求体或连接头。第三方中转可看到提示词和项目代码，使用私有仓库前请确认数据外流范围。
- 费用只按全局 `pricing`（厂商官方单价）折算，不按中转价换算；连接不再有自己的单价，旧配置里的连接 `pricing`、`billing` 读取时忽略。模型不在官方价格表中也能配置和执行，费用记为未知。
- `models` 是可选的已选模型 ID 数组（最多 500 个），供桌面添加 Agent 时推荐。它不是运行时白名单。
- `enabledModels` 是显式启用目录：空数组表示不开放模型；缺少字段表示继续使用旧版目录规则，不把旧 `models` 变成白名单。启用目录后的尝试只允许该 Agent 已选择的主模型和小模型。`enabled` 缺省为 true；停用或取消被引用模型后，绑定保留但新尝试受阻。
- Agent 未设置 `projects` 时，可在所有项目中使用自己的连接；设置后只参与列出的项目。连接缺少 Key 时，Agent 不参与新任务调度，界面显示缺少的环境变量；Issue 评分会选择其他可用评分 Agent，若没有则保留候选并显示原因。
- 不带 `connectionId` 的旧 Agent 仍使用项目 `models.<provider>`，参与项目的条件与以前相同。新连接缺失或厂商不匹配时不会退回项目 Key。
- 没有预算、预留或计量封禁：费用、单价与响应缺少用量都不会暂停调用。中转返回 429 且 CLI 自己重试后仍失败时，阶段转为待人处理，原因写「上游额度用尽或限流（429）」，不会自动重试；确认额度后可手动重试，或换一个 Agent。
- 在偃师接入页引用核心主机的环境变量名时，这个变量只能发往它在配置里已有的去向（厂商 + 地址相同）。项目上游或其他连接已在用、去向不同的 Key，以及 GitHub App 与飞书应用的变量，都不能借给新填的地址；需要时直接填写 Key，或在核心主机上另设一个变量。直接写配置文件不受这条限制。
- 核心重启后接回运行中的 Worker 时，继续使用该次尝试原来的连接地址、鉴权方式与环境变量名；Key 值只从新核心的环境读取，不写入执行记录。旧版本执行记录继续使用原项目上游。

支持的是 API Key 和兼容对应厂商协议的中转，包括按套餐收费的中转。订阅账号登录（OAuth 令牌）仍不支持，不要把登录令牌填进连接。

## Gemini CLI

`engine: "gemini-cli"` 的 Agent 在 Worker 容器里运行 Gemini CLI，只能搭配 `provider: "google"` 的模型；`direct` 引擎（分类、评分、讨论）暂不支持 Google。

```json
{ "id": "gemini-coder", "role": "程序员", "capabilities": ["develop"], "engine": "gemini-cli",
  "provider": "google", "model": "gemini-2.5-pro", "smallModel": "gemini-2.5-flash", "connectionId": "gemini-official" }
```

- Gemini CLI 经核心模型代理调用（`GOOGLE_GEMINI_BASE_URL` 指向代理，临时令牌放在 `GEMINI_API_KEY`），真实 Key 只在核心。
- Gemini CLI 会在后台用其他模型做循环检测、编辑纠错、上下文压缩等。镜像里的系统设置把这些内部任务固定为 Agent 的 `smallModel`（缺省为 `model`），上下文压缩固定为 `model`，不会请求未启用的模型；供应商启用目录时，记得把 `smallModel` 一起启用。
- 工具白名单写在镜像的管理员策略里：读、写、改文件，查找、搜索，运行命令；不放行 `web_fetch` 与 `google_web_search`，需要访问其他域名时由 Agent 申请越界。不使用 `--yolo`。
- 系统设置关闭了使用统计、遥测与自动更新，优先级高于仓库里的 `.gemini/settings.json`。Gemini CLI 在非交互模式下要求信任工作目录，Worker 用 `--skip-trust`，因此仍会读取仓库内 `.gemini` 下的其他配置（与 Claude Code 读取仓库内 `.claude` 配置相同）；执行边界由容器、内部网络与代理白名单保证。
- 镜像固定 Gemini CLI 版本（`docker/worker/Dockerfile` 的 `GEMINI_CLI_VERSION`）。升级后先跑 `tests/docker-worker.test.mjs`：它会在镜像里核对所有内置模型别名都被固定，有新别名时补进 `docker/worker/gemini/settings.json`。
- 本机检测会读取 `~/.gemini/settings.json` 的鉴权方式与模型名；用 API Key 时只预填变量名 `GEMINI_API_KEY`，账号登录不能用于无人值守执行。

## 用量统计与执行异常提醒

模型调用只统计、不限额（架构 D21）。每次调用记录 token、供应商、项目、阶段与尝试，费用按官方价格表折算；模型不在官方表中或响应缺少用量时费用记为未知，不记作 $0。桌面端分「累计用量（按官方价折算）」与「费用未知的调用」显示。

费用失控由中转 Key 自己的额度兜底。一个连接只有一个 Key；多个项目共用时，一个项目用完额度，其他项目也会收到 429。需要隔离时，在中转里为每个项目开单独的 Key，配成不同的连接，并用 Agent 的 `projects` 限定范围。

为发现卡住的执行（例如 Agent 反复调用模型），单个阶段的单次尝试按官方价超过 `alerts.attemptCostUsd`（默认 5 美元），或含有费用未知的调用且 token 合计超过 `alerts.attemptTokens`（默认 500 万）时，会发一次飞书通知并显示在任务时间线上。提醒不中止执行，每次尝试最多一次：

```json
{ "alerts": { "attemptCostUsd": 5, "attemptTokens": 5000000 } }
```

## 检查配置

核心启动时会校验连接与 Agent 的引用。按需运行 `pnpm acceptance:preflight` 检查验收环境的 Key；只有主动添加 `--probe` 才会向各上游发最小模型请求，该请求直接调用上游、可能产生费用且不记入用量账本。

## 在桌面端配置

在偃师的「供应商」中添加供应商，填写名称、接口类型、地址和 Key，获取或手填模型并选择要启用的模型，再保存。核心生成内部 ID；在「Agent」中按供应商与模型选择，多个 Agent 可以共享一个供应商。桌面不需要安装 CLI。官方价格表里没有的模型也能选，费用记为未知。可以直接填写 API Key，或引用核心主机已有的环境变量。桌面填写的 Key 保存在核心数据目录的 `desktop-setup.json`，文件权限为 `0600`，不会在管理接口中回显；它只传给核心内的模型路由，不注入进程全局环境。请保护该数据目录及其备份。配置保存后需要在合适时间重启核心才生效，界面不会自动中断当前任务。

如果保存时连接中断，先点「检查上次保存结果」。核心已完成创建时，表单转为编辑该供应商并保留当前输入；若核心没有记录且配置未变化，可用同一请求标识重试，避免重复创建。

项目的「核心主机上的仓库路径」可以留空：留空时核心用 GitHub App（GitLab 项目用项目访问令牌）把所填仓库克隆到数据目录的 `sources/<项目 ID>.git`，启动时和每次执行前拉取最新代码，研发分支从目标分支的最新提交切出；需要先配置 GitHub App 并安装到该仓库。填写路径则沿用核心主机上已有的本地仓库，只读取已提交的内容。仓库地址与路径不能都留空。

已有项目的任务、Issue 收录记录及项目对话绑定其仓库和工作区，有记录后不可改指向（本机路径与自动克隆互换也算）；请新建项目。关闭 Issue 收录会保留规则，重新开启时恢复。仓库访问检查是可选操作；开始交付前应确认 GitHub App 已安装并有访问权限。没有仓库的项目可以保存，但不能开启 Issue 收录。

### 检测连接、选模型并测试

填写接口类型、上游地址和 Key 后，不用先保存，就可以在「连接与模型」中检测地址或获取目录：

1. **检测连接**：由核心请求该厂商的模型列表接口，确认网络、地址和鉴权是否被接受。界面区分鉴权失败、限流、网络失败与接口不支持；不支持列表的中转仍可手填模型测试。
2. **获取模型列表**：搜索并勾选想用的模型，或手动添加模型 ID。这是读取供应商目录，不是下载模型；列表中出现也不代表模型可推理。目录最多读取 5 页、500 个模型，截断时会提示。选择随连接保存，完整供应商目录只保留在本次表单内。
3. **测试所选模型（可能计费）**：先保存新供应商，再打开它并选择费用归属项目，每批测试 1～10 个模型。核心顺序发送最小非流式请求，显示各模型是否通过、耗时、token 用量与按官方价折算的费用。通过表示文本协议和用量正常；流式、工具调用及 Worker 内 CLI 是否可用仍需各自验收。保存前的匿名草稿不能发起付费测试，以便账本记录稳定的供应商身份。

测试的用量计入所选项目的统计，费用按核心**当前生效**的官方价格表折算，不在表中的模型记为未知。刚保存但未重启生效的新项目不能用于测试。成功响应缺少用量时只标记为无法计量；请求超时、取消、断线或响应中断时，只记录已收到的用量，可能已经产生费用，实际账单以供应商为准。

修改连接、项目或模型选择会清除旧测试结果；修改在途请求的输入或离开表单会中止请求，已经发送的请求仍会记账。保存时会保留当前表单的结果，「继续添加 Agent」优先预填测试通过的已选模型；关闭表单后重新打开则需要重新测试。

诊断草稿与 Key 不会因检测而保存，也不读取本机 CLI 配置；Key 由核心解析并注入请求，不在结果中回显。只有点击「保存配置」才按前述方式保存连接。所有上游请求都不跟随重定向、不跳过 TLS 证书校验；地址需要改跳转目标时请直接填写最终 API 地址。

### 导入本机 CLI 配置

「检测本机 CLI」查找桌面所在机器上的 `claude`、`codex` 程序，并读取它们的配置文件（`~/.claude/settings.json`、`~/.codex/config.toml`，可由 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 改位置）。点击检测后会读取完整配置文件，其中可能包含凭证；只将以下非机密项返回界面：

- Claude Code：`ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL`（或顶层 `model`）、`ANTHROPIC_DEFAULT_HAIKU_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL`；鉴权方式按配置了 `ANTHROPIC_AUTH_TOKEN`（Bearer）还是 `ANTHROPIC_API_KEY`（x-api-key）判断，只看有没有，不取值。
- Codex：`model`、`model_provider`（含 `profile` 覆盖）以及所选 provider 的 `base_url`、`env_key`（只是变量名）、`wire_api`。`auth.json` 只看是否存在，用来提示本机是账号登录。

Key、令牌和 `apiKeyHelper` 命令不会作为结果展示、保存或上传；Codex 登录文件内容不会读取。地址里含用户名密码、查询参数或片段的，以及额外请求头，都可能夹带凭证，整项不导入，表单里会说明。Codex 用 Chat Completions 协议（`wire_api = "chat"`）的不能导入，因为模型代理只支持 Responses 协议。

点「导入为连接」会打开预填好的连接表单，仍需填写 Key 或引用核心主机上的环境变量；保存后可以「继续添加 Agent」，用本机的模型预填一个程序员。导入的 Agent 照常在核心的 Worker 容器里经模型代理执行，检测结果也不能证明 Worker 镜像中的 CLI 已登录。模型是别名（如 `opus`）时，表单会提醒换成具体模型 ID；不在官方价格表中时提醒费用将记为未知。

### 按角色推荐

接入页会为还没有 Agent 承担的能力（classify、score、product、develop、test、report）推荐角色：分类员用核心直连，产品经理、程序员、测试工程师用 Claude Code。模型优先取所选连接的目录，没有时从官方价格表里按系列取最新版本：分类员与测试工程师用 Sonnet，产品经理与程序员用 Opus，Claude Code 的小模型用 Haiku；连接默认选一个已配好 Key 的 Anthropic 连接。推荐只是预填表单，保存前可以改。Claude Code 与 Codex 已内置于 Worker 镜像（`pnpm center:worker-image`），不需要装到本机。

账号登录（Claude / ChatGPT / Google 订阅）不用于无人值守执行（设计文档 D25）：Worker 只经模型代理使用 API Key 或中转 Key；本机 CLI 照常可以用账号交互。导入本机 CLI 时检测到账号登录会提示改填 Key。

## GitLab 项目（#99）

仓库地址的主机名决定平台：`github.com` 用 GitHub App，其他 HTTPS 主机都按 GitLab 处理（GitLab.com 或自建实例，地址可以带子组，例如 `https://gitlab.example.com/team/sub/demo`）。凭证与权限的决定见设计文档 D23。

- **令牌**：在 GitLab 项目「设置 → 访问令牌」创建项目访问令牌，角色 **Maintainer**，权限范围只选 `api` 与 `write_repository`，并设到期日。GitLab.com 免费版没有项目令牌时，可以用只加进该项目的机器人账号的个人令牌。
- **保存方式**：在偃师接入页的项目表单里填令牌（保存在 `desktop-setup.json`，只交给核心的代码平台适配器，不注入进程环境，也不进 Worker 容器），或填核心主机上已有的环境变量名（同连接的规则：其他项目在用的令牌只能用于同一个 GitLab 接口地址，模型 Key、GitHub App 与飞书应用的变量不能填在这里）。配置文件里只写 `repository.tokenEnv`。
- **自建实例**：接口地址前缀缺省为 `https://<主机名>/api/v4`；内部 CA 填核心主机上的 PEM 文件路径（`repository.caFile`），只在系统根证书之外追加信任，不会跳过证书校验。
- **检查访问**：核对令牌是否有效、权限范围、令牌在项目里的角色（需 Maintainer 及以上）与目标分支，读得到时显示并自动填入令牌到期日。
- **到期提醒**：核心每 12 小时读取令牌到期日（读不到时用接入页填写的日期），到期前 30 天、7 天与过期当天各发一次飞书通知；项目列表显示剩余天数。不做自动轮换：在 GitLab 生成新令牌、填进偃师，保存后重启核心。令牌过期或被吊销时，该项目的交付与清理停在待人处理并说明原因，其他项目不受影响。

直接写配置文件时，项目的 `repository` 写法如下（`host` 缺省为 `gitlab.com`；`apiBaseUrl`、`caFile`、`tokenExpiresAt` 可选，`caFile` 相对配置文件所在目录）：

```json
"repository": {
  "platform": "gitlab",
  "host": "gitlab.example.com",
  "owner": "team/sub",
  "repo": "demo",
  "baseBranch": "main",
  "tokenEnv": "DEMO_GITLAB_TOKEN",
  "tokenExpiresAt": "2027-10-31",
  "caFile": "certs/internal-ca.pem"
}
```

目前 GitLab 项目支持：自动克隆、推送分支 `agent-os/<任务 id>`、开草稿 MR（标题前缀 `Draft: `，重跑只更新、不重复开）、被停止任务的 MR 关闭与分支清理。交付检查的受保护路径缺省为 `.gitlab-ci.yml` 与 `.gitlab/**`。

CI 核对与合并门禁（#100）与 GitHub 语义一致：
- **CI 核对**：读 MR 头提交的流水线。同一提交上每种来源（push、MR、外部状态）最新一次流水线各算一项，MR 的头流水线也算在内（覆盖跑在临时合并提交上的「合并结果」流水线）。结论按（工作项, 提交）只记第一次：失败（含取消）退回研发；没有任何流水线时宽限后放行；超时（含停在手动作业上）待人处理。YAML 写错的流水线以失败出现，不会被当成没有 CI。成功部署到名称含 `preview` / `review` 的环境时，把它的地址记为预览。
- **合并门禁**：审批绑定 MR 头提交与 CI / 测试证据，头提交变化则旧审批作废。批准后先去掉标题的 `Draft: ` 前缀转为可审阅，再带期望头提交（`sha`）合并；GitLab 拒绝（头提交已变、有冲突、流水线未过、缺少 GitLab 审批或分支保护）时作废这次批准，按同一提交重新开审批并附上原因。重启或重跑时先查 MR，已合并就直接记下结果，不会重复合并。
- **合并方式**：GitLab 的合并方式（合并提交 / 半线性 / 快进）是项目设置，请求只能选是否压缩：`mergeMethod` 为 `squash`（缺省）时压缩，`merge` 时不压缩；`rebase` 会被配置校验拒绝。

发布门禁（#101）与 Issue 收录（#102）还未支持：配置里给 GitLab 项目开 `release` 或 `issues` 会被拒绝。没有发布配置的项目合并后即完成。
