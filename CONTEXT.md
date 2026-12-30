# 领域术语表（任务中心）

> 来源：`docs/superpowers/specs/2026-10-21-swarm-task-center-design.md`。新代码、文档与提示词统一使用这些词；有歧义时先改这里。

## 任务流转

- **项目（Project）**：一个代码仓库及其配置（Issue 轮询、可信来源、阈值、可选 Agent、并发、流水线）。凭证、用量统计、工作区都绑定到项目。
- **候选（Candidate）**：从代码平台收录的 Issue，以 `平台 + 仓库稳定 ID + Issue 编号` 唯一标识。有评分，尚未成为工作。
- **建议区**：未达阈值或来源未授权的候选所在区域，等待管理员批准、拒绝或要求重评。
- **影子模式**：新项目只评分、不自动准入的校准期（2 周或 30 个候选）。
- **工作项（Work Item）**：要完成的一件事，由手动发布或候选准入产生。持有来源、需求版本、阶段模板实例、优先级和交付物。
- **阶段模板**：内置的阶段序列，首版有「开发」「产品分析」「独立测试」三套。
- **阶段任务（Stage Task）**：工作项中的一个阶段，持有所需能力、输入版本、负责人、租约、尝试次数和结果。同一时刻只有一个负责人。
- **执行尝试（Attempt）**：阶段任务的一次运行，对应一个容器和一个 worktree。
- **认领 / 租约（Claim / Lease）**：阶段任务的独占执行权，由核心代表执行尝试持有并续租。
- **修复轮次**：工作项内「测试/CI 失败 → 退回研发」的次数，上限 2 次。
- **阶段产物（Artifact）**：阶段输出，如带版本的产品方案、澄清问题、测试报告、提交引用。
- **来源已更新**：附加在工作项上的标记（不是一个状态），表示开工后来源 Issue 有变化。

## 执行

- **Agent 定义**：`角色 + 引擎 + 厂商 + 模型 + 提示/Skills + 可参与项目 + 并发额度`，只允许原生引擎/厂商组合。
- **Agent 实例**：Agent 定义的一次执行，不共享其他任务的 CLI 会话。
- **Worker**：运行执行尝试的受限容器，无代码平台凭证，出站只经核心代理。
- **远端机器**：运行 Worker 守护进程、执行核心指派的尝试的另一台机器（本机也算一台，名为「本机」）；不访问数据库与代码平台，代码经 git bundle 往返（D24）。
- **模型代理**：注入 API Key、计量 token 并按官方价折算费用（只统计、不限额）的核心组件。
- **依赖代理**：按项目白名单放行依赖下载的核心组件。
- **外部操作**：对代码平台等外部系统的带业务键的写操作，可安全重放。

## 审批与人工决定

