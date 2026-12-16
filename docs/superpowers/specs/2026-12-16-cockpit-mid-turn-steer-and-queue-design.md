# Armil 驾驶舱：多 Agent 运行中引导队列（Follow-Up Queue）与轮内插队（Steer）设计方案

日期：2026-12-16

状态：`MF-01`（SQLite `v71` 核心引导队列、`EngineCapabilities.midTurnInput`、`session-followup-queue.ts`、Pi-RPC relay `steer` 放行与 HTTP/SSE 契约）与 `MF-02`（三解析器 `insertedAfterStepId` 原地插入、桌面端 `followup-dock.ts`、停止/发送按钮解耦与 DOM 回归）已完成并验证通过。

前置基线：
- [本机编程驾驶舱设计](./2026-11-20-cockpit-design.md)（CK-01～CK-09）
- [开放式多 Agent 接入平台设计](./2026-12-11-multi-agent-platform-design.md)（MA-01～MA-05）
- [驾驶舱目标模式设计](./2026-12-03-cockpit-goal-mode-design.md)（GM-01～GM-03）
- [驾驶舱自主协作与主从子会话编排](./2026-12-04-cockpit-agent-delegation-design.md)（CD-01～CD-06）
- [移动端伴侣 Core API 与协议契约](./2026-12-08-mobile-companion-core-api-design.md)（M-CORE-01～M-CORE-05）

---

## 1. 背景、目标与硬边界

### 1.1 现状痛点
Armil 驾驶舱已通过 4 协议内核（`claude-stream` / `codex-rpc` / `acp` / `pi-rpc`）纳管 33+ 国内外主流 Coding Agent，但在**会话运行中追加对话**的体验上，与 Codex 桌面端 / TUI 的「输入框上方引导队列 + 无需等待整轮结束即可插入当前对话」存在四个结构性缺口：

1. **缺乏 Core 托管队列与输入框上方引导区**：运行中提交追加消息后，[`local-executor.ts`](../../../src/task-center/local-executor.ts) 直接写入不可变的 `AttemptInbox`，前端 [`desktop/src/ui/cockpit.ts`](../../../desktop/src/ui/cockpit.ts) 仅在对话流底部挂起只读灰泡（`.session-queued`）。用户既无法在输入框上方清晰总览待处理追加指令，也无法在送达前**编辑、撤回、重排或主动触发插队引导**。
2. **「排队等待」与「立即引导」语义混杂且跨引擎割裂**：
   - **Codex**（`codex-rpc`）：[`codex-live.ts`](../../../src/task-center/codex-live.ts) 在 `state.turnId` 存在时无条件发 `turn/steer`，用户无法选择「先排队、等本轮结束再发」。
   - **Claude Code**（`claude-stream`）：探针 [`claude-session.ts`](../../../scripts/probes/cockpit/claude-session.ts) 已实测向运行中 stdin 写入 `claudeUserLine` 会在下一工具返回边界原生注入当前轮；但同样因为直接进 `AttemptInbox`，无法先排队或撤回。
   - **Pi / OMP**（`pi-rpc`）：[`pi-rpc-driver.ts`](../../../src/task-center/engines/drivers/pi-rpc-driver.ts) 的 `piPromptLine` 已预留 `streamingBehavior?: 'steer' | 'followUp'`，但 [`local-executor.ts`](../../../src/task-center/local-executor.ts) 调用时未传入，且 [`docker/worker/agent-os-relay`](../../../docker/worker/agent-os-relay) 将运行中所有 `type === 'prompt'` 一刀切阻塞在 CLI 外，导致原生 steer 能力被封印。
   - **ACP 协议族**（Antigravity `agy` + 25+ 内置国内外 Preset + ACP Registry / 自定义 ACP）：标准 ACP v1/v2 `session/prompt` 为单并发请求-响应模型，无通用 `session/steer`，用户必须干等整轮跑完才能送入下一条指令。
3. **轮内注入消息在时间线上失真**：Codex `turn/steer` 与 Claude mid-turn user 在解析回放时全部被推入 `round.inputs`，渲染时堆在整轮最顶端，看不到「这条引导是在第几步工具之后插入的」。
4. **运行中「停止」与「输入」按钮冲突**：[`desktop/src/session-switch.ts`](../../../desktop/src/session-switch.ts) 中 `composerButton` 在运行中只要输入框有文字就会把「打断（■）」替换成「追加（↑）」，用户写到一半想先停掉当前轮还得先删空草稿。

### 1.2 核心目标
1. **Codex 级输入框上方引导体验**：运行中随时可追加多条指令，消息先停驻在输入框正上方的极简引导队列条（Follow-Up Dock），支持**查看、编辑、撤回、置顶、空输入框按 `↑` 召回最后一条编辑**，并支持一键或快捷键立刻插入当前对话。
2. **开放式多 Agent 诚实能力分层**：以声明式 `EngineCapabilities.midTurnInput` 覆盖全部 4 协议与 33+ Agent——原生支持轮内插话的引擎零中断注入；标准 ACP 引擎提供无损「打断并接力（保改动与上下文）」；不支持打断的受限引擎诚实降级为纯排队。
3. **崩溃可恢复 + 多端一致**：引导队列以 SQLite（`v71`）为单一事实来源，核心重启不丢队列，桌面端与 iOS 伴侣端经 `/api/v1/*` 与 SSE 实时同步且对旧版 iOS 零破坏。
4. **严守架构红线**：不向巨型 Hub（`local-executor.ts`、`http.ts`、`desktop/src/ui/cockpit.ts`）堆砌领域逻辑，新增独立状态机与 UI 模块；不新增 `active → deprecated` 依赖。

