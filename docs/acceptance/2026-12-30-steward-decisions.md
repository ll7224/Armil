# ST-05 管家内处理决定：本机隔离验收记录

2026-12-30 · 隔离临时数据库、临时三项目（Armil / Relay / Desk）与真实 Playwright Chromium 验收。未触碰正式用户数据，未调用真实付费外部模型，未执行自动提交或推送。

## 1. 核验范围与结论

- **普通询问约定已定答案与一次批量答复**：
  - 仅针对明确写入 `steward_settled_answers` 且通过普通非风险白名单（拒绝权限/审批/高危/密钥/推送/审美/多问句）的提问自动答复，经数据库唯一索引 `steward_auto_answer_once` 限制每 `(mandate_id, mandate_revision, topic_key)` 最多自动答复 1 次，操作者标为 `steward` 且绝不写 `interventions` 伪造人工介入。
  - 合并同主题普通询问支持一次新答复分别校验并送达；单项已被手机先答、会话状态变化或无空闲槽位时仅跳过该项并展示逐项回执（`已送达` / `已跳过` / `暂未送出`）。撤权触发器直接清理已定答案与回执，重新授权不复活。
- **权限申请逐条核对与旧按钮防重放**：
  - 相似命令/权限申请严禁合并；直接展示发起者、会话工作区、声明目录、授权范围与安全命中；未知范围（含 ACP 缺 `allow_once`）不猜且禁止静默放宽为 `allow_always`；拒绝理由默认折叠、点击「拒绝」展开。
  - 切主机（`hostId`）、同号新尝试（`attempt`）、子任务改派（`revision/runNo/attemptNo`）、方案升版（`planVersion`）、交接中（`handoff-request.json`）及手机先答均令旧按钮立即返回 `409`；`StewardReader` 订阅原生事件实时清缓存，移动端/远端设备令牌一律 `403`。
- **跨视图草稿同步、双向锁止与槽位语义**：
  - `CockpitApp` 持有按 `hostId` 隔离的 `DecisionStateStore`：在管家写半句拒绝理由后切回原会话或子会话透视可无缝续写，返回管家首帧同步回显。
  - 任一端提交中（`submitting`）与成功待移除（`succeeded_pending_removal`）按请求键双向锁死，无关项目仍可操作；非持久化审批无槽返回 `409 INTAKE_CAPACITY_BUSY`，不写 inbox、保留草稿、不自动重放；持久化方案决定落盘后排队等待槽位唤醒。旧核心缺 `stewardDecisions` 能力位时隐藏决定栏、保留原入口。

## 2. 视觉与交互实拍（Playwright Chromium）

| 场景 | 截图 | 核验要点 |
|---|---|---|
| 合并普通询问（1280 浅色） | [group-light.png](./2026-12-30-steward-decisions/group-light.png) | 决定栏位于输入框上方，2 个会话同题合并、逐项勾选与「到原会话」清晰 |
| 权限审批详情（1280 浅色） | [approval-light.png](./2026-12-30-steward-decisions/approval-light.png) | 会话工作区、声明目录 `/tmp/probe-cmd`、单次授权范围与高危命中直接可见，拒绝框默认折叠 |
| 展开拒绝理由（1280 浅色） | [reject-expanded.png](./2026-12-30-steward-decisions/reject-expanded.png) | 单一主按钮「允许这一次」，展开拒绝框与描边次按钮「确认拒绝」、支持往返原会话双向续写 |
| 批量答复回执（1280 浅色） | [delivered-light.png](./2026-12-30-steward-decisions/delivered-light.png) | 送出后清晰列出 Armil / Desk 逐项送达状态 |
| 暗色 600px 窄窗 | [narrow-dark.png](./2026-12-30-steward-decisions/narrow-dark.png) | 暗色对比度、折行与零横向溢出，顶部概览与底部决定栏一致 |

## 3. 复现命令

```sh
pnpm build
pnpm --filter agent-os-desktop build
pnpm map:check
pnpm exec tsx --test \
  tests/steward-decisions.test.mjs \
  tests/desktop-steward-dom.test.mjs \
  tests/steward-overview.test.mjs \
  tests/steward-settings.test.mjs \
  tests/steward-control.test.mjs \
  tests/steward-intent.test.mjs \
  tests/steward-dispatch.test.mjs \
  tests/steward-evidence.test.mjs \
  tests/cockpit-delegation-approvals.test.mjs \
  tests/cockpit-collaboration-v4.test.mjs \
  tests/mobile-companion-core.test.mjs \
  tests/unattended-intake-queue.test.mjs \
  tests/task-center.test.mjs
PLAYWRIGHT_MODULE=/Users/Apple/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs \
  node --import tsx scripts/probes/cockpit/steward-decisions.mjs
```

## 4. 验证实证与明确边界

- **自动化回归**：`pnpm build`、`pnpm --filter agent-os-desktop build`、`pnpm map:check`（14 Active 切片 / 224 受管源码 / 249 Hub 锚点）、13 组回归测试 **196/196 通过（0 失败 / 0 跳过）**、Playwright Chromium 探针与 5 张实拍截图全部通过，独立只读红队审计（含 6 项 P1 修复复检）结论为**通过**。
- **边界**：本次验证均在隔离临时核心、合成会话与 Playwright Chromium 下完成；未在 macOS Tauri WKWebView 打包版中做实机真模联调，未调用付费外部大模型；未自动提交或推送。
- 原生移动端（iOS App）与远端桌面客户端 UI 不在本仓库范围，本仓仅验证其 HTTP 令牌机械拦截与原生接口互斥语义。
