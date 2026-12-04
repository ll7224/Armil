# 偃师驾驶舱：三引擎自主协作与主从子会话编排验收记录

日期：2026-12-04

关联文档：
- 设计方案：[2026-12-04-cockpit-agent-delegation-design.md](../superpowers/specs/2026-12-04-cockpit-agent-delegation-design.md)
- 切片计划：[2026-12-04-cockpit-agent-delegation-slices.md](../plans/2026-12-04-cockpit-agent-delegation-slices.md)

---

## 1. 自动化构建与测试证据

### 1.1 双端构建
- `pnpm build`（核心 `tsc`）：退出码 `0`
- `pnpm --dir desktop build`（桌面端 `tsc --noEmit && vite build`，108 modules）：退出码 `0`

### 1.2 三引擎自主协作全链路测试套件（含交叉审查 21 项加固回归，全部通过）
- **`tests/cockpit-delegation-store.test.mjs`（5/5 PASS）**：
  - `capDelegationPermission` 权限封顶纯函数（强制子会话权限不超过父会话当前权限档位）；
  - `isSafeYanshiCollabCommand` 窄白名单校验（放行单条 `yanshi-collab` 调用，严格拦截 `;`、`&&`、`||`、`|`、反引号、`$(...)`、重定向与换行注入）；
  - SQLite `v60 → v61` 迁移、`work_items.collaboration_json` / `parent_work_item_id`、`session_delegations`、`session_collaboration_chains` 事务级 CRUD、单链配额/并发/写锁原子校验、链上限下调生效、子会话默认从 `listWorkItems()` / `listEndedWorkItems()` / `snapshot()` 隔离、`--continue` 复检、父归档/删除级联子工作项，以及 `auto_delegation` 单列记账（不计入北极星人工介入总数，也不污染 `byPermissionMode` / `byAgent` 人工统计）；
  - 真实 `scripts/cockpit/yanshi-collab.cjs` 对接 `FileBoxHostWatcher` 跑通 `agents` / `delegate` / `status` 全子命令、`timingSafeEqual` 恒定时间 `nonce` 校验，以及 `--task-file` 严格限制在工作区/本会话控制目录内（越界返回 `TASK_FILE_FORBIDDEN`）；
  - 审查加固回归：`reassignDelegationAtomic` 遇 `WRITE_LOCKED` 整体回滚保护原记录且改派不额外消耗链额度、已取消子任务禁止 `--continue`、续接复检动态重封顶子工作项权限、`stopChildDelegationWorkItem` 原子停机与 `unclaimDelegationsWakeup` 唤醒失败回滚。
- **`tests/cockpit-delegation-coordinator.test.mjs`（4/4 PASS）**：
  - 单链 `Parent → Readonly Child → 非阻塞唤醒屏障 → --continue 增量复检`、权限封顶、以及 `beforeTree..afterTree` 事后快照检出 `readonly` 越权并写入 `readonlyBreachFiles` 与回传告警；
  - 同轮 3 个 `readonly` 子任务并发屏障（第 1、2 个结束不提前唤醒，第 3 个完成后统一汇总唤醒）、第 4 个并发拦截、文本提问归类 `needs_clarification` 交父 Agent 自治、同目标连续失败 2 次触发 `consecutive_failures` 阻断；
  - 暂停自动续跑 / 恢复续跑、30 分钟长时运行软提醒（只提醒不硬杀）、`429` 额度受限冒泡与一键改派其他引擎、以及模拟核心重启后 `reconcileOnStartup()` 严格幂等唤醒（仅唤醒 1 次）；
  - 审查加固回归：`wakeParentSession` 投递异常自动回退 `delivered_to_parent = 0` 确保重试不丢回调、`--include-context` 在首次委派与改派时均附带 `handoff-briefing.ts` 父会话分层摘要、父会话降权后 `--continue` 自动重封顶子会话权限、跨链暂停一致性，以及右侧工作台手动追问更新最新结论而不误触发父会话自动唤醒。
