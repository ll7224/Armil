# Armil 外部通道桥接示例（飞书 / GitLab / GitHub / Cron）

Armil 控制核心保持**零厂商绑定**：核心仅提供开源中立的 4 个原语：
1. `POST /api/v1/intake/queue`（幂等入队 + 三层项目锚定 + 自动创建独立 Worktree 驾驶舱会话）
2. `PUT /api/v1/intake/routes`（配置「群聊 ID / 仓库路径 / 关键词 → 本机项目」路由规则）
3. `POST /api/v1/intake/webhooks`（出站 HMAC-SHA256 签名 Webhook：`queue.dispatched` / `session.needs_human` / `session.delivered` / `session.failed`）
4. `pnpm center:enqueue`（通用命令行入队，可直接配合 cron / GitHub Actions / 脚本使用）

外部团队或个人只需运行一个 ~60 行的轻量桥接进程，就能把任意协作工具接入你的 24 小时本机 Armil 驾驶舱：

## 1. 本地快速验证（本机桥接测试）

本机核心默认禁止向私网/回环发 Webhook（防 SSRF）。若桥接脚本与 Armil 核心同机运行，启动核心时显式设置：

```bash
ARMIL_ALLOW_LOOPBACK_WEBHOOKS=1 pnpm start:center
```

并在桌面端「核心菜单 → 值守队列与 Webhook…」中添加：
- **项目路由规则**：例如 `channel_group` = 飞书 `chat_id`，或 `repo` = `group/my-repo` → 目标本机项目；
- **出站 Webhook**：指向你的桥接回调地址（如 `http://127.0.0.1:8787/armil-callback`），配置随机 `secret`。

## 2. 示例脚本

- [gitlab-webhook-bridge.mjs](./gitlab-webhook-bridge.mjs)：监听 GitLab Issue / 评论 Webhook（带 `@armil` 触发词），转发入队到 Armil，并在收到 `session.needs_human` / `session.delivered` 回调时验证 `X-Armil-Signature` 后回写 GitLab Issue 评论。
- [feishu-bridge-example.mjs](./feishu-bridge-example.mjs)：演示飞书机器人收到群消息/私聊需求后，携带 `source.groupId = chat_id` 与 `idempotencyKey = message_id` 调 Armil 入队，并在收到 Armil 出站回调时将审批链接或交付摘要回发原飞书群线程。

## 3. 安全提醒

- 所有凭证（`ARMIL_ADMIN_TOKEN`、`WEBHOOK_SECRET`、`GITLAB_TOKEN`、`FEISHU_APP_SECRET`）一律通过环境变量注入，严禁写入源码或提交到仓库。
- Armil 核心默认绝不执行 `git push` 或远端合入；如需自动推送本地 `armil/<slug>` 分支并提 MR/PR，请在外部桥接收到 `session.delivered` 后按团队规范决定。
