---
id: unattended-intake-queue
title: 24 小时无人值守异步任务队列、项目路由与出站 Webhook
status: active
group: platform
summary: SQLite 持久化异步任务队列、三层项目锚定路由规则、出站 HMAC Webhook 原语、通用入队 CLI 与桌面队列治理弹窗
keywords: [intake, queue, unattended, 24x7, routing, webhook, hmac, enqueue, bridge, keep-awake]
owns:
  - src/task-center/intake-queue.ts
  - src/task-center/intake-routes.ts
  - src/task-center/outbound-webhooks.ts
  - scripts/ops/enqueue.ts
  - desktop/src/ui/intake-queue-settings.ts
touches:
  - file: src/task-center/steward/dispatch.ts
    anchors: [STEWARD_DISPATCH_KEY_PREFIX, reconcilePendingDispatches, stewardWebhookAllowed]
  - file: src/task-center/db.ts
    anchors:
      - session_intake_queue
      - intake_routing_rules
      - outbound_webhooks
  - file: src/task-center/http.ts
    anchors:
      - handleIntakeRoute
      - intakeQueue
  - file: src/task-center/main.ts
    anchors:
      - syncIntakeSession
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-open-intake-queue
tests:
  - tests/steward-dispatch.test.mjs
  - tests/unattended-intake-queue.test.mjs
  - tests/outbound-webhooks.test.mjs
  - tests/cockpit-session-archive-delete.test.mjs
  - tests/desktop-intake-queue-dom.test.mjs
specs:
  - docs/superpowers/specs/2026-12-21-unattended-session-queue-and-webhooks-design.md
---

# 24 小时无人值守异步任务队列、项目路由与出站 Webhook

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - **SQLite 异步任务队列（v74 `session_intake_queue`）**：支持 `idempotencyKey` 去重、优先级 + FIFO、全局/单项目并发上限、暂停/恢复与防休眠联动（`HostKeepAwakeService`）；每条任务首次出队均创建真实的驾驶舱会话（默认独立 Worktree + v4 全流程闭环），实时可见、可审批、可接管。
  - **三层项目锚定（`intake_routing_rules`）**：按显式 `projectId` → `projectMatch`（名称 / 目录名 / Git `owner/repo`）→ 持久化来源路由规则（群聊 ID / 仓库 / 关键词 / 通道）自动锚定项目。仅当规则未命中时才用 `source.repo` 推断项目；仍未命中且开启 `allowPendingRoute` 时进入 `needs_routing` 等待人工指派。
  - **出站 Webhook 原语（`outbound_webhooks` / `outbound_webhook_deliveries`）**：SSRF 守卫（HTTPS + 非私网校验，本机测试需 `ARMIL_ALLOW_LOOPBACK_WEBHOOKS=1`）、HMAC-SHA256 签名（`X-Armil-Signature`）、幂等去重与 3 次退避重试，覆盖 `queue.dispatched` / `session.needs_human` / `session.delivered` / `session.failed`。
  - **通用入队 CLI 与外部桥接示例**：`pnpm center:enqueue`（`scripts/ops/enqueue.ts`）与 `examples/bridges/`（GitLab / 飞书轻量外部桥接示例）；桌面端核心菜单「值守队列与 Webhook…」。
- **明确不管（Non-goals）**：核心绝不内置飞书 / GitLab / GitHub 厂商 SDK，也绝不在核心内执行 `git push` 或远端合入；所有第三方接入统一走外部轻量桥接。

## 2. 架构不变量与防漂移红线

