# agent-os

把飞书变成 AI 编程 CLI（Claude Code / Codex）的指挥台。
一个话题 = 一个任务；bot 之间可互相 @ 协作；cron 定时巡检。

## 运行

- `pnpm start`（开发 watch 模式，热重载 `.env` 与 `config/*.json`）
- `pnpm start:once`（单次启动）
- `pnpm start:center`（任务中心核心，读 `config/task-center.json`，可用 `TASK_CENTER_CONFIG` 覆盖；模板见 `config/task-center.example.json`；首次启动打印一次管理员令牌）
- `pnpm center:worker-image`（`scripts/ops/worker-image.ts`；Linux 上按执行者的 uid / gid 构建，须由运行核心或守护进程的用户执行；构建 Docker Worker 镜像 `agent-os-worker:latest`，内置 Claude Code、Codex、Gemini CLI（固定版本，系统设置与工具白名单在 `docker/worker/gemini/`）与 git / python3 / curl；`executor: "docker"` 时必需）
- `pnpm center:token rotate`（吊销全部管理员令牌并生成新令牌，核心运行中也立即生效）
- `pnpm worker join --core <Worker 入口> --code <加入码>` / `pnpm worker run`（在远端机器上加入核心、运行 Worker 守护进程；需要 Docker 与 Worker 镜像，不需要 Key；说明见 `docs/remote-workers.md`）
- `pnpm desktop:dev` / `pnpm desktop:build`（macOS 指挥台，Tauri 2，需要 Rust 工具链；产物在 `desktop/src-tauri/target/release/bundle/macos/`）
- `pnpm desktop:fonts`（`scripts/desktop-fonts.ts`：从 Google Fonts 按 `text=` 生成偃师打包的字体到 `desktop/src/fonts/`——Barlow Semi Condensed latin 500/600/700 与 Noto Serif SC 只含 `lobby.ts` 的 `SERIF_TEXT` 的子集，附 OFL 许可证；改了衬线文字后重跑并提交产物，测试会核对子集覆盖）
- `pnpm desktop:build` 的签名（`scripts/desktop-build.sh`，#138）：登录钥匙串里有「Apple Development」证书（免费 Apple ID 在 Xcode → 设置 → Accounts → Manage Certificates → + → Apple Development 生成）时按指纹用它签名，钥匙串按团队 ID 认偃师，重新构建后不再要求授权；没有时 ad-hoc 签名并提示；`APPLE_SIGNING_IDENTITY` 可覆盖
- `pnpm build`（TypeScript 编译）
- `pnpm probe:cli`（CLI 事件流解析与时间线探针）
- `pnpm acceptance:preflight` / `acceptance:fault` / `acceptance:audit`（首期端到端验收：前置条件自检、在指定节点杀核心或容器、事后核对重复推送 / 发布与双重认领；手册见 `docs/acceptance/2026-10-23-first-phase.md`；PC-06 起 `fault` 增加纠正 / 协调动作 / 远端停止的节点，`audit` 增加纠正、远端停止回执与协调动作幂等的核对）
- `scripts/probes/pc07/run.sh [镜像]`（PC-07 / #148：在 Worker 镜像里用假模型、断网核实三个 CLI 的运行中输入、工具审批、中断与跨容器恢复；CLI 升级后重跑，结论见 `docs/superpowers/specs/2026-11-11-pc07-cli-takeover-verification.md`）；`node scripts/probes/pc07/relay/proto.cjs <claude|codex|gemini> [镜像]`（容器输入通道 + 会话保存的原型：容器内 `agent-os-relay.cjs` 按控制目录里的序号文件写 CLI stdin 并记回执，模拟核心崩溃后由新进程接手，再在新容器里恢复会话）
- `pnpm acceptance:interventions`（介入记录：催办、人工转述、必要审批、失败介入的次数与出处，另报协调调用开销；只读）
- `pnpm center:health` / `center:backup` / `center:migrate`（运维：分开报告核心健康 / 任务进展 / 待人工决定；数据库一致性备份；迁移的记录、确认停写与切换后变化清单；systemd 单元在 `deploy/systemd/`，说明见 `docs/deployment.md`，PC-06 验收手册见 `docs/acceptance/pc06-runbook.md`）

## 模块地图（按职责清晰分层）

### 1. 入口与探针
- `src/index.ts` — 应用主入口：多 Bot 实例启动、飞书事件监听、任务状态机驱动与流式卡片调度
- `src/probe-cli.ts` — AI CLI 事件流解析探针：通过 stdin 读取 headless JSON 输出，打印时间线

### 2. IM 交互与飞书接入 (`src/im/`)
- `src/im/lark.ts` — 飞书客户端集成：WebSocket 长连接、消息/卡片发送与更新、附件下载与卡片交互回调
- `src/im/card.ts` — 飞书交互式卡片渲染：卡片 DSL 构建、折叠面板、耗时与 Token 统计展示、卡片节流更新器
- `src/im/message-parser.ts` — 消息解析器：解析 `@提及` 占位符、提取富文本/图片/附件资源 key

### 3. 核心业务与会话管理 (`src/core/`)
- `src/core/bot-registry.ts` — 多 Bot 注册表：基于 Zod 解析与校验 `config/bots.json`，多角色 System Prompt 注入
- `src/core/session-manager.ts` — 会话状态机：飞书话题与 CLI 会话映射、严格受控的状态转移（creating/active/idle/closed）
- `src/core/session-store.ts` — 会话持久化：本地 JSON 存储、原子写入（atomic rename）、写入队列与崩溃自愈
- `src/core/command-parser.ts` — 命令解析器：解析 `/status`、`/cd`、`/close`、`/help` 及 `/claude`、`/codex` 引擎切换前缀
- `src/core/workspace.ts` — 工作空间管理：目录路径解析与合法性检查
- `src/core/task-progress.ts` — 进度跟踪器：收集 CLI 执行事件，聚合工具调用队列、耗时与 Token 指标快照
- `src/core/task-abort.ts` — 任务中止控制器：管理运行中任务的 AbortController，校验卡片操作人权限

### 4. CLI 引擎与适配层 (`src/cli/`)
- `src/cli/types.ts` — 统一类型规范：跨平台 Prompt 传参判断、标准 `CliEvent` 与 `CliAdapter` 接口定义
- `src/cli/registry.ts` — CLI 引擎注册中心：管理与分发支持的 AI CLI 适配器实例
- `src/cli/runner.ts` — 通用进程执行引擎：管理 CLI 进程生命周期、行流式读取、超时控制与进程树强杀
- `src/cli/spawn-cli.ts` — 跨平台进程启动与终止：处理 POSIX / Windows 差异（Windows 下 `taskkill /t /f` 杀进程树）
- `src/cli/shared-slots.ts` — 跨进程 CLI 额度（#114）：旧飞书进程与任务中心同机时合计不超过同一个上限；共享目录（缺省 `~/.agent-os/cli-slots`）里每个额度一个 `slot-<n>.json`，O_EXCL 原子创建即占用、删除即释放，持有进程已退出（pid 不在或启动标识对不上）时任一进程可收回（先改名为墓碑再核对内容，避免误收回）；飞书进程由 `AGENT_OS_SHARED_CLI_LIMIT` / `AGENT_OS_SHARED_CLI_DIR` 启用（`cli-execution.ts` 与定时任务执行器在调用 CLI 前占额度、满时排队），任务中心由 `concurrency.sharedCli` 启用（调度器只对本机执行的 CLI 阶段 `tryAcquire`，满时阶段停在就绪并写明谁占着额度）；不配置时行为不变
- `src/core/process-identity.ts` — 进程身份：`processAlive` + `processStartedAt`（Linux 开机 id + 启动时刻，其他平台 `ps` 启动时间），单核心锁与 CLI 额度共用
- `src/cli/claude-adapter.ts` — Claude Code 适配器：组装 `-p stream-json` 参数，解析工具调用与用量
- `src/cli/codex-adapter.ts` — OpenAI Codex 适配器：组装 `exec --json` 参数，解析 thread 与 action 事件
- `src/cli/gemini-parser.ts` — Gemini CLI `stream-json` 事件解析（有状态：累积增量回复，result 时取最后一次工具调用之后的文本为总结；warning 级 error 忽略），只供任务中心 Worker 使用

