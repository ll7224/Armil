---
id: cockpit-handoff-and-collaboration
title: 跨会话转交、本会话交接与自主协作（v1/v2/v3/v4）
status: active
group: cockpit
summary: 快照分叉转交、本会话原地接力与能力落差预检、File-Box/MCP 主从子会话协作编排、过程/交付正交策略、v4 全流程弹性闭环与四大安全红线
keywords: [handoff, switch, briefing, preflight, delegation, collaboration, file-box, mcp, safety, redline, approval, dual-review, full-cycle, lifecycle, plan-gate]
owns:
  - src/task-center/handoff-briefing.ts
  - src/task-center/handoff-preflight.ts
  - src/task-center/delegation.ts
  - src/task-center/delegation-ipc.ts
  - src/task-center/delegation-briefing.ts
  - src/task-center/delegation-coordinator.ts
  - src/task-center/delegation-outcome.ts
  - src/task-center/delegation-runtime.ts
  - src/task-center/delegation-safety.ts
  - src/task-center/delegation-permissions.ts
  - src/task-center/delegation-approvals.ts
  - src/task-center/collaboration-defaults.ts
  - src/task-center/collaboration-delivery.ts
  - src/task-center/collaboration-presets.ts
  - src/task-center/collaboration-v3.ts
  - src/task-center/collaboration-v4.ts
  - src/task-center/collab-mcp-server.ts
  - src/task-center/native-subagents.ts
  - scripts/cockpit/yanshi-collab.cjs
  - scripts/cockpit/yanshi-collab-mcp.cjs
  - desktop/src/session-switch.ts
  - desktop/src/ui/delegation-ui.ts
  - desktop/src/ui/collaboration-inspector.ts
  - desktop/src/ui/collaboration-lifecycle.ts
  - desktop/src/ui/collaboration-settings.ts
  - desktop/src/ui/collaboration-defaults-sync.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - handoffPreflightMatch
      - stageCollabMatch
      - stageDelegationsMatch
      - delegationMatch
      - /api/v1/collaboration/routes
      - /api/v1/collaboration/defaults
  - file: src/task-center/cockpit-engines-routes.ts
    anchors:
      - /api/v1/cockpit/collaboration-presets
  - file: src/task-center/local-executor.ts
    anchors:
      - requestSwitch
      - prepareSessionHandoff
      - setDelegationHooks
      - syncChildPermissionMode
      - delegationDiff
      - ensureCollabBinDir
      - collaborationRoutes
  - file: src/task-center/store.ts
    anchors:
      - createSessionHandoff
      - listChildWorkItems
      - gateDelegationStart
  - file: src/task-center/db.ts
    anchors:
      - session_delegations
      - collaboration_presets
      - collaboration_defaults
      - session_collaboration_lifecycles
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-collab-control
      - openDelegationTab
      - openCollabTimelineTab
  - file: desktop/src/cockpit.css
    anchors:
      - .wb-dlg
tests:
  - tests/cockpit-handoff.test.mjs
  - tests/cockpit-inplace-switch.test.mjs
  - tests/handoff-briefing.test.mjs
  - tests/cockpit-delegation-store.test.mjs
  - tests/cockpit-delegation-coordinator.test.mjs
  - tests/cockpit-delegation-http.test.mjs
  - tests/cockpit-delegation-safety.test.mjs
  - tests/cockpit-delegation-approvals.test.mjs
  - tests/codex-cockpit.test.mjs
  - tests/cockpit-delegation-reliability.test.mjs
  - tests/cockpit-delegation-write-gate.test.mjs
  - tests/cockpit-collaboration-v2-briefing.test.mjs
  - tests/cockpit-collaboration-v2-scope.test.mjs
  - tests/cockpit-collaboration-v3.test.mjs
  - tests/cockpit-collaboration-v4.test.mjs
  - tests/cockpit-collaboration-defaults.test.mjs
  - tests/cockpit-multi-agent-collab-handoff.test.mjs
  - tests/desktop-delegation-ui.test.mjs
  - tests/desktop-delegation-workbench.test.mjs
  - tests/desktop-collaboration-v4-dom.test.mjs
