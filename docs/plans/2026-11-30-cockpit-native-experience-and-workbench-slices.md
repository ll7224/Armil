# 偃师驾驶舱：原生体验增强、上下文与缓存治理及分屏文件工作台实施切片计划

日期：2026-11-30

状态：已定稿，Phase 1 `NX-01`～`NX-03`、Phase 2 `NX-04`～`NX-05`（已合入 `release/1.0.0` 并部署）及 Phase 3 `NX-06` 已完成；下一步 Phase 3 `NX-07`（右侧可拖拽分屏工作台 + CodeMirror 6）。

总设计：[2026-11-30-cockpit-native-experience-and-workbench-design.md](../superpowers/specs/2026-11-30-cockpit-native-experience-and-workbench-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付路线与切片依赖图（路线 B）

按 **Phase 1（流式/增量/原生对齐）→ Phase 2（上下文与 Prompt Cache 治理）→ Phase 3（Codex 级右侧分屏文件与改动工作台）** 拆分为 8 个端到端可独立验证、可独立合入的垂直切片：

| 切片 | 阶段 | 可演示的端到端结果 | 类型 | 前置依赖 |
| :--- | :--- | :--- | :--- | :--- |
| **NX-01** | Phase 1 | Codex 增量日志解析器（`createCodexReplayParser`）+ 惰性 `rollout` 对账 + Codex `reasoning` 思考摘要解析与前端静音折叠展示 | AFK | 无 |
| **NX-02** | Phase 1 | 激活会话专属 SSE 增量流（`/cockpit/sessions/:stageId/stream` + 单会话拉取 + 前端 `SessionStream` 毫秒级增量渲染 + 全量轮询降频 + 前端 LRU 缓存） | AFK | NX-01 |
| **NX-03** | Phase 1 | 三引擎原生交互对齐与进程治理：Codex `item/tool/requestUserInput` 提问卡片、`SESSION_STATUS_PROMPT` 下沉探针验证与切换、Codex 控制面探测复用、Claude/Codex 空闲休眠与无感唤醒 | AFK | NX-01 |
| **NX-04** | Phase 2 | 三引擎 Prompt Cache 指标透出（`cacheReadTokens / cacheWriteTokens / cacheHitRate`）、上下文圆环浮层升级（命中率 + 冷/热预警 + 切模提醒）、75%/85% 阈值轻条（一键 `/compact` 或 `fork-summary` 带摘要另开新会话） | AFK | NX-01 |
| **NX-05** | Phase 2 | 跨 Agent 结构化交接摘要升级：默认方式 A（分层规则提纯 + 预算控制 + 按需 diff 指引）+ 预留方式 B（可选轻量模型交接单，失败自动回退 A） | AFK | NX-04 |
| **NX-06** | Phase 3 | 工作台后端协议与安全护栏：`GET /files` 带 `etag/writable`、`PUT /files` 乐观锁与运行中/卸载只读守卫、`GET /files/tree` 递归目录树与变更角标、Tauri 外部应用下拉打开 | AFK | 无 |
| **NX-07** | Phase 3 | 右侧可拖拽分屏工作台 + CodeMirror 6 核心集成：去遮挡分屏（宽屏三栏/中屏自动折叠侧栏）、合并 Diff/File 多 Tab 面板、`@codemirror/merge` `± 显示更改`、查找、软换行行号与 `desktop/DESIGN.md` 亮暗主题 | AFK | NX-06 |
| **NX-08** | Phase 3 | 右侧可折叠筛选文件树 + 轻编辑保存（`Cmd+S` / 可选自动保存 / 浮动 `↶ ↷` / 409 冲突对比）+ 选行号 `@path:L1-L2` 引用到对话 + 真机浏览器/Tauri 视觉验收 | HITL | NX-07 |

```mermaid
flowchart LR
    NX01["NX-01\nCodex 增量解析\n+ reasoning 摘要"]
    NX02["NX-02\n激活会话 SSE 增量流\n+ 前端 LRU 缓存"]
    NX03["NX-03\nrequestUserInput\n控制面复用 + 空闲休眠"]
    NX04["NX-04\nCache 命中率与预警\n阈值压缩 / 摘要另开"]
    NX05["NX-05\n跨 Agent 分层交接\n规则 A + 可选模型 B"]
    NX06["NX-06\n文件树 / 乐观锁 PUT\nTauri 外部打开"]
    NX07["NX-07\n右侧分屏工作台\nCodeMirror 6 + Merge"]
    NX08["NX-08\n文件树 + 轻编辑保存\n选行引用 + 视觉 HITL"]

    NX01 --> NX02
    NX01 --> NX03
    NX01 --> NX04
    NX04 --> NX05
    NX06 --> NX07
    NX07 --> NX08
```

---

## NX-01：Codex 增量日志解析器 + 惰性 Rollout 对账 + `reasoning` 思考摘要

**用户故事**：长对话中 Codex 不再每次刷新全量重读整个 stdout 日志与 `rollout-*.jsonl`，CPU 与延迟显著下降；模型思考期间在过程流中实时看到克制的思考摘要，不再干等。

**前置依赖**：无（立即启动）

### 实现范围
- `src/task-center/session.ts` & `src/task-center/api-contract.ts` & `desktop/src/cockpit.ts`：
  - `SessionStepKind` 新增 `'reasoning'`。
- `src/task-center/codex-session.ts`：
  - 新增 `createCodexReplayParser()`（实现 `IncrementalReplayParser` 并扩展 `snapshotKeys()` / `reconcileRollout()`）；
  - 消费 `item/started` / `item/completed` 的 `reasoning` 项及 `item/reasoning/summaryTextDelta` 增量文本，生成 `kind: 'reasoning'` 步骤，且不干扰最终 `conclusion` 提取与工具统计；
  - `parseCodexSessionRounds()` 复用同一套增量状态机，保持所有已有语义 100% 兼容。
- `src/task-center/local-executor.ts`：
  - `replayAttempt()` 放开 Codex 的 `appendOnly` 增量回放路径（缓存 `CodexReplayParser` 与 `snapshotKeys`）；
  - `sessionUncached()` 中 Codex 改为走 `replayAttempt()`，仅对已收尾且需要补全的轮次按 `rolloutPath` 版本惰性读取并合并 `rollout-*.jsonl`（活跃轮次零整文件重读）。
- `desktop/src/ui/cockpit.ts` & `desktop/src/cockpit.css`：
  - 渲染 `kind: 'reasoning'` 思考步骤（遵循 `desktop/DESIGN.md`：低饱和中性灰、无嵌套边框、运行中可见、结束后静默收起进过程流）。

### 验收标准
- [x] Codex 活跃长轮次追加少量字节时，仅读取增量字节（`< 8KB + Δ`），不重读全日志、不篡改此前返回的旧快照（参照 `tests/cockpit-replay.test.mjs` 的 Claude/agy 同口径断言）。
- [x] Codex `reasoning` 项及 `item/reasoning/summaryTextDelta` 正确聚合为可折叠思考步骤，不影响 `conclusion`、状态行判定与工具计数；截断/重写日志或乱序 inbox 自动安全回退全量解析。
- [x] 既有 `codex-cockpit`、`codex-live`、`cockpit-replay`、`cockpit-context-usage` 与桌面 DOM 测试全部通过，新增 Codex 增量与 `reasoning` 单测通过。

---

## NX-02：激活会话专属 SSE 增量流与前端 LRU 缓存

**前置依赖**：NX-01

### 实现范围
- `src/task-center/local-executor.ts`：在 `follow()` 消费输出与状态变更时发射按 `stageId` 订阅的轻量增量通知（50ms 合并节流）。
- `src/task-center/http.ts` & `src/task-center/api-contract.ts`：新增 `GET /api/v1/cockpit/sessions/:stageId` 与 `GET /api/v1/cockpit/sessions/:stageId/stream`（SSE，复用 `sseStreams` 令牌轮换守卫）。
- `desktop/src/api.ts`、`desktop/src/sse.ts`、`desktop/src/ui/cockpit.ts`：新增 `SessionStream` 客户端，活跃会话毫秒级合入增量帧；在线且 SSE 正常时将全量 `/api/v1/cockpit` 轮询降频至 15s；增加最近 20 个会话的视图 LRU 缓存。

### 验收标准
- [x] 活跃会话输出文本/工具 delta 在 100ms 内直推桌面端，不再依赖 1.5s 全量轮询。
- [x] 令牌轮换、断线重连与切换会话均能干净关闭旧流、无缝恢复并回退轮询兜底。

---

## NX-03：三引擎原生交互对齐与进程治理

**前置依赖**：NX-01

### 实现范围
- `src/task-center/codex-live.ts`、`src/task-center/live-input.ts`、`src/task-center/local-executor.ts`、`desktop/src/ui/cockpit.ts`：接入 `item/tool/requestUserInput` 结构化提问卡片与回答写回。
- 隔离探针 `scripts/probes/cockpit/codex-instructions.mjs`：验证 Codex `developerInstructions` 与 `agy` 会话级指令替代每轮硬拼 `SESSION_STATUS_PROMPT`，通过后再切换生产代码。
- `src/task-center/session-model.ts` & `src/task-center/session-skills.ts`：抽取共享 `CodexControlClient`（空闲 5 分钟自动回收）。
- `src/task-center/local-executor.ts`：将空闲自动休眠与无感唤醒扩展至 Claude Code（`--resume`）和 Codex（`thread/resume`）。

### 验收标准
- [x] Codex 发起 `requestUserInput` 时桌面端展示选项/输入表单，提交后轮次正常继续（`tests/codex-cockpit.test.mjs`、`tests/desktop-cockpit-question-card-dom.test.mjs`）。
- [x] Claude / Codex 空闲超时后优雅退出释放进程，下次发消息自动唤醒续接原会话（`tests/cockpit-idle-park.test.mjs`）。
- [x] `SESSION_STATUS_PROMPT` 下沉：探针 `scripts/probes/cockpit/codex-instructions.mjs`（Codex 0.172.0）核实后，Codex 新线程改用 `developerInstructions`；旧线程保持每轮拼接。agy 没有会话级指令接口，保持每轮拼接。
- [x] Codex 控制面复用：实测后决定不做（2026-12-01），保持每次冷起短命 app-server（见下）。

### 实施记录（2026-12-01）
- **提问卡片**：`codexServerRequest` 把 `item/tool/requestUserInput` 解析为 `questions`（只保留协议字段，没有可展示的题时按不支持拒绝）；`AttemptInbox.answer` 带 `answers`，协议行是原文、公开摘要里 `isSecret` 的题打码；`checkAnswers` 要求每题有回答、无 `isOther` 的选择题只能选给出的选项；全量放开不代答；Docker Worker 无人接管时交回空回答（原为 `-32601`）。桌面端用中性色表单卡片（不占审批红色），自己填写优先于选项，轮询重画保留草稿。
- **状态约定下沉**：探针结论——`developerInstructions` 以 developer 消息进入请求、不进用户消息；`thread/resume` 不带也保留、再带不重复；压缩后与终端 `exec resume` 都保留；但**只在 `thread/start` 生效**，升级前的旧线程 resume 时补带无效。因此按线程记 `statusInThread`、续接沿用。
- **空闲休眠**（2026-12-01 合入 #251 后：与 agy 一致默认关闭，`local.idleTimeoutMs` > 0 时启用；#251 另把发消息即续接扩展到所有引擎可续接的中断会话）：`maybeParkAgy` 推广为 `maybeParkIdle`，Claude / Codex 没到时限时不读任何文件；`isSafeToPark` 另要求原生会话记录存在、Codex 没有在跑或在路上的轮次、Claude 没用过 `run_in_background`（避免连带停掉开发服务器）。唤醒时 Claude 在 `--resume` 后把休眠期间的消息作为第一条输入，Codex 写进 `prompt.json` 由 `CodexDriver` 在 `thread/resume` 后发出。休眠中的 Claude / Codex 暂不支持唤醒命令（`/compact` 等），会提示先发消息。
- **控制面复用（决定不做）**：本机实测（真实 `~/.codex`，只读调用，5 次）冷起 `model/list + account/read + skills/list` 约 3.0 s、CPU 约 0.4 s；常驻进程同样三项约 50 ms，但占约 107 MB RSS。探测按 12 分钟周期，5 分钟空闲回收对周期探测没有复用，只对启动、改配置、手动刷新这类连续探测有效。收益不抵常驻内存，保持现状；如以后手动刷新的等待成为痛点，再考虑只在手动刷新时复用。

---

## NX-04：三引擎 Prompt Cache 可视化、预警与阈值治理

**前置依赖**：NX-01

### 实现范围
- `src/task-center/session.ts`、`codex-session.ts`、`agy-live.ts`、`api-contract.ts`：透出 `inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens / cacheHitRate`，三引擎精确按厂商口径归一。
- `src/task-center/http.ts` & `local-executor.ts`：新增 `POST /api/v1/stages/:id/fork-summary`（带结构化摘要开启清爽新会话）。
- `desktop/src/cockpit.ts` & `desktop/src/ui/cockpit.ts`：升级上下文圆环浮层（命中率 + 热/冷态提示 + 切模重建提醒）及 75%/85% 阈值轻操作条（一键 `/compact` 或「带摘要新开会话」）。

### 验收标准
- [x] 三引擎缓存命中率计算经单测覆盖（含 OpenAI `inputTokens` 包含 cached 与 Anthropic 不包含 cached 的口径区分）（`tests/cockpit-context-usage.test.mjs`）。
- [x] 上下文达阈值时轻操作条正常显现，一键 `/compact` 与「带摘要新开会话」端到端可用（`tests/desktop-cockpit-context-threshold-dom.test.mjs`、`tests/cockpit-idle-park.test.mjs`）。

### 实施记录（2026-12-01）
- **缓存指标**：`SessionContextUsage` 新增 `inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens / cacheHitRate`，由 `promptCacheFields` 统一归一：Claude（`input_tokens` 不含缓存）与 agy（ACP `usage_update` / 结果 usage / transcript，同为不含缓存）按「提示 = 输入 + 缓存读 + 缓存写」，Codex（`TokenUsageBreakdown.inputTokens` 已含 `cachedInputTokens` / `cacheWriteInputTokens`）按「提示 = 输入」。厂商没给细分时不猜；后来只报 used / size 的快照沿用上一次请求的细分。
- **带摘要新开会话**：没有新造一套流程，复用本会话交接——`POST /api/v1/stages/:id/fork-summary` 登记 `fresh: true` 的交接，目标是当前 Agent 自己；这一轮结束后停掉进程，同一 worktree 上开新的原生会话（Claude 新 session id、Codex `thread/start`，不接回旧会话），模型与思考强度沿用，第一条输入是交接说明（标题改为「换一个干净的上下文接着做」，内容沿用现有交接说明，NX-05 再精简）。可用 `DELETE /switch` 取消；不计入人工介入（同 `/compact`）；会话轮次的 `handoff.fresh` 让分隔线显示「↺ 带摘要新开会话」。设计稿原定的「结构化摘要」先用现有交接说明代替。
- **桌面端**：上下文浮层加两行——「缓存命中 N%（读取 / 提示）」与冷热提示（会话没在跑且距上次请求超过 5 分钟提示「缓存可能已过期」，否则提醒「切换模型或思考强度会重新建立缓存」，只用明暗区分、不加颜色）；输入框上方 75% 起出现中性色轻提示条「压缩上下文 / 带摘要新开会话 / ×」，85% 起文字加重，关掉后同一级别不再出现；运行中压缩不可点、新开会话改为「这一轮后带摘要新开」。headless Chrome 亮 / 暗两套截图核对过对齐与留白。

---

## NX-05：跨 Agent 分层结构化交接摘要

**前置依赖**：NX-04

### 实现范围
- `src/task-center/local-executor.ts`：重构 `switchBriefing()` 为默认方式 A（分层目标 + 每轮精炼结论 + 变更文件 stat + 超过 120 行的 diff 按需读取指引，严格字符预算上限）。
- `src/task-center/config.ts` & `local-executor.ts`：预留 `HandoffSummarizer` 接口与 `local.handoffSummary` 配置开关（方式 B），超时或失败无感回退方式 A。

### 验收标准
- [x] 长会话跨引擎交接生成的首轮提示词体积大幅收敛，保留完整决策与变更文件清单；方式 B 异常时 100% 透明回退方式 A（`tests/handoff-briefing.test.mjs`、`tests/cockpit-idle-park.test.mjs`）。

### 实施记录（2026-12-01）
- **方式 A**：新模块 `src/task-center/handoff-briefing.ts`（纯函数 `buildHandoffBriefing`），本会话交接、带摘要新开会话与一键转交（CK-09）共用。总长度上限 16,000 字符（原来对话最多 24k + diff 最多 20k + 文件清单，约 45k）；必留开场、本轮要求、目标（4k）、最新结论（6k）；最近 2 轮给出输入与回复（各 3k / 4k，超预算时减半再减半），更早的轮次每轮一条摘要（输入 200 字、结论 400 字），再超就从最早的摘要开始省略并注明；未送达的输入与附件标记始终保留；文件清单带合计、最多列 150 个；diff 不超过 120 行时内嵌，否则给出逐文件 `git diff … -- <路径>` 与 `--stat` 命令。原 `formatHandoffConversation` / `MAX_*` 常量移除。
- **方式 B（预留）**：`HandoffSummarizer` 接口与 `briefingWithSummarizer`：只替换对话一节（标题加「（摘要）」），目标、结论、改动、未送达输入仍按方式 A；超时（`local.handoffSummary.timeoutMs`，默认 20 秒，超时会 abort）、抛错或空文字一律回退方式 A。`local.handoffSummary.enabled` 默认关闭；核心尚未接入具体摘要实现（需要时可用 direct 引擎经模型代理实现该接口），所以打开也按方式 A。只用于本会话交接与带摘要新开会话；一键转交在 HTTP 事务里同步准备，只用方式 A。

---

## NX-01～NX-05 复审修正（2026-12-01）

对 NX-01～NX-05 的代码审查报出 15 条（P1 4 条、P2 5 条、P3 6 条），已全部修正，每条都有测试或实测对照：

| # | 问题 | 修正 | 验证 |
| :--- | :--- | :--- | :--- |
| 1 | 会话流的节流定时器 / 兜底轮询 / 心跳里 `session()` 抛错会让整个核心进程退出 | 回调一律经 `guard`，出错记日志、只关这条流，客户端退避重连 | `tests/cockpit-session-stream.test.mjs`；复现脚本：改前退出码 1，改后进程存活 |
| 2 | 每个 `session.patch` 整轮重发完整工具输出（2MB 输出时约 35MB/s） | 新模块 `session-stream.ts`：按步骤 id 只发变化（`same` / `*Append` / `keep*`），桌面端 `mergeStreamRound` 还原，对不上时重连拿快照（5 秒内只重连一次） | 改后约 0MB/s；`tests/desktop-cockpit-session-stream-dom.test.mjs` |
| 3 | Claude 的 AskUserQuestion 被当成 Codex 结构化提问，表单答不了、全量放开也不放行 | `questionsOf` 只认 `item/tool/requestUserInput` | `tests/codex-cockpit.test.mjs` |
| 4 | 同一线程的旧尝试在 rollout 增长时每次刷新都整份重读 | 已结束的尝试结束后再对账一次即标记 `finalReconciled` | 8.5MB rollout：每次 `session()` 34.5ms → 1.0ms |
| 5 | 会话签名每次都递归遍历 `~/.codex/sessions` | 优先用 codex.json 的 sessionPath，遍历结果（含找不到）缓存 10 秒，stat 失败不抛出 | 空闲流 CPU 71.7ms/s → 9.6ms/s |
| 6 | 推测「Codex 休眠会杀掉后台进程」 | 探针 `codex-background.mjs` 证实不会杀，但新会话拿不回句柄；改为后台命令还活着时不休眠 | `tests/cockpit-idle-park.test.mjs` |
| 7 | 打断后提问 / 审批卡片一直挂着 | `serverRequest/resolved` 或所属一轮 `turn/completed` 时标为 `cancelled`（新状态），不能再回答 | `tests/codex-cockpit.test.mjs`（含端到端打断） |
| 8 | 交接说明「16k 硬上限」不成立（极端输入 56,721 字符） | 各部分分别设上限，对话拿剩余预算并整节截断，未送达输入不参与截断 | 同一输入改后 15,988 字符；`tests/handoff-briefing.test.mjs` |
| 9 | 一次 404 永久关掉整个应用的会话流 | 404 / 409 只停该会话的流（`StreamGoneError`），405 / 501 才整体回退 | `tests/desktop-cockpit-session-stream-dom.test.mjs` |
| 10～12 | 未用导入、注释挂错方法、补丁不带 `waitingSince` 时残留旧值 | 删除 / 移正 / 没带即清除 | 构建与 DOM 测试 |
| 13 | 密码类回答被去掉首尾空白 | 核心与桌面端对 `isSecret` 的题原样保留 | `tests/codex-cockpit.test.mjs`、`tests/desktop-cockpit-question-card-dom.test.mjs` |
| 14 | Codex 唤醒消息在 `thread/resume` 失败时消失 | 接回的 Codex 尝试里还没发出的 `prompt.json` 显示为未送达输入 | `tests/cockpit-idle-park.test.mjs` |
| 15 | 工厂接管视图答不了 Codex 提问 | 抽出共用的 `desktop/src/ui/question-card.ts`，工厂视图用同一表单并在 4 秒刷新时保留草稿 | `tests/desktop-discussion.test.mjs` |

## NX-06：工作台后端文件协议、乐观锁写回与 Tauri 打开扩展

**前置依赖**：无（可与 Phase 1/2 并行）

### 实现范围
- `src/task-center/session-files.ts`：`readWorktreeFile()` 增加 `etag / mtimeMs`；新增 `writeWorktreeFile()`（路径逃逸/禁止写 `.git`/乐观锁校验/原子写盘）与 `readWorktreeTree()`（递归树、忽略目录、筛选、叠加 git 状态，支持卸载快照树）。
- `src/task-center/http.ts` & `local-executor.ts` & `api-contract.ts`：新增 `PUT /api/v1/stages/:id/files`（运行中/已卸载/归档返回 409 只读拒绝，etag 冲突返回 409 + 最新内容）与 `GET /api/v1/stages/:id/files/tree`。
- `desktop/src-tauri/src/open_external.rs` & `desktop/src/native-open.ts`：白名单扩展外部应用打开（Finder / 默认应用 / VS Code / Cursor）。

### 验收标准
- [x] 覆盖越界路径、符号链接逃逸、`.git` 写入拒绝、运行中 409 只读、并发修改 409 冲突检测与原子写盘单测（`tests/session-files.test.mjs`、`tests/cockpit-workbench-files-http.test.mjs`、`open_external.rs`）。

### 实施记录（2026-12-01）
- **文件读取与乐观锁写回**：`session-files.ts` 为文本返回补齐 `etag`（`size-mtimeMs-sha256前16位`）、`mtimeMs`、`writable` 与 `readOnlyReason`（`running / unloaded / archived / accepted / elsewhere / truncated / binary / git_internal`），卸载快照返回 `git-<sha16>` 只读标识；新增 `writeWorktreeFile()` 经 `resolveWorktreePath` 防越界/符号链接逃逸、原始+规范路径双重拦截 `.git` 元数据（403）、拒绝二进制/图片/NUL/超 1 MB、核对 `expectedEtag` 冲突返回最新内容不覆盖、以同目录 `O_EXCL` 临时文件 + 保留权限 `mode` + `rename` 原子写盘；`http.ts` 将 `PUT /api/v1/stages/:id/files` 的 JSON 上限放宽至 `MAX_TEXT_BYTES + 256 KB` 以支持保存大文本，并在运行中/待输入/已卸载/已归档/已验收/在别处/已移除项目时一律 `409` 拒绝，写盘成功后失效 `changeStatusCache` 并通知会话流。
- **递归文件树与 Git 变更角标**：`readWorktreeTree()` / `readGitTreeRecursive()` 与 `GET /api/v1/stages/:id/files/tree` 默认忽略 `.git / node_modules / dist / build / target` 等构建目录，跳过越界软链，叠加相对基线的 `M / A / D / R / ?`（含已删除文件补入树中）、支持 `query` 与 `onlyChanged=1` 筛选及 `3000` 条目上限截断，并兼容已卸载快照树（`fromArchive: true`）。
- **Tauri 白名单外部应用打开**：`desktop/src-tauri/src/open_external.rs` 新增严格白名单 `ExternalApp`（`finder / default / vscode / cursor`）、`open_worktree_path_with_app` 与只读 `available_external_apps` 命令（安装包/Bundle 即使指定编辑器也降级为 Finder `-R`），并扩展 `desktop/src/native-open.ts` 与 `desktop/src/api.ts`。

---

## NX-07：右侧可拖拽分屏工作台与 CodeMirror 6 集成

**前置依赖**：NX-06

### 实现范围
- `desktop/package.json`：引入 `@codemirror/view`、`@codemirror/state`、`@codemirror/commands`、`@codemirror/language`、`@codemirror/search`、`@codemirror/merge` 及按需懒加载语言包。
- `desktop/src/ui/file-editor-host.ts`：封装 CodeMirror 6 与 `@codemirror/merge`，实现严格对齐 `desktop/DESIGN.md`（90/10 中性色、Geist Mono、亮/暗主题）的样式系统，并暴露单测可注入接口。
- `desktop/src/ui/cockpit.ts` & `desktop/src/cockpit.css`：彻底移除 `.session-diff` / `.session-file` 悬浮遮罩；落地右侧可拖拽分屏（宽屏三栏 / 中屏自动折叠侧栏 / 极窄屏抽屉兜底）、多 Tab、面包屑、`± 显示更改`（Unified/Split）、`🔍` 查找、`打开 ⌄` 下拉与 `⛶` 展开。

### 验收标准
- [x] 打开任意文件或 Diff 时不再遮盖对话流与输入框，可边读代码边在左侧发消息；大文件与软换行下滚动丝滑、行号精确；所有桌面端既有 DOM 测试回归通过（`tests/desktop-cockpit-workbench-dom.test.mjs` + 64 项既有桌面/文件测试全绿）。

### 实施记录（2026-12-01）
- **纯状态层与基线还原**：新增 `desktop/src/workbench.ts`，封装多 Tab 生命周期（打开/激活/去重/12 上限/关闭）、分屏比例校验与 `localStorage` 持久化（默认 46%，28%～70%）、扩展名→语言映射以及 `reconstructOriginalFromPatch()`（从 unified diff patch 反向重建文件基线，供 `@codemirror/merge` 展示 `± 显示更改`，遇二进制或截断优雅回退）。
- **CodeMirror 6 + `@codemirror/merge` 宿主**：`desktop/package.json` 引入 CM6 核心包与 11 个按需动态 `import()` 懒加载语言包（Vite 独立拆包，不影响首屏）；新增 `desktop/src/ui/file-editor-host.ts`，实现严格遵循 `desktop/DESIGN.md` 的亮/暗双套配色、行号/折叠/括号匹配/查找面板/目标行高亮、`unifiedMergeView` 内联对比与 `MergeView` 左右分栏对比，并提供 `FileEditorHostFactory` 单测注入接口与 JSDOM 语义静态回退。
- **右侧可拖拽分屏工作台**：重构 `desktop/src/ui/cockpit.ts` 与 `desktop/src/cockpit.css`，彻底移除 `.session-diff` / `.session-file` 悬浮遮罩，改为 `.session-workspace` 弹性双栏分屏（左侧对话与输入框始终可见可发消息；中屏 820–1279px 自动临时折叠左侧导航、关闭工作台自动恢复；≤820px 极窄窗口才兜底全宽）；支持拖拽/键盘/双击重置分割线、多 Tab 切换与单项关闭、头部「文件」入口、面包屑就地导航、`± 显示更改`（内联/分栏）、`🔍` 文件内查找、`打开 ⌄`（Finder / 默认应用 / 自动探测本机 VS Code & Cursor）以及 `⛶` 最大化展开。

---

## NX-08：可折叠筛选文件树、安全轻编辑、选行引用与视觉 HITL 验收

**前置依赖**：NX-07

### 实现范围
- `desktop/src/ui/cockpit.ts` & `desktop/src/cockpit.css`：
  - 工作台右侧可折叠文件树（`🔍 筛选文件...` + `↻` 刷新 +「全部文件 / 本会话改动」切换 + `M/A/D` 状态角标）；
  - 轻编辑保存闭环：默认 `Cmd+S` 保存（未保存圆点 + 禁用原生 dialog 的界面内关闭确认）+ 可选自动防抖保存开关 + 浮动 `↶ ↷` + 运行中自动切只读条 + 409 冲突对比恢复；
  - 行号选区按意图浮出「引用到对话」，插入 `@path:L1-L2` 胶囊到左侧输入框；Agent 修改已打开文件时热提示/自动刷新并短暂高亮变更行。
- 真机浏览器与 Tauri 窗口视觉验收（亮/暗主题、4px 栅格、1.5 倍留白、无遮挡、无溢出）。

### 验收标准
- [x] 完整复现并超越 Codex 截图的文件工作台体验；`pnpm build`、`pnpm test`、`pnpm --filter agent-os-desktop build` 全绿；真机视觉目检通过并沉淀验收记录。

### 实施记录（2026-12-01）
- **可折叠筛选文件树**：在 `desktop/src/workbench.ts` 新增 `buildWorkbenchTree()` / `flattenVisibleTreeNodes()`，在 `desktop/src/ui/cockpit.ts` 与 `desktop/src/cockpit.css` 落地工作台右侧 `.wb-tree-pane`（由顶栏 `◫` 或头部「文件」打开并持久化开关偏好），提供工作区名称、`↻` 刷新、`🔍 筛选文件…`（180ms 防抖）、`全部 / 改动` 切换、目录折叠与上游变更蓝点提示以及 `M / A / D / R / ?` 状态角标；进入分栏对比模式时自动临时隐藏文件树以留出双栏代码阅读宽度。
- **安全轻编辑、409 冲突对比与界面内未保存确认**：
  - 文本文件在可写且会话非运行中时自动开启 CodeMirror 6 编辑态（默认手动 `⌘S` / 点击「保存」，提供可持久化的 `自动保存` 800ms 防抖开关；未保存 Tab 显示蓝点，切 Tab 保留编辑缓冲；右下角浮动 `↶ ↷` 胶囊绑定 CM6 `undo/redo` 栈）；
  - 会话进入 `running` 轮次时自动切换只读并展示顶部轻提示条，轮次结束后恢复编辑；
  - 写回遇到 `409 Conflict` 时绝不覆盖磁盘，顶条提供「查看差异」（直接以 `@codemirror/merge` 分栏对比磁盘新版与本地草稿）、「加载最新」与「覆盖保存」；
  - 关闭未保存 Tab 或整个工作台时复用界面内 `<dialog data-session-confirm>` 提供「取消 / 放弃更改 / 保存并关闭」（零 `window.confirm`），并通过 `desktop/src/credentials.ts` 具名偏好键统一存取工作台偏好（通过 `tests/desktop-ui.test.mjs` 安全守卫）。
- **行号选区引用与 Agent 热刷新**：
  - `desktop/src/ui/file-editor-host.ts` 为行号 gutter 接入点击与 `Shift+点击` 连续选行及正文选区回调；工作台按意图浮出「引用到对话」，点击向左侧输入框插入 `@<path>:L<start>-L<end>` 行内胶囊（`desktop/src/ui/composer-editor.ts` 原生渲染 `.composer-quote-token`，支持整块删除/撤销并在发送时还原为标准路径锚点）；
  - Agent 轮次结束或 `session.changes` 变化后自动检测已打开文件：无本地草稿时静默刷新并短暂高亮变更行（2.4s）；有本地草稿时保留草稿并在顶条提示外部更新、支持一键「加载最新」。
- **真实浏览器视觉 HITL 验收**：使用 Playwright + Headless Chromium（2× DPR）加载真实 `desktop/dist` 生产产物，依次实测 `1440×900` 亮色分屏、`@src/editor.ts:L4-L8` 引用胶囊 + `@codemirror/merge` 内联对比、暗色 `409` 冲突分栏对比以及 `1120×800` 中屏自动折叠导航；目检并现场修正了 4 处细节（窄对话区 `.session-title-row` 标题换行、工作台打开态 24px 留白、文件工具栏单行紧凑排布与分栏对比自动让出树宽度），复测 4 张截图零遮挡、零横向溢出（`docOverflow: 0`）、零 JS 报错。
- **本机真机体验回归与打磨**：
  - 修复对话中 `file://` 链接被 `DOMPurify` 默认协议白名单剥离 `href` 导致无法点击的问题（补充 `file:` 白名单并由 `classifyHref` 严格分流，`.session-markdown a` 收窄为 `a[href], a[data-link-kind]`，补 `tests/desktop-cockpit-links-dom.test.mjs` 回归用例）；
  - 重排 Diff Tab 左右分屏（去重旧抽屉顶栏、专用左对齐紧凑 `.session-diff-file-btn` 摆脱 `.btn-ghost` 居中与断字挤压、支持左侧列表折叠），并新增 `parseUnifiedPatch` / `computeInlineDiffRanges` 与 `createCodeMirrorPatchDiffHost` 将 Diff Tab 接入 CodeMirror 6（真实语言语法高亮、双列行号、绿红行底色与词级强调、行内 / 分栏切换，同时修正兜底 `<pre>` 绿红配色与分栏旧侧红底色）；
  - 收紧右侧 `.wb-tree-pane` 文件树与 Diff 文件列表字号（12px / 25px 行高），并修正 `pnpm-lock.yaml` 保留 `demo-server` workspace。
