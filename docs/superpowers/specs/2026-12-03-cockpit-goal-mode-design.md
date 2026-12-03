# 偃师驾驶舱：三引擎原生目标模式（Goal Mode）设计方案

日期：2026-12-03

状态：需求、架构与视觉交互已通过 `/grill-me`（Q1～Q13 + Codex 桌面端目标条参考截图）全部分支收口，且已完成本机三引擎（Claude Code `2.1.311`、Codex `0.171.0-alpha.13.2`、Antigravity `agy 1.5.23`）隔离探针实测核验。本文件为正式设计规格，配套实施切片见 [2026-12-03-cockpit-goal-mode-slices.md](../../plans/2026-12-03-cockpit-goal-mode-slices.md)。尚未修改业务代码。

---

## 1. 背景、范围与外部参考

### 1.1 背景与范围边界

三个主流编程 CLI（Claude Code、Codex、Antigravity `agy`）均已原生提供面向长时自主运行的「目标模式（Goal Mode）」：用户给出一项可验证的完成目标后，Agent 在未真正达成目标前不会被单轮回答草率打断，能够持续自检、迭代修复直至目标达成或明确受阻。

当前偃师驾驶舱（`executor: local`）存在四处明显缺口：

1. **`/goal` 未接入命令与协议层**：[session-skills.ts](../../../src/task-center/session-skills.ts) 的原生命令白名单未放行 `goal`；[codex-live.ts](../../../src/task-center/codex-live.ts) 未接入 Codex 原生 `thread/goal/*` RPC 与推送通知；直接输入 `/goal` 会退化为普通文本或与状态行提示词冲突。
2. **缺少目标状态可视化与逃生控制**：会话界面无法看到当前激活目标、已持续耗时、已用 Token/预算与暂停/阻塞状态，也缺乏一键暂停、恢复与清除入口。
3. **驾驶舱单轮假设与长时目标循环冲突**：空闲休眠（`idleTimeoutMs`）、每轮强制拼接的 `SESSION_STATUS_PROMPT`（[session.ts](../../../src/task-center/session.ts)）、多轮自主续跑解析与多账号池限额轮换策略均未针对「目标模式」做保护性适配。
4. **范围明确收口**：本阶段**仅聚焦驾驶舱本机三引擎（Claude Code / Codex / agy，`executor: local`）的原生目标模式**；工厂模式（Docker / 远端 Worker）、Plan / Voice 等其他原生模式，以及 **Computer Use（浏览器操控与 macOS 桌面 GUI 操控）全部先搁置**，不混入本阶段。

### 1.2 外部参考借鉴与主动避坑

结合 **Orca（`stablyai/orca`）** 与 **T3 Code（`pingdotgg/t3code`）** 的公开实践及问题记录：

- **借鉴 Orca（Issue `#42322` 已落地）**：
  - 采用「输入框 `/goal` + 状态横幅」的双入口模型，并**按引擎真实原生能力分层暴露操作**：Codex 完整提供设置 / 暂停 / 恢复 / 清除；Claude Code 仅展示目标状态与清除按钮（绝不伪造暂停/恢复）；ACP 引擎诚实标注无上游目标状态推送协议。
- **主动规避 T3 Code 踩过的两个坑**：
  - **规避 `#2819` / Discussion `#6777`（Codex 阻塞目标卡死清不掉）**：T3 Code 把 `/goal clear` 当普通聊天消息发给 Codex，导致进入 `blocked` 状态的目标既不能由模型自行标为完成、又无法在 UI 清除，只能逃回原生客户端。偃师将 Codex 的所有目标控制操作全部直通原生 `thread/goal/set | get | clear` RPC 并显式携带 `origin: "user"`，提供可靠的阻塞逃生口。
  - **规避 `#29750`（Claude `/goal` 与 `/skill` 混发被忽略）**：明确 `/goal` 为**行首独占命令**，独立路由与校验，不与 `/skill-name` 混发。
- **视觉参照 Codex 桌面端**：
  - 目标条不占据会话页最顶部标题栏，而是参照用户提供的 Codex 桌面端截图，**紧贴现有 `.cockpit-composer` 输入框正上方内缩咬合展示**，保持 [DESIGN.md](../../../desktop/DESIGN.md) 的极简中性色体系与 4px 栅格秩序。

---

