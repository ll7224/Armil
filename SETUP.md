## 驾驶舱本机模式（BYOS · 零配置冷启动与多账号池）

本机驾驶舱（`executor: "local"`）面向个人开发机的 **Bring Your Own Subscription / CLI（自带本机 CLI 与订阅）** 场景：

- **零配置冷启动**：使用 `config/task-center.local.example.json`（`projects: []`、`agents: []`）直接启动核心；首次进入驾驶舱点击「扫描 / 添加本机 CLI」即可自动发现本机已安装的 **Claude Code**、**Codex**、**agy**，并在侧栏通过系统文件夹选择器添加本地项目。
- **凭证目录隔离**：
  - 本机已登录的 CLI 默认作为「本机默认」账号开箱即用；
  - 在「引擎与账号管理」中添加的其它官方 OAuth 账号会被隔离到 `<dataDir>/accounts/<engine>/<accountId>/` 独立凭证目录中，避免 OAuth refresh token 互相覆盖，同时通过符号链接共享对话历史目录，支持**同一对话内原地切换账号**（不新开会话）。
  - 用户主动填写的 API Key / 中转秘钥仅写入 `<dataDir>/cockpit-account-secrets.json`（文件权限 `0600`），不写入 SQLite、日志或 HTTP 响应。
- **合规边界与限额自动轮换**：
  - 偃师不会读取、倒卖或向外暴露任何官方 OAuth Token，也不提供对外代理服务；所有官方认证均由本机未修改的原版 CLI（`claude auth login` / `codex login` / `agy acp --login`）完成。
  - **限额自动轮换**默认关闭；首次开启需明确阅读并确认各上游服务商的 ToS 风险提示。开启后默认采用「顺位粘性故障转移」（优先保持单账号命中 Prompt Cache，触发限额/429 时再平滑切换至下一个可用账号或备用中转）。

## 本地环境

本页是原有 Bot / 部署 CLI 的部署流程。偃师任务中心的模型连接可在桌面「接入」中配置，桌面主机无需安装或登录 CLI；参见 [给 Agent 配置模型连接](docs/agent-connections.md)。

本机需要 Node 22+、pnpm，以及部署 CLI 依赖的 pm2：

```bash
node --version
pnpm --version
npm install -g pm2
```

确认 Claude Code 与 Codex 已经安装并完成凭证配置：

```bash
claude --version
codex --version
```

## 生产构建与本地常驻

```bash
pnpm install
pnpm build
pnpm agent-os doctor
pnpm agent-os start
pnpm agent-os status
pnpm agent-os logs
```

开机自启：

```bash
pm2 startup
```

按提示执行输出里的命令即可。

## 国内 ECS 部署

### 准备服务器

购买一台 Linux VPS（Ubuntu/Debian），按下面命令装好 Node.js 22+、pnpm 和 pm2：

```bash
sudo dnf install -y git
git clone https://gitee.com/mirrors/nvm.git ~/.nvm && cd ~/.nvm && git checkout `git describe --abbrev=0 --tags`
sudo sh -c 'echo ". ~/.nvm/nvm.sh" >> /etc/profile && echo "export NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node" >> /etc/profile'
source /etc/profile
nvm install 22
npm install -g pnpm pm2
```

### 上传代码与配置

在服务器上克隆项目并安装依赖：

```bash
git clone <你的仓库地址> agent-os
cd agent-os
pnpm install
```

把 `.env` 与 `config/bots.json` 放到服务器项目目录，只进运行环境，不进 git。再安装并配置 Claude Code / Codex，确认命令和凭证可用：

```bash
claude --version
codex --version
```

### 在服务器终端部署

本地不需要远程操作。登录 ECS 终端后，把本地这一套重新执行一遍：

```bash
pnpm install
pnpm build
pnpm agent-os doctor
pnpm agent-os start
```

设置开机自启：

```bash
pm2 startup
```

按提示执行输出里的命令即可。

后续更新同样在 ECS 终端执行：

```bash
git pull
pnpm install
pm2 restart agent-os
```
