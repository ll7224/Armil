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
      - delegationDiff
      - ensureCollabBinDir
      - collaborationRoutes
  - file: src/task-center/store.ts
    anchors:
      - createSessionHandoff
      - listChildWorkItems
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

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - **跨会话快照转交**：将稳定轮次 tree 封为私有快照，在新 Agent 独立 worktree 开工（含 Local → Worktree），未送达占位轮连同附件按待处理输入转交。
  - **本会话原地交接**：同 worktree 换 Agent，优先原生续接，不支持时降级 16K `handoff-briefing`，交接前经 `handoff-preflight` 预检能力落差。
  - **自主协作（v1～v3）**：零网络 File-Box CLI（`yanshi-collab.cjs`）与 stdio MCP（`yanshi-collab-mcp.cjs`）委派隐藏子会话（只读并发 3 / 可写互斥 / `--continue` 复检 / 非阻塞唤醒屏障）；过程自主与交付复核正交，三层记账（`delegationId / runNo / attemptNo`）。
  - **全流程弹性闭环（v4）**：默认轻量 `standard`，可选 `lifecycleMode: 'full_cycle'`（`仅本轮 / 持续生效`），贯通「分析论证（跨引擎只读方案质疑 + 机械风险门控）→ 执行落地（单 Worktree 主 Agent 串行推进 `plan-step`）→ 独立验收交付（测试实证 + v3 复核 + `deliver` 本地验证态或本地 `armil/<slug>` 分支，绝不 `git push`）」，经 `POST /api/v1/stages/:id/collaboration/plan-decision` 与 Push Relay 贯通桌面与移动端。
- **明确不管**：不做固定岗位、递归多层委派、默认群聊投票或第 4 栏；v5 自适应路由与协作大脑见 [cockpit-collaboration-brain.md](./cockpit-collaboration-brain.md)；工作台容器归 [cockpit-workbench-and-inputs.md](./cockpit-workbench-and-inputs.md)；引擎底层归 [cockpit-engines-and-accounts.md](./cockpit-engines-and-accounts.md)。

## 2. 架构不变量与防漂移红线

1. **机械深度 = 1 与权限封顶**：子会话绝不注入 `YANSHI_COLLAB_*` 或协作 MCP；子权限 ≤ 父权限。
2. **四大安全红线穿透 `bypassPermissions`**：破坏本地历史、越权目录、敏感凭据、自主 `write` 启动前确认（v4 仅 `allowPlanWriteDelegation` 且绑定已批子任务 ID 时免弹窗，三大破坏/越界/凭据红线永不降级）与循环熔断由 `delegation-safety.ts` 强制拦截。
3. **诚实保护分级（L1/L2/L3）**：Codex 沙箱 / Claude 禁写 L1、ACP 宿主拦截 L2、Pi/OMP 快照审计 L3，故障接力绝不降级保护。
4. **硬授权求交集**：委派与最新硬授权求交集，排除与点名锁定维度优先。
5. **单调唤醒与独立记账**：活跃子任务归零后 SQLite 按 `delivered_to_parent=0` 原子唤醒一次；`auto_delegation` 不计入人工介入北极星。
6. **活跃子任务守卫**：存在活跃子任务时，`accept / archive / escape / switch / handoff / worktree/unload` 返回 `409 ACTIVE_DELEGATIONS`。
7. **16K 摘要预算**：`buildHandoffBriefing` 总长 ≤ 16k，未送达输入不截断。
8. **v4 审批与交付**：所有审批动作必传卡片上的 `chainId` 与 `planVersion`，缺失返回 400，过期返回 409。决定和唤醒批次同事务落库。重提方案重置子任务进度与证据，已交付链不可重开。自动提交仅限当前会话、当前项目的托管隔离 Worktree，不能仅凭 `armil/*` 分支名前缀放行；绝不执行 `git push` 或远端 MR/PR。

## 3. 端到端代码导航

- **桌面 UI**：`session-switch.ts`、`ui/{delegation-ui,collaboration-inspector,collaboration-lifecycle,collaboration-settings,collaboration-defaults-sync}.ts`；经 `desktop/src/ui/cockpit.ts`（`data-collab-control` / `openDelegationTab` / `openCollabTimelineTab`）接线；样式 `.wb-dlg`。
- **API 路由**：`http.ts`（`handoffPreflightMatch`、`stageCollabMatch` 含 `plan-decision`、`stageDelegationsMatch`、`delegationMatch`、`/collaboration/{routes,defaults}`）与 `cockpit-engines-routes.ts`（`/cockpit/collaboration-presets`）。
- **核心编排与 IPC**：`handoff-{briefing,preflight}.ts`、`delegation*.ts`、`collaboration-{defaults,delivery,presets,v3,v4}.ts`、`collab-mcp-server.ts`、`native-subagents.ts`、`yanshi-collab*.cjs`；联动 `local-executor.ts`。
- **持久化**：SQLite `work_items`、`session_delegations`、`session_collaboration_chains`、`session_collaboration_lifecycles`（v73）、`collaboration_presets`、`collaboration_defaults`。

## 4. 运行时如何到达

- **入口**：输入框左侧 `(头像) <Agent> │ ⇄ 交接`；点 `⇄ 协作` 弹 `data-collab-control` 配自主协作、全流程闭环与交付复核；高风险方案在主区审批并同步「等我」/ Push Relay；右侧工作台打开协作链路与方案进度。

## 5. 如何驱动与验证

```bash
npx tsx --test tests/cockpit-{handoff,inplace-switch,multi-agent-collab-handoff}.test.mjs tests/handoff-briefing.test.mjs tests/cockpit-{delegation,collaboration}-*.test.mjs tests/desktop-delegation-*.test.mjs tests/desktop-collaboration-v4-dom.test.mjs
```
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