- **`tests/cockpit-delegation-http.test.mjs`（4/4 PASS）**：
  - OpenAPI 3.1 契约暴露全部 Collaboration / Delegation 请求与响应 Schema（含 `DelegationDetailResponse`、`DelegationActionResponse`、`Error.code` / `Error.activeDelegations`、`stopActiveDelegations` 查询参数，零重复注册）及 8 条路由；
  - `codexTurnSettings` 正确映射 `sandbox: 'read-only'` / `sandboxPolicy: { type: 'readOnly' }` 与 `extraWritableRoots`；
  - `LocalSkillCatalog` 在三引擎（Claude Code / Codex / `agy`）均零污染发现内置 `/collab-verify` 与 `/collab-dual-review` 技能，且在 Codex 下切换显隐严格走 `menu_hide_only`（绝不写入 `~/.codex/config.toml`）；
  - 完整 HTTP 端到端闭环（在 `globalConcurrency = 1`、`project.maxConcurrency = 1`、`agent.maxConcurrency = 1` 极限单槽位 + 冷启动动态填充 `agents` 条件下无死锁跑通）：真实子进程调用 `yanshi-collab` 触发子会话自动调度（子进程环境剥离 `YANSHI_COLLAB_*` 与 `local-bin`）、`GET /cockpit/sessions/:stageId/stream` SSE 首帧快照完整携带 `session.collaboration`、共享 Worktree 在子会话结束后豁免误卸载与误标 `safeDefault`、子会话异常退出自动收敛为 `failed`、直接对子会话调用生命周期/提权/只读改文件接口统一返回 `409`、父会话 `accept` / `archive` / `switch` / `fork-summary` / `escape` / `handoff` / `delete` / `worktree/unload` 在活跃子任务期间返回 `409 ACTIVE_DELEGATIONS` 及 `?stopActiveDelegations=1` 级联放行（取消后子阶段立即置 `stopped` 绝不被延迟认领）。
- **`tests/desktop-delegation-workbench.test.mjs`（5/5 PASS）**：
  - `WorkbenchDelegationTab` 与子任务 Diff Tab 和文件/改动 Tab 共存、去重与切会话隔离；
  - 3 类协作系统通知（`delegation_approval`、`delegation_attention`、`delegation_long_run`）候选生成与去重，等待子任务期间抑制提前 `review` 通知，结构化 `question` 通知正文展示真实问题且系统通知 `extra.delegationId` 直达透视面板；
  - 左侧会话栏分组在子任务待审批/受阻时将父会话顶入「等我」，子任务运行中保持父会话在「运行中」；
  - `delegationWorkbenchHtml` 分槽渲染只读越权告警横幅、失败/429 一键改派按钮、子会话审批卡与直接追问输入框。
- **`tests/desktop-delegation-ui.test.mjs`（2/2 PASS）**：
  - 纯渲染器覆盖单条/无嵌套外框并发分组协作卡、带独立计时节点的 Collaboration Dock Bar、带拒绝说明框的双向冒泡审批卡、侧栏父子折叠条、符合 `DESIGN.md` 零说明文案与末项防误取消的 `⇄ 协作` Popover、409 活跃子任务行内确认条及进程治理 `delegationLongRunRemindMinutes` 设置项；
  - 完整 JSDOM `CockpitApp` 交互流：内嵌卡/侧栏点击直开右侧 `WorkbenchDelegationTab`、子工具 `<details>` 懒加载展开子步骤输出、SSE 增量刷新保持追问 `<input>` 同一 DOM 实例（不打断中文输入法 IME）、`Escape` 键关闭协作气泡与子会话标签页、子任务 Diff 标题 HTML 转义防注入、主区冒泡审批拒绝附原因与结构化 `question` 提交完整 `answers`、Dock Bar 暂停/续额、Popover `PATCH` 保存策略、以及命中 `409 ACTIVE_DELEGATIONS` 后行内确认带 `stopActiveDelegations: true` 重试。