### 1.3 非目标与边界
- **不触动工厂流水线 / Docker 远端 Worker**：本设计仅面向本机驾驶舱会话（`template === 'session'`、`executor: 'local'`）；历史 PC-02 工作项指令纠正链路保持冻结。
- **不伪造协议能力**：对不支持原生轮内注入的 ACP 引擎，绝不在 UI 上伪装成“不打断当前轮”，必须诚实标明「打断并引导」并如实落盘被中止轮次的快照。
- **不改变既有 `AttemptInbox` 不可变协议契约**：`AttemptInbox` 继续只存已决定下发的协议帧，不对其做原地删除或覆盖；所有可变队列操作均在 Core SQLite 层完成。

---

## 2. 已确认的核心架构决策（D1～D10）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| **D1** | 运行中按 `Enter` 默认行为 | **默认先进入输入框上方队列（Queue）**，跨全部 33+ Agent 行为一致，方便预览、编辑与撤回；队列条提供一键 **「立即引导 / 打断并引导」**，输入框支持 **`⌥↩` 直接触发引导插队**（预留用户偏好扩展点，后续可按需支持切换默认动作）。 |
| **D2** | 多条排队消息排空策略 | **逐条顺序派发（Sequential Drain）**，本轮结束后每次原子认领队首 1 条派发，保持每条独立成轮、独立按轮 Diff 快照，便于审阅与回滚。 |
| **D3** | 队列托管位置 | **Core + SQLite 单一事实来源**（新增只追加迁移 `v71`：`session_queued_inputs` 表），绝不提前写入不可变的 `AttemptInbox`；实际下发时携带幂等 `deliveryKey = "followup:<queueId>"`。 |
| **D4** | 多 Agent 能力声明 | 在 `EngineCapabilities` 新增声明式字段 `midTurnInput: 'native-steer' \| 'interrupt-redirect' \| 'queue-only'`，彻底杜绝引擎名硬编码分支。 |
| **D5** | Tier 1 原生轮内注入 | 覆盖 `codex-rpc`（`turn/steer`）、`claude-stream`（运行中 stdin 注入 `claudeUserLine`）、`pi-rpc`（`prompt` 带 `streamingBehavior: 'steer'` 并放开 `agent-os-relay` 阻塞）；不中断当前轮、不丢当前工具进度。 |
| **D6** | Tier 2 无损打断接力 | 覆盖 `acp`（Antigravity `agy` 及 25+ 内置/自定义 ACP，`interrupt: true`）：Core 编排 `session/cancel` → 等待当前轮安全收尾并完成按轮快照 → 自动将目标引导项置顶派发为下一轮 `session/prompt`，保留已有文件改动与原 `sessionId` 上下文。 |
| **D7** | 安全停顿守卫（Pause Guard） | 当前轮结束时，若存在**待处理审批/提问卡**、**轮次报错（`round.error`）**、**用户手动点击停止**或**已登记本会话交接（`pendingSwitch`）**，自动暂停排空并在上方队列条提供 `[继续发送]`，防止失控连发。 |
| **D8** | 对话流时间线原地插入 | `SessionInput` 增量新增 `insertedAfterStepId` / `injectedMidTurn`，三大回放解析器记录轮内注入发生前的最后步骤 ID；UI 将轮内引导气泡原地渲染在对应步骤下方，不再全部堆回轮次最顶端。 |
| **D9** | 桌面 UI 极简秩序与按钮解耦 | 独立拆出 `desktop/src/ui/followup-dock.ts`，严格遵循 [desktop/DESIGN.md](../../../desktop/DESIGN.md)（90/10 中性色、Geist、4px 栅格、无嵌套卡片）；运行中将轻量 `[■ 停止]` 与主提交按钮解耦，打字不再顶掉停止按钮。 |
| **D10** | 多端兼容与北极星统计 | `/api/v1/*` 全部增量扩展，老版 iOS 客户端零破坏；仅消息**真正下发（`dispatched`）**时记入 `interventions`，队列中编辑或撤回的草稿不污染人工介入统计。 |

---

## 3. 多 Agent 协议能力矩阵与底层适配

### 3.1 声明式能力契约（`src/task-center/engines/types.ts`）

