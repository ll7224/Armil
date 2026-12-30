# Armil / 偃师 Feature Map（功能导航与防漂移总索引）

> **定位**：面向冷启动 Agent 与工程师的**活系统地图**。按**当前业务功能**而非文件路径或历史切片编号组织；既负责代码与架构导航（防漂移），也提供运行时到达与验证路径。
>
> **使用铁律**：动手改任何功能前，先在下表命中 **1～2 篇 Active 切片**精读其「架构不变量」「代码导航（含巨型 Hub 锚点）」「验证配方」。

---

## 1. 系统分层与单一事实来源

```text
多端界面层   macOS 桌面端 (desktop/ Tauri 2)  |  独立 iOS 伴侣 (armil-ios, /api/v1/*)
                               │ HTTP JSON + SSE（增量字段向后兼容）
控制核心层   src/task-center/ (常驻进程，SQLite 唯一事实来源，单核心进程身份锁)
  └── Active 主线：本机驾驶舱 (executor: local) + 4 协议多引擎驱动 + Worktree + 自主协作 + 多主机/移动端配对
本机执行层   detached scripts/cockpit/agent-os-relay (--local) + scripts/cockpit/local-snapshots.cjs + File-Box/stdio MCP
```

- **领域术语唯一真源**：[CONTEXT.md](../../CONTEXT.md)（新代码/文档/提示词词汇冲突时先核对这里）
- **视觉与交互铁律**：[desktop/DESIGN.md](../../desktop/DESIGN.md)（苹果极简、90/10 中性色、Geist、4px 栅格、Reicon、真实渲染验收）
- **机械防漂移校验**：`pnpm map:check`（已接入 `pnpm test`，见 `tests/feature-map.test.mjs`），守卫零死链、源码 100% 归属、巨型 Hub 符号锚点、`active → deprecated` 单向依赖棘轮与体积预算。

---

## 2. Active 核心功能路由表（15 篇，按需只读 1～2 篇）

### A. 驾驶舱主线（Cockpit）

| 功能切片 | 一句话职责 | 遇到这些需求 / 症状时读它 |
|---|---|---|
| [interactive-performance](./features/interactive-performance.md) | 安装版交互性能 | 核心首屏慢、发送后不更新、历史分段缓存与回退 |
| [cockpit-sessions](./features/cockpit-sessions.md) | 会话生命周期、增量 SSE、权限/模型/本地命令与终端交出接回 | 新建/追加/打断/验收/归档、SSE 卡顿断流、审批或提问卡片、`/compact` 本地命令、终端交出接回、日志回放恢复 |
| [cockpit-steward](./features/cockpit-steward.md) | 管家：跨项目概览、直派、托管与验收依据 | 授权、待决定与待核验、意图草稿、跟踪收回、受信检查与验收依据 |
| [cockpit-engines-and-accounts](./features/cockpit-engines-and-accounts.md) | 开放 4 协议多引擎、CLI 扫描安装、多账号池与进程治理 | 接入新 CLI/Preset/自定义 ACP/Pi-RPC、账号切换/5H7D 额度/429 轮换、Magpie 配置变更、空闲休眠与残留进程 |
| [cockpit-projects-and-worktrees](./features/cockpit-projects-and-worktrees.md) | 本地多项目热管理、Local/Worktree、按轮快照 Diff 与卸载复水 | 添加/重定位/移除本地文件夹、新建 Worktree、按轮或累计 Diff、卸载冻结/复水/应用回本地/建分支、钩子与清理 |
| [cockpit-workbench-and-inputs](./features/cockpit-workbench-and-inputs.md) | 右侧分屏工作台、文件链接外部打开、附件管线、技能与 `/` 菜单 | 文件树/CodeMirror 编辑与 409 冲突、打开方式/右键菜单、访达与 IDE 行列跳转、多终端、附件、外部技能过滤与 `/` 胶囊 |
| [cockpit-mcp](./features/cockpit-mcp.md) | 全 Agent 原生 MCP 能力矩阵、安全写回与双宿主桌面工作区 | 33 引擎原生 MCP 盘点/启停/增改删、无损 TOML/JSON/YAML 编辑、乐观锁 409、全链脱敏与 `admin-only` 隔离 |
| [cockpit-preview-and-ports](./features/cockpit-preview-and-ports.md) | 会话输出与本机监听端口、独立预览窗和工作台控制 | `lsof` 工作区归属、`:5173` 与 `⌘⌥B`、视口与导航、静态 HTML 沙箱、截图加入草稿、切机清理、远端只复制 |
| [cockpit-goal-mode](./features/cockpit-goal-mode.md) | 三引擎原生目标模式、Goal Dock Bar 与预算恢复 | `/goal` 或 `◎ 目标` 开关、Codex 暂停/预算提额、Claude Stop hook、agy 标记剥离与清除、目标超长时提醒 |
| [cockpit-handoff-and-collaboration](./features/cockpit-handoff-and-collaboration.md) | 快照转交、本会话交接、File-Box/MCP 自主协作（v1～v4） | 「交给…」快照转交、本会话原地交接与能力预检、`⇄ 协作`/交付复核、v4 全流程闭环与方案审批、子会话透视与四大安全红线 |
| [cockpit-collaboration-brain](./features/cockpit-collaboration-brain.md) | 自主协作 v5 自适应路由、快循环画像与 Dream Mode 协作大脑（RSI） | L0～L3 动态分档、运维直通豁免、软认证冷却、规则知识库与离线回放门禁、Dream Mode 设置与右侧「协作认知」抽屉 |