### 5. 任务中心 (`src/task-center/`，设计见 `docs/superpowers/specs/2026-10-21-swarm-task-center-design.md`，术语见 `CONTEXT.md`)
- `src/task-center/main.ts` — 独立进程入口：加载配置、打开数据库、启动调度器与 HTTP API，不依赖飞书
- `src/task-center/config.ts` — 任务中心配置：项目 `workspaceDir`（本机仓库）与 `repository` 至少配一个，缺本机路径时解析为 `managedSourcePath` 并标 `managedSource`；Zod 校验监听地址（非本机必须配 TLS）、数据目录、租约、全局/项目并发、阶段最大尝试次数、事件保留数与项目列表；厂商为 anthropic / openai / google，引擎 `gemini-cli` 原生搭配 google、`direct` 暂不支持 google（`DIRECT_PROVIDERS`），`smallModel` 用于 claude-code 与 gemini-cli；顶层 `connections` 定义 Agent 可复用的模型连接（厂商、地址、鉴权 `x-api-key` / `bearer` / `x-goog-api-key`、`apiKeyEnv`、固定请求头），Agent 用 `connectionId` 引用，校验引用与厂商一致；`pricing` 只是官方价格表、用于折算费用，`alerts` 设执行异常提醒阈值；`workerEntry` 开远端机器的 Worker 入口（非本机监听必须配 TLS，`publicUrl` 用于加入命令）；旧配置的 `budget`、`reservation`、项目 `subscriptionMetering`、连接 `pricing` / `billing` 解析时丢弃（D21）；加载时叠加数据目录下的桌面接入覆盖，`modelEnvironment` 只把桌面托管的 Key 交给模型路由、不注入进程环境（说明见 `docs/agent-connections.md`）
- `src/task-center/setup.ts` / `setup-overrides.ts` — 桌面接入：在数据目录 `desktop-setup.json`（0600、原子写入）保存连接 / Agent / 项目覆盖与桌面填写的 Key，按 ID 合并进原配置、`null` 表示清除；按配置文件元数据 + 覆盖版本做乐观并发检查；Key 不回显；项目的本机仓库路径可留空（由核心自动克隆，覆盖层写 `null` 清除原路径）；已有任务或收录记录的项目不能改仓库与工作区（本机路径与自动克隆互换也算）；关闭 Issue 收录保留原规则；github.com 为 GitHub，其他 HTTPS 主机按 GitLab（项目令牌同样存为托管密钥，只交给代码平台适配器；GitLab 项目暂不能开 Issue 收录）；保存后须重启核心生效
- `src/task-center/db.ts` — SQLite（`node:sqlite`）连接与只追加的编号迁移，迁移前自动 `VACUUM INTO` 备份
- `src/task-center/store.ts` — 工作项、阶段任务与越界请求存储（批准后阶段重新就绪、拒绝后任务失败，决定早于暂停也能生效；CI / 测试失败按工作项累计修复轮次退回研发，达上限开 repair 请求；门禁审批按对象版本作废旧审批，批准 / 要求修改 / 拒绝 / 停止决定阶段去向；产品阶段只按当前尝试的产物决定去向，方案批准即完成阶段并记为工作项的已批准方案）：条件更新原子认领、续租、按持有者完成/失败并推进下一阶段；`archiveWorkItems` 归档 / 取消归档已结束的任务（v32 `archived_at`，只是从看板收起，不改变状态与清理计时；重新进入执行时自动取消归档；事件 `work_item.updated` + `work_item.archived`，接口 `POST /api/v1/work-items/archive`）；状态变更与事件同事务写入，提交后通知订阅者，提供一致性快照
- `src/task-center/templates.ts` — 内置阶段模板（开发：（含糊时先产品）研发 → 交付 → CI 核对 → 测试 → 合并门禁 → 发布门禁 / 产品分析 / 独立测试）；未指定模板的任务先只有「分类」阶段
- `src/task-center/product.ts` — 产品阶段：解析产品 Agent 输出的方案块 / 澄清块，存为带版本的产物；澄清按 grilling 的规则提问（事实自己查、每轮只问前提已确定的问题），每题可带 2～4 个单选选项与推荐项（「选项：」「推荐：」两行，格式不对的题退回为自己填写，#120），回答来源（采纳推荐 / 选项 / 自己填写）由核心按内容判断并写进下一轮提示词；方案开方案审核（对象版本 = 版本号 + 内容摘要）、澄清等桌面端作答，阶段都停在待人处理、不占并发；`ProductFlowExecutor` 包装执行器，为各阶段补充已批准的方案、澄清问答与修改意见
- `src/task-center/executor.ts` — 阶段执行器：经 `runCli` 执行，含回放 Claude 事件流的模拟 CLI；`inspectInterrupted` 判定中断的尝试应重跑、回填还是待人处理（有副作用的执行器默认待人处理）
- `src/task-center/work-item-control.ts` — 受阻任务控制的动作、版本输入与业务错误；API 经调度器确认旧执行退出、事务内再次核对阶段与尝试，重试不绕过待定决定，停止复用既有清理。使用说明见 `docs/blocked-task-controls.md`。
- `src/task-center/work-item-relations.ts` — 任务关系（PC-03 / #144，v37）的类型与纯函数：`context` 交来源结论的固定版本（`sourceConclusion`：`conclusionStage` 选出的最后一个由 Agent 完成的阶段结果（跳过交付 / CI / 合并 / 发布等核心步骤）+ 出处与交付信息，打码后截断、摘要哈希为版本；不含讨论、不给来源仓库访问），`depends_on` 等来源完整完成，可跨项目；`adoptedRelations` 解析结果里的 `CONTEXT_USED: <关系 id>`。存储在 `store.ts`：`createRelation` 核对授权项目、自引用、重复、成环（连同旧 `dependencies`）、目标已完成 / 停止，`affectsCommitments` 先待批准；来源完成时 `pinContextsFrom` 固定结论（目标未载入则替换，已载入只标 `sourceChangedAt`），认领时 `deliverContexts` 送达并写 `stage_tasks.input_manifest`，阶段完成时 `adoptContexts` 只认送达给这次尝试的声明；`dependencyReason` / `refreshDependencyWaits` 让后置等待、前置失败或停止时转待人处理；给已开始的目标加前置依赖时经 `receiveInstructionIn` 走运行中纠正。提示词经 `product.ts` 的 `contextBriefing`。总协调 `relate` 动作；说明见 `docs/task-relations.md`。
- `src/task-center/work-item-instruction.ts` — 运行中纠正（PC-02 / #143）的指令类型：`receiveInstruction` 同事务核对期望控制版本、控制版本 +1 并暂停（已合并 / 已完成的改建修正任务）；暂停期间认领、中断核对都跳过该任务，旧尝试的完成 / 失败 / 待人处理 / 返工 / 放回按 `CURRENT_CONTROL` 不生效（只记 `stage_task.stale_result`），推送、开 PR、合并前 `assertCurrentAttempt`；调度器 `instructWorkItem` 以 `instruction` 原因中止、`ensureStopped(…, 'instruction')` 确认退出（远端尝试在 PC-04 前拒绝）后 `settleInstructions`：补充约束分配输入版本、改变方案等 `decideInstruction`，研发之后才纠正退回研发并作废审批；认领记下输入 / 控制版本并标「已载入」，开发任务测试通过或任务完成标「已核验」；提示词经 `instructionBriefing` 带上已生效的要求。使用说明见 `docs/running-corrections.md`。
- `src/task-center/scheduler.ts` — 调度循环：项目间轮转认领、全局与项目并发上限、按 1/3 租约周期续租、失去租约即中止；每轮先核对中断的认领（他人持有或租约过期）再填充空位；CLI 阶段优先派给有空位的远端机器（`MachinePlacement`，D24），其次本机，`concurrency.global` 只限制本机执行；执行器返回 `interrupted`（远端失联等）时按中断重试上限放回就绪重新指派；中断的自动重试上限只统计最近一次手动重试（`retry_base`）之后的尝试；认领时手动重试指定的 Agent 优先，其次是发布时按阶段能力指定的 Agent（只用于该阶段第一次认领，#90），都没有时自动挑选；`publishOptions` 给出发布时各能力可选的 Agent 与不可用原因
- `src/task-center/agents.ts` — Agent 注册表：按阶段能力与项目挑选有空闲并发的 Agent，多个空闲时取负载最低、按配置顺序，没有合格 Agent 时给出可展示的原因（费用与单价不影响能否挑选，D21）；引用连接的 Agent 在连接缺 Key 时不参与调度，未限定项目时可用于所有项目；`connectionFor` 给出不含 Key 的连接快照，随临时令牌绑定，接回运行中的 Worker 时沿用原快照
- `src/task-center/intake.ts` — GitHub Issue 收录：按项目周期增量同步（游标 + 「平台 + 仓库 id + 编号」唯一），来源授权（维护者或可信标签）与源版本摘要；评分 Agent（direct）经模型代理评分（只衡量价值，清晰度与可行性不计入分数）、用量计入项目统计，同一源版本同一轮只评一次；来源获准且达到阈值自动生成工作项（含糊的先进产品阶段），其余进建议区；开工后来源变化只打「来源已更新」标记；新项目先进影子模式（只评分、不自动准入，按管理员的批准 / 拒绝统计各阈值的误放与漏放，达到天数或候选数后确认阈值，或跳过直接用配置阈值）
- `src/task-center/classifier.ts` — 手动任务分类：direct 引擎经模型代理用官方 SDK（结构化输出）判断类型与清晰度，模板由核心按确定性规则选定并追加后续阶段
- `src/task-center/docker.ts` — Docker 命令行封装：运行时与镜像自检、带标签后台启动容器、跟随日志、按标签查找
- `src/task-center/git-workspace.ts` — Worker 工作区：项目裸镜像（无远端凭证）+ 每次尝试独立 worktree，同一工作项共用分支 `agent-os/<id>`；同步镜像前调用可选的源仓库刷新
- `src/task-center/repository-source.ts` — 自动克隆（#112）：项目不配 `workspaceDir` 时，核心用 GitHub App（GitLab 用项目令牌）把仓库全部分支拉进数据目录 `sources/<id>.git`（裸仓库、无远端配置，令牌只经环境变量），HEAD 指向目标分支；启动时先拉一次，之后每次同步镜像前拉取，同一项目串行；拿它当「本机仓库」交给 `GitWorkspaces`，下游不变
- `src/task-center/worker-command.ts` — 容器内 CLI 命令与环境：Claude Code 用 dontAsk + 工具白名单、Codex 用沙箱模式（工具命令允许联网，以便经依赖代理装依赖，网络边界仍由内部网络与代理白名单保证），均不使用跳过权限的参数；只注入代理地址与临时令牌。开发任务的测试阶段用只检验约定（`VERIFY_WORKER_PROMPT_SUFFIX`：可装依赖、构建、跑测试，临时文件写 `/tmp`，不改仓库、不提交）；结束后本机执行器与远端守护进程上报新增提交与改动的已跟踪文件（`StageResult.changes`），改过代码的测试结论不作数、阶段待人处理（`executor.ts` 的 `verificationChanges`，未跟踪文件不算）。Claude Code 的各档位模型、子代理与后台小模型由 `executor.ts` 的 `claudeCodeModelEnv` 固定为 Agent 的 `model` / `smallModel`，不会请求价格表外的内置默认模型。Gemini CLI 用 `-p --output-format stream-json --approval-mode default --skip-trust`（非交互默认拒绝，镜像 `/etc/gemini-cli/policies` 的管理员策略放行读写改、查找搜索与命令，不放行网页工具）；`GOOGLE_GEMINI_BASE_URL` 指向代理、临时令牌放 `GEMINI_API_KEY`，`geminiModelEnv` 经 `AGENT_OS_GEMINI_MODEL` / `AGENT_OS_GEMINI_SMALL_MODEL` 让镜像系统设置的 `customOverrides` 把全部内置别名固定为 Agent 的模型；系统设置关闭使用统计、遥测与自动更新，优先级高于仓库内 `.gemini`
- `src/task-center/docker-executor.ts` — Docker 执行器：每次尝试一个带 `agent-os.attempt` 标签的容器，日志落盘并解析事件；停机时脱离容器，重启后接回或按退出码与提交回填；Codex Worker 加 `--security-opt seccomp=docker/worker/seccomp-codex.json`（Docker 默认规则 + 只放行 bwrap 所需的 `clone` / `unshare` / `mount` / `umount2` / `pivot_root`），Claude Code Worker 保持 Docker 默认规则
- `src/task-center/machines.ts` — 远端机器注册表（D24，#110）：一次性加入码（10 分钟、只用一次）换长期机器凭证，两者都只存 SHA-256 哈希；名称、最大并发、可执行的项目存数据库（v31），修改与吊销立即生效。任务可绑定机器（PC-04，`work_items.machine_id`，v36）：发布时核对机器存在、未吊销、允许该项目；调度器的 CLI 阶段只经 `MachinePlacement.reserve(…, machineId)` 派给它，接不了时按 `bindingReason` 写等待原因、不退回本机或别的机器；失联重排与重试同样遵守，修正任务沿用绑定
- `src/task-center/remote-executor.ts` — 远端执行器 + 机器池：按负载为 CLI 阶段占用在线机器；核心照常准备 worktree，指派进机器的待领队列，心跳带回的日志写入同一日志文件、用同一解析器；代码经 git bundle 往返（核心发增量基准、远端上传 `refs/agent-os/results/<尝试>`，校验快进后合入核心 worktree）；超过租约无心跳、机器吊销或被中止时作废（`attempt.machine` 事件），之后的上传按尝试拒收（结果导入合并前再核对一次，导入途中被作废的不进核心 worktree）；核心重启后远端尝试一律重跑；`PlacedCliExecutor` 按是否指派了机器分派本机 / 远端。运行中纠正（PC-04 / #145）：`ensureStopped(…, 'instruction')` 作废尝试并登记持久停止命令（`remote_stop_requests`，v35），领取与心跳回复下发 `stops`，只认原机器 / 尝试 / 控制版本的 `POST /worker/v1/attempts/<尝试>/stopped` 回执；离线、吊销、守护进程未声明 `stop-receipt-v1` 时说明原因并保持暂停
- `src/task-center/worker-entry.ts` — Worker 入口（`workerEntry`，非本机监听必须配 TLS）：守护进程的加入、领取、心跳、bundle 下载 / 上传、结果接口，以及 Upgrade 隧道把远端网关的流量转到本机模型代理 / 依赖代理，并按本端地址登记来源机器（`ModelAccessRegistry.bindOrigin`），代理只认该机器的尝试令牌；代理在非回环 IPv4 地址（Linux 的 docker0）时隧道从 127.0.0.1 出发（`proxyConnectOptions`），避开 Docker 的 MASQUERADE 改写来源
- `src/task-center/worker-daemon.ts` / `worker-main.ts` — 远端守护进程与命令行：只向核心发 HTTPS；本机监听两个端口给网关，经隧道回核心；每项目一个缓存裸镜像（核心提交存 `refs/remotes/core/*`），每次尝试独立 worktree；容器与本机相同（内部网络、网关、同一镜像与 seccomp）；核心连不上时缓存日志（上限 5 万行），被告知作废即终止容器；容器一律用本机 `--image`（自检过的镜像），不用核心配置的镜像名；收到停止命令时 `ContainerRunner.ensureStopped` 按尝试标签确认容器已停止（查询失败不回执；kill 失败时再查一次，期间已停下的不算失败；作废时 `run` 等自己的终止结束再返回），未提交文件整个 worktree 移到 `recovery/<工作项>/<尝试>`，回执先写 `receipts/` 再发，重启后补报
- `src/task-center/gateway.ts` — Worker 网关：确保 `--internal` 内部网络与网关容器，网关只把模型代理、依赖代理两个端口转发到宿主机；可选别名（守护进程与核心同机时换容器名，以别名 `agent-os-gateway` 接入自己的内部网络，不改动核心的网关；不带别名时标签与旧版相同）
- `src/task-center/egress-proxy.ts` — 依赖代理：HTTP 正向代理（含 CONNECT），按项目白名单与已批准主机放行，拒绝时记录并开网络越界请求、暂停阶段；提供 Agent 越界申请接口
- `src/task-center/delivery-checks.ts` — 交付检查：路径越界、受保护路径（默认 CI 配置：GitHub 为 `.github/workflows/**` 与 `.github/actions/**`，GitLab 为 `.gitlab-ci.yml` 与 `.gitlab/**`）、敏感文件、疑似密钥（只展示打码后的内容）
- `src/task-center/delivery.ts` — 交付阶段（core 引擎）：研发在工作项分支上没有任何提交时待人处理（不以「已完成」收尾）；检查不过开「交付」越界请求；推送与开草稿 PR 都先查远端现状，重启补做不重复；外部操作按业务键记录，被中断的尝试遗留的待确认记录由后续尝试确认后标为已被取代（合并门禁同理）
- `src/task-center/ci-check.ts` — CI / 预览核对阶段（core 引擎）：轮询 PR 头提交的检查项，结论按（工作项, 提交）只记第一次；失败退回研发，没有 CI 则宽限后放行，超时待人处理
- `src/task-center/merge-gate.ts` — 合并门禁（core 引擎）：审批绑定 PR 头提交与 CI / 测试证据，头提交变化则旧审批作废；批准后草稿转可审阅并带期望头提交合并；平台拒绝合并时作废该批准、按同一提交重新开审批；证据里附改动规模 `diff`（`GitWorkspaces.diffSize`：头提交、文件数、新增 + 删除行数、是否含二进制），供审批规则判断低风险合并
- `src/task-center/release-gate.ts` — 发布门禁与核验（core 引擎）：审批绑定合并提交 + 环境 + 流水线配置；先落「准备触发」记录再 workflow_dispatch，按记录找回运行并轮询核验，重启或重复执行都不再触发
- `src/task-center/workflow-triggers.ts` — 发布闸门检查：解析工作流顶层 `on:`，发布工作流只能 workflow_dispatch，仓库里不能有推送即发布的工作流
- `src/task-center/code-host.ts` — 代码平台适配器：平台中立接口（含 Issue 增量读取、仓库稳定 id、用户角色）+ GitHub App 实现（JWT 换仓库级安装令牌，令牌经环境变量注入 git，不进命令行与仓库配置）；`CodeHostRouter` 按仓库的 `platform` 分发到 GitHub 或各 GitLab 项目的适配器，某项目不可用（令牌未设置、CA 读不出）只让该项目的阶段待人处理；`withCodeHostAttention` 把 401 / 403 / 尚未支持（501）/ 不可用（503）转成待人处理
- `src/task-center/gitlab-host.ts` — GitLab 适配器（#99，凭证见 D23）：项目访问令牌（Maintainer，`api` + `write_repository`），支持 GitLab.com 与自建实例（`caFile` 只追加信任）；接口用 `PRIVATE-TOKEN` 头，git 推送 / 拉取经环境变量注入请求头；草稿 MR 用 `Draft: ` 前缀、更新时保持草稿；`inspectAccess` 供接入页「检查访问」核对角色、权限范围、目标分支与到期日；CI 核对（#100）读头提交每种来源最新的流水线与 MR 头流水线（含合并结果流水线），成功部署到 preview / review 环境的地址记为预览；合并先去掉草稿前缀，再带期望头提交 `sha` 合并（`squash` 压缩 / `merge` 不压缩，`rebase` 配置即拒绝），405 / 406 / 409 转成可读原因；发布与 Issue 收录（#101、#102）调用时报「尚未支持」
- `src/task-center/gitlab-token-alerts.ts` — GitLab 令牌到期提醒：每 12 小时读到期日（读不到用配置的 `tokenExpiresAt`），到期前 30 天、7 天与过期各发一次通知（按项目 + 到期日 + 档位去重），只提醒、不自动轮换
- `src/task-center/model-proxy.ts` — 模型代理（独立端口）：按执行尝试签发临时令牌，剥离客户端凭证并注入真实 Key（令牌绑定了 Agent 连接时只走该连接，否则走项目上游；按上游的 `auth` 用 `x-api-key` 或 Bearer，并附上 `headers` 里的固定请求头，以接入中转；派给远端机器的尝试令牌只在经该机器隧道连入时有效，D24），透传 Anthropic Messages / OpenAI Responses / Gemini generateContent（含 SSE；Gemini 路由 `/google/v1beta/models/<模型>:<方法>` 从路径取模型，令牌可用 `x-goog-api-key`，查询参数里的 `key` 一律去掉）；准入只看配置（Key、模型是否在本次尝试允许的目录内），不因费用、价格或预算拒绝；按官方价折算费用记账（无单价或无用量记为未知），记账后通知执行异常提醒检查；上游 429 通知调度器（CLI 重试后仍失败才转待人处理）（D21）
- `src/task-center/model-usage.ts` — 用量计量：统一三种协议的 usage（JSON、SSE 与 Gemini 的 JSON 数组流式累积；Gemini 普通输入 = 提示 − 缓存命中 + 工具结果，输出含思考，缓存写入为 0），按官方价格表换算微美元；OpenAI 的缓存写入（`cache_write_tokens`，30 分钟 / 12 小时明细）从普通输入中拆出，与 Anthropic 5 分钟 / 1 小时写入共用 `cacheWritePerMTok` / `cacheWrite1hPerMTok`；价格条目可带 `longContext`（`thresholdTokens` + 一组单价），提示长度（普通输入 + 缓存读写）超过阈值时整次请求按长档计价（#93）
- `src/task-center/usage-ledger.ts` — 用量账本（只统计、不限额，D21）：`model_usage` 记录每次调用的 token、供应商、项目、阶段与尝试，费用按官方价折算；无单价或无用量时 `cost_micros` 为 NULL（不是 $0），合计分「按官方价折算」与「费用未知」，并给出全部调用的 token 合计；`overview` 给出所有项目合计与各项目合计（`GET /api/v1/usage`，可带 `since` 只统计该时刻及之后的调用）；提供单次尝试合计
- `src/task-center/progress.ts` — 进度图的时间线（偃师大厅 L2）：`buildProgress` 按时刻成组重放 `work_item.created` / `work_item.updated` / `stage_task.updated`，每次取当前位置（第一个未完成的阶段，完成后为 done），位置、状态或尝试一变就开新一段（queued / running / waiting / failed / done，执行中带执行者）；退回更早的阶段时上一段标 `returned`（原因取失败阶段的 error）；看不到创建事件时标 `incomplete`、只画看得到的部分，最后一段以数据库当前状态为准。`progressSnapshot` 取未归档、还没结束或 since 之后有变化的任务及它们之间有效 / 等批准的关系（`GET /api/v1/progress?since=&project=&workItemId=`，since 缺省 7 天前；`workItemId` 只要一个任务，供桌面端按事件增量更新）；事件经 `TaskStore.listProgressEvents` 读取
- `src/task-center/activity.ts` — 执行中的 Agent 在做什么（大厅 L6 的第一步：旁观）：`parseActivity` 用执行器同一套解析器（`docker-executor.ts` 的 `parserFor`）把一次尝试的日志解析成按时间排列的步骤（Claude Code 另补上 Agent 说的话；工具调用带进行中 / 完成 / 失败；结论与错误）；`GET /api/v1/stages/<id>/activity?attempt=` 只读，另带 `input`（运行中输入能否补充、原因、已补充的消息与是否送达）与 `takeover`（能否接管、不能时的原因，`by` / `at` 为正在接管的人；与运行中输入同一条件，核心没有输入通道时为 `TAKEOVER_UNAVAILABLE`），不退回宿主机终端；引擎由 `engineOf` 按 Agent 取
- `src/task-center/live-input.ts` — 运行中输入（PC-07 第一片，#148）：`worker.liveInput`（默认关闭，打开前须重建 Worker 镜像）打开时，本机 Docker 执行的 Claude Code 由镜像里的 `agent-os-relay`（`docker/worker/agent-os-relay`）以 `--input-format stream-json` 启动；每次尝试一个控制目录（数据目录 `control/<尝试>`，挂到容器 `/agent-os/control`），核心 `AttemptInbox` 把每条输入原子写成 `inbox/<序号>.json`，转发进程按序号写进 CLI stdin 并写 `ack.json` 回执，`inbox/close` 送完已有输入后关闭 stdin，`state.json` 记 CLI 进程与退出码，状态全在文件里、核心重启不重复不丢；提示词是第 1 条输入，每一轮结束（成功或出错）时关闭输入；`DockerStageExecutor.liveState` / `sendInput` 供 `POST /api/v1/stages/<id>/input`（不能补充时 409 写明原因，记 `stage_task.input` 事件）；远端机器与其他引擎照旧。直接接管（第二片）：`POST /api/v1/stages/<id>/takeover` 在 store 记下接管（v42 `stage_tasks.takeover_by / takeover_at / takeover_attempt`，只对那次仍在执行的尝试有效，不改控制版本），再在控制目录写 `takeover.json`，之后每一轮结束都不关闭输入；接管期间 `receiveInstructionIn` 拒绝追加要求（总管、关系安排同样），调度器看门狗不判静默超时、接管时长不计入单次时长上限，偃师断线不自动交还；`/interrupt` 只在接管期间写 Claude Code 的 `interrupt` 控制请求（`request_id` 为输入序号，不需要先发 initialize），`TurnTracker` 按日志顺序认出紧跟在打断回应后、以 `error_during_execution` 结束的一轮，不算失败；`/handback` 先核对这次尝试开始时的提交仍在分支历史里（`GitWorkspaces.baseline`，被改写则拒绝、接管保持），再撤掉标记、关闭输入，记 `stage_task.takeover`（taken / interrupted / handed_back 带头提交、新提交与未提交文件 / cancelled）；最后一轮被打断后没有再继续就交还时，阶段转待人处理而不是失败
- `src/task-center/policies.ts` — 审批规则：总管代办（偃师大厅 L7，v41；说明见 `docs/approval-policies.md`）：`POLICY_CATALOG` 列出各类待决定事项与条件，可打开的只有澄清问题、低风险合并（CI 与测试通过、没被平台拒绝、没有交付检查发现、`diff` 不超过 `LOW_RISK_LINES` 行且无二进制）、以前批准过的主机、可重试的受阻（同一阶段只一次），发布与 CI 配置 / 敏感文件 / 疑似密钥两类锁定；`approval_policies` 按项目开关、默认关闭；`PolicyEngine` 订阅事件发现候选，登记 `policy_actions`（scheduled，按对象及版本唯一，带条件与证据快照，`TaskStore.policyChange` 同事务追加 `policy_action.updated`），到期（缺省 5 分钟）再核对一次才执行，决定人 `policy:<规则>`，条件不再满足记 skipped，期间可撤销；受阻重试经调度器 `controlWorkItem`；澄清答案由 `coordination.ts` 的 `processClarification` 只读起草，每题要出处，答不全记 skipped（`GET/PUT /api/v1/policies`，`POST /api/v1/policies/actions/<id>/revoke`）
- `src/task-center/usage-alerts.ts` — 执行异常提醒：单次尝试按官方价超过 `alerts.attemptCostUsd`，或含费用未知调用且 token 超过 `alerts.attemptTokens` 时记一条 `attempt.usage_alert`（每次尝试最多一次，`usage_alerts` 表去重），只提醒、不中止执行
- `src/task-center/model-settlement.ts` — 模型代理与供应商诊断共用的结算：按官方价折算并记账，成功缺用量或中断前无用量记为未知，上游错误无用量记 $0
- `src/task-center/retention.ts` — 清理与保留：被管理员停止 / 拒绝的任务关闭草稿 PR（附说明）、分支保留 7 天后删除；任务结束后先存提交与 diff 摘要，worktree 保留 3 天（磁盘超限时从最早结束的提前删）；日志压缩后保留 30 天；数据库每日快照保留 7 份。清理按「种类:工作项」业务键登记，执行前先查现状，重放安全
- `src/task-center/core-lock.ts` — 单核心数据库锁：同机仅在旧进程已退出后接管，不因心跳过期抢占仍存活的核心；锁里记下进程启动标识（Linux 为开机 id + 启动时刻，其他平台为 `ps` 启动时间），pid 被无关进程复用（重启电脑、容器内固定 PID 1）时据此识别并接管，读不到标识时保守视为仍存活。因此启动时他人持有的认领都可立即核对
- `src/task-center/channel.ts` — 通信通道：`Channel.notify(event, target)` 统一接口（返回飞书 message_id）+ 飞书实现；开放入站时待澄清通知改发卡片 2.0 作答表单（`clarificationCard`，按钮只回传澄清 id、版本与通知键），操作后用 `resultCard` 替换（自建应用 tenant_access_token，发交互式卡片。飞书不处理卡片按钮里的自定义协议链接，「在指挥台打开」按钮指向核心的跳转页 `/open/task/<id>`，由浏览器唤起 `agent-os://task/<id>`；卡片底部保留深链接原文）；入站见 `feishu-inbound.ts`，审批仍只在桌面端
- `src/task-center/feishu-inbound.ts` — 飞书入站（D22，#104；说明见 `docs/feishu-inbound.md`）：`channels.feishu.inbound.enabled` 显式开启后用专用应用的长连接接收卡片回调与群消息；按「白名单 open_id → 通知群 → event_id 去重（`inbound_events`）→ 卡片按核心记录的发送时间过期 → 对象版本仍待处理」核对后才执行，未授权只记日志（open_id 与次数）；目前开放回答澄清（作答人记 `feishu:<显示名>`；带选项的题为每个选项一个勾选器（推荐项默认勾上，核心校验每题只勾一项）加多行的自己填写，自己填写优先，勾选器都没回传时按推荐项，已发出的旧下拉卡片照旧解析）；决定（#106）：方案审核与项目方案可批准 / 要求修改 / 拒绝，合并门禁可要求修改 / 拒绝 / 停止，发布门禁可拒绝 / 停止，越界请求只能拒绝（`channel.ts` 的 `feishuDecisions` 是唯一来源，卡片按它放按钮、提交时按服务端当前对象再核对），要求修改必须写说明，决定人记 `feishu:<显示名>`（越界请求的 `decided_by` 为 v29 新增）；发布任务（#105）：通知群里 @ 机器人，「项目：」行指定项目（单项目可省略），其余首行为标题、全文为目标，进入正常分类，`publishFromInbound` 把创建与按 `message:<id>` 登记放在同一事务，发布人记 `work_items.published_by`（v30）
- `src/task-center/notifier.ts` — 出站通知器：订阅看板事件，把「需要我决定」（门禁、越界请求、澄清、项目对话里待审核的项目方案、其他待人处理）、执行失败、执行用量异常（沿用 `budget` 通知种类）、发布完成转成通知；按业务键只登记一次、持久化事件游标（重启不重发不漏发，首次启用不补发历史），以数据库当前状态判断是否仍待处理；发送失败指数退避重试；未配置通道或缺凭证时不启用
- `src/task-center/auth.ts` — 单管理员 Bearer 令牌：只存 SHA-256 哈希，签发即吊销旧令牌
- `src/task-center/token-cli.ts` — `center:token rotate` 命令行与令牌一次性打印
- `src/task-center/api-contract.ts` — 接口契约（`zod/v4`）：请求/响应/事件 Schema 与 OpenAPI 3.1 生成
- `src/task-center/http.ts` — `/api/v1` HTTP(S) 接口：令牌认证（health、openapi.json 与通知跳转页 `/open/task/<id>` 除外；跳转页只转交 `agent-os://` 链接、不含任务内容，地址取 `listen.publicUrl` 或按监听配置推出）、快照、SSE 事件流（`Last-Event-ID` 补发，缺口返回 `reset`）、发布与查询工作项（发布可带 `agents` 按阶段能力指定执行 Agent，`/projects/:id/agent-options` 列出可选项）；`/api/v1/setup`（读取 / 保存接入配置，不返回 Key，该路径异常不打印请求相关对象）与 `/api/v1/setup/check-repository`（检查 GitHub App 能否访问仓库）

