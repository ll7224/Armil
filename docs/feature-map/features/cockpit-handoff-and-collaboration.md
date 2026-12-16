---
id: cockpit-handoff-and-collaboration
title: 跨会话转交、本会话交接与自主协作（v1/v2/v3）
status: active
group: cockpit
summary: 快照分叉转交、本会话原地接力与能力落差预检、File-Box/MCP 主从子会话协作编排、过程/交付正交策略与四大安全红线
keywords: [handoff, switch, briefing, preflight, delegation, collaboration, file-box, mcp, safety, redline, approval, dual-review]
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
  - src/task-center/collab-mcp-server.ts
  - src/task-center/native-subagents.ts
  - scripts/cockpit/yanshi-collab.cjs
  - scripts/cockpit/yanshi-collab-mcp.cjs
  - desktop/src/session-switch.ts
  - desktop/src/ui/delegation-ui.ts
  - desktop/src/ui/collaboration-inspector.ts
  - desktop/src/ui/collaboration-settings.ts
  - desktop/src/ui/collaboration-defaults-sync.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - handoffPreflightMatch
      - stageCollabMatch
      - stageDelegationsMatch
      - delegationMatch
      - /api/v1/cockpit/collaboration-presets
      - /api/v1/collaboration/routes
      - /api/v1/collaboration/defaults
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
  - tests/cockpit-collaboration-defaults.test.mjs
  - tests/cockpit-multi-agent-collab-handoff.test.mjs
  - tests/desktop-delegation-ui.test.mjs
  - tests/desktop-delegation-workbench.test.mjs
probes:
  - scripts/probes/cockpit/codex-delegation.mjs
  - scripts/probes/cockpit/claude-delegation.mjs
  - scripts/probes/cockpit/agy-delegation.mjs
specs:
  - docs/superpowers/specs/2026-12-04-cockpit-agent-delegation-design.md
  - docs/superpowers/specs/2026-12-08-cockpit-collaboration-v2-design.md
  - docs/superpowers/specs/2026-12-13-cockpit-collaboration-v3-design.md
---

# 跨会话转交、本会话交接与自主协作（v1/v2/v3）

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - **跨会话快照转交**：将稳定轮次完整 tree 封为私有快照提交，在新 Agent 的独立 worktree 开工（含 Local → Worktree 转出），附对话流、结论与附件。
  - **本会话原地交接**：同 worktree 换 Agent，优先原生续接，不支持时无缝降级 16K 分层 `handoff-briefing`，交接前做能力落差透明预检（`handoff-preflight`）。
  - **自主协作（v1/v2/v3）**：父会话经零网络 File-Box CLI（`yanshi-collab.cjs`）或本机 stdio MCP（`yanshi-collab-mcp.cjs`）委派隐藏子会话（只读并发 3 / 可写互斥 / `--continue` 复检 / 非阻塞唤醒屏障）。
  - **过程与交付正交（v3）**：独立控制「自主协作」与「交付复核（自主判断 / 指定复核 / 双引擎复核）」，按任务 `delegationId` / 工作轮 `runNo` / 执行尝试 `attemptNo` 三层记账，右侧工作台并排透视。
- **明确不管（Non-goals）**：不做固定岗位、递归多层委派、默认群聊投票或第 4 栏；工作台容器归 [cockpit-workbench-and-inputs.md](./cockpit-workbench-and-inputs.md)；引擎底层归 [cockpit-engines-and-accounts.md](./cockpit-engines-and-accounts.md)。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **机械深度 = 1 与权限封顶**：子会话绝不注入 `YANSHI_COLLAB_*` 环境或协作 MCP，严禁递归；子权限 ≤ 父权限。
2. **四大安全红线穿透 `bypassPermissions`**：破坏本地文件历史、权限/目录越权、敏感凭据隐私、自主 `write` 启动前确认及同链循环熔断（`loop_detected`）在 `delegation-safety.ts` 强制挂起冒泡审批；子会话不下发引擎原生 bypass 参数。
3. **诚实保护分级（L1/L2/L3）**：Codex OS 沙箱/Claude 禁写为 L1、ACP 宿主拦截为 L2、Pi/OMP 快照审计为 L3，不可把事后快照伪装成系统隔离或借故障接力降级保护。
4. **硬授权求交集**：每次委派启动必须与最新硬授权求交集，用户明确排除或点名锁定维度永远优先。
5. **单调唤醒与独立记账**：父轮结束且活跃子任务全入终态后，SQLite 事务按 `delivered_to_parent=0` 原子唤醒一次；`auto_delegation` 单列，**不计入**人工介入北极星。
6. **活跃子任务守卫**：存在活跃子任务时，`accept / archive / escape / switch / handoff / worktree/unload` 返回 `409 ACTIVE_DELEGATIONS`（`?stopActiveDelegations=1` 才级联停止）。
7. **16K 摘要预算**：`buildHandoffBriefing` 总长 ≤ 16k，未送达输入永不参与截断。