### 1.3 直接受影响与设计约束回归（全部通过）
- `tests/cockpit-account-usage-and-redesign.test.mjs`（4/4 PASS，含 `DESIGN.md` 严格 `4px` 间距栅格校验，已将全部协作样式收敛为严格 `4px` 倍数）
- `tests/cockpit-process-governance.test.mjs`（8/8 PASS，含 `delegationLongRunRemindMinutes: 30` 持久化与进程治理表单提交）
- `tests/session-skills.test.mjs`（10/10 PASS，计入随仓库内置的 2 个只读协作技能 `/collab-verify`、`/collab-dual-review`）
- `tests/cockpit-idle-park.test.mjs`（16/16 PASS，确认 `DelegationCoordinator.stop()` 已正确挂接 `local.dispose()` 与 `server.once('close')`，零关闭后定时器泄漏）
- `tests/cockpit-worktrees.test.mjs`（13/13 PASS，确认共享 worktree 子会话与 Worktree 卸载/复水/清理零回归）
- `tests/cockpit-goal-lifecycle.test.mjs`（5/5 PASS）与 `tests/cockpit-goal-http.test.mjs`（2/2 PASS）
- `tests/cockpit-handoff.test.mjs`、`tests/cockpit-inplace-switch.test.mjs`、`tests/cockpit-engine-status-dom.test.mjs`（全绿）
- **全量仓库回归备注**：`pnpm test`（`tsx --test tests/*.test.mjs`）共运行 1225 个用例，**1217 通过 / 1 跳过**；本次改动引入的 3 处回归（协作 CSS `4px` 栅格、`process-governance` 新增字段断言、`session-skills` 内置协作技能计数）与 1 处后台巡检定时器关闭泄漏已全部定位修复并复验全绿。余下 4 处为基线分支既有历史失败（与本次协作改动无关：`tests/agy-lifecycle.test.mjs:643`、`tests/cockpit-context-usage.test.mjs:351`、`tests/desktop-cockpit-diff-dom.test.mjs:42`、`tests/desktop-cockpit-refresh.test.mjs:23`）。

### 1.4 三引擎真实本机 CLI 隔离探针（改动完成后复跑全绿）
- `node scripts/probes/cockpit/codex-delegation.mjs`（`codex-cli 0.173.0-alpha.4.1`，隔离 `HOME` / `CODEX_HOME` + 本地假模型）：`"passed": true`
  - 实证 `workspace-write` 沙箱下 Loopback HTTP 与 UDS 均遇 `EPERM`，而 **File-Box + `writableRoots` 0 审批畅通**；`sandbox: 'read-only'` + `sandboxPolicy: { type: 'readOnly' }` 在 OS 级阻断写入（`operation not permitted`）；跨重启 `thread/resume` 唤醒父会话与子 `--continue` 上下文均保留。
- `node scripts/probes/cockpit/claude-delegation.mjs`（`Claude Code 2.1.311` + 真实 `agent-os-relay`，隔离 `HOME` + 本地假模型）：`"passed": true`
  - 实证 `--allowedTools "Bash(yanshi-collab *)"` 在 `default` 模式下 **0 审批**执行轻 CLI，同时普通 `Bash` 仍走审批；`--disallowedTools Edit,Write,NotebookEdit` 在请求 `body.tools` 中彻底剥离写工具；跨重启 `--resume` 唤醒父会话与子 `--continue` 均成立。
- `node scripts/probes/cockpit/agy-delegation.mjs`（`agy 1.5.24` ACP，隔离 `HOME` + 本地假模型）：`"passed": true`
  - 实证 `session/request_permission` 命中 `isSafeYanshiCollabCommand` 自动放行且严格拒放注入串联命令；实证 `agy` 当前 `default` / `plan` 模式均不阻止工作区内 `write_file`，故由核心 `beforeTree..afterTree` 事后快照确定性捕获只读越权（零伪承诺）；`session/load` 跨重启唤醒与子 `--continue` 上下文均成立。