- **门禁审批（Gate Approval）**：方案、合并、发布三道门，绑定对象版本；对象变化后旧批准失效；不超时。
- **越界请求（Escalation）**：运行中的越界申请（被拒绝的域名、未通过的改动检查、CI 配置改动、Agent 主动申请），执行暂停等人批准；不超时。
- **操作审批**：旧飞书进程里的 `ApprovalFlow`，300 秒超时自动拒绝，与任务中心无关。
- **需要我决定**：桌面端汇总所有待处理的门禁审批、越界请求和澄清问题的入口。
- **管家（Steward）**：本机管理员用于跨项目看待办、整理意图、直派新工作和跟踪会话的入口。名称与图标只影响显示；管家不是执行会话或项目负责人。
- **管家范围**：读取允许查看项目近况；外发允许按次选择把一条文字交给指定模型；允许托管才能交接主会话；在此基础上另开派发并选引擎，才允许创建会话。文字外发和派发 Webhook 分开授权。
- **意图草稿 / 跟踪约定**：草稿按项目区分用户原话、共同约束和推断。草稿本身不授权执行。手动交接或直派出队时建立跟踪约定，修订另存版本。管家不代批或代验。
- **直派**：把点名项目的明确执行请求送入值守队列，出队后在该项目创建隔离的顶层会话。派发记录关联原话、队列项、会话与约定；完全相同的在途工作复用原记录。
- **暂停托管 / 我来接手**：暂停保留绑定，可手动恢复；接手结束绑定。两者都让旧代动作失效，不终止会话进程，也不撤销已发消息。
- **待决定 / 待核验**：前者是需要人响应的原问题、审批或阻塞；后者是会话已经交卷、结果尚未验收。管家只引导用户回原会话处理。
- **受信检查 / 成果版本 / 验收依据（ST-06）**：管理员在项目侧固定的检查定义（首版仅 JS `node:test`，记录基线哈希、必需用例与可选 `artifactPaths`，区分黑盒隔离与同进程可受影响）；成果版本合并仓库根工作区树与 `artifactPaths` 哈希；验收依据展示逐条要求的实测结论、缺口风险、历史原版与受控 `refId` 只读预览。只判定、不代验，绝不执行 AI 自述报告里的命令。
- **管家决定区 / 合并询问（ST-05）**：汇总获准项目的原生审批、方案待批与提问；审批走原生接口、强制「只允许这一次」并完整呈现工作区与安全红线；仅跨项目同主题普通询问支持合并一次答复与已定约定自动答复（`actor: 'steward'`，不计入人工介入）。
- **定向返工 / 续办占位 / 授权内自主验收（ST-07～ST-08）**：基于当前版本明确缺项向原会话定向发起有上限（≤2 次）自动返工，同失败签名自动止损，占用独立 `steward_continuation_slots`；仅当项目显式开启代验授权、全部客观项黑盒 `verified`、零主观项且无在途子任务/反馈时，由管家执行原生验收并保全 ≤48 KiB 脱敏验收依据（不存 patch/凭据，不计人工介入）。
- **成果审阅 / 版本绑定反馈（ST-09）**：在管家主区展示样例与成果列表，同位置切换上一版/当前版保锚点（偏移 ≤2 CSS px），由服务端实算局部变化与相对上一版/上次保留版的意外回归；反馈绑定 `artifact_version` 与目标锚点，使用独立 `owner_kind: 'result_feedback'` 槽位且保留样例绝不扩权或代验；预览沿用受控 `preview-refs` 与沙箱宿主机，绝不将项目 HTML 注入驾驶舱。
- **共享背景记忆（ST-10）**：按 `host_id` + 规范目录 + `read` 授权隔离的项目决定、纠正、个人偏好与事项约束，仅限本机管理员新开普通会话首轮 `attempt=1` 以随机 nonce 只读围栏注入（不改变权限、接管态或介入统计）；删除即硬删明文并留哈希墓碑防重复导入复活。
- **安静护航 / 专注静默 / 分通道去重（ST-11）**：以零 Node 依赖共享 `attention-key.ts` 统一管家动态、桌面系统通知与移动推送中继的对象键与紧急优先级；`steward_attention_seen` 按 `(host_id, dedup_key, channel)` 分通道隔离，仅对活跃托管会话静音可等待弹窗，普通会话与旧客户端通知策略不变；游标循环分批排空并自愈裁剪缺口/备份回滚，休眠/模型异常/额度耗尽/核心不可达均诚实展示上次核对时间与接手路径。
- **可追溯历史学习与遗忘（ST-13）**：在获准可读项目内按增量游标（会话/文档/代码变更/反馈）沉淀带来源版本、冲突、有效期与预算上限的理解，与协作 Dream Mode 独立控制；召回结果显式声明不可作派发授权（`canAuthorizeDispatch: false`）；纠正、撤回、遗忘条目/来源或撤权后立即清空派生缓存并写入防复活墓碑，中途断电从上次游标续扫不重读整库。
- **项目级一次纠偏（ST-14）**：对获准管理项目下发带版本号与幂等键的纠偏约束（如「只修稳定性」），按目标工作类型区分受限/未受影响/用户已接手跳过/失联需人工处理，单目标失败不阻塞其余，实时联动 ST-04 派发与 ST-08 代验拦截受限工作，绝不触及其他项目或用户手开普通会话，旧版晚到标 `superseded` 不推进。
- **判断容量感知调度（ST-15）**：开工前综合核对精确复用、共享未确认风格组（先做 1 项 `admitted_pilot` 样例、其余 `deferred_sample`、无关 `auto_verifiable` 并行）、待人决定/主观审阅 WIP、手工会话优先、并发与每日预算，未知额度下绝不假设无限（默认保守限流），释放后按优先级与 FIFO 确定性推进无饥饿。
- **有边界长期托管职责（ST-16）**：仅由用户在项目菜单「长期托管…」或显式指令开启，普通目标达成即停绝不自动升级；事件驱动且静默零模型调用；授权内新回归经 ST-04 一层直派至多一次真实顶层会话（项目负责人会话数恒为 0）；重复建设建议复用、越界机会只给建议、永不接手用户手开会话；过期、暂停、撤权或超预算后重启与重放旧事件绝不复燃。
- **跨端受限成果视图（ST-17）**：面向已配对 `mobile_cockpit` / `remote_desktop` 设备的独立增量受限契约（`/api/v1/companion/results*`、`GET /open/companion/result/:id`、脱敏 `companion.result.updated` SSE）；由本机管理员按设备与项目粒度显式授权，严格隐藏本机路径与本地文件，`/api/v1/steward/*` 管理面恒返 403；跨端处理受版本绑定与单次消费唯一约束，一端落定后其余端立即失效（409）。

