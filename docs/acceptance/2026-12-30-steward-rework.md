# 管家 ST-07 验收记录（缺哪项补哪项，返工有上限）

日期：2026-12-30 · 范围：SQLite v83、定向补证/修复与止损内核、共享容量续办占位、16 重运行守卫、`assertBeforeWrite` 同步终检、桌面依据抽屉与旧核心降级。

## 关键设计与不变量落地

- **SQLite v83 迁移**（`src/task-center/db.ts`）：新增 `steward_continuation_slots`（区分 `reserved` / `active`）、`steward_reworks`（按 `read_generation` + `access_generation` 隔离且保留不可变历史）与 `steward_rework_status`（供 ST-08 直接复用的版本化摘要）；触发器 `steward_rework_access_lost` / `steward_rework_mandate_changed` 仅删未发出的 `reserved` 占位并取消 `pending` 返工，绝不删除运行中 `active` 占位以防并发超限。
- **统一容量占位与原队列不篡改**（`src/task-center/intake-queue.ts`、`src/task-center/main.ts`）：`activeSlotUsage()` 按 `work_item_id` 合并 `session_intake_queue (status='running')` 与 `steward_continuation_slots`；活动队列项从 `awaiting_human` 晋升为 `running`，手工会话与已完成队列项使用独立续办占位、绝不篡改 `completed` 队列历史。
- **防 TOCTOU 与零伪造人工**（`src/task-center/local-executor.ts`、`src/task-center/steward/rework.ts`）：`sendInput` 在最后 `await liveState` 后、`inbox.send` 前同步执行 `assertBeforeWrite` 并把占位从 `reserved` 晋升为 `active`；传递 `midTurnSteer: false` 防 Codex 误插队；休眠（`isParked` / `canWakeResume`）严格 fail-closed；`actor = 'steward'` 不写 `interventions` 且跳过 `onParentPromptQueued`。
- **定向补证 vs 定向修复与止损**：漏测/跳过/缺产物仅发 `supplement_evidence` 要求补缺项并明示保留已通过要求与交付约束；实测失败发 `fix`；同一失败且无新增通过证据或返工后零代码变化立即止损（`stopped_same_failure`）；不同失败每约定版本默认上限 2 次（`stopped_max_attempts`），汇报最后缺口、已尝试做法与建议；启动对账 `reconcileOnStartup()` 按 `deliveryKey` 核查 `AttemptInbox` 回填 `sent/settled`，绝不盲目重发。
- **桌面依据抽屉与旧核心降级**：`stewardRework` 能力位协商，旧核心隐藏返工区且零请求；抽屉与主区状态行经 `steward.changed(rework)` 和「重新核对」实时同步，状态展示使用全中文标签。

## 实测命令与结果

- `pnpm exec tsx --test tests/steward-rework.test.mjs tests/desktop-steward-dom.test.mjs`：**24/24 通过**（覆盖仅补缺项、失败修复、稳定 `clientMessageId`、崩溃回填不重发、三种来源 + `maxConcurrentSessions=1` + 运行中暂停防超限、16 重守卫、已结案显式新授权关联原成果、移动端 403、零代码改动与无关改动立即止损、2 次上限止损、撤权不复活、旧核心隐藏返工区）。
- `pnpm exec tsx --test tests/steward-*.test.mjs tests/unattended-intake-queue.test.mjs tests/cockpit-followup-queue.test.mjs tests/cockpit-goal-lifecycle.test.mjs tests/cockpit-recovery.test.mjs tests/mobile-companion-core.test.mjs`：全通过（注：`cockpit-goal-http.test.mjs` 第 2 项在当前环境尝试启动本机系统 `claude` 进程超时，属既有测试与 ST-07 无关）。
- 真实 Playwright Chromium 探针：`scripts/probes/cockpit/steward-rework.mjs` **PASS**（1280px 亮/暗与 600px 暗色均零横向溢出，主区与右侧抽屉状态同步）。

## 实机截图（已人工逐张核对）

- 亮色可定向补证（0/2）：[rework-ready-light.png](2026-12-30-steward-rework/rework-ready-light.png)
- 亮色定向补证进行中（1/2）：[rework-sent-light.png](2026-12-30-steward-rework/rework-sent-light.png)
- 亮色无新证据立即止损：[rework-stoploss-light.png](2026-12-30-steward-rework/rework-stoploss-light.png)
- 暗色宽屏止损：[rework-stoploss-dark.png](2026-12-30-steward-rework/rework-stoploss-dark.png)
- 暗色 600px 窄窗止损：[rework-narrow-dark.png](2026-12-30-steward-rework/rework-narrow-dark.png)

## 边界说明

- 本轮验证均在隔离临时数据库与本地合成回执下完成，未调用付费真实外部模型，未在真实 WKWebView 打包验证。
