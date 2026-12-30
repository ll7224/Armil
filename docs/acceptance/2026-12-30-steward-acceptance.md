# 管家 ST-08 验收记录（授权内自主验收，结论和操作者都是真的）

日期：2026-12-30 · 范围：共享 `session-accept.ts` 领域服务、SQLite v84 项目代验授权与不可变验收账本、成果与证据保全、活跃/休眠会话全链路闭环、自动动作独立计数、桌面 5 列范围弹窗与只读保全回查。

## 关键设计与红队质疑落地

- **共享验收领域服务**（`src/task-center/session-accept.ts`）：抽离 `http.ts` `POST /api/v1/stages/:id/accept`，固定锁序 `withStageInputLock(stageId)` 外层 → `runExclusiveSessionAction(workItemId)` 内层；普通人类调用语义（`attempt`、`ACTIVE_DELEGATIONS`、`STOP_UNCONFIRMED`、`userFirst`、`interventions`、`202`）100% 保持不变；管家路径硬禁 `allowStopActiveDelegations`、不调 `userFirst`、不写 `interventions`，并在锁内同步执行 `beforeCommit` 终检。
- **SQLite v84 迁移与分代撤权**（`src/task-center/db.ts`、`src/task-center/steward/settings.ts`）：`steward_accept_access(generation AUTOINCREMENT, project_id UNIQUE)` 与 `steward_acceptances`（含 `read_generation`/`manage_generation`/`accept_generation`、部分唯一索引 `(work_item_id, stage_id, attempt)`、`request_id` 唯一索引与 `preserved_summary_json`）；撤权或停用级联取消 `pending` 动作并彻底隐藏历史记录，重授不复活。
- **状态诚实与崩溃闭环**（`src/task-center/local-executor.ts`、`src/task-center/store.ts`、`src/task-center/steward/acceptance.ts`）：
  - `LocalRecord` 原子落盘 `acceptedBy` 与 `acceptedActionKey`；`UserPriority` 排除 `acceptedAt` 避免误暂停托管；`follow()`/`inspectInterrupted()` 对重启前已写 `acceptedAt` 但未关 `inbox` 的会话补发 `close()` 防 400ms 挂死。
  - 活跃会话 `202` 仅落 `outcome = 'accepted'`（`autoAccepted = 0`, `acceptingInFlight = 1`），仅在 `finishStage` 收到 0 退出完成时同事务升为 `completed`；非零退出/`markNeedsAttention`/归档诚实转 `failed`；休眠会话在 `acceptParkedSession` 同事务落定 `completed` 后再执行 `stopTracking`。
  - 人工先行结案一律如实标记 `human_accepted`，绝不追写「管家验证通过」；验收前先保全有界成果摘要（<= 48 KiB，不含 patch 与凭据），Worktree 卸载后仍可完整回查；休眠会话 Worktree 已卸载时返回 `worktree_unloaded` 阻断，不自动 rehydrate。

## 实测结果与实机截图

- `tests/steward-acceptance.test.mjs` **3/3 通过**（含端到端里程碑「补证一次 ST-07 → 重验通过 ST-06 → 自主结案 ST-08」）、`tests/desktop-steward-dom.test.mjs` **21/21 通过**。
- 跨切片联跑：`cockpit-recovery`、`cockpit-round-settlement`、`cockpit-worktrees`、`cockpit-collaboration-v3`、`cockpit-collaboration-v4`、`steward-*` 全部通过。
- Playwright Chromium 探针 `scripts/probes/cockpit/steward-acceptance.mjs` **PASS**（已逐张核对亮/暗/600px 截图）：
  - [5 列托管范围弹窗（亮色）](2026-12-30-steward-acceptance/scope-5col-light.png)
  - [抽屉满足代验门槛（亮色）](2026-12-30-steward-acceptance/accept-eligible-light.png)
  - [管家已验收保全记录与计数（亮色）](2026-12-30-steward-acceptance/accept-completed-light.png)
  - [展开保全依据（暗色）](2026-12-30-steward-acceptance/accept-completed-dark.png)
  - [600px 窄窗（暗色）](2026-12-30-steward-acceptance/accept-narrow-dark.png)
