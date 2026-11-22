# 偃师驾驶舱：实施切片

日期：2026-11-20

2026-11-22：**CK-01、CK-08 与 CK-10 均已实机验收完成。** CK-01 打包 Tauri 的真实流程已由代理走通并获用户确认；CK-08 实机终端交出、防双写、两轮补读、同会话接回与复述验收均已通过（见 [CK-08 终端交接验收](../acceptance/2026-11-22-ck08-terminal.md)）；CK-10 已改用原生 `UNUserNotificationCenter` 桥并在打包应用收到三类通知及点击回跳，获用户确认。CK-11 活跃长轮次增量回放缺口已修复。

状态：推进中。Issue #192～#206 已建（2026-11-20）。P1 控制核验已收口并选择 ACP：假模型证明 ACP 支持并发 prompt 排队、取消当前轮后续接、宿主权限回调、`allow_once` / `reject_once` 的文件副作用及运行中切换模式；stream-json 虽按行成轮并保留上下文，但已测默认模式没有宿主审批回调，`SIGINT` 会结束 CLI。agy 与 Magpie ACP / 顶层 CLI 共用隔离 conversation 与 transcript 历史；Magpie 自定义模型没有进入 ACP 实际请求，因此 CK-07 模型选择验收未通过。不同 cwd 的工具实际执行目录、Antigravity 桌面共享与其他活跃写入方互斥仍未证实。P3 已核实；CK-01 的代码、自动核实、真实桌面流程及首次用户界面确认均已完成，2026-11-22 验收通过；CK-02 的核心重启接回、进程中断续接、PID 身份核对、孤儿清理与驾驶舱续接按钮已自动核实通过；CK-03 已完成自动验收；CK-04 已完成五类本机介入统计、复盘和分类更正，含 CK-09 的原子转交记账；CK-05 的独立 relay 快照、持久化 tree、按轮增量 / 当前累计及逐文件抽屉已自动核实，真实窗口待 HITL；CK-06 的 Codex 本机通路、原生模式、恢复、终端补读与组件交互已自动核实，真实窗口和桌面共享待 HITL；CK-07 的 agy ACP 本机核心通路已实现并由假 ACP 服务自动核实（终端轮次补读与同 relay 接回已自动核实，真实桌面交接仍待完成）；CK-08 的等待 / 打断 / 空闲交出、活跃终端进程保护、macOS 自动打开终端、终端 JSONL 补读、同会话接回与复述均已自动及实机核实通过；CK-09 的完整快照转交、首条协议输入、来源不变及幂等重试已自动核实；CK-10 已改用 macOS 原生 `UserNotifications.framework` 桥（保留非 macOS 的 Tauri 插件回退）并完成 `#FEAC1E` 三类等我横幅与点击回跳的打包实机验收；CK-11 已落地长输出预览 / 展开、服务端最近轮摘要、游标历史页、解析缓存、已结束搜索、左栏方向键，以及 Claude / agy 活跃轮按行游标增量回放。证据见 `docs/acceptance/2026-11-20-cockpit.md` 与 `docs/superpowers/specs/2026-11-20-cockpit-verification.md`。

总设计：[偃师驾驶舱：本机多 Agent 收件箱与两周自用试用](../superpowers/specs/2026-11-20-cockpit-design.md)。下文「设计稿第 N 节」均指它。

2026-11-21 cwd 补充核验：两个反向 cwd 组合均能执行 `pwd -P`，agy 1.5.12 的工具执行目录固定在会话创建时的 worktree，不受 `session/load.cwd` 或 ACP 进程 cwd 改写；Antigravity 桌面共享与其他活跃写入方互斥仍待核实。

2026-11-21 接回保护补充：macOS 上按 session id 检查 agy conversation SQLite DB 的 `lsof` 持有者；外部 ACP 进程打开 DB 时拒绝接回，关闭后恢复可用。该保护不把 presence lock 或 ACP argv 当成可靠互斥依据。

本页首段的“其他活跃写入方互斥仍未证实”是补强前摘要；当前自动证据已覆盖不含 session id 的外部 ACP 进程，仍未覆盖 Antigravity 桌面端本身。

2026-11-21 P1 收口：控制协议选择 **ACP**。隔离假模型证明 ACP 支持宿主工具审批、只取消当前轮且进程可继续、运行中切换模式；stream-json 虽能按行分轮和保留历史，但已测默认模式没有宿主审批回调，`SIGINT` 会结束 CLI。Magpie ACP 与顶层 CLI 共用隔离历史，但 Magpie 自定义模型没有进入 ACP 实际请求；因此 CK-07 的控制通路按 ACP 继续，Magpie 模型选择仍是未满足的验收项。详情见核实 spec 与验收记录。

