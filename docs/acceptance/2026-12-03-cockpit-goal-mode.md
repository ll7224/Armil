# 偃师驾驶舱：三引擎原生目标模式（Goal Mode）验收记录

日期：2026-12-03

关联文档：
- 设计方案：[2026-12-03-cockpit-goal-mode-design.md](../superpowers/specs/2026-12-03-cockpit-goal-mode-design.md)
- 切片计划：[2026-12-03-cockpit-goal-mode-slices.md](../plans/2026-12-03-cockpit-goal-mode-slices.md)

## 1. 自动化构建与测试证据

### 1.1 双端构建
- `pnpm build`（核心 `tsc`）：退出码 `0`
- `pnpm --filter agent-os-desktop build`（桌面端 `tsc --noEmit && vite build`）：退出码 `0`

### 1.2 目标模式与关联回归测试套件
- **新增目标模式全链路测试（全部通过）**：
  - `tests/cockpit-goal-parsers.test.mjs`（7/7 PASS）：Codex `thread/goal/set` 纯文本免重复 `turn/start`、`withInitialPrompt` 先交付再设目标、`thread/resume` 后补 `thread/goal/get`、自主续跑 `goalContinuation` 排序与 rollout `<codex_internal_context>` 屏蔽；Claude `/goal` 本地输出、`Stop hook feedback` 转 `goal_check` 步骤、`Goal paused` 限流转 `usageLimited`；agy `/goal`、`<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 分片流式剥离与 `goal-cancel` 清理。
  - `tests/cockpit-goal-lifecycle.test.mjs`（4/4 PASS）：SQLite `v60` 持久化、Codex 自主续跑 + 暂停/恢复/清除/交接摘要/验收自动清理、Claude 运行中温和清除排队、agy 二步取消确认与清理、活跃目标撞 `429` 阻断自动跨号轮换并保守停在 `usageLimited`。
  - `tests/cockpit-goal-http.test.mjs`（2/2 PASS）：OpenAPI Schema 暴露、HTTP 参数校验、`goalLongRunRemindMinutes` 进程治理热保存、激活会话 SSE `session.patch` 目标增量推送与清除。
  - `tests/cockpit-goal-slash-and-notify.test.mjs`（4/4 PASS）：三引擎 `new` / `session` 双作用域 `/goal` 白名单、行首独占解析防 `/skill` 冲突（`#29750`）、`applySessionStreamPatch` 与 `parseTokenBudgetInput`、目标系统通知（`goal_attention` / `goal_complete` / `goal_long_run`）及活跃目标抑制提前 `review` 通知。
  - `tests/desktop-cockpit-goal-bar-dom.test.mjs`（1/1 综合端到端 DOM 用例 PASS）：零目标零占位、Codex 停靠条/暂停/恢复/编辑/预算用尽提额恢复/历史 `goalContinuation` 默认折叠且保留 Diff、Claude 无暂停按钮 + `goal_check` 步骤 + `/goal pause` 明确拒收、agy 二步内联确认（零 `window.confirm`）、`default` 权限模式轻提示与一键切档、新建栏 `◎ 目标` 开关 + Codex 专属预算输入 + `/goal` 联动、侧栏单色靶心角标。
- **直接受影响与设计约束回归（全部通过）**：
  - `tests/cockpit-process-governance.test.mjs`（8/8 PASS，含 `goalLongRunRemindMinutes` 下拉表单提交与目标活跃豁免休眠）
  - `tests/codex-cockpit.test.mjs`、`tests/codex-live.test.mjs`、`tests/cockpit.test.mjs`、`tests/agy-cockpit.test.mjs`（全绿）
  - `tests/cockpit-round-settlement.test.mjs`、`tests/cockpit-session-perf.test.mjs`（全绿，核实拒绝轮按 `seq` 精准插回与 1s 时钟跳秒不回归）
  - `tests/cockpit-account-usage-and-redesign.test.mjs`（4/4 PASS，含 `DESIGN.md` 严格 `4px` 间距栅格校验）
  - `tests/desktop-native-dialogs.test.mjs`、`tests/desktop-cockpit.test.mjs`、`tests/session-skills.test.mjs`、`tests/desktop-notifications.test.mjs`（全绿）
