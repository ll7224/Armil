# 偃师驾驶舱：三引擎自主协作与主从子会话编排设计方案

日期：2026-12-04

状态：需求、流程、展现与边界已通过 `/grill-me`（Q1～Q17，三轮讨论）全部收口并获用户确认，且已完成本机三引擎（Claude Code `2.1.311`、Codex `0.173.0-alpha.4.1`、Antigravity `agy 1.5.24`）隔离探针实测核验。本文件为正式设计规格，配套垂直实施切片见 [2026-12-04-cockpit-agent-delegation-slices.md](../../plans/2026-12-04-cockpit-agent-delegation-slices.md)。尚未修改业务代码。

---

## 1. 背景、范围与外部参考

### 1.1 背景与范围边界

当前偃师驾驶舱（`executor: 'local'`，`template: 'session'`）已打通 **Claude Code**（`stream-json`）、**Codex**（`codex app-server` JSON-RPC）与 **Antigravity (`agy`)**（`ACP`）三家原生双向控制协议，并具备手动同会话交接（`/stages/:id/switch`）、一键快照转交（`交给…`）、原生目标模式（Goal Mode）与右侧分屏文件/改动工作台。但在真实多模型配合场景（例如「`agy`/Gemini 完成开发 → 指挥 Codex/GPT 做兜底校验 → 发现问题回告 Gemini 修复 → 复检通过后向人汇报」，或「Claude 开发 → Codex 审边界 + `agy` 审方案」）中，仍需开发者频繁人工点切换、粘贴上下文、盯子任务再切回原会话。

本方案将这套跨 Agent 协作流转升级为**Agent 自主决策、驾驶舱核心确定性编排**，范围边界明确收口如下：

1. **落点与对称范围**：直接建在现有**驾驶舱本机会话（`executor: local`）**之上，完整覆盖 **Claude Code / Codex / `agy` 全部三家引擎之间的任意双向组合**（同时兼容同引擎换模型或干净上下文独立盲审）；不写死引擎种类，后续接入的新本机引擎天然纳入协作网。
2. **首版明确不做**：
   - 不做类似 Orca Bot 那样脱离具体会话长期存活、带定时/Webhook/独立持久记忆的常驻后台 Bot（留作后续上层扩展）；
   - 不做 Orca 式「为每个子会话自动建独立 Git Worktree 再自动 Merge」；
   - 不改动工厂模式（Docker / 远端 Worker）与旧飞书多 Bot 体系（[collaboration.ts](../../../src/core/collaboration.ts)）；
   - 不做重型可视化拖拽流程编排画布，不取代现有手动「同会话切换 / 交给…」。

### 1.2 外部参考借鉴与主动避坑

- **借鉴 Verre（`EveningStudy/verre`）**：
  - **Linked Child Sessions 展现范式**：主会话对话流保持干净叙事，子会话以关联形态呈现并支持**右侧并排查看实时输出与完整步骤**，无需跳离主线；
  - **零配置污染原则**：默认普通会话零注入、绝不改写用户原生 `~/.claude` / `~/.codex` / `~/.gemini` 配置，仅对显式启用协作的会话按需注入轻量化运行环境。
- **借鉴 Orca（`stablyai/orca`）与本仓库历史飞书多 Bot 经验**：
  - **工具化自主调度（`orca-cli` 路线）**：不要求模型靠脆弱文本格式碰运气，而是提供极简本机 CLI 命令 + 按需 Skill，让模型像执行普通命令一样发起委派并立刻拿到参数校验或 `delegationId`；
  - **Needs You 安全冒泡**：子会话触发真实安全边界（工具权限审批）时冒泡到主会话待办由人拍板，而不是静默失败或盲目全放权；
  - **规避两大经典陷阱**：
    1. **规避同步阻塞工具超时**：若委派 CLI 阻塞等待子会话完成，10 分钟深度审查或子会话人工审批会直接撞穿各 CLI 的 Bash 超时；本方案采用**非阻塞派发 + 轮末挂起 + 底座确定性唤醒**；
    2. **规避 Codex 沙箱断网坑**：实测证明 Codex `workspace-write` 默认 `networkAccess: false`，不仅禁本地 loopback HTTP，连 Unix Domain Socket 也报 `EPERM`；本方案统一采用**控制目录 File-Box 原子文件 IPC**，零网络、三引擎一致通行。

---