## 交付目标与顺序

用户在偃师里派活给 Claude Code / Codex / agy，被叫回来处理审批或回答问题，读它们做了什么、改了什么，然后验收或转交；再用两周自用试用的介入数据决定工厂先自动化什么。

| 切片 | Issue | 可演示的结果 | 类型 | 前置 |
| --- | --- | --- | --- | --- |
| P1 | #192 | agy ACP 结构化控制的核实结论 | AFK | 无 |
| P2 | #193 | Codex 会话在 ChatGPT 桌面端可见性的核实结论 | HITL | 无 |
| P3 | #194 | 用户真实环境下 Claude Code 审批路由的核实结论 | AFK | 无 |
| CK-01 | #195 | Claude 会话从新建、按轮阅读、回答到验收，在驾驶舱里走通 | HITL | P3 |
| CK-02 | #196 | 核心重启后正在跑的一轮不中断、界面接上；进程不在时能接着会话 | AFK | CK-01 |
| CK-03 | #197 | 工具审批、打断与三层权限模式（Claude） | AFK | CK-01 |
| CK-04 | #198 | 介入按类自动记录、顶栏今日计数、复盘查询 | AFK | CK-03 |
| CK-05 | #199 | 只读的改动视图：每一轮与起点到现在 | AFK | CK-01 |
| CK-06 | #201 | Codex 在驾驶舱里有同样的读法与操作 | AFK | CK-03、CK-08、P2 |
| CK-07 | #202 | agy 在驾驶舱里有同样的读法与操作 | AFK | CK-03、CK-08、P1 |
| CK-08 | #200 | 逃生口先交出、可接回（Claude） | AFK | CK-02 |
| CK-09 | #203 | 一键把结果交给另一个 Agent | AFK | CK-04、CK-05、CK-06 |
| CK-10 | #204 | 进「等我」时发 macOS 通知，点击定位到会话 | AFK | CK-01 |
| CK-11 | #205 | 日常使用打磨：快捷键、已结束搜索、长会话与长输出 | AFK | CK-01 |
| CK-12 | #206 | 两周自用试用与复盘 | HITL | CK-04、CK-08、CK-09、CK-10 |

```
P3 → CK-01 ─┬→ CK-02 → CK-08 ─┬→ CK-06 (+CK-03, P2) ─┐
            ├→ CK-03 ─┬→ CK-04 │                      ├→ CK-09 (+CK-05)
            │         └────────┴→ CK-07 (+P1)         │
            ├→ CK-05 ─────────────────────────────────┘
            ├→ CK-10
            └→ CK-11
CK-04 → CK-09
CK-04、CK-08、CK-09、CK-10 → CK-12
```

- 门槛按引擎各自等探针（设计稿第 4 节）：P2 等用户手动确认期间，Claude 的通路可以先做。
- 每片含核心、接口、桌面端与对应测试，不拆成只交后端或只有页面的空壳；涉及的模块同步更新 `CLAUDE.md` 的模块地图，产品事实变化时更新 `desktop/PRODUCT.md`。
- CK-01 改动最多（核心、relay、模板、新首页）。拆开的话前一半没有界面、演示不了，所以不拆。
- 本计划授权的是设计。开始实现后仍按当时授权处理 Git 提交、远程 Issue、真实模型调用与发布；不从本文件推导这些权限。

2026-11-21 只读核对 GitHub：#192～#206 均为 OPEN，创建于新加坡时间 2026-11-20 01:48。#203 正文的 Blocked by 仍只列 #199、#201，漏掉本计划已有的 #198；实施以 CK-04、CK-05、CK-06 三项前置为准，尚未修改远端 Issue。

## P1：agy ACP 结构化控制核实

沿用 PC-07 的方法（`scripts/probes/pc07/`，以 CLI 实际发出的模型请求为准）。逐项见设计稿第 4 节 P1 的 1～7 项：运行中追加、只打断一轮、`session/request_permission`、`session/load`（工作目录、与 `agy --conversation` 及 Antigravity 桌面端是否同一份会话）、`session/set_mode`、stream-json 模式对比、经 magpie 启动的会话存储。