### B. 平台底座（Platform & Ops）

| 功能切片 | 一句话职责 | 遇到这些需求 / 症状时读它 |
|---|---|---|
| [unattended-intake-queue](./features/unattended-intake-queue.md) | 24 小时异步任务队列、项目路由规则、出站 Webhook 与入队 CLI | 外部需求入队、群聊/仓库锚定项目、并发与暂停控制、出站 HMAC Webhook 回调、飞书/GitLab 外部桥接 |
| [mobile-companion-and-pairing](./features/mobile-companion-and-pairing.md) | 双主体令牌与 `DESKTOP_ONLY`、二维码/Tailscale 配对、防休眠与推送 | 手机扫码配对、设备令牌吊销、移动端 `403 DESKTOP_ONLY`、家机 `caffeinate`、Push Relay 与桌面活跃静默 |
| [desktop-shell-and-ux](./features/desktop-shell-and-ux.md) | Tauri 2 Rust 桥、连接切换、通知、滚动锚定与视觉渲染规范 | macOS 钥匙串/深链接/原生通知、切换核心、会话滚动跳动、弹窗合规（禁 `confirm`）、签名与 `DESIGN.md` 视觉验收 |
| [core-runtime-storage-and-ops](./features/core-runtime-storage-and-ops.md) | 核心装配、SQLite 迁移、单核心锁、平滑重启、保留清理与部署 | 数据库迁移、单核心锁、`/api/v1/health` 自省与一键重启核心、旧核心降级、`app:deploy`、防漂移脚本与保留清理 |

---

## 3. 公共运行时前置条件与全量回归扫查顺序

- **启动本地核心**：`pnpm start:center`（默认 `127.0.0.1:7420`，读 `config/task-center.json` 或 `TASK_CENTER_CONFIG`；参考 `config/task-center.local.example.json`）。
- **启动桌面端**：开发态 `pnpm desktop:dev`；前端打包校验 `pnpm --filter agent-os-desktop build`；签名构建部署 `pnpm app:deploy`。
- **单测与防漂移**：单域用切片第 5 节的精准 `npx tsx --test ...`；共享底座改动后跑完整 `pnpm test` + `pnpm map:check` + `pnpm build`。
- **全量回归扫查顺序（大改动 / 发版前）**：
  1. `core-runtime-storage-and-ops`（核心启停、迁移、健康自省、`map:check`）
  2. `cockpit-engines-and-accounts`（引擎扫描、驱动与账号池）
  3. `cockpit-projects-and-worktrees`（本地项目、Worktree 快照与 Diff）
  4. `cockpit-sessions` → `cockpit-steward`（会话收发、回放、权限、恢复与管家托管）
  5. `cockpit-workbench-and-inputs` → `cockpit-mcp` → `cockpit-preview-and-ports` → `cockpit-goal-mode` → `cockpit-handoff-and-collaboration`
  6. `mobile-companion-and-pairing` → `desktop-shell-and-ux`（真机/WKWebView 亮暗与窄窗渲染验收）

---

## 4. 后续开发文档落位规范

- **活文档按功能模块（原地覆盖）**：现态事实一律沉淀回 `docs/feature-map/features/<domain>.md`；横切术语进 `CONTEXT.md`，视觉铁律进 `desktop/DESIGN.md`。
- **过程文档按时间（只读归档）**：仅中大型需求或排障产出设计稿（`docs/superpowers/specs/YYYY-MM-DD-*.md`）、切片计划（`docs/plans/`）、验收证据（`docs/acceptance/`）与排障记录（`docs/diagnostics/`），合入后冻结并在切片 `specs` 挂接。
- **禁止平铺散文档**：不再往 `docs/` 根目录新增单功能 `.md`，也不往 `CLAUDE.md` 或 `desktop/PRODUCT.md` 追加流水账。