probes:
  - scripts/probes/cockpit/codex-delegation.mjs
  - scripts/probes/cockpit/claude-delegation.mjs
  - scripts/probes/cockpit/agy-delegation.mjs
specs:
  - docs/superpowers/specs/2026-12-04-cockpit-agent-delegation-design.md
  - docs/superpowers/specs/2026-12-08-cockpit-collaboration-v2-design.md
  - docs/superpowers/specs/2026-12-13-cockpit-collaboration-v3-design.md
  - docs/superpowers/specs/2026-12-21-cockpit-collaboration-v4-design.md
---

# 跨会话转交、本会话交接与自主协作（v1～v4）

## 1. 功能边界

- **当前提供**：
  - **跨会话转交**：封私有快照在新 worktree 开工（含 Local → Worktree），连未送达轮与附件。
  - **本会话交接**：同 worktree 换 Agent，优先原生续接，降级 16K `handoff-briefing`，先经 `handoff-preflight`。
  - **自主协作（v1～v3）**：File-Box CLI（`yanshi-collab.cjs`）与 stdio MCP（`yanshi-collab-mcp.cjs`）派发子会话（只读并发 3 / 可写互斥 / `--continue` / 非阻塞唤醒）；过程与交付正交，三层记账。
  - **全流程（v4）**：默认 `standard`，`full_cycle` 支持单轮或持续；质疑+门控 → 串行 `plan-step` → 验收 `deliver`，共用 `plan-decision` 与 Push Relay。
- **明确不管**：不做固定岗位、递归委派、群聊投票或第 4 栏；v5 见 [cockpit-collaboration-brain.md](./cockpit-collaboration-brain.md)，工作台归 [cockpit-workbench-and-inputs.md](./cockpit-workbench-and-inputs.md)，引擎归 [cockpit-engines-and-accounts.md](./cockpit-engines-and-accounts.md)。

## 2. 架构不变量与防漂移红线

1. **深度 = 1**：子会话不注入 `YANSHI_COLLAB_*` 或协作 MCP，权限跟随主会话实时切档。
2. **全量放开**：标准流程普通写免启动确认；全流程须开 `allowPlanWriteDelegation` 并绑定已批子任务，复用限同链同版同范围。显式预确认、接管、只读、破坏/越界/凭据红线与循环熔断仍生效。
3. **诚实保护分级（L1/L2/L3）**：Codex 沙箱 / Claude 禁写 L1、ACP 拦截 L2、Pi/OMP 审计 L3，接力不降级。
4. **硬授权求交集**：委派与硬授权求交集，排除与点名锁定优先。
5. **单调唤醒与独立记账**：活跃子任务归零后 SQLite 按 `delivered_to_parent=0` 原子唤醒一次；`auto_delegation` 不计人工介入。
6. **活跃子任务守卫**：存在活跃子任务时 `accept/archive/escape/switch/handoff/worktree/unload` 返 `409 ACTIVE_DELEGATIONS`。
7. **16K 预算**：`buildHandoffBriefing` ≤ 16k，未送达输入不截断。
8. **v4 审批与交付**：审批必传 `chainId`+`planVersion`（缺 400 / 过期 409），决定与唤醒同事务。换版重置进度，交付后不可重开。自动提交仅限托管隔离 Worktree，不可仅凭 `armil/*` 前缀放行，绝不 `git push`。

## 3. 端到端代码导航