## 2. 已确认的设计决策（Q1～Q17）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| **Q1** | 产品落点与范围 | 建在现有**驾驶舱本机会话（`executor: local`）**之上；首版不做脱离会话的常驻定时/Webhook Bot。 |
| **Q2** | 核心流转拓扑 | **主从子会话委派（Parent → Child → 底座确定性回传 Parent）**：发起方始终持有主循环，子会话结束由核心确定性把结果送回父会话，天然避免被叫方忘传回或被开发思路带偏。 |
| **Q3** | 被调度对象形态 | 底层直调驾驶舱已接入的本地引擎/模型（**Claude Code / Codex / `agy` 全对称**，含同引擎换模型或干净上下文复核）；轻量角色预设作为上层可选增强，不强绑固定角色表。 |
| **Q4** | 触发边界与零侵入 | 普通会话**默认关闭协作**（零额外注入、不擅自烧其他引擎额度）；仅在显式开启协作开关或经 Skill/指令授权后启用。 |
| **Q5** | 展现形式主架构 | **主线内嵌协作摘要块 + 右侧分屏并排透视子会话实时流 + 左侧会话栏收拢在主会话下**，保持长篇阅读不丢主线。 |
| **Q6** | 人工介入与防失控 | 流转动作本身全自动；硬上限守卫（并发/深度/单链次数）+ 安全审批冒泡回主会话「等我」+ 随时可一键暂停自动续跑或打断介入。 |
| **Q7** | 触发协议与等待语义 | **内置轻 CLI（`yanshi-collab`）+ 控制目录 File-Box IPC + 按需 Skill + 非阻塞派发与轮末自动唤醒**；零改动原生配置、抗核心重启、规避 CLI 工具超时。 |
| **Q8** | 工作区共享与写权限 | 共享父会话当前工作区（直接看到未提交改动）；默认 **`readonly`**（Codex 原生 `read-only` 沙箱，Claude 剔除写工具，`agy` 提示约束 + 三家统一事后 tree 快照比对防意外写文件标红告警）；显式 **`write`** 走同目录串行互斥锁；首版不做子 Worktree 合并。 |
| **Q9** | 并发、深度与次数护栏 | `readonly` 同轮允许并发（默认上限 **3**，全部完成后统一唤醒父会话）；`write` 强制串行互斥；嵌套深度锁死 **= 1**（子会话不注入 CLI 与协作环境，机械级禁套娃）；单次用户指令链自动委派默认上限 **6 次**（可调，触顶进入「等我」可一键续额）。 |
| **Q10** | 上下文与复检续接 | 父 → 子下发**干净任务单**（目标 + 当前改动文件清单 stat 与 diff 命令指针 + 指定关注文件，默认不灌父全量历史，显式需要时复用 [handoff-briefing.ts](../../../src/task-center/handoff-briefing.ts)）；子 → 父回传**精简状态 + 结论正文 + 改动 stat**；支持传 `--continue <delegationId>` 续接同一子会话做复检。 |
| **Q11** | 桌面端分屏与交互 | 点击协作卡将子会话作为新 Tab（`WorkbenchDelegationTab`）直接打开在现有右侧分屏工作台（[workbench.ts](../../../desktop/src/workbench.ts)），与文件/Diff 共存且支持直接审批、追问、取消；侧栏默认收拢在主会话下（带运行角标可展开），子会话需审批/提问时主会话顶进「等我」并在主区双向冒泡审批卡。 |
| **Q12** | 驾驶舱现有机制协同 | ① 子权限取目标默认权限且**封顶不高于父会话**；② 兼容 Goal Mode（等待子任务期间豁免休眠，子默认不开 Goal）；③ 等待期间主区顶部状态条提供「暂停自动续跑（跑完停给人看）」与「打断（级联停子任务）」；④ 自动流转单列 `auto_delegation` 统计不污染北极星人工介入，子审批/提问照常计「被叫」。 |
| **Q13** | 入口与协作预设 | 新建与进行中发送栏加与 `◎ 目标` 同风格的 **`⇄ 协作`** 胶囊开关（开启后默认放开全部已就绪本地 Agent，旁侧浮层可调允许列表与轮次上限）；内置 1～2 个可改协作 Skill 模板（如 `/collab-verify`）；保留现有手动「同会话切换 / 交给…」。 |
| **Q14** | 异常、429 与重启恢复 | 子任务失败先回传父 Agent 自主决策（重试或改派），同目标连败 **2 次**转入「等我」；撞 429 沿用既有账号池，无号停进「等我」；单轮超长（默认 **30 分钟**，可配置）只发提醒不硬杀；SQLite 持久化父子屏障 + 独立 detached `relay.cjs`，重启自动接回并按 `delegationId` 幂等唤醒。 |
| **Q15** | 审批与提问路由分流 | **工具权限审批 & 显式交互提问工具**永远冒泡给人；**子会话文本停轮提问**（`状态：等你回答` 或漏写状态行）先作为待澄清结果回传父 Agent，父能答则直接续接子会话，父答不了再问人。 |
| **Q16** | 生命周期联动 | 活跃子任务期间阻断父会话验收/归档/卸载 Worktree/交出终端/手动切换；归档与删除随父级联（历史只读可查）；`write` 增量改动与 `readonly` 越权改动直挂协作卡跳转右侧 Diff Tab；手动切换/转交不延续未完协作链。 |
| **Q17** | 推进与实证节奏 | 本规格文档与切片计划落盘确认前，先完成三引擎隔离探针实测核验（见第 3 节），确认后按垂直切片分步实施。 |

---

## 3. 本机三引擎隔离探针实测结果（2026-12-04）

在撰写本设计规格前，已在仓库新增并实际运行 3 个零外部依赖、全隔离 `HOME`、localhost-only 假模型的真实 CLI 探针脚本。**三家引擎均已实测通过（`passed: true`）**，并产出决定底层架构选型的关键硬实锤：

| 引擎与实测版本 | 探针脚本 | 探针结论 | 实测数据与必须规避的真实坑 |
|---|---|---|---|
| **Codex**<br>`0.173.0-alpha.4.1` | [codex-delegation.mjs](../../../scripts/probes/cockpit/codex-delegation.mjs) | **全部通过**（`passed: true`） | 1. **重大选型实锤**：在驾驶舱默认 `workspace-write`（`networkAccess: false`、`approvalPolicy: 'on-request'`）沙箱下，**Loopback HTTP（`connect EPERM 127.0.0.1`）与 Unix Domain Socket（`connect EPERM *.sock`）均被沙箱直接拦截**；而将 `<collabDir>` 加入 `sandboxPolicy.writableRoots` 后，**File-Box 原子文件 IPC 100% 畅通，且 `parentApprovalsDuringDelegate: 0`**！<br>2. 注入的全部 6 个环境变量（含 `YANSHI_COLLAB_TOKEN` 与 `YANSHI_COLLAB_NONCE`）均完整透传进 shell，未被清除。<br>3. 子会话设 `sandbox: 'read-only'` + `sandboxPolicy: { type: 'readOnly' }` 时，OS 沙箱直接拦截 `echo breach > readonly-breach.txt`（`zsh:1: operation not permitted`，`fileCreated: false`，`approvalsRequested: 0`）。<br>4. 跨进程停机休眠后，父会话 `thread/resume` 接收 `[协作回传]` 与子会话 `thread/resume` 续接复检均完整保留首轮上下文（`sawTurn1: true`）。 |
| **Claude Code**<br>`2.1.311`（经真实 `agent-os-relay`） | [claude-delegation.mjs](../../../scripts/probes/cockpit/claude-delegation.mjs) | **全部通过**（`passed: true`） | 1. 在 `--permission-mode auto` 下配合 `--allowedTools "Bash(yanshi-collab*)"`（窄匹配本命令），委派 CLI 执行全程免弹审批（`parentApprovalsDuringDelegate: 0`）；6 个环境变量与 HTTP / UDS / File-Box 三通道均 100% 畅通。<br>2. 子会话传 `--disallowedTools Edit,Write,NotebookEdit` 时，实测模型收到的 `body.tools` 中 `Edit` / `Write` / `NotebookEdit` 已彻底剔除（`writeToolsRemoved: true`），同时保留 `Bash`（`bashStillAvailable: true`）供跑测试与 `git diff`。<br>3. 经真实 `agent-os-relay` + `local-snapshots.cjs` 停机后 `--resume`，父会话唤醒接收 `[协作回传]` 与子会话续接复检均完整保留首轮上下文（`sawTurn1: true`）。 |
| **Antigravity (`agy`)**<br>`1.5.24`（`ACP`） | [agy-delegation.mjs](../../../scripts/probes/cockpit/agy-delegation.mjs) | **全部通过**（`passed: true`） | 1. 6 个环境变量与 HTTP / UDS / File-Box 三通道在 `run_command` 中 100% 畅通。<br>2. **重大交互实锤**：`agy` 执行 `run_command` 调用 `yanshi-collab` 时会发一次 `session/request_permission`（`parentApprovalsDuringDelegate: 1`），因此 `AgyDriver` 必须在「父会话已开启协作 + 命令严格匹配纯 `yanshi-collab` 调用且零 shell 串联元字符」时由宿主自动 `allow_once`，避免每次委派都弹窗打扰用户。<br>3. **重大安全实锤**：`agy 1.5.24` 公布的模式为 `["default", "accept-edits", "plan"]`，但**无论是 `default` 还是 `plan` 模式，模型直接调 `write_file` 写 worktree 时均未发 `session/request_permission` 且成功写入磁盘**（`fileCreated: true`）；事后 `git` 快照检测 `gitStatusDetectedBreach: true` 100% 捕获越权——证明**事后 tree 快照核验与标红告警对 `agy` 只读子会话是刚性底线**。<br>4. 跨进程停机后 `session/load` 唤醒父会话接收 `[协作回传]` 与子会话续接复检均保留首轮上下文（`sawTurn1: true`）。 |

