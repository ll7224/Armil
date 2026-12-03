# 偃师驾驶舱：三引擎原生目标模式（Goal Mode）实施切片计划

日期：2026-12-03

状态：自动化切片 `GM-01`～`GM-04` 与 `GM-05` 自动化回归/文档已全部完成（验收记录见 [2026-12-03-cockpit-goal-mode.md](../acceptance/2026-12-03-cockpit-goal-mode.md)）；剩余签名打包 `偃师.app` 三引擎真机账号 HITL 验收待执行。

总设计：[偃师驾驶舱：三引擎原生目标模式（Goal Mode）设计方案](../superpowers/specs/2026-12-03-cockpit-goal-mode-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付目标与切片依赖图

在偃师驾驶舱（`executor: local`）完整还原 **Codex、Claude Code、Antigravity (`agy`)** 三家引擎的原生目标模式（Goal Mode）：底层严格走三家公开稳定协议（Codex `thread/goal/*` RPC、Claude 无头 `/goal` + Stop prompt hook、agy ACP `/goal` + `NewGoalStopHook`），界面参照 Codex 桌面端在 `.cockpit-composer` 输入框正上方呈现内缩咬合的 **Goal Dock Bar**，并与驾驶舱的按轮 Diff 快照、空闲休眠、多账号池限额边界、系统通知、交接和验收形成闭环。Computer Use（浏览器与桌面 GUI）按共识暂缓，不纳入本计划。

每片均为端到端可独立验证、可独立合入的垂直切片（`GM-01`～`GM-05`）：

| 切片 | 可演示的端到端结果 | 类型 | 前置依赖 |
|---|---|---|---|
| **GM-01** | 统一 `SessionGoalState` 领域类型 + 三引擎原生目标驱动与日志回放解析（Codex `thread/goal/*` 与内部上下文屏蔽、Claude `/goal` 与 `Stop hook feedback` 检查点、agy `/goal` 与 `GOAL_COMPLETE`/`GOAL_CANCELLED` 两步取消）+ 3 个隔离探针补齐固化 | AFK | 无 |
| **GM-02** | SQLite `v60`（`work_items.goal_mode_json`）、核心目标生命周期与温和解绑队列、空闲休眠豁免、`usageLimited` 阻断跨号轮换、60min 长时提醒、交接摘要与验收自动清理、以及全套 `/stages/:id/goal*` HTTP / SSE / OpenAPI 接口 | AFK | GM-01 |
| **GM-03** | 三引擎 `goal` 原生命令白名单放行、`/goal` 行首独占斜杠解析（规避 T3 `#29750` 与 `/skill` 冲突）、前端 API / SSE 增量合入与目标系统通知（`goal_attention` / `goal_complete` / `goal_long_run`） | AFK | GM-02 |
| **GM-04** | Codex 桌面同款输入框上方 **Goal Dock Bar**（单行收起 + 原地向上展开 + 按引擎真实能力分层的清除/暂停恢复/编辑/提额恢复）、新建栏 `◎ 目标` 开关与 Codex 预算胶囊、侧栏靶心角标、Codex 独立目标续跑轮折叠与 Claude 检查点步骤、进程设置长时提醒项 | AFK | GM-03 |
| **GM-05** | 全量自动化回归、文档同步（`PRODUCT.md` / `CLAUDE.md`）、打包签名 `偃师.app` 的三引擎真机闭环 HITL 验收并沉淀验收记录 | HITL | GM-04 |

```mermaid
flowchart LR
    GM01["GM-01\n统一状态模型 · 三引擎驱动与解析\nCodex/Claude/agy 隔离探针固化"]
    GM02["GM-02\nSQLite v60 · 生命周期与温和解绑\n休眠豁免 · 限额边界 · HTTP/SSE"]
    GM03["GM-03\n/goal 行首独占命令 · 白名单\n前端 API/SSE 合入 · 系统通知"]
    GM04["GM-04\n输入框上方 Goal Dock Bar\n新建目标开关 · 续跑轮/检查点 UI"]
    GM05["GM-05\n全量回归 · 亮暗/窄窗视觉验收\n三引擎真机 HITL 闭环"]

    GM01 --> GM02 --> GM03 --> GM04 --> GM05
```

---

## GM-01：统一目标状态模型、三引擎原生驱动与回放解析

**用户故事**：核心能通过原生协议向 Codex / Claude Code / agy 下发、解析与追踪目标模式状态，正确区分 Codex 的自主续跑轮与用户气泡、把 Claude 的 `Stop hook feedback` 解析为轮内检查点、并在 agy 中准确识别和剥离 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 标记。

**前置依赖**：无（可立即开工）

### 实现范围（垂直贯穿）

1. **统一领域类型（`src/task-center/session.ts`）**：
   - 新增 `SessionGoalStatus`（`active | paused | blocked | usageLimited | budgetLimited | complete | cancelling`）、`SessionGoalCapabilities`、`SessionGoalState` 及 `goalCapabilitiesForEngine(engine)` 工厂函数（详见设计稿第 4.2 节）；
   - `SessionStepKind` 追加 `'goal_check'`；`SessionRound` 追加可选字段 `goalContinuation?: boolean`、`goalContinuationIndex?: number`；
   - 保持 `session-stream.ts` 兼容：`roundMeta()` 已按除 `steps` 外的全部轮字段序列化，`goalContinuation` 与 `goal_check` 步骤零改动兼容增量补丁。
2. **Codex 目标驱动与解析（`src/task-center/codex-live.ts`、`src/task-center/codex-session.ts`）**：
   - `codex-live.ts` 新增纯构造器：`codexGoalSetLine(seq, threadId, params)`、`codexGoalGetLine(seq, threadId)`、`codexGoalClearLine(seq, threadId)`（全部显式携带 `origin: 'user'`，规避 T3 `#2819`）；
   - `CodexState` 新增 `initialGoal?: { objective: string; tokenBudget?: number }` 与 `goal?: SessionGoalState`；
   - `CodexDriver` 握手逻辑升级：
     - 新建线程且设置了纯文本 `initialGoal` 时，在 `thread/start` 成功后**直发 `thread/goal/set(status: 'active')`，绝不重复发 `turn/start`**（探针实锤 `set(active)` 自身立即启轮）；
     - 恢复线程（`thread/resume`）成功后，立即自动补发一次 `thread/goal/get` 同步目标状态（探针实锤 `thread/resume` 回包不含 `goal`）；
     - 持续消费 `thread/goal/updated`、`thread/goal/cleared` 与 `thread/goal/set|get|clear` 响应，实时更新 `codex.json` 中的 `goal` 快照与报错；
   - `codex-session.ts` 增量与 rollout 解析升级：
     - 同步消费 `thread/goal/updated` / `thread/goal/cleared`；
     - 识别 Codex 自主续跑注入的 `<codex_internal_context source="goal">` / `<codex_internal_context source="user_goal">`（以及无对应用户 `inbox` 条目、但 `turnId` 属于目标推送的轮次），不渲染原始 XML 为假用户气泡，而是标记 `round.goalContinuation = true` 与自增 `goalContinuationIndex`；
     - 在 `developerInstructions` 的 `SESSION_STATUS_PROMPT` 补充目标模式共存说明（活跃目标期间勿因单轮结束误提前放弃目标）。
3. **Claude Code 目标回放解析（`src/task-center/session.ts`）**：
   - 在 `ClaudeReplayParser` 中识别三类探针已实锤的 `stream-json` 输出：
     - `<synthetic>` + `<local-command-stdout>` 的 `Goal set: <cond>`、`Goal active: <cond>...`、`Goal cleared: ...`、`No goal set...`；
     - `type: 'user'` 且正文匹配 `/^Stop hook feedback:\n\[([^\]]+)\]:\s*([\s\S]*)$/` 的评估反馈：不作为新用户输入、不新建轮次，而是向当前轮追加 `kind: 'goal_check'` 步骤（`name: '目标校验未通过'`、`text: reason`）并使 `iterations += 1`；
     - `type: 'system', subtype: 'notification'` 含 `Goal paused` 的事件：按原因归类为 `usageLimited`（含 `usage limit` / `rate limited`）或 `paused` 并写入 `statusDetail`；
     - 目标激活轮以 `result (subtype: 'success')` 正常结束且本轮未收到 `Goal paused`、未被打断时，置 `goal.status = 'complete'`。
4. **agy 目标驱动与解析（`src/task-center/agy-live.ts`）**：
   - `AgyState` 新增 `goal?: SessionGoalState` 与 `goalNeedsCancelMarker?: boolean`；新增两步取消收尾提示词常量 `AGY_GOAL_CANCEL_PROMPT`；
   - `AgyReplayParser` 与 `parseAgyTranscriptRounds` 识别 `agent_message_chunk` / 文本中的 `<!-- GOAL_COMPLETE -->` 与 `<!-- GOAL_CANCELLED -->`：推进状态至 `complete` 或清空目标，并在写入轮结论与步骤正文前统一剥离这两个 HTML 注释标记；
   - 当用户通过 `session/cancel` 中断了活跃目标轮但尚未收到 `<!-- GOAL_CANCELLED -->` 时，自动标记 `goalNeedsCancelMarker = true` 与 `status = 'paused'`，防止残留 `ActiveGoal` 在后续普通消息里重新锁进循环。
5. **隔离探针补充完善**：
   - 在 [codex-goal-mode.mjs](../../../scripts/probes/cockpit/codex-goal-mode.mjs) 补充核验「带 `localImage` 附件新建会话后设目标」与「`budgetLimited` 态提高预算并 `status: 'active'` 恢复」；
   - 在 [claude-goal-mode.mjs](../../../scripts/probes/cockpit/claude-goal-mode.mjs) 补充核验「`--add-dir` 附件路径附在 `/goal <条件>` 后仍正常触发 `UserPromptSubmit` 与 Stop hook」。

### 验收标准

- [x] 新增单元测试 `tests/cockpit-goal-parsers.test.mjs`，完整覆盖：
  - Codex：`thread/goal/set` 首发不重复 `turn/start`、`thread/resume` 后补 `thread/goal/get`、10 轮自主续跑 `goalContinuation` 标记与内部 XML 隐藏、`budgetLimited` / `blocked` / `paused` / `cleared` 状态转移；
  - Claude：`Goal set / active / cleared` 解析、`Stop hook feedback` 转 `goal_check` 步骤且不产生假用户消息、`Goal paused` 限流转 `usageLimited`、正常 `result` 转 `complete`；
  - agy：`/goal` 启动、`<!-- GOAL_COMPLETE -->` 与 `<!-- GOAL_CANCELLED -->` 状态推进及正文剥离、`session/cancel` 后 `goalNeedsCancelMarker` 标记。
- [x] 3 个真实 CLI 隔离探针（`codex-goal-mode.mjs`、`claude-goal-mode.mjs`、`agy-goal-mode.mjs`）全部 `passed: true`。
- [x] 既有 `tests/cockpit.test.mjs`、`tests/codex-live.test.mjs`、`tests/codex-cockpit.test.mjs`、`tests/agy-cockpit.test.mjs` 零回归。

**主要落点**：改动 `src/task-center/session.ts`、`src/task-center/codex-live.ts`、`src/task-center/codex-session.ts`、`src/task-center/agy-live.ts`、`scripts/probes/cockpit/{codex,claude}-goal-mode.mjs`；新增 `tests/cockpit-goal-parsers.test.mjs`。

---

## GM-02：核心生命周期、SQLite `v60`、HTTP/SSE 与驾驶舱机制协同

**用户故事**：可以通过核心 API 在新建会话或已有会话里设置、编辑、暂停（Codex）、恢复（Codex）与清除目标；运行中点暂停/清除采用温和解绑不粗暴破坏当前改动；目标活跃期间不会误休眠、不自动烧光多账号池，超过 60 分钟自动温和提醒，交接时带入摘要不自动继承，验收时自动清理残留目标。

**前置依赖**：GM-01

### 实现范围（垂直贯穿）

1. **数据库迁移 `v60` 与工作项存储（`src/task-center/db.ts`、`src/task-center/store.ts`）**：
   - 追加 `v60` 迁移：`ALTER TABLE work_items ADD COLUMN goal_mode_json TEXT;`（结构 `{ enabled: true; tokenBudget?: number }`，仅本地驾驶舱新建带目标会话使用，零影响工厂工作项）；
   - `TaskStore.createWorkItem` 支持持久化与读取 `goalMode`。
2. **长时提醒偏好配置（`src/task-center/local-processes.ts`）**：
   - 在 `ProcessPolicySettings` / `ProcessPrefsOverride` 中新增 `goalLongRunRemindMinutes`（默认 `60`，范围 `0..1440`，`0` 表示关闭），沿用 `<dataDir>/cockpit-process-prefs.json`（`0600`）原子持久化与免重启热生效；
   - 扩展 `GET / PATCH /api/v1/cockpit/processes/settings` 同步读写该字段。
3. **核心目标生命周期编排（`src/task-center/local-executor.ts`、`src/task-center/handoff-briefing.ts`）**：
   - **新建带目标启动**：
     - Codex：无附件/Skill 时把 `initialGoal` 交给 `CodexDriver` 握手后直发 `thread/goal/set(active)`；带附件/Skill 时先发 `turn/start` 交付附件/Skill，并登记握手后自动附带 `thread/goal/set`；
     - Claude Code：首条输入直接发 `/goal ${objective}`（含附件路径说明时附于后，**不拼 `SESSION_STATUS_PROMPT`**）；
     - agy：首条 `session/prompt` 直接发 `/goal ${objective}`（**不拼 `SESSION_STATUS_PROMPT`**），并持久化初始 `agy.json.goal`；
   - **运行时控制方法**：新增 `setGoal`、`pauseGoal`、`resumeGoal`、`clearGoal`（供 HTTP 与后续斜杠命令共用）：
     - 若会话已休眠（`parkedAt`），`setGoal` / `resumeGoal` / `clearGoal` 自动走既有 `pendingWakeup` 机制唤醒并执行；
     - **温和解绑（Q11）**：
       - Codex：`pauseGoal` / `clearGoal` 直接发 `thread/goal/set(paused)` / `thread/goal/clear`，不发 `turn/interrupt`；`resumeGoal` 支持可选提高 `tokenBudget` 后切回 `active`；
       - Claude：`clearGoal` 在空闲/暂停态立即发 `/goal clear` 本地命令；在运行中写入 `<controlDir>/pending-goal-action.json`（`{ action: 'clear', requestedAt }`），跟随循环监测到当前 `result` 落地或中断收尾后立即补发 `/goal clear`；
       - agy：`clearGoal` 空闲且存在 `goalNeedsCancelMarker` 时直接发 `AGY_GOAL_CANCEL_PROMPT`；运行中要求参数 `confirmInterrupt: true`（否则返回 `409 { requiresConfirmInterrupt: true }`），确认后设 `status: 'cancelling'` → 发 `session/cancel` → 等 `cancelled` 回执后自动发 `AGY_GOAL_CANCEL_PROMPT` 完成两步清零；
   - **五大既有机制协同（Q6 / Q7 / Q13）**：
     - **空闲休眠豁免**：`canParkSession()` 检查 `goal?.status === 'active' || goal?.status === 'cancelling'`，命中则禁止自动/LRU 休眠并标明 `parkBlockReason: '目标模式运行中'`；
     - **多账号池 `usageLimited` 保护**：在 `local-executor.ts` 的自动轮换触发点，检测若当前会话存在活跃目标，则**跳过自动跨号重跑**，将目标状态定格为 `usageLimited`（Claude 保持 `paused`/`usageLimited`）并通知前端；
     - **长时运行提醒（Claude / agy）**：`LocalStageExecutor` 周期巡检活跃的 Claude/agy 目标，当 `Date.now() - startedAt >= goalLongRunRemindMinutes * 60_000` 且本目标尚未提醒时，写入 `goal.longRunRemindedAt` 并广播会话变更（不打断、不硬杀）；
     - **交接与转交**：`switchBriefing` 与 `prepareSessionHandoff` 通过 `BriefingInput.extraSections` 附加「原会话目标（未自动延续）」小节（含文案、状态、耗时）；`requestSwitch` 在目标处于 `active` 时先要求温和解绑（或返回明确 409 提示）；
     - **验收自动清理**：`accept()` 在非运行态会话存在残留目标（`paused | blocked | usageLimited | budgetLimited` 或 `agy.goalNeedsCancelMarker`）时，关闭输入前先按引擎发出原生清除命令再验收收尾。
4. **HTTP / SSE / OpenAPI 契约（`src/task-center/api-contract.ts`、`src/task-center/http.ts`）**：
   - 新增设计稿第 6.1 节全部路由：`POST /api/v1/stages/:id/goal`、`POST /api/v1/stages/:id/goal/pause`、`POST /api/v1/stages/:id/goal/resume`、`DELETE /api/v1/stages/:id/goal`；
   - 扩展 `POST /api/v1/work-items` 接受可选 `goalMode`（非 Codex 传 `tokenBudget` 返回 `400`）；
   - `GET /api/v1/cockpit`、`GET /api/v1/cockpit/sessions/:stageId` 与激活会话 SSE 流（`session.patch` / `session.snapshot`）携带 `goal` 字段；SSE 推送按 `goal` 序列化指纹去重，仅变化时下发；
   - **错题本防回归检查（[CLAUDE.md](../../../CLAUDE.md#L213)）**：同步给所有测试里的假 `LocalStageExecutor` stub 补齐 `setGoal` / `pauseGoal` / `resumeGoal` / `clearGoal` 方法签名，防止 `tests/*.test.mjs` 连带报错。

### 验收标准

- [x] 新增集成测试 `tests/cockpit-goal-lifecycle.test.mjs`（使用假 CLI）：
  - 三家新建会话带 `goalMode` 启动、Codex 暂停/恢复/清除/`budgetLimited` 提额恢复、Claude 运行中温和清除排队、agy `confirmInterrupt` 两步取消收尾；
  - 目标 `active` 时严格豁免空闲休眠与 LRU 淘汰；
  - 启用多账号自动轮换的引擎在活跃目标撞 `429` / `usageLimited` 时不自动跨号续跑；
  - 60 分钟（单测注入短阈值）触发 `longRunRemindedAt` 且不中止执行；
  - `/switch` 与快照转交将原目标写入 `extraSections` 且目标 Agent 不自动开目标；验收自动清理残留非运行态目标。
- [x] 新增 HTTP/SSE 契约测试 `tests/cockpit-goal-http.test.mjs`，核验全部新增路由、参数校验（非 Codex 传 `tokenBudget` 400、非 Codex 调 `pause`/`resume` 400、agy 未传 `confirmInterrupt` 409/confirm）、SSE 增量推送与 OpenAPI Schema 生成。
- [x] 全量后端目标相关与受影响测试零回归。

**主要落点**：改动 `src/task-center/db.ts`、`src/task-center/store.ts`、`src/task-center/local-processes.ts`、`src/task-center/local-executor.ts`、`src/task-center/handoff-briefing.ts`、`src/task-center/api-contract.ts`、`src/task-center/http.ts`；新增 `tests/cockpit-goal-lifecycle.test.mjs`、`tests/cockpit-goal-http.test.mjs`。

---

## GM-03：`/goal` 行首独占斜杠路由、前端数据层与系统通知

**用户故事**：在三引擎任意会话或新建栏输入 `/goal` 都能触发原生补全与清晰提示；输入 `/goal <目标>`、`/goal clear`、`/goal pause`、`/goal resume` 精准映射到原生目标接口，绝不会因为文本里顺带提了其他 `/skill` 而被吞掉；目标达成、受阻、撞限额或长时运行 60 分钟时能收到去重的 macOS 原生通知。

**前置依赖**：GM-02

### 实现范围（垂直贯穿）

1. **三引擎原生命令白名单（`src/task-center/session-skills.ts`）**：
   - 将 `goal` 加入 `CLAUDE_VERIFIED_NATIVE_COMMANDS`、`CODEX_VERIFIED_NATIVE_COMMANDS`、`AGY_VERIFIED_NATIVE_COMMANDS`（注明 `requiresActiveSession: false` 使其在新建栏与活跃会话 `/` 浮层均可见，`argumentHint` 按引擎展示：Codex `[<目标> | pause | resume | clear]`，Claude / agy `[<目标> | clear]`）；
   - 确保 `goal` 不在 `TUI_ONLY_COMMANDS` 或 `UI_SUBMENU_COMMAND_NAMES` 中，且对 `Claude` 与 `agy` 仍按既有逻辑与运行时探测命令交集校验（默认降级放行，若未来某旧版本明确未上报则标注不可用）。
2. **`/goal` 行首独占解析（`desktop/src/slash.ts`、`desktop/src/ui/slash-controller.ts`、`desktop/src/ui/slash-popover.ts`）**：
   - 新增纯函数 `parseLeadingGoalCommand(text)`：
     - 仅匹配行首 `/goal`（忽略前导空白）；
     - 区分 `action: 'open'`（空 `/goal`）、`'clear'`（`clear | stop | cancel | off`）、`'pause'`、`'resume'`、`'set'`（其余非空文本作为 `objective`）；
   - 在 `desktop/src/ui/cockpit.ts` 提交路径与 `extractMatchedSkills` 调用前优先判定 `parseLeadingGoalCommand(text)`：命中时**跳过 Skill 提取**（彻底规避 T3 `#29750`），分别路由到对应目标动作或前端展开 Goal Dock Bar；
   - 在 `/` 补全浮层对非 Codex 引擎输入 `/goal pause` / `/goal resume` 时给出明确中文提示（「该引擎原生不支持暂停目标」），防止误发送无效指令。
3. **前端 API 客户端、状态合入与纯函数（`desktop/src/api.ts`、`desktop/src/cockpit.ts`、`desktop/src/types.ts`）**：
   - `CoreClient` 补齐 `setSessionGoal`、`pauseSessionGoal`、`resumeSessionGoal`、`clearSessionGoal`，扩展 `publishWorkItem` 支持 `goalMode` 与 `updateProcessSettings` 支持 `goalLongRunRemindMinutes`；
   - `desktop/src/cockpit.ts` 的 `applySessionStreamPatch` 合入增量 `goal` 字段，并新增纯展示辅助函数：`goalStatusLabel(status)`、`formatGoalElapsed(seconds)`、`formatGoalTokenProgress(used, budget)`、`isGoalActive(goal)`、`parseTokenBudgetInput(raw)`（支持 `50000` / `50k` / `1m` 等可读格式校验）。
4. **原生系统通知扩展（`desktop/src/notifications.ts`）**：
   - 扩展 `CockpitNotificationKind` 新增 `'goal_attention' | 'goal_complete' | 'goal_long_run'`；
   - 在 `cockpitNotificationCandidate()` 中优先检查目标态事件：
     - `goal.status` 为 `blocked` / `usageLimited` / `budgetLimited` / 异常 `paused` → 生成 `goal_attention` 候选（去重键含 `goal.status` + `goal.updatedAt`）；
     - `goal.status === 'complete'` → 生成 `goal_complete` 候选（「目标已完成」）；
     - `goal.status === 'active'` 且存在 `goal.longRunRemindedAt` → 生成 `goal_long_run` 候选（「目标已连续运行 N 分钟，仍在推进中」）；
   - 保持前台正查看该会话时自动抑制通知的既有行为。

### 验收标准

- [x] 新增测试 `tests/cockpit-goal-slash-and-notify.test.mjs`，覆盖：
  - `parseLeadingGoalCommand` 全部子命令、大小写、多行目标正文、中英文别名（`clear/stop/cancel/off`）与行中 `/goal` 不误触发；
  - 含 `/goal 优化 /my-skill 性能` 时不被 `extractMatchedSkills` 拦截或拆坏；
  - `parseTokenBudgetInput`（`50k` / `0.5m` / 非法负数报错）与 `applySessionStreamPatch` 增量合入；
  - `cockpitNotificationCandidate` 覆盖 `blocked` / `usageLimited` / `budgetLimited` / `complete` / `longRunRemindedAt` 去重与前台抑制。
- [x] 既有 `tests/session-skills.test.mjs`、`tests/desktop-notifications.test.mjs` 全部通过。

**主要落点**：改动 `src/task-center/session-skills.ts`、`desktop/src/slash.ts`、`desktop/src/ui/slash-controller.ts`、`desktop/src/ui/slash-popover.ts`、`desktop/src/api.ts`、`desktop/src/cockpit.ts`、`desktop/src/types.ts`、`desktop/src/notifications.ts`；新增 `tests/cockpit-goal-slash-and-notify.test.mjs`。

---

## GM-04：Codex 风格输入框上方 Goal Dock Bar 与对话流 UI

**用户故事**：有目标时，输入框正上方自然贴合一条极简单行目标条（复刻 Codex 桌面截图，未设目标时零占位），一眼看清状态、目标摘要和实时耗时，点右侧按钮即可清除、暂停/恢复（仅 Codex）或原地向上展开编辑和看明细；新建会话可一键勾选目标模式；Codex 多轮自主续跑清晰标注并默认折叠旧轮，Claude 的目标校验反馈收在轮内检查点里。

**前置依赖**：GM-03

### 实现范围（垂直贯穿）

1. **独立 Goal Dock Bar 渲染模块（新增 `desktop/src/ui/goal-bar.ts`，接入 `desktop/src/ui/cockpit.ts` 与 `desktop/src/cockpit.css`）**：
   - 严格遵循 [DESIGN.md](../../../desktop/DESIGN.md) 与用户所附 Codex 桌面截图：
     - **贴顶内缩几何**：置于 `.cockpit-composer-wrap` 内、紧贴 `.cockpit-composer` 顶边，左右内缩 `12px`，顶角圆角 `14px`、底边与输入框顶边无缝咬合（`margin-bottom: -1px`），暗/亮双主题均使用比输入框沉一阶的中性灰底色与 `1px solid var(--border)`；
     - **收起态（单行 `40px`）**：左端 Reicon `18px/1.5px` 靶心图标（新增于 `desktop/src/ui/icons.ts`，`active` 时柔和脉冲、`prefers-reduced-motion` 关闭） + 粗体状态文案 + 单行截断目标文案 + `·` 实时耗时（1s 本地轻量跳秒，页面隐藏时暂停）与 Codex 可选预算进度；右端 `28×28px` 单色线性图标按钮按 `capabilities` 精确露出：**清除 `[🗑]`**（三家）、**暂停/恢复 `[⏸/▶]`**（仅 Codex）、**展开 `[⤢]`**（三家）；
     - **展开态（原地向上平滑展开）**：完整多行目标文本（`max-height: 140px` 滚动）、引擎真实状态与明细（Codex：状态/耗时/已用 Token/预算/轮数；Claude：迭代次数/暂停原因；agy：耗时与「ACP 不回传目标状态，当前为流式推断」说明）；
     - **内联编辑与确认（严禁 `window.confirm` / `alert`，遵守 [CLAUDE.md](../../../CLAUDE.md#L245)）**：
       - Codex 支持原地编辑目标与可选 `Token 预算` 保存，`budgetLimited` 态露出「提高预算并恢复」快捷提交；
       - Claude 支持原地替换目标条件；
       - agy 运行中点清除时在展开区展示内联确认条（「取消目标将打断当前执行 · 确认取消 / 暂不」）；
       - 当前权限为 `default` 且目标开启时，底部展示单行轻提示与快捷切 `auto` / `bypassPermissions` 按钮；
     - **与既有提示条叠放秩序**：审批卡片 → 交接条 / 上下文 75%/85% 提示条 → Goal Dock Bar → `.cockpit-composer`。
2. **新建会话目标开关（`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`）**：
   - 在新建栏 `.cockpit-composer-controls` 增设无框轻量开关 `◎ 目标`；开启后切换输入框 placeholder，并在当前引擎为 Codex 时按需滑出紧凑可选 `预算` 输入胶囊（如 `200k`）；
   - 输入框行首输入 `/goal ...` 时自动视觉联动点亮目标开关，取消勾选自动还原。
3. **对话流、侧栏角标与进程治理设置（`desktop/src/ui/cockpit.ts`、`desktop/src/ui/processes-settings.ts`）**：
   - **Codex 自主续跑轮**：`round.goalContinuation` 轮次在轮头显示中性灰轻胶囊 `目标续跑 #N`，历史续跑轮默认折叠（最新一轮和失败/待人处理轮保持展开），保留既有每轮 Diff 查看按钮；
   - **Claude 检查点步骤**：`step.kind === 'goal_check'` 在过程折叠块内渲染为紧凑靶心条目（展示评估未通过原因）；
   - **侧栏目标角标**：活跃目标会话（`goal.status === 'active'`）在侧栏行状态点旁加 `12px` 单色靶心小图标，悬浮显示目标摘要与耗时；
   - **长时提醒设置**：在 [processes-settings.ts](../../../desktop/src/ui/processes-settings.ts) 治理策略区新增「目标长时提醒」预设下拉（关闭 / 30 分钟 / 60 分钟默认 / 2 小时 / 4 小时），接入现有热保存流程。

### 验收标准

- [x] 新增 JSDOM 测试 `tests/desktop-cockpit-goal-bar-dom.test.mjs`，覆盖：
  - 无目标时 Goal Dock Bar 零渲染；
  - Codex（显示暂停/恢复 + 预算编辑 + `budgetLimited` 提额恢复）、Claude（无暂停按钮 + 排队清除提示 + `goal_check` 步骤）、agy（无暂停按钮 + 运行中内联确认取消 + ACP 推断提示）三家精确差异渲染；
  - 新建栏 `◎ 目标` 开关仅在 Codex 下露出预算输入；Codex 历史续跑轮默认折叠；侧栏角标与长时提醒设置保存。
- [x] `tests/desktop-native-dialogs.test.mjs` 通过（零 `confirm`/`alert`/`prompt`）；`pnpm --filter agent-os-desktop build` 编译零报错。
- [x] 真实浏览器 / Headless Chrome 渲染视觉验收（按 [DESIGN.md](../../../desktop/DESIGN.md) 核查暗/亮双主题、`600px / 960px` 视口下 Goal Dock Bar 与输入框圆角咬合、4px 栅格、文字截断与按钮对齐）。

**主要落点**：新增 `desktop/src/ui/goal-bar.ts`、`tests/desktop-cockpit-goal-bar-dom.test.mjs`；改动 `desktop/src/ui/cockpit.ts`、`desktop/src/ui/icons.ts`、`desktop/src/cockpit.css`、`desktop/src/ui/processes-settings.ts`。

---

## GM-05：全量回归、文档同步与三引擎真机 HITL 验收

**用户故事**：在签名的 macOS `偃师.app` 中用三家真实账号跑通完整目标模式闭环，确认不会卡死、不会乱烧账号池、不会污染原生终端会话，所有验收证据与文档沉淀归档。

**前置依赖**：GM-04

### 实现范围与真机验收清单

1. **全量自动化与探针回归**：
   - `pnpm build` 与 `pnpm --filter agent-os-desktop build` 全绿；
   - 全量 `tests/*.test.mjs` 全绿；
   - 重跑三家隔离探针（`codex-goal-mode.mjs`、`claude-goal-mode.mjs`、`agy-goal-mode.mjs`）确认零退化。
2. **文档同步**：
   - 更新 [desktop/PRODUCT.md](../../../desktop/PRODUCT.md) 记录驾驶舱三引擎原生目标模式能力与边界；
   - 更新 [CLAUDE.md](../../../CLAUDE.md) 补充三条目标模式隔离探针命令及新增模块说明。
3. **签名打包 `偃师.app` 真机 HITL 验收（沉淀至 `docs/acceptance/2026-12-03-cockpit-goal-mode.md`）**：
   - **Codex 真实闭环**：新建会话开启目标 + 填预算 → 观察输入框上方 Goal Dock Bar 实时跳秒与 Token 进度、自主续跑独立轮与逐轮 Diff → 运行中点暂停（确认当前轮平稳收尾且不再开下一轮）→ 点恢复 → 模拟或触达 `blocked`/`budgetLimited` 后点清除逃生成功 → 交出终端再接回确认目标状态一致。
   - **Claude Code 真实闭环**：会话中输入 `/goal <可验证条件>` → 观察 Stop hook 未满足时的轮内检查点与自动续跑 → 达成自动转 `目标已完成` → 另开一个目标在运行中点清除验证温和排队清除 → 休眠唤醒（`--resume`）确认未结束目标原生恢复。
   - **agy 真实闭环**：发送 `/goal <任务>` → 观察自动续跑并在完成后剥离 `<!-- GOAL_COMPLETE -->` → 另开目标在运行中点取消完成内联确认与两步收尾 → 随后发普通消息确认不再被旧目标循环锁住。
   - **跨机制核验**：`default` 权限轻提示与一键切档；活跃目标期间过空闲休眠阈值不休眠；`/switch` 交接摘要带原目标且新引擎不自动开目标；暂停态点「验收」自动清理残留目标；暗亮双主题与窄窗截图归档。

### 验收标准

- [x] 目标模式全量单测、受影响回归套件、双端构建与 3 个真实 CLI 隔离探针全部通过。
- [ ] `docs/acceptance/2026-12-03-cockpit-goal-mode.md` 验收记录已落盘；签名打包 `偃师.app` 真机三账号 HITL 清单待人工实测勾验。
- [x] `desktop/PRODUCT.md` 与 `CLAUDE.md` 同步更新完成。

**主要落点**：改动 `desktop/PRODUCT.md`、`CLAUDE.md`；新增 `docs/acceptance/2026-12-03-cockpit-goal-mode.md`。