- `src/task-center/coordination.ts` / `coordination-contract.ts` — 总协调（PC-01 / #142）：独立 direct `coordinate` Agent，持久消息队列与单消息动作（动作登记与执行同事务，执行失败不留记录）；发布和项目方案经 TaskStore 同事务登记结果，重启重放不重复；按授权项目读取，结果／待决定按对象版本回流（按事件游标只核对变化的关联任务，与模型回复分开处理，不轮询）；v33 增加协调归属与工作项输入／控制版本。桌面 `ui/coordination.ts` 提供讨论／委托、关联任务、失败重试、分页历史，以及（PC-05）状态块 `coordinationStatusHtml`（暂停 / 恢复、正在处理、排队、失败跟进重试）、消息标注 `labelSelectHtml` 与跟进计数；说明见 `docs/personal-coordination.md`。PC-05（#146，v38）：回流遇到失败或无具体决定的待人处理时同事务登记后台跟进（`coordination_followups`，按「对话 + 对象键」去重，同一任务排队多条时只做最新、其余 merged），跟进只给 `readTools()`、写动作在执行层拒绝；重试较早的失败消息（#151）：之后已有对话时，输入另带 `laterMessages`（之后最近 20 条），提示词要求以后来的决定为准；回复仍插在末尾，历史接口给隔着管理员其他消息的回复补 `replyTo`（原消息 id、时间、摘要），偃师在回复上标出；项目方案结果（#150）：对话经 `plan` 动作提交的方案按 `project_plan.updated` 触发核对，批准 / 要求修改 / 拒绝 / 被其他入口取代按「方案 id + 版本 + 状态」回执回流一次（附管理员说明），`planResults` 同时进下一轮模型输入（`submittedPlans`）与历史接口的 `plans`，偃师关联区按状态显示；`drain` 每轮先处理用户消息再做跟进；全局暂停持久在 `coordination_state`，暂停时不推理不回流、用户消息照常排队，`resume()` 先同步全量核对再处理队列；`status()` 给出正在处理、排队与失败的输入；管理员消息带介入标签（`instruct` 自动为 intervention、`relate` 为 context），`interventions()` 统计。 大厅 L3（v39）：常驻的总管对话（`coordination_state.main_conversation_id`，`main()` 取第一个可用协调 Agent、覆盖其获准的全部项目，配置变化时就地更新；有总管后其余对话只读）；消息可带 `scope`（项目）收窄读取与提议；总管里的 publish / instruct / relate 只登记提议卡（`coordination_proposals`，每条消息最多一张），`TaskStore.confirmCoordinationProposal` 在同一事务里登记并执行（重复确认返回同一结果，业务校验失败记 failed），`declineCoordinationProposal` 作废；plan 仍直接提交待审方案。 大厅 L4（v40）：处理建议——`refreshAdvice` 在每轮回流核对时按总管授权项目里的待决定事项分组（可以合并的 PR / 合并 / 发布 / 方案（含项目方案）/ 澄清 / 越界，与偃师「等你处理」一致），组内对象键（含版本）的摘要变了就排队重写；`processAdvice` 只给读取工具、写动作在执行层拒绝，用量记在总管对话名下，排在用户消息与后台跟进之后；输出解析为一句建议、依据与合并顺序（只认给出的门禁 id）；`advice()` 返回各组建议与是否最新（`GET /api/v1/coordination/advice`，失败可 `POST …/advice/<组>/retry`）。 方案组的建议另列「建议批准」（`approve`，只认给出的方案门禁 / 项目方案 id）；总管对话多两个工具：`consult_product` 把项目问题交给产品经理（`DiscussionService.postProject`），`read_project_discussion` 读回最近 20 条。