> 复跑命令（需允许本地回环端口监听供本地假模型服务，零真实模型请求、零公网访问）：
> - `node scripts/probes/cockpit/codex-delegation.mjs`
> - `node scripts/probes/cockpit/claude-delegation.mjs`
> - `node scripts/probes/cockpit/agy-delegation.mjs`

---

## 4. 系统架构、领域模型与状态机

### 4.1 整体数据流

```mermaid
flowchart LR
    subgraph Desktop["偃师桌面端 (desktop/src)"]
        Composer["新建/回复栏\n⇄ 协作开关 · 允许范围浮层\n/collab-verify 技能模板"]
        MainFeed["主会话对话流\n内嵌协作摘要卡\n等待子任务状态条 · 双向审批卡"]
        Workbench["右侧分屏工作台 (workbench.ts)\nDiff Tab · File Tab\nWorkbenchDelegationTab (子会话实时流)"]
        Sidebar["左侧会话栏\n父会话下收拢子任务\n审批/异常自动顶进「等我」"]
    end

    subgraph Core["任务中心核心 (src/task-center)"]
        API["HTTP & SSE API\n/stages/:id/collaboration\n/stages/:id/delegations*\n/cockpit/sessions/:id/stream"]
        Coord["DelegationCoordinator\n(delegation.ts)\nFile-Box 监听 · 校验 · 锁 · 唤醒屏障"]
        Exec["LocalStageExecutor\n(local-executor.ts)\n父/子 detached relay · 休眠唤醒\n事后 tree 快照比对"]
        DB["SQLite v61\nwork_items.collaboration_json\nsession_delegations\nsession_interventions(auto_delegation)"]
    end

    subgraph CLIs["三引擎本机 CLI (均走统一 File-Box IPC)"]
        ParentCLI["父会话 CLI\n(Claude / Codex / agy)\n注入 yanshi-collab + NONCE"]
        FileBox["控制目录 File-Box (0700)\nreq-*.json -> res-*.json"]
        ChildCLI["子会话 CLI (深度=1)\n(Claude / Codex / agy)\n零协作环境 · 共享工作区"]
    end

    Composer --> API
    MainFeed <--> API
    Workbench <--> API
    Sidebar <--> API
    API --> Coord
    Coord <--> DB
    Coord <--> Exec
    ParentCLI -->|"yanshi-collab delegate"| FileBox
    FileBox <-->|"原子读写轮询"| Coord
    Exec -->|"拉起/续接子 relay"| ChildCLI
    ChildCLI -->|"结果/审批/快照"| Exec
    Exec -->|"全部子任务 settled -> 唤醒"| ParentCLI
```

### 4.2 核心领域类型（`src/task-center/delegation.ts` & `src/task-center/session.ts`）

```ts
export type DelegationMode = 'readonly' | 'write';

export type DelegationStatus =
  | 'queued'              // 已入队（等待 write 串行锁或并发槽位）
  | 'running'             // 子会话正在执行
  | 'waiting_approval'    // 子会话等待人类工具审批或显式交互提问
  | 'rate_limited'        // 撞 429 / 账号额度受限，暂停等待人工改派或恢复
  | 'completed'           // 子会话正常结束（含状态行为「完成」）
  | 'needs_clarification' // 子会话文本停轮提问或未写状态行，交父 Agent 自治处理
  | 'failed'              // 执行报错或进程异常退出
  | 'cancelled';          // 被父会话打断或用户在界面手动取消

/** 挂在父会话 work_items.collaboration_json 的策略配置 */
export interface SessionCollaborationPolicy {
  enabled: boolean;
  /** 允许委派的驾驶舱 Agent ID 白名单；为空或未设表示允许当前项目全部已就绪本地 Agent */
  allowedAgentIds?: string[];
  /** 单次用户指令链允许的最大自动委派次数，默认 6 */
  maxDelegationsPerChain: number;
  /** 同轮 readonly 最大并发数，默认 3 */
  maxParallelReadonly: number;
  /** 最大嵌套深度，首版强制为 1 */
  maxDepth: 1;
  /** 单子任务长时运行提醒阈值（分钟，0 为关闭），默认 30 */
  longRunRemindMinutes: number;
}

/** 一次协作委派记录（对应一条 session_delegations 主键，续接复检时追加子会话轮次） */
export interface DelegationRecord {
  id: string;                     // 短稳定 ID，如 d_01j...（CLI 与 UI 共用）
  parentWorkItemId: string;
  parentStageId: string;
  parentAttempt: number;
  parentRoundNumber: number;      // 发起委派时父会话所在的轮次号（用于内嵌卡片定位）
  chainId: string;                // 同一次用户消息触发的协作链 ID（用于 6 次上限计数）
  chainSeq: number;               // 本链内第几次委派（1..N）
  depth: 1;

  childWorkItemId: string;        // 内部隐藏工作项（is_delegation_child = 1，复用完整 relay/SSE/审批底座）
  childStageId: string;
  targetAgentId: string;
  targetEngine: 'claude-code' | 'codex' | 'agy';
  targetModel?: string;           // 可选指定模型；空则用目标 Agent 默认模型
  effectivePermissionMode: 'default' | 'auto' | 'bypassPermissions';
  mode: DelegationMode;

  title: string;                  // 卡片一句话标题（<= 120 字）
  instruction: string;            // 父 Agent 下发的任务指令
  focusFiles?: string[];          // 建议子 Agent 重点查看的相对路径
  includeParentContext?: boolean; // 是否附带分层交接摘要
  continuedFromRun?: number;      // 续接次数（0 = 首轮，>= 1 = --continue 复检轮）

  status: DelegationStatus;
  /** 结果是否已正式汇总回传并唤醒父会话（幂等去重） */
  deliveredToParent: boolean;
  deliveredAt?: string;

  /** 执行前后工作区快照，用于 write 增量改动查看与 readonly 越权检测 */
  beforeTree?: string;
  afterTree?: string;
  changedFilesCount?: number;
  readonlyBreachFiles?: string[]; // readonly 模式下意外被修改的文件路径列表

  conclusion?: string;            // 子会话本轮最终结论正文
  error?: string;                 // 失败或限流原因
  consecutiveFailures: number;    // 同目标连续失败计数（>=2 进等我）

  clientRequestId: string;        // File-Box 请求幂等键
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  longRunRemindedAt?: string;
}

/** 挂入父会话 LocalCockpitSession.collaboration 的运行时聚合快照 */
export interface SessionCollaborationState {
  policy: SessionCollaborationPolicy;
  /** 当前活跃链已用委派次数与当前额度（支持一键续额） */
  activeChainId?: string;
  activeChainUsed: number;
  activeChainLimit: number;
  /** 父会话正处于等待子任务完成屏障中 */
  waitingForDelegations: boolean;
  /** 用户点击「暂停自动续跑」后为 true：子任务跑完后不自动唤醒父会话 */
  autoResumePaused: boolean;
  /** 触发硬上限或连续失败 2 次待人工决定原因 */
  blockedReason?: 'limit_reached' | 'consecutive_failures' | 'rate_limited';
  blockedDetail?: string;
  /** 本父会话全部委派记录（按创建时间升序，供主线卡片与侧栏子列表渲染） */
  delegations: DelegationRecord[];
}
```

