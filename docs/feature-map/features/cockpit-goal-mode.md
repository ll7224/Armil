---
id: cockpit-goal-mode
title: 三引擎原生目标模式（Goal Mode）
status: active
group: cockpit
summary: 覆盖 Codex/Claude/agy 的原生目标自主续跑协议、Goal Dock Bar 停靠条、预算提额恢复与超长时提醒
keywords: [goal, goal-mode, dock, budget, continuation, stop-hook, marker, target]
owns:
  - desktop/src/ui/goal-bar.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - /api/v1/stages/:id/goal
  - file: src/task-center/local-executor.ts
    anchors:
      - goalAction
  - file: src/task-center/codex-live.ts
    anchors:
      - thread/goal/
  - file: src/task-center/agy-live.ts
    anchors:
      - GOAL_COMPLETE
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-goal-dock
      - data-goal-continuation
      - data-goal-elapsed
  - file: desktop/src/cockpit.css
    anchors:
      - .goal-dock
tests:
  - tests/cockpit-goal-http.test.mjs
  - tests/cockpit-goal-lifecycle.test.mjs
  - tests/cockpit-goal-parsers.test.mjs
  - tests/cockpit-goal-slash-and-notify.test.mjs
  - tests/desktop-cockpit-goal-bar-dom.test.mjs
probes:
  - scripts/probes/cockpit/codex-goal-mode.mjs
  - scripts/probes/cockpit/claude-goal-mode.mjs
  - scripts/probes/cockpit/agy-goal-mode.mjs
specs:
  - docs/superpowers/specs/2026-12-03-cockpit-goal-mode-design.md
---