### 5.1 验收脚本 (`scripts/acceptance/`)
- `scripts/acceptance/preflight.ts` — 只读自检：配置、执行异常提醒阈值、模型 Key（只报是否设置；`--probe` 时直连上游各发一个最小请求，核对鉴权、模型名与用量字段）、各路径所需 Agent 能力、Docker 镜像、GitHub App 对 A / B 仓库的访问、发布工作流只能手动触发、B 仓库预置 Issue、飞书凭证
- `scripts/acceptance/fault.ts` — 故障注入：只读轮询数据库，等脚本启动后新出现的节点（阶段认领、外部操作准备 / 完成、门禁待定 / 批准）再 SIGKILL 核心（按核心锁 pid）或 kill 该阶段的容器；`watch` 监视同一阶段的并发容器
- `scripts/acceptance/follow-up.ts` — PC-05 真实验收（`--live`）：真实协调 Agent + Worker；暂停期间任务中心照常运行且零回流、恢复补齐一次，B 经关系自动接续，C 被短时限暂停后得到一条只读跟进；出站通知器接只记录的通道统计打扰量
- `scripts/acceptance/relations.ts` — PC-03 两仓库真实验收（`--live`）：A（sandbox-a）核对 `/version` 格式写进报告，B（sandbox-b）按交来的结论实现客户端；核对等待、资料版本、送达与采用，断网容器里用 `text/plain` 假服务调用 B 的客户端
- `scripts/acceptance/remote-correction.ts` — PC-04 两机真实验收（`--live`）：隔离核心 + 两个守护进程（A 只证明不被派任务；B 真实 Docker、专属网络与网关别名，不碰本机核心的网关），覆盖绑定离线等待、旧协议保持暂停、断开后以新协议重连补报回执、第 2 次尝试在 B 上完成与禁止项核对
- `scripts/acceptance/correction.ts` — PC-02 真实验收（`--live`）：隔离数据库与网络，真实 Claude Code Worker 执行研发阶段，运行中追加「不要修改 package.json」，再核对分支改动、断网容器里的 `npm test` 与 `/version` 实际行为；不推送、不发布
- `scripts/acceptance/invariants.ts` / `audit.ts` — 事后审计：回放认领事件、核对远端执行（`checkPlacements`：每次尝试只派给一台机器、结果只从被指派的机器收下、作废后不再收结果）、核对外部操作与通知，查询 GitHub 上每个工作项分支的 PR 数与发布工作流运行次数