### 4.3 委派状态机与非阻塞唤醒屏障

```mermaid
stateDiagram-v2
    [*] --> queued: "单事务原子入库 (通过 WRITE_LOCKED / CONCURRENCY_LIMIT 校验)"
    queued --> running: "调度器认领拉起子会话"
    running --> waiting_approval: "子会话发工具审批 / 显式交互提问"
    waiting_approval --> running: "用户在主区或右侧分屏批准/拒绝"
    running --> rate_limited: "撞 429 且账号池无备用号"
    rate_limited --> running: "用户改派引擎或手动恢复"
    running --> completed: "子轮正常结束 (状态:完成)"
    running --> needs_clarification: "子轮输出「等你回答」或漏状态行"
    running --> failed: "CLI 报错或进程异常退出"
    running --> cancelled: "用户取消或父会话打断"
    queued --> cancelled: "用户取消或父会话打断"

    completed --> [*]: "快照核验 -> 写入回传队列"
    needs_clarification --> [*]: "标记待父澄清 -> 写入回传队列"
    failed --> [*]: "连败<2回传父决策; 连败>=2父进等我"
    cancelled --> [*]: "记录取消 -> 检查屏障"
```

**父会话唤醒屏障（Barrier）严格规则**：
1. 父 Agent 在同一轮内可调用 1～3 次 `yanshi-collab delegate`（`readonly`）或 1 次 `write` 委派；每成功受理一次，记录 `parentRoundNumber` 与 `status = 'queued' | 'running'`，并立刻给 CLI 返回 `{ ok: true, delegationId, mode, targetAgentId, note: "已受理，请结束本轮等待底座自动回传结果" }`。
2. 当父会话**本轮正式结束**（Claude `result` / Codex `turn/completed` / `agy` `end_turn`），`LocalStageExecutor` 检查是否存在 `deliveredToParent = 0` 的委派记录：
   - 若仍有 `queued | running | waiting_approval | rate_limited` 子任务：将父会话标记为 `waitingForDelegations = true`，**保持运行态/等待协作态，不切入「等我」也不触发空闲休眠**（父进程可正常停机休眠以省内存，等待唤醒时自动走既有 `resume + wakeupPrompt` 机制）；
   - 当**所有**待交付委派均进入终态（`completed | needs_clarification | failed | cancelled`）：
     - 若存在以下任一阻断条件 → **不自动唤醒父会话**，父会话进入「等我」并推送系统通知：
       1. 用户已点「暂停自动续跑（`autoResumePaused = true`）」；
       2. 全部子任务均被用户手动打断/取消；
       3. 存在同一目标连续失败 `>= 2` 次的失败记录；
       4. 存在 `rate_limited`（停在未终态前即已冒泡进「等我」）。
     - 否则 → 事务内原子将本批所有待回传委派置 `deliveredToParent = 1, deliveredAt = now`，拼装单条结构化 `[协作回传]` 输入，通过 `LocalStageExecutor.sendInput`（若父已休眠则自动走 `pendingWakeup` 唤醒）投递给父会话！
3. **防止父 Agent 在派发后未结束本轮就继续瞎跑**：若在父本轮尚未结束前某个超快子任务就已经跑完，回传会稳妥排队等父本轮 `ended` 落地后再作为下一轮输入送达，绝不和正在进行的父轮次撞轮。

### 4.4 持久化设计（SQLite `v61`）

沿用 [db.ts](../../../src/task-center/db.ts)（当前 `LATEST_SCHEMA_VERSION = 60`）的单事务备份迁移模式，新增 **`v61`**：