在 [`EngineCapabilities`](../../../src/task-center/engines/types.ts#L21-L40) 中新增：

```ts
export type MidTurnInputCapability =
  | 'native-steer'
  | 'interrupt-redirect'
  | 'queue-only';

export interface EngineCapabilities {
  // ... 既有字段保持不变
  midTurnInput: MidTurnInputCapability;
}
```

默认推导与 Preset 配置规则：
- `claude-code`（`claude-stream`）：`midTurnInput: 'native-steer'`
- `codex`（`codex-rpc`）：`midTurnInput: 'native-steer'`
- `defaultPiRpcCapabilities()`（`pi` / `omp` 及自定义 `pi-rpc`）：`midTurnInput: 'native-steer'`
- `agy` 与 `defaultAcpCapabilities()`（全部 25+ 内置 ACP Preset、ACP Registry、自定义 ACP）：若 `interrupt === true` 默认 `'interrupt-redirect'`，否则 `'queue-only'`。
- **运行时动态升级预留**：若某个 ACP 服务端在 `initialize` 握手中返回 `agentCapabilities.promptCapabilities.steer === true`（或等价扩展标记），`AgyDriver` 在 `agy.json` / `acp.json` 中记录 `supportsNativeSteer: true`，核心计算会话有效能力 `resolveSessionMidTurnCapability(engineCaps, runtimeState)` 时可自动升级为 `'native-steer'`。

### 3.2 四协议底层执行与回放细节

| 协议内核 | 排队（`queue`）下发时机与帧 | 立即引导（`steer` / `interrupt_redirect`）协议行为 | `agent-os-relay` 改动 | 回放解析与快照边界 |
|---|---|---|---|---|
| **`codex-rpc`**<br>(`codex-live.ts`, `codex-session.ts`) | 本轮 `turn/completed` 后，Core 自动调用 `codexSendText(..., forceNewTurn: true)` 发 `turn/start`（自动携带最新模型/思考强度/速度档位） | 调用 `codexSendText(..., forceNewTurn: false)` 发 `turn/steer`（带 `expectedTurnId: state.turnId`、支持文本 + `localImage` + `skill`）。若毫秒级撞上本轮刚结束导致 RPC 报错，沿用既有 `CodexDriver.retry` 自动改发 `turn/start` | 无阻塞改动（`relay` 本来就透传 `turn/steer`） | `CodexReplayParser` 收到 `turn/steer` 成功回包或 `userMessage` 项时，归入当前活跃轮 `inputs` 并记录当时 `round.steps.at(-1)?.id` 作为 `insertedAfterStepId`；快照仍在本轮 `turn/completed` 时记 1 次 |
| **`claude-stream`**<br>(`live-input.ts`, `session.ts`) | 本轮 `result` 结算后，Core 写入 `inbox.send(claudeUserLine(...))` 开启下一轮 | 立即写入 `inbox.send(claudeUserLine(...))`（带 `meta.midTurnSteer = true`），relay 立刻写进 CLI stdin；Claude Code 在当前轮下一工具返回边界把消息带入下一次模型请求（已由 [`claude-session.ts`](../../../scripts/probes/cockpit/claude-session.ts) 验证） | 无需改动（不触发重复 `UserPromptSubmit`，快照仍在本轮 `result` 时记 1 次） | `ClaudeReplayParser` 在活跃轮内匹配到 `--replay-user-messages` 回显的第 2+ 条用户消息时，归入 `current.inputs` 并记录 `insertedAfterStepId = current.steps.at(-1)?.id` |
| **`pi-rpc`**<br>(`pi-rpc-driver.ts`) | 本轮 `agent_end` 结算后，Core 写入 `piPromptLine(seq, body, images)`（无 `streamingBehavior`）开启下一轮 | 立即写入 `piPromptLine(seq, body, images, 'steer')`（带 `meta.midTurnSteer = true`） | **关键解锁**：[`docker/worker/agent-os-relay`](../../../docker/worker/agent-os-relay#L485) 修改阻塞条件——当 `isPiRpcProtocol && piPromptSeq !== undefined` 时，若 `parsed?.type === 'prompt' && parsed?.streamingBehavior === 'steer'` 则**放行写入 stdin**，且**不覆盖**当前主轮 `piPromptSeq`，仅记录 `promptOffsets[seq]` | `PiRpcReplayParser` 识别带 `streamingBehavior === 'steer'` 的 prompt 条目：不开启新轮、不覆盖 `activeSeq`，在消费对应 `logOffset` 或 `response(command: 'prompt', success: true)` 时并入 `activeRound.inputs` 并记录 `insertedAfterStepId`；轮次快照仍在主轮 `agent_end` 时记 `pi:${activeSeq}` |
| **`acp`**<br>(`agy-live.ts`, `acp-driver.ts`) | 本轮 `session/prompt` 回包落快照后，Core 写入下一条 `agyPromptLine(...)` | **Tier 2 打断接力**：标记该队列项 `status = 'steering'` + `dispatch_mode = 'interrupt_redirect'` 并置顶 → 调用 `interrupt(stage)` 发送 `session/cancel` → 等当前轮收尾并完成 `snapshots.recordRound` → Core 立即派发该队列项为下一轮 `session/prompt` | 保持对常规 `session/prompt` 的串行保护（确保打断轮快照完整落盘后再写下一条 `session/prompt`，不破坏按轮 Diff 边界） | 被打断轮保留已完成步骤与快照，状态为 `interrupted`（不视为失败错误）；接力轮正常开启新轮并携带 `injectionKind: 'interrupt-redirect'` 标记，展示为平滑接续 |

> **Codex 轮内换模提示**：Codex `turn/steer` 协议本身不接受 `model` / `effort` / `serviceTier` 参数。若用户在运行中刚切换了模型或思考强度，选择「排队」会在下一轮 `turn/start` 生效；点击「立即引导」则沿用本轮既有模型，UI 悬停提示诚实说明。

---

## 4. 核心架构与状态机设计（Core 托管队列）

### 4.1 模块拆分与职责边界（防巨型 Hub 膨胀）

严格遵循 [AGENTS.md](../../../AGENTS.md) 第 3.4 条「巨型 Hub 防膨胀」：

- **新增独立后端模块**：`src/task-center/session-followup-queue.ts`
  - `SessionFollowUpQueueStore`：基于 SQLite `session_queued_inputs` 的原子 CRUD（入队、编辑、撤回、置顶重排、认领、状态流转、清理归档/删除会话遗留项）。
  - `SessionFollowUpCoordinator`：集中编排 `enqueue`、`steerItem`（Tier 1 直通 / Tier 2 打断接力）、`onRoundSettled` 自动排空、`pauseQueue` / `resumeQueue`、超时回滚保护与能力解析。
  - `resolveMidTurnInputCapability(engineCaps, runtimeState)`：纯函数能力计算。
- **薄接线点**（仅做委托调用与视图透出，不写复杂状态机）：
  - `src/task-center/db.ts`：追加 `v71` 迁移。
  - `src/task-center/local-executor.ts`：暴露 `enqueueFollowUp` / `updateFollowUp` / `cancelFollowUp` / `steerFollowUp` / `resumeFollowUpQueue` 薄代理；在轮次终态变化时通知 `coordinator.onRoundSettled(stage, view)`；在 `parkSession` 空闲判定中纳入「队列非空则不可休眠」；在 `sendInput` 新增可选 `midTurnSteer?: boolean` 参数供 Tier 1 直通使用。
  - `src/task-center/http.ts` & `src/task-center/api-contract.ts`：路由与 Zod 契约接线 + `isDeviceAllowedRoute` 白名单补充。
  - `docker/worker/agent-os-relay`：仅修改 Pi-RPC `steer` 放行判断（~6 行）。
- **新增独立前端模块**：`desktop/src/ui/followup-dock.ts`
  - 负责输入框上方引导队列条（`data-session-followup-dock`）的纯函数 HTML 渲染、按键召回（空输入框按 `↑`）、单条内联状态与操作事件分发；`desktop/src/ui/cockpit.ts` 仅挂载容器槽位与转发操作。

### 4.2 SQLite 只追加迁移 `v71`

当前最高迁移版本为 [`v70`](../../../src/task-center/db.ts#L1870)，新增只追加迁移 `v71`：

```sql
-- v71：驾驶舱运行中引导队列（Follow-Up Queue & Mid-Turn Steer，MF-01）
CREATE TABLE session_queued_inputs (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL REFERENCES stage_tasks(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT,
  skills_json TEXT,
  actor TEXT NOT NULL DEFAULT 'admin',
  client_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'steering', 'dispatched', 'cancelled')),
  dispatch_mode TEXT NOT NULL DEFAULT 'queue'
    CHECK (dispatch_mode IN ('queue', 'steer', 'interrupt_redirect')),
  pause_reason TEXT,
  last_error TEXT,
  dispatched_attempt INTEGER,
  dispatched_seq INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_session_queued_inputs_active
  ON session_queued_inputs (stage_id, sort_order, created_at)
  WHERE status IN ('queued', 'steering');

CREATE UNIQUE INDEX idx_session_queued_inputs_client_idem
  ON session_queued_inputs (stage_id, client_message_id)
  WHERE client_message_id IS NOT NULL AND status != 'cancelled';
```

字段与约束说明：
- **`sort_order`**：单调递增整数（初始取同 `stage_id` 最大值 + 100），支持置顶（移至最小值 - 100）或调整顺序；Tier 2 触发 `interrupt_redirect` 时自动将该项置顶，确保本轮中止后第一时间派发的是用户点选的那一条。
- **`client_message_id` 局部唯一索引**：与现有 `/stages/:id/input` 幂等去重口径一致，网络抖动重试同一请求直接返回已入队的同一 `SessionQueuedInput`，不产生重复条目。
- **`attachments_json`**：入队时先调用 `attachments.deliver(workItemId, attachments)` 将附件安全落盘到工作项附件目录，记录 `DeliveredAttachment[]`（路径仅核心内部可见，对外视图映射为 `AttachmentMeta[]`），确保撤回编辑时附件不丢、跨核心重启仍可正常送达。
- **阶段级暂停状态**：在 `work_items` 或控制目录元数据（推荐复用轻量内存 + `session_queued_inputs.pause_reason` 落在队首或独立列，或在 `stage_tasks` 旁用单表 `session_queue_state(stage_id PRIMARY KEY, paused_reason TEXT, redirect_queue_id TEXT, redirect_started_at TEXT, updated_at TEXT)`）持久化暂停原因与进行中的 Tier 2 接力目标，保证**核心重启后暂停态与接力目标均不丢失**！

为确保核心重启完全无状态漂移，`v71` 一并创建轻量控制表：

```sql
CREATE TABLE session_queue_state (
  stage_id TEXT PRIMARY KEY REFERENCES stage_tasks(id) ON DELETE CASCADE,
  paused_reason TEXT
    CHECK (paused_reason IS NULL OR paused_reason IN ('approval', 'error', 'interrupted', 'switch_pending', 'manual')),
  redirect_queue_id TEXT,
  redirect_started_at TEXT,
  updated_at TEXT NOT NULL
);
```

### 4.3 队列项与接力编排状态机

```mermaid
stateDiagram-v2
  [*] --> queued: 运行中提交(queue)
  [*] --> steering: 运行中提交(steer / interrupt_redirect)

  queued --> queued: 编辑正文/附件 / 重排置顶
  queued --> cancelled: 用户撤回删除
  queued --> steering: 点击「立即引导 / 打断并引导」
  queued --> dispatched: 本轮正常结束 & 无停顿守卫 → 自动顺序派发队首

  steering --> dispatched: Tier 1 写入 AttemptInbox 成功\n或 Tier 2 中止完成并派发下一轮成功
  steering --> queued: Tier 2 打断超时(10s) / 取消失败 → 回滚保留并提示
  steering --> cancelled: 进程异常不可恢复且用户取消

  dispatched --> [*]
  cancelled --> [*]
```

### 4.4 关键竞态与边界处理规则

所有入队、编辑、撤回、触发引导、轮次结束自动排空均通过既有 **`withStageInputLock(stageId)`** 互斥锁串行化执行，彻底消除并发竞争：

1. **毫秒级「本轮刚结束」竞态平滑降级**：
   - 用户在运行中提交 `deliveryMode: 'queue'`，但请求到达 `withStageInputLock` 时会话已处于空闲（`state !== 'running'` 且无其他 `queued` 项、无暂停守卫）→ **直接立即作为普通新一轮下发**，避免消息莫名其妙卡在上方队列里。
   - 用户点击「立即引导（Tier 1）」或「打断并引导（Tier 2）」，但进锁时当前轮刚好已自然结束 → 无需打断、无需 `turn/steer`，**直接将其作为下一轮立即下发**，体验无缝。
2. **轮次结束自动排空的 5 大安全停顿守卫（Pause Guard）**：
   当 `local-executor` 监听到日志/状态推进使当前轮离开 `running` 状态时，触发 `coordinator.onRoundSettled(stage, view)`：
   - **例外优先（Tier 2 正在接力）**：若 `session_queue_state.redirect_queue_id` 指向一条 `status = 'steering'` 的队列项，且本轮已退出 `running`（不论是 `interrupted` 还是刚好自然 `review`），只要**无未处理审批卡**且**进程仍存活可收输入**，立即清除 `redirect_queue_id` 并原子派发该项进入下一轮 `session/prompt`！
   - **常规排空守卫（命中任一条即写 `paused_reason` 暂停自动排空，不擅自下发）**：
     1. `view.approvals.some(a => a.status === 'pending')` 或存在待处理的子会话冒泡审批 → `paused_reason = 'approval'`（审批全部处理完且下一轮继续跑/结束后自动恢复，或允许用户点 `[继续发送]`）；
     2. 最新一轮存在 `round.error`（鉴权/限额/断网/工具致命错误） → `paused_reason = 'error'`；
     3. 最新一轮为 `state === 'interrupted'` 且本次打断来自**用户手动点击停止按钮**（非 `redirect_queue_id`） → `paused_reason = 'interrupted'`；
     4. 会话存在已登记的本会话交接 `view.pendingSwitch` → `paused_reason = 'switch_pending'`（交接优先执行，若交接完成新引擎接手，队列仍保留给用户确认继续或自动交由新引擎）；
     5. 会话已归档（`archivedAt`）、已验收（`accepted`）或已交出本机终端（`elsewhere`） → 不排空，保持静默留存或提示。
   - **满足派空条件时**：按 `sort_order ASC, created_at ASC` 取出第 1 条 `status = 'queued'`，调用 `sendInput(..., deliveryKey: "followup:<id>")`，在事务中将其标为 `dispatched`（写入 `dispatched_attempt` / `dispatched_seq`）并记录 `store.recordStageInput`。
3. **Tier 2 打断接力超时与异常兜底**：
   - 触发 `interrupt_redirect` 时记录 `redirect_started_at`。启动一个受 guard 保护的 10 秒看门狗（核心重启后若发现 `redirect_started_at` 已超 10 秒同样触发回收）：
   - 若 10 秒内目标轮仍未结束且未收到终态信号，将该条状态安全回滚为 `queued`（保留置顶顺序）、清空 `redirect_queue_id`、写 `last_error = '当前 Agent 尚未响应打断请求，消息已保留在队列中，可重试或等待本轮结束'`，并通过 SSE 通知界面。
4. **与自主协作（CD-01～CD-06）、目标模式（Goal Mode）的联动**：
   - **自主协作**：若父会话已结束当前轮正在等待活跃子任务回传（`activeDelegations > 0`），自动排空默认不抢跑打断等待屏障；若用户主动点「立即引导」，允许直接发送给父会话（与既有行为一致）。
   - **目标模式（Goal Mode）**：
     - 运行中向处于 `active` 目标模式的会话点「立即引导」（Tier 1）→ 直接作为目标执行过程中的方向纠偏注入当前轮，**不解除目标模式**。
     - 目标处于 `complete` 后，排队消息在排空下发时沿用既有逻辑自动收起已完成的目标条。
     - 目标模式自主续跑（如 Codex `goalContinuation` 连续多轮）期间，若上方有 `queued` 消息，在**每轮续跑间隙**优先检查是否要插入或提示，不吞掉用户追加消息。
5. **与空闲休眠（`parkSession`）的联动**：
   - 进程治理扫描空闲会话准备休眠时，若 `session_queued_inputs` 存在 `status IN ('queued', 'steering')` 的记录，视为仍有待处理工作，**禁止休眠**（若用户手动触发休眠，先检查并在恢复唤醒时按顺序带起队列）。
6. **北极星介入统计与附件清理**：
   - **介入统计**：入队（`queued`）与编辑/撤回均**不写 `interventions`**；仅在 `dispatched`（无论是自动排空还是立即引导）时才调用 `store.recordStageInput` 记录为 `proactive` 介入，避免误算草稿编辑。
   - **撤回清理**：`DELETE /queue/:queueId` 标 `cancelled` 后，检查其附件是否已被任意已下发轮次引用，未引用则清理临时附件文件；若前端点击「编辑（放回输入框）」，走专用回填（取回文字 + 保留附件 ID 重新挂回 composer 附件槽，再删掉原队列项），图片不丢失。

---

## 5. 对话流时间线「原地插入」设计与回放解析

### 5.1 领域模型增量（`src/task-center/session.ts`）

在 [`SessionInput`](../../../src/task-center/session.ts#L232-L243) 增量新增三个可选字段（向后兼容旧快照与旧版 iOS）：

```ts
export interface SessionInput {
  seq: number;
  text: string;
  at: string;
  delivered: boolean;
  attempt?: number;
  attachments?: AttachmentMeta[];
  skills?: SessionInputSkill[];
  actor?: string;
  clientMessageId?: string;
  /** 本条输入是否作为轮内引导（mid-turn steer）插入到正在进行的轮次中 */
  injectedMidTurn?: boolean;
  /** 轮内注入时，紧邻其前的步骤 ID；渲染时原地插在该步骤下方而非轮次最顶端 */
  insertedAfterStepId?: string;
  /** 触发该输入的引导方式（供轻量微标展示） */
  injectionKind?: 'native-steer' | 'interrupt-redirect';
}
```

### 5.2 三大回放解析器的确定性锚点算法（重启后 100% 字节级一致）

关键要求：**核心重启后重读 `.log` 与 `inbox/` 必须算出完全相同的 `insertedAfterStepId`**，绝不依赖瞬时内存时间戳。

1. **`ClaudeReplayParser`（`src/task-center/session.ts`）**：
   - Claude Code 开启 `--replay-user-messages`，stdout 日志中会按实际消费时刻原样回显 `type: "user"` 行。
   - 当活跃轮 `this.current` 已存在（即 `this.current.inputs.length >= 1`）且读到匹配的新用户消息时，**直接取当前已解析出的 `this.current.steps.at(-1)?.id`** 作为 `insertedAfterStepId`，并设 `injectedMidTurn: true, injectionKind: 'native-steer'`。
2. **`CodexReplayParser`（`src/task-center/codex-session.ts`）**：
   - Codex `turn/steer` 在日志中产生 JSON-RPC response（匹配 `entry.method === 'turn/steer'`）以及后续 `item/started (userMessage)`。
   - 当解析到该 `turn/steer` 对应轮次且该轮已存在初始输入时，取当时该 `round.steps.at(-1)?.id` 作为 `insertedAfterStepId`（若 response 先于任何步骤到达，则 `insertedAfterStepId` 为 `undefined`，退回紧跟初始输入下方），并设 `injectedMidTurn: true, injectionKind: 'native-steer'`。
3. **`PiRpcReplayParser`（`src/task-center/engines/drivers/pi-rpc-driver.ts`）**：
   - 对 `parsed?.streamingBehavior === 'steer'` 的 inbox 条目，在读到其 JSON-RPC `response (command: 'prompt', success: true)` 或 `lineStartOffset >= entry.logOffset`（且 `activeRound` 存在）时，归入 `activeRound.inputs` 并记录 `insertedAfterStepId = activeRound.steps.at(-1)?.id`、`injectedMidTurn: true, injectionKind: 'native-steer'`。
4. **Tier 2 ACP 接力轮（`agy-live.ts`）**：
   - 由于是打断后开启的独立新一轮，不填 `insertedAfterStepId`，仅从 `InboxEntry.injectionKind === 'interrupt-redirect'` 透出 `injectionKind: 'interrupt-redirect'`，便于时间线展示轻量衔接微标。

### 5.3 时间线渲染规则
- 渲染一个 `SessionRound` 时：
  - 将 `round.inputs` 拆分为 `headInputs`（无 `insertedAfterStepId`）与 `inlineByStepId: Map<string, SessionInput[]>`（带 `insertedAfterStepId`）。
  - 轮次顶部照常渲染 `headInputs`；
  - 遍历 `round.steps` 时，每渲染完步骤 `step`，若 `inlineByStepId.has(step.id)`，紧接其后原地渲染用户引导气泡（带极简中性微标 `↳ 轮内引导`）；
  - 兜底：若某个 `insertedAfterStepId` 未命中任何展示步骤（例如落在已合并/被过滤的内部步骤上），按原顺序附在步骤末尾，确保绝不漏渲染任何一条用户输入。

---

## 6. HTTP / SSE 契约与多端（iOS 伴侣端）兼容性

### 6.1 公共视图与 SSE 增量结构

```ts
export type SessionQueueItemStatus = 'queued' | 'steering';

export interface SessionQueuedInput {
  id: string;
  sortOrder: number;
  text: string;
  at: string;
  actor?: string;
  attachments?: AttachmentMeta[];
  skills?: SessionInputSkill[];
  clientMessageId?: string;
  status: SessionQueueItemStatus;
  dispatchMode: 'queue' | 'steer' | 'interrupt_redirect';
  lastError?: string;
}

export type SessionQueuePausedReason =
  | 'approval'
  | 'error'
  | 'interrupted'
  | 'switch_pending'
  | 'manual';
```

在 `SessionView`（`GET /api/v1/cockpit`、`GET /api/v1/cockpit/sessions/:id` 以及 SSE `session.snapshot` / `session.patch`）中增量透出：
- `queuedInputs?: SessionQueuedInput[]`（队列为空时省略或 `[]`）
- `queuePausedReason?: SessionQueuePausedReason`（未暂停时省略）
- `midTurnInputCapability?: MidTurnInputCapability`（当前会话所绑定引擎的实际运行态能力）

### 6.2 HTTP 接口契约

| 方法与路径 | 请求体 / 参数 | 响应 | 语义与权限 |
|---|---|---|---|
| `POST /api/v1/stages/:id/input` | 既有字段 + 可选 `deliveryMode?: 'auto' \| 'queue' \| 'steer' \| 'interrupt_redirect'` | `202` `{ seq?: number; queued?: SessionQueuedInput; deliveryMode: string }` | **向后兼容**：<br>• 会话空闲时一律立即下发，返回 `{ seq }`；<br>• 运行中传 `'queue'`：写入 SQLite 队列并返回 `{ queued }`；<br>• 运行中传 `'steer'` / `'interrupt_redirect'`：按引擎能力立即执行 Tier 1 或 Tier 2 引导；<br>• 老客户端未传（`'auto'`）：保持现有行为直接下发（或由核心配置决定），**零破坏旧版 iOS**。 |
| `PATCH /api/v1/stages/:id/queue/:queueId` | `{ text?: string; attachmentIds?: string[]; skills?: SkillRef[]; moveToTop?: boolean }` | `200` `{ queued: SessionQueuedInput }` | 仅允许编辑 `status === 'queued'` 的条目；若已被认领下发返回 `409 QUEUE_ITEM_ALREADY_DISPATCHED`。 |
| `DELETE /api/v1/stages/:id/queue/:queueId` | — | `200` `{ ok: true }` | 仅允许撤回 `status === 'queued'` 的条目；返回 `409` 若已下发。 |
| `POST /api/v1/stages/:id/queue/:queueId/steer` | `{ expectedMode?: 'native-steer' \| 'interrupt-redirect' }`（可选） | `202` `{ status: 'dispatched' \| 'steering'; seq?: number; queued?: SessionQueuedInput }` | 对队内某条触发立即引导：Tier 1 直接注入当前轮返回 `dispatched` + `seq`；Tier 2 置顶并启动打断接力返回 `steering`；Tier 3 返回 `409 MID_TURN_STEER_UNSUPPORTED`。 |
| `POST /api/v1/stages/:id/queue/resume` | — | `202` `{ resumed: boolean; dispatchedSeq?: number }` | 清除暂停状态并在满足条件时立即排空队首 1 条。 |

### 6.3 移动端白名单与旧版 iOS 兼容
- 在 [`src/task-center/http.ts`](../../../src/task-center/http.ts#L134-L162) 的 `isDeviceAllowedRoute` 中放行上述队列操作路由（仅限 `item.template === 'session'`，工厂工作项仍返回 `403 DESKTOP_ONLY`）：
  - `PATCH /api/v1/stages/:id/queue/:queueId`
  - `DELETE /api/v1/stages/:id/queue/:queueId`
  - `POST /api/v1/stages/:id/queue/:queueId/steer`
  - `POST /api/v1/stages/:id/queue/resume`
- **旧版 iOS 客户端降级**：忽略 `queuedInputs` 等新增字段，发消息仍按 `deliveryMode: 'auto'` 正常工作；新版 iOS 可直接渲染上方引导条并跨端同步桌面端排队的指令。

---

## 7. 桌面端 UI / UX 详细设计（严格遵循 `desktop/DESIGN.md`）

严格遵守 [desktop/DESIGN.md](../../../desktop/DESIGN.md) 的视觉铁律：**90% 中性黑白灰 + 10% 单一强调色（`--accent`）、Geist 字体、严格 4px 栅格、无渐变无霓虹、无大框套小框、无多余解释文案、Reicon 18px/1.5px 置入 24×24px 外框**。

### 7.1 空间结构（`.session-compose-wrap` 栈序）

```text
[ session-log 对话滚动区 ]
────────────────────────────────────────────────────────────
[ data-session-threshold ]       ← 上下文阈值提醒（有则显）
[ data-session-approvals ]       ← 最高优先级：审批 / 提问卡
[ data-session-collab-bar ]      ← 协作进度条
[ data-session-goal-bar ]        ← 目标模式 Dock Bar
[ data-session-followup-dock ]   ← 新增：引导队列条（紧贴输入框上缘，间距 8px）
┌──────────────────────────────────────────────────────────┐
│  .cockpit-composer.cockpit-composer-reply                │
│  [附件槽]                                                │
│  [输入框 contenteditable]                                │
│  [+] [交接] [协作] [目标]       [ctx] [模型] [■] [↑]     │
└──────────────────────────────────────────────────────────┘
[ data-input-note ]          [ data-session-compose-hints ]
```

### 7.2 引导队列条（`desktop/src/ui/followup-dock.ts`）视觉规范

1. **容器**：
   - 背景 `var(--surface)`，边框 `1px solid var(--border)`，圆角 `12px`，外边距 `margin-bottom: 8px`，无阴影，无内层嵌套边框卡片。
   - 内边距：`padding: 4px 8px`（4px 整数倍）。
   - 无排队项时整个容器 `hidden`，占零像素，不破坏平时极简留白。
2. **单条队列行（`.followup-row`）**：
   - 高度 `36px`（或内容极简对齐 `min-height: 36px; padding: 4px 8px; gap: 8px`），行间不画硬分割线，通过 `4px` 间距与悬停 `var(--surface-hover)` 区分。
   - **左侧**：
     - 状态图标（`16px` / `24×24px` 框）：排队态用静默 `var(--text-secondary)` 的 `↳` 队列图标；`steering` 进行态切换为轻量旋转/脉冲指示器。
     - 文本：`14px Geist Regular`、`var(--text-primary)`、单行省略（`text-overflow: ellipsis`），悬停 `title` 展示全文；若有附件，尾随极简紧凑计数 `📎 2`（`12px Geist Mono`、`var(--text-secondary)`）。
   - **右侧动作区**（桌面端常驻低噪声，不要求悬停才能发现主操作）：
     - **主操作按钮**（高度 `28px`，`padding: 0 10px`，圆角 `8px`，`12px Geist Medium`）：
       - `midTurnInput === 'native-steer'`：**`立即引导`**（`background: var(--accent-soft); color: var(--accent)`，悬停微加深；tooltip：`在当前步骤间隙直接注入本轮`）
       - `midTurnInput === 'interrupt-redirect'`：**`打断并引导`**（`background: var(--surface-hover); color: var(--text-primary)`；tooltip：`中止当前步并立即执行此指令，保留已有改动与上下文`）
       - `midTurnInput === 'queue-only'`：不渲染该按钮。
     - **次操作图标按钮**（`24×24px` 透明图标框，圆角 `8px`，悬停 `var(--surface-hover)`，Reicon 18px/1.5px）：
       - 编辑（铅笔图标，点击后将文字+附件+Skill 召回输入框并删除原队列项）
       - 撤回（关闭图标 `×`，点击即刻取消，**严禁调用 `window.confirm`**）
       - 多条时（≥ 2 条）：非首条显示轻量的「置顶（`↑`）」图标按钮。
3. **多条折叠与暂停头部**：
   - 队列条数 ≤ 3 条：全部直接平铺展示；
   - 队列条数 > 3 条：默认展示前 2 条 + 紧凑展开行 `展开其余 N 条排队`（点击切换展开/收起，最大高度 `180px` 内部滚动，不挤压对话流）。
   - **暂停态顶行**（`queuePausedReason` 非空时）：单行紧凑提示（不写长段解释文案），例如：
     - `approval`：`等待处理上方审批 · 队列已暂停`
     - `error`：`上一轮出错 · 队列已暂停` + `[继续发送]`
     - `interrupted`：`已停止 · 队列已暂停` + `[继续发送]`
     - `switch_pending`：`等待交接 · 队列已暂停`
4. **正在插入态（`status === 'steering'`）**：
   - 该行操作按钮禁用并替换为静态中性状态文字：`正在插入…`（Tier 1）或 `正在打断并接力…`（Tier 2），一旦 SSE 收到该条已进入对话流即平滑移除。
5. **600px 窄窗响应式适配**：
   - 窄窗下主按钮保留短文案（`引导` / `打断引导`），次操作合并或保持紧凑 `24×24px`，确保文本列至少保留 `120px` 可读空间且零水平溢出。

### 7.3 运行中按钮解耦与键盘快捷键

1. **停止与发送按钮解耦**：
   - 当 `session.state === 'running'` 且 `canInterrupt` 时，在右下角主圆形按钮左侧常驻一个轻量停止图标按钮 `data-session-interrupt`（`28×28px`，圆角 `8px`，中性表面底色，图标 `■`，`title="打断当前轮（Esc×2 或点击）"`）。
   - 右侧主圆形按钮（`data-session-primary`）：
     - 运行中且输入框为空：置灰待输入（或仍可点击左侧 `■` 停止）；
     - 运行中且输入框有内容：可点击提交，默认入队（图标/tooltip 明确：`加入上方队列 · ↩ 入队 · ⌥↩ 引导`）。
2. **快捷键体系（对齐 Codex / Claude CLI 肌肉记忆，严格兼容 IME 组字检查）**：
   - `↩ Enter`（运行中）：提交至上方引导队列（`deliveryMode: 'queue'`）；
   - `⌥↩`（运行中）：直接触发立即引导（Tier 1 走 `steer`，Tier 2 走 `interrupt_redirect`，Tier 3 回退 `queue`）；
   - `⇧↩`：换行（不变）；
   - `↑`（**仅当输入框为空且光标在首行、上方存在 `queued` 条目**）：直接把最后一条排队消息召回输入框编辑（若输入框正在编辑刚召回的消息，按 `Esc` 可放弃编辑并放回原位或清空）。
   - 底栏 `.session-compose-hints`（运行中且输入框有焦点/内容时展示极简提示）：
     - Tier 1：`↩ 排队 · ⌥↩ 立即引导 · ⇧↩ 换行`
     - Tier 2：`↩ 排队 · ⌥↩ 打断并引导 · ⇧↩ 换行`
     - Tier 3：`↩ 排队 · ⇧↩ 换行`

---

## 8. 分片实施计划与验证矩阵（MF-01～MF-03）

### MF-01：核心队列底座 + SQLite `v71` + 4 协议驱动与 Relay 适配
- **改动清单**：
  - `src/task-center/db.ts`：追加 `v71`（`session_queued_inputs` + `session_queue_state`）。
  - `src/task-center/engines/types.ts`、`presets/native.ts`：加入 `EngineCapabilities.midTurnInput` 并在 `defaultAcpCapabilities` / `defaultPiRpcCapabilities` / 原生三家补全声明。
  - 新增 `src/task-center/session-followup-queue.ts`：完整实现队列持久化、Tier 1 / Tier 2 编排、5 大 Pause Guard、10s 超时回滚、幂等去重与重启恢复。
  - `docker/worker/agent-os-relay`：放开 `pi-rpc` 下 `streamingBehavior === 'steer'` 的阻塞且不覆盖 `piPromptSeq`。
  - `src/task-center/engines/drivers/pi-rpc-driver.ts`：`PiRpcReplayParser` 识别 steer 条目归入当前活跃轮。
  - `src/task-center/local-executor.ts`、`src/task-center/http.ts`、`src/task-center/api-contract.ts`：薄接线、`POST /input` 增量 `deliveryMode`、4 个队列路由、SSE 增量字段、`isDeviceAllowedRoute` 白名单、休眠防误回收。
- **单测验收**：新增 `tests/cockpit-followup-queue.test.mjs`，覆盖：
  - 入队 / 编辑 / 撤回 / 置顶 / 幂等 `clientMessageId`；
  - 轮次结束逐条顺序排空 + 5 种 Pause Guard 暂停与 `resume`；
  - Tier 1（Codex / Claude / Pi-RPC）立即引导与毫秒级轮结束竞态降级；
  - Tier 2（ACP / agy）打断接力状态机、快照保护与 10s 超时回滚；
  - 核心重启模拟（重开 SQLite + 重放日志）不丢队列不重复下发；
  - 移动端 `device` 令牌对驾驶舱会话放行、对工厂工作项返回 `403 DESKTOP_ONLY`。

### MF-02：对话流时间线原地插入 + 桌面端上方引导条 + 按钮解耦
- **改动清单**：
  - `src/task-center/session.ts`、`codex-session.ts`、`engines/drivers/pi-rpc-driver.ts`：解析并持久化输出 `insertedAfterStepId` / `injectedMidTurn` / `injectionKind`。
  - `desktop/src/api.ts`、`desktop/src/cockpit.ts`、`desktop/src/session-switch.ts`：客户端 API、SSE 补丁合入（支持 `queuedInputs` / `queuePausedReason` / `midTurnInputCapability`）、运行中停止/发送按钮解耦。
  - 新增 `desktop/src/ui/followup-dock.ts`：渲染引导队列条、编辑召回（含附件还原）、`↑` 键召回、`⌥↩` 快捷键与暂停续发。
  - `desktop/src/ui/cockpit.ts` & `desktop/src/styles/cockpit.css`：薄接入引导队列槽位与时间线原地插入气泡样式（严守 `DESIGN.md` 4px 栅格与 90/10 中性色）。
- **验证验收**：
  - 新增/扩展 `tests/desktop-cockpit-followup-dock-dom.test.mjs` 与 `tests/desktop-cockpit-session-stream-dom.test.mjs`；
  - 在真实浏览器 / WKWebView 验收亮暗双色、600px 窄窗、1～5 条排队折叠、编辑召回、原地插入气泡对齐与滚动锚定零跳动。

### MF-03：隔离真 CLI 探针 + 活地图沉淀与全量回归
- **改动清单**：
  - 扩展隔离探针（不调付费模型）：验证 Claude / Codex / Pi-RPC 真实轮内 Steer + 排队顺序派发、验证 `agy` 假 ACP 的打断接力与按轮快照完整性。
  - 更新 [docs/feature-map/features/cockpit-sessions.md](../../feature-map/features/cockpit-sessions.md)（归属新文件 `session-followup-queue.ts` / `followup-dock.ts`、更新契约与验证配方）与 [cockpit-engines-and-accounts.md](../../feature-map/features/cockpit-engines-and-accounts.md)、[CONTEXT.md](../../../CONTEXT.md) 术语。
  - 全量通过 `pnpm build`、`pnpm test`、`pnpm --filter agent-os-desktop build`、`pnpm map:check`。