### 6. 偃师桌面端 (`desktop/`，Tauri 2，pnpm workspace 包 `agent-os-desktop`；产品事实见 `desktop/PRODUCT.md`，视觉系统见 `desktop/DESIGN.md`)
- `desktop/src-tauri/src/lib.rs` — Rust 外壳：`save_token` / `load_token` / `delete_token` 读写 macOS 钥匙串（服务名 `agent-os.task-center`，账户为核心地址），`detect_local_cli`（`local_cli.rs`）查找本机 `claude` / `codex` / `gemini` 并按白名单读取 `~/.claude/settings.json`、`~/.codex/config.toml`、`~/.gemini/settings.json`（只取鉴权方式与模型名）中的非机密项（地址、凭证种类、Key 变量名、模型、协议），凭证的值不出 Rust、含凭证的地址与额外请求头整项不导入；注册 deep-link 插件，`tauri.conf.json` 声明 `agent-os` 协议（打包后写入 Info.plist，`tauri dev` 下 macOS 不会路由该协议）
- `desktop/src/credentials.ts` — 令牌只进钥匙串（浏览器调试时只留内存），核心地址与明暗偏好存 localStorage（本地存储只在这个文件里使用）
- `desktop/src/api.ts` — 核心管理 API 客户端（Bearer 令牌）：健康检查、项目、快照、工作项详情与事件历史、用量、发布工作项与各类决定、接入配置读写与仓库访问检查
- `desktop/src/sse.ts` — 用 fetch 读 SSE（EventSource 不能带 Authorization 头）与增量帧解析
- `desktop/src/board.ts` — 看板纯函数：快照 + 按序号应用事件（重复/过期事件忽略），卡片的阶段、负责人、阻塞原因、下一步
- `desktop/src/live-board.ts` — 实时看板：快照 → 带序号订阅 → 断线退避重连，收到 `reset` 重拉快照，令牌无效停止重连
- `desktop/src/deep-link.ts` — 深链接：解析 `agent-os://task/<id>`（只认 task、id 只允许字母数字与连字符），冷启动用 `getCurrent`、运行中用 `onOpenUrl`
- `desktop/src/decisions.ts` — 「等你处理」的条目：待作答澄清、待定门禁审批（方案 / 合并 / 发布，带门禁种类；合并门禁 CI 为 success、测试阶段已完成且没有 `mergeError` 时 `ready`）、越界请求，以及各门禁可用的决定；建议区候选（批准开发 / 拒绝 / 要求重评）排在其后；`decisionWorkItem` 取条目所属任务
- `desktop/src/agent-choice.ts` — 新建任务时按阶段能力指定执行 Agent 的纯函数：按任务类型只列会经过的阶段能力，读出表单选择
- `desktop/src/instructions.ts` — 运行中纠正（PC-02）的纯函数：要求的状态说法与色调、进展说明（「已载入」不等于已完成）、暂停提示、追加草稿（幂等键随草稿保存，发送成功才换新）、能否追加；任务详情的「追加执行要求」区由 `ui/detail.ts` 的 `instructionSection` 渲染，「等你处理」的「改变方案」一行由 `decisions.ts` / `inbox.ts` 整理，时间线记下每一步与被作废的迟到结果
- `desktop/src/relations.ts` — 任务关系（PC-03）的纯函数：从正在查看的任务看关系的方向、状态与色调（送达与采用分开）、新建表单的四种安排到来源 / 目标的换算、可选的另一端任务；任务详情的关联区由 `ui/detail.ts` 的 `relationSection` 渲染（移除先展开确认），「等你处理」的「关系安排」一行由 `decisions.ts` / `inbox.ts` 整理
- `desktop/src/archive.ts` — 归档（纯函数）：已结束（完成 / 失败）的任务可以收起；大厅不显示已归档的，设置的「任务归档」分页列出已归档的任务，已结束的每类有「全部归档」，任务详情可归档 / 取消归档；⌘K 仍能搜到（标「已归档」）
- `desktop/src/timeline.ts` — 任务时间线纯函数：对比同一实体的前后版本，把事件历史整理成「谁、何时、做了什么」的批注（阶段认领 / 完成 / 失败 / 待人处理、门禁与越界请求的开出与决定、方案与澄清）；审批规则的代办（`policy_action.updated`）记为「总管按规则准备代办 / 没有代办」，规则作出的决定的执行者显示为「总管（规则：…）」
- 任务时间线接口返回最近 2000 条事件并按序号升序排列；较早记录被清理或超出本次加载范围时，`truncated` 为 true，桌面端显示提示。
- `desktop/src/lobby.ts` — 大厅的纯函数（设计见 `docs/superpowers/specs/2026-11-12-lobby-design.md`，L1）：`LANES` 把 stageKey 映射到六个阶段行（方案 / 研发 / 交付 · CI / 测试 / 审批 / 完成），`laneEntry` 给出状态色与标签（「已等 3 天 18 时」「coder · 研发 已 1 时」「核心 · 合并中」），`lanes` 只取未归档、已结束的限最近 7 天、每行最多 8 条；`orderGroups` 把待决定事项、执行受阻、项目方案与巡检建议合成「等你处理」各组（可以合并的 PR / 合并等你审 / 发布 / 方案 / 问题 / 越界 / 改变方案 / 关系 / 受阻，建议区等为低优先级）；`mergeInOrder` 成组合并时按等待时间逐个调用门禁批准，一个被拒不影响其余（不加批量接口）；`startOfToday` / `topCounts` 给顶栏；`withAdviceOrder` 在总管建议仍是最新时按建议的门禁顺序排一组（成组合并照这个顺序）；`withPlanApproval` 在建议仍是最新且列出了可直接批准的方案时给方案行「按建议批准 N 份」（项目方案按版本批准，`batchId` 统一门禁与项目方案）
- `desktop/src/progress.ts` — 进度图模型（纯函数）：`timeScale` 把所有可见任务都没有变化、超过 6 小时的时段压成一小段（只改宽度、不改时刻）；`buildGraph` 按当前所在行每行最多取 8 条（其余记「还有 N 个」），同一行时间重叠的任务各占一条道、不重叠的共用，算出每条线、执行中 / 等你处理的标记段、关系虚线（来源终点 → 目标起点）与本机每天 0 点的网格；`mergeProgress` 按 SSE 增量换掉一个任务及与它有关的关系，已归档或已结束且早于起点的移出；任务离开等你处理那一行后 `DEPART_MS`（10 秒）内给出 `depart` 路径，界面描一次「驶向下一阶段」（App 记下已播过的，不重播），窄屏标签为「阶段 · 编号」+ 第二行标题
- `desktop/src/ui/progress-graph.ts` — 进度图的 SVG：每个任务一个可聚焦的 `<g class="train">`（回车打开详情），悬停 / 聚焦时其余淡出（CSS `:has`），当前未结束的任务在「现在」右侧写编号、状态与标题；断轴记号、关系虚线与「较早记录已清理」的点线开头
- `desktop/src/main.ts` — 入口：有令牌进主界面，否则连接画面；深链接在主界面就绪前先记下
- `desktop/src/ui/app.ts` — 主界面：一个大厅（顶栏 + 进度 + 等你处理，右侧常驻总管），点任务、待办、配置项都在右侧抽屉打开（Esc 关闭），接入 / 机器 / 用量 / 任务归档收在「设置」页；进度图启动与重连时整份读取，之后按 `work_item.*` / `stage_task.updated` / 关系事件只重取变化的那一个任务，窄屏横向滚动、默认停在「现在」；实时数据驱动、按区域重画（抽屉底部的决定区只在所代表的决定变化时重画，不冲掉正在填写的内容）、⌘N 新建、⌘K 跳转、深链接打开抽屉；明暗跟随系统或手动固定（偏好经 `credentials.ts` 存 localStorage）；窄于 1000px 上下排列，≤ 620px 进度改为纵向、抽屉占满
- `desktop/src/engines.ts` — 执行引擎与模型厂商的对应关系（纯数据），与核心 `NATIVE_ENGINE_PROVIDER` / `DIRECT_PROVIDERS` 保持一致
- `desktop/src/local-setup.ts` — 本机 CLI 导入与按角色推荐（纯函数）：检测结果 → 连接与 Agent 草稿及注意事项（别名 / 未定价模型、账号登录、Chat 协议不能导入）；为未被承担的能力推荐角色，模型优先取连接目录，其次按系列取官方价格表中最新版本
- `desktop/src/ui/setup.ts` — 「接入」页：模型连接、Agent、项目的列表与表单（Key 用密码框、不显示已保存的值，也可只填核心环境变量名），本机 CLI 检测与「导入为连接」、建议补充的角色，草稿预填与注意事项，配置变更后提示「待重启生效」
- `desktop/src/ui/machines.ts` — 「机器」页（纯函数）：远端机器列表与状态（在线 / 自检未通过 / 离线 / 已吊销）、添加（生成只显示一次的加入码与命令）、修改名称 / 并发 / 项目范围、吊销；停留时每 10 秒刷新
- `desktop/src/ui/usage.ts` — 用量面板（纯函数）：设置的「用量」分页按全部项目与各项目显示费用、Token 与缓存率（缓存读取 ÷ 全部输入）；顶栏「今日花费」取 `GET /api/v1/usage?since=<本机当天 0 点>`
- `desktop/src/ui/lobby.ts` — 大厅的渲染（纯函数）：顶栏、进度（有进度图时画进度图，旧核心没有进度接口时退回阶段行）、等你处理（成组合并的逐项结果）、设置页分页；审批规则（L7）：`rulesHtml` 是设置里的「审批规则」分页（每类待决定事项一行、各项目一列，能打开的给开关，只能你决定与锁定的写明，下面是最近的代办与撤销），`pendingPolicyHtml` 在「等你处理」上方列出总管准备代办的事（倒计时、为什么、撤销）；顶栏「审批规则」直达；待决定事项读回来之前「等你处理」显示正在读取、不先分组
- `desktop/src/ui/coordination.ts` — 大厅右侧常驻的总管（L3）：启动时 `POST /coordination/main` 取得总管对话；上方是协调状态、范围按钮（全部项目 / 各项目，作为这条消息的 `scope`）、所选项目的「项目对话与巡检」入口与「历史对话（只读）」选择；对话里提议卡跟在提出它的那条回复后面（`proposalCard`：建吧 / 先不，已执行附任务编号，失败写明原因）；`handOff` 实现任务详情的「交给总管」（范围切到该项目、输入框预填「关于 <编号>：」）；`historyHtml` 在抽屉里只读显示以前的协调对话。「你离开期间」由 `lobby.ts` 的 `awaySummary` 按上次在场时刻（`credentials.ts` 按核心地址存 localStorage）从看板与待办确定性地列出，离开不足 10 分钟或没有变化时不显示
- `desktop/src/ui/discussion.ts` — 与产品经理的多轮对话：项目对话用紧凑形式；任务的「直接和它对话」（大厅 L5，`talkSheet`）在加宽的抽屉里打开，顶部蓝色横幅「你在直接和 <Agent> 对话，总管只旁观」与「交还总管」（收起抽屉并交给总管）、读了哪些代码按时间展开在回复上方、正在回复时可「打断这一步」（`POST /api/v1/work-items/<id>/discussion/interrupt`，核心 `DiscussionService.interrupt` 中止这次回复、记为「你打断了这一步」，可重试）；任务详情只放入口（`talkEntry`：最近一条摘要 + 「直接和它对话」），决定区照常跟着这个任务
- `desktop/src/ui/activity.ts` — 看执行中的 Agent 在做什么（大厅 L6 的第一步）：`watchableStage` 取最近一个由 Agent（非核心）执行的阶段，任务详情的 `watchEntry` 给出「看它在做什么」，`watchSheet` 在加宽的抽屉里按时间排列步骤，执行中每 4 秒与阶段事件时刷新；核心给出 `input.available` 时输入框可补充消息（它做完当前这一步后看到），并列出补充过的消息与是否送达，否则停用并写明原因；直接接管（PC-07 第二片）：横幅 `watchBannerHtml` 在能接管时给出「接管」，接管后为「你在直接和 coder 对话，总管只旁观」与「打断这一步」「交还总管」（交还先在界面里确认一次），操作失败的原因写在横幅上；工具审批随 PC-07 后续切片提供，「交给总管」「回到任务详情」
- `desktop/src/ui/detail.ts` / `connect.ts` — 任务详情与决定区（红色只给人的决定）、连接画面
- 视觉方向「图纸大厅」：亮为白天的图纸、暗为夜间的晒图深蓝，四种语义色（进行中信号蓝、等你处理红、经过墨色、已完成淡灰），契约写在 `desktop/index.html` 的 body 开头注释里；`desktop/DESIGN.md`（2026-11-13 按改版后的实际界面重写）是视觉系统的规范：token 在 frontmatter，四条命名规则（红色只给决定、四种语义、夜间重写、四档字号）
- `desktop/.impeccable/design.json` — `DESIGN.md` 的配套设计数据（schemaVersion 2）：颜色显示名与色阶、阴影、动效、断点、叙述规则与可独立渲染的组件示例（决定按钮、主 / 线框按钮、输入框、范围按钮、等你处理的一行、进度图的任务线、提议卡）；颜色与排版原始 token 以 `DESIGN.md` frontmatter 为准，两者一起更新。
- 核心 `listen.corsOrigins` 默认只放行 `tauri://localhost`、`http://tauri.localhost` 与开发服务器 `http://localhost:1420`

