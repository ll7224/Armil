<div align="center">

# 🧀 Cheese Agent OS

**偃师 · 管理 Agent 任务、代码交付与发布审批的桌面指挥台**

[![Node Version](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org/)
[![pnpm Version](https://img.shields.io/badge/pnpm-%3E%3D10.0.0-orange.svg)](https://pnpm.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![Lark Open SDK](https://img.shields.io/badge/Feishu%2FLark-SDK-00D6B9.svg)](https://open.feishu.cn/)
[![Model Context Protocol](https://img.shields.io/badge/MCP-Standard%20Server-8A2BE2.svg)](https://modelcontextprotocol.io/)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](https://opensource.org/licenses/ISC)

[任务中心部署](docs/deployment.md) · [远端 Worker](docs/remote-workers.md) · [旧飞书入口](#legacy-feishu) · [Legacy Feishu guide](#legacy-lark)

</div>

## 用偃师派发第一个任务

安装 Node 22.13+、pnpm 10 和 Docker，桌面端还需要 macOS、Xcode 命令行工具与 Rust。在仓库根目录执行 `pnpm install`。首次配置时将 `config/task-center.example.json` 复制为 `config/task-center.json`，按项目填写仓库与模型连接。用运行核心的账户执行 `pnpm center:worker-image`。

1. 用 `pnpm start:center` 启动核心，复制首次启动显示的管理员令牌。
2. 在另一个终端执行 `pnpm desktop:dev`。连接 `http://127.0.0.1:7420`，粘贴令牌。
3. 在大厅新建任务，选择项目并填写目标。审批、执行日志和交付结果都在任务详情里。

模型与凭证配置见[接入说明](docs/agent-connections.md)。下方保留独立运行的飞书机器人指南。

### Start the desktop task center

Install dependencies with `pnpm install`. For a new installation, copy `config/task-center.example.json` to `config/task-center.json` and configure your project and model connection. Build the worker with `pnpm center:worker-image`, start the core with `pnpm start:center`, then run `pnpm desktop:dev` in a second terminal. Connect using the administrator token printed at first startup. Create a task in the lobby and choose its project.

---

<a id="legacy-feishu"></a>

# 🇨🇳 Agent OS - 飞书 AI 编程指挥台

## 📖 项目简介

**Cheese Agent OS** 是一个专为团队和极客打造的开源多智能体协作运维系统。它把**飞书（Feishu / Lark）**无缝转换为 **Claude Code** 与 **OpenAI Codex** 等前沿 AI 编程 CLI 的远程指挥中心。

在传统 AI 编程中，开发者通常局限在本地终端敲击命令，难以将 AI 研发过程共享给产品经理、技术主管或同事实时协作。**Agent OS** 彻底打破了这一壁垒：
- **一个话题 = 一个任务**：在飞书话题（Thread）中 @机器人 发起任务，自动绑定独立的 CLI 会话上下文与本地工作空间；
- **多角色协同作战**：支持配置 CEO 助理、产品经理、开发工程师等多个差异化 Bot，Bot 之间可自主 @协作派发子任务；
- **无需公网 IP 穿透**：采用飞书官方 WebSocket 长连接机制，无需配置公网域名、无需反向代理，开发机或私有服务器一键启动；
- **安全人机回环（Human-in-the-loop）**：高危操作（rm、重启服务、改配置）自动拦截并推送交互式审批卡片；需求不明确时自动发起单选/多选澄清卡片。

---

## ✨ 核心特性

- 🚀 **原生 AI 编程 CLI 驱动**
  - 无缝对接 Anthropic 官方 **Claude Code** (`-p stream-json`) 与 OpenAI **Codex** (`exec --json`)。
  - 支持会话上下文压缩 (`/compact`) 与历史原生会话选择恢复 (`/resume`)。
- 📊 **飞书实时流式交互卡片**
  - 动态展示 CLI 进程状态（准备中 / 执行中 / 成功 / 失败 / 取消）。
  - 实时展开工具调用链（文件读写、终端命令执行、耗时与入参折叠）。
  - 精确统计任务用时与模型 Token 消耗量。
  - 提供安全的【停止任务】交互按钮，操作人鉴权防误触。
- 🤖 **多 Bot 自主协作与子任务派发**
  - 支持多 Bot 并发接入：CEO 助理（梳理目标）、产品经理（澄清方案）、研发工程师（执行交付）。
  - 支持 Bot 间通过飞书 @提及 或内置 MCP `dispatch_task` 工具自动流转任务，具备防死循环轮次守卫 (`collaborationMaxRounds`)。
- 🛡️ **生产级安全审批（Human-in-the-Loop）**
  - **高危行为审批**：检测到高危指令（数据删除、服务启停、敏感目录变更）时暂停执行，卡片实时呈现影响面与回滚建议，等待人工批准/拒绝。
  - **需求互动澄清**：当任务歧义时，模型通过 `request_clarification` 触发可视化单选/多选题卡片，用户点选后继续推演。
  - **产品方案确认**：产品经理完成需求方案时，推送方案摘要与云文档产物链接，待确认后转交研发。
- 📝 **飞书云文档划词深度交互**
  - 订阅云文档评论事件，用户在文档中划词评论并 @机器人，Bot 自动标记「思考中」表情状态并在评论区直接解答。
- ⏰ **定时巡检与自动化计划任务**
  - 内置基于 `croner` 的可靠定时器引擎，支持通过自然语言指令 (`/schedule`) 创建、查询、修改或删除巡检任务。
  - 定时执行代码仓库健康巡查、系统指标收集并把图文卡片推送到指定群聊。
- 🔌 **标准 Model Context Protocol (MCP) 集成**
  - 内置标准 MCP Server (`@modelcontextprotocol/sdk`)，向下游 CLI 暴露 5 大高阶控制工具，按需动态白名单注入防 Token 爆炸。

---

## 🏗️ 系统架构

```
                     ┌──────────────────────────────────────────────┐
                     │          飞书开放平台 (Feishu / Lark)         │
                     │  - 群聊话题 (Threads)   - 交互卡片 (Cards)     │
                     │  - 云文档划词评论       - WebSocket 长连接     │
                     └──────────────────────┬───────────────────────┘
                                            │ 双向 WS 链路 (免公网 IP)
                                            ▼
                     ┌──────────────────────────────────────────────┐
                     │            Agent OS 核心控制层               │
                     │                                              │
                     │  ┌─────────────────┐    ┌─────────────────┐  │
                     │  │ SessionManager  │    │  BotRegistry    │  │
                     │  │ (话题/状态机)   │    │  (多角色配置)   │  │
                     │  └────────┬────────┘    └────────┬────────┘  │
                     │           │                      │           │
                     │  ┌────────▼────────┐    ┌────────▼────────┐  │
                     │  │ ThrottledCard   │    │  Scheduler      │  │
                     │  │ (卡片节流更新)  │    │  (定时巡检引擎) │  │
                     │  └─────────────────┘    └─────────────────┘  │
                     └───────────────┬──────────────────────────────┘
                                     │ 启动 CLI 子进程 & Stdio 通信
                                     ▼
        ┌───────────────────────────────────────────────────────────────┐
        │                       AI 编程执行引擎                         │
        │                                                               │
        │    ┌──────────────────────┐       ┌──────────────────────┐    │
        │    │   Claude Code CLI    │  或   │   OpenAI Codex CLI   │    │
        │    │  (-p stream-json)    │       │     (exec --json)    │    │
        │    └──────────┬───────────┘       └──────────┬───────────┘    │
        │               │                              │                │
        │               └──────────────┬───────────────┘                │
        │                              │ MCP Stdio 管道                 │
        │                              ▼                                │
        │    ┌─────────────────────────────────────────────────────┐    │
        │    │            Agent OS MCP 扩展工具服务                │    │
        │    │  • request_clarification  (交互式需求单选/多选澄清) │    │
        │    │  • request_approval       (高危操作人工卡片审批)    │    │
        │    │  • request_spec_approval  (产品方案确认与交付)      │    │
        │    │  • dispatch_task          (跨 Bot 协作与子任务派发) │    │
        │    │  • schedule_manage        (自然语言管理定时计划)    │    │
        │    └─────────────────────────────────────────────────────┘    │
        └───────────────────────────────────────────────────────────────┘
```

---

## 🚀 快速上手

### 1. 环境准备

确保运行环境中已安装以下基础软件：
- **Node.js**: `v22.0.0` 及以上
- **pnpm**: `v10.0.0` 及以上
- **PM2**: 生产守护进程管理 (`npm install -g pm2`)
- **Claude Code** 或 **Codex** CLI，并在本机已配置好官方授权登录：
  ```bash
  # 验证 Node 与 pnpm
  node -v
  pnpm -v

  # 验证 AI CLI 可用性
  claude --version
  codex --version
  ```

### 2. 克隆仓库与安装依赖

```bash
git clone https://github.com/<your-org>/cheese-agent-os.git
cd cheese-agent-os
pnpm install
pnpm build
```

### 3. 配置环境变量 (`.env`)

复制环境配置模板：
```bash
cp .env.example .env
```
在 `.env` 中填写飞书机器人的凭证（以多 Bot 为例）：

```env
# 飞书 CEO 助理 Bot
FEISHU_CEO_ASSISTANT_APP_ID=cli_xxxxxxxxxxxxxx
FEISHU_CEO_ASSISTANT_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# 飞书产品经理 Bot
FEISHU_PRODUCT_APP_ID=cli_yyyyyyyyyyyyyy
FEISHU_PRODUCT_APP_SECRET=yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy

# 飞书开发工程师 Bot
FEISHU_DEVELOPER_APP_ID=cli_zzzzzzzzzzzzzz
FEISHU_DEVELOPER_APP_SECRET=zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz

# 管理员与通知（可选，用于巡检失败告警等）
OWNER_OPEN_ID=ou_xxxxxxxxxxxxxxxxxxxxxxxx

# 定时任务管理内部端口 (默认 3101)
SCHEDULE_API_PORT=3101
```

### 4. 配置机器人团队角色 (`config/bots.json`)

复制团队配置模板：
```bash
cp config/bots.example.json config/bots.json
```
根据实际需要编辑 `config/bots.json`，指定团队主负责人（`teamLeader`）、各自绑定的环境变量名称、工作目录、角色设定与系统 Prompt：

```json
{
  "teamLeader": "ceo-assistant",
  "bots": [
    {
      "id": "ceo-assistant",
      "appIdEnv": "FEISHU_CEO_ASSISTANT_APP_ID",
      "appSecretEnv": "FEISHU_CEO_ASSISTANT_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "",
      "role": "CEO 助理，负责理解业务目标、组织成员并汇总团队结论",
      "skills": ["network-patrol"],
      "systemPrompt": "先明确目标和分工，再把任务交给合适的团队成员。"
    },
    {
      "id": "product",
      "appIdEnv": "FEISHU_PRODUCT_APP_ID",
      "appSecretEnv": "FEISHU_PRODUCT_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "",
      "role": "产品经理，负责澄清需求并形成可验收的产品方案",
      "skills": ["grill-me"],
      "systemPrompt": "不要直接写代码，先把目标、范围、流程和验收标准说清楚。"
    },
    {
      "id": "developer",
      "appIdEnv": "FEISHU_DEVELOPER_APP_ID",
      "appSecretEnv": "FEISHU_DEVELOPER_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "",
      "role": "开发工程师，负责高质量代码实现，并组织内部审查与自动化测试",
      "skills": [],
      "systemPrompt": "保持代码健壮且优雅，在交付前执行测试。",
      "collaborationMaxRounds": 16
    }
  ]
}
```

> **注**：如果仅需单 Bot，也可以在 `bots` 列表中只保留一个 Bot 配置。

---

## 🛠️ 飞书开放平台配置指引

前往 [飞书开放平台开发者后台](https://open.feishu.cn/app)：

1. **创建企业自建应用**：为每个 Bot 分别创建或复用应用，记录 `App ID` 和 `App Secret`。
2. **开通必要权限（Permissions）**：
   - `im:message` / `im:message:send_as_bot`（获取与发送单聊/群聊消息）
   - `im:message.group_at_msg:readonly`（接收群聊中 @机器人 的消息）
   - `im:resource`（获取与上传图片、文件及富文本资源）
   - `docx:document`（可选，如需支持飞书云文档划词评论交互）
3. **配置事件与回调模式（Event Subscriptions）**：
   - **连接方式必须选择**：**「使用长连接（WebSocket）」**。
   - 无需填写任何公网请求网址 (Webhook URL)。
   - **添加事件订阅**：
     - `im.message.receive_v1`（接收消息）
     - `card.action.trigger`（消息卡片交互回调）
     - `drive.file.edit_v1` / 云文档评论相关事件（如需开启文档划词）
4. **发布应用版本**：完成权限申请并创建版本发布，在企业内审核通过生效。

---

## 💻 启动与运维

Agent OS 提供了内建的快捷运维命令行工具 `agent-os`：

### 本地环境体检 (`doctor`)

在正式启动前，执行环境健康体检：
```bash
pnpm agent-os doctor
```
会逐项检查 Node、pnpm、PM2、Claude Code、Codex 的安装状态，以及 `.env` 和 `config/bots.json` 文件完整性。

### 开发调试模式 (带文件热重载)

```bash
# 监听 .env 和 config/*.json 变化自动热重载
pnpm dev
# 或单次前台运行
pnpm start:once
```

### 生产环境后台守护 (`pm2`)

```bash
# 一键编译并使用 PM2 在后台启动或重载服务
pnpm agent-os start

# 查看服务运行状态
pnpm agent-os status

# 查看实时滚动日志
pnpm agent-os logs

# 重启或停止服务
pnpm agent-os restart
pnpm agent-os stop
```

#### 配置服务器开机自启动
```bash
pm2 startup
pm2 save
```

---

## 🎮 飞书操作指令速查

在飞书话题或群聊中，直接 @机器人 即可下发以下命令：

| 指令 | 说明 | 示例 |
| :--- | :--- | :--- |
| `[自然语言]` | 直接向当前绑定的 CLI 下发编程或调研任务 | `@开发 对当前项目写一份健康检查脚本` |
| `/status` | 查看当前话题绑定的 CLI 引擎、会话状态与工作区路径 | `@开发 /status` |
| `/cd <path>` | 切换当前话题关联的工作区本地绝对路径或相对路径 | `@开发 /cd /home/work/my-project` |
| `/compact [提示]` | 压缩当前 CLI 的上下文历史，释放 Context Window | `@开发 /compact 重点保留测试失败信息` |
| `/resume` | 弹出交互卡片，选择并恢复历史 CLI 会话 | `@开发 /resume` |
| `/new` | 强制在当前话题中重置并新建一个独立 CLI 会话 | `@开发 /new` |
| `/close` | 关闭当前话题绑定的会话，释放资源 | `@开发 /close` |
| `/team` | 打印团队中所有 Bot 的身份、职责与当前状态卡片 | `@CEO助理 /team` |
| `/schedules` | 查询当前已注册的所有定时巡检任务列表与运行历史 | `@CEO助理 /schedules` |
| `/schedule <需求>` | 用自然语言创建、修改或移除定时巡检任务 | `@CEO助理 /schedule 每天早上 9 点检查服务器端口状态` |
| `/claude <任务>` | 强制使用 Claude Code 引擎执行本次任务 | `@开发 /claude 审查 src/core 的内存占用` |
| `/codex <任务>` | 强制使用 OpenAI Codex 引擎执行本次任务 | `@开发 /codex 生成单元测试用例` |

---

## 🧩 内置 MCP 扩展工具

Agent OS 实现并注册了 5 个基于 Model Context Protocol 的高阶交互工具：

1. `request_clarification`：当用户的任务描述语焉不详或存在多种技术实现路径时，模型主动调用，生成带选项的交互式飞书卡片。
2. `request_approval`：当模型即将执行如 `rm -rf`、停机重启、生产配置覆写等高危动作时自动拦截，卡片展示动作影响、回滚手段并等待管理员确认。
3. `request_spec_approval`：产品经理 Bot 梳理完产品 PRD 或技术设计文档后，提交文档链接并触发审批流。
4. `dispatch_task`：多 Bot 团队协作时，Bot 调用此工具指定目标 Bot、目标要求与期望产出，系统自动在话题内流转。
5. `schedule_manage`：将用户的自然语言巡检意图转化为内部 Cron 调度器的配置变更。

---

## 📁 项目工程目录

```
cheese-agent-os/
├── config/                 # 团队与多 Bot 配置文件 (bots.json)
├── data/                   # 本地持久化目录 (原子写入 JSON，存放会话、审批流、定时任务)
├── src/
│   ├── index.ts            # 主服务入口：长连接管理、消息路由、生命周期总控
│   ├── deploy-cli.ts       # 部署与运维 CLI 源码 (pnpm agent-os ...)
│   ├── probe-cli.ts        # CLI 事件流解析探针
│   ├── app/                # 业务用例编排层 (通知、审批、协作、调度、命令处理器)
│   ├── cli/                # AI 引擎适配层 (Claude / Codex 适配器、进程管理、流式解析)
│   ├── core/               # 领域模型与状态机 (会话、多 Bot、任务中止、权限、工作区)
│   ├── im/                 # 飞书开放平台接入 (WebSocket 封装、卡片 DSL 构造、节流更新器)
│   └── mcp/                # 标准 MCP Server 实现与工具注册
├── scripts/                # 运维辅助脚本
├── tests/                  # 单元测试与端到端流转校验
├── SETUP.md                # 生产环境与云服务器部署指引
└── package.json
```

<br/>

---

<br/>

<a id="legacy-lark"></a>

# 🇬🇧 Agent OS - Lark / Feishu Mission Control for AI Coding CLIs

## 📖 Introduction

**Cheese Agent OS** is an open-source multi-agent orchestration and operational system designed for engineering teams and tech leads. It transforms **Feishu / Lark** into a mission control platform for premier AI coding CLIs like **Claude Code** and **OpenAI Codex**.

Traditional AI coding assistants are confined to a single developer's terminal. **Agent OS** brings autonomous coding agents into your team's everyday chat space:
- **1 Thread = 1 Task**: Every Feishu thread is bound to an isolated CLI session with continuous context and its own workspace directory.
- **Multi-Role Autonomous Collaboration**: Configure specialized bots (e.g., CEO Assistant, Product Manager, Senior Engineer) that delegate subtasks to each other autonomously via `@mentions` or structured MCP dispatching.
- **Zero Public IP / Webhook Headaches**: Powered by Feishu's official WebSocket streaming client—no public domain, no ngrok, no port forwarding required.
- **Human-in-the-Loop Safeguards**: High-risk actions (e.g., deleting files, modifying production configs) are automatically intercepted and routed to interactive Lark approval cards.

---

## ✨ Key Features

- 🚀 **Native AI CLI Integration**
  - Seamless support for Anthropic's **Claude Code** (`-p stream-json`) and OpenAI's **Codex** (`exec --json`).
  - Context compaction (`/compact`) and historical CLI session resumption (`/resume`).
- 📊 **Real-time Interactive Streaming Cards**
  - Live progress display (Pending / Running / Succeeded / Failed / Cancelled).
  - Expandable tool execution history showing file edits, bash commands, elapsed time, and parameters.
  - Granular token usage tracking and runtime duration statistics.
  - Safe, role-verified **Stop Task** action button directly inside the message card.
- 🤖 **Multi-Bot Orchestration & Delegation**
  - Run multiple bots concurrently: CEO Assistant (task scoping), Product Manager (clarification & PRD), Developer (implementation & tests).
  - Autonomous task handoff using Feishu `@mentions` or the `dispatch_task` MCP tool, protected with anti-loop guards (`collaborationMaxRounds`).
- 🛡️ **Enterprise Safety & Human-in-the-Loop**
  - **Destructive Action Approval**: Halts on risky bash commands or operations, presenting rollback strategies and risk assessments on an approval card for human authorization.
  - **Interactive Clarification**: Prompts users with single/multiple-choice cards (`request_clarification`) when requirements are ambiguous.
  - **Spec Review Flow**: Product bots submit specs or Lark cloud documents for formal sign-off before coding begins.
- 📝 **Lark Cloud Document Inline Comments**
  - Subscribes to document inline comment events. Highlight text in a Lark Doc, @mention the bot, and it adds an interactive "thinking" reaction and answers directly in the comment thread.
- ⏰ **Automated Cron Patrols & Scheduled Tasks**
  - Powered by `croner`. Create, query, modify, or delete background patrol tasks with plain English (`/schedule`).
  - Execute scheduled repository audits, performance profiling, or server health checks, posting status reports to your chat groups.
- 🔌 **Standard Model Context Protocol (MCP) Server**
  - Built on `@modelcontextprotocol/sdk`. Exposes 5 built-in system tools with dynamic whitelist filtering to prevent context window bloat.

---

## 🏗️ Architecture

```
                     ┌──────────────────────────────────────────────┐
                     │            Feishu / Lark Platform            │
                     │  - Chat Threads          - Interactive Cards │
                     │  - Document Comments     - WebSocket Stream  │
                     └──────────────────────┬───────────────────────┘
                                            │ Full-Duplex WS (No Ingress Needed)
                                            ▼
                     ┌──────────────────────────────────────────────┐
                     │               Agent OS Core                  │
                     │                                              │
                     │  ┌─────────────────┐    ┌─────────────────┐  │
                     │  │ SessionManager  │    │  BotRegistry    │  │
                     │  │ (Thread/FSM)    │    │  (Multi-Bot)    │  │
                     │  └────────┬────────┘    └────────┬────────┘  │
                     │           │                      │           │
                     │  ┌────────▼────────┐    ┌────────▼────────┐  │
                     │  │ ThrottledCard   │    │  Scheduler      │  │
                     │  │ (Rate Limiter)  │    │  (Cron Engine)  │  │
                     │  └─────────────────┘    └─────────────────┘  │
                     └───────────────┬──────────────────────────────┘
                                     │ CLI Child Process & Stdio
                                     ▼
        ┌───────────────────────────────────────────────────────────────┐
        │                        AI Coding Engine                       │
        │                                                               │
        │    ┌──────────────────────┐       ┌──────────────────────┐    │
        │    │   Claude Code CLI    │  or   │   OpenAI Codex CLI   │    │
        │    │  (-p stream-json)    │       │     (exec --json)    │    │
        │    └──────────┬───────────┘       └──────────┬───────────┘    │
        │               │                              │                │
        │               └──────────────┬───────────────┘                │
        │                              │ MCP Stdio Transport            │
        │                              ▼                                │
        │    ┌─────────────────────────────────────────────────────┐    │
        │    │             Agent OS MCP App Tools Server           │    │
        │    │  • request_clarification  (Interactive questions)  │    │
        │    │  • request_approval       (High-risk operation gate)│    │
        │    │  • request_spec_approval  (PRD & design sign-off)   │    │
        │    │  • dispatch_task          (Cross-bot delegation)    │    │
        │    │  • schedule_manage        (Manage cron via NL)      │    │
        │    └─────────────────────────────────────────────────────┘    │
        └───────────────────────────────────────────────────────────────┘
```

---

## 🚀 Quick Start

### 1. Prerequisites

Ensure your environment has:
- **Node.js**: `v22.0.0` or later
- **pnpm**: `v10.0.0` or later
- **PM2**: `npm install -g pm2`
- **Claude Code** or **Codex** CLI installed and authenticated:
  ```bash
  node -v
  pnpm -v
  claude --version
  codex --version
  ```

### 2. Clone and Build

```bash
git clone https://github.com/<your-org>/cheese-agent-os.git
cd cheese-agent-os
pnpm install
pnpm build
```

### 3. Environment Setup (`.env`)

Create your `.env` configuration:
```bash
cp .env.example .env
```
Populate your Feishu / Lark App credentials:

```env
# CEO Assistant Bot
FEISHU_CEO_ASSISTANT_APP_ID=cli_xxxxxxxxxxxxxx
FEISHU_CEO_ASSISTANT_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Product Manager Bot
FEISHU_PRODUCT_APP_ID=cli_yyyyyyyyyyyyyy
FEISHU_PRODUCT_APP_SECRET=yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy

# Developer Bot
FEISHU_DEVELOPER_APP_ID=cli_zzzzzzzzzzzzzz
FEISHU_DEVELOPER_APP_SECRET=zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz

# Admin OpenID for patrol alerts & notifications
OWNER_OPEN_ID=ou_xxxxxxxxxxxxxxxxxxxxxxxx

# Internal API port for schedule manager
SCHEDULE_API_PORT=3101
```

### 4. Configure Bot Roles (`config/bots.json`)

Copy and customize the team configuration:
```bash
cp config/bots.example.json config/bots.json
```

Example configuration with 3 distinct roles:
```json
{
  "teamLeader": "ceo-assistant",
  "bots": [
    {
      "id": "ceo-assistant",
      "appIdEnv": "FEISHU_CEO_ASSISTANT_APP_ID",
      "appSecretEnv": "FEISHU_CEO_ASSISTANT_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "",
      "role": "CEO Assistant, understands overarching goals and delegates subtasks",
      "skills": ["network-patrol"],
      "systemPrompt": "Clarify objectives and distribute tasks to suitable team members."
    },
    {
      "id": "product",
      "appIdEnv": "FEISHU_PRODUCT_APP_ID",
      "appSecretEnv": "FEISHU_PRODUCT_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "",
      "role": "Product Manager, clarifies ambiguities and produces reviewable specifications",
      "skills": ["grill-me"],
      "systemPrompt": "Define scopes, acceptance criteria, and workflows before implementation."
    },
    {
      "id": "developer",
      "appIdEnv": "FEISHU_DEVELOPER_APP_ID",
      "appSecretEnv": "FEISHU_DEVELOPER_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "",
      "role": "Software Engineer, writes clean code, conducts reviews, and runs test suites",
      "skills": [],
      "systemPrompt": "Write robust code, verify changes, and execute tests before reporting completion.",
      "collaborationMaxRounds": 16
    }
  ]
}
```

---

## 🛠️ Lark / Feishu Open Platform Setup

Visit the [Lark / Feishu Developer Console](https://open.feishu.cn/app):

1. **Create Custom App**: Create an Enterprise Custom App for each bot and copy the `App ID` and `App Secret`.
2. **Assign Scopes**:
   - `im:message` & `im:message:send_as_bot` (Read and send direct/group messages)
   - `im:message.group_at_msg:readonly` (Read @mention messages in group chats)
   - `im:resource` (Download and upload images/files/attachments)
   - `docx:document` (Optional: read and reply to document comments)
3. **Configure Event Subscriptions**:
   - **Connection Mode**: Select **"Persistent Connection (WebSocket)"**.
   - No public webhook URL or SSL certificate required.
   - **Subscribe to Events**:
     - `im.message.receive_v1` (Receive messages)
     - `card.action.trigger` (Message card button actions)
4. **Publish Version**: Submit a release version for administrative approval in your workspace.

---

## 💻 Operations & Deployment

Use the built-in `agent-os` CLI helper:

### Health Check (`doctor`)

```bash
pnpm agent-os doctor
```
Verifies versions of Node, pnpm, PM2, Claude, and Codex, alongside verifying `.env` and `config/bots.json`.

### Development Mode (Hot-Reload)

```bash
# Auto-reloads on .env and config/*.json changes
pnpm dev
# Or run once in foreground
pnpm start:once
```

### Production Daemon Management (`pm2`)

```bash
# Build TypeScript and start or reload PM2 process
pnpm agent-os start

# Check process status
pnpm agent-os status

# View live streaming logs
pnpm agent-os logs

# Stop or restart
pnpm agent-os restart
pnpm agent-os stop
```

#### Auto-start on System Boot
```bash
pm2 startup
pm2 save
```

---

## 🎮 Slash Commands Quick Reference

| Command | Description | Example |
| :--- | :--- | :--- |
| `[Natural Language]` | Issue coding or research prompt to the active session | `@dev Write a health-check script for this service` |
| `/status` | Display engine type, session state, and workspace path | `@dev /status` |
| `/cd <path>` | Switch workspace to an absolute or relative directory | `@dev /cd /home/work/my-project` |
| `/compact [note]` | Compact context window while retaining essential insights | `@dev /compact keep failing test logs` |
| `/resume` | Render interactive card to pick and resume previous sessions | `@dev /resume` |
| `/new` | Reset current thread and start a clean CLI session | `@dev /new` |
| `/close` | Close thread session and release associated process | `@dev /close` |
| `/team` | Render team card showing members, roles, and readiness | `@assistant /team` |
| `/schedules` | List registered cron patrol jobs and recent run statuses | `@assistant /schedules` |
| `/schedule <desc>` | Create, update, or remove cron tasks using natural language | `@assistant /schedule inspect git repo every weekday at 10am` |
| `/claude <prompt>` | Force Claude Code engine for this run | `@dev /claude analyze memory usage in src/core` |
| `/codex <prompt>` | Force OpenAI Codex engine for this run | `@dev /codex generate end-to-end tests` |

---

## 🧩 Built-in MCP Tools

Agent OS registers 5 Model Context Protocol tools under `@modelcontextprotocol/sdk`:

1. `request_clarification`: When prompt specifications are ambiguous, prompts user with single or multi-choice interactive cards.
2. `request_approval`: Intercepts destructive actions (`rm -rf`, service restarts, file drops), requiring user sign-off via card buttons.
3. `request_spec_approval`: Allows Product bots to deliver formatted PRD summaries and Lark Doc links for approval.
4. `dispatch_task`: Allows bots to autonomously delegate subtasks to other specialized bots with round-trip limits.
5. `schedule_manage`: Translates natural language requests into internal cron jobs with full CRUD support.

---

## 📂 Project Structure

```
cheese-agent-os/
├── config/                 # Team and bot configurations (bots.json)
├── data/                   # JSON persistence (sessions, approvals, schedules)
├── src/
│   ├── index.ts            # Application entrypoint & event coordinator
│   ├── deploy-cli.ts       # Deployment & operations CLI (pnpm agent-os ...)
│   ├── probe-cli.ts        # CLI stream event probe
│   ├── app/                # Application use-case services (approval, cron, collab)
│   ├── cli/                # AI engine adapters (Claude Code, Codex, child processes)
│   ├── core/               # State machine, workspace, task abort, and permissions
│   ├── im/                 # Lark / Feishu SDK integration, card DSL, throttled updates
│   └── mcp/                # MCP server implementation and tool schemas
├── scripts/                # Utility scripts
├── tests/                  # Automated integration tests
├── SETUP.md                # Server and VPS setup guide
└── package.json
```

---

## 🤝 Contributing

Contributions are welcome! If you encounter issues, have questions, or want to contribute:
1. Fork this repository.
2. Create your feature branch (`git checkout -b feature/amazing-feature`).
3. Commit your changes (`git commit -m 'feat: add amazing feature'`).
4. Push to the branch (`git push origin feature/amazing-feature`).
5. Open a Pull Request.

---

## 📄 License

This project is licensed under the [ISC License](LICENSE).
