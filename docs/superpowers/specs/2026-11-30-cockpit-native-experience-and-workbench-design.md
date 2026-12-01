# 偃师驾驶舱：三引擎原生体验增强、上下文与缓存治理及分屏文件工作台设计方案

日期：2026-11-30

状态：设计决策已确认（路线 B + CodeMirror 6 + 推荐交互与安全护栏）；本文件为正式设计规格，配套垂直实施切片见 [2026-11-30-cockpit-native-experience-and-workbench-slices.md](../../plans/2026-11-30-cockpit-native-experience-and-workbench-slices.md)。

---

## 1. 背景与核心痛点

当前偃师驾驶舱（`executor: 'local'`，`template: 'session'`）已经打通了 Claude Code（`stream-json`）、Codex（`codex app-server`）与 `agy`（ACP）三家原生双向协议，并支持本机多项目、Worktree 治理与跨 Agent 同会话交接。但对比单家原生客户端（如 Codex Desktop、Claude Code），仍有三类直接影响日常主力使用体验的短板：

1. **实时交互与回放底座存在结构性瓶颈**：
   - 桌面端依赖 `setInterval(..., 1500)` 全量拉取 `GET /api/v1/cockpit` 驱动内容更新，流式输出呈 1.5 秒块状跳动，缺乏原生客户端的毫秒级逐字流式质感；
   - `LocalStageExecutor.replayAttempt()` 对 Claude 与 `agy` 已采用增量解析，唯独 Codex 显式跳过增量路径（`engine !== 'codex'`），每次轮询全量重读整个 stdout 日志并同步整份读入 `rollout-*.jsonl`；
   - Codex `reasoning` 思考摘要被直接丢弃，`item/tool/requestUserInput` 等非审批服务端请求一律被拒答 `-32601`；Codex / `agy` 每轮用户消息末尾硬拼 `SESSION_STATUS_PROMPT`，污染原生历史；
   - 仅 `agy` 实现了空闲休眠回收（`maybeParkAgy`），Claude / Codex 多开会话常驻进程，且 Codex 控制面探测每次冷起短命 `app-server`。
2. **上下文与 Prompt Cache 仍是黑盒，跨 Agent 交接易膨胀**：
   - 三引擎日志均携带缓存读写字段（`cache_read_input_tokens` / `cached_input_tokens` / `cachedReadTokens`），但 `SessionContextUsage` 只汇总总 `usedTokens`，用户无法感知缓存命中率、缓存冷/热状态或切模失效代价；
   - 上下文逼近阈值时缺少主动轻引导（一键 `/compact` 或带摘要另开新会话）；
   - `switchBriefing()` 在跨 Agent 交接时直接拼接未看轮次对话原文与累计大段 diff，长会话交接容易挤爆目标模型上下文窗口。
3. **文件与改动显示系统遮盖对话且能力偏弱**：
   - `[data-session-diff]` 与 `[data-session-file]` 采用 `position: absolute; z-index: 4/5; width: min(760px, 100%)` 悬浮抽屉，打开即遮死对话流与输入框，且文件抽屉叠在 Diff 抽屉之上；
   - 虽已引入 `highlight.js`，却仅注册了 `diff` 语言，文件内容全部纯文本输出；单文件顶替无多 Tab、无右侧可折叠筛选文件树、无源码级 Unified/Split Diff、无轻编辑与撤销、无大文件虚拟滚动，且无法在代码中选行号直接引用回输入框。

---

## 2. 已确认的设计决策（D1～D8）