## 约定

- ESM only，Node 22+，pnpm
- 凭证只放 .env（已 gitignore），绝不硬编码、绝不提交；任务中心配置里只写 `apiKeyEnv` 环境变量名
- Worker 镜像里的 Claude Code 与 Codex 有意不固定版本（`latest`，2026-11-12 决定），各机器、各次构建的版本可能不同，且重建会复用缓存、不一定升级；排查 Worker 异常（尤其「本机正常、服务器异常」或重建镜像后出现的问题）时先核对两边的 CLI 版本，方法见 `docs/deployment.md`「Worker 镜像里的 CLI 版本」
- 新的无人值守 Worker 不得使用 `--dangerously-skip-permissions` / `--yolo` / `--dangerously-bypass-approvals-and-sandbox`；执行边界由容器与核心代理保证
- 任务中心价格表只填厂商官方单价，仅用于折算费用；模型调用只统计、不限额，不设预算、不因费用拦截（D21），费用失控由中转 Key 额度兜底
- 话题隔离：一个飞书 Thread 绑定一个独立的 CLI 会话，保持上下文连贯

## 错题本

> 踩坑后追加一行：现象 → 原因 → 正确做法。给未来的 AI 和人看。

- 定时网络巡检连续几天输出一模一样的内容（如虚构的 LQ-PC、iPhone 192.168.6.192、写死的 16.57GB 等） → 探针脚本 `scripts/fetch-network-data.ts` 硬编码了静态 mock 字典，且 `SKILL.md` 模板示例被模型原样照抄 → 脚本全面动态读取本机网卡（en0）、TUN隧道、本地代理核心（Clash/Mihomo 127.0.0.1:9090）的实时真实数据与活动连接，并在 Prompt/Skill 明确要求以本机为准、严禁照抄示范模板。

