# 支柱 3：24 小时无人值守异步任务队列、项目锚定与出站 Webhook 原语设计

> 日期：2026-12-21  
> 状态：实施中（开源中立原语；核心零厂商绑定，飞书 / GitLab / GitHub / Slack 均以外部轻量桥接接入）

## 1. 设计原则与架构边界

1. **所有无人值守任务都是真实的驾驶舱会话**：调度出队时统一通过 `TaskStore.createWorkItem` 创建标准 `template: 'session'` 会话（默认 `workspaceMode: 'worktree'` + v4 `lifecycleMode: 'full_cycle'`），实时出现在左侧项目侧栏中，可随时查看进度、审批高风险方案或人工接管。
2. **核心只做 4 个通用开源原语，绝不耦合第三方厂商 SDK**：
   - **SQLite 持久化异步任务队列（`session_intake_queue`，v74）**：支持 `idempotencyKey` 幂等去重、优先级 + FIFO 调度、全局与单项目并发控制、暂停/恢复与可选 `autoKeepAwake` 联动（`HostKeepAwakeService`）。
   - **项目锚定与路由规则（`intake_routing_rules`，v74）**：支持按 `projectId`、模糊项目名/目录/Git Remote 路径（`projectMatch`）或持久化外部来源路由规则（群聊 ID / 仓库路径 / 关键词标签 → 本机项目 + 默认 Agent / 交付策略）自动锚定项目；未命中且开启 `allowPendingRoute` 时进入 `needs_routing` 等待人工指派。
   - **出站 Webhook 原语（`outbound_webhooks` / `outbound_webhook_deliveries`，v74）**：复用 `push-relay.ts` 同等 SSRF 守卫（强制 HTTPS、公网 IP 校验、禁重定向，仅测试/本机显式放行 loopback），支持 HMAC-SHA256 签名（`X-Armil-Signature`）、失败退避重试与投递审计日志，覆盖 `queue.dispatched` / `session.needs_human` / `session.delivered` / `session.failed`。
   - **通用入队 CLI（`pnpm center:enqueue`）与 HTTP API（`/api/v1/intake/*`）**：任意外部脚本、定时任务或外部桥接服务均可在 ~40 行代码内接通飞书 / GitLab / GitHub / Slack。
3. **不阻塞 24 小时吞吐**：当某个任务在 Phase 1 命中风险门控进入 `awaiting_human` 等待人类拍板时，立即释放活跃并发执行槽，让队列中的其他任务继续推进，最大化机器与 AI 利用率。
4. **交付安全边界不变**：无人值守任务同样受 v4 交付边界约束（仅停在本机已验证 Worktree 或本地 `armil/<slug>` 分支提交），核心绝不执行 `git push` 或远端合入；如需推送/提 MR，由外部桥接在收到 `session.delivered` 回调后按团队策略决定。

## 2. SQLite 存储结构（迁移 v74，只追加）

- `intake_queue_settings`（单行配置）：`paused`、`max_concurrent_sessions`、`max_concurrent_per_project`、`default_workspace_mode`、`default_lifecycle_mode`、`default_delivery_action`、`default_plan_approval_policy`、`auto_keep_awake`、`updated_at`。
- `intake_routing_rules`：`id`、`label`、`match_kind`（`channel_group` / `repo` / `keyword` / `channel`）、`match_value`、`project_id`、`agent_id`、`workspace_mode`、`lifecycle_mode`、`delivery_action`、`plan_approval_policy`、`priority`、`enabled`、`created_at`、`updated_at`。
- `session_intake_queue`：`id`、`idempotency_key`（非取消项部分唯一索引）、`status`（`needs_routing` / `queued` / `running` / `awaiting_human` / `completed` / `failed` / `cancelled`）、`priority`（`urgent` / `high` / `normal` / `low`）、`title`、`goal`、`project_id`、`project_hint`、`agent_id`、`model`、`effort`、`workspace_mode`、`workspace_base_ref`、`collaboration_json`、`source_json`、`work_item_id`、`stage_id`、`result_summary`、`delivery_json`、`last_error`、`created_by`、`created_at`、`dispatched_at`、`finished_at`、`updated_at`。
- `outbound_webhooks`：`id`、`label`、`url`、`secret`（响应脱敏）、`events_json`、`enabled`、`created_at`、`updated_at`。
- `outbound_webhook_deliveries`：`id`、`webhook_id`、`event_type`、`event_key`（幂等去重键）、`status`（`delivered` / `failed`）、`http_status`、`attempts`、`latency_ms`、`error`、`created_at`。

## 3. HTTP 接口与设备权限策略

- `GET /api/v1/intake/queue`（admin / mobile / remote_desktop）：队列列表、设置摘要、路由规则摘要与健康计数。
- `POST /api/v1/intake/queue`（admin / mobile / remote_desktop）：幂等入队（返回 `201`，重复 `idempotencyKey` 返回 `200` + `deduplicated: true`）。
- `POST /api/v1/intake/queue/:id/{cancel,route,retry}`（admin / mobile / remote_desktop）：取消、为待路由项指派项目或重试失败项。
- `PATCH /api/v1/intake/settings`（admin / mobile / remote_desktop）：暂停/恢复值守队列、调整并发与默认策略。
- `GET/PUT/DELETE /api/v1/intake/routes`（读对全端放行，写仅限本机 admin）：项目锚定路由规则管理。
- `GET/POST/PATCH/DELETE /api/v1/intake/webhooks`、`POST /api/v1/intake/webhooks/:id/test`、`GET /api/v1/intake/webhooks/deliveries`（仅限本机 admin，防止外部修改出站地址与读取密钥）。
- `/api/v1/health` 能力声明增量增加 `intakeQueue: true`、`outboundWebhooks: true`。