- **全量仓库回归备注**：`./node_modules/.bin/tsx --test tests/*.test.mjs` 共 1200 个用例，本次改动引入的 4 处回归已全部定位修复并复验全绿；仅余 4 处基线分支既有历史失败（与本次目标模式无关：`tests/agy-lifecycle.test.mjs:643`、`tests/cockpit-context-usage.test.mjs:351`、`tests/cockpit-engine-accounts-http.test.mjs:162`、`tests/desktop-cockpit-diff-dom.test.mjs:42`）。

### 1.3 三引擎真实本机 CLI 隔离探针
- `node scripts/probes/cockpit/codex-goal-mode.mjs`（`codex-cli 0.171.0-alpha.13.2`）：`"passed": true`（实证 `thread/goal/set` 自动起轮、12 轮自主续跑、运行中暂停不中断当前轮、`tokenBudget` 触发 `budgetLimited`、`thread/resume` 不带 goal 需补 `thread/goal/get`、`thread/goal/clear` 广播 `thread/goal/cleared`）。
- `node scripts/probes/cockpit/claude-goal-mode.mjs`（`Claude Code 2.1.311` + 真实 `agent-os-relay`）：`"passed": true`（实证 `/goal` 触发 `UserPromptSubmit` 与 Stop prompt hook 评估、`Stop hook feedback` 驱动二轮续跑、评估异常触发 `Goal paused` 通知、`--resume` 持久化目标与 `/goal clear` 清除）。
- `node scripts/probes/cockpit/agy-goal-mode.mjs`（`agy 1.5.23` ACP）：`"passed": true`（实证 `available_commands_update` 含 `goal`、`/goal` 自主续跑并在输出 `<!-- GOAL_COMPLETE -->` 后正常结束、`session/cancel` 后显式发送取消提示彻底解除循环且后续普通消息正常单轮结束）。

### 1.4 真实浏览器视觉验收（Headless Chrome）
- 使用生产构建 CSS（`desktop/dist/assets/index-*.css`）与真实 `goalDockBarHtml()` 输出，在 Headless Chrome 实拍检查：
  - 深色主题 `960px`（对标用户提供的 Codex 桌面参考图）、浅色主题 `960px`、窄窗 `600px`。
  - 核验并修复了 2 处真实渲染问题：① `.session-compose-wrap form` 居中规则误命中抽屉内提额表单（改为 `.goal-dock form { max-width: none; margin: 0; width: 100%; }` 左对齐单行排布）；② 将全部目标模式间距收敛至严格 `4px` 栅格并用 `transform: translateY(1px)` 实现停靠条底边与输入框圆角无缝咬合。

---

## 2. 签名打包 `偃师.app` 真机 HITL 验收清单（待人工核实）

- [ ] **Codex 真实闭环**：新建会话勾选 `◎ 目标` 并填预算（如 `200k`）→ 确认输入框正上方 Goal Dock Bar 实时跳秒与 Token 进度、多轮自主续跑历史轮折叠且逐轮 Diff 可查 → 运行中点暂停确认当前轮平滑收尾不再续跑 → 点恢复 → 触达或验证清除后交出终端再接回，目标状态一致。
- [ ] **Claude Code 真实闭环**：活跃会话输入 `/goal <可验证条件>` → 观察 Stop hook 未满足时轮内 `目标校验未通过` 步骤与自动续跑 → 达成自动转 `目标已完成` → 运行中点清除确认温和排队至本轮结束解除 → 休眠唤醒（`--resume`）确认未完成目标原生恢复。
- [ ] **Antigravity (`agy`) 真实闭环**：发送 `/goal <任务>` → 观察自动续跑并在完成后正文已剥离 `<!-- GOAL_COMPLETE -->` → 另开目标在运行中点清除触发内联确认 → 确认打断并两步清理后发普通消息不再被旧目标循环锁住。
- [ ] **跨机制与真机通知**：`default` 权限轻提示一键切档；活跃目标过空闲休眠阈值不休眠；`/switch` 交接摘要附带原目标且新引擎不自动开目标；非活跃残留目标点「验收」自动清理；macOS 原生 `UNUserNotificationCenter` 收到 `goal_complete` / `goal_attention` / `goal_long_run` 通知并可点击定位会话。