- 先确认 `GOOGLE_GEMINI_BASE_URL` 能把 agy 指向 `fake-model.js`。不能的话要用真实账号跑最小提示，**先征得用户同意**，此时本片转为 HITL。
- 已完成假模型烟测与若干控制核验：`agy 1.5.12` 在 macOS sandbox 内通过 ACP 建立会话、切换模式、提示、排队并发 prompt、取消当前轮后续接，以及响应 `session/request_permission`；sandbox profile 加入最小 PTY 规则后，允许的命令创建了目标文件，拒绝的命令没有创建文件。
- `node scripts/probes/cockpit/agy-acp-session-load.mjs` 在临时 HOME、localhost-only fake-model 下核实：新 ACP 进程以同一 worktree `session/load` 后，实际模型请求包含首轮历史；`agy --conversation <id>` 使用相同隔离存储与 `modelProvider: gemini` 后，正常完成并向 fake-model 发送包含 ACP 首轮和第二轮标记的请求。新增两个反向 cwd 组合，均成功执行 `pwd -P`，工具只在会话创建时的原 worktree 产生副作用，不受 `session/load.cwd` 或进程 cwd 改写。探针未访问真实模型或公网。
- `node scripts/probes/cockpit/agy-stream-json.mjs` 核实 `--input-format stream-json` 在第一条请求运行时收到第二条 NDJSON 输入后，将两行分别处理为两个成功轮次；第二个模型请求保留首轮上下文。该模式不会把第二条输入合并进当前模型请求。
- `agy-stream-json.mjs` 的扩展回放了 `run_command`：默认模式下输出工具权限拒绝而不是宿主审批，未创建临时文件；对延迟响应发送 `SIGINT` 后输出中断错误并退出码 1，不能在同一进程继续。`agy-magpie-session.mjs` 核实 ACP 与 Magpie 顶层 CLI 共用 conversation / transcript 历史，但 ACP `session/set_config_option` 和 CLI `--model` 均不能选中 Magpie 自定义模型，顶层 Magpie `-p` 才使用所选模型。
- 已核实 ACP 与 Magpie 顶层 CLI 共用隔离 conversation / transcript 历史；新增 cwd 对照探针确认 agy 1.5.12 的工具执行目录固定为会话创建时的 worktree，不被 `session/load.cwd` 或进程 cwd 改写；macOS 接回前以 conversation DB 的 `lsof` 持有者拒绝外部 ACP 双写。Magpie 自定义模型仍未进入 ACP 实际请求，CK-07 的模型选择验收未通过。仍待核实：Antigravity 桌面端会话共享。结论与边界见 `docs/superpowers/specs/2026-11-20-cockpit-verification.md`。
- 产出：可重跑的隔离探针与核实结论文档；P1 控制协议选择 ACP，不以 stream-json 代替。

## P2：Codex 会话在 ChatGPT 桌面端的可见性

逐项见设计稿第 4 节 P2 的 1～4 项：`thread/start` 建的会话是否出现在 ChatGPT 桌面端并能接着对话、反向 `thread/resume` 能否接回、是否共用 `~/.codex`、下一轮 `turn/start` 改审批策略是否生效。

- 第 1、2 项需要用户在桌面端手动确认（HITL）。不成立时，Codex 的逃生口退到终端 `codex resume <id>`。
- 2026-11-21 机器核实：`node scripts/probes/cockpit/codex-session.mjs` 在本机 0.171.0、隔离 HOME / CODEX_HOME 和 localhost-only 假模型下通过审批策略 `on-request → never → on-request`、同 id 的 app-server → `codex exec resume` → app-server 历史往返，以及第二个 app-server 被活跃 writer lock 拒绝。只输出 rollout 字段与类型，不读取真实用户会话；ChatGPT 桌面端可见性仍待 HITL，P2 未标完整。
- 产出：探针脚本与结论，写进同一份核实结论文档。

## P3：用户真实环境下 Claude Code 的审批路由

逐项见设计稿第 4 节 P3 的 1～4 项：`--permission-mode auto` + `--permission-prompt-tool stdio` 下要问的调用是否以 `can_use_tool` 交给驾驶舱；Pebrel 的 `PermissionRequest` hook 在不经 Pebrel 启动的会话里会不会代答；`set_permission_mode` 在 auto 与其他模式之间切换；`--append-system-prompt` 注入的状态行是否稳定写出。

- 用用户真实的 `~/.claude`（这是驾驶舱的实际环境），模型可以先用假模型；只有 Pebrel hook 的行为必须在真实环境核实。
- 产出：探针脚本与结论；Pebrel hook 会抢答时，写明驾驶舱启动时用 `--settings` 关掉它，还是请用户调整。

## CK-01：第一条通路，Claude 会话从新建到验收

**用户故事：** 我在偃师里选 Claude、写下目标，它在独立的 worktree 里开工；我能按轮读它做了什么，它问我时我回答，它说做完了我点验收通过。

