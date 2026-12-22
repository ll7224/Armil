---
id: cockpit-sessions
title: 驾驶舱会话生命周期、流式回放与控制
status: active
group: cockpit
summary: 管理本机驾驶舱会话的新建、流式回放、三档权限、模型/强度切换、本地命令、验收归档与终端交出接回
keywords: [cockpit, session, stream, sse, replay, permission, model, effort, terminal, escape, accept, archive, relay]
owns:
  - src/task-center/local-executor.ts
  - src/task-center/session.ts
  - src/task-center/session-stream.ts
  - src/task-center/session-stream-stall.ts
  - src/task-center/session-followup-queue.ts
  - src/task-center/session-model.ts
  - src/task-center/codex-session.ts
  - src/task-center/codex-live.ts
  - src/task-center/agy-live.ts
  - src/task-center/live-input.ts
  - src/task-center/permission.ts
  - scripts/cockpit/agent-os-relay
  - desktop/src/cockpit.ts
  - desktop/src/ui/cockpit.ts
  - desktop/src/ui/followup-dock.ts
  - desktop/src/session-terminal.ts
  - desktop/src/ui/question-card.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - /api/v1/cockpit
      - cockpitSessionStreamMatch
      - cockpitSessionSingleMatch
      - /api/v1/cockpit/archived
  - file: src/task-center/store.ts
    anchors:
      - listSessionWorkItems
      - recordPermissionModeChange
      - recordModelChange
      - recordSessionIntervention
  - file: desktop/src-tauri/src/session_terminal.rs
    anchors:
      - pub fn open
tests:
  - tests/cockpit.test.mjs
  - tests/cockpit-recovery.test.mjs
  - tests/cockpit-session-stream.test.mjs
  - tests/cockpit-stream-stall-recovery.test.mjs
  - tests/cockpit-followup-queue.test.mjs
  - tests/cockpit-round-settlement.test.mjs
  - tests/cockpit-effort.test.mjs
  - tests/cockpit-context-usage.test.mjs
  - tests/codex-cockpit.test.mjs
  - tests/agy-cockpit.test.mjs
  - tests/agy-lifecycle.test.mjs
  - tests/desktop-cockpit-dom.test.mjs
  - tests/desktop-cockpit-session-stream-dom.test.mjs
  - tests/desktop-cockpit-followup-dock-dom.test.mjs
probes:
  - scripts/probes/cockpit/claude-session.ts
  - scripts/probes/cockpit/claude-local-commands.mjs
  - scripts/probes/cockpit/claude-permissions.mjs
  - scripts/probes/cockpit/codex-session.mjs
  - scripts/probes/cockpit/agy-fake-smoke.mjs
  - scripts/probes/cockpit/agy-acp-controls.mjs
  - scripts/probes/cockpit/session-models.mjs
specs:
  - docs/superpowers/specs/2026-11-20-cockpit-design.md
  - docs/superpowers/specs/2026-11-20-cockpit-verification.md
  - docs/superpowers/specs/2026-12-16-cockpit-mid-turn-steer-and-queue-design.md
---

# 驾驶舱会话生命周期、流式回放与控制

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 本机驾驶舱（`executor: local`，`template: 'session'`）会话全生命周期：新建、运行中引导队列与轮内插队（`MF-01`～`MF-02`：输入框上方 Follow-Up Dock、三层多 Agent 能力分层 `native-steer`/`interrupt-redirect`/`queue-only`、时间线原地插入）、打断、工具审批、结构化提问卡片、验收、归档与删除。
  - 增量回放与激活会话专属 SSE 流（`session.patch` / `session.snapshot` / `session.closed`），首屏 10 轮 + 游标向前翻页。
  - 三档统一权限（`default` / `auto` / `bypassPermissions`）、会话级模型/推理强度/服务档位切换、提示缓存统计与 `/fork-summary` 带摘要新开。
  - 本机原生终端交出（`elsewhere`）与终端轮次补读接回，含外部进程占用互斥保护。