```sql
-- 1. 父会话协作开关/策略配置 & 子会话标记（复用完整 work_items / stage_tasks 基础设施）
ALTER TABLE work_items ADD COLUMN collaboration_json TEXT;
ALTER TABLE work_items ADD COLUMN parent_work_item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE;
CREATE INDEX idx_work_items_parent ON work_items(parent_work_item_id) WHERE parent_work_item_id IS NOT NULL;

-- 2. 协作委派事实表（支撑重启恢复、并发/互斥锁、幂等唤醒与复检续接）
CREATE TABLE session_delegations (
  id TEXT PRIMARY KEY,
  parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  parent_stage_id TEXT NOT NULL,
  parent_attempt INTEGER NOT NULL,
  parent_round_number INTEGER NOT NULL,
  chain_id TEXT NOT NULL,
  chain_seq INTEGER NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  child_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  child_stage_id TEXT NOT NULL,
  target_agent_id TEXT NOT NULL,
  target_engine TEXT NOT NULL,
  target_model TEXT,
  effective_permission_mode TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('readonly', 'write')),
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  focus_files_json TEXT,
  include_parent_context INTEGER NOT NULL DEFAULT 0,
  continued_from_run INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  delivered_to_parent INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  before_tree TEXT,
  after_tree TEXT,
  changed_files_count INTEGER NOT NULL DEFAULT 0,
  readonly_breach_json TEXT,
  conclusion TEXT,
  error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  client_request_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  long_run_reminded_at TEXT,
  UNIQUE(parent_stage_id, client_request_id)
);
CREATE INDEX idx_session_delegations_parent ON session_delegations(parent_work_item_id, created_at);
CREATE INDEX idx_session_delegations_child ON session_delegations(child_work_item_id);
CREATE INDEX idx_session_delegations_active ON session_delegations(status) WHERE status IN ('queued', 'running', 'waiting_approval', 'rate_limited');

-- 3. 父会话链级运行态（暂停续跑标记、续额后的当前上限）
CREATE TABLE session_collaboration_chains (
  chain_id TEXT PRIMARY KEY,
  parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  used_count INTEGER NOT NULL DEFAULT 0,
  max_limit INTEGER NOT NULL DEFAULT 6,
  auto_resume_paused INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

- **顶级驾驶舱列表过滤**：`GET /api/v1/cockpit` 只把 `parent_work_item_id IS NULL` 的工作项作为顶级会话返回，并在其 `session.collaboration.delegations` 内嵌子任务摘要；子会话完全复用既有的 `stage_tasks`、`relay.cjs`、审批队列、按轮回放解析与单会话 SSE 流（`GET /api/v1/cockpit/sessions/:childStageId/stream`），**零造第二套执行引擎**！
- **介入统计扩展（Q12）**：在 `session_interventions`（[store.ts](../../../src/task-center/store.ts#L764) / [api-contract.ts](../../../src/task-center/api-contract.ts#L975)）中新增独立类别 `auto_delegation`（单列记账，与 `acceptance` / `handoff` / `escape` 并列，不计入北极星 `called + proactive`）；子会话触发工具审批或显式交互提问时，在父 `work_item_id` 维度照常记入 `called`（子类 `delegation_approval` / `delegation_question`）。

---

## 5. File-Box 轻 CLI 协议与安全边界（`yanshi-collab`）

### 5.1 统一采用控制目录 File-Box IPC 的理由

经第 3 节实测确认：
- Codex 在 `workspace-write`（`networkAccess: false`）下同时封禁 `127.0.0.1` HTTP 与 Unix Domain Socket（均报 `EPERM`）；
- File-Box IPC（`<collabDir>/<reqId>.req.json` 临时文件写入 + 原子 `rename`，核心轮询消费后原子写入 `<reqId>.res.json`）在 **Codex（配合 `writableRoots: [collabDir]`）、Claude Code、`agy` 三家均 100% 免网络、免额外权限弹窗畅通**；
- 与 [agent-os-relay](../../../docker/worker/agent-os-relay) 的 `inbox/` + `receipts/` 范式同构，核心重启后未消费的 `.req.json` 可无缝接续处理。

### 5.2 命令接口与环境变量契约

核心在仓库自带轻量零依赖可执行脚本 `scripts/cockpit/yanshi-collab.cjs`（打包进核心运行目录，运行时复制到 `<dataDir>/local-bin/yanshi-collab` 并 `chmod 0755`）。**仅当父会话开启协作（`collaboration.enabled === true`）且 `depth === 0`** 时，启动父 relay 进程时注入：

```text
PATH=<dataDir>/local-bin:<原 PATH>
YANSHI_COLLAB_DIR=<dataDir>/local-control/<parentStageId>/collab-ipc   # 目录权限 0700
YANSHI_COLLAB_NONCE=<32字节随机十六进制>                                 # 随每次 attempt 轮换
YANSHI_COLLAB_STAGE_ID=<parentStageId>
```

**子会话启动时绝不注入上述三个环境变量，也不把 `<dataDir>/local-bin` 加进子会话 `PATH`**，从进程边界机械级强制锁死 **Q9 `depth = 1`**（子 Agent 即使幻觉尝试调命令也找不到入口、拿不到目录与 nonce）。

提供 3 个极简子命令（均返回结构化 JSON 到 stdout，参数错即返回清晰 `error` 供模型当场修正）：

1. **`yanshi-collab delegate`**（派发新子任务或续接复检）
   ```bash
   yanshi-collab delegate \
     --to codex \                          # 目标引擎或 Agent ID（claude / codex / agy 或完整 agentId）
     --title "校验导出模块边界与内存" \      # 卡片一句话摘要（<=120字）
     --task "请审阅当前工作区未提交改动…" \  # 任务要求（亦支持 --task-file <path> 或 stdin）
     --mode readonly \                     # 可选，默认 readonly；允许值 readonly | write
     --model gpt-5.3-codex \               # 可选，默认用目标 Agent 驾驶舱默认模型
     --files src/export.ts,tests/export.test.ts \ # 可选，重点关注文件
     --include-context \                   # 可选，显式附带父会话分层交接摘要
     --continue d_01j...                   # 可选，续接已有子会话做复检（保留其历史上下文）
   ```
   成功返回示例：
   ```json
   {
     "ok": true,
     "delegationId": "d_01j8x9...",
     "targetAgentId": "local-codex",
     "targetEngine": "codex",
     "mode": "readonly",
     "status": "running",
     "chainUsed": 1,
     "chainLimit": 6,
     "nextAction": "子任务已受理并在后台运行。若本轮还需并发派发其他只读校验请继续调用；派发完毕后请直接结束本轮，等待底座自动回传结果唤醒你。"
   }
   ```
2. **`yanshi-collab agents`**：列出当前父会话白名单内可用的本地 Agent 及其当前默认模型/就绪状态，便于父 Agent 动态挑选合适对象（尤其在改派或换模型时）。
3. **`yanshi-collab status [--id <delegationId>]`**：只读查询本会话已有委派的状态与结论摘要（用于父 Agent 复盘或定位待续接的 `delegationId`）。

### 5.3 核心原子校验与防失控规则

`DelegationCoordinator` 对每条 `.req.json` 在单 SQLite 事务内顺序执行校验：
1. **Nonce 校验**：`req.nonce === currentAttemptNonce`，防跨会话误投或伪造；
2. **目标校验**：目标 Agent 必须存在于驾驶舱、已就绪、获准用于当前项目、且在父会话 `allowedAgentIds` 内（允许父会话调自身引擎以支持换模型/干净上下文盲审）；
3. **链额度校验（Q9）**：`chain.used_count < chain.max_limit`（默认 6）；触顶时返回 `{ ok: false, code: "LIMIT_REACHED", message: "已达到本次协作上限（6/6），请先向用户汇报当前进展或请用户追加额度" }`，并标记父会话 `blockedReason = 'limit_reached'`；
4. **并发与互斥校验（Q8 / Q9，快速失败防双写）**：
   - `mode === 'readonly'`：当前同父会话活跃 `readonly` 数量 `< maxParallelReadonly`（默认 3）且无活跃 `write` 子任务 → 立即启动；若已有活跃 `write` → 立即快速拒绝并返回 `WRITE_LOCKED` 错误提示（请等可写子任务结束后再发起只读校验），若已满 `maxParallelReadonly` 个活跃 `readonly` → 返回 `CONCURRENCY_LIMIT` 提示；
   - `mode === 'write'`：当前同父会话**不能有任何其他活跃子任务**（无论是 `readonly` 还是 `write`）→ 若已有活跃子任务则立即拒绝并返回 `WRITE_LOCKED` 错误（严禁并发写同一工作区）；
5. **续接校验（`--continue <delegationId>`）**：核验该 `delegationId` 归属当前父会话、处于已结束且未取消态（`completed | needs_clarification | failed`；`cancelled` 禁止续接）、按父会话当前最新权限重新执行 `capDelegationPermission` 封顶，且原工作区仍挂载可用；若同时改了 `mode`（如从 `readonly` 升格 `write`）则拒绝，保持原模式边界清晰。

### 5.4 安全护栏汇总

- **零全局凭据暴露**：不把核心管理员 Bearer 令牌写入环境变量或 CLI；父会话仅能经本目录 File-Box 发起受控委派。
- **权限严格封顶（Q12）**：子会话实际权限 `effectivePermissionMode = minPermission(targetAgent.defaultPermissionMode, parentSession.permissionMode)`（序关系：`default < auto < bypassPermissions`）。
- **`agy` 窄白名单防注入与 `--task-file` 路径收敛**：`AgyDriver` 仅在「父会话已开启协作 + 待批工具为 `run_command` + 命令去除首尾空白后以 `yanshi-collab ` 开头且**不含**任何 `;`、`&&`、`||`、`|`、`` ` ``、`$(`、`>`、`<`、`\n`、`\r` 等 shell 串联/重定向元字符」时自动 `allow_once`；`yanshi-collab --task-file` 严格限制 `realpath` 落在当前工作区（`cwd`）或本会话 `collabDir` 内，越界一律返回 `TASK_FILE_FORBIDDEN`；任何拼接其他命令的尝试一律退回正常人工审批。
- **Claude `--allowedTools` 窄匹配**：仅当父会话开启协作时附加 `--allowedTools "Bash(yanshi-collab *)"`，且不覆盖用户其他禁用规则。