### 实现范围

- 配置 `executor: 'local'`：核心不需要 Docker、GitHub App，不创建模型代理与依赖代理（设计稿第 9 节）；Docker 自检与 Worker 入口已按执行器跳过。
- 「会话」模板（设计稿第 7 节）：单阶段、不走分类，创建时指定 Agent；阶段从一开始就按接管处理，调度器不判静默超时、不计单次时长上限。
- 本机执行器：在偃师仓库之外的固定目录为每个任务建 worktree 与分支；沿用 `docker/worker/agent-os-relay`，以脱离核心的进程启动 Claude Code（`--input-format stream-json`，预先指定 `--session-id`，auto 模式，用户真实的 `~/.claude`），输出写这次尝试的日志文件，核心按控制目录写输入、跟随日志读输出。
- 状态行（设计稿第 5.7 节）：注入约定，核心按最后一行归类为「问你」「待验收」或「等你」；Pebrel hook 按 P3 结论处理。
- 会话记录接口：按轮给出你的消息、过程步骤（说话、读、搜索、改、命令、其他，从 `activity.ts` 的 `parseActivity` 扩展）、结论与用时。
- 偃师：默认首页改为驾驶舱，顶栏有「工厂」入口进入原大厅；左栏「等我」（按已等时长排序，红色）与「运行中」（信号蓝）；右边是会话头部、按轮的对话流（跑完折成「用时 … ›」、正在跑的「正在运行 … ⌄」实时展开、结论用 Markdown 完整显示，Markdown 渲染用打包的本地库）、输入框（运行中追加要求，等你时回答）、「验收通过」；没选会话时右边是新建。视觉遵守 `desktop/DESIGN.md`。

### 验收

- [x] 没有 Docker、没有配置 GitHub App 时，`executor: 'local'` 的核心能启动，不监听两个代理端口；`executor: 'docker'` 的行为不变。
- [x] 新建一个 Claude 会话：worktree 与分支建在偃师仓库之外，relay 与 Claude Code 在核心之外的进程里运行，用的是用户真实的 `~/.claude`。
- [x] 对话流按轮显示；展开一轮能看到每个工具调用的输入与输出，连续的只读操作合成一组；正在跑的一轮实时更新，跑完自动收起，只留结论。
- [x] 一轮结束按状态行归类，进「等我」；没写状态行时显示「这一轮结束，等你」。
- [x] 运行中追加的要求与等你时的回答都送达 Agent；点「验收通过」后会话结束。
- [x] 顶栏「工厂」进入原大厅，原页面行为不变。
- [x] 测试：本机执行器（用假 CLI 回放）、状态行解析、会话模板不走分类、看门狗不判静默；桌面端纯函数（分组排序、轮次折叠）。
- [x] 代理在打包后的 Tauri 窗口完成真实 Claude 任务与 Codex 转交复核，检查按轮/累计改动、亮暗界面和 600px 窄窗（2026-11-22）。
- [x] 用户在偃师里看过真实渲染（HITL；2026-11-22 在本聊天确认“确认使用了。”）。

**主要落点：** `src/task-center/config.ts`、`main.ts`、`templates.ts`、`scheduler.ts`、新增本机执行器模块；`activity.ts`、`api-contract.ts`、`http.ts`；桌面端新增驾驶舱的纯函数与 `ui/` 组件、`app.ts` 路由、`styles.css`。

## CK-02：核心重启后接回会话

**用户故事：** 我合并了偃师的改动、重启核心，正在跑的会话不受影响；万一 Claude 进程没了，我能带着上下文接着这次会话。

- 核心启动时按 pid + 启动标识（`src/core/process-identity.ts`）核对每个 relay；还活着的从日志与控制目录接回，正在跑的一轮不中断。
- relay 或 CLI 不在了：会话标「已中断」，「接着这次会话」在同一 worktree 以 `--resume <会话 id>` 接上（PC-07 第五片的续接，新尝试记 `resumed_from`）。
- 不属于任何活动会话的 relay（孤儿）被识别、清理并记录。

### 验收

- [x] 一轮执行中重启核心：CLI 不退出，重启后对话流接上，输入送达序号连续、没有重复。
- [x] 杀掉 relay：会话显示「已中断」，「接着这次会话」后请求里带着之前的上下文。
- [x] pid 被无关进程复用时不会被误认为 relay；孤儿 relay 被清理。
- [x] 测试覆盖上面三种情况。