| 编号 | 决策主题 | 最终结论 |
| :--- | :--- | :--- |
| **D1** | 实施路线 | **路线 B**：Phase 1（底层流式化 + 增量解析 + 三引擎原生对齐与进程治理）→ Phase 2（上下文与 Prompt Cache 全套治理 + 结构化交接）→ Phase 3（Codex 级右侧分屏文件与改动工作台）。 |
| **D2** | 实时流式推送 | 拆分「列表元信息对账」与「激活会话实时增量流」：新增 `GET /api/v1/cockpit/sessions/:stageId/stream` SSE 接口，向当前选中会话实时推送增量帧（delta / step / reasoning / usage / state）；`/api/v1/cockpit` 降频为低频状态对账。 |
| **D3** | 三引擎增量解析与原生对齐 | 为 Codex 补齐 `CodexReplayParser`（`IncrementalReplayParser` 实现）与惰性 `rollout-*.jsonl` 合并；三引擎统一暴露实时思考摘要与结构化交互提问；将 Codex / `agy` 的 `SESSION_STATUS_PROMPT` 经隔离探针验证后下沉至线程/会话级指令。 |
| **D4** | 进程与前端缓存治理 | Codex 控制面（模型/额度/技能探测）复用轻量常驻实例（空闲回收）；Claude / Codex 补齐与 `agy` 同构的空闲自动休眠与无感唤醒；前端引入会话/文件/Diff LRU 缓存实现零闪烁切换。 |
| **D5** | Prompt Cache 可视化与主动治理 | 扩展 `SessionContextUsage` 透出 `cacheReadTokens`、`cacheWriteTokens`、`inputTokens`、`outputTokens`、`lastTurnAt`；圆环浮层呈现命中率与缓存热/冷提示（如 >5 分钟提示可能变冷，切模型前轻提醒）；窗口超 75%/85% 展示轻量操作条（一键 `/compact` 或「带提纯摘要另开新会话」）。 |
| **D6** | 跨 Agent 交接摘要 | **方式 A 打底 + 方式 B 可选开关**：默认采用零额外费用的分层规则提纯（目标 + 关键结论/决策 + 变更文件 stat 与按需读取指针，剔除冗长工具输出和大 patch）；同时预留方式 B（轻量模型结构化交接单，配置项开关控制，失败自动无感回退方式 A）。 |
| **D7** | 文件工作台编辑器选型 | **CodeMirror 6 + `@codemirror/merge`**（纯 Vanilla TS、无框架依赖、动态高度虚拟滚动、软换行精准行号、原生 Undo/Redo 栈、内置 `Cmd+F` 查找、按文件后缀动态懒加载语言包）；抽 `FileEditorHost` 接口隔离 `jsdom` 单测；Markdown 排版与图片/SVG 仍由外层视图承接。 |
| **D8** | 布局、轻编辑保存与安全护栏 | 彻底取消悬浮遮罩，改为**右侧可拖拽分屏工作台**（合并原 Diff/File 为单一多 Tab 面板；宽屏三栏并排，中屏 820–1280px 打开工作台时自动临时收起左侧会话栏，极窄屏 <820px 回退抽屉）。轻编辑默认**手动 `Cmd+S` 保存（Tab 显示未保存圆点防误改脏 worktree）+ 可选自动防抖保存开关**，配浮动 `↶ ↷`、乐观锁 `PUT /files`（`etag` 校验 409 冲突提示）、**Agent 运行中自动切只读**、以及已卸载/归档工作区强制只读；支持行号拖选「引用到对话」（`@path:L1-L2` 胶囊）。 |

---

## 3. 系统总体架构

```mermaid
flowchart LR
    subgraph Desktop["偃师桌面端（Vanilla TS + Tauri 2，遵守 desktop/DESIGN.md）"]
        Chat["对话与输入框\nSessionStream 毫秒级更新\n上下文/Cache 浮层与阈值条\n@path:L1-L2 胶囊引用"]
        Workbench["右侧分屏工作台（可拖拽，零遮挡）\n多 Tab · 面包屑 · ±显示更改 · 查找 · 打开下拉\nCodeMirror 6 / @codemirror/merge / MD·图片预览\n右侧可折叠筛选文件树 · 浮动 ↶ ↷"]
        Cache["前端 LRU 缓存\n历史轮次 · 文件内容(etag) · Diff"]
    end

    subgraph Core["任务中心核心（Node 22 + SQLite）"]
        StreamAPI["SSE 实时增量流\n/cockpit/sessions/:id/stream"]
        CockpitAPI["驾驶舱快照与治理 API\n/cockpit · /compact · /fork-summary\n/switch (分层交接包)"]
        FileAPI["工作区文件与写回 API\nGET /files(etag) · PUT /files(乐观锁)\nGET /files/tree · GET /diffs"]
        Replay["统一增量回放引擎\nClaudeReplayParser\nCodexReplayParser (新增)\nAgyReplayParser"]
        Lifecycle["进程与控制面治理\n三引擎空闲休眠与唤醒\nCodex 控制面复用"]
    end

    Chat <--> StreamAPI
    Chat <--> CockpitAPI
    Chat <--> Cache
    Workbench <--> FileAPI
    Workbench <--> Cache
    Workbench -. "选行引用 @path:L1-L2" .-> Chat
    StreamAPI --> Replay
    CockpitAPI --> Replay
    CockpitAPI --> Lifecycle
```