---

## 6. 三引擎协议适配、上下文构建与唤醒闭环

### 6.1 三引擎父/子侧适配矩阵

| 维度 | Codex (`codex app-server`) | Claude Code (`-p stream-json`) | Antigravity (`agy acp`) |
|---|---|---|---|
| **父侧启用指令注入** | 开线程时追加到 `developerInstructions`（极简 3 行协作说明，仅开启协作的会话注入） | 追加到 `--append-system-prompt`（仅开启协作的会话注入） | 在开启协作后的首条/启用提示附简短协作能力说明（或经 `/collab-*` Skill 载入） |
| **父侧免弹窗调用 CLI** | `sandboxPolicy.writableRoots` 追加 `[collabDir]`；实测 `approvals = 0` | 启动参数追加 `--allowedTools "Bash(yanshi-collab *)"`；实测 `approvals = 0` | `AgyDriver` 对严格单命令 `yanshi-collab ...` 自动 `allow_once`（拒一切 shell 串联符） |
| **子侧 `readonly` 约束** | 原生 `sandbox: 'read-only'` + `sandboxPolicy: { type: 'readOnly' }`（OS 沙箱硬拦截写文件） | `--disallowedTools Edit,Write,NotebookEdit` + 只读系统约束（保留 `Bash` 供只读查证/跑测试） | 仅靠强只读系统提示 + 事后 `local-snapshots.cjs` tree 快照比对（实测 `default`/`plan` 均不阻断 `write_file`） |
| **子侧事后快照核验** | 三家统一执行：启动前记录 `beforeTree`，子轮结束记录 `afterTree`；`readonly` 模式下若 `beforeTree !== afterTree`，计算 `readonlyBreachFiles` 并在回传包与 UI 标红告警 | 同左 | 同左（作为 `agy` 只读模式的刚性兜底） |
| **父侧休眠后自动唤醒** | 复用 `pendingWakeup` + `thread/resume` + `turn/start` | 复用 `pendingWakeup` + `--resume <sessionId>` + `user` 输入 | 复用 `pendingWakeup` + `session/load` + `session/prompt` |
| **子侧复检续接（`--continue`）** | 复用子 `childStageId` + `thread/resume` 发新复检提示 | 复用子 `childStageId` + `--resume <childSid>` 发新复检提示 | 复用子 `childStageId` + `session/load` 发新复检提示 |

### 6.2 上下文下发与结果回传协议（Q10）

1. **父 → 子（首轮干净任务单，默认不灌父历史）**：
   ```markdown
   你正在执行来自主会话（<parentAgentLabel>）的协作子任务（编号：<delegationId>，模式：只读校验 / 可写执行）。

   ## 任务要求
   <instruction>

   ## 执行边界
   - 当前工作区：<worktree>（与主会话共享，可直接查看最新未提交改动）
   - 若为只读模式：严禁修改、创建或删除任何仓库文件；只做审查、分析、只读命令验证并输出具体可执行的结论与问题清单。
   - 完成后给出清晰结论，不要尝试再委派其他 Agent。

   ## 当前工作区改动概览（相对会话起点 <baseShort>）
   <files stat 列表，超长截断并附按需 `git diff <base> -- <file>` 命令>

   ## 建议重点查看的文件（如有）
   <focusFiles>

   [仅当 --include-context 为 true 时追加：复用 handoff-briefing.ts 分层摘要]
   ```
2. **父 → 子（`--continue <delegationId>` 复检续接输入）**：
   只传本轮父 Agent 新写的复检要求 + **自上次子任务结束（`prevAfterTree`）到本次复检启动（`beforeTree`）之间的增量文件改动清单**，让子 Agent 直奔修复点复核，不重复全量读库。
3. **子 → 父（屏障集齐后统一下发的 `[协作回传]` 消息）**：
   ```markdown
   [协作回传] 以下 1 个（或 N 个）委派子任务已结束，请基于结果继续你的工作：

   ### 子任务 <delegationId> · <targetAgentLabel>（<targetModel>）· <readonly/write> · <状态>
   - 任务：<title>
   - 状态：已完成 / 提出澄清问题（待你解答并可用 --continue <delegationId> 续接） / 执行失败（<error>）
   - [若 readonly 意外改了文件] ⚠️ 越权告警：该只读子任务意外改动了以下文件：<readonlyBreachFiles>，请立即核查或还原！
   - [若 write 模式改了文件] 工作区新增改动：<changedFilesCount> 个文件（<stat>）
   - 结论正文：
   <子会话最终结论（上限 8,000 字符；超出截断并附子会话完整记录文件路径指针供按需读取）>
   ```

### 6.3 审批与提问路由分流（Q15）

- **冒泡给人类（主会话顶进「等我」+ 主区与右侧分屏双向呈现审批卡 + 系统通知）**：
  - 子会话触发引擎原生工具权限请求（Claude `can_use_tool`、Codex `item/commandExecution/requestApproval` / `item/fileChange/requestApproval`、`agy` `session/request_permission`）；
  - 子会话触发显式结构化交互提问工具（Codex `item/tool/requestUserInput` 等）。
- **先回传父 Agent 自治处理（不打断人类）**：
  - 子会话正常结束本轮但末尾写出 `状态：等你回答`，或漏写约定状态行 → 核心把该子任务归为 `needs_clarification`（而非卡在人工待答），连同子会话输出正文回传给父 Agent；父 Agent 若能解答上下文问题，直接调 `yanshi-collab delegate --continue <delegationId>` 把答案送回子会话继续；若父 Agent 自己也无法拍板，则由父 Agent 停下来输出 `状态：等你回答` 向人类请示。

### 6.4 容错、429 限流、长时提醒与核心重启恢复（Q14）