2026-11-21 补强：验收后旧核心在结算前停机，relay 在停机期间零退出，新核心按 PID 身份核对、必要的残留清理和最终回执回填完成；不重启 CLI、不增加尝试。测试另覆盖清理期间才出现最终回执、非零退出与未验收不算完成。

## CK-03：工具审批、打断与权限模式（Claude）

**用户故事：** Claude 要做 auto 模式判定需要问我的事时，它停下来等我批准；我能随时打断这一步；我能按 Agent、按任务、在会话中途调整权限模式。

- auto 判定要问的调用以 `can_use_tool` 交给核心，桌面端在对话流底部、输入框上方显示红色审批卡片（「允许这一次」「拒绝并说明」），不折进过程里；允许只放行这一次。
- 「打断」：只结束当前一轮，进程不退出；被打断的一轮不算失败（沿用 `TurnTracker`）。
- 权限模式三层（设计稿第 6 节）：设置里按 Agent 设默认（auto）、新建时可改、会话中经 `set_permission_mode` 切换；每次切换记一条事件，切换本身不算介入。不使用跳过权限的参数。

### 验收

- [x] 一次要问的调用：允许后执行，拒绝后不执行、说明送达 Agent。
- [x] 打断后进程仍在、可以继续对话；这一轮不标失败。
- [x] 三层权限都能改，会话中切换后下一次工具调用按新模式审批；切换事件可查。
- [x] 驾驶舱的会话里，用户的 hook 不会抢走审批（按 P3 结论）。
- [x] 测试覆盖审批往返、打断与模式切换。

## CK-04：介入计数

**用户故事：** 我一眼看到今天被叫了几次、主动出手几次、逃生几次；试用结束时能按类、按模式、按 Agent 复盘。

- 介入记录表（设计稿第 7 节）：类别（被叫 / 主动 / 验收 / 转交 / 逃生）、子类（工具审批单列；PC-05 的 `approval` 归被叫，其余标签默认归主动）、当时的权限模式、工作项与尝试、时刻、可选原因。
- 自动判定按设计稿第 3 节；不计入的有：发起任务、查看、切换权限模式、逃生后接回、补进来的在别处的轮次。
- 状态归类可以在这一轮的标签上手动改（「问你 ▾」），记事件，计数按改后的类别算。
- 顶栏今日计数：被叫 · 主动 · 逃生（按本机自然日）。
- 复盘查询接口：按时间范围给出按类别、子类、权限模式、Agent 的汇总与每任务平均。

### 验收

- [x] 设计稿第 3 节表里的每一类都有一个自动判定的测试用例，不计入的操作不产生记录。
- [x] 手动更正归类后，计数随之变化，原归类与更正都可查。
- [x] 顶栏计数与复盘接口的数字一致。

## CK-05：改动视图

**用户故事：** 不开编辑器，我也能看到这一轮改了哪些代码、这个任务从起点到现在一共改了什么，在这里决定验收。

2026-11-21 自动验收通过：独立 relay 在发布每轮结束前保存完整 tree，相邻轮次增量与任务起点至当前工作区的累计改动分开。tree 由专用 Git refs 固定，包含未提交内容，可供 CK-09 生成转交提交。核心重启不再重采历史；旧轮次没有快照时明确显示不可重建。真实窗口检查仍随 CK-01 的 HITL 保留。

- 每一轮结束时由独立 relay 用临时 index 写出 worktree tree，不改真实 index、工作区与分支；Claude 的 UserPromptSubmit 回调阻挡下一轮，agy 的 prompt 排队，核心停机或批量读到多轮输出时仍保留边界。
- 一轮有改动时，结论下面显示「改了 N 个文件 +a −b ›」，点开只看这一轮。
- 会话头部「改动 +a −b」打开 760px 抽屉：左边文件列表，右边逐文件 diff（起点到现在）。只读，不做行内评论；语法高亮用打包的本地库；二进制与超大文件写明原因。

### 验收

- [x] Agent 提交或不提交，这一轮的改动与总改动都正确。
- [x] 记快照不改变 worktree 的文件、index 与分支。
- [x] 抽屉 Esc 关闭；从某一轮进入只显示那一轮（组件交互核实，真实窗口待 HITL）。
- [x] 测试覆盖快照与 diff 计算，包括强制暂存 ignored 文件、二进制、特殊路径、Git GC、核心停机、连续轮次与 ledger 写失败停止 CLI。

## CK-06：接入 Codex

**用户故事：** 我在驾驶舱里派活给 Codex，读法和操作与 Claude 一样。

