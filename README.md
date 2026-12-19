<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="desktop/src-tauri/icons/source/icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="desktop/src-tauri/icons/source/icon.svg" />
  <img alt="Armil Keystone Joint Icon" src="desktop/src-tauri/icons/source/icon.svg" width="96" height="96" />
</picture>

# Armil

**面向本地 AI 编程 Agent 的桌面与移动指挥台（Core + macOS 桌面端 + iOS 伴侣端）**

*Local-first cockpit & task center for coding agents on your Mac — with a native macOS desktop app and an iOS remote companion.*

[![Release](https://img.shields.io/github/v/release/ll7224/Armil?label=release)](https://github.com/ll7224/Armil/releases)
[![Node Version](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org/)
[![pnpm Version](https://img.shields.io/badge/pnpm-%3E%3D10.0-orange.svg)](https://pnpm.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![macOS Tauri 2](https://img.shields.io/badge/macOS-Tauri%202-24C8DB.svg)](https://v2.tauri.app/)
[![iOS Companion](https://img.shields.io/badge/iOS-SwiftUI%20(armil--ios)-007AFF.svg)](https://github.com/ll7224/armil-ios)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](https://opensource.org/licenses/ISC)

[macOS 桌面端](#macos-桌面端armilapp) · [iOS 伴侣端](#ios-伴侣端armil-ios) · [快速上手](#快速上手) · [版本发布](https://github.com/ll7224/Armil/releases) · [功能地图](docs/feature-map/README.md) · [English Overview](#english-overview)

</div>

---

## 简介

**Armil**（`/ˈɑːr.mɪl/`，源自拉丁语 *armilla*——精密浑仪枢环）是一套**本地优先（Local-First）**的多 Agent 编程指挥与协作系统。它由常驻本机的 **Armil Core** 驱动，配合 **macOS 原生桌面端** 与独立开源的 **iOS 伴侣端（[`ll7224/armil-ios`](https://github.com/ll7224/armil-ios)）**，让你在电脑前或离开工位时，都能安全、透明、低打扰地指挥多款 AI 编程 CLI 完成研发交付。

- **开放式多 Agent 接入**：4 个协议内核（Claude Code `stream-json`、Codex `app-server`、ACP、Pi RPC）纳管 **33 款内置预设**——除 **Claude Code**、**OpenAI Codex**、**Antigravity（`agy`）** 外，还覆盖 Gemini CLI、Qwen Code、Kimi CLI、Cursor CLI、GitHub Copilot CLI、OpenCode、Pi 等国内外主流与开源 Agent，不锁定单一模型或厂商。
- **人只在关键节点出手**：工具审批、结构化提问、交付复核与验收集中呈现，其余流程安静推进；子会话的审批与提问冒泡回主会话，全程留痕、可审计。
- **家机直连，零云端中转**：Core 默认仅监听本机 `127.0.0.1:7420`，**另一台 Mac 与 iOS 伴侣端**均经 **Tailscale Serve HTTPS** 点对点直连家机，代码与对话不经过任何第三方中转服务器。

> **1.0.0 的范围**：本机驾驶舱（会话、Worktree、交接与自主协作、多主机切换与跨 Mac / 移动端配对）是主线。原工厂容器流水线、总协调大厅与旧飞书多 Bot 链路已划入 **Deprecated 隔离区**，冻结新功能并计划逐步移除（见下文[「工厂模式（Deprecated）」](#4-工厂模式deprecated)）。

---

## 系统架构

```text
┌─────────────────────────────────────────┐       ┌─────────────────────────────────────────┐
│       Armil for macOS（Tauri 2）        │       │  Armil for iOS（SwiftUI · armil-ios）   │
│  • 本机驾驶舱 · Worktree · 分屏工作台   │       │  • Focus Stack 审批 / 提问 / 验收叠层   │
│  • Agent 接入中心 · 交接与自主协作      │       │  • 实时对话 · 切模 / 交接 · 纵向 Diff   │
│  • 多主机切换 · 跨 Mac 远端 · 信任根    │       │  • 独立设备令牌（Keychain）· 脱敏推送   │
└────────────────────┬────────────────────┘       └────────────────────┬────────────────────┘
                     │ 本机（127.0.0.1:7420 · aos_*）                  │ Tailscale Serve HTTPS
                     │ 或跨 Mac Tailscale（aos_dev_*）                 │ 设备令牌（aos_dev_*）
                     └────────────────────────┬────────────────────────┘
                                              ▼
           ┌──────────────────────────────────────────────────────────────────────┐
           │                    Armil Core（Node.js + SQLite）                    │
           │  • 唯一事实来源 · 稳定 hostId · 三主体鉴权与 SSE 隔离 · 平滑重启     │
           │  • 多 Agent 编排 · Worktree 治理 · Goal Mode · 交接与自主协作        │
           │  • 多账号池 · 进程治理 · 远端访问边界 · caffeinate · Push Relay      │
           └──────────────────────────────────┬───────────────────────────────────┘
                                              │ 独立 relay 进程托管会话（核心重启不中断）
                                              ▼
           ┌──────────────────────────────────────────────────────────────────────┐
           │      本机 Agent CLI（33 款内置预设 + 自定义 ACP / Pi RPC 接入）      │
           │  Claude Code · Codex · Antigravity · Gemini CLI · Qwen Code · Kimi   │
           │  Cursor · GitHub Copilot CLI · OpenCode · Pi / OMP 等                │
           │  协议内核：stream-json · app-server · ACP · Pi RPC                   │
           └──────────────────────────────────────────────────────────────────────┘
```

---

## macOS 桌面端（`Armil.app`）

桌面端位于本仓库 [`desktop/`](desktop/) 目录，基于 **Tauri 2 + TypeScript** 构建，既是日常研发的主驾驶舱，也是整个体系的**家机信任根（Root of Trust）**。

### 1. 本机驾驶舱（Cockpit）
- **Agent 接入中心**：左侧全局工具栏统一管理 33 款内置预设——两级扫描本机 CLI、受控白名单安装、按安装来源检查新版本并一键同源升级（升级后自动回收旧进程）；支持从官方 ACP Registry 只读发现，或按 ACP / Pi RPC 握手自定义接入。
- **多账号池与进程治理**：支持的引擎可按账号隔离独立 HOME 与凭证、展示 5H / 7D 额度、遇 429 限流按顺位切号（限额自动轮换默认关闭，开启前需确认上游服务条款风险）；空闲会话自动休眠、LRU 回收，CLI 配置或版本变化后旧进程即时退场。
- **会话控制与按轮阅读**：三档统一权限（`default` / `auto` / `bypassPermissions`），会话内随时切换**模型、推理强度与速度档位**；运行过程按轮折叠、工具调用入参与输出可展开；结构化提问卡片、工具审批、验收与归档；支持原生终端交出与安全接回。
- **Follow-Up Dock 引导队列**：Agent 运行中可以继续输入——`↩` 排队、`⌥↩` 立即引导（支持的引擎在当前步骤间隙直接注入本轮）或打断并引导、`⇧↩` 换行；排队消息可编辑、撤回、移至队首，遇到待审批或出错时自动暂停。中文输入法组字时的回车不会误发送。
- **本地优先多项目与 Worktree 治理**：直接添加任意本机文件夹为项目（无需先配线上仓库）；支持 `Local` 与独立 `Worktree`（Detached HEAD 零分支污染）两种工作区模式，支持一键从 Local 转出到 Worktree、逐轮与累计 Diff 只读审阅、归档自动冻结快照至 Git ref、一键「应用回本地」或「创建分支」。
- **右侧分屏工作台**：文件树（全部 / 改动）、CodeMirror 6 编辑与内联 / 分栏 Diff、`⌘S` 保存与冲突对比、选中行「引用到对话」；粘贴或拖放的图片与文件按各引擎原生格式送达；本机技能目录与 `/` 斜杠命令。
- **三引擎原生目标模式（Goal Mode）**：为 Claude Code / Codex / Antigravity 会话设定明确目标后自主持续推进，底部停靠条（Goal Dock Bar）实时显示目标进度与耗时，支持预算提额恢复，活跃期间自动豁免空闲休眠。

### 2. 交接与自主协作 3.0
- **跨 Agent 交接**：同一会话原地换 Agent（优先原生续接，不支持时降级为 16K 分层交接摘要，交接前透明预检能力落差）；或把稳定轮次封为快照，在新 Agent 的独立 Worktree 中继续。
- **自主协作**：主会话经零网络 File-Box CLI（`yanshi-collab`）或本机 stdio MCP 工具委派隐藏子会话——只读复核最多 3 路并发、可写任务互斥、可 `--continue` 复检；「自主协作」与「交付复核（自主判断 / 指定复核 / 双引擎复核）」两个开关相互独立，可点名 Agent、模型与推理强度，调用失败时自动故障接力。
- **交付有回执、过程可透视**：子任务交付附带回执与发现（findings），尚未处理的发现会在回执和交付缺口提示中逐条点名；右侧工作台透视 Tab 并排查看子会话过程，审批与提问在主、子会话两侧同步呈现。
- **四大安全红线与诚实保护分级**：破坏本地文件与历史、权限 / 目录越权、敏感凭据访问、自主写操作启动前确认与同链循环熔断——即使在 `bypassPermissions` 下也强制挂起、冒泡给人审批（循环熔断可单次放行）；子会话深度固定为 1、权限不超过父会话；按引擎如实标注保护等级（L1 沙箱 / L2 主机拦截 / L3 事后核验）。

### 3. 多主机切换、跨 Mac 远程与家机管理
- **多主机切换与跨 Mac 远程驾驶舱**：左下角「核心连接」浮层升级为主机切换器——集中管理本机与多台远端 Mac（如家里 Mac ↔ 公司 Mac），展开时并发轻探在线延迟与待办计数，点击一键原子切换（切机前保护未保存编辑、按主机分桶隔离偏好与通知状态）；支持通过「添加远端 Mac…」粘贴 2 分钟一次性配对串（`armil-pair:v1:...`）或使用管理员令牌接入另一台 Mac。
- **统一配对、主机身份与远端访问边界**（左侧全局工具栏「核心连接」→「配对与设备管理…」）：Core 持久化 128-bit 稳定 `hostId` 与自定义主机名；同一面板分别签发**手机伴侣**（纯本地内联 SVG 二维码 + 8 位码，`mobile_cockpit`）与**远端 Mac**（一键配对串 + 8 位码，`remote_desktop`）一次性配对码，统一盘点并单台吊销 iOS / macOS 设备；管理员可按需配置「远端 Mac 访问边界」（允许远端新增 / 重定位项目的根目录白名单与远端权限模式上限）；远端桌面按 HTTP 正向白名单 + 全局 SSE 服务端投影隔离信任根管理、凭据 / Hook 修改与工厂数据（`403 HOST_ADMIN_ONLY`），并双层收口 Finder / 本机终端交出等仅本机外壳能力；单台吊销或 `401` 仅局部失效该主机。
- **防休眠与多主机推送控制**：一键启停 `caffeinate -i -s`（绑定 Core PID 零孤儿进程）并异步展示 AC / 电池供电状态；可视化配置 Push Relay 通道、脱敏策略与可选「推送标题包含本机名」（默认关闭以保护隐私，支持 ntfy UTF-8 中文标题与 `&host=<hostId>` 深链接）；本机与远端桌面活跃时自动上报心跳，驱动 60 秒手机静默防打扰。
- **原生体验与版本自省**：各主机凭证按端点独立存入 macOS 钥匙串；原生系统通知与 `armil://`（支持 `?host=<hostId>` 跨主机自动切机）/ `agent-os://` 深链接直达对应会话；自动感知 Core 代码 / 配置更新，「核心连接」菜单一键平滑重启核心——运行中的会话由独立 relay 进程托管，不会因重启中断。

### 4. 工厂模式（Deprecated）
原「工厂」流水线（Docker / 远端 Worker、GitHub Issue / PR / CI 与方案 / 合并 / 发布门禁）、总协调大厅与旧飞书多 Bot 链路已划入 **Deprecated 隔离区**：代码仍在、入口保留在左侧工具栏「工厂大厅」，但不再新增功能并计划逐步移除。新用户使用本机驾驶舱**无需** Docker、GitHub App 或模型代理。隔离边界见[功能地图](docs/feature-map/README.md)。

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
- **每设备独立令牌与机械权限隔离**：扫描 Mac 端 2 分钟一次性二维码（或手输配对码）换取可单独吊销的设备令牌（`aos_dev_*`，存入 iOS Keychain），审计轨迹精确标记为 `mobile:<deviceId>`；Core 在 HTTP 层经正向白名单与全局 SSE 服务端投影**机械拦截门禁审批、密钥配置、Agent 增删、账号登录与工厂数据等管理接口（`403 DESKTOP_ONLY`）**，移动端仅可操作本机驾驶舱会话。
- **脱敏推送中继（Push Relay）**：支持 `ntfy` / `Bark` / 自定义 Webhook（APNs Relay），默认仅推送脱敏事件摘要（不外发命令、路径与代码原文，主机名外发默认关闭），深链接携带 `&host=<hostId>` 便于多主机路由直达对应会话；你在 Mac 前活跃时自动静默 60 秒。
- **`$0` 免费个人自签**：基于 XcodeGen (`project.yml`) 工程生成，支持个人 Apple ID 零成本自签安装并内置 7 天续签提醒。

> 协议契约与跨端设计详见：[移动端 Core API 设计](docs/superpowers/specs/2026-12-08-mobile-companion-core-api-design.md)、[桌面端配对与治理设计](docs/superpowers/specs/2026-12-08-desktop-mobile-pairing-design.md)、[多主机切换与跨 Mac 远程设计](docs/superpowers/specs/2026-12-17-multi-host-switching-and-remote-mac-design.md) 以及 [`ll7224/armil-ios`](https://github.com/ll7224/armil-ios)。

---

## 快速上手

### 1. 直接安装 macOS `.dmg`（推荐 · 开箱即用）
1. 下载 [GitHub Releases](https://github.com/ll7224/Armil/releases) 发布的 Apple Silicon（`arm64`，要求 macOS `13.5+`）`.dmg`，将 `Armil.app` 拖入「应用程序」。
   - 安装包已**内置自包含 Armil Core 与可移植 Node 运行时**，**无需安装 Node / pnpm，无需克隆代码，也无需打开终端复制令牌**即可启动驾驶舱并接入本机项目；
   - 未公证的 ad-hoc 安装包首次打开请在「系统设置 → 隐私与安全性」中点击允许，或执行：
     ```bash
     xattr -dr com.apple.quarantine /Applications/Armil.app
     ```
2. 直接打开 **Armil**：首次启动会自动初始化 `~/Library/Application Support/Armil/core/`，拉起内置核心并将管理员令牌自动存入 macOS 钥匙串（独立槽位 `sidecar:default`），直接进入驾驶舱（端口 `7420` 若被占用会自动避让空闲回环端口）。
3. 在左侧「Agent 接入中心」扫描已安装的本机 CLI（如 `claude` / `codex` / `agy`），再点侧栏 `+`（`⇧⌘O`）添加任意本机项目文件夹，即可随时开始新项目。
   > 说明：内置运行时仅用于自包含运行 Armil Core（不含全局 `npm`）。若要在新 Mac 上安装第三方 Agent CLI，建议直接按各厂商官方独立安装脚本 / Homebrew 安装，或本机具备 `npm` 后在「Agent 接入中心」一键安装。

### 2. 从源码开发或连接外部核心（开发者模式）
- **环境要求**：Node.js `22.13+`、pnpm `10+`；构建 macOS 桌面端另需 Xcode Command Line Tools + Rust 工具链。

```bash
git clone https://github.com/ll7224/Armil.git
cd Armil
pnpm install

# 首次配置本机驾驶舱模板（无需 Docker 或 GitHub App）
cp config/task-center.local.example.json config/task-center.json
```

1. **启动外部 Core**：
   ```bash
   pnpm start:center
   ```
   复制首次启动时终端打印的管理员令牌（`aos_...`）。
2. **启动开发模式或自行打包（含内置核心）**：
   ```bash
   # 开发模式运行（连接外部 pnpm start:center 核心）
   pnpm desktop:dev

   # 构建内嵌自包含 Core 的 Armil.app（产物在 desktop/src-tauri/target/release/bundle/macos/）
   pnpm desktop:build

   # 一键构建对外分发版 ad-hoc DMG（含内置 Core，产物在 desktop/src-tauri/target/release/bundle/dmg/）
   pnpm desktop:dmg
   ```
3. 已有外部 / `launchd` 核心的老用户升级新版 `Armil.app` 后会继续连接原有外部核心，不自动抢占端口；也可随时在左下角「核心连接」菜单中切换本机内置核心、外部核心或远端 Mac。

### 3. 连接其他 Mac 与 iOS 伴侣端

1. 在运行 Armil Core 的主机 Mac 上启用 Tailscale Serve，将本机 Core 的**实际监听端口**暴露为私有 Tailnet HTTPS（默认为 `7420`；若内置核心因端口占用自动避让到了其他端口，请以「核心连接」或「配对与设备管理…」面板里展示的实际端口/命令为准）：
   ```bash
   tailscale serve --bg http://127.0.0.1:7420
   ```
2. 在主机 Mac 的 Armil 左侧全局工具栏打开 **「核心连接」→「配对与设备管理…」**：
   - **配对手机**：切换至 **「手机伴侣」** 点击 **「生成配对二维码」**，在 iPhone 上打开 [`Armil for iOS`](https://github.com/ll7224/armil-ios) 扫码（或手输 Tailscale 地址与 8 位一次性配对码）即可完成配对。
   - **配对另一台 Mac**：切换至 **「远端 Mac」** 点击 **「生成远端配对码」→「复制远端配对串」**；在另一台 Mac 上打开 Armil，点左下角 **「核心连接」→「添加远端 Mac…」**，粘贴 `armil-pair:v1:...` 配对串即可连入，并在左下角主机列表一键切换多台 Mac。
3. 可选：在同一面板自定义本机显示名、配置 **远端 Mac 访问边界**（允许远端新增 / 重定位项目的根目录白名单与权限模式上限）、开启 **防休眠（`caffeinate -i -s`）** 与 **Push Relay（`ntfy` / `Bark` / Webhook）**。

### 4. 常用运维与测试命令

```bash
# 查看/轮换令牌、管理已配对设备与主机身份
# （rotate 默认保留已配对手机与远端 Mac，加 --all 全量吊销）
pnpm center:token devices
pnpm center:token rotate
pnpm center:token revoke-device <deviceId>
pnpm center:token reset-host-identity [--revoke-devices]

# 健康检查与数据备份
pnpm center:health
pnpm center:backup

# 一站式签名构建、安装 Armil.app 到 ~/Applications，并按需平滑重启本机核心
pnpm app:deploy

# 全量测试与功能地图防漂移校验
pnpm test
pnpm map:check
```

把核心迁到另一台常开主机（`pnpm center:migrate`）与服务器部署见 [docs/deployment.md](docs/deployment.md)。

---

## 版本与发布

- 首个正式版本为 **1.0.0**，各版本说明与 DMG 安装包见 [GitHub Releases](https://github.com/ll7224/Armil/releases)。Core（根目录 `package.json`）与 macOS 桌面端（`desktop/`）使用同一版本号。
- 面向其他 Mac 分发的 `.dmg` 内置自包含 Armil Core 与可移植 Apple Silicon（`arm64`）Node 运行时，拖入「应用程序」即开即用（ad-hoc 签名、不嵌入开发者身份、未公证；首次运行请在「系统设置 → 隐私与安全性」允许打开，或执行 `xattr -dr com.apple.quarantine /Applications/Armil.app`）。
- 数据库迁移只追加、不回退：旧版本代码打不开新版本的数据库，升级前建议先 `pnpm center:backup`。
- 移动端与远端桌面协议 `/api/v1/*` 只做向后兼容的增量扩展，已安装的旧版客户端可继续使用。

---

## 仓库结构

```text
Armil/
├── src/
│   ├── task-center/        # Armil Core：SQLite 状态机、HTTP/SSE API、多 Agent 编排、Worktree、交接与协作、多主机身份与三主体隔离鉴权
│   │   └── engines/        # 开放式 Agent 注册表：4 协议驱动与 33 款内置预设
│   └── ...                 # 旧飞书机器人模式入口与 MCP 工具服务（Deprecated）
├── desktop/                # Armil macOS 桌面端（Tauri 2 + TypeScript Web UI + Keystone Joint 图标）
├── docker/worker/          # 本机会话 relay（agent-os-relay）与按轮快照（local-snapshots.cjs）；其余为 Deprecated 容器镜像
├── config/                 # 核心配置模板（task-center.local.example.json 等）
├── scripts/                # 桌面构建、部署（ops/deploy-app.sh）、协作 CLI（cockpit/yanshi-collab*）与运维脚本
├── deploy/                 # nginx / systemd 部署示例
├── docs/                   # 功能地图（feature-map/）、设计规格、部署手册与归档文档
└── tests/                  # 单元测试、端到端集成测试与功能地图防漂移校验
```

---

## 延伸文档

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/cockpit-quickstart.md](docs/cockpit-quickstart.md) | 本机驾驶舱快速上手与执行边界 |
| [docs/feature-map/README.md](docs/feature-map/README.md) | 活功能地图：各功能域的架构不变量、代码导航、验证命令与踩坑记录（参与开发先读） |
| [desktop/PRODUCT.md](desktop/PRODUCT.md) & [desktop/DESIGN.md](desktop/DESIGN.md) | 产品能力边界、设计原则与视觉规范 |
| [CONTEXT.md](CONTEXT.md) | 任务中心与驾驶舱核心领域术语表 |
| [SETUP.md](SETUP.md) | 本机模式（BYOS）多账号池与合规边界；后半为旧 Bot 部署流程 |
| [docs/deployment.md](docs/deployment.md) | 部署到常开服务器、运维命令与跨主机迁移 / 回退 |
| [ll7224/armil-ios](https://github.com/ll7224/armil-ios) | 独立开源 iOS 伴侣端（SwiftUI、Protocol Contract、XcodeGen 自签） |

**归档（Deprecated 隔离区，仅维护历史功能时参考）**

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/agent-connections.md](docs/agent-connections.md) | 工厂 Agent 的模型连接、API Key / 中转与定价接入 |
| [docs/remote-workers.md](docs/remote-workers.md) | Docker 容器与远端 Worker 机器配置 |
| [docs/approval-policies.md](docs/approval-policies.md) | 工厂门禁审批规则与总管代办边界 |
| [docs/personal-coordination.md](docs/personal-coordination.md) | 总协调对话、运行中纠正与跨项目任务关系 |
| [docs/legacy-feishu.md](docs/legacy-feishu.md) | 旧独立飞书机器人模式完整中英文指南 |

---

## English Overview

**Armil** is a local-first orchestration core and cockpit for running coding agents on your Mac. Four protocol drivers (Claude Code `stream-json`, Codex `app-server`, ACP and Pi RPC) cover **33 built-in agent presets** — **Claude Code**, **OpenAI Codex**, **Antigravity `agy`**, Gemini CLI, Qwen Code, Kimi CLI, Cursor CLI, GitHub Copilot CLI, OpenCode, Pi and more — plus custom ACP / Pi RPC agents. It ships with two native clients:

- **Armil for macOS (`desktop/`, Tauri 2)**: Your primary local cockpit and root of trust. An Agent Access Center to scan, install and upgrade agent CLIs with isolated multi-account pools; local/worktree sessions with turn-by-turn diffs; a Follow-Up Dock to queue or steer messages while an agent is running; a split workbench with file tree, editor and diff; Goal Mode; in-place agent handoff; **Autonomous Collaboration 3.0** (delegated sub-sessions over a File-Box CLI or local MCP, independent delivery review, delivery receipts that name unresolved findings, and hard safety guardrails that hold even under `bypassPermissions`); and **Multi-Host Switching & Cross-Mac Remote Cockpit** — manage multiple Macs from one host switcher with live latency & attention counts, pair another Mac over Tailscale Serve HTTPS via 2-minute `armil-pair:v1:...` bundles (`remote_desktop` scope with server-side SSE projection, `403 HOST_ADMIN_ONLY` isolation, optional remote project root allowlists & permission caps, and `hostId`-aware deep links & native notifications). Plus mobile pairing, keep-awake and push relay settings.
- **Armil for iOS ([`ll7224/armil-ios`](https://github.com/ll7224/armil-ios), SwiftUI iOS 17+)**: An open-source remote companion that connects directly to your Mac Core over **Tailscale Serve HTTPS** — no third-party cloud relay. Built around a **Focus Stack** workflow with center-origin slide-to-confirm rails, structured question cards, live model/effort/agent switching, diff review, per-device revocable Keychain tokens (`mobile:<deviceId>`) with server-side SSE filtering, and redacted Push Relay notifications (`ntfy` / `Bark` / Webhook, carrying `&host=<hostId>` deep links).

The former factory pipeline (Docker / remote workers, PR / CI gates), the coordination lobby and the legacy Feishu bots are **deprecated** and scheduled for removal; the local cockpit needs no Docker, GitHub App or model proxy. Release notes and Apple Silicon (`arm64`, ad-hoc signed) `.dmg` builds live on [GitHub Releases](https://github.com/ll7224/Armil/releases); 1.0.0 is the first stable release.

### Quick Start (macOS Local Cockpit)

- **Zero-setup DMG (recommended)**: Download the Apple Silicon (`arm64`, macOS `13.5+`) `.dmg` from [GitHub Releases](https://github.com/ll7224/Armil/releases), drag `Armil.app` to Applications, and open it (first launch on an unnotarized ad-hoc build requires System Settings → Privacy & Security or `xattr -dr com.apple.quarantine /Applications/Armil.app`). `Armil.app` bundles a self-contained Armil Core and portable Node runtime — no Node/pnpm install, git clone, or manual token setup required to launch the cockpit and add local folders (third-party Agent CLIs such as Claude Code / Codex / `agy` are still installed via each vendor's standalone installer, Homebrew, or local `npm`).
- **From source (development / external Core)**:

```bash
git clone https://github.com/ll7224/Armil.git
cd Armil
pnpm install
cp config/task-center.local.example.json config/task-center.json

# Terminal 1 — start Armil Core and copy the printed admin token
pnpm start:center

# Terminal 2 — launch the macOS desktop app (or run `pnpm desktop:dmg` to package a self-contained DMG)
pnpm desktop:dev
```

To connect another Mac or pair your iPhone, open **Core connection → Pair & manage devices…** on the host Mac, copy the `tailscale serve --bg http://127.0.0.1:<actual-port>` command generated for the running Core (default port `7420`, or the fallback port shown in the Core connection menu if `7420` was already in use), and then generate either a 2-minute QR code for [`Armil for iOS`](https://github.com/ll7224/armil-ios) or a remote Mac pairing bundle (`armil-pair:v1:...`) to paste under **Core connection → Add remote Mac…**.

---

## License

Released under the [ISC License](package.json).