- **桌面**：`session-switch.ts`、`ui/{delegation-ui,collaboration-*}.ts` → `cockpit.ts` 的 `data-collab-control`、`openDelegationTab`、`openCollabTimelineTab`；样式 `.wb-dlg`。
- **API 路由**：`http.ts`（`handoffPreflightMatch`、`stageCollabMatch` 含 `plan-decision`、`stageDelegationsMatch`、`delegationMatch`、`/collaboration/{routes,defaults}`）与 `cockpit-engines-routes.ts`（`/cockpit/collaboration-presets`）。
- **编排**：`handoff-*.ts`、`delegation-*.ts`、`collaboration-*.ts`、`collab-mcp-server.ts`、`native-subagents.ts`、`yanshi-collab*.cjs`。
- **权限**：`delegation-permissions.ts` 管启动与复用；`delegation-approvals.ts` 管即时、切档与重放（含 `agy` `armil-collab` MCP 冲突校验与 `allow_once` 强检）；`delegation-safety.ts` 守四大红线（多行 Heredoc、同命令 `mktemp`/全量 `/tmp` 验证区、shell/`rtk`/`git` 解包，全量放行 `$HOME` 非隐藏纯只读）。全量方向题跳过，方案限文件时 Shell 写目标不明须确认。
- **持久化**：SQLite `work_items`、`session_delegations`、`session_collaboration_chains`、`session_collaboration_lifecycles`（v73）、`collaboration_presets`、`collaboration_defaults`。

## 4. 运行时如何到达

- **入口**：输入框左侧 `(头像) <Agent> │ ⇄ 交接`；点 `⇄ 协作` 弹 `data-collab-control` 配自主协作、全流程闭环与复核；高风险方案在主区审批并同步「等我」/ Push Relay；工作台看链路与进度。

## 5. 如何驱动与验证

```bash
pnpm exec tsx --test tests/codex-cockpit.test.mjs tests/cockpit-{handoff,inplace-switch,multi-agent-collab-handoff}.test.mjs tests/handoff-briefing.test.mjs tests/cockpit-{delegation,collaboration}-*.test.mjs tests/desktop-delegation-*.test.mjs tests/desktop-collaboration-v4-dom.test.mjs
```
- `cockpit-delegation-http`：全量派写、提问回传与切档。
- **三引擎隔离探针**：`scripts/probes/cockpit/{codex,claude,agy}-delegation.mjs`。

## 6. 活坑记录

- **`git rebase` 游离 HEAD** → 登记与停进程前校验 rebase/merge 等态；无 `local.json` 的失败尝试回退上一有效尝试。
- **只读 `HTTP 403` 误伤健康账号** → 结构化故障驱动接力，确认无副作用且旧尝试已停再换候选。
- **Codex 沙箱禁 Loopback/UDS** → 保持零网络 File-Box IPC + `writableRoots`。
- **推理强度乱序 / 非 Codex `reportedEffort` 死锁** → 按 `normalizeEffortLevels` 排序，`reviewEvidence` 缺省回退 `requestedEffort`。
- **默认策略并发与单轮污染** → `collaboration-defaults-sync.ts` 串行队列护 `gen`；单轮复核与单轮 `full_cycle` 永不写入长期默认。
- **回执改措辞卡交付 / 熔断放行** → 回执返 `unresolved` 原文与 `deliveryGapDelegationIds`；熔断按操作键放行一次并唤醒。
- **连败 / 限额悬停与 `waive`** → 仅按当前链算阻塞并跳 `waived`，`waive` 同步置 `delivered_to_parent=1`；`POST /collaboration/dismiss` 禁跳安全红线。
- **流静默与取消丢用量** → Codex L1 零 diff 认 `effectsClear=true`；取消保留 token 用量，透视页 ≥90s 显静默提示。
- **旧链 `hold` 跨链阻断新链回传** → `maybeWakeParent` 按 `chainId` 隔离 `hold`/活跃/连败阻塞，并先补投已持久化待投递批次（含 `decidePlan` 唤醒）。
- **子会话纯用量/耗时指标写 `events` 放大轮询** → 同事务红线受控例外：`onChildExecution` 仅当模型/强度/身份/状态均未变且为纯用量或耗时刷新时传 `emitWorkItemEvent: false`，仍 `notifyParentChanged` 推父 SSE（`tests/cockpit-session-replay-perf.test.mjs`）。