1. **普通执行失败**：第 1 次失败记 `consecutiveFailures = 1`，正常走回传屏障交由父 Agent 自行决定重试或改派其他引擎；若同一父会话链中对同一目标（或累计连续子任务）连续失败达到 **2 次**，阻断自动续跑，将父会话置为「等我」（`blockedReason: 'consecutive_failures'`）并展示失败摘录与「手动重试 / 改派 / 继续主会话」入口。
2. **撞 429 / 账号额度受限**：沿用 [account-pool.ts](../../../src/task-center/account-pool.ts) 既有自动切换逻辑（若子会话有可用备用号则无感切换）；若目标引擎无可用号，子任务转为 `rate_limited`（不丢现场）、主会话顶进「等我」并发系统通知，支持在卡片上一键「改派其他引擎」或「稍后重试」。
3. **长时运行提醒（不硬杀）**：在 [local-processes.ts](../../../src/task-center/local-processes.ts) 的 `ProcessPolicySettings` 新增 `delegationLongRunRemindMinutes`（默认 `30`，范围 `0..1440`，`0` 为关闭）；`DelegationCoordinator` 周期巡检活跃子任务，超时仅写入 `longRunRemindedAt` 并推一次温和通知，不杀进程；随时可在卡片或右侧分屏一键取消。
4. **核心重启幂等接回**：核心重启时读取 `session_delegations` 中所有未终态或 `delivered_to_parent = 0` 记录：
   - 复用 `LocalStageExecutor.reconcile()` 自动接回仍存活的父/子 detached `relay.cjs`；
   - 若核心停机期间某子任务已结束、输出日志已落盘但尚未触发唤醒，重启对账时补做快照核验并按 `delivered_to_parent = 0` 条件原子触发唯一一次父会话唤醒，彻底杜绝丢回调或重复唤醒。

---

## 7. HTTP / SSE / OpenAPI 接口与驾驶舱机制协同

### 7.1 新增与扩展接口

| 方法与路径 | 用途 |
|---|---|
| `POST /api/v1/work-items`（扩展） | 新建驾驶舱会话时支持可选 `collaboration?: Partial<SessionCollaborationPolicy>`。 |
| `PATCH /api/v1/stages/:id/collaboration` | 运行中或空闲态热切换父会话 `⇄ 协作` 开关、更新 `allowedAgentIds` / `maxDelegationsPerChain`（注：仅对新建/唤醒后的进程注入环境变量，若当前已运行无协作环境的旧进程需在开启时标明「下次唤醒/下一尝试生效」，或在空闲态允许无缝热重启接回原原生会话立即生效！）。 |
| `POST /api/v1/stages/:id/collaboration/pause` | 切换「暂停自动续跑（`autoResumePaused = true`）」或「恢复自动续跑（`false`；若子任务已全部跑完且正停在待唤醒态则立即唤醒父会话）」。 |
| `POST /api/v1/stages/:id/collaboration/extend-limit` | 触达单链委派上限（默认 6）后一键追加额度（默认 `+6`），可选立刻唤醒父会话继续。 |
| `GET /api/v1/stages/:id/delegations` | 拉取该父会话全部委派列表与活跃链统计（同步内嵌在 `GET /api/v1/cockpit` 与 `GET /api/v1/cockpit/sessions/:id` 快照中）。 |
| `GET /api/v1/delegations/:delegationId` | 拉取单个子会话的完整会话快照（复用 `LocalCockpitSession` 结构，供右侧分屏 Tab 渲染）。 |
| `GET /api/v1/cockpit/sessions/:childStageId/stream` | **直接复用**现有单会话增量 SSE 流（[session-stream.ts](../../../src/task-center/session-stream.ts)），右侧分屏打开子会话 Tab 时零新协议实现毫秒级流式透视。 |
| `POST /api/v1/delegations/:delegationId/cancel` | 单独取消一个排队中或运行中的子任务（可附原因，回传父会话或停止当前链）。 |
| `POST /api/v1/delegations/:delegationId/reassign` | 子任务撞 429 或失败时，一键改派到另一个已就绪本地 Agent 重新执行该子任务。 |
| `POST /api/v1/stages/:childStageId/input` & `/approvals/:approvalId` | **直接复用**既有接口：用户在右侧分屏 Tab 对子会话追问、或从主区/右侧任一处批准/拒绝子会话审批。 |
| `GET /api/v1/delegations/:delegationId/diff` | 查看 `write` 子任务（或 `readonly` 越权告警子任务）在 `beforeTree..afterTree` 区间的精确增量 Diff，直接喂给右侧分屏 Diff Tab。 |

> **关键运行中开启热生效细节**：若用户在**已创建的普通会话中途**点开 `⇄ 协作` 开关，因为该会话原 relay 启动时为了零侵入并未注入 `YANSHI_COLLAB_*` 与 `PATH`（Codex 也未把 `collabDir` 加进 `writableRoots`），处理方式为：
> - 会话处于**空闲/已休眠**态：核心直接优雅停掉当前空闲 relay（保留原生 `sessionId`），下一轮发消息时自动带着协作环境 `--resume` / `thread/resume` / `session/load` 无感拉起，**立刻生效**；
> - 会话正在**运行本轮**：保存配置并提示「当前轮结束后自动生效」。

### 7.2 与驾驶舱既有机制的协同规则（Q12 / Q16）

1. **Goal Mode 协同**：父会话处于活跃 Goal Mode 且 `waitingForDelegations === true` 时，`canParkSession()` 与 Goal 长时巡检均识别为正常等待态，不误报阻塞；子会话自身默认不继承也不开启 Goal Mode。
2. **父会话打断与生命周期保护**：
   - 主会话在等待子任务期间点**打断**：先级联向所有活跃子会话发中断并置 `cancelled`，再把控制权交还给用户；
   - 存在任何活跃子任务（`queued | running | waiting_approval | rate_limited`）时，`accept` / `archive` / `unloadWorktree` / `escape` / `switch` / `handoff` 统一返回 `409 { activeDelegations: [...] }`，前端弹窗提供「先停止子任务再继续」一键闭环；
   - 父会话归档或删除时，经 `parent_work_item_id ON DELETE CASCADE` 与归档服务级联归档/删除所有子会话记录（归档后仍可只读回看历史协作卡与子会话过程）。
3. **系统通知扩展（[notifications.ts](../../../desktop/src/notifications.ts)）**：新增通知类型 `delegation_approval`（子任务等你审批）、`delegation_attention`（触达轮次上限 / 连败 2 次 / 429 需改派）与 `delegation_long_run`（子任务超 30 分钟提醒），点击通知直接定位主会话并高亮对应协作卡/自动展开右侧子会话 Tab。
4. **内置协作 Skill 模板（Q13）**：在 [session-skills.ts](../../../src/task-center/session-skills.ts) 的 `builtin` 层提供两个只读可预览、零污染用户磁盘的内置协作模板（仅当会话开启协作或用户引用时自动提示开启协作开关）：
   - `/collab-verify`：「完成开发与自测后，使用 `yanshi-collab delegate` 委派一个异构引擎（优先不同模型）以 `readonly` 模式做兜底代码与边界校验；若校验指出阻塞问题，修复后使用 `--continue <delegationId>` 续接原校验子会话复检，直至通过后向用户汇报。」
   - `/collab-dual-review`：「完成后同轮并发委派两个异构引擎（均为 `readonly`），分别审查『边界正确性与回归风险』与『架构简洁性与可维护性』，汇总两者结论修正后汇报。」