- relay 在本机启动 `codex app-server`（用户真实的 `~/.codex`，Auto 预设：workspace-write + on-request），沿用 `codex-live.ts` 的协议逻辑：thread/start、turn/start、turn/steer、turn/interrupt、审批请求、thread/resume。
- app-server 的通知归一成同一组步骤类型，对话流读法与 Claude 一致。
- 权限模式切换在下一轮 `turn/start` 的审批策略上生效（按 P2 结论）。
- 核心重启接回、进程不在时接着会话（CK-02 的行为）；逃生口按 P2 结论给 ChatGPT 桌面端或 `codex resume <id>`，交出与接回同 CK-08。

当前实现：本机执行器、独立 Codex 轮次 / rollout 解析器、原生 on-request / never 模式、v48 迁移、API、桌面设置和组件交互已接入。只在本机显式传策略，原 Docker Worker 约定不变；模式切换下一轮生效。实时流遗漏的策略拒收工具从同一 rollout 按 turn id 补齐，完整参数与结果保留，双表示不重复显示。真实 Codex 0.171.0 + localhost-only 假模型核实 7 个实时与 9 个持久化轮次；ChatGPT 桌面端可见性与完整真实窗口交接仍待 HITL。

2026-11-21 恢复边界修复：writer lock 拒收的尝试不截断前一次交出的终端补读窗口；窗口到下一个成功取得同一 thread 的 acquiredAt 为止，日志重放保留该时间。测试覆盖拒收后外部继续一轮、尝试已开始但尚未取得线程期间的记录，以及取得时刻和之后的记录不重复导入。旧状态没有 acquiredAt 时仍回退到当时的请求 / 尝试时间，无法从旧字段还原精确取得时刻。

### 验收

- [x] 自动通路覆盖新建、按轮阅读、追加、回答、审批、打断、验收与三层模式设置。
- [x] 自动测试覆盖同 PID 核心接回、终端时间窗口补读、原 worktree / thread 续接及活跃 writer 拒收后重试。
- [x] 使用假 app-server 回放；原生隔离探针核实生产解析器、权限、steer、interrupt 与双向历史恢复。
- [ ] 真实窗口、交互式终端与 ChatGPT 桌面端共享的 HITL；自动终端入口已由 CK-08 接入，待真实交接核实。

## CK-07：接入 agy

**用户故事：** 我在驾驶舱里派活给 agy，读法和操作与另外两家一样；本机装了 Magpie 时，驾驶舱如实显示 ACP 当前实际使用的模型，不把顶层 CLI 的 Magpie 选模误报成 ACP 已支持。

- 新写 ACP 驱动（仓库里只有探针，没有现成驱动）：initialize、session/new（工作目录为 worktree）、session/prompt、session/request_permission、session/cancel、session/load、session/set_mode；若 P1 结论是用 stream-json，则按它实现。
- 启动命令按 Agent 可配置：本机有 Magpie 时默认 `magpie agy run acp`，否则 `agy acp`；当前版本 ACP 不接受 Magpie 自定义模型 ID，不能把该命令写成已满足模型选择。
- 运行中追加按 P1 的实际能力显示：只能打断重开时，界面写明而不是写成「追加到当前一轮」。
- 读法、审批、打断、权限模式、重启接回、逃生（`agy --conversation <id>` 或 Antigravity）与另外两家一致。

当前实现：`src/task-center/agy-live.ts` 提供 ACP JSON-RPC 驱动；`LocalStageExecutor`、本机配置、API schema、数据库 v47、桌面权限选择和假 ACP fixture 已接入。ACP 原生模式为 `default / accept-edits / plan`，不映射成 Claude 的 `auto / dontAsk`。会话模型只读取 ACP `session/new` / `session/load` 的 `configOptions`（`category: model` 或 `id: model`），并跟踪 `config_option_update`；持久状态和 `SessionSchema` 明确标记 `source: acp`，没有报告时桌面显示「ACP 未报告模型」，不拿 Agent / Magpie 顶层配置猜测。终端交出后已从 `transcript_full.jsonl` 增量补读轮次；交出与接回分别持久化 step index，解决原生时间戳只有秒精度的边界。假 ACP 服务覆盖同一 relay / ACP 在核心重启后继续，以及终端命令仍活跃时拒绝接回；真实 agy 配合本地假模型已核实生产解析器读取 5 轮（含两个反向 cwd 对照命令）并保留工具输入输出。P1 已选择 ACP 作为控制协议，但 Magpie 自定义模型未进入 ACP 请求；Antigravity 桌面端共享、其他写入方互斥和完整界面交接仍待核实。

补充状态：上段的“其他写入方互斥仍待核实”仅保留 Antigravity 桌面端范围；macOS conversation DB 外部持有者的自动保护与回归已完成。

