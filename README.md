<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="desktop/src-tauri/icons/source/icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="desktop/src-tauri/icons/source/icon.svg" />
  <img alt="Armil Keystone Joint Icon" src="desktop/src-tauri/icons/source/icon.svg" width="96" height="96" />
</picture>

# Armil

**面向本地 AI 编程 Agent 的桌面与移动指挥台（Core + macOS 桌面端 + iOS 伴侣端）**

*Local-first cockpit & task center for coding agents on your Mac — with a native macOS desktop app and an iOS remote companion.*

[![Node Version](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org/)
[![pnpm Version](https://img.shields.io/badge/pnpm-%3E%3D10.0-orange.svg)](https://pnpm.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![macOS Tauri 2](https://img.shields.io/badge/macOS-Tauri%202-24C8DB.svg)](https://v2.tauri.app/)
[![iOS Companion](https://img.shields.io/badge/iOS-SwiftUI%20(armil--ios)-007AFF.svg)](https://github.com/ll7224/armil-ios)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](https://opensource.org/licenses/ISC)

[macOS 桌面端](#macos-桌面端armilapp) · [iOS 伴侣端](#ios-伴侣端armil-ios) · [快速上手](#快速上手) · [部署与远端 Worker](docs/deployment.md) · [English Overview](#english-overview) · [旧飞书入口](docs/legacy-feishu.md)

</div>

---

## 简介

**Armil**（`/ˈɑːr.mɪl/`，源自拉丁语 *armilla*——精密浑仪枢环）是一套**本地优先（Local-First）**的多引擎 AI 编程 Agent 指挥与协作系统。它由常驻本机的 **Armil Core** 驱动，配合 **macOS 原生桌面端** 与独立开源的 **iOS 伴侣端（[`ll7224/armil-ios`](https://github.com/ll7224/armil-ios)）**，让你在电脑前或离开工位时，都能安全、透明、低打扰地指挥多款 AI 编程 CLI 完成研发交付。

- **多引擎统一编排**：原生接入 **Claude Code**、**OpenAI Codex** 与 **Antigravity (`agy`)**，不锁定单一模型或厂商。
- **人只在关键节点出手**：把工具审批、结构化提问、方案/合并/发布门禁集中呈现，其余流程安静推进；所有决定绑定对象版本、全程可审计。
- **家机直连，零云端中转**：Core 默认仅监听本机 `127.0.0.1:7420`，iOS 端经 **Tailscale Serve HTTPS** 点对点直连家机，代码与对话不经过任何第三方中转服务器。

---

## 系统架构

```text
┌─────────────────────────────────────┐         ┌─────────────────────────────────────────┐
│     Armil for macOS (Tauri 2)       │         │   Armil for iOS (SwiftUI · armil-ios)   │
│  • 本机驾驶舱 · Worktree · 协作工作台  │         │  • Focus Stack 审批 / 提问 / 验收叠层     │
│  • 工厂看板 · 门禁审批 · 总协调       │         │  • 实时对话 · 切模 / 交接 · 纵向 Diff     │
│  • 信任根：扫码出码 · 设备吊销 · 保活  │         │  • 独立设备令牌 (Keychain) · 脱敏推送    │
└──────────────────┬──────────────────┘         └────────────────────┬────────────────────┘
                   │ HTTP JSON + SSE (127.0.0.1:7420)                │ Tailscale Serve HTTPS
                   │ 管理员令牌 (aos_*)                               │ 设备令牌 (aos_dev_*)
                   └───────────────────────┬─────────────────────────┘
                                           ▼
              ┌──────────────────────────────────────────────────────────┐
              │                Armil Core (Node.js + SQLite)             │
              │  • 唯一事实来源 · 双主体鉴权与审计 · 核心自省与平滑重启    │
              │  • 本机 CLI 编排 · Worktree 治理 · Goal Mode · 自主协作   │
              │  • 容器化 Worker / 远端机器 · caffeinate 防休眠 · Push Relay│
              └────────────┬───────────────────────────────┬─────────────┘
                           │ 本地 CLI 会话                  │ 隔离容器 / 远端 Worker
                           ▼                               ▼
           ┌───────────────────────────────┐  ┌────────────────────────────────┐
           │ Claude Code · Codex · agy CLI │  │ Docker Worker · GitHub PR / CI │
           └───────────────────────────────┘  └────────────────────────────────┘
```

---

## macOS 桌面端（`Armil.app`）

桌面端位于本仓库 [`desktop/`](desktop/) 目录，基于 **Tauri 2 + TypeScript** 构建，既是日常研发的主驾驶舱，也是整个体系的**家机信任根（Root of Trust）**。

### 1. 本机驾驶舱（Cockpit）
- **三引擎原生会话控制**：统一启动与管理本机 **Claude Code**（`stream-json`）、**OpenAI Codex**（`app-server`）与 **Antigravity (`agy`)**（ACP）会话；支持多账号管理与 429 限流切号，会话内随时切换**模型、思考强度（Effort）与速度档位**。
- **按轮阅读与富交互**：运行过程按轮折叠、工具调用入参输出可展开、连续只读操作自动合组；支持图片/文件粘贴与拖放上传；支持随时追加要求、打断当前轮、原生终端交出与安全接回。
- **本地优先多项目与 Worktree 治理**：直接添加任意本机文件夹为项目（无需先配线上仓库）；支持 `Local` 与独立 `Worktree`（Detached HEAD 零分支污染）两种工作区模式，支持一键从 Local 转出到 Worktree、逐轮与累计 Diff 只读审阅、归档自动冻结快照至 Git ref、一键「应用回本地」或「创建分支」。
- **三引擎原生目标模式（Goal Mode）**：为会话设定明确目标后自主持续推进，底部内缩停靠条（Goal Dock Bar）实时显示目标进度与耗时，活跃期间自动豁免空闲休眠。
- **自主协作 2.0（多引擎交叉复核与安全红线）**：
  - 主会话可按需开启协作，通过零网络 File-Box 轻 CLI（`yanshi-collab`）委派子任务给其他引擎/模型进行只读复核、双引擎交叉验证或串行修改；
  - 右侧分屏工作台实时并排透视子会话，审批与提问双向冒泡；
  - 内置穿透 `bypassPermissions` 的**四大安全红线硬门禁**（破坏本地文件与历史、目录/权限越权、敏感凭据访问、自主写操作启动前确认与循环委派熔断）。

### 2. 工厂模式与总协调（Factory & Coordination）
- **流水线与门禁审批**：面向容器化 Worker（本机 Docker 或远端机器）与 GitHub Issue/PR/CI 流程，提供「方案审核 / 合并审批 / 发布审批」三道版本绑定门禁与越界请求拦截。
- **总管对话与任务治理**：跨项目总协调对话、运行中纠正与迟到结果隔离、跨项目任务前置依赖（`depends_on`）与资料关联（`context`）、按项目精细化用量与费用统计。

### 3. 家机管理与系统集成
- **移动端配对中心**（顶栏「配对手机…」与「设置 → 移动端」）：纯本地内联 SVG 生成 2 分钟一次性配对二维码与 8 位文字码、自动探测 Tailscale Serve 状态、已配对设备盘点与单台即时吊销。
- **防休眠与推送控制**：一键启停 `caffeinate -i -s`（绑定 Core PID 零孤儿进程）并如实展示 AC/电池供电状态；可视化配置 Push Relay 通道与脱敏策略；桌面活跃时自动上报心跳，驱动 60 秒手机静默防打扰。
- **原生体验与版本自省**：管理员令牌仅存 macOS 钥匙串；支持系统通知、`armil://` 与 `agent-os://` 双协议深链接；自动感知 Core 代码/配置更新并支持界面一键平滑重启。

---

## iOS 伴侣端（[`armil-ios`](https://github.com/ll7224/armil-ios)）

iOS 客户端独立开源在 **[`ll7224/armil-ios`](https://github.com/ll7224/armil-ios)**，采用原生 **SwiftUI（iOS 17+）** 构建，专注于**「离开电脑时用手机远程指挥家里的 Mac 干活」**。

### 核心体验：Focus Stack（专注叠层）
- **一次只聚焦一件事**：待批准工具命令、结构化提问、待验收会话与已中断任务汇入 Z 轴叠层队列，清完一条自动浮出下一条。
- **防误触交互**：工具审批与验收采用**归中双向确认滑轨（Center-Origin Slide-to-Confirm Rail）**，从中央滑到底才生效；对话底部「发送」与「打断」键位永久分离，打断需二次确认。
- **完整远程驾驶能力**：
  - 折叠历史轮次与实时流式时间线（SSE），支持多行对话回复与斜杠命令；
  - 顶部胶囊随时切换**模型、思考强度、权限模式（`default / auto / bypassPermissions`）、账号、目标模式**以及跨 Agent 交接；
  - 纵向代码 Diff 审阅、遵循 `canAccept` 门禁的会话验收与 Worktree「应用回本地」；
  - 随时向 Mac 上的本地项目派发新会话。

### 安全、网络与零门槛自签
- **Tailscale Serve HTTPS 点对点直连**：无需暴露公网端口或租用中转服务器，手机直接通过 `https://<your-mac>.ts.net` 连接家机 Core。
- **每设备独立令牌与机械权限隔离**：扫描 Mac 端 2 分钟一次性二维码（或手输配对码）换取可单独吊销的设备令牌（`aos_dev_*`，存入 iOS Keychain），审计轨迹精确标记为 `mobile:<deviceId>`；Core 在 HTTP 层**机械拦截工厂门禁审批与密钥配置（`403 DESKTOP_ONLY`）**，移动端仅可操作本机驾驶舱会话。
- **脱敏推送中继（Push Relay）**：支持 `ntfy` / `Bark` / 自定义 Webhook（APNs Relay），默认仅推送脱敏事件摘要（不外发命令、路径与代码原文），点击深链接直达对应会话；你在 Mac 前活跃时自动静默 60 秒。
- **`$0` 免费个人自签**：基于 XcodeGen (`project.yml`) 工程生成，支持个人 Apple ID 零成本自签安装并内置 7 天续签提醒。

> 协议契约与 Core 移动端 API 设计详见：[移动端 Core API 设计](docs/superpowers/specs/2026-12-08-mobile-companion-core-api-design.md)、[桌面端配对与治理设计](docs/superpowers/specs/2026-12-08-desktop-mobile-pairing-design.md) 以及 [`ll7224/armil-ios`](https://github.com/ll7224/armil-ios)。

---

## 快速上手

### 1. 环境要求
- **基础运行**：Node.js `22.13+`、pnpm `10+`
- **本机驾驶舱**：已安装并登录至少一个受支持的 CLI（`claude` / `codex` / `agy`）
- **macOS 桌面端构建**：macOS + Xcode Command Line Tools + Rust 工具链
- **工厂容器模式（可选）**：Docker

### 2. 安装与启动本机驾驶舱（Core + macOS）

```bash
git clone https://github.com/ll7224/Armil.git
cd Armil
pnpm install

# 首次配置本机驾驶舱模板（无需 Docker 或 GitHub App）
cp config/task-center.local.example.json config/task-center.json
```

1. **启动 Core**：
   ```bash
   pnpm start:center
   ```
   复制首次启动时终端打印的管理员令牌（`aos_...`）。
2. **启动 macOS 桌面端**：
   ```bash
   # 开发模式运行
   pnpm desktop:dev

   # 或构建打包 Armil.app（签名部署可使用 pnpm app:deploy）
   pnpm desktop:build
   ```
3. 打开 **Armil**，连接 `http://127.0.0.1:7420` 并粘贴管理员令牌（仅保存在 macOS 钥匙串）。
4. 点击侧栏 `+`（`⇧⌘O`）添加任意本机项目文件夹，即可向 Claude Code / Codex / `agy` 派发第一个任务。

### 3. 连接 iOS 伴侣端

1. 在运行 Armil Core 的 Mac 上启用 Tailscale Serve，将本机 Core 暴露为私有 Tailnet HTTPS：
   ```bash
   tailscale serve --bg http://127.0.0.1:7420
   ```
2. 在 macOS 端 Armil 顶栏打开 **「配对手机…」**（或 **工厂 → 设置 → 移动端**），点击 **「生成配对二维码」**。
3. 在 iPhone 上打开 [`Armil for iOS`](https://github.com/ll7224/armil-ios)，扫码（或手动输入 Tailscale 地址与 8 位一次性配对码）即可完成配对。
4. 可选：在同一设置页开启 **防休眠（`caffeinate -i -s`）** 与 **Push Relay（`ntfy` / `Bark` / Webhook）**。

### 4. 常用运维与测试命令

```bash
# 查看/轮换令牌与管理已配对移动设备（默认 rotate 不吊销已配对手机）
pnpm center:token devices
pnpm center:token rotate
pnpm center:token revoke-device <deviceId>

# 构建工厂容器 Worker 镜像（使用工厂模式时需要）
pnpm center:worker-image

# 健康检查、数据备份与全量测试
pnpm center:health
pnpm center:backup
pnpm test
```

---

## 仓库结构

```text
Armil/
├── src/
│   ├── task-center/        # Armil Core：SQLite 状态机、HTTP/SSE API、三引擎本机编排、Worktree、协作、配对鉴权与推送
│   └── ...                 # 独立飞书机器人模式入口与 MCP 工具服务（历史兼容）
├── desktop/                # Armil macOS 桌面端（Tauri 2 + TypeScript Web UI + Keystone Joint 图标）
├── config/                 # 核心与机器人配置模板（task-center.local.example.json 等）
├── scripts/                # 构建、图标生成、部署（deploy-app.sh）与运维脚本
├── deploy/                 # nginx / systemd 部署示例
├── docs/                   # 架构设计、部署手册、接入指南与归档文档
└── tests/                  # 自动化单元测试与端到端集成测试
```

---

## 延伸文档

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/cockpit-quickstart.md](docs/cockpit-quickstart.md) | 本机驾驶舱快速上手与执行边界 |
| [desktop/PRODUCT.md](desktop/PRODUCT.md) & [desktop/DESIGN.md](desktop/DESIGN.md) | 产品能力边界、设计原则与视觉规范 |
| [CONTEXT.md](CONTEXT.md) | 任务中心与驾驶舱核心领域术语表 |
| [docs/deployment.md](docs/deployment.md) | 生产环境部署、托管运行与反向代理指南 |
| [docs/agent-connections.md](docs/agent-connections.md) | 模型供应商、API Key / 中转与定价接入说明 |
| [docs/remote-workers.md](docs/remote-workers.md) | Docker 容器与远端 Worker 机器配置 |
| [docs/approval-policies.md](docs/approval-policies.md) | 门禁审批规则与自动代办边界 |
| [docs/personal-coordination.md](docs/personal-coordination.md) | 总协调、运行中纠正与跨项目任务关系 |
| [ll7224/armil-ios](https://github.com/ll7224/armil-ios) | 独立开源 iOS 伴侣端（SwiftUI、Protocol Contract、XcodeGen 自签） |
| [docs/legacy-feishu.md](docs/legacy-feishu.md) | 旧独立飞书机器人模式完整中英文指南（归档） |

---

## English Overview

**Armil** is a local-first orchestration core and cockpit for running coding agents (**Claude Code**, **OpenAI Codex**, and **Antigravity `agy`**) on your Mac, with two native clients:

- **Armil for macOS (`desktop/`, Tauri 2)**: Your primary local cockpit and root of trust. Manage multi-project local/worktree sessions, turn-by-turn diffs, Goal Mode, multi-engine autonomous collaboration with hard safety guardrails, factory pipelines with version-bound approval gates, and mobile pairing / keep-awake / push relay settings.
- **Armil for iOS ([`ll7224/armil-ios`](https://github.com/ll7224/armil-ios), SwiftUI iOS 17+)**: An open-source remote companion that connects directly to your Mac Core over **Tailscale Serve HTTPS** — no third-party cloud relay. Built around a **Focus Stack** workflow with center-origin slide-to-confirm rails, structured question cards, live model/effort/agent switching, diff review, per-device revocable Keychain tokens (`mobile:<deviceId>`), and redacted Push Relay notifications (`ntfy` / `Bark` / Webhook).

### Quick Start (macOS Local Cockpit)

```bash
git clone https://github.com/ll7224/Armil.git
cd Armil
pnpm install
cp config/task-center.local.example.json config/task-center.json

# Terminal 1 — start Armil Core and copy the printed admin token
pnpm start:center

# Terminal 2 — launch the macOS desktop app
pnpm desktop:dev
```

Connect to `http://127.0.0.1:7420`, paste the admin token (stored in macOS Keychain), add any local folder as a project, and start your first session. To pair your iPhone, expose Core over your Tailnet with `tailscale serve --bg http://127.0.0.1:7420`, generate a 2-minute QR code in Armil on macOS, and scan it with [`Armil for iOS`](https://github.com/ll7224/armil-ios).

---

## License

Released under the [ISC License](package.json).