---

## 8. 桌面端 UI 与交互设计（遵守 [DESIGN.md](../../../desktop/DESIGN.md)）

### 8.1 整体布局与右侧分屏融合（Verre 风格）

严格沿用 [DESIGN.md](../../../desktop/DESIGN.md) 的极简纸面、四语义色（等我红、运行蓝、结束灰、失败墨黑加粗，不新增花哨主色）与 4px 栅格体系；**不新增第四栏**，直接把子会话作为新 Tab 类型融入现有右侧分屏工作台（[workbench.ts](../../../desktop/src/workbench.ts)）：

```ts
export interface WorkbenchDelegationTab {
  kind: 'delegation';
  id: string;                 // `delegation:${delegationId}`
  delegationId: string;
  childWorkItemId: string;
  childStageId: string;
  parentWorkItemId: string;
  title: string;
  targetAgentId: string;
  targetEngine: string;
  mode: DelegationMode;
}

export type WorkbenchTab = WorkbenchDiffTab | WorkbenchFileTab | WorkbenchDelegationTab;
```

- **宽屏（`>= 1280px`）**：左侧会话栏 + 中间主对话区 + 右侧分屏工作台三栏并排；工作台顶部 Tab 栏自由切换 `[Diff]`、`[export.ts]`、`[↗ Codex 校验 ×]`。
- **中屏（`820px ~ 1279px`）**：沿用既有 `WORKBENCH_AUTO_COLLAPSE_NAV_PX`，打开子会话 Tab 时自动临时收起左侧会话栏，保住主/子并排阅读宽度。
- **极窄屏（`< 820px`）**：沿用既有 `WORKBENCH_OVERLAY_MAX_PX` 回退为覆盖抽屉，Esc 关闭。

### 8.2 四处核心 UI 组件规格

1. **主对话区「内嵌协作卡片（Inline Delegation Card）」**：
   - 紧贴发起该委派的父轮次下方渲染；同轮并发多个只读子任务时自然成组纵向叠放（共享同一组头「并发协作 · 2 个子任务」）。
   - 卡片头单行呈现：`⇄ 委派 <Agent> · <模型> · 只读校验/可写 · <状态徽标> · <实时耗时>`。
   - **运行中**：下方展示 1～2 行紧凑实时步骤预览（复用 `.session-process` 单行命令/读文件预览样式）+ `[在右侧透视 ›]` `[取消]`；
   - **已完成 / 待父澄清 / 失败**：默认折成 2～3 行结论摘要（展开可看完整结论），若存在 `write` 增量改动或 `readonly` 越权告警（红色细左边框），提供 `[查看子任务改动 +N −M ›]` 直达右侧 Diff Tab；若为续接复检（`continuedFromRun > 0`），标注 `第 2 次复检 · 续接原会话`。
2. **主对话区顶部/输入框上方「等待协作状态条（Collaboration Dock Bar）」**：
   - 仅当 `waitingForDelegations === true`、`autoResumePaused === true` 或存在 `blockedReason` 时呈现（平时零占位，视觉咬合方式与 Goal Dock Bar 保持一致）：
     - 等待运行中：`等待子任务 Codex 校验中（本次链 1/6）` + `[暂停自动续跑]` `[打断全部]`；
     - 已暂停续跑：`子任务已结束，自动续跑已暂停` + `[交回主 Agent 继续]`；
     - 触达上限：`已达本次协作上限（6/6）` + `[追加 6 次并继续]`；
     - 撞 429 / 连败 2 次：清晰列出原因 + `[一键改派 ▾]` `[重试]`。
3. **双向冒泡审批卡**：
   - 当任一子会话产生待处理工具审批或显式提问时，在**主对话区输入框上方**直接浮出带子任务来源标签的红色边框审批卡（`子任务 Codex 等你批准`），同时在**右侧子会话 Tab 底部**同步显示同一张卡片；在任意一处点「允许这一次 / 拒绝并说明」，两侧经 SSE 即时消退，绝不强制切面板。
4. **左侧会话栏收拢 & 发送栏 `⇄ 协作` 开关**：
   - 侧栏主会话条目下方默认折叠子任务，仅在条目副行展示轻量信号蓝角标 `↗ Codex 运行中`（点击左侧小三角可展开看到各子任务条目并直开右侧 Tab）；一旦子任务需要审批、撞 429 或触发阻断，主会话条目**立刻顶入「等我」红字分组**，副行写明 `子任务 Codex 等你批准 · 等 1 分`。
   - 新建与进行中会话 `.cockpit-composer-controls` 在 `◎ 目标` 旁增设 **`⇄ 协作`** 胶囊开关：默认灰态关闭；点亮后显示信号蓝活跃态，点击右侧小箭头弹轻量配置浮层（勾选允许调用的本地 Agent 列表——默认全选已就绪的 Claude / Codex / `agy`，设置单链委派上限 1～20 默认 6，底部附快速插入 `/collab-verify` 按钮）。

---

## 9. 建议实施切片总览与验收边界

详细垂直切片任务清单、文件落点与逐片验收标准见配套计划 [2026-12-04-cockpit-agent-delegation-slices.md](../../plans/2026-12-04-cockpit-agent-delegation-slices.md)，拆分为 **6 个端到端可独立验证的垂直切片（`CD-01`～`CD-06`）**：

| 切片 | 核心可演示交付 | 类型 |
|---|---|---|
| **CD-01** | 三引擎探针固化 + 轻 CLI `yanshi-collab` + File-Box 协议与单元测试 + `v61` SQLite 迁移与 Store 层 | AFK |
| **CD-02** | `DelegationCoordinator` 核心引擎（并发/互斥锁、权限封顶、深度 1、上下文/回传组装、快照越权核验、非阻塞唤醒屏障、续接复检、容错与重启幂等恢复） | AFK |
| **CD-03** | 三引擎适配（Codex `writableRoots` & `readOnly`、Claude `--allowedTools`/`--disallowedTools`、`agy` 窄白名单）+ 全套 HTTP/SSE/OpenAPI 路由 + 生命周期保护 + 内置 `/collab-*` Skill 与 `auto_delegation` 记账 | AFK |
| **CD-04** | 前端数据层、子会话 SSE 流复用、`WorkbenchDelegationTab` 右侧分屏透视（支持直接审批/追问/取消）、系统通知 | AFK |
| **CD-05** | 主线内嵌协作卡、Collaboration Dock Bar（暂停续跑/续额/改派）、双向冒泡审批卡、侧栏父子收拢与 `⇄ 协作` 开关/浮层 + 亮/暗/窄窗浏览器视觉验收 | AFK |
| **CD-06** | 全量自动化回归、文档同步（`PRODUCT.md` / `CLAUDE.md` / `CONTEXT.md`）与打包签名 `偃师.app` 的三引擎真实账号交叉协作 HITL 闭环验收 | HITL |