### 验收

- [x] 假 ACP 服务覆盖新建 agy 会话、按轮阅读、追加、审批允许 / 拒绝、打断、权限模式切换与验收状态；API 暴露的模式按 agy 引擎校验。
- [x] 核心重启后原 relay / ACP PID 不变、当前轮继续；进程退出后以 ACP `session/load` 续接同一 session id。
- [x] 自动测试覆盖终端占用拒绝接回、同秒交出边界、两轮终端记录只补读一次及接回后继续。
- [ ] 实际 agy 终端 / Antigravity 的完整界面交接和其他写入方互斥仍待核实。
- [ ] Magpie ACP 与顶层 CLI 共用历史已核实；Magpie 自定义模型目前不能通过 ACP 选中，stream-json 又缺少已核实的宿主审批与单轮进程内取消路径，故模型选择验收未通过。

## CK-08：逃生口与接回（Claude）

**用户故事：** 驾驶舱做不到的事，我能把会话交到终端里继续，回头再接回来，在终端里说过的话也能在偃师里读到。

2026-11-22 实机已核实打包应用自动打开终端、原进程退出和终端占用时禁止接回；随后用户完成两轮终端对话并 `/exit`，在驾驶舱点击「接回来」补读两轮各一次（`source: terminal`），新发第 4 轮完整复述全部标记并验收通过。修复了启动时间时区误判和日志压缩后的历史缺失；见 [CK-08 终端交接验收](../acceptance/2026-11-22-ck08-terminal.md)。

- 「在别处打开」先交出（设计稿第 5.8 节）：空闲时直接关闭驾驶舱的进程；一轮还在跑时让用户选「等这一轮结束」或「打断后交出」。交出完成前，不允许出现第二个进程写同一会话。
- 任务进「在别处」组，横幅写明「在终端里继续中」，附可复制的 `claude --resume <id>`；在 worktree 目录打开终端并填好命令。
- 「接回来」：resume 同一会话，从 `~/.claude/projects` 读出在别处的轮次补进对话流，标「在终端」，不计介入（逃生那一次已经计过）。

### 验收

- [x] 空闲、等待当前轮、打断当前轮三种情况都能交出；交出后驾驶舱不再持有进程。
- [x] 接回前检查 Claude 活跃会话 PID、启动标识与 worktree；活跃终端进程存在时拒绝启动第二个写入方。
- [x] 接回同一会话时，从交出时间到接回尝试开始之间补读两轮 JSONL 记录，标为「在终端」，之后能在驾驶舱继续对话。
- [x] 测试覆盖三种交出方式、活跃进程阻止接回、轮次补读与接回后继续。
- [x] macOS 桌面端确认交出后，在原 worktree 打开终端并执行固定的同会话 resume 命令；自动回归覆盖三种交出、失败重试、慢轮询、暂时无法核实进程与离开页面取消。命令参数与 shell 转义有 Rust 执行核实。
- [x] 在本机已有自动化授权下，打包应用确实打开系统 Terminal，原 worktree 中启动同一 Claude 会话；终端活跃时禁止接回。
- [x] 用户在真实终端完成两轮对话并退出；驾驶舱接回同一会话，补读两轮各一次并继续对话（2026-11-22，#FB26A3 完成验收）。

## CK-09：一键转交

**用户故事：** Claude 做完的东西，我一键交给 Codex 复核或接着做，它带着结论和改动开工。

2026-11-21 自动验收通过：完整快照、首条实际协议输入、来源不变、目标自身权限模式、回跳和失败重试均已核实。v49 的来源记录与一次转交介入同事务保存；同一 requestId 重试返回原目标，Git 准备后数据库回滚也不允许换 Agent 或要求。已结束的问答 / 等待 / 中断轮次可显式转交，源状态随上下文送达，来源问题保持未答。真实窗口检查仍待 HITL。

- 「交给…」菜单列出其他已接入的 Agent。新会话的第一条输入是原会话的结论与改动（diff 过大时给文件列表与摘要），可以补一句话。
- 新会话在新的 worktree 里工作，起点是原会话最新的快照（CK-05，包括未提交的改动，以快照生成提交，不改原 worktree）。
- 新会话顶部写明「来自 #12 的结论与改动」，可以点回原会话；这次操作记为转交（CK-04）。

### 验收

- [x] 原会话有未提交改动时，新会话的 worktree 里也有这些改动，原 worktree 不变。
- [x] 新会话首条实际协议输入里有结论与改动；顶部能点回原会话（组件交互核实，真实窗口待 HITL）。
- [x] 介入记录里多一条转交，北极星计数不变。