- Docker Worker 里 `git commit` 报 `fatal: not a git repository: /private/var/folders/...` → macOS 的 `/var` 是 `/private/var` 的符号链接，git 在 worktree 的 `.git` 文件里写的是解析后的真实路径，而容器按 `/var/...` 挂载，两边路径对不上 → 挂载进容器的 worktree 与裸镜像一律先 `realpath` 再按真实路径挂载（`src/task-center/git-workspace.ts`）。
- 完整测试里 Docker 测试偶尔被整批跳过、核心偶尔误报「Worker 镜像不存在」 → Docker Desktop 的 containerd 镜像存储偶尔对存在的镜像返回 `No such image`，自检只查一次就下结论 → `DockerCli.unavailableReason` 失败时间隔 2 秒重试，共 5 次再判定不可用（只重试 3 次、间隔 1 秒时仍偶发整批跳过）。后来附上 docker 原始报错确认：守护进程在完整测试并发时会对存在的镜像连续十几秒报 `No such image`，两个 Docker 上下文指向同一守护进程、也没有任何代码删镜像 → Docker 测试文件跳过前再最多等 30 秒。
- 自检持续报「Worker 镜像 agent-os-worker:latest 不存在」，间隔重试也不恢复，研发等 CLI 阶段因此停在「自动执行不可用」 → Docker Desktop（containerd 镜像存储）有时对存在的镜像按标签 `docker image inspect` 持续返回 `No such image`，而 `docker image ls` 能列出、`docker run` 也能正常启动它（根本原因未查明，会反复出现；与上一条并发时的瞬时报错不同）。重新打标签或 `docker run` 一次只能让 inspect 暂时恢复，之前把「重新打标签」当作修复是错的 → `DockerCli.unavailableReason` 按标签 inspect 失败时再用 `docker image ls --quiet` 确认，能列出即视为存在；两者都查不到才判定不可用。
- 总协调 `relate` 测试偶发失败（`dependencyReason` 返回 undefined） → 测试里用 `const [a1, a2] = store.listWorkItems('a')` 取两个任务，`listWorkItems` 按 `created_at, id` 排序，同一毫秒创建的任务按随机 UUID 排序，顺序一反关系的来源与目标就颠倒了 → 测试里取同一毫秒创建的多个对象时按标题或 id 取，不按列表顺序。
- 「拒绝越界请求」测试偶发失败、失败原因写成了被连带关闭的另一条请求 → 同一毫秒创建的请求按 `created_at, id`（随机 UUID）排序，顺序不确定，且失败原因取的是「第一条被拒绝的」 → 列表按 `rowid`（插入顺序）排序；失败原因优先取管理员亲自拒绝的那条。
- 合并门禁里，平台拒绝合并（冲突、分支保护）后阶段反复就绪、反复合并失败 → 批准仍对同一头提交有效，阶段一落到待人处理就被「已批准」立刻放回就绪 → 合并失败时作废这次批准，按同一提交重新开待定审批并在证据里附上失败原因，等管理员处理后再批准。
- 发布门禁测试整个文件卡死（连测试超时都不触发） → 发布运行失败后阶段转待人处理，但批准仍有效，阶段被放回就绪、核验同一个结果，测试里的等待函数立即返回，形成只有微任务的死循环、阻塞了定时器 → 门禁类阶段一旦用掉批准或在用之前就需要人处理，立刻作废该批准（`voidGate` / `voidApprovedGates`），阶段停在待人处理；排查卡死时用 `perl -e 'alarm N; exec @ARGV'` 给命令加外部超时。
- 清理测试里「关闭 PR 失败的同一轮，删除分支把 PR 当成被人重新打开，永久保留了分支」 → 分支保留期为 0 时两条清理同轮到期，删除分支看到的 PR 仍是打开状态 → 同一工作项的关闭 PR 还没完成时，删除分支先不执行（`retention.ts` 的 `runDue`）。
- Codex Worker 执行任何工具命令都报 `bwrap: No permissions to create a new namespace` → Codex 在 Linux 上用内置 bwrap 建 user namespace 沙箱，Docker 默认 seccomp 规则不允许无 `CAP_SYS_ADMIN` 的进程建命名空间（内核本身允许，bwrap 报错里建议的 sysctl 无关；换 root 也一样） → Codex 容器使用自定义 seccomp 规则，只在 Docker 默认规则（moby/profiles@6fe7deb）上放行 `clone` / `unshare` / `mount` / `umount2` / `pivot_root`（少一个 bwrap 都会失败）；不加 `SYS_ADMIN`、不用 `seccomp=unconfined`、不改 `--sandbox danger-full-access`。升级 Docker 后如默认规则变化，按同一做法重新生成。
- 「依赖代理放行越界主机」的 Docker 测试在完整测试里反复超时（60～726 秒后被取消），单独重跑却总能通过 → 测试批准后经依赖代理真实访问外网 example.com，完整测试并发时外网请求变慢或失败，拿不到 200 的假 CLI 会睡 120 秒，远超测试的 60 秒超时 → 越界目标改为宿主机上的本地 HTTP 服务（`127.0.0.1:<随机端口>`，测试代理用 `allowedPorts` 放开该端口），假 CLI 只在被代理拒绝时等待暂停（最多 30 秒），其他意外结果立即失败并打印实际结果，断言附上阶段日志（#125）；修复后连续 5 次完整测试都通过。测试里需要「不在白名单的目标」时用本地服务，不要依赖外网。
- Codex Worker 每轮结束都开一条 `ab.chatgpt.com` 网络越界请求、阶段暂停 → Codex 默认向 `https://ab.chatgpt.com/otlp/v1/metrics` 上报 OTLP 指标（与插件同步是两回事；`analytics.enabled=false` 无效） → Worker 命令加 `-c otel.metrics_exporter="none"`，且必须放在 `exec` 之后（放在 `codex` 与 `exec` 之间不生效）；容器内用假 Responses 接口 + 只记录主机的代理验证一轮内除模型外没有外联。
- 完整测试偶发卡住，从某个文件起后面的文件全都没有输出，单独重跑却都通过（#134） → node 测试运行器要等一个测试文件的子进程退出才输出它的结果（连已通过的也不输出），并按文件顺序输出，所以第一个「没输出」的文件就是卡住的那个。`remote-worker` 的测试环境各自注册 `t.after`，node 按注册顺序执行，最先注册的删临时目录跑在停守护进程之前；守护进程还在写 worktree 时删除报 `ENOTEMPTY`，这个收尾失败后其余收尾不再执行，留下的服务与定时器让进程无法退出 → 测试环境的收尾集中在一个 `t.after` 里按创建的倒序执行（先停进程、再关服务、最后删目录），单项失败也继续，删目录带 `maxRetries`；守护进程的 `stop()` 等运行中的尝试真正结束并断开隧道连接再返回。排查这类卡住：直接 `node --import tsx <文件>` 反复跑，同时挂 `--test-reporter=tap --test-reporter-destination=<文件>` 拿到失败详情，在文件末尾的 `after` 里打印 `process.getActiveResourcesInfo()` 看留下了什么。
- 偃师里点「全部归档」没有任何反应，核心也没收到请求 → 确认用了 `window.confirm`，偃师（Tauri 2）在 macOS 的 WKWebView 里不弹系统对话框，`confirm` 直接按「取消」处理，`alert` 也不显示；纯函数测试覆盖不到 → 桌面端一律用界面内确认（按钮换成「确认 / 取消」，或第一次点击只说明后果、再点一次才执行），结果与错误写在界面上；`tests/desktop-native-dialogs.test.mjs` 禁止在 `desktop/src` 里调用 `confirm` / `alert` / `prompt`。
- 想用自签名代码签名证书让偃师重新构建后不再要求钥匙串授权，结果第二次构建仍弹授权（#138） → 钥匙串条目除了信任的程序列表（按签名规则，自签名也能保持不变），还有分区列表 `partition_id`：带 Apple 团队 ID 的签名登记为 `teamid:<团队>`，没有团队 ID 的（ad-hoc、自签名）只能按每个构建的 `cdhash:` 登记，换构建就要重新授权 → 用带团队 ID 的证书签名（免费 Apple ID 在 Xcode 生成 Apple Development 即可）。排查时用 `security dump-keychain -a` 看该条目的 `partition_id` 一项（不加 `-d` 不会输出密钥值）。
- 部署到 Linux 服务器（Oracle 云 Ubuntu）后，Worker 容器经网关访问模型代理 / 依赖代理一律失败（curl 返回 000），macOS 上从没出现过 → 网关容器经 `host.docker.internal:host-gateway` 连宿主机，Docker Desktop 把它映射到宿主机回环，Linux 上却是 docker0 的 `172.17.0.1`；代理只监听 `127.0.0.1` 时连不上，改监听 `172.17.0.1` 后又被 INPUT 链末尾的 `REJECT --reject-with icmp-host-prohibited` 拒绝 → Linux 上 `modelProxy.host` / `egressProxy.host` 写 docker0 地址，并在 REJECT 之前放行 docker0 上到这两个端口的连接（见 `docs/deployment.md`）；部署后先用内部网络里的容器经网关访问一次 npm 验证。同一次部署里 Ubuntu 自带的 `docker.io` 没有 buildx，`COPY --chmod` 构建失败，需另装 `docker-buildx`。
- 服务器（Linux）上研发阶段一开始就以「worktree 对执行用户只读」申请越界、停在待人处理，macOS 上从没出现过 → 镜像以 uid 1000 的 node 用户运行 CLI，核心用户 agent-os（uid 992）建的 worktree 是 755；Docker Desktop 不按 uid 判断挂载目录的权限，Linux 按宿主 uid 判断 → `pnpm center:worker-image` 改为脚本，Linux 上用 `WORKER_UID` / `WORKER_GID` 把 node 用户换成执行者的 uid / gid，须由运行核心（或守护进程）的用户构建，`acceptance:preflight` 核对镜像用户与当前用户一致。
- 总协调委托跨项目任务时整条消息失败：`messages.1.content.0.tool_use._inputJson: Extra inputs are not permitted` → 中转（vm2api）给无参数的工具调用块附带 `_inputJson: ""`，`discussion.ts` 把模型回复块原样交回下一轮请求，官方接口拒绝未知字段；有参数的工具调用不带它，所以只在先调用无参数读取工具时出现 → 交回前按请求形状重建文字与工具调用块（`assistantContent`），只保留官方请求字段。
- 跨项目资料关联送达后，消费方 Agent 说「资料只有发布结论，没有接口格式」并申请越界，拒绝猜格式 → 来源是带发布的开发任务，`pinContextsFrom` 取「最后完成的阶段」，那是发布阶段，结果只有「已核验：发布到 production 成功」；PC-03 验收的来源是只有报告阶段的任务，没暴露 → 结论改取最后一个由 Agent 完成的阶段（`conclusionStage`，跳过 `CORE_CAPABILITIES`），交付信息仍由「交付」一行给出。
- 服务器（Linux）核心上，派给远端机器的尝试调用模型一律 401「缺少或无效的模型访问令牌」，0 次成功调用 → Worker 入口按隧道连代理时的「本端地址:端口」登记来源，代理按「对端地址:端口」查；代理监听 docker0 的 172.17.0.1 时，Docker 的 `-s 172.17.0.0/16 ! -o docker0 -j MASQUERADE` 把核心连自己的来源改成主机主地址（端口不变），两边对不上；PC-04 验收的核心在 macOS、代理在 127.0.0.1，没暴露 → 隧道连非回环 IPv4 代理时从 127.0.0.1 出发（`proxyConnectOptions`）。排查这类问题：在主机上用 node 起一个监听、自己连自己，比较客户端 `localAddress` 与服务端 `remoteAddress`。同一次排查发现守护进程启动容器用的是核心配置的镜像名而不是本机 `--image`，已改为本机镜像。
