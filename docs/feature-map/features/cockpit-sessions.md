---
id: cockpit-sessions
title: 驾驶舱会话生命周期、流式回放与控制
status: active
group: cockpit
summary: 驾驶舱会话、流式回放、权限、审批、模型与终端接回
keywords: [cockpit, session, stream, sse, replay, permission, model, effort, terminal, escape, accept, archive, relay]
owns:
  - src/task-center/local-executor.ts
  - src/task-center/session.ts
  - src/task-center/session-accept.ts
  - src/task-center/session-replay-cache.ts
  - src/task-center/session-stream.ts
  - src/task-center/session-stream-stall.ts
  - src/task-center/session-followup-queue.ts
  - src/task-center/session-model.ts
  - src/task-center/codex-session.ts
  - src/task-center/codex-live.ts
  - src/task-center/codex-external.ts
  - src/task-center/agy-live.ts
  - src/task-center/live-input.ts
  - src/task-center/permission.ts
  - scripts/cockpit/agent-os-relay
  - desktop/src/cockpit.ts
  - desktop/src/session-sync.ts
  - desktop/src/ui/cockpit.ts
  - desktop/src/ui/followup-dock.ts
  - desktop/src/session-terminal.ts
  - desktop/src/ui/question-card.ts
  - desktop/src/ui/session-approvals.ts
  - desktop/src/ui/session-render-plan.ts
  - desktop/src/ui/session-round-view.ts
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
  - tests/cockpit-session-replay-perf.test.mjs
  - tests/cockpit-session-stream.test.mjs
  - tests/cockpit-stream-stall-recovery.test.mjs
  - tests/cockpit-followup-queue.test.mjs
  - tests/cockpit-round-settlement.test.mjs
  - tests/cockpit-effort.test.mjs
  - tests/cockpit-context-usage.test.mjs
  - tests/codex-cockpit.test.mjs
  - tests/codex-external-sync.test.mjs
  - tests/agy-cockpit.test.mjs
  - tests/agy-lifecycle.test.mjs
  - tests/desktop-cockpit-dom.test.mjs
  - tests/desktop-cockpit-session-stream-dom.test.mjs
  - tests/desktop-cockpit-session-sync-dom.test.mjs
  - tests/desktop-quiet-rendering.test.mjs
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
  - docs/diagnostics/2026-12-30-installed-performance/README.md
  - docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md
  - docs/superpowers/specs/2026-11-20-cockpit-design.md
  - docs/superpowers/specs/2026-11-20-cockpit-verification.md
  - docs/superpowers/specs/2026-12-16-cockpit-mid-turn-steer-and-queue-design.md
---

# 驾驶舱会话生命周期、流式回放与控制

## 1. 功能边界

- **当前提供**：
  - 本机驾驶舱（`executor: local`，`template: 'session'`）全生命周期：新建、引导队列与轮内插队（Follow-Up Dock、`native-steer`/`interrupt-redirect`/`queue-only`）、打断、审批、提问卡、验收、归档与删除。
  - 增量回放与激活会话 SSE 流（`session.patch`/`session.snapshot`/`session.closed` + `asOf` 门控），首屏 10 轮 + 游标翻页。
  - 三档权限（`default`/`auto`/`bypassPermissions`）、会话级模型/强度/档位切换、缓存统计与 `/fork-summary`。
  - 终端交出与外部接管（`elsewhere`）及外部轮次同步接回（含外部占用互斥）。
- **另见**：[引擎/账号池](./cockpit-engines-and-accounts.md)、[项目/Worktree](./cockpit-projects-and-worktrees.md)、[交接协作](./cockpit-handoff-and-collaboration.md)、[目标模式](./cockpit-goal-mode.md)。

## 2. 架构不变量与防漂移红线

1. **巨型 Hub 防膨胀**：`local-executor.ts` 与 `desktop/src/ui/cockpit.ts` 只做薄编排与装配；新域逻辑落独立模块。
2. **权限隔离**：`bypassPermissions` 仅限本机 `executor: local` 可信仓库，无人值守容器严禁跳过权限。
3. **Relay 独立存活**：经 detached `scripts/cockpit/agent-os-relay` + `control/<尝试>/{inbox,receipts}` 原子通信；核心重启不拖垮 CLI。
4. **SSE 容错**：会话流定时器/轮询/订阅回调一律走 `guard`，单流异常只关该流，绝不击穿核心。
5. **模型诚实投影**：ACP 模型只认 `configOptions` 上报（`source: acp`），未报告不猜测；切模记 `stage_task.model` 不计人工介入。
6. **协议隔离**：`questionsOf` 只认 Codex `item/tool/requestUserInput`，判协议前先验引擎来源。
7. **核心资产**：`scripts/cockpit/agent-os-relay` 随 Sidecar 打包。

## 3. 端到端代码导航

