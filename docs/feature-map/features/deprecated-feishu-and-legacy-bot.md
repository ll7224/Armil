---
id: deprecated-feishu-and-legacy-bot
title: "[Deprecated] 飞书通知入站与旧飞书多 Bot 链路"
status: deprecated
group: deprecated
summary: 待移除的历史包袱（任务中心飞书通道与旧 src/{index,im,core,cli,app,mcp}/ 多 Bot 进程）；日常驾驶舱开发请勿阅读或新增依赖
keywords: [deprecated, feishu, lark, legacy, bot, im, schedule, shared-slots, mcp, network-patrol]
owns:
  - src/task-center/channel.ts
  - src/task-center/feishu-inbound.ts
  - src/task-center/notifier.ts
  - src/index.ts
  - src/deploy-cli.ts
  - src/probe-cli.ts
  - src/probe-app-tool.ts
  - src/im/**
  - src/core/**
  - src/cli/**
  - src/app/**
  - src/mcp/**
tests:
  - tests/feishu-decisions.test.mjs
  - tests/feishu-inbound.test.mjs
  - tests/feishu-publish.test.mjs
  - tests/feishu-scheduler.test.mjs
  - tests/notifier.test.mjs
  - tests/shared-cli-slots.test.mjs
  - tests/approval-flow.test.mjs
  - tests/command-parser.test.mjs
specs:
  - docs/feishu-inbound.md
  - docs/legacy-feishu.md
---

# [Deprecated] 飞书通知入站与旧飞书多 Bot 链路

## 1. 隔离与冻结红线（Quarantine Rules）

- **日常开发跳过**：本切片封装两块待移除历史链路——① 任务中心飞书出站通知与入站回调（`channel.ts` / `feishu-inbound.ts` / `notifier.ts`）；② 旧独立进程飞书多 Bot 指挥台（`src/index.ts` 及 `src/{im,core,cli,app,mcp}/`）。日常驾驶舱开发**不要读取或改动**本域代码。
- **冻结与单向棘轮**：禁止往本域新增功能；禁止任何 Active 代码新增对 `src/{im,core,cli,app,mcp}/` 或飞书通道的 `import`（由 `tests/feature-map.test.mjs` 与 `docs/feature-map/quarantine-baseline.json` 机械拦截）。

## 2. 资产范围与可整块删除清单

- **任务中心飞书通道**（3 个文件）：`src/task-center/channel.ts`、`src/task-center/feishu-inbound.ts`、`src/task-center/notifier.ts`。
- **旧飞书多 Bot 独立进程**（整块目录，当前仅 `src/core/process-identity.ts` 与 `src/cli/shared-slots.ts` 存在 Active 耦合）：
  - `src/index.ts`、`src/deploy-cli.ts`、`src/probe-cli.ts`、`src/probe-app-tool.ts`
  - `src/im/**`（飞书客户端、卡片 DSL、消息解析）
  - `src/core/**`（多 Bot 注册表、飞书话题会话、旧 `ApprovalFlow`、定时任务、产品方案讨论）
  - `src/cli/**`（旧 headless CLI 适配层与 `shared-slots.ts`）
  - `src/app/**`（旧飞书运行时与卡片回调）
  - `src/mcp/**`（旧应用工具 MCP）

## 3. 存量 Active → Deprecated 耦合接缝（拆卸前必解）

1. **`src/core/process-identity.ts`（唯一真正需要保留迁出的 Active 依赖）**：
   - 当前被 Active 的 `src/task-center/{core-lock,local-executor,session-model,session-skills}.ts` 与 `scripts/ops/{backup,health,migrate}.ts` 共 7 个文件引用（纯 OS 进程存活与启动身份检查 `processAlive` / `processStartedAt`）。
   - **剥离做法**：删除 `src/core/` 前，先将 `process-identity.ts` 原样迁入 `src/task-center/` 下并改写这 7 处 import 即可零风险断开。
2. **`src/cli/shared-slots.ts`（跨进程共享 CLI 额度）**：
   - 当前被 `src/task-center/{main,scheduler}.ts` 引用，仅用于旧飞书进程与任务中心同机共享并发额度；移除旧飞书进程时直接拆除 `sharedCli` 接线即可。
3. **旧 CLI 适配器耦合（仅存在于共享 `executor.ts` 与工厂 `docker-executor.ts`）**：
   - `src/task-center/executor.ts` 引用 `src/cli/{claude-adapter,runner,types}.ts`（连同工厂 `docker-executor.ts` 移除时一并清理）。
4. **飞书通道装配点**：
   - `src/task-center/main.ts` 对 `channel.ts`、`feishu-inbound.ts`、`notifier.ts` 的启动接线。

## 4. 删除时同步清理清单

- **npm scripts**（`package.json`）：`dev`、`start`、`start:once`、`start:prod`、`agent-os`、`probe:cli`、`probe:tool`、`probe:network`。
- **外部依赖**（确认无其他引用后从 `package.json` 卸载）：`@larksuiteoapi/node-sdk`、`cac`、`croner`。
- **辅助脚本与测试**：`scripts/notify-lark.mjs`、`scripts/fetch-network-data.ts`、`scripts/fetch_network_data.py`（历史网络巡检探针，注意脚本切勿硬编码 mock 字典），以及 `tests/{feishu-*,notifier,shared-cli-slots,approval-flow,command-parser,markdown-card,schedule-mcp-env,collaboration-protocol,gemini}.test.mjs`。
- **文档与技能**：`docs/feishu-inbound.md`、`docs/legacy-feishu.md` 及不再需要的 `.agents/skills/network-patrol/`。