- **明确不管（Non-goals）**：多引擎注册与账号池归 [cockpit-engines-and-accounts.md](./cockpit-engines-and-accounts.md)；项目/Worktree 归 [cockpit-projects-and-worktrees.md](./cockpit-projects-and-worktrees.md)；交接协作归 [cockpit-handoff-and-collaboration.md](./cockpit-handoff-and-collaboration.md)；目标模式归 [cockpit-goal-mode.md](./cockpit-goal-mode.md)。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **巨型 Hub 防膨胀**：`src/task-center/local-executor.ts`（10k+ 行）与 `desktop/src/ui/cockpit.ts`（18k+ 行）只做薄编排与装配；新域逻辑必须抽到独立模块。
2. **权限隔离**：`bypassPermissions` 仅限本机 `executor: local` 可信仓库，无人值守容器严禁跳过权限。
3. **Relay 独立存活**：所有本机引擎经 detached `scripts/cockpit/agent-os-relay` + `control/<尝试>/{inbox,receipts}` 原子通信；核心重启不拖垮 CLI。
4. **SSE 容错**：`http.ts` 会话流定时器/轮询/订阅回调一律走 `guard`，单流异常只关该流，绝不击穿核心进程。
5. **模型诚实投影**：ACP 会话模型只认 `configOptions` 上报（`source: acp`），未报告时不猜测；切模记 `stage_task.model` 不计入人工介入。
6. **协议隔离**：`questionsOf` 只认 Codex `item/tool/requestUserInput`，按字段形状判断协议前先验引擎来源。
7. **运行时核心资产**：`scripts/cockpit/agent-os-relay` 为本域核心运行时并随 Sidecar 一起打包。

## 3. 端到端代码导航（Code Map）

- **桌面 UI / Tauri**：`desktop/src/ui/cockpit.ts`（`CockpitApp`、`sessionRoundsHtml`）、`desktop/src/ui/followup-dock.ts`（输入框上方引导队列条）、`desktop/src/cockpit.ts`（补丁合入、`SessionViewCache` LRU、`promptCacheLines`）、`desktop/src/ui/question-card.ts`、`desktop/src/session-terminal.ts` + `desktop/src-tauri/src/session_terminal.rs`（`pub fn open`）。
- **API / SSE 路由**：`src/task-center/http.ts`（`/api/v1/cockpit`、`cockpitSessionStreamMatch`、`cockpitSessionSingleMatch`、`/api/v1/cockpit/archived`、`/stages/:id/{input,queue/*,interrupt,accept,permission-mode,model,effort,service-tier,fork-summary,escape}`）。
- **核心编排与协议**：`src/task-center/local-executor.ts`、`session.ts`、`session-stream.ts`、`session-followup-queue.ts`、`session-model.ts`、`permission.ts`、`live-input.ts`、`codex-live.ts`、`codex-session.ts`、`agy-live.ts`。
- **持久化**：SQLite `work_items` / `stage_tasks` / `interventions` / `session_queued_inputs` / `session_queue_state`（`v71`，`store.ts` / `session-followup-queue.ts`）；`control/<尝试>/{inbox,receipts,local.json}` 与 `.log`/`.log.gz`。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：`pnpm start:center` 启动本机核心 + `pnpm desktop:dev` 或打开已安装桌面 App。
- **用户入口**：桌面默认即驾驶舱；左栏按项目分组，点 `+` 或 `⌘N` 新建会话；会话内用 `.cockpit-composer` 发送、切模型/权限，顶栏验收/归档/交出终端。
- **观察点**：`GET /api/v1/cockpit` 含 `sessionStream: true`；激活会话后 Network 面板保持 `text/event-stream` 推送 `session.patch`。

## 5. 如何驱动与验证（How to Drive & Verify）

