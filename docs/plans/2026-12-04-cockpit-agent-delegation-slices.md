# 偃师驾驶舱：三引擎自主协作与主从子会话编排实施切片计划

日期：2026-12-04

状态：CD-01～CD-05 及 CD-06 自动化回归、三引擎隔离探针、亮/暗/宽中窄视口浏览器实渲染与文档同步已全部完成；剩余打包签名 `偃师.app` 真实三账号闭环 HITL 清单详见 [验收记录](../acceptance/2026-12-04-cockpit-agent-delegation.md)。

总设计：[偃师驾驶舱：三引擎自主协作与主从子会话编排设计方案](../superpowers/specs/2026-12-04-cockpit-agent-delegation-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付目标与切片依赖图

在偃师驾驶舱（`executor: local`）实现 **Claude Code / Codex / Antigravity (`agy`)** 三家引擎之间的**全对称自主主从协作与可视化编排**：父会话按需开启 `⇄ 协作` 后，可通过零网络依赖的 **File-Box 轻 CLI（`yanshi-collab`）** 非阻塞委派任意已就绪引擎（默认 `readonly` 并发上限 3，支持串行 `write` 与 `--continue <delegationId>` 复检续接）；核心负责权限封顶、深度锁死 1、单链默认上限 6、事后快照越权检测、安全审批双向冒泡与确定性唤醒回传；桌面端通过主线内嵌协作卡 + 右侧分屏工作台 `WorkbenchDelegationTab`（Verre 风格并排透视）呈现全过程。

每片均为端到端可独立验证、可独立合入的垂直切片（`CD-01`～`CD-06`）：

| 切片 | 可演示的端到端结果 | 类型 | 前置依赖 |
|---|---|---|---|
| **CD-01** | 3 个三引擎隔离探针固化 + 零依赖轻 CLI `yanshi-collab.cjs` 与 File-Box 协议库 + SQLite `v61` 迁移（`collaboration_json` / `parent_work_item_id` / `session_delegations` / `session_collaboration_chains`）与 Store 层 CRUD/统计扩展 | AFK | 无 |
| **CD-02** | `DelegationCoordinator` 核心编排引擎（File-Box 消费、Nonce 与白名单校验、并发/写互斥锁、权限封顶、干净任务单与精简回传组装、`--continue` 复检续接、快照越权检测、非阻塞唤醒屏障、失败/429/30m 提醒与核心重启幂等接回） | AFK | CD-01 |
| **CD-03** | 三引擎父/子侧协议适配（Codex `writableRoots` & `readOnly`、Claude `--allowedTools`/`--disallowedTools`、`agy` 窄白名单）+ 全套 HTTP/SSE/OpenAPI 路由 + 生命周期阻断与级联归档删除 + 内置 `/collab-verify` & `/collab-dual-review` Skill 与 `auto_delegation` 记账 | AFK | CD-02 |
| **CD-04** | 前端协作数据类型、API 客户端、子会话复用单会话 SSE 流、`WorkbenchDelegationTab` 右侧分屏透视（实时流 + 审批/追问/取消 + 文件/Diff 联动）与系统通知扩展 | AFK | CD-03 |
| **CD-05** | 主线内嵌协作卡（单条与并发成组）、Collaboration Dock Bar（暂停自动续跑/续额/一键改派）、主区/右侧双向冒泡审批卡、左侧会话栏父子收拢与「等我」顶升、新建/回复栏 `⇄ 协作` 开关与浮层 + 亮/暗/窄窗浏览器视觉验收 | AFK | CD-04 |
| **CD-06** | 全量自动化回归、文档同步（`PRODUCT.md` / `CLAUDE.md` / `CONTEXT.md`）、打包签名 `偃师.app` 的三引擎真实账号交叉协作闭环 HITL 验收并沉淀验收记录 | HITL | CD-05 |

```mermaid
flowchart LR
    CD01["CD-01\n三引擎探针 · yanshi-collab CLI\nFile-Box 协议 · SQLite v61"]
    CD02["CD-02\nDelegationCoordinator 核心\n锁/屏障/快照核验/唤醒/恢复"]
    CD03["CD-03\n三引擎协议适配 · HTTP/SSE\n生命周期联动 · 内置协作 Skill"]
    CD04["CD-04\n前端 API/SSE · 右侧分屏 Tab\n子会话实时透视 · 系统通知"]
    CD05["CD-05\n主线协作卡 · Dock Bar · 冒泡审批\n侧栏收拢 · 协作开关与浮层"]
    CD06["CD-06\n全量回归 · 亮暗/窄窗验收\n三引擎真机闭环 HITL"]

    CD01 --> CD02 --> CD03 --> CD04 --> CD05 --> CD06
```

---

## CD-01：轻 CLI `yanshi-collab`、File-Box 协议与 SQLite `v61` 数据底座

**用户故事**：具备一套不依赖网络、可穿透 Codex `workspace-write` 沙箱的原子文件 IPC 协议与 `yanshi-collab` 命令行工具，以及完整的 SQLite `v61` 协作状态持久化层与独立 `auto_delegation` 记账口径。

**前置依赖**：无（可立即开工）

### 实现范围（垂直贯穿）

1. **三引擎隔离探针固化**：
   - 保持 [codex-delegation.mjs](../../scripts/probes/cockpit/codex-delegation.mjs)、[claude-delegation.mjs](../../scripts/probes/cockpit/claude-delegation.mjs)、[agy-delegation.mjs](../../scripts/probes/cockpit/agy-delegation.mjs) 全部通过并纳入探针文档索引；补充测试 `rmSync` 健壮清理与窄白名单校验用例。
2. **File-Box 协议与领域类型（新增 `src/task-center/delegation-ipc.ts`、`src/task-center/delegation.ts`）**：
   - 定义设计稿第 4.2 节全部类型（`SessionCollaborationPolicy`、`DelegationRecord`、`SessionCollaborationState`、`DelegationIpcRequest`、`DelegationIpcResponse`）；
   - 实现 `FileBoxClient`（原子 `.tmp` 写 + `rename` 为 `<reqId>.req.json`，轮询等待 `<reqId>.res.json`，支持超时与清理）与 `FileBoxHostWatcher`（核心侧防重入轮询消费、按 `clientRequestId` 幂等应答、过期文件回收）；
   - 实现权限封顶纯函数 `capDelegationPermission(targetDefault, parentCurrent)` 与 `agy` 窄白名单校验纯函数 `isSafeYanshiCollabCommand(cmd)`（严格拒绝 `;`、`&&`、`||`、`|`、`` ` ``、`$(`、`>`、`<`、换行）。
3. **零依赖轻 CLI（新增 `scripts/cockpit/yanshi-collab.cjs`）**：
   - 支持 `yanshi-collab delegate`（`--to` / `--title` / `--task` / `--task-file` / `--mode` / `--model` / `--files` / `--include-context` / `--continue`）、`yanshi-collab agents`、`yanshi-collab status [--id ...]`；
   - 从 `YANSHI_COLLAB_DIR`、`YANSHI_COLLAB_NONCE`、`YANSHI_COLLAB_STAGE_ID` 读取环境，缺失时返回结构化 JSON 错误并退出非 0；所有正常与业务拒绝响应统一向 stdout 输出单行 JSON 方便模型准确解析。
4. **SQLite `v61` 迁移与 Store 扩展（`src/task-center/db.ts`、`src/task-center/store.ts`、`src/task-center/api-contract.ts`）**：
   - 在 `db.ts` 追加 `v61` 迁移（`work_items.collaboration_json`、`work_items.parent_work_item_id`、`session_delegations`、`session_collaboration_chains` 及索引）；
   - `store.ts` 扩展：
     - `createWorkItem` 持久化 `collaboration` 与 `parentWorkItemId`；
     - `listCockpitWorkItems` 默认过滤 `parent_work_item_id IS NULL` 保持顶级列表干净，另提供 `listChildWorkItems(parentWorkItemId)`；
     - 新增 `session_delegations` 与 `session_collaboration_chains` 的事务级 CRUD 方法（含 `enqueueDelegationAtomic`、`markDelegationDelivered`、`extendChainLimit`、`setChainAutoResumePaused`）；
     - `INTERVENTION_CATEGORIES` 与 `InterventionCountsSchema` 追加 `auto_delegation`（单列统计，**绝不计入 `northStarTotal = called + proactive`**）。

### 验收标准

- [x] 新增单元测试 `tests/cockpit-delegation-store.test.mjs`，覆盖 `v60 → v61` 迁移、外键级联删除、幂等 `clientRequestId`、`capDelegationPermission`、`isSafeYanshiCollabCommand`（覆盖各类 shell 注入逃逸测试）、File-Box 并发读写与超时、`auto_delegation` 不影响北极星计数。
- [x] 直接执行 `yanshi-collab.cjs` 对接模拟 `FileBoxHostWatcher` 跑通 `delegate` / `agents` / `status` 全子命令。
- [x] 既有 `tests/db.test.mjs`、`tests/cockpit.test.mjs` 零回归。

**主要落点**：新增 `src/task-center/delegation.ts`、`src/task-center/delegation-ipc.ts`、`scripts/cockpit/yanshi-collab.cjs`、`tests/cockpit-delegation-store.test.mjs`；修改 `src/task-center/db.ts`、`src/task-center/store.ts`、`src/task-center/api-contract.ts`。

---

## CD-02：`DelegationCoordinator` 核心编排、快照核验与非阻塞唤醒引擎

**用户故事**：核心能端到端管理父/子会话生命周期——受理父 Agent 委派、校验白名单/并发/写锁/深度/上限、下发干净任务单（或 `--continue` 增量复检单）、在共享工作区启动子会话、事后比对 tree 快照捕获 `readonly` 越权、处理审批与提问分流、并在全部子任务完成后幂等唤醒父会话（即使父已休眠或核心刚重启）。

**前置依赖**：CD-01

### 实现范围（垂直贯穿）

1. **核心编排器（新增 `src/task-center/delegation-coordinator.ts`）**：
   - **File-Box 消费循环**：为所有开启协作的活跃父会话管理 `<dataDir>/local-control/<stageId>/collab-ipc`（`0700`）监听，验证 `nonce` 与策略并在单事务内落库；
   - **并发与互斥调度**：`readonly` 同轮最多并发 `maxParallelReadonly`（默认 3）个，无活跃 `write` 时立即拉起；`write` 要求同父会话零其他活跃子任务，否则拒绝或排队等待；
   - **任务单与回传包构建（新增 `src/task-center/delegation-briefing.ts`）**：
     - 首轮 `buildChildDelegationPrompt`（设计稿第 6.2 节干净任务单 + 可选调用 [handoff-briefing.ts](../../src/task-center/handoff-briefing.ts) 分层摘要）；
     - 复检 `buildChildContinuePrompt`（仅附上次 `prevAfterTree..beforeTree` 增量改动）；
     - 回传 `buildParentCallbackMessage`（汇总本批全部终态子任务、结论截断 8,000 字附日志指针、`write` 改动 stat、`readonly` 越权文件告警、`needs_clarification` 提示）；
   - **子会话状态归类与分流（Q15）**：
     - 子会话产生原生工具审批 / 显式交互提问 → 状态置 `waiting_approval`，触发父会话快照更新与通知事件；
     - 子会话结束且状态为 `review` → `completed`；状态为 `question` 或 `waiting`（漏状态行）→ `needs_clarification`（交父 Agent 自治）；
     - 子会话执行失败 → 累记同目标 `consecutiveFailures`，`< 2` 照常回传父 Agent，达到 `2` 设 `blockedReason = 'consecutive_failures'` 并阻断自动唤醒；
     - 子会话撞 429 且账号池无备用号 → 状态置 `rate_limited` 并阻断父唤醒、冒泡进「等我」；
   - **事后快照核验（Q8）**：子轮开始前 `captureTree` 记 `beforeTree`，结束记 `afterTree`；计算 `changedFilesCount`；`readonly` 模式下若 `beforeTree !== afterTree`，解析改动文件列表写入 `readonlyBreachFiles`；
   - **非阻塞唤醒屏障（Q7）**：监听父轮结束与子任务终态事件；当父轮已结束且本批所有委派均进入终态、无阻断条件且 `!autoResumePaused` 时，原子标记 `delivered_to_parent = 1` 并调用 `LocalStageExecutor.sendInput`（自动兼容休眠 `pendingWakeup`）唤醒父会话；
   - **长时运行提醒（Q14）**：扩展 [local-processes.ts](../../src/task-center/local-processes.ts) `delegationLongRunRemindMinutes`（默认 `30`），巡检超时仅记录 `longRunRemindedAt` 发温和通知，不杀进程；
   - **核心重启幂等恢复（Q14）**：`reconcileOnStartup()` 对账所有未交付/活跃委派，接回存活子 relay，补做已落盘子会话的快照与唤醒检查，绝不重复唤醒。

### 验收标准

- [x] 新增集成测试 `tests/cockpit-delegation-coordinator.test.mjs`（用 mock 本地引擎全覆盖）：
  - 单链 `Parent → Readonly Child → Callback Wakeup → Continue Recheck → Done`；
  - 同轮 3 个 `readonly` 并发屏障（前 2 个完不提前唤醒，第 3 个完统一汇总唤醒）；第 4 个并发与并发 `write` 正确拦截；
  - `readonly` 意外改文件被 `beforeTree/afterTree` 100% 检出并写入 `readonlyBreachFiles` 与回传告警；
  - 文本提问（`needs_clarification`）回传父 Agent 自治，工具审批置 `waiting_approval` 冒泡给用户；
  - 单链 6 次上限触顶阻断 + `extendLimit(+6)` 续跑；连续失败 2 次阻断进等我；暂停自动续跑后不自动唤醒，恢复后立即唤醒；
  - 模拟核心重启（重建 coordinator 实例）后活跃子任务结束只唤醒父会话 1 次（严格幂等）。

**主要落点**：新增 `src/task-center/delegation-coordinator.ts`、`src/task-center/delegation-briefing.ts`、`tests/cockpit-delegation-coordinator.test.mjs`；修改 `src/task-center/local-processes.ts`。

---

## CD-03：三引擎协议适配、HTTP / SSE 接口、生命周期联动与内置协作 Skill

**用户故事**：在真实 Claude Code / Codex / `agy` 引擎上无感透传协作 CLI 环境并执行三家各自的只读/免弹窗规则；提供完整 HTTP / SSE / OpenAPI 控制面；守住验收/归档/交出/手动切换/Goal Mode 的全部协同边界；在 `/` 菜单露出内置协作 Skill。

**前置依赖**：CD-02

### 实现范围（垂直贯穿）

1. **三引擎协议适配（`src/task-center/local-executor.ts`、`src/task-center/codex-live.ts`、`src/task-center/agy-live.ts`）**：
   - 启动准备阶段复制 `scripts/cockpit/yanshi-collab.cjs` 到 `<dataDir>/local-bin/yanshi-collab`（`0755`）；
   - **父会话（`collaboration.enabled && !parentWorkItemId`）**：
     - 注入 `PATH=<localBin>:<PATH>`、`YANSHI_COLLAB_DIR`、`YANSHI_COLLAB_NONCE`、`YANSHI_COLLAB_STAGE_ID`；
     - **Codex**：`codexTurnSettings` 支持附加 `extraWritableRoots: [collabDir]`，`developerInstructions` 附极简 3 行协作提示；
     - **Claude Code**：启动参数附加 `--allowedTools "Bash(yanshi-collab *)"` 与极简 `--append-system-prompt` 协作提示；
     - **`agy`**：`AgyDriver` 在 `session/request_permission` 回调中，命中 `collaborationEnabled && isSafeYanshiCollabCommand(cmd)` 时自动回复 `allow_once`（记日志不弹窗），其余命令照常走审批；
   - **子会话（`Boolean(parentWorkItemId)`）**：
     - 严禁注入 `YANSHI_COLLAB_*` 与 `<localBin>`（机械强制 `depth = 1`）；
     - 共享父会话 `worktree` 路径（不新建 worktree、不冻结父 worktree）；
     - `readonly` 模式：**Codex** 设 `sandbox: 'read-only'` + `sandboxPolicy: { type: 'readOnly' }`；**Claude Code** 合并 `--disallowedTools Edit,Write,NotebookEdit`；**`agy`** 注入强只读提示词并依赖 `DelegationCoordinator` 事后 tree 快照核验；
     - 权限采用 `effectivePermissionMode = capDelegationPermission(targetDefault, parentMode)`；默认不开启 Goal Mode。
2. **既有机制协同（`src/task-center/local-executor.ts`、`src/task-center/http.ts`）**：
   - `canParkSession()` 检查 `waitingForDelegations`（豁免误报错，空闲态允许父 relay 休眠但标明 `waitingDelegations` 不算待人工处理）；
   - 运行中开启 `⇄ 协作` 开关：空闲/休眠态优雅收起旧 relay 下轮无感带协作环境接回；运行中则记录配置并于本轮结束后生效；
   - 存在活跃子任务时，`accept` / `archive` / `unloadWorktree` / `escape` / `switch` / `handoff` 返回 `409 { code: 'ACTIVE_DELEGATIONS', activeDelegations }`；提供 `stopActiveDelegations: true` 参数支持前端「停止子任务再继续」；
   - 父会话归档/删除级联处理所有子工作项；父会话打断级联停止活跃子会话；
   - `switchBriefing` / `prepareSessionHandoff` 带入已完成的历史协作结论摘要，不延续未完协作链。
3. **HTTP / SSE / OpenAPI 路由（`src/task-center/http.ts`、`src/task-center/api-contract.ts`）**：
   - 完整实现设计稿第 7.1 节全部接口：`PATCH /stages/:id/collaboration`、`POST /stages/:id/collaboration/pause`、`POST /stages/:id/collaboration/extend-limit`、`GET /stages/:id/delegations`、`GET /delegations/:delegationId`、`POST /delegations/:delegationId/cancel`、`POST /delegations/:delegationId/reassign`、`GET /delegations/:delegationId/diff`；
   - `GET /api/v1/cockpit` 与 `GET /api/v1/cockpit/sessions/:id` 返回 `session.collaboration`（含全部子任务摘要与待批子审批摘要）；
   - `GET /api/v1/cockpit/processes/settings` 与 `PATCH` 同步暴露 `delegationLongRunRemindMinutes`；
   - 子任务状态变更广播 `session.sync` 给父会话 SSE 流与全局 SSE，保证主区卡片与侧栏毫秒级刷新。
4. **内置协作 Skill（`src/task-center/session-skills.ts`）**：
   - 在 `builtin` 层提供 `/collab-verify` 与 `/collab-dual-review` 两个只读内置协作 Skill（零污染用户磁盘目录，在三引擎 `/` 菜单与技能管理页均可预览）。

### 验收标准

- [x] 新增端到端 API 与协议测试 `tests/cockpit-delegation-http.test.mjs`，覆盖全部新接口、409 生命周期阻断、`stopActiveDelegations` 级联停止、级联归档删除、`/delegations/:id/diff`、OpenAPI schema 校验及内置 `/collab-verify` 发现。
- [x] 针对三家引擎参数构造补齐单测（Codex `writableRoots`/`readOnly`、Claude `--allowedTools`/`--disallowedTools`、`agy` 窄白名单自动放行与注入拒放）。
- [x] 既有 `tests/cockpit.test.mjs`、`tests/codex-cockpit.test.mjs`、`tests/agy-cockpit.test.mjs`、`tests/cockpit-skills.test.mjs`、`tests/cockpit-goal-mode.test.mjs` 零回归。

**主要落点**：修改 `src/task-center/local-executor.ts`、`src/task-center/codex-live.ts`、`src/task-center/agy-live.ts`、`src/task-center/http.ts`、`src/task-center/api-contract.ts`、`src/task-center/session-skills.ts`；新增 `tests/cockpit-delegation-http.test.mjs`。

---

## CD-04：前端数据层、子会话 SSE 透视与 `WorkbenchDelegationTab` 右侧分屏

**用户故事**：在桌面端点击任意协作子任务后，可直接复用现有右侧分屏工作台打开新 Tab（与文件/Diff 共存），以毫秒级实时 SSE 流并排查看子会话的完整思考、工具调用、输出与结论，并在右侧直接审批、追问、取消或点击文件跳到同分屏的文件/Diff Tab。

**前置依赖**：CD-03

### 实现范围（垂直贯穿）

1. **前端领域类型与 API 客户端（`desktop/src/cockpit.ts`、`desktop/src/api.ts`、`desktop/src/types.ts`）**：
   - 同步新增 `SessionCollaborationPolicy`、`DelegationRecord`、`SessionCollaborationState` 与 `auto_delegation` 计数类型；
   - 在 `api.ts` 封装全部协作控制方法（更新开关/白名单、暂停/恢复自动续跑、续额、拉取子会话详情、取消子任务、一键改派、查看子任务 Diff）。
2. **右侧分屏工作台扩展（`desktop/src/workbench.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`）**：
   - `WorkbenchTab` 扩展 `WorkbenchDelegationTab`（`kind: 'delegation'`），支持与 `diff` / `file` Tab 自由切换、去重、切父会话时隔离状态、中屏（`< 1280px`）自动收起左栏、窄屏（`< 820px`）回退抽屉；
   - 为当前激活的 `WorkbenchDelegationTab` 订阅既有 `GET /api/v1/cockpit/sessions/:childStageId/stream` SSE 流（独立 `SessionStream` 实例，切 Tab 或关 Tab 自动释放连接，零泄漏）；
   - 右侧子会话面板复用主会话轮次渲染器（步骤折叠、单行命令预览、思考摘要、Markdown 结论、文件链接点击直开同工作台 `WorkbenchFileTab`），底部附轻量操作区：审批卡（若有待批）、追问输入框（空闲或等待澄清时）、`[取消子任务]`（运行中）与 `[查看本次改动 ›]`（有改动时）。
3. **系统通知扩展（`desktop/src/notifications.ts`）**：
   - 新增 `delegation_approval`、`delegation_attention`、`delegation_long_run` 三类候选判定与去重键；点击通知自动定位父会话并打开/高亮对应子任务。

### 验收标准

- [x] 新增前端单元测试 `tests/desktop-delegation-workbench.test.mjs`（`jsdom` + 纯状态测试）：
  - `WorkbenchDelegationTab` 与 File/Diff Tab 共存、去重、关闭与会话切换隔离；
  - 子会话 SSE 增量流合入与关 Tab 断流清理；
  - 3 类协作系统通知候选生成与去重。
- [x] `pnpm --filter desktop typecheck` 与既有桌面测试零回归。

**主要落点**：修改 `desktop/src/cockpit.ts`、`desktop/src/api.ts`、`desktop/src/types.ts`、`desktop/src/workbench.ts`、`desktop/src/notifications.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`；新增 `tests/desktop-delegation-workbench.test.mjs`。

---

## CD-05：主线协作卡、Collaboration Dock Bar、冒泡审批与 `⇄ 协作` 入口 UI

**用户故事**：用户在新建或进行中会话里一键打开 `⇄ 协作`（按需微调白名单/上限或插入 `/collab-verify`）；Agent 自主委派时，主对话流清晰呈现内嵌协作卡、等待状态条与双向冒泡审批卡，左侧会话栏保持父子收拢并在需要人工处理时立即把主会话顶进「等我」。

**前置依赖**：CD-04

### 实现范围（垂直贯穿）

1. **主对话区「内嵌协作卡」（`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`）**：
   - 在每轮结论下方渲染该轮派发的委派卡片（1 条单卡，2～3 条同轮并发自动成组）；
   - 遵循 [DESIGN.md](../../desktop/DESIGN.md) 四语义色：运行中信号蓝 + 1～2 行紧凑实时步骤预览 + 1s 计时；待审批/越权告警红色细左边框；完成中性灰可展开结论摘要；续接复检标注 `第 N 次复检`；
   - 提供 `[在右侧透视 ›]`（直开 `WorkbenchDelegationTab`）、`[查看子任务改动 ›]`（直开子任务 Diff Tab）、`[取消]`、`[一键改派 ▾]`（失败/429 时）。
2. **输入框上方「Collaboration Dock Bar」与双向冒泡审批卡**：
   - 与 Goal Dock Bar 同套咬合容器设计（平时零占位；与 Goal Dock Bar 同时存在时紧凑堆叠不超两行）；
   - 支持 `[暂停自动续跑]` / `[交回主 Agent 继续]` / `[追加 6 次并继续]` / `[打断全部]`；
   - 当子会话有待处理工具审批或显式交互提问时，在主对话区底部同步渲染带「子任务 `<Agent>` 等你批准」徽标的审批卡，与右侧子会话 Tab 审批卡共享同一份操作接口，任意一侧处理后双侧即时消失。
3. **左侧会话栏父子收拢与「等我」顶升**：
   - 主会话条目下默认收拢子任务，副行展示轻量 `↗ Codex 运行中`（或多任务 `↗ 2 个子任务运行中`）；点击左侧小三角可展开子项列表并点击直开右侧透视 Tab；
   - 任一子任务处于 `waiting_approval` / `rate_limited`，或父会话处于 `blockedReason`（触顶 / 连败 2 次）时，主会话自动归入「等我」分组并高亮红字状态与等待时长。
4. **发送栏 `⇄ 协作` 胶囊开关、配置浮层与进程治理设置**：
   - 新建与进行中发送栏在 `◎ 目标` 旁增设 `⇄ 协作` 胶囊开关 + 轻量 Popover（勾选允许目标 Agent、调整单链上限、快捷插入 `/collab-verify` 或 `/collab-dual-review`）；
   - 当用户通过 `/` 菜单选中 `/collab-verify` 或 `/collab-dual-review` 而当前会话尚未开启协作时，在输入框上方给出轻量一键提示条「开启 `⇄ 协作` 使协作命令生效」；
   - 工厂/驾驶舱进程设置面板补齐「子任务长时运行提醒（默认 30 分钟）」热改配置项。
5. **亮/暗主题与多视口视觉核验**：
   - 在真实浏览器下核验宽屏（1440px 三栏并排）、中屏（1100px 自动收起左栏）、窄窗（600px 抽屉回退）的亮/暗两套界面，确认零文字溢出、零重叠、零非四语义杂色。

### 验收标准

- [x] 新增 UI 交互测试 `tests/desktop-delegation-ui.test.mjs`，覆盖协作开关与白名单浮层、主线单卡/并发组渲染、Collaboration Dock Bar 暂停续跑与续额、主区/右侧双向冒泡审批联动、侧栏父子收拢与「等我」顶升、409 活跃子任务停止再验收提示。
- [x] 宽屏 / 中屏 / 600px 窄窗亮暗主题浏览器实渲染检查通过。

**主要落点**：修改 `desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`、`desktop/src/cockpit.ts`；新增 `tests/desktop-delegation-ui.test.mjs`。

---

## CD-06：全量回归、文档同步与三引擎真机闭环 HITL 验收

**用户故事**：在打包签名的 `偃师.app` 中用真实账号完整走通跨三引擎自主协作闭环，确保无回归、文档与代码口径一致，并沉淀可追溯的真机验收记录。

**前置依赖**：CD-05

### 实现范围与真机验收清单

1. **全量自动化回归**：运行核心全量 `pnpm test`、桌面类型检查与单测、OpenAPI 契约检查，以及 3 个隔离探针复跑通过。
2. **文档同步**：同步更新 [desktop/PRODUCT.md](../../desktop/PRODUCT.md)、[CONTEXT.md](../../CONTEXT.md)（新增协作委派与唤醒屏障术语）、[CLAUDE.md](../../CLAUDE.md) 对应说明。
3. **真机 HITL 闭环验收（打包签名 `偃师.app`）**：
   - **场景 1（核心主链路）**：`agy`（Gemini）开 `⇄ 协作` + `/collab-verify` 完成真实小改动 → 自主调 `yanshi-collab delegate --to codex` → 右侧分屏并排实时观看 Codex 只读校验 → Codex 给出意见自动唤醒 `agy` 修复 → `agy` 用 `--continue` 续接同一 Codex 子会话复检通过 → `agy` 输出最终验收报告；
   - **场景 2（三引擎对称 + 并发）**：`Claude Code` 开发 → 同轮并发委派 `Codex` + `agy` 只读审查 → 屏障汇总回传 `Claude Code`；
   - **场景 3（安全审批冒泡 + 暂停续跑）**：触发子任务命令审批，验证主会话顶进「等我」、主区与右侧分屏双向冒泡审批卡及系统通知，审批后无缝续跑；测试「暂停自动续跑」与「打断级联停止」；
   - **场景 4（核心重启恢复）**：子任务运行期间重启核心，验证重启后子会话自动接回、结束后幂等唤醒父会话 1 次不丢不重；
   - 沉淀真机验收记录至 `docs/acceptance/2026-12-04-cockpit-agent-delegation.md`。

### 验收标准

- [x] 全量自动化测试与 3 个隔离探针全绿。
- [ ] 上述 4 个真机 HITL 场景全部走通并留存验收记录与关键证据（见 [验收记录](../acceptance/2026-12-04-cockpit-agent-delegation.md) 待人工核验清单）。
- [x] `PRODUCT.md` / `CONTEXT.md` / `CLAUDE.md` 更新完整准确。