---

## 4. Phase 1 详细设计：底层流式化、增量解析与原生对齐

### 4.1 Codex 增量日志解析器与 `reasoning` 思考摘要（`NX-01`）

#### 问题根因
在 [local-executor.ts](../../../src/task-center/local-executor.ts#L742-L754) 与 [local-executor.ts](../../../src/task-center/local-executor.ts#L2047-L2053) 中：
- `replayAttempt()` 对 Codex 禁用 `appendOnly`，`sessionUncached()` 更是绕过 `replayAttempt()` 直接同步整文件读取 `attempt-N.log` 和 `rollout-*.jsonl` 再调用 `parseCodexSessionRounds()`。
- [codex-session.ts](../../../src/task-center/codex-session.ts#L49) 直接 `if (type === 'reasoning' || type === 'Reasoning') return;`，且未消费 `item/reasoning/summaryTextDelta`。

#### 设计方案
1. **新增 `CodexReplayParser` 实现 `IncrementalReplayParser`**：
   - 在 `src/task-center/codex-session.ts` 导出 `createCodexReplayParser(): CodexReplayParser`（兼容扩展 `IncrementalReplayParser`，新增 `snapshotKeys` 只读数组与 `reconcileRollout(rolloutLog, rolloutVersion)` 方法）。
   - **增量状态维护**：
     - 维护 `requestsBySeq`、`rejected`、`rejectedErrors`、`turnInputs`、`assignedOrigins`、`roundsByTurnId`、`settledTurnOrder`、`activeTurnIds`、`contextUsage`、`consumedBytes`。
     - 每次 `feedLines(lines, entries, acked)` 仅处理新增完整行：
       - JSON-RPC 响应行（`id !== undefined && !method`）：更新 `turnInputs` 或 `rejected`/`rejectedErrors`；若收到延迟到达的 `turn/steer` / `turn/start` 响应对应到尚未出现的条目或需要重排的输入，标记 `forceReparse = true` 退回全量（确保与无状态 `parseCodexSessionRounds` 100% 字节级一致）；
       - `turn/started`、`item/started`、`item/completed`、`item/agentMessage/delta`、`item/commandExecution/outputDelta`、`item/reasoning/summaryTextDelta`、`thread/tokenUsage/updated`、`thread/compacted`、`turn/completed` 均原地 O(1) 更新对应 `turnId` 轮次；
       - 一旦某 `turnId` 收到 `turn/completed` 且已不再活跃，即固定其 `settled` 状态；返回快照时通过 `cloneSessionRound` 严格隔离，确保后续追加永不篡改已返回的旧快照。
     - **惰性 `rollout-*.jsonl` 合并**：
       - 活跃运行中的轮次不读取也不合并 `rolloutLog`；
       - 仅当存在**新收尾但尚未完成 rollout 对账**的 `settled` 轮次、或 `rolloutPath` 的 `mtimeMs:size` 发生变化且存在已收尾轮次时，才按需读一次 `rolloutLog` 对账（把被策略拦截但未发 app-server item 通知的 `response_item` 工具步骤补回），并将对账结果随 `rolloutVersion` 缓存在 `AttemptReplayCache` 中。
   - **保留并校验 `parseCodexSessionRounds` 完全等价**：`parseCodexSessionRounds(log, entries, acked, rolloutLog)` 直接复用于 `createCodexReplayParser()` 之上，保证旧单测与全量回退路径 100% 一致。
2. **接入 Codex 思考摘要（`reasoning`）**：
   - 在 `SessionStepKind`（`src/task-center/session.ts`、`src/task-center/api-contract.ts`、`desktop/src/cockpit.ts`）扩展 `'reasoning'` 步骤类型（或在现有过程流中以静音可折叠 `reasoning` 步骤渲染，不进入最终 `conclusion`）。
   - 消费：
     - `item/started` / `item/completed`（`item.type === 'reasoning' || 'Reasoning'`）：提取 `item.summary`（字符串数组或文本块，不含敏感/不可读加密载荷）并更新状态（`running` → `ok`）；
     - `item/reasoning/summaryTextDelta`：将 `params.delta` 实时追加至对应 `itemId` 的 `reasoning` 步骤文本；
     - 同步兼容 `rollout-*.jsonl` 中的 `reasoning` 摘要条目；
     - **不污染最终结论**：`finish()` 计算 `conclusionStep` 时严格只认 `kind === 'text' && name === '说明'`，不把 `reasoning` 当结论，也不在纯工具/说明统计里误算为工具调用。
   - 前端渲染遵守 `desktop/DESIGN.md`：低饱和中性灰、无嵌套边框卡片，运行中单行/轻折叠实时滚动，轮次结束后自动收起进过程流。

### 4.2 激活会话专属 SSE 增量流与前端 LRU 缓存（`NX-02`）

1. **后端新增 `GET /api/v1/cockpit/sessions/:stageId/stream`（SSE）**：
   - 鉴权复用现有 `bearerToken` + `sseStreams(deps.tokens)` 轮换踢出机制；
   - `LocalStageExecutor.follow()` 每次 `readOutput()` 消费新字节后，通过轻量事件发射器（按 `stageId` 索引，支持 50ms 合并节流避免超高频单字符写爆 WebView）推送增量帧：
     - `event: session.patch`：包含 `{ attempt, revision, roundNumber, state, round, pendingInputs, approvals, contextUsage, systemEvents }`（只发变更的当前活跃轮及轻量元信息，不发历史已固定轮次）；
     - `event: session.sync`：轮次切换、交接、审批变化或重连时发一次轻量同步信号，客户端仅拉该单会话快照 `GET /api/v1/cockpit/sessions/:stageId`；
     - 心跳沿用 `: ping\n\n`（15s）。
2. **新增单会话拉取接口 `GET /api/v1/cockpit/sessions/:stageId`**：
   - 避免单会话同步还要触发全项目所有会话的重算。
3. **前端 `SessionStream` 与轮询降频**：
   - 桌面端选中活跃会话时自动订阅 `/stream`，毫秒级增量合入当前 `CockpitItem` 并局部更新活跃轮 DOM（保留滚动位置与选中态，不重建已结束轮次）；
   - 将原 `1500ms` 全量 `GET /api/v1/cockpit` 轮询降频为后台兜底对账（在线且 SSE 正常时 `15000ms`；SSE 断线重连期自动回退 `2000ms`）。
4. **前端内存 LRU 缓存**：
   - 缓存最近访问的 20 个会话的完整 `LocalSession` 视图与历史分页，切换左侧会话列表时立即渲染缓存态再静默对账，消除切换闪烁。

### 4.3 三引擎原生交互对齐与进程治理（`NX-03`）

1. **Codex 结构化交互提问（`item/tool/requestUserInput`）**：
   - `codexServerRequest()` 识别 `item/tool/requestUserInput`，解析题目与选项列表，复用驾驶舱待人决定卡片渲染交互表单（支持单选/多选/自由补充），提交后按 JSON-RPC `id` 回写标准结果，不再直接 `-32601` 拒答。
   - 仍不支持的服务端回调（如动态工具、外部账号令牌）继续快速回 `-32601`，防止轮次卡死。
2. **`SESSION_STATUS_PROMPT` 下沉（探针优先）**：
   - 编写隔离假模型探针核实 Codex `thread/start` / `turn/start` 的 `developerInstructions`（或启动 `-c developer_instructions=...`）与 `agy` 首轮会话级指令对状态行遵循率与原生历史纯净度的影响；
   - 核实通过后改为线程/会话级一次性注入，不再每轮在用户输入末尾硬拼 `\n\n停下来时最后一行写…`。
3. **Codex 控制面复用与三引擎空闲休眠**：
   - `session-model.ts` 与 `session-skills.ts` 共用轻量 `CodexControlClient`（懒启动、串行/按 id 复用同一 `codex app-server` 执行 `model/list`、`account/read`、`account/rateLimits/read`、`skills/list`、`skills/config/write`，空闲 5 分钟自动优雅关闭，崩溃自动按需重启）；
   - 将 `maybeParkAgy` 抽象为通用 `maybeParkIdleSession`，支持 Claude Code（`--resume`）与 Codex（`thread/resume`）在空闲且无待处理审批/后台任务时优雅退出释放内存，用户下次发消息自动触发无感唤醒恢复原生会话。

---

## 5. Phase 2 详细设计：上下文与 Prompt Cache 治理

### 5.1 Prompt Cache 指标透出与预警（`NX-04`）

1. **扩展 `SessionContextUsage`（前后端契约向后兼容，全可选字段）**：
   ```ts
   export interface SessionContextUsage {
     usedTokens: number;
     contextWindowTokens?: number;
     source?: 'claude' | 'codex' | 'acp';
     updatedAt?: string;
     /** 最近一次模型调用的细项拆分 */
     inputTokens?: number;
     outputTokens?: number;
     cacheReadTokens?: number;
     cacheWriteTokens?: number;
     /** 缓存命中率（0..1）：cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)（按厂商口径归一） */
     cacheHitRate?: number;
   }
   ```
   - **三引擎口径精确归一**：
     - **Claude**：`input_tokens` 不含缓存，总输入 = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`，`cacheHitRate = cache_read / totalInput`。
     - **Codex**：OpenAI `inputTokens` **已包含** `cachedInputTokens`，总输入 = `inputTokens`，`cacheHitRate = cachedInputTokens / inputTokens`（封顶 `1`）。
     - **agy (ACP)**：依据 `usage_update` 与 `PLANNER_RESPONSE` 的 `inputTokens / cachedReadTokens / cachedWriteTokens` 归一。
2. **上下文圆环浮层升级（严格遵循 `desktop/DESIGN.md`）**：
   - 保留现有极简圆环 + 百分比按钮不加视觉噪音；
   - 悬停/点击展开的浮层增加紧凑两行数据：
     - `缓存命中：89%（180k 命中 / 200k 输入）`
     - 热/冷状态提示（基于 `updatedAt` 与距当前时长，例如 Anthropic/通用 5 分钟 TTL 经验线：超过 5 分钟标示 `缓存可能已变冷`）；
   - 运行中切换模型时，若当前会话已有上下文且缓存较热，在切换提示里轻提醒“切换模型将重建 Prompt Cache”。
3. **上下文阈值主动治理条 + 「带摘要另开新会话」**：
   - 当 `usedTokens / contextWindowTokens >= 0.75`（75% 轻提示、85% 强调提示）且会话空闲时，在输入框上方展示一行可关闭的轻操作条（中性底 + 单一强调色主操作，无多余说明文案）：
     - 按钮 1：`压缩上下文`（直接触发当前引擎原生 `/compact`）；
     - 按钮 2：`带摘要新开会话`（调用 `POST /api/v1/stages/:id/fork-summary`，同项目同引擎/可选 worktree 用结构化摘要开启清爽新会话，清空历史负担）。

### 5.2 跨 Agent 结构化交接摘要（`NX-05`）

1. **方式 A（默认，零额外费用、瞬时）— 升级 `switchBriefing()`**：
   - 替换当前“对话原文大块拼接 + 全量 git patch 硬灌”的做法，输出严格预算控制（默认总字符上限 ≤ 16k chars）的**分层交接包**：
     1. **工作区与身份**：目录、分支/基线 SHA、上一位 Agent 身份与停下状态；
     2. **核心目标与本轮要求**：原始 `item.goal` + 用户交接说明 `request.note`；
     3. **阶段进展与关键结论**：按轮提炼「用户意图（截断）→ 关键编辑/命令动作摘要（不含冗长 stdout）→ 最终结论」，优先完整保留最近 3 轮，更早轮次压缩为单行要点；
     4. **改动清单（`git diff --stat`）与按需读取指引**：列出改动文件与增删行数，**默认不再内嵌超长 diff patch**（仅当总 diff ≤ 120 行时内嵌，超过时只给文件清单和 `git diff <base> -- <file>` 提示，由目标 Agent 按需读取）。
2. **方式 B（可选配置开关 `local.handoffSummary`）— 轻量模型结构化交接单**：
   - 抽象 `HandoffSummarizer` 接口（入参：交接窗口轮次 + 文件变更清单；出参：结构化 Markdown「目标 / 已确认决策 / 约束与踩坑 / 下一步」）；
   - 默认关闭（走方式 A）；开启后在交接前带超时（如 15s）调用配置的轻量模型生成精炼交接单，任何失败、超时或空输出自动无感回退方式 A，绝不阻塞交接流程。

---

## 6. Phase 3 详细设计：Codex 级右侧分屏文件与改动工作台

### 6.1 视觉与交互规范（严格遵守 `desktop/DESIGN.md`）

- **90/10 中性克制**：工作台画布与侧树使用 `--canvas` / `--surface` / `--border` 中性色，仅用单一强调色（`--accent`）标记当前激活 Tab 指示条、查找命中高亮与核心操作按钮；Diff 增删行采用低饱和柔和底色（不使用高饱和荧光色）；禁止嵌套卡片与多余分割线。
- **字体与栅格**：工具条、Tab、文件树使用 `Geist`（14px / 500 & 400）；代码与行号使用 `Geist Mono`（13–14px，line-height 1.6）；全部间距严格 4px 整数倍，圆角 8px（小按钮/Tab）至 16px（弹层）。
- **Reicon 图标**：所有工具条与文件树图标使用统一 18px 本体、1.5px 线宽、24×24px 外框的 Reicon 风格 SVG；次要操作（如 Tab 关闭按钮、行号引用按钮）按意图悬停/聚焦显现。
- **打开外部应用下拉菜单**：单级下拉使用 16px 圆角极简菜单；如含多级子菜单，遵循开启延时 / 关闭延时 / 安全三角区规范。

### 6.2 右侧分屏与空间自适应（彻底消除遮盖对话）

- **DOM 结构重构**：`.cockpit-content` 在会话视图下分为两块水平并排容器：
  ```
  .session-workspace
    ├── .session-chat-pane          (flex: 1 1 0; min-width: 420px)
    │     ├── .session-head
    │     ├── .session-log-shell
    │     └── .session-compose-wrap
    ├── .session-split-handle       (width: 4px, cursor: col-resize, hidden when closed)
    └── .session-workbench-pane     (width: var(--workbench-w, 46%), min-width: 380px)
          ├── .wb-tabs-bar          (多 Tab + '+' 快捷打开 + ⛶ 全屏 + ◫ 文件树开关 + × 关闭)
          ├── .wb-toolbar           (面包屑 + [± 显示更改] + [🔍] + [打开 ⌄] + [📁])
          └── .wb-body
                ├── .wb-editor-host (CodeMirror 6 / @codemirror/merge / Markdown / 图片 + 浮动 ↶ ↷)
                └── .wb-tree-pane   (可选：工作区名 + 筛选输入 + ↻ + 全部/改动切换 + 目录树)
  ```
- **响应式断点**：
  - `>= 1280px`：左会话栏 + 对话区 + 右侧工作台三栏并排；
  - `820px ~ 1279px`：打开右侧工作台时自动临时折叠左侧会话栏（关闭工作台后恢复原状态），确保对话区与工作台并排无遮挡；
  - `< 820px`：回退全宽覆盖层（仅极小窗口兜底）。
- **宽度持久化**：拖拽分隔条后的宽度比例持久化在本地偏好设置（`localStorage`），支持双击分隔条恢复默认 46%，点击 `⛶` 在“分屏”与“工作台最大化（覆盖对话主区但可一键还原）”间切换。

### 6.3 后端文件协议扩展与安全护栏（`NX-06`）

1. **`GET /api/v1/stages/:id/files?attempt=&path=` 增强**：
   - 文本结果新增 `etag`（基于 `size + mtimeMs` 与内容 SHA-256 前 16 位）、`mtimeMs`、`writable: boolean`、`readOnlyReason?: 'running' | 'unloaded' | 'archived' | 'truncated' | 'binary'`；
   - 保持现有严格路径边界：拒绝 worktree 外路径与符号链接逃逸，已卸载工作区从快照树只读返回。
2. **新增 `PUT /api/v1/stages/:id/files?attempt=`（乐观锁安全写回）**：
   - 请求体：`{ path: string, content: string, expectedEtag: string }`；
   - 四道安全校验：
     1. 路径安全解析（复用 `resolveWorktreePath`，禁止越界、符号链接逃逸、写 `.git/` 内部元数据）；
     2. 状态护栏：会话已归档、已验收、工作区已卸载、或 **当前会话正在运行（`state === 'running'`）** 时一律拒绝并返回 `409` 及明确原因；
     3. 乐观并发锁：写盘前计算磁盘当前 `etag`，与 `expectedEtag` 不一致时返回 `409 { conflict: true, currentEtag, currentContent }`，绝不静默覆盖 Agent 改动；
     4. 原子写盘（同目录临时文件 + `rename`，保持原文件权限 mode），成功后返回 `{ ok: true, etag, size, mtimeMs }` 并使改动状态缓存失效。
3. **新增 `GET /api/v1/stages/:id/files/tree?attempt=&query=&onlyChanged=`**：
   - 返回可筛选的目录结构（默认忽略 `.git`、`node_modules`、`dist`、`target` 等高频构建目录，带条目上限保护如 3000 项 + 截断提示），并在条目上叠加当前 worktree 的 Git 变更状态（`M / A / D / ?`），同时兼容已卸载工作区快照树。
4. **Tauri 原生外部应用打开扩展**：
   - 扩展 `desktop/src-tauri/src/open_external.rs` 与 `desktop/src/native-open.ts`，新增按白名单应用打开（`finder` / `default` / `vscode` / `cursor`），Rust 侧严格做路径边界与白名单应用校验，不执行任意命令。

### 6.4 CodeMirror 6 集成、轻编辑与对话双向联动（`NX-07` & `NX-08`）

1. **`FileEditorHost` 抽象层**：
   - 定义独立组件 `desktop/src/ui/file-editor-host.ts` 封装 CodeMirror 6（`@codemirror/view`, `@codemirror/state`, `@codemirror/commands`, `@codemirror/language`, `@codemirror/search`, `@codemirror/merge`）；
   - 语言包（TS/JS、JSON、Markdown、CSS、HTML、Rust、Python、YAML、Shell 等）按扩展名动态 `import()` 懒加载，不影响桌面首屏启动；
   - 单测环境（`jsdom`）通过可注入轻量 `FileEditorHost` stub 完整验证 Tab、面包屑、切换、保存状态机与冲突处理。
2. **保存与撤销体验**：
   - 默认 **手动 `Cmd+S` 保存**（未保存 Tab 显示圆点提示；切换 Tab 保留编辑缓冲不丢失；关闭未保存 Tab 弹窗二次确认——遵循 `CLAUDE.md` 禁止 `window.confirm`）；
   - 提供工作台内轻量开关支持切换为 **自动防抖保存（800ms）**；
   - 编辑器右下角悬浮克制的 `↶ ↷` 胶囊按钮，实时绑定 CM6 `undo` / `redo` 栈状态；
   - 遇到 `409 Conflict` 时在编辑器顶条提示“文件已被 Agent 或外部更新”，支持一键查看差异并选择“加载最新”或“覆盖保存”。
3. **行号选区 → 对话双向联动**：
   - 在行号 gutter 区域点击单行或 Shift+点击/拖选多行，于选区旁按意图浮现轻按钮 `引用到对话`；
   - 点击后向左侧输入框（`composer-editor`）插入结构化文件引用胶囊 `@<relativePath>:L<start>-L<end>`，提交时展开为标准路径与行号锚点交给 Agent；
   - Agent 轮次结束后若检测到已打开 Tab 的文件发生修改且该 Tab 无本地未保存编辑，自动静默刷新并短暂高亮变更行（有未保存编辑时仅在 Tab 标出提示不冲掉用户草稿）。

---

## 7. 安全边界与验收策略

1. **核心不变量不退化**：
   - 绝不绕过 worktree 路径逃逸与符号链接防护；禁止通过 `PUT /files` 修改 `.git` 元数据；
   - 绝不破坏 `agent-os-relay` / `local-snapshots.cjs` 的轮次快照边界（Agent 运行中禁止编辑写盘）；
   - 绝不在 `desktop/src` 使用 `window.confirm / alert / prompt`（由 `tests/desktop-native-dialogs.test.mjs` 强制守护）；
   - 不改动工厂模式（Docker / 远端 Worker）的隔离与安全边界。
2. **分层验收**：
   - **自动化单测与集成测试**：每片切片自带独立测试文件，全部通过 `pnpm build && pnpm test`；
   - **真实 CLI 隔离探针**：涉及 `SESSION_STATUS_PROMPT` 下沉与 `requestUserInput` 的切片须用本机隔离 HOME + localhost 假模型探针核实真实 CLI 行为；
   - **前端视觉验收（HITL）**：Phase 3 落地后在真实浏览器 / Tauri 桌面窗口中逐项目检亮/暗主题、分屏留白、软换行行号、Diff 对比、Tab 切换、409 冲突与行号引用交互。