# 三引擎原生目标模式（Goal Mode）

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 本机驾驶舱（`executor: local`）三引擎原生目标模式：
    - **Codex**：走 `thread/goal/set|get|clear` JSON-RPC，原生支持暂停/恢复、目标编辑、Token 预算与 `budgetLimited` 提额恢复，自主续跑历史轮自动折叠。
    - **Claude Code**：走无头 `/goal` + 原生 `Stop hook feedback` 评估循环（运行中清除温和排队至本轮结束，校验步归入轮内）。
    - **Antigravity (`agy`)**：走 ACP `/goal` + `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 标记推断，正文自动剥离标记，运行中清除经行内二次确认打断并补发取消。
  - `.cockpit-composer` 正上方紧贴的内缩 Goal Dock Bar（单行收起 / 向上展开编辑 / 1s 跳秒 / `default` 权限轻提示）、新建会话 `◎ 目标` 开关与 `/goal` 双向联动、侧栏单色靶心角标。
  - 目标活跃期豁免空闲休眠、撞 429 自动跨号轮换、超长时运行温和提醒与系统通知。
- **明确不管（Non-goals）**：
  - 不自造通用外层轮询死循环去伪造不支持原生 Goal 的引擎（按 `EngineCapabilities.goalMode` 诚实显隐）。
  - 交接只带入目标摘要，**不自动延续**目标循环；Computer Use 不在本域范围。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **仅走公开稳定协议**：三家底层分别绑定 `thread/goal/*`、`/goal`+Stop hook 与 ACP `/goal` 标记协议，绝不依赖未公开内部状态文件或脆弱正则猜想。
2. **按能力诚实降级**：Claude / `agy` 不支持原生暂停/恢复，界面与 API 必须按 `SessionGoalCapabilities` 禁用或隐藏对应动作，不得伪造假暂停。
3. **未设目标零占位**：没有活跃/历史目标状态时，输入框上方不渲染空容器或额外边距，严禁破坏 `.cockpit-composer` 既有视觉节奏。
4. **生命周期联动铁律**：目标活跃期间自动豁免进程空闲休眠；撞 `429` / `usageLimited` 允许触发账号池跨号轮换；会话验收前必须自动清理残留非活跃目标。
5. **标记净化红线**：`agy` 输出中的 `<!-- GOAL_COMPLETE -->` 与 `<!-- GOAL_CANCELLED -->` 控制注释必须在解析层剥离，绝不透出给用户正文渲染。

## 3. 端到端代码导航（Code Map）

- **桌面 UI**：
  - `desktop/src/ui/goal-bar.ts`（Goal Dock Bar 渲染、编辑表单、预算提额恢复与 `agy` 内联二次确认）、`desktop/src/ui/composer-add-menu.ts`（`◎ 目标` 开关）。
  - `desktop/src/ui/cockpit.ts`（`data-goal-dock` 挂载、`data-goal-continuation` 历史续跑折叠、`data-goal-elapsed` 跳秒与 `/goal` 双向联动）、`desktop/src/cockpit.css`（`.goal-dock`）。
- **API 契约与 HTTP 路由**：
  - `src/task-center/http.ts`：`POST/PATCH/DELETE /api/v1/stages/:id/goal` 及 `goalAction` 动作分发（`set / update / pause / resume / clear / raise_budget`）。
- **核心编排与解析**：
  - `src/task-center/local-executor.ts`（`goalAction`、活跃休眠豁免、超长时提醒计时、验收前清理）。
  - `src/task-center/codex-live.ts`（`thread/goal/` JSON-RPC 与 `budgetLimited`）、`src/task-center/agy-live.ts`（`GOAL_COMPLETE` / `GOAL_CANCELLED` 标记推断与剥离）、`src/task-center/session.ts`（`goal_check` 步骤与 `goalContinuation` 轮次归一）。
- **持久化 / 通知**：
  - SQLite `work_items` 目标态元数据；通知事件 `goal_attention` / `goal_complete` / `goal_long_run` 接入桌面原生通知与移动端 Push Relay。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：启动本机核心与桌面端，选择支持目标模式的引擎（Claude / Codex / `agy`）。
- **用户视角入口**：
  - 新建会话栏点 `+` 菜单启用 `◎ 目标`（或在输入框行首键入 `/goal <目标描述>`；Codex 额外出现可选 Token 预算输入）。
  - 会话进行中点击输入框上方 `data-goal-dock` 单行停靠条向上展开，编辑目标、暂停/恢复（Codex）、提额恢复或清除目标。
- **关键观察点**：活跃目标会在左侧会话行显示单色靶心角标，输入框上方渲染 `.goal-dock` 并 1s 刷新 `data-goal-elapsed`；非目标引擎隐藏入口。

## 5. 如何驱动与验证（How to Drive & Verify）

- **全量 Goal 单测**：
  ```bash
  npx tsx --test tests/cockpit-goal-http.test.mjs tests/cockpit-goal-lifecycle.test.mjs tests/cockpit-goal-parsers.test.mjs tests/cockpit-goal-slash-and-notify.test.mjs tests/desktop-cockpit-goal-bar-dom.test.mjs
  ```
- **三引擎真实 CLI 隔离探针（零真实付费调用，三家 CLI 升级后必重跑）**：
  ```bash
  node scripts/probes/cockpit/codex-goal-mode.mjs
  node scripts/probes/cockpit/claude-goal-mode.mjs
  node scripts/probes/cockpit/agy-goal-mode.mjs
  ```
- **真机验收要点**：验证三引擎在 `default` 权限下弹出非阻断轻提示、`agy` 运行中清除弹出内联二步确认、Codex 历史自主续跑轮默认折叠展开无跳动。

## 6. 活坑记录（Gotchas）

- **非目标引擎误暴露目标开关或 `agy` 清除卡死** → `agy` 无原生 `goal/clear` 协议，必须通过界面内联二步确认触发打断 + 补发取消指令，不可直接静默写清除状态；其他 ACP/Pi 引擎须严格读 `capabilities.goalMode !== 'none'`（`tests/cockpit-goal-lifecycle.test.mjs`）。
- **目标长时运行被空闲休眠误杀** → `local-processes.ts` 空闲扫描默认按无输出时长休眠 → 活跃目标会话必须在休眠扫描中显式豁免，仅在超过 `goalLongRunRemindMinutes`（默认 60 分钟）时发温和提醒与通知（`tests/cockpit-goal-slash-and-notify.test.mjs`）。
