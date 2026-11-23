# 偃师驾驶舱快速上手

在偃师里派一件事，按轮读结果、看改动，再验收。驾驶舱使用本机已配置好的 Claude Code 或 Codex；每个任务有独立的 Git worktree 和分支。

## 配置与启动

在仓库根目录执行 `pnpm install`。本机需要 Node 22.13+、pnpm 10，以及已能正常使用的对应 CLI；桌面开发还需要 Rust 与 Xcode 命令行工具。

首次配置核心时，以 `config/task-center.local.example.json` 为模板，另存为 `config/task-center.json`，核对 `projects[].workspaceDir` 指向可信的本机仓库。模板使用 `executor: "local"`，不需要 Docker、GitHub App 或核心模型代理。

1. 在仓库根目录运行 `pnpm start:center`，复制首次启动显示的管理员令牌。
2. 在另一个终端运行 `pnpm desktop:dev`，或打开已打包的偃师。
3. 在连接表单填入核心地址（默认 `http://127.0.0.1:7420`）和令牌。令牌只存 macOS 钥匙串。连接已保存的同一核心时，令牌栏可留空。

已有工厂核心时，保留原配置和数据。可将模板另存为 `data/cockpit/config.json`，设置不同的 `dataDir` 与 `listen.port`，再从仓库根目录运行：

```sh
TASK_CENTER_CONFIG=data/cockpit/config.json pnpm start:center
```

本次 CK-01 验收核心使用 `http://127.0.0.1:17421`；它与原有核心独立。

## 完成第一个任务

1. **新建**：选择 Agent、填写目标；项目由核心配置固定。权限模式可在新建时和会话中调整。
2. **按轮阅读**：运行中的过程默认展开，完成后折成“用时…”；展开可看工具输入与输出，结论完整显示。
3. **回答或审批**：提问后在输入框回答；工具审批用“允许这一次”或填写原因后拒绝。运行中也可追加要求。
4. **看改动**：会话头部查看起点至当前的累计改动，轮次下方查看本轮增量；Esc 关闭只读抽屉。
5. **验收或转交**：结果符合目标时点“验收通过”。需另一 Agent 复核时用“交给…”，可补充要求；新会话继承完整快照，来源保持独立。

## 切换核心与执行边界

- **工厂**进入原大厅；**切换核心**保留旧核心令牌；**断开**会删除当前核心的已保存令牌。
- Claude 使用 stream-json，Codex 使用 app-server。Agent 沿用你的 CLI 身份与配置，**没有容器、凭证和出口隔离**，只用于可信仓库。驾驶舱第一版不统计模型用量。