## 2. 已确认的设计决策（Q1～Q13）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| Q1 | 能力范围与执行域 | 聚焦**驾驶舱本机三引擎（Claude Code / Codex / agy，`executor: local`）的原生目标模式**；Computer Use（浏览器 + 桌面 GUI）先搁置；不动工厂 Docker / 远端 Worker。 |
| Q2 | 架构路线 | **原生优先**：三引擎均直通各自原生目标能力（Codex `thread/goal/*`、Claude 无头 `/goal`、agy ACP `/goal`），保持与原生终端会话兼容，不强写核心外层伪循环。 |
| Q4 | 协议与稳定性底线 | 只依赖各 CLI 公开/稳定的控制协议，不依赖未公开内部入口或厂商私有桌面 App 组件。 |
| Q5 | 入口与展示形态 | 统一提供行首 `/goal` 斜杠命令（收录进 `/` 补全）+ 新建/会话内轻量目标入口；展示形态参照 Codex 桌面端，在**输入框正上方**呈现内缩咬合的单行贴顶目标条（未设目标零占位），支持右侧 `⤢` 原地展开详情/编辑；按三引擎真实能力分层露出按钮；侧栏对应会话加轻量目标角标。 |
| Q6 | 驾驶舱既有机制协同 | ① **权限不静默提权**（`default` 档开目标给轻提示，允许一键切 `auto` / `bypassPermissions`）；② 目标 `active` 期间**豁免空闲休眠**并避开 `SESSION_STATUS_PROMPT` 诱导早停；③ 阻塞 / 审批 / 提问 / `usageLimited` / `budgetLimited` / 限流暂停 / `complete` 触发「等我」系统通知；④ 交接（`/switch`）与转交（`交给…`）**不自动继承激活态目标**，只把原目标与进展写进交接摘要；⑤ 非运行态目标在显式点「验收」时自动清理残留目标。 |
| Q7 | 预算控制与防失控 | **原生预算透传 + 长时提醒、不硬杀**：Codex 可选填 `tokenBudget` 直通原生字段；Claude / agy 遵守 [CLAUDE.md](../../../CLAUDE.md#L195) 只统计不硬限额原则，不做硬杀，改为可选长时运行提醒（通知不打断，随时一键清除/打断）。 |
| Q8 | 首版边界与 `/goal` 语法 | 首版**仅支持用户主动触发**的目标设置（不接 Claude `ProposeGoal` / `request_user_dialog` 弹窗，但对 Codex 仍实时订阅模型经 `create_goal` / `update_goal` 触发的 `thread/goal/updated` 状态以保持真相源一致）；`/goal` 作为**行首独占命令**：`/goal <描述>`、`/goal clear`（兼容 `stop / cancel / off`）、`/goal pause` / `/goal resume`（仅 Codex）、空 `/goal` 展开/聚焦目标区。 |
| Q9 | 前置探针与降级策略 | 动工前先跑三家本机隔离探针拿实锤；探通的原生落地；若某引擎上游无头协议存在硬缺陷则如实标注边界并引导交出终端，不伪造外层循环。 |
| Q10 | 开启目标的输入形态 | **单输入框优先**：新建栏加轻量「目标模式」开关（或行首输入 `/goal ...`），主输入框内容同时作为目标描述与首轮指令；仅 Codex 且开启目标时按需露出可选 `预算 (Token)` 小输入项。 |
| Q11 | 运行中暂停 / 清除语义 | **温和解绑**（不粗暴打断正在写文件的当前轮）：Codex 立即调 `thread/goal/set(paused)` 或 `clear`，当前轮平稳收尾不再续跑；Claude 若正在跑则排队等本轮结束自动清除；agy 因无独立 RPC，运行中点取消先界面内确认后打断并执行取消收尾。强制立即掐断当前轮仍走现有圆形「打断」按钮。 |
| Q12 | 多轮自主续跑与快照 | 按各引擎真实协议自然呈现：**Codex** 每次自主续跑作为独立轮次渲染（带「目标续跑」轻标签，保留 [local-snapshots.cjs](../../../docker/worker/local-snapshots.cjs) 每轮独立 Diff 快照，旧轮默认折叠）；**Claude / agy** 保持在当前轮内按步骤/目标检查点展开（不做伪拆轮）。 |
| Q13 | 账号池限额与提醒默认值 | 撞账号额度上限（Codex `usageLimited` / Claude 限流暂停）时**保守停下并推送通知，不自动跨账号池续跑目标**（避免通宵刷光全部账号额度）；Claude / agy 长时运行提醒默认 **60 分钟**发一次不打断通知（可配置或关闭）。 |

---

## 3. 本机三引擎隔离探针实测结果（2026-12-03）

在设计落地前，已在仓库新增并实际运行 3 个零外部依赖、全隔离 `HOME`、localhost-only 假模型 + macOS `sandbox-exec` 的真实 CLI 探针脚本。**三家引擎均已实测跑通**，同时暴露出多个如果不做探针就会直接踩坑的协议细节：

| 引擎与实测版本 | 探针脚本 | 探针结论 | 关键协议事实与必须规避的坑 |
|---|---|---|---|
| **Codex**<br>`0.171.0-alpha.13.2` | [codex-goal-mode.mjs](../../../scripts/probes/cockpit/codex-goal-mode.mjs) | **完全通过**（`nestedSandbox: true`） | 1. **`thread/goal/set({ status: "active", origin: "user" })` 自身会立即自动启动第 1 轮，并自主连续触发后续轮次**（实测 1 次 `set` 自主跑出 12 轮 `turn/started → turn/completed`）——**严禁在 `thread/goal/set(active)` 后再重复发 `turn/start`**，否则会撞轮！<br>2. 自主续跑轮由 Codex 内部注入 `<codex_internal_context source="goal">...</codex_internal_context>`，首轮注入 `<codex_internal_context source="user_goal">` 与 `goal_objective`——解析器必须识别并隐藏这段内部 XML，将其归类为「目标续跑」轮而非假用户气泡。<br>3. **运行中调 `thread/goal/set({ status: "paused", origin: "user" })` 原生即温和解绑**：实测在跑轮以 `status: "completed"` 平稳收尾，且不再开启下一轮；恢复为 `active` 时自动开启新一轮。<br>4. **`tokenBudget` 原生生效**：设置 `tokenBudget: 100` 后，首轮消耗 1000 tokens 立即自动转为 `status: "budgetLimited"` 停下；**注意 `budgetLimited` 优先级高于 `paused`**（`budgetLimited` 态下直接 `set({ status: "paused", tokenBudget: 12345 })` 仍保持 `budgetLimited`，调高预算后恢复需设为 `active` 或先 `clear`）。<br>5. **`thread/resume` 响应不含 `goal` 字段**（`resumeResponseHasGoal: false`），恢复线程后必须立刻补发 `thread/goal/get` 同步目标状态。<br>6. Codex 默认向模型暴露 `get_goal` / `create_goal` / `update_goal` 三个内置工具，模型自身也能更新目标状态，核心必须常驻监听 `thread/goal/updated` 与 `thread/goal/cleared`。 |
| **Claude Code**<br>`2.1.311`（经真实 `agent-os-relay`） | [claude-goal-mode.mjs](../../../scripts/probes/cockpit/claude-goal-mode.mjs) | **完全通过**（`nestedSandbox: true`） | 1. `system/init.slash_commands` 原生包含 `"goal"`。<br>2. **与 `agent-os-relay` 快照边界 100% 兼容**：发送 `/goal <条件>` 正常触发 1 次 `UserPromptSubmit` (`cockpit-snapshot-prompt`)，随后模型工作 Pass #1 → Stop prompt hook 评估器返回 `{"ok": false}` → Claude 自动发出 `user` 事件 `"Stop hook feedback:\n[<条件>]: <原因>"` → 模型工作 Pass #2 → 评估器返回 `{"ok": true}` → 输出 `result` (`subtype: "success"`)，全程 `relayAlive: true`、`snapshotRounds: ["claude:1"]`。<br>3. **解析器关键适配**：`Stop hook feedback:\n[<条件>]: <原因>` 的 `type: "user"` 事件**不是用户输入**，必须解析为轮内「目标检查点（goal check-in）」步骤并累计迭代次数。<br>4. `/goal` 查询与 `/goal clear` 均走零模型开销的 `<synthetic>` 本地命令，输出 `<local-command-stdout>Goal set|active|cleared|No goal set...</local-command-stdout>`，不触发 `UserPromptSubmit`，`relay` 照常放行。<br>5. 评估器遇到错误（如 HTTP 400）或限流时，Claude 发出 `system/notification` 暂停目标但**不清除目标**；停进程后以 `--resume <sessionId>` 恢复，再发 `/goal` 返回 `Goal active: ...`，证明目标**跨进程重启原生持久化**，且恢复后 `/goal clear` 正常输出 `Goal cleared: ...`。 |
| **Antigravity (`agy`)**<br>`1.5.23` (`ACP`) | [agy-goal-mode.mjs](../../../scripts/probes/cockpit/agy-goal-mode.mjs) | **完全通过**（`nestedSandbox: true`） | 1. `available_commands_update` 原生上报 `"goal"`（`hasGoalCommand: true`）。<br>2. 通过 ACP `session/prompt` 发送 `/goal <任务>` 成功展开 `/goal` 提示词并激活 `NewGoalStopHook`：主模型第 1 次未输出 `<!-- GOAL_COMPLETE -->` 时，`agy` 自动在同一 `session/prompt` 内注入 `Stop hook blocked termination... Continuation: #1` 并触发第 2 次主模型调用；输出 `<!-- GOAL_COMPLETE -->` 后以 `stopReason: "end_turn"` 正常结束，且后续普通 prompt 仅调用 1 次模型（自动清除）。<br>3. **重大避坑实锤**：**仅发送 `session/cancel` 只会中止当前进行中的请求，绝不会清除 `agy` 轨迹里持久化的 `ActiveGoal`！**（实测 `session/cancel` 后直接发普通消息会重新触发 `NewGoalStopHook` 连续空转 11 次。）<br>4. **可靠退出方案已实测验证**：`session/cancel` 停下当前轮后，再补发一条显式取消目标提示词促使模型输出 `<!-- GOAL_CANCELLED -->`（实测 `explicitCancelModelCalls: 1`），之后的普通消息立即恢复 `postCancelNormalModelCalls: 1`，目标彻底清除。<br>5. `agent_message_chunk` 正文里会原样包含 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->`，解析器既可借此判定精确终态，也应在展示结论前剥离这两个 HTML 注释标记。 |

> 复跑命令（需允许本地回环端口监听，探针内部以 macOS `sandbox-exec` 限制 CLI 仅能访问本机假模型随机端口）：
> - `node scripts/probes/cockpit/codex-goal-mode.mjs`
> - `node scripts/probes/cockpit/claude-goal-mode.mjs`
> - `node scripts/probes/cockpit/agy-goal-mode.mjs`

---

## 4. 系统架构与统一目标状态模型

### 4.1 整体数据流

```mermaid
flowchart LR
    subgraph Desktop["偃师桌面端（desktop/src）"]
        Composer["新建/回复栏 .cockpit-composer\n单输入框 + 目标开关 + Codex预算\n/goal 行首独占命令"]
        DockBar["输入框上方 Goal Dock Bar\n单行收起 / 原地向上展开\n清除 · 暂停/恢复(Codex) · 展开"]
        Feed["会话对话流\nCodex 独立目标续跑轮(可折+Diff)\nClaude/agy 轮内目标检查点"]
        Sidebar["左侧会话列表\n轻量目标角标"]
    end

    subgraph Core["任务中心核心（src/task-center）"]
        API["HTTP & SSE API\n/stages/:id/goal*\n/stages/:id/command\n/cockpit/sessions/:id/stream"]
        Exec["LocalStageExecutor\n目标生命周期 · 温和解绑\n休眠豁免 · 长时提醒 · 通知"]
        CodexDrv["CodexDriver + CodexReplayParser\nthread/goal/set|get|clear\nthread/goal/updated|cleared\n屏蔽 codex_internal_context"]
        ClaudeDrv["ClaudeReplayParser\n/goal & /goal clear 识别\nStop hook feedback 检查点\nsystem/notification 暂停解析"]
        AgyDrv["AgyDriver + AgyReplayParser\n/goal 展开追踪\nGOAL_COMPLETE / GOAL_CANCELLED\n取消两步收尾"]
    end

    Composer --> API
    DockBar --> API
    API --> Exec
    Exec --> CodexDrv
    Exec --> ClaudeDrv
    Exec --> AgyDrv
    Exec -->|"SSE session.patch / snapshot"| DockBar
    Exec -->|"SSE"| Feed
    Exec -->|"GET /api/v1/cockpit"| Sidebar
```

### 4.2 统一领域类型（`SessionGoalState`）

在核心 `src/task-center/session.ts` 与 `src/task-center/api-contract.ts` 中定义统一的目标状态快照，挂入 `LocalCockpitSession.goal`（以及轻量摘要 `CockpitItem.goal` 供左侧栏角标与列表状态使用）：

```ts
export type SessionGoalStatus =
  | 'active'        // 进行中（目标循环生效）
  | 'paused'        // 已暂停（Codex 手动暂停，或 Claude 限流/报错自动暂停）
  | 'blocked'       // 受阻（Codex 连续受阻，或等待人工审批/提问导致停住）
  | 'usageLimited'  // 撞账号额度上限（保守停下，不自动跨号轮换）
  | 'budgetLimited' // 触达 Codex tokenBudget 上限
  | 'complete'      // 目标已达成（短时保留已完成提示，允许一键关闭或开启新目标）
  | 'cancelling';   // 温和解绑中（如 Claude 排队等待本轮结束清除，或 agy 正在执行取消收尾）

export interface SessionGoalCapabilities {
  /** 是否支持原生目标模式（探针/版本不支持时为 false 并附 unsupportedReason） */
  supported: boolean;
  /** 是否支持原生暂停与恢复（仅 Codex 为 true；Claude / agy 为 false） */
  canPauseResume: boolean;
  /** 是否支持原生编辑目标内容（Codex 经 thread/goal/set；Claude 经替换 /goal <新条件>；agy 为 false） */
  canEdit: boolean;
  /** 是否支持原生 Token 预算（仅 Codex 为 true） */
  supportsTokenBudget: boolean;
  /** 协议是否推送实时权威状态（Codex 为 true；Claude 为 partial；agy 为 inferred） */
  stateSync: 'native' | 'partial' | 'inferred';
  /** 上游协议不支持或受限时的如实说明 */
  unsupportedReason?: string;
}

export interface SessionGoalState {
  /** 目标文案（Codex objective / Claude condition / agy /goal 任务） */
  objective: string;
  status: SessionGoalStatus;
  /** 状态说明（例如 Claude 暂停原因、agy 取消中提示、Codex budgetLimited 提示） */
  statusDetail?: string;
  /** 仅 Codex 原生提供 */
  tokenBudget?: number | null;
  tokensUsed?: number;
  /** 已消耗时长（秒）：Codex 取原生 timeUsedSeconds，Claude/agy 由 startedAt 实时推算 */
  timeUsedSeconds?: number;
  /** 迭代/检查点次数（Codex 按目标续跑轮数，Claude 按 Stop hook feedback 次数，agy 按 Continuation/追踪） */
  iterations?: number;
  /** 开始与最后更新时间（ISO 8601） */
  startedAt: string;
  updatedAt: string;
  /** 目标是否由引擎侧原生恢复或模型自主创建 */
  source: 'user' | 'engine';
  /** 温和解绑待执行动作（如 Claude 运行中点击清除，排队等本轮结束发送 /goal clear） */
  pendingAction?: 'clear' | 'pause';
  /** 最近一次目标控制接口报错 */
  error?: string;
  capabilities: SessionGoalCapabilities;
}
```

> **设计说明**：`SessionGoalState` 在没有设置目标、或用户已显式清除目标且不在 `complete` 展示态时为 `undefined`，此时前端不渲染目标条，保持零视觉占位。当目标进入 `complete` 后，目标条保留「目标已完成」轻量态供用户确认并点清除或开启新目标；用户发送下一条新的普通指令或关闭提示条时自动收起。

### 4.3 持久化策略（SQLite v60 + 控制目录记录）

1. **SQLite 迁移 v60**（[db.ts](../../../src/task-center/db.ts)，当前最新为 v59）：
   - 仅在 `work_items` 增加 1 个可选 JSON 字段 `goal_mode_json TEXT`（记录新建会话时附带的初始目标配置 `{ enabled: true, objective?: string, tokenBudget?: number }`），供调度器首次认领创建会话尝试时按三引擎原生协议启动目标；与现有 `work_items.goal`（工作项需求原文）解耦，避免混淆旧工厂任务字段。
2. **尝试级运行时快照**（`<controlDir>/local.json`、`codex.json`、`agy.json`）：
   - **Codex**：原生状态真相源在 Codex 线程本身；`codex.json` 缓存最近一次 `thread/goal/updated` / `thread/goal/get` 快照，进程恢复（`thread/resume`）后主动发一次 `thread/goal/get` 校准。
   - **Claude Code**：原生真相源在 Claude transcript 的 `goal_status` 附件；核心通过增量日志解析器还原状态并缓存于 `local.json.goalSnapshot`；`--resume` 唤醒时如原记录存在非终态目标，优先沿用缓存并在必要时经轻量 `/goal` 对账。
   - **agy**：原生轨迹保存在 `agy` 会话 SQLite DB 中，ACP 不主动推送；核心把当前目标状态持久化到 `agy.json.goal`（含 `active / cancelling / complete`、`startedAt`、是否因 `session/cancel` 留下待清理残留标记 `needsCancelMarker: boolean`），避免重启或休眠恢复后丢状态。

---

## 5. 三引擎协议适配详细设计

### 5.1 Codex（`codex app-server` JSON-RPC）

涉及模块：[codex-live.ts](../../../src/task-center/codex-live.ts)、[codex-session.ts](../../../src/task-center/codex-session.ts)、[local-executor.ts](../../../src/task-center/local-executor.ts)。

1. **新建会话带目标启动**：
   - `CodexDriver` 完成 `initialize → initialized → thread/start` 后，**不走 `turn/start`**，直接发出：
     ```json
     {
       "id": "<seq>",
       "method": "thread/goal/set",
       "params": {
         "threadId": "<threadId>",
         "origin": "user",
         "objective": "<主输入框正文>",
         "status": "active",
         "tokenBudget": 50000
       }
     }
     ```
   - 依据探针实锤，`thread/goal/set(status: "active")` 会立刻由 Codex 自动启动第 1 轮并持续续跑；若用户在新建会话时还附带了图片/附件或显式 Skill，则改为先 `turn/start` 携带附件/Skill 完成首轮上下文交付，再立即或同步设置目标（待 GM-01 探针补充带附件场景确认最佳顺序，默认纯文本直走 `thread/goal/set` 避免撞轮）。
2. **已有会话设置 / 编辑 / 暂停 / 恢复 / 清除**：
   - **设置或编辑目标**：`thread/goal/set({ threadId, origin: 'user', objective, status: 'active', ...(tokenBudget !== undefined ? { tokenBudget } : {}) })`。
   - **暂停（温和解绑）**：`thread/goal/set({ threadId, origin: 'user', status: 'paused' })`。依据探针实锤，正在跑的轮次会平稳以 `completed` 结束，不再开下一轮。
   - **恢复**：`thread/goal/set({ threadId, origin: 'user', status: 'active' })`（若当前处于 `budgetLimited` 且用户调高了 `tokenBudget`，同一次调用同时传新 `tokenBudget` 与 `status: 'active'`）。
   - **清除（阻塞逃生口，规避 T3 `#2819`）**：`thread/goal/clear({ threadId, origin: 'user' })`。
   - **唤醒 / 重启恢复**：`CodexDriver` 在 `thread/resume` 成功回包后，紧跟发送一次 `thread/goal/get({ threadId })` 恢复目标状态。
3. **事件监听与自主续跑轮解析**：
   - `CodexDriver` 与 `CodexReplayParser` 持续消费 `thread/goal/updated`（更新 `objective / status / tokenBudget / tokensUsed / timeUsedSeconds / turnId`）与 `thread/goal/cleared`（清空当前目标）。
   - `CodexReplayParser` 解析每轮 `turn/started → turn/completed` 时：
     - 若某轮没有对应的用户 `inbox` 条目，且该 `turnId` 出现在 `thread/goal/updated` 或其内部上下文为 `<codex_internal_context source="goal">` / `source="user_goal"`，则标记该轮 `round.goalContinuation = true`（不渲染原始内部 XML 为用户气泡，只在轮头展示轻标签「目标续跑 #N」）。
     - 保留 [agent-os-relay](../../../docker/worker/agent-os-relay) 现有的 `turn/completed` 快照逻辑，每轮自主续跑天然拥有独立 Git tree 快照与增量 Diff。
4. **`SESSION_STATUS_PROMPT` 协调**：
   - Codex 的 `SESSION_STATUS_PROMPT` 在 `thread/start` 通过 `developerInstructions` 注入；调整文案补一句明确约束：「若当前线程处于活跃目标模式（Goal Mode），仅在目标完成、暂停或受阻停下时输出状态行，不要因单轮结束而提前放弃目标」，并在 `codex-session.ts` 中当 `goal.status === 'active'` 且存在自主续跑时保持会话态为 `running`（轮间短切换不闪跳为 `waiting`）。

### 5.2 Claude Code（`-p stream-json` + `agent-os-relay`）

涉及模块：[session.ts](../../../src/task-center/session.ts)、[local-executor.ts](../../../src/task-center/local-executor.ts)、[session-skills.ts](../../../src/task-center/session-skills.ts)。

1. **启动与命令通道**：
   - 将 `goal` 加入 `CLAUDE_VERIFIED_NATIVE_COMMANDS`（[session-skills.ts](../../../src/task-center/session-skills.ts#L265)），**区分带参与无参/清除两类执行路径**：
     - **`/goal <条件>`**：属于**开启目标工作轮**（非静默维护命令）——经探针实锤，它会触发 `UserPromptSubmit` (`cockpit-snapshot-prompt`) 并执行真实模型工作与 Stop prompt hook 评估，因此按普通工作轮发送 `claudeUserLine('/goal ' + condition)`（**绝不追加 `SESSION_STATUS_PROMPT`**，避免污染评估条件文本！）。
     - **`/goal clear`**（及别名 `stop / cancel / off`）与 **`/goal`**（查询）：属于**本地维护命令**（`kind: 'command'`，零模型调用，不触发 `UserPromptSubmit`，探针已验证 `agent-os-relay` 正常放行不报快照错）。
   - 新建会话勾选目标模式时，首条 `inbox` 直接发送 `/goal <主输入框正文>`（若含附件，在目标正文后附带工作项附件路径说明，探针补充核实带附件的 `/goal` 展开）。
2. **日志与流式事件解析（`ClaudeReplayParser`）**：
   - 识别 `<synthetic>` + `<local-command-stdout>` 输出：
     - `Goal set: <cond>` → 目标置为 `active`，记录 `objective`、`startedAt`、`iterations = 0`；
     - `Goal active: <cond> ...` → 对账同步 `active` / `paused`；
     - `Goal cleared: ...` / `No goal set` → 清空目标态。
   - **目标检查点识别（避免假用户气泡）**：识别 `type: 'user'` 且正文匹配 `/^Stop hook feedback:\n\[([^\]]+)\]:\s*([\s\S]*)$/` 的事件，不将其渲染为新的用户输入，而是作为轮内 `kind: 'goal_check'` 步骤（摘要展示评估未通过原因）并将 `iterations += 1`。
   - **自动暂停与达成判定**：
     - 识别 `type: 'system', subtype: 'notification'` 中匹配 `Goal paused` 的消息（如限流、额度用尽、API 拒绝、检查超时/达上限），标记 `goal.status = 'usageLimited'`（限流/额度类）或 `'paused'`（其余错误类）并记录 `statusDetail`；
     - 当目标激活轮以 `result (subtype: 'success')` 正常结束且未收到 `Goal paused` 通知、且未被用户打断时，判定目标已由 Stop hook 评估器确认达成，置为 `goal.status = 'complete'`。
3. **运行中温和清除（Q11）**：
   - 若 Claude 空闲/暂停时用户点「清除目标」或输入 `/goal clear`：立即发出 `/goal clear` 本地命令清除；
   - 若 Claude 正在运行中用户点「清除目标」：在控制目录写入 `pendingGoalAction: 'clear'`（界面目标条显示 `正在等待本轮结束后清除…`），跟随循环监测到当前 `result` 落地且目标仍未达成时，立即自动补发 `/goal clear`；若用户主动点「打断」圆按钮中止当前轮，中断收尾后同样立即消费 `pendingGoalAction: 'clear'`。
4. **休眠唤醒与 `--resume` 持久化**：
   - 探针已确认 Claude `--resume` 原生恢复目标。核心唤醒进程后如 `local.json.goalSnapshot` 为 `paused` / `active`，无需重复发送 `/goal <条件>`（避免覆盖原进度），仅在用户显式点击同步或发新消息时自然续跑。

### 5.3 Antigravity（`agy acp`）

涉及模块：[agy-live.ts](../../../src/task-center/agy-live.ts)、[local-executor.ts](../../../src/task-center/local-executor.ts)、[session-skills.ts](../../../src/task-center/session-skills.ts)。

1. **启动与命令通道**：
   - 将 `goal` 加入 `AGY_VERIFIED_NATIVE_COMMANDS`（[session-skills.ts](../../../src/task-center/session-skills.ts#L329)），与 `available_commands_update` 动态交集校验（探针已确认 `agy 1.5.23` 上报 `"goal"`）。
   - 启动目标时经 ACP `session/prompt` 发送 `/goal <任务>`（**不拼接 `SESSION_STATUS_PROMPT`**，避免与 `<!-- GOAL_COMPLETE -->` 退出条件冲突）。
2. **状态推断与标记剥离（`AgyReplayParser`）**：
   - 发出 `/goal <任务>` 后，`agy.json.goal` 置为 `{ objective, status: 'active', startedAt, stateSync: 'inferred' }`；
   - 流式解析 `agent_message_chunk` 时，检测 `<!-- GOAL_COMPLETE -->` 与 `<!-- GOAL_CANCELLED -->`：
     - 命中 `<!-- GOAL_COMPLETE -->` 且本轮 `session/prompt` 返回 `end_turn` → 目标置为 `complete`；
     - 命中 `<!-- GOAL_CANCELLED -->` → 清除目标；
     - 展示正文与结论渲染前统一剥离 `<!-- GOAL_COMPLETE -->` 与 `<!-- GOAL_CANCELLED -->` 注释标记（不污染 Markdown 视图）。
3. **可靠取消两步协议（规避探针发现的 `session/cancel` 残留坑）**：
   - 探针实测证明：`agy` 仅收 `session/cancel` **不会**清除轨迹里的 `ActiveGoal`，下一条普通消息会被重新锁进 `NewGoalStopHook`。
   - 因此，偃师对 `agy` 实现明确的两步收尾：
     1. **用户点「取消目标」且当前正在运行**：界面内二次确认「取消目标将打断当前执行，确认取消？」，确认后置 `goal.status = 'cancelling'`，发送 `session/cancel`；待 `session/prompt` 返回 `cancelled` 后，自动紧跟发送一条轻量收尾 `session/prompt`（`"用户已取消当前目标，请不要继续执行，直接确认取消并在回复末尾输出 <!-- GOAL_CANCELLED -->。"`）；收到 `<!-- GOAL_CANCELLED -->` 后彻底清掉目标态。
     2. **用户此前手动点了普通「打断」圆按钮中止了目标轮**：`agy.json.goal` 标记 `status: 'paused'` 与 `needsCancelMarker: true`（提示「目标已中断但尚未清除，发消息前可点清除以退出目标循环」）；若用户点「清除目标」，执行上述取消收尾提示词清除 `ActiveGoal`。
   - 在目标条展开详情里如实标注：`agy ACP 协议不主动回传目标状态，当前状态由偃师按对话流推断`。

---

## 6. 核心 API、斜杠路由与驾驶舱机制协同

### 6.1 核心 HTTP & SSE 接口扩展

在 [api-contract.ts](../../../src/task-center/api-contract.ts) 与 [http.ts](../../../src/task-center/http.ts) 扩展以下端点（均沿用 Bearer 鉴权、`?attempt=` 版本校验与幂等语义）：

| 方法与路径 | 用途 | 校验与返回 |
|---|---|---|
| `POST /api/v1/work-items`（扩展） | 新建驾驶舱会话时可选携带 `goalMode?: { enabled: true; tokenBudget?: number }` | `goalMode.enabled` 为真时，以 `goal`（主输入正文）作为目标文案启动；非 Codex 传入 `tokenBudget` 返回 `400` 明确提示仅 Codex 支持。 |
| `POST /api/v1/stages/:id/goal?attempt=` | 设置或更新会话目标 `{ objective, tokenBudget?, mode?: 'set' \| 'edit' }` | 仅限驾驶舱本地会话；若处于 `hibernated` 则唤醒后应用；返回最新 `SessionGoalState`。 |
| `POST /api/v1/stages/:id/goal/pause?attempt=` | 暂停当前目标 | 仅 Codex 支持；Claude / agy 返回 `400`（「该引擎原生不支持暂停目标」）。 |
| `POST /api/v1/stages/:id/goal/resume?attempt=` | 恢复已暂停/受阻/预算后目标 `{ tokenBudget? }` | 仅 Codex 支持；`budgetLimited` 态可同时携带提高后的 `tokenBudget`。 |
| `DELETE /api/v1/stages/:id/goal?attempt=` | 清除/取消目标（`{ confirmInterrupt?: boolean }`） | Codex 立即 `thread/goal/clear(origin: 'user')`；Claude 空闲立即发 `/goal clear`、运行中登记 `pendingGoalAction: 'clear'`；agy 运行中须 `confirmInterrupt: true` 才执行打断+取消收尾。 |
| `GET /api/v1/cockpit` & `GET /api/v1/cockpit/sessions/:stageId` & SSE `/stream` | 增量回传 `goal?: SessionGoalState` | 复用现有 50ms 合并节流与 `session.patch` / `session.snapshot` 增量推送，零新增轮询。 |

### 6.2 `/goal` 行首独占斜杠命令解析（规避 T3 `#29750`）

在 [session-skills.ts](../../../src/task-center/session-skills.ts) 与 [desktop/src/slash.ts](../../../desktop/src/slash.ts) 新增统一 `/goal` 命令解析规则：

- 仅在消息**行首**触发（`/^\/goal(?:\s+([\s\S]*))?$/i`），且当输入为 `/goal ...` 时**跳过 `extractMatchedSkills()` 技能提取**，避免与 `/skill` 混发冲突；
- 子命令分发：
  - `/goal`（无参数）→ 前端直接展开/聚焦输入框上方的 Goal Dock Bar（不发请求）；
  - `/goal clear` | `/goal stop` | `/goal cancel` | `/goal off` → 调用 `DELETE /api/v1/stages/:id/goal`；
  - `/goal pause` → 调用 `POST /api/v1/stages/:id/goal/pause`（非 Codex 在界面轻量提示不支持，不发无效文本）；
  - `/goal resume` → 调用 `POST /api/v1/stages/:id/goal/resume`（非 Codex 轻提示不支持）；
  - `/goal <目标描述>` → 在新建会话等价于「以目标模式发布会话」，在已有会话调用 `POST /api/v1/stages/:id/goal`。

### 6.3 与既有驾驶舱机制的协同规则

1. **权限档位不静默提权**：
   - 沿用会话当前权限（`default` / `auto` / `bypassPermissions`）；
   - 当用户处于 `default`（逐项询问）开启目标模式时，在目标条展开区或轻提示处给出一句不阻断提示：「当前为逐项询问，目标运行遇操作会暂停等你确认」并附快捷切换按钮（`切到自动判断` / `全量放开`）。
2. **空闲休眠豁免**：
   - 在 [local-executor.ts](../../../src/task-center/local-executor.ts) 的空闲回收判断中，只要会话存在 `goal?.status === 'active' || goal?.status === 'cancelling'`，一律将 `canPark = false`（`parkBlockReason = '目标模式运行中'`），绝不在自主续跑间隙误休眠进程。
3. **长时运行提醒（Claude / agy，不硬杀）**：
   - 在驾驶舱进程/偏好设置（[local-processes.ts](../../../src/task-center/local-processes.ts)）新增可选配置 `goalLongRunRemindMinutes`（默认 `60`，设为 `0` 关闭）；
   - 当 Claude 或 agy 目标持续处于 `active` 达阈值时，触发一次原生系统通知与对话轻提示（「目标已连续运行 60 分钟，仍在推进中」），不中断执行，也不因费用或时长硬杀。
4. **原生系统通知联动**：
   - 扩展 [notifications.ts](../../../desktop/src/notifications.ts) 候选判定：目标状态转入 `blocked`、`usageLimited`、`budgetLimited`、`paused`（仅异常/限流触发）、`complete`，以及运行中出现待审批/提问时，统一按 `stageId:attempt:goal:<status>:<updatedAt>` 去重触发 macOS 原生通知（前台正查看该会话时照旧抑制）。
5. **多账号池 `usageLimited` 保守边界（Q13）**：
   - 在 [local-executor.ts](../../../src/task-center/local-executor.ts) 的限额自动轮换拦截处，若当前会话存在活跃目标（`goal?.status === 'active'`）并撞上 `usageLimited` / `429` / `Individual quota reached`：
     - **不自动跨账号重启并恢复目标循环**；
     - 将目标标为 `usageLimited`（或 Claude 暂停态）并触发系统通知，由用户回到驾驶舱决定切号恢复还是等待额度重置。
6. **会话交接（`/switch`）、快照转交（`交给…`）与验收**：
   - **交接与转交**：[handoff-briefing.ts](../../../src/task-center/handoff-briefing.ts) 的 `buildHandoffBriefing` 新增可选「当前目标」小节（写入目标文案、状态、耗时/进度），但目标 Agent 启动时**不自动激活目标模式**；交接发起前若当前目标仍在 `active`，需先暂停/清除目标或等待当前轮结束并由系统提示确认解绑。
   - **验收**：会话仍在 `running` 时本就不能验收；当目标处于 `paused` / `blocked` / `usageLimited` / `budgetLimited` 等非运行态且用户显式点击「验收」时，核心在关闭输入前先自动清理残留目标（Codex 调 `thread/goal/clear(origin: 'user')`、Claude 发 `/goal clear`、agy 若 `needsCancelMarker` 则提示或标记清理），避免日后在原生终端打开旧会话时意外继续跑旧目标。

---

## 7. 前端 UI 与视觉设计（参照 Codex 桌面截图 & [DESIGN.md](../../../desktop/DESIGN.md)）

严格遵循 [DESIGN.md](../../../desktop/DESIGN.md)（苹果官网极简、90% 中性黑白灰 + 10% 单一强调色、Geist 字体、4px 栅格、Reicon 18px/1.5px/24×24 图标、禁止嵌套大框套小框与多余分割线），并 1:1 吸纳用户提供的 Codex 桌面端目标条布局。

### 7.1 输入框上方 Goal Dock Bar 结构

在会话页与新建页的 `.cockpit-composer-wrap` 内，目标条作为紧贴 `.cockpit-composer` 顶边的内缩贴顶条渲染（仅在有目标或展开编辑态时出现；未设目标时零高度、不占位）：

```text
   ┌──────────────────────────────────────────────────────────────┐
   │  ◎  进行中的目标  排查整个项目的性能问题 · 12m     [🗑] [⏸] [⤢]  │  ← .composer-goal-bar (左右内缩 12px，圆角 14px 14px 0 0，与下方输入框顶边无缝贴合)
 ┌─┴──────────────────────────────────────────────────────────────┴─┐
 │  继续补充说明，或输入 /goal 管理目标…                             │  ← .cockpit-composer (既有圆角 18px)
 │                                                                  │
 │  [Claude ▾] [模型 ▾] [自动判断 ▾] [◎ 目标]              [ ↑ ]    │
 └──────────────────────────────────────────────────────────────────┘
```

- **视觉规格**：
  - 位置与几何：左右各内缩 `12px`，顶部圆角 `var(--radius-lg)`（14px），底部与 `.cockpit-composer` 顶边零缝隙贴合（`margin-bottom: -1px`，`z-index` 置于输入框下方一层形成自然的层叠感，完全复刻截图层次）；背景使用 `var(--surface-sunk)`（暗色下比输入框略深一阶，亮色下浅灰中性层），边框 `1px solid var(--border)`。
  - **收起态（单行，高 `40px`，内边距 `0 12px`）**：
    - 左侧（`flex: 1; min-width: 0`）：
      - 单色线性靶心 Reicon（`18px` / `1.5px` 线宽；`active` 时柔和呼吸微动效，`prefers-reduced-motion` 下静止）；
      - 状态标题（`13px` `font-weight: 600` `var(--text-primary)`）：`进行中的目标` / `已暂停的目标` / `目标受阻` / `目标已达限额` / `目标已完成` / `正在清除目标`；
      - 目标摘要（`13px` `var(--text-secondary)` 单行 `text-overflow: ellipsis`）；
      - 实时指标（`12px` `Geist Mono` `var(--text-secondary)`）：`· 0s` / `· 12m`（Codex 设预算时追加 `· 42k/200k`）。
    - 右侧（单色线性图标按钮 `28×28px`，`gap: 4px`，悬停轻底色）：
      - **清除 `[🗑]`**：三引擎通用（`title="清除目标"`；Codex / Claude 温和解绑，agy 运行中触发展开内联二次确认）；
      - **暂停/恢复 `[⏸]` / `[▶]`**：**仅 Codex 渲染**（`capabilities.canPauseResume === true`）；
      - **展开 `[⤢]` / 收起 `[⤡]`**：三引擎通用，原地向上平滑展开。
  - **展开态（同容器原地向上展开，不弹遮罩层）**：
    - 完整多行展示目标正文（可滚动，上限 `140px`）；
    - 状态与引擎真实明细行（Codex：状态、耗时、已用 Token / 预算、自主轮数；Claude：迭代次数、暂停原因提示；agy：耗时、协议边界说明「ACP 不回传目标状态，当前为流式推断」）；
    - 内联操作区：
      - Codex：支持原地修改目标文案与可选 `Token 预算` 并保存（`budgetLimited` 时给出「提高预算并恢复」快捷表单）；
      - Claude：支持替换目标条件（等价发新 `/goal <新条件>`）或点击「清除目标」；
      - agy：运行中点击清除时在此区显示内联确认（「将打断当前执行并退出目标模式 · 确认 / 取消」，严格遵守 [CLAUDE.md](../../../CLAUDE.md#L245) 禁止 `window.confirm` 的规定）；
      - 若当前权限为 `default`，底部给出单行轻提示与快捷切档按钮。
  - **与既有顶部提示条的堆叠秩序**：当交接条（`--handoff`）、上下文 75%/85% 轻提示条、待审批卡片同时出现时，自上而下按 `审批卡片 → 交接条 / 上下文提示 → Goal Dock Bar → 输入框` 排列，互不遮挡，宽度均与输入框视觉对齐。

### 7.2 新建会话栏与侧栏角标

- **新建会话栏**：在底部控件区（`.cockpit-composer-controls`）新增一个轻量无框图标开关按钮 `◎ 目标`（遵循按意图显现原则，未开启时仅呈中性次要色图标+文字）；开启后：
  - 输入框 placeholder 切换为「输入目标与验收标准，Agent 将持续推进直至达成…」；
  - 仅当前选中引擎为 **Codex** 时，在开关旁按需滑出一个紧凑的 `预算（可选）` 输入胶囊（如 `200k`）；
  - 未开启时也可直接行首输入 `/goal <内容>`，自动同步点亮目标开关。
- **侧栏会话列表**：对存在 `goal.status === 'active'` 的活跃会话，在状态点旁展示一枚 `12px` 单色靶心小角标（悬浮 tooltip 显示目标摘要与已用时长）；当目标转为 `blocked` / `usageLimited` / `budgetLimited` / `complete` 时随既有逻辑归入「等我」分组并带对应状态文案。
- **对话流**：
  - **Codex**：`round.goalContinuation === true` 的自主续跑轮在轮头标示轻灰胶囊 `目标续跑 #N`，历史续跑轮默认折叠（最新一轮与含错误的轮默认展开），每轮保留既有按轮 Diff 入口；
  - **Claude / agy**：`Stop hook feedback` 渲染为轮内折叠过程里的紧凑检查点条目（`◎ 目标校验未通过 · 继续推进` + 原因摘要）。

---

## 8. 建议实施切片与验证计划

后续进入编码时按 5 个垂直切片推进，每片独立可测、可回归：

| 切片 | 内容 | 核心验证 |
|---|---|---|
| **GM-01：协议适配与探针固化** | 将 3 个隔离探针接入验收脚本规范，补齐带附件启动探针；在 `codex-live.ts`、`codex-session.ts`、`session.ts`、`agy-live.ts` 实现三引擎目标事件解析、内部上下文/注释标记剥离、Codex `thread/goal/*` 与 agy 两步取消驱动。 | 3 个真实隔离探针全绿 + 单元测试覆盖 Codex/Claude/agy 回放、增量流与重启恢复。 |
| **GM-02：核心生命周期、API 与持久化** | SQLite v60 `work_items.goal_mode_json`；`LocalStageExecutor` 实现目标 CRUD、温和解绑队列、空闲休眠豁免、长时提醒（60min）、`usageLimited` 阻断自动切号、`handoff-briefing` 目标摘要与验收自动清理；开放 `http.ts` / `api-contract.ts` 接口与 SSE 补丁。 | 核心集成测试覆盖新建带目标、运行中暂停/清除、休眠拦截、交接不继承、撞限额不跨号轮换与验收清理。 |
| **GM-03：`/goal` 斜杠路由与权限协同** | `session-skills.ts` 放行三引擎 `goal` 命令；`desktop/src/slash.ts` 实现 `/goal` 行首独占解析与子命令分发（不与 `/skill` 冲突）；补齐 `default` 权限轻提示与系统通知去重。 | `tests/session-skills.test.mjs` 与前端 `slash` 纯函数单测覆盖全部子命令与混发边界。 |
| **GM-04：Codex 风格 Goal Dock Bar 与对话流 UI** | 在 `desktop/src/ui/cockpit.ts` 与 `cockpit.css` 实现输入框正上方内缩贴顶 Goal Dock Bar（单行收起 + 原地展开 + 三引擎差异按钮）、新建栏目标开关与 Codex 预算项、侧栏靶心角标、Codex 续跑轮折叠与 Claude 检查点步骤；严格执行 `DESIGN.md` 规范。 | JSDOM 单测 + 真实浏览器/Tauri 亮暗双主题与窄窗（600px / 960px / 1440px）视觉渲染核验。 |
| **GM-05：三引擎端到端真机 HITL 验收** | 在打包签名的 `偃师.app` 中用真实账号实测 Codex（设预算/暂停/恢复/阻塞清除）、Claude（`/goal` 续跑/清除/`--resume`）、agy（`/goal` 达成与运行中两步取消），记录验收文档于 `docs/acceptance/`。 | 覆盖全部 3 家引擎真实闭环与 0 回归全量测试。 |

---

## 9. 暂缓项备忘（Computer Use）

按用户指示，Computer Use 已暂缓出本阶段，将前期调研的关键约束留档备查，待后续单独启动时直接承接：

1. **三家无头协议天然断层**：Claude Code 内置 `chicago` / `--computer-use-mcp` 在 `-p` 模式下被主动跳过且限 Pro/Max 订阅；Codex 桌面 `computer-use` 依赖 `ChatGPT.app` 私有宿主注入的 `node_repl + @oai/sky`；`agy acp` 未暴露桌面 Computer Use 协议。
2. **未来建议路线**：坚持公开稳定协议 + 标准 MCP，分「浏览器自动化（统一托管标准 Chrome DevTools / Playwright MCP，默认隔离 Profile）→ macOS 桌面 GUI（由已签名 `偃师.app` 统一持有 Screen Recording / Accessibility TCC 权限 + 标准 stdio MCP 薄转发 + 单会话排他锁 / 按 App 授权 / 全局急停热键）」两步实施。