## 总协调（PC-01）

- **协调对话**：管理员选择一个或多个获准项目的讨论入口，消息持久化并顺序处理；不是新的执行事实来源。
- **协调动作**：绑定来源消息的发布任务或提交待审方案请求，登记后重试复用原内容与结果。
- **协调用量**：绑定对话、消息和连接的模型调用；不归属虚假项目，全局汇总包含它，各项目汇总不变。
- **输入版本／控制版本**：工作项要求与控制的版本标识，旧任务默认为 1。控制版本在收到运行中纠正时加 1，之前认领的尝试据此判为过期；输入版本在要求载入时加 1，记在每次尝试上。

## 运行中纠正与任务关系（PC-02～PC-05）

- **追加要求（指令）**：给正在执行或受阻的任务补充约束或改变方案。先阻挡旧方向（控制版本 +1、暂停认领），确认旧执行退出后才载入；「已收到 / 正在暂停 / 等你批准 / 已载入 / 已核验」都有记录，「已载入」不等于已完成。已合并或已完成的任务不倒退，改建**修正任务**。
- **迟到结果**：被纠正取代的旧尝试之后才回来的完成、失败或待人处理；只留作历史，不推进任务。
- **停止回执**：远端机器确认容器已停止后对停止命令的回答，只认原机器、原尝试、原控制版本；与结果上传是两条路径。
- **机器绑定**：任务只在指定的远端机器上执行研发等 CLI 阶段；机器离线就等，不改到本机或别的机器。
- **任务关系**：`context`（资料关联）把来源任务完成后固定版本的结论交给目标，不阻止执行；`depends_on`（前置依赖）让目标等来源完整完成。可以跨项目；旧的同项目 `dependencies` 语义不变。
- **送达 / 采用**：资料被目标的某次尝试载入是「已送达」；目标在结果里声明 `CONTEXT_USED` 才是「已采用」。
- **后台跟进**：关联任务失败或待人处理却没有具体决定时，协调 Agent 只读地补一条「原因 / 证据 / 推荐」，不执行任何写动作。
- **协调暂停**：停止调用协调模型与回流，用户消息照常排队；任务中心与 Worker 照常运行。
- **介入标签**：管理员消息的催办、背景转述、审批、故障介入、其他；用来统计人工介入，不要求逐句标注。

## 驾驶舱自主协作与主从子会话（CD-01～CD-06）

