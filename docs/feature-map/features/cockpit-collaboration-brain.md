---
id: cockpit-collaboration-brain
title: 自主协作自适应路由与本机协作大脑（v5 RSI）
status: active
group: cockpit
summary: Per-Turn 自适应分档路由（L0～L3）、full_cycle L0 运维直通豁免、软认证拦截冷却、三层基因本机大脑、用户显式开关 Dream Mode 反思蒸馏与慢循环离线回放门禁
keywords: [collab-v5, adaptive-routing, l0-fast-path, collaboration-brain, rsi, dream-mode, telemetry, replay, canary, playbook]
owns:
  - src/task-center/toolless-text-runner.ts
  - src/task-center/collab-router.ts
  - src/task-center/collab-telemetry.ts
  - src/task-center/collab-replay.ts
  - src/task-center/collab-brain-store.ts
  - src/task-center/collab-dream-runner.ts
  - src/task-center/collab-brain-routes.ts
  - desktop/src/ui/collaboration-brain.ts
touches:
  - file: src/task-center/delegation-coordinator.ts
    anchors:
      - previewTurnRouting
      - recordBrainTelemetry
      - L0_FAST_PATH
  - file: src/task-center/delegation-outcome.ts
    anchors:
      - detectSoftAuthVerificationBlock
  - file: src/task-center/collab-mcp-server.ts
    anchors:
      - visibleToolsForCollabDir
  - file: src/task-center/http.ts
    anchors:
      - /api/v1/collaboration/brain
      - collaborationV5
      - toollessTextRunner
  - file: src/task-center/db.ts
    anchors:
      - collab_brain_settings
      - collab_episodes
      - collab_route_stats
      - collab_brain_rules
      - collab_policy_mutations
      - collab_dream_runs
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - collabBrainData
      - data-brain-act
  - file: desktop/src/cockpit.css
    anchors:
      - .wb-brain
tests:
  - tests/toolless-subscription-routes.test.mjs
  - tests/cockpit-collab-v5-router-telemetry-replay.test.mjs
  - tests/cockpit-collab-v5-brain-store-and-dream.test.mjs
  - tests/desktop-collaboration-v5-brain.test.mjs
specs:
  - docs/superpowers/specs/2026-12-26-cockpit-collaboration-v5-rsi-brain-design.md
---

# 自主协作自适应路由与本机协作大脑（v5 RSI）

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - **每轮自适应路由（L0～L3）**：解耦认知复杂度与外部副作用；确定性运维/Git/PR/部署与纯问答走 L0 直通（即使在 `full_cycle` 下亦可豁免跨引擎方案质疑）；按本轮档位裁剪暴露的 MCP 工具并注入声明式本轮边界章。
  - **快循环统计与软认证冷却（0-Token）**：识别 `Verification Required` 等上游软拦截归类为 `auth` 并触发退避冷却；以 TP/TN/FP/FN 双边奖励防偷懒退化，实时更新全局/项目级 EWMA 路由画像。
  - **本机协作大脑与 Dream Mode（Local-First）**：三层基因合并（Layer 0 出厂先验 → Layer 1 个人全局 → Layer 2 项目级）；Dream Mode 默认关闭由用户显式开启，默认接入共享 `ToollessTextRunner` 复用用户本机已登录 Claude 订阅或官方 API Key 执行机械零工具反思（Codex / AGY 暂不支持零工具隔离并在选路器置灰），无受支持账号或关闭开关时诚实运行本地 0-Token 规则蒸馏；慢循环权重变异强制经离线历史轨迹回放门禁（TP 不降且 FP/效用同时改善）与 Canary 异常自动回滚。
  - **玻璃盒 UI（纯 3-A + 3-C）**：主对话流零新增按钮；复用右侧协作工作台切换「当前链路 | 协作认知」审阅规则、画像、进化版本、脱敏导出（含项目级 `.armil/collab-playbook.json`）与行内确认重置。
- **明确不管**：绝不改写 `delegation-safety.ts` 四大安全红线、嵌套深度=1 或禁自动 `git push`；不上传用户数据到中心服务；不新增第 4 栏。基础协作编排见 [cockpit-handoff-and-collaboration.md](./cockpit-handoff-and-collaboration.md)。