## CK-10：进「等我」时发 macOS 通知

**用户故事：** 我不必盯着偃师；有会话等我时系统通知会告诉我，点一下就到那个会话。

- 会话进「等我」时发 macOS 系统通知：编号、Agent、状态（想执行什么 / 问你 / 待验收）。
- 点击唤起偃师并定位到该会话（沿用深链接 `agent-os://task/<id>`）。
- 同一会话的同一次等待只通知一次；偃师在前台且正看着这个会话时不通知。
- 第一次使用时请求通知权限；被拒时在顶栏说明。

### 验收

- [x] 三种等待各发一次通知，点击定位正确；在前台看着时不发。（2026-11-22 在 `#FEAC1E` 实机走通 `approval`、`question`、`review` 横幅与点击回跳，且前台查看 `#FEAC1E` 时第 1 轮提问未再弹通知）
- [x] 打包后的偃师里实际收到通知（`tauri dev` 下不能代替）。（2026-11-22 已安装 `/Users/Apple/Applications/偃师.app` 实机确认并由 `usernoted` 日志佐证）

## CK-11：日常使用打磨

2026-11-22 修复：通过流式 `IncrementalReplayParser`（Claude `createClaudeReplayParser` / agy `createAgyReplayParser`）与 `AttemptReplayCache.parsedOffset`，活跃长轮次现在仅从最后一个完整换行符之后读取新增字节并增量更新，返回隔离快照不修改历史对象；未换行尾部通过克隆预览处理，inbox 非追加变更或跨轮异常回退全量。`tests/cockpit-replay.test.mjs` 的 Claude / agy 活跃长轮次、步骤更新隔离、半行写入、延迟 ack 及日志截断回退用例全部通过。

当前已落地：长工具输出 12,000 字符预览与“显示全部”、折叠工具内容懒加载、`GET /api/v1/cockpit?history=summary&limit=10` 只传最近轮次、`GET /api/v1/stages/:id/session-history` 按 `beforeRound` 取旧页；本机执行器按日志 / 控制文件版本缓存解析结果，未变化的 1.5 秒轮询不重读完整日志；Claude / agy 的 append-only relay 日志同时保留已完成轮次前缀与当前活跃轮按行字节游标增量回放，日志缩短、inode、样本或 inbox 前缀异常变化时回退全量，Codex 保留全量 rollout 合并路径；已结束会话按标题 / 编号 / Agent 搜索、左栏 `⌥↑/↓` 切换会话；有界输入/输出签名避免轮询时复制完整的大参数。DOM 合成回归覆盖 30 轮 × 200 工具调用、30,000 行输出、摘要向前滚动时旧轮次留存以及活跃长轮次增量回放边界，真实 Tauri/WebKit 窗口性能验收仍待完成。

- 键盘：⌥↑ / ⌥↓ 在左栏上下切换，⌘Enter 发送，Esc 关闭抽屉；工具审批不设快捷键。
- 「已结束」组：最近的在上，可以按标题、编号、Agent 搜索。
- 长会话只渲染最近几轮，往上滚动再加载；单次工具输出过长时截断，给「显示全部」。
- 核心未连接或重连中如实显示，输入框停用；第一次打开（没有任何会话）时新建表单附一句本机执行没有沙箱的边界说明。

### 验收

- [x] 合成 30 轮、单轮 200 次工具调用及 30,000 行输出：最近 10 轮只渲染工具摘要，折叠内容懒加载，单次展开受 12,000 字符预览限制；DOM 回归在 5 秒内稳定完成。
- [ ] 真实 Tauri/WebKit 窗口滚动与视觉性能核对仍待完成；纯函数、DOM 负载和构建回归已通过。

## CK-12：两周自用试用与复盘

- 起点：驾驶舱能在偃师仓库上完成「新建 → 审批 → 转交 → 验收」一轮之日。之后偃师自己的新任务一律从驾驶舱发起，做不到的走逃生口并照常计数。
- 复盘（设计稿第 8 节）：逃生次数与原因；每任务被叫 + 主动的次数及构成，按权限模式分开；转交用了多少次、在哪两类 Agent 之间、带了哪些上下文；验收一次通过的比例。
- 产出：复盘文档，按设计稿第 2 节第 7 条给出工厂下一步先自动化哪一类介入。

### 验收

- [ ] 起点日期与持续时间有记录，期间偃师的任务都经驾驶舱或记了逃生。
- [ ] 复盘文档的数字来自 CK-04 的复盘接口，可以重算。