- **自主协作（Session Collaboration）**：本机驾驶舱主会话按需开启的能力（`work_items.collaboration_json`），允许主 Agent 通过零网络 File-Box 轻 CLI（`yanshi-collab`）在 Claude Code / Codex / `agy` 之间自主委派子任务并接收回传结果，不污染用户配置目录。
- **协作子会话（Delegation Child Session）**：主会话委派的隐藏 `template='session'` 子工作项（`parent_work_item_id` 指向主会话）。共享工作区，不注入协作环境，嵌套深度 = 1。启动、审批和恢复时都继承主会话当前档位，用户单独收紧或接管优先。默认 `readonly`（同轮并发最多 3 个），支持串行互斥 `write` 与 `--continue <delegationId>` 复检续接。全量下，验证脚本和夹具可在本委派专用临时目录内跨轮复用、清理，不改变仓库写入范围。
- **File-Box IPC**：建立在父会话控制目录（`collab-ipc`，权限 `0700`）内的原子文件（`.req.json` / `.res.json` + 每尝试随机 `nonce`）通信通道，穿透 Codex `workspace-write` 沙箱无网络限制并统一支持三引擎。
- **非阻塞唤醒屏障（Wakeup Barrier）**：主会话发起委派后即结束本轮不占线程；核心等待父轮结束且本批全部活跃子任务进入终态后，在 SQLite 事务内按 `delivered_to_parent=0` 原子认领一次并自动唤醒父会话（兼容休眠与核心重启幂等恢复）。
- **只读越权检测（Readonly Breach Detection）**：子任务执行前后分别采集工作区 Git tree 快照（`beforeTree` / `afterTree`）；若 `readonly` 子任务产生任何文件改动，记录 `readonlyBreachFiles` 并在主区、右侧分屏及父回传中标红预警。
- **双向冒泡审批（Bidirectional Bubbling Approval）**：主会话「全量放开」时，宿主按红线检查后放行普通工具；Agent 控制的子会话跳过普通方向题，不代答、不视为批准，无法自行决定时回传主 Agent。仍需人工处理的审批和提问，同时呈现在主对话输入框上方与右侧分屏子会话 Tab，任一侧处理后双侧即时消失，并按 `delegation_approval` / `delegation_question` 记入父会话介入统计。
- **自动协作记账（`auto_delegation`）**：独立于人工介入的统计类别，记录单链自动委派与回流次数，**不计入**北极星人工介入总数（`called + proactive`）。
- **自主协作 2.0 弹性粒度与四大安全红线（CD2-01～CD2-05）**：保留完整显式专家/范围/上限控制权的同时，选中「兜底校验 / 双引擎复核」默认仅对本轮生效（`strategyScope: 'turn'`，经 `turnBinding` 消费并在本轮协作闭环后原子还原至 `returnAfterTurn`），显式提供 `仅本轮 | 持续每轮` 切换；主对话流零事后按钮且单轮态不弹漏检噪音；「按需自主」由模型依据重大改动/用户提及/复杂卡点自主介入并自动继承用户底盘专家配置（支持 `--reason` 透出介入契机）；执行底座新增 `delegation-safety.ts` 与子会话审批代理模式（Claude `default` + stdio 代理、Codex `on-request` 代理、`agy` 回调+Prompt+快照纵深防护），全量放开仍保留破坏本地文件与历史、权限与目录越权、敏感凭据与隐私、显式预确认与同链循环熔断。轻量模式全量时，普通写任务无需逐次启动确认；全流程免确认写委派须开启 `allowPlanWriteDelegation` 且绑定已批子任务，全量下复检和接力仅复用同一方案版本、同一授权范围。
- **自主协作 v4 全流程弹性闭环（设计见 `docs/superpowers/specs/2026-12-21-cockpit-collaboration-v4-design.md`）**：在保留默认轻量模式（`lifecycleMode: 'standard'`）的基础上新增可选「全流程闭环（`lifecycleMode: 'full_cycle'`，支持 `仅本轮 / 持续生效`）」，将自主协作贯通「分析与方案论证（跨引擎只读方案质疑 + 机械风险门控）→ 执行落地（单 Worktree 主 Agent 串行把控 + `plan-step` 子任务进度同步）→ 独立验收与交付（测试命令实证 + v3 独立复核 + `deliver` 本地验证态或本地 `armil/<slug>` 分支整理，绝不 `git push`）」，持久化于 SQLite v73 `session_collaboration_lifecycles`，并经 `POST /api/v1/stages/:id/collaboration/plan-decision` 与 Push Relay 贯通桌面端与移动端审批。
- **开放式多 Agent 接入平台（MA-01～MA-05，设计见 `docs/superpowers/specs/2026-12-11-multi-agent-platform-design.md`）**：彻底解除三引擎写死枚举（SQLite `v67` 迁移与 `EngineId` 开放化），通过四协议底座（`claude-stream` / `codex-rpc` / 通用 `UniversalAcpDriver` v2→v1 协商 + `agy-extension` / 轻量原生 `PiRpcDriver`）与声明式 `AgentLaunchSpec` + `EngineCapabilities` 统一纳管 33 款国内外主流 CLI（含 `dsh / codebuddy / mcode / zcode / qoder / qwen-code / kimi / mimo / iflow / trae / omp / pi / gemini-cli / opencode / cursor / copilot` 等）、官方 ACP Registry 只读发现与任意自定义 ACP / Pi-RPC 命令；父会话自动挂载零网络本机 stdio MCP（`scripts/cockpit/yanshi-collab-mcp.cjs` 复用 File-Box IPC，子会话机械深度=1），`delegation-safety.ts` L2 红线穿透 `bypassPermissions` 接入通用 ACP 宿主审批网关（协作子会话不下发原生 bypass 模式，Pi / OMP 诚实标注 L3 快照兜底并在扩展触发 `extension_ui_request` 时同样拦截），支持异构跨 Agent 交接能力预检（`handoff-preflight`）与无原生续接自动摘要降级（独立 `skipNativeResume` 标记不污染目标模型）、`collaboration_presets` 分工预设以及桌面端双栏 Agent 接入中心重设计（iOS `/api/v1/*` 全程增量零破坏兼容）。
- **运行中引导队列与轮内插队（MF-01～MF-02，设计见 `docs/superpowers/specs/2026-12-16-cockpit-mid-turn-steer-and-queue-design.md`）**：以 SQLite `v71`（`session_queued_inputs` / `session_queue_state`）托管输入框上方待发送队列（支持编辑、撤回、置顶、空输入框 `↑` 召回与逐条顺序派发及 5 大安全停顿守卫），并按声明式 `EngineCapabilities.midTurnInput` 诚实分层：`native-steer`（Codex `turn/steer` / Claude 运行中 stdin 注入 / Pi-RPC `streamingBehavior: 'steer'`）、`interrupt-redirect`（Antigravity 与通用 ACP 的无损打断接力 + 10s 超时回滚）与 `queue-only`；轮内注入消息经回放解析器记录 `insertedAfterStepId` 原地穿插渲染在对话流对应步骤下方。