### 1.5 真实浏览器多视口亮/暗视觉验收（Headless Chrome）
- 使用生产构建 CSS（`desktop/dist/assets/index-*.css`）与真实 `delegation-ui.ts` / `cockpit.ts` 渲染输出，在 Headless Chrome 实拍检查 **4 组视口与主题**：
  - `1440×900` 浅色与深色（三栏并排：左侧父子收拢导航 + 中央主对话内嵌并发卡 / 双向冒泡审批卡 / Collaboration Dock Bar + 右侧 `WorkbenchDelegationTab` 透视面板）；
  - `1100×800` 浅色（中屏窄栏适配）；
  - `600×800` 浅色（窄窗抽屉回退）。
- **验证结果**：4 组视口均 **0 console errors**、**0 横向溢出（`scrollW === innerW`）**；实拍核验并完成 `DESIGN.md` 全量精修：① 卡片头部名称与模式标签单行截断不折行（`flex-wrap: nowrap`）；② 全部协作间距收敛至严格 `4px` 栅格、圆角统一 `>= 8px`（`var(--radius-sm)` / `var(--radius-max)`）；③ 移除 `.dlg-parallel-group` 嵌套外框、移除 `.collab-popover` 解释说明段落并改用 `var(--popover-shadow)`；④ 底部发送栏 `⇄ 协作 · N` 胶囊保持单行且气泡内禁止取消最后一个勾选的 Agent。

---

## 2. 签名打包 `偃师.app` 真机 HITL 验收清单（待人工核实）

以下 4 项涉及真实三家模型账号与签名后的 macOS 桌面打包环境，需在 `pnpm desktop:build` 产出签名 `偃师.app` 后人工实测并逐项勾选：

- [ ] **场景 1（核心主链路：`agy` → `Codex` 校验 → 修复 → `--continue` 复检）**：新建 `agy`（Gemini）会话，打开底部 `⇄ 协作` 开关并使用 `/collab-verify` 完成一次小功能改动 → 确认 `agy` 自主调用 `yanshi-collab delegate --to codex` 发起只读校验且免弹窗 → 点击主区协作卡 `[在右侧透视 ›]` 在右侧分屏实时观察 Codex 完整校验过程 → Codex 提出意见后自动唤醒 `agy` 修复 → `agy` 调用 `--continue <delegationId>` 续接原 Codex 子会话复检通过并输出最终总结；确认 `agy` / `Codex` 用户配置目录（`~/.gemini`、`~/.codex`）零污染。
- [ ] **场景 2（三引擎对称 + 并发屏障：`Claude Code` → `Codex` + `agy` 双引擎并发）**：在 `Claude Code` 主会话开启 `⇄ 协作` 并使用 `/collab-dual-review` → 观察同轮并行派发 `Codex` + `agy` 两个只读子任务在主区自动成组展示 → 确认先完成的一方不会提前唤醒父会话，待两者全部结束后统一汇总回传 `Claude Code`；核对主区内嵌卡与左侧收拢副行状态同步无误。
- [ ] **场景 3（安全审批双向冒泡、暂停自动续跑与 409 守卫）**：让子任务触发一次工具命令审批，确认：① 父会话立即顶升至左侧「等我」分组并收到 macOS 原生 `UNUserNotificationCenter` 通知；② 主区输入框上方与右侧子会话透视 Tab 同步渲染审批卡，任意一侧批准后双侧即时消失并继续执行；③ 验证 Collaboration Dock Bar「暂停自动续跑 → 恢复续跑」、点击「验收/归档」触发 409 行内确认条及「停止子任务再继续」、以及父会话打断级联停止子任务。
- [ ] **场景 4（核心重启幂等恢复与长时运行提醒）**：在子任务运行期间重启本地核心，确认核心启动对账后自动接回存活子会话或补齐已结束子任务的结果，仅幂等唤醒父会话 **1 次**（不丢不重）；核对进程治理设置中「子任务长时运行提醒（默认 30 分钟）」修改与持久化生效。