## 3. 端到端代码导航（Code Map）

- **桌面 UI**：`desktop/src/session-switch.ts`、`desktop/src/ui/delegation-ui.ts`、`collaboration-inspector.ts`、`collaboration-settings.ts`、`collaboration-defaults-sync.ts`；在 `desktop/src/ui/cockpit.ts` 经 `data-collab-control` / `openDelegationTab` / `openCollabTimelineTab` 接线；样式 `.wb-dlg`。
- **API 路由**：`src/task-center/http.ts`（`/stages/:id/{handoff,switch}`、`handoffPreflightMatch`、`stageCollabMatch`、`stageDelegationsMatch`、`delegationMatch`、`/api/v1/cockpit/collaboration-presets`、`/api/v1/collaboration/routes`、`/api/v1/collaboration/defaults`）。
- **核心编排与 IPC**：`handoff-briefing.ts`、`handoff-preflight.ts`、`delegation*.ts`、`collaboration-{defaults,delivery,presets,v3}.ts`、`collab-mcp-server.ts`、`native-subagents.ts`、`scripts/cockpit/yanshi-collab*.cjs`；联动 `local-executor.ts`（`requestSwitch / prepareSessionHandoff / setDelegationHooks / delegationDiff / ensureCollabBinDir`）。
- **持久化**：SQLite `work_items`（`collaboration_json / parent_work_item_id / session_source`）、`session_delegations`、`session_collaboration_chains`、`collaboration_presets`、`collaboration_defaults`。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：本机核心 + 桌面端，至少启用 1 个支持协作的本机引擎。
- **用户入口**：输入框左侧 `(头像) <Agent> │ ⇄ 交接` 选原地交接或快照转交；点 `⇄ 协作` 弹 `data-collab-control` 配过程开关、交付复核（默认仅本轮）与专家范围，或输入 `/collab-verify` / `/collab-dual-review`；点主区协作卡在右侧工作台打开透视 Tab。
- **观察点**：`GET /api/v1/collaboration/routes` 返回路线；冒泡审批卡双侧同步呈现、任一侧处理后双侧消失。

## 5. 如何驱动与验证（How to Drive & Verify）

- **交接与协作单测**：
  ```bash
  npx tsx --test tests/cockpit-handoff.test.mjs tests/cockpit-inplace-switch.test.mjs tests/handoff-briefing.test.mjs tests/cockpit-delegation-store.test.mjs tests/cockpit-delegation-coordinator.test.mjs tests/cockpit-delegation-http.test.mjs tests/cockpit-delegation-safety.test.mjs tests/cockpit-delegation-write-gate.test.mjs tests/cockpit-collaboration-v3.test.mjs tests/cockpit-collaboration-defaults.test.mjs tests/desktop-delegation-ui.test.mjs tests/desktop-delegation-workbench.test.mjs
  ```
- **三引擎协作隔离探针（CLI 升级必重跑）**：`scripts/probes/cockpit/{codex,claude,agy}-delegation.mjs`。

## 6. 活坑记录（Gotchas）

- **`git rebase` 游离 HEAD 原地交接断链** → 登记与轮末停进程前校验 rebase/merge/cherry-pick/revert/bisect（登记 409、轮末写 `pendingSwitch.blocked`）；无 `local.json` 的失败尝试回退上一有效尝试（`cockpit-inplace-switch.test.mjs`）。
- **只读子任务 `HTTP 403` 误伤健康账号** → 由结构化故障事实驱动健康态与接力，确认无副作用且旧尝试已停再换候选，失败尝试留原卡（`cockpit-collaboration-v3.test.mjs`）。
- **Codex `workspace-write` 下 Loopback/UDS 均 `EPERM`** → 保持零网络 File-Box IPC + `writableRoots` 放行，切勿改为本机监听端口回调（`codex-delegation.mjs`）。
- **多档推理强度乱序与非 Codex `reportedEffort` 死锁** → `collaborationRoutes` 按 `normalizeEffortLevels` 排序、标 `defaultEffort` 并过滤 `hiddenModels`；UI 经 `groupRoutes()` 收口展开卡尺；`reviewEvidence` 对非 Codex 缺省 `reportedEffort` 回退核验 `requestedEffort`。
- **默认策略并发、迟到 GET 与能力降级** → `collaboration-defaults-sync.ts` 串行队列保存并维护 `gen`/`resetEpoch`：迟到 GET 仅更新项目覆盖、不污染已确认全局默认；默认保存失败或能力降级中止未编辑提交；单轮复核与嵌套 `returnAfterTurn` 永不升级为 `session`（`cockpit-collaboration-defaults.test.mjs`、`desktop-delegation-ui.test.mjs`）。