## 2. 架构不变量与防漂移红线

1. **不可变安全内核**：任何中/慢循环规则与变异均不可放松四大安全红线或覆写用户 `pinned` 规则。
2. **Dream Mode 显式开启与诚实记账**：`dreamEnabled` 默认 `false`（关闭时手动整理仅运行本地 0-Token 规则蒸馏，绝不调用模型）；无受支持无工具引擎账号时 `modelReflectorAvailable=false` 并明确告知仅本地蒸馏；`ToollessTextRunner` 强制空目录 + stdin + `init` 帧零工具断言（`tools:[]`、`mcp_servers:[]`、仅内置插件）；模型调用失败亦计入每日次数/Token 预算并对错误脱敏。
3. **防偷懒双边门禁与导入安全**：慢循环离线回放要求历史 TP 召回率降幅 ≤ 2%、平均效用提升 ≥ 0.05 且基线有误触发时 FP 相对降幅 ≥ 15%（同时满足）；高危路径列表变更必转 `pending_review`；导入规则永不自获 `pinned`，导入权重不绕过门禁自动激活；Canary 取消率/补派率反弹超 +15% 自动回滚。
4. **设备权限隔离与严格重置**：`GET /api/v1/collaboration/brain` 对移动/远端桌面返回脱敏只读概览（剥离原始 `accountId`）；全部写操作、Dream 触发、导出/导入与重置严格限定本机管理员（移动端 `403 DESKTOP_ONLY`、远端桌面 `403 HOST_ADMIN_ONLY`）；`reset` 仅接受显式 `scope: 'all'` 或带有效 `projectId` 的 `scope: 'project'`。
5. **脱敏共享**：导出快照与 `.armil/collab-playbook.json` 必须对自由文本与路径脱敏并剥离 `accountId`、`routeId`、绝对路径与凭据；`playbookOnly` 强制指定项目且仅导本项目内容；跨作用域导入规则按哈希前缀隔离防冲突。

## 3. 端到端代码导航

- **纯算法引擎**：`src/task-center/collab-{router,telemetry,replay}.ts`。
- **存储、调度与路由**：`src/task-center/toolless-text-runner.ts`、`src/task-center/collab-{brain-store,dream-runner,brain-routes}.ts`；SQLite v76 落于 `src/task-center/db.ts`；薄接线于 `delegation-{coordinator,outcome,runtime}.ts`、`collab-mcp-server.ts`、`scripts/cockpit/yanshi-collab-mcp.cjs`、`http.ts`、`device-route-policy.ts`。
- **桌面玻璃盒 UI**：`desktop/src/ui/collaboration-brain.ts`；薄接线于 `desktop/src/api.ts`、`desktop/src/ui/{delegation-ui,collaboration-settings,cockpit,dom}.ts`、`desktop/src/cockpit.css`。

## 4. 运行时如何到达

- **入口**：会话右侧工作台打开「协作链路」，顶部切换「当前链路 | 协作认知」；或在输入框协作设置中点击「协作认知 · Dream」直达；API 根路径 `/api/v1/collaboration/brain`。

## 5. 如何驱动与验证

```bash
npx tsx --test tests/cockpit-collab-v5-router-telemetry-replay.test.mjs tests/cockpit-collab-v5-brain-store-and-dream.test.mjs tests/desktop-collaboration-v5-brain.test.mjs
pnpm --filter agent-os-desktop build && pnpm map:check
```

## 6. 活坑记录

- **SQLite `LIKE 'collab_%'`** → 下划线 `_` 是通配符，匹配表名须显式转义 `ESCAPE '\'`。
- **跨项目导入 Playbook ID 冲突** → 导出规则携带原 ID，导入到另一项目时若命中异项目既有规则必须按 `projectId:` 命名空间隔离，避免误被原项目 `pinned` 跳过。
- **长文本审查提及 `Verification Required`** → 软认证检测必须限定短正文、短耗时且无工具步骤，避免把代码审查报告误判为账号认证故障。