## 外围

- **控制核心**：常驻的任务中心进程，是唯一的事实来源（SQLite）。
- **核心运行时自省与平滑重启（`CR-01`～`CR-04`）**：`GET /api/v1/health` 透出 `runtime`（包版本、`schemaVersion`、`buildCommit`、`pid`、`managedBy`、`codeUpdatePending`、`configRestartRequired`）；桌面管理员可经 `POST /api/v1/core/restart` 优雅退出并由托管进程（`launchd`/`systemd`/`docker`/`sidecar`）自动拉起新版本（移动端 `403 DESKTOP_ONLY`、运行中会话需行内确认 `force: true`、非托管模式 `409 CORE_MANUAL_MANAGED`；同机首次从旧核心升级可走 Tauri 零参数窄命令 `restart_local_launchd_core`）。
- **无人值守异步任务队列与出站 Webhook 原语（支柱 3，设计见 `docs/superpowers/specs/2026-12-21-unattended-session-queue-and-webhooks-design.md`）**：SQLite v74 持久化异步队列（`session_intake_queue`）、三层项目锚定路由规则（`intake_routing_rules`）、带 SSRF 防护与 HMAC-SHA256 签名的通用出站 Webhook（`outbound_webhooks`）及 `pnpm center:enqueue` CLI；出队自动创建独立 Worktree 驾驶舱会话并默认启用 v4 全流程闭环，`awaiting_human` 释放并发槽位防饿死队列；核心保持零厂商绑定，飞书 / GitLab 等通过外部轻量桥接接入。
- **代码平台适配器**：用平台中立语义封装 GitHub（以后还有 GitLab）的读写。
- **通信通道（Channel）**：对外通知的适配器，飞书是其中之一；首版只出站。
- **指挥台**：macOS Tauri 桌面端，只负责观察、发布、配置和审批，不托管调度。