- **桌面 UI / Tauri**：`desktop/src/ui/cockpit.ts`（`CockpitApp`、`sessionRoundsHtml`）、`session-render-plan.ts`（主子流分区合帧）、`session-round-view.ts`（主子独立锚定、修补运行轮）、`desktop/src/session-sync.ts`（`SessionSyncTracker`、`asOf` 单调门控、三态加载）、`desktop/src/ui/followup-dock.ts`、`desktop/src/cockpit.ts`（补丁合入、`SessionViewCache`、`promptCacheLines`）、`question-card.ts` 与 `session-approvals.ts`（按尝试隔离审批）及 `desktop/src/session-terminal.ts` + `desktop/src-tauri/src/session_terminal.rs`（`pub fn open`）。
- **API / SSE**：`src/task-center/http.ts`（`/api/v1/cockpit`、`cockpitSessionStreamMatch`、`cockpitSessionSingleMatch`、`/api/v1/cockpit/archived`、`/stages/:id/{input,queue/*,interrupt,accept,permission-mode,model,effort,service-tier,fork-summary,escape}`）。
- **核心编排与协议**：`src/task-center/local-executor.ts`、`session.ts`、`session-replay-cache.ts`（输出/大输入裁剪、rollout 缓存、`SessionReplayCache`、`StageChangeCoalescer`）、`session-stream.ts`、`session-followup-queue.ts`、`session-model.ts`、`permission.ts`、`live-input.ts`、`codex-live.ts`、`codex-session.ts`、`codex-external.ts`、`agy-live.ts`。
- **持久化**：SQLite `work_items` / `stage_tasks` / `interventions` / `session_queued_inputs` / `session_queue_state`（`v71`，`store.ts`）；`control/<尝试>/{inbox,receipts,local.json}` 与 `.log`/`.log.gz`。

## 4. 运行时如何到达

- 启动：`pnpm start:center` + `pnpm desktop:dev` 或安装版。
- 左栏按项目分组，`+` / `⌘N` 新建；`.cockpit-composer` 发送/切模/权限，顶栏验收/归档/交出终端。
- `GET /api/v1/cockpit` 看 `sessionStream`、`asOf`；SSE 推 `session.snapshot`/`session.patch`。[静默流恢复](./interactive-performance.md)

## 5. 如何驱动与验证

- **回归**：`pnpm exec tsx --test` 加上方文件；B1–B4 见 `desktop-quiet-rendering.test.mjs`。
- **隔离真 CLI 探针（不调付费模型，CLI 升级必重跑）**：`claude-local-commands.mjs`（先 `pnpm build`）、`claude-permissions.mjs`、`codex-session.mjs --check-parser`、`agy-fake-smoke.mjs`、`agy-acp-controls.mjs`、`session-models.mjs`。
- **界面**：按[桌面切片](./desktop-shell-and-ux.md)实测 WKWebView 亮暗与 600px 窄窗。

## 6. 活坑记录

- **误报整轮失败** → 工具错误仅在步骤内展示，轮次故障看 `round.error`（`desktop-quiet-rendering.test.mjs`）。
- **父子流错序** → 关透视保留草稿与提交态；子流撤回拦截父流旧卡，按请求时间区分同号新卡（`journey-ahead`）。
- **运行中追加消息** → POST 在途保留乐观气泡，收到排队或同 `clientMessageId` 后移交引导条；斜杠菜单开时 ⌥↩ 换行。
- **续租驱逐缓存、大输出阻塞与旧 GET 覆写新流** → `stage.updatedAt`/`project*` 不进回放键；输出写入即裁剪（运行 128 KiB / 完成头 96 尾 32 KiB，豁免 agy 子回执）并剔除 `imageGeneration` 重复；前端按 `asOf.epoch`+`seq` 门控、首帧后流独占正文，接管须重建基线（`cockpit-session-replay-perf.test.mjs`、`desktop-cockpit-session-sync-dom.test.mjs`）。
- **Claude `AskUserQuestion` 误渲染成 Codex 表单** → `questionsOf` 只认 `method === 'item/tool/requestUserInput'`（`codex-cockpit.test.mjs`）。
- **SSE 流异常拖垮核心 / 长输出卡顿** → 流回调走 `guard`、`codexRolloutPath` stat 不抛；rollout 未落定不封存 `finalReconciled`、缓存有界复用（`cockpit-session-stream.test.mjs`）。
- **Claude `/compact` 误报快照失效** → CLI 输出 `<synthetic>` 不发 `UserPromptSubmit` → 仅非 `<synthetic>` assistant 缺 hook 报错，本地命令不占轮（`claude-local-commands.mjs`）。
- **重启重弹历史审批卡 / 验收竞态误报中断** → 重放跳过已答请求并纳入 `approval_auto`；身份 `unknown` 复核 `processAlive` 并等 2s 最终回执（`cockpit-recovery.test.mjs`）。
- **Codex 桌面端被动接管无感知与对话不同步** → `codex app-server` 不带 `resume <id>` 且无 `handedOffAt` → `codex-external.ts` 查 `thread-writer-locks/<id>.lock` 非 `r` 句柄投影 `elsewhere`（`handoff.source: 'external'`），已结束拥有线程尝试按 `excludeTurnIds` 补读 rollout，SSE 对非 `claimed` 会话低频巡检（`codex-external-sync.test.mjs`）。
- **Codex 终端续接误判占用 / 补读截断** → 测试命令勿带 thread id；补读窗口以首个成功 `acquiredAt` 为界，失败尝试不关窗口（`codex-cockpit.test.mjs`）。
- **agy 只读句柄拦续接 / 额度用尽 / 交出覆盖字段** → `lsof -F pa` 只拦非 `r`；`session/cancel` 记 `logOffset` 且额度/401 即收尾；写 PID 前合并磁盘记录（`agy-cockpit.test.mjs`、`cockpit-round-settlement.test.mjs`）。
- **Claude 追加探针误测 auto 分类器** → 固定 `default` + 临时 Bash allowlist，`auto` 留给 `claude-permissions.mjs`。
- **上游流僵死与 `turn/steer` 误清零** → `session-stream-stall.ts` 仅认实质进展，6 分钟断连重试（`cockpit-stream-stall-recovery.test.mjs`）。