1. **等待释放执行槽，续跑重新排队**：方案审批、工具审批、提问及停轮后未给状态的 `waiting`（包括休眠）转 `awaiting_human`，等待活跃子任务或自主目标续轮除外。审批决定、子任务回传先持久化；无槽或暂停时原会话以 `queued` 等待，恢复时复用 `workItemId`，不重复建会话。非持久化输入、工具决定无槽时返回 409，不写入引擎。
2. **所有值守任务都是真实会话**：出队只通过 `TaskStore.createWorkItem({ template: 'session' })` 创建标准驾驶舱会话，严禁维护脱离左侧项目侧栏的隐藏执行通道。
3. **SSRF 与密钥零回显**：Webhook 默认拒绝非 HTTPS 与私网地址，禁止跟随 3xx 重定向，GET 响应仅返回 `hasSecret` / `secretPreview`。
4. **设备权限分级**：改派、重试保留原请求与操作者中更严格的设备约束，派发前重查主机权限上限。手机入队只用隔离 Worktree，不能通过单任务参数、路由、默认设置或会话协作配置放宽审批与自动提交策略。Webhook 管理与路由规则写操作仅限本机管理员。
5. **不误关用户手动防休眠**：队列仅回收由自身 `managedKeepAwake` 开启的防休眠。
6. **取消先停机**：已派发任务复用会话归档的调度独占区，确认进程已停止并归档、阶段不再可认领后才取消。存在活跃子任务或无法确认停止时返回 409。
7. **审批通知按执行隔离**：`session.needs_human` 去重键含队列项与 `workItemId`，重试新建会话后可再次通知。方案审批再按 `chainId`、`planVersion` 去重。回复时须带回该链和版本，不得代填最新值。

8. **管家保留键**：`steward:dispatch:` 只接受[管家](./cockpit-steward.md)内部入队，不看 `source.channel`。队列号反查账本，键缺失或不符时拒绝出队；无守卫时跳过且未派发项不占防休眠。拒绝公开入队、改派与重试，取消同事务落账。继承项目或队列生命周期，`always_ask` 强制会话全流程与方案质疑，交付仅 `ready_for_review`。出站按当前授权逐次核对 URL 摘要，普通队列不加过滤。

## 3. 端到端代码导航

- **核心模块**：`src/task-center/intake-queue.ts`、`src/task-center/outbound-webhooks.ts`、`src/task-center/intake-routes.ts`；在 `http.ts`（`handleIntakeRoute`）、`main.ts`（`syncIntakeSession`）、`device-route-policy.ts` 与 `api-contract.ts` 薄接线。
- **持久化**：SQLite v74/v75 `intake_queue_settings`、`intake_routing_rules`、`session_intake_queue`、`session_intake_auth_constraints`、`outbound_webhooks`、`outbound_webhook_deliveries`、`outbound_webhook_dedup`（`db.ts`）。
- **CLI 与外部桥接**：`scripts/ops/enqueue.ts`（`pnpm center:enqueue`）、`examples/bridges/{README.md,gitlab-webhook-bridge.mjs,feishu-bridge-example.mjs}`。
- **桌面 UI**：`desktop/src/ui/intake-queue-settings.ts`（在 `desktop/src/ui/cockpit.ts` 经 `data-open-intake-queue` 挂入弹窗）。

## 4. 运行时如何到达

- **桌面入口**：左上角核心菜单 → `值守队列与 Webhook…`（含「任务队列」「项目路由」「出站 Webhook」三标签页）。
- **CLI / HTTP 入口**：`ARMIL_ADMIN_TOKEN=... pnpm center:enqueue --project <项目> --title "..." --goal "..."`，或调用 `POST /api/v1/intake/queue`。
- **观察点**：`GET /api/v1/health` 返回 `capabilities.intakeQueue: true` 与 `capabilities.outboundWebhooks: true`。

## 5. 如何驱动与验证

```bash
pnpm exec tsx --test tests/unattended-intake-queue.test.mjs tests/cockpit-collaboration-v4.test.mjs tests/cockpit-session-archive-delete.test.mjs tests/desktop-intake-queue-dom.test.mjs
```

## 6. 活坑记录

- **仅普通外部幂等键取消后可复用**：`idx_session_intake_queue_idem` 仅对 `status != 'cancelled'` 生效，取消误发任务后允许以同一外部事件键重新入队。
- **本机桥接测试需显式放行回环**：核心默认拦截 `http://127.0.0.1` 出站 Webhook（防 SSRF）；同机运行外部桥接脚本时须显式传 `ARMIL_ALLOW_LOOPBACK_WEBHOOKS=1`。