- **核心与桌面单测**：
  ```bash
  npx tsx --test tests/cockpit.test.mjs tests/cockpit-recovery.test.mjs tests/cockpit-session-stream.test.mjs tests/cockpit-round-settlement.test.mjs tests/codex-cockpit.test.mjs tests/agy-cockpit.test.mjs tests/desktop-cockpit-dom.test.mjs tests/desktop-cockpit-session-stream-dom.test.mjs
  ```
- **隔离真 CLI 探针（不调真实付费模型，CLI 升级必重跑）**：`claude-local-commands.mjs`（先 `pnpm build`）、`claude-permissions.mjs`、`codex-session.mjs --check-parser`、`agy-fake-smoke.mjs`、`agy-acp-controls.mjs`、`session-models.mjs`。
- **界面验收**：涉及排版/按钮/审批卡须按 [desktop-shell-and-ux.md](./desktop-shell-and-ux.md) 在真实浏览器或 WKWebView 测亮暗模式与 600px 窄窗。

## 6. 活坑记录

- **运行中追加消息** → POST 在途保留乐观气泡，收到排队确认或 SSE 同一 `clientMessageId` 后移交引导条。斜杠菜单打开时 ⌥↩ 只换行。（Gotchas）

- **Claude `AskUserQuestion` 误渲染成 Codex 表单** → 均含 `input.questions` → `questionsOf` 只认 `method === 'item/tool/requestUserInput'`（`tests/codex-cockpit.test.mjs`）。
- **SSE 流偶发异常拖垮核心 / 长输出卡顿** → 流回调须走 `guard`、`codexRolloutPath` stat 不抛出；补丁走增量、已结束尝试只做一次 `finalReconciled`、rollout 遍历缓存 10s（`tests/cockpit-session-stream.test.mjs`）。
- **Claude 本地命令（`/compact` 等）误报快照失效** → 真实 CLI 输出 `<synthetic>` 不发 `UserPromptSubmit` → 仅对非 `<synthetic>` assistant 缺 hook 报错，本地命令不记快照不占轮（`claude-local-commands.mjs`）。
- **核心重启后全量放开重弹历史审批卡** → 重放跳过已回答请求，`approvals()` 纳入 `approval_auto`（`tests/cockpit-recovery.test.mjs`）。
- **验收后退出竞态误报中断** → 身份 `unknown` 复核 `processAlive` 并最多等 2s 最终回执，仅 `acceptedAt + exitedAt + exitCode 0` 回填完成（`tests/cockpit-recovery.test.mjs`）。
- **Codex 终端续接误判占用 / 补读截断** → 测试命令本身勿带 thread id；补读窗口以首个成功抢占 `acquiredAt` 为界，失败尝试不关窗口（`tests/codex-cockpit.test.mjs`）。
- **agy 只读句柄拦续接 / 额度用尽停不下 / 交出覆盖字段** → `lsof -F pa` 只拦非 `r` 写入方（`-wal`/`-shm` 仍拦）；`session/cancel` 记 `logOffset` 且额度/401 告警即刻收尾；写 PID 前先合并磁盘最新记录（`tests/agy-cockpit.test.mjs`、`tests/cockpit-round-settlement.test.mjs`）。
- **Claude 追加探针误测 auto 分类器** → 假模型无法充当分类器 → 追加探针固定 `default` + 临时 Bash allowlist，`auto` 留给 `claude-permissions.mjs`。
- **上游流静默僵死与 `turn/steer` 误清零** → 网关热更新或上游 `custom_tool_call` 中途卡死时不关闭连接；`session-stream-stall.ts` 仅认实质进展事件、排除 `turn/steer` 回执与本机长命令/待审批，默认 6 分钟自动断开僵死连接并重连重试（子会话经 `network` 故障接力重试，主会话零副作用自动重连 1 次防死循环，`tests/cockpit-stream-stall-recovery.test.mjs`）。
