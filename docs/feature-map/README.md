# Armil / 偃师 Feature Map（功能导航与防漂移总索引）

> **定位**：面向冷启动 Agent 与工程师的**活系统地图**。按**当前业务功能**而非文件路径或历史切片编号组织；既负责代码与架构导航（防漂移），也提供运行时到达与验证路径。
>
> **使用铁律**：动手改任何功能前，先在下表命中 **1～2 篇 Active 切片**精读其「架构不变量」「代码导航（含巨型 Hub 锚点）」「验证配方」；**日常驾驶舱开发不要阅读 Deprecated 隔离区切片**。

---

## 1. 系统分层与单一事实来源

```text
多端界面层   macOS 桌面端 (desktop/ Tauri 2)  |  独立 iOS 伴侣 (armil-ios, /api/v1/*)
                               │ HTTP JSON + SSE（增量字段向后兼容）
控制核心层   src/task-center/ (常驻进程，SQLite 唯一事实来源，单核心进程身份锁)
  ├── Active 主线：本机驾驶舱 (executor: local) + 4 协议多引擎驱动 + Worktree + 自主协作 + 移动端配对
  └── Deprecated 隔离区（待剥离，受单向依赖棘轮守卫）：工厂流水线/容器/总协调 + 飞书/旧多 Bot
本机执行层   detached docker/worker/agent-os-relay (--local) + local-snapshots.cjs + File-Box/stdio MCP
```

- **领域术语唯一真源**：[CONTEXT.md](../../CONTEXT.md)（新代码/文档/提示词词汇冲突时先核对这里）
- **视觉与交互铁律**：[desktop/DESIGN.md](../../desktop/DESIGN.md)（苹果极简、90/10 中性色、Geist、4px 栅格、Reicon、真实渲染验收）
- **机械防漂移校验**：`pnpm map:check`（已接入 `pnpm test`，见 `tests/feature-map.test.mjs`），守卫零死链、源码 100% 归属、巨型 Hub 符号锚点、`active → deprecated` 单向依赖棘轮与体积预算。

---

## 2. Active 核心功能路由表（9 篇，日常开发按需只读 1～2 篇）

### A. 驾驶舱主线（Cockpit）

| 功能切片 | 一句话职责 | 遇到这些需求 / 症状时读它 |
|---|---|---|
| [cockpit-sessions](./features/cockpit-sessions.md) | 会话生命周期、增量 SSE、权限/模型/本地命令与终端交出接回 | 新建/追加/打断/验收/归档、SSE 卡顿断流、审批或提问卡片、`/compact` 本地命令、终端交出接回、日志回放恢复 |
| [cockpit-engines-and-accounts](./features/cockpit-engines-and-accounts.md) | 开放 4 协议多引擎、CLI 扫描安装、多账号池与进程治理 | 接入新 CLI/Preset/自定义 ACP/Pi-RPC、账号切换/5H7D 额度/429 轮换、Magpie 配置变更、空闲休眠与残留进程 |
| [cockpit-projects-and-worktrees](./features/cockpit-projects-and-worktrees.md) | 本地多项目热管理、Local/Worktree、按轮快照 Diff 与卸载复水 | 添加/重定位/移除本地文件夹、新建 Worktree、按轮或累计 Diff、卸载冻结/复水/应用回本地/建分支、钩子与清理 |
| [cockpit-workbench-and-inputs](./features/cockpit-workbench-and-inputs.md) | 右侧分屏工作台、文件链接外部打开、附件管线、技能与 `/` 菜单 | 右侧文件树/CodeMirror 编辑与 409 冲突、路径安全边界、粘贴/拖放图片附件、本机技能刷新与 `/` 胶囊菜单 |
| [cockpit-goal-mode](./features/cockpit-goal-mode.md) | 三引擎原生目标模式、Goal Dock Bar 与预算恢复 | `/goal` 或 `◎ 目标` 开关、Codex 暂停/预算提额、Claude Stop hook、agy 标记剥离与清除、目标超长时提醒 |
| [cockpit-handoff-and-collaboration](./features/cockpit-handoff-and-collaboration.md) | 快照转交、本会话交接、File-Box/MCP 自主协作（v1/v2/v3） | 「交给…」快照转交、本会话原地交接与能力预检、`⇄ 协作`/交付复核、子会话透视、四大安全红线与故障接力 |

### B. 平台底座（Platform & Ops）

| 功能切片 | 一句话职责 | 遇到这些需求 / 症状时读它 |
|---|---|---|
| [mobile-companion-and-pairing](./features/mobile-companion-and-pairing.md) | 双主体令牌与 `DESKTOP_ONLY`、二维码/Tailscale 配对、防休眠与推送 | 手机扫码配对、设备令牌吊销、移动端 `403 DESKTOP_ONLY`、家机 `caffeinate`、Push Relay 与桌面活跃静默 |
| [desktop-shell-and-ux](./features/desktop-shell-and-ux.md) | Tauri 2 Rust 桥、连接切换、通知、滚动锚定与视觉渲染规范 | macOS 钥匙串/深链接/原生通知、切换核心、会话滚动跳动、弹窗合规（禁 `confirm`）、签名与 `DESIGN.md` 视觉验收 |
| [core-runtime-storage-and-ops](./features/core-runtime-storage-and-ops.md) | 核心装配、SQLite 迁移、单核心锁、平滑重启、保留清理与部署 | 数据库迁移、单核心锁、`/api/v1/health` 自省与一键重启核心、旧核心降级、`app:deploy`、防漂移脚本与保留清理 |

---

## 3. Deprecated 隔离区（2 篇，日常跳过，专作隔离墙与拆卸地图）

> 存量跨边界依赖固化在 [quarantine-baseline.json](./quarantine-baseline.json)，严禁新增 `active → deprecated` 依赖。

| 隔离切片 | 冻结范围与用途 |
|---|---|
| [deprecated-factory-and-coordination](./features/deprecated-factory-and-coordination.md) | 工厂流水线、门禁、Docker/远端 Worker、双代理、总协调与大厅；含防误删预警（`agent-os-relay` / `local-snapshots.cjs` / `usage-format.ts`）与解耦清单 |
| [deprecated-feishu-and-legacy-bot](./features/deprecated-feishu-and-legacy-bot.md) | 任务中心飞书通道与旧 `src/{index,im,core,cli,app,mcp}/` 多 Bot 进程；含 `process-identity.ts` 迁出指引 |

---

## 4. 公共运行时前置条件与全量回归扫查顺序

- **启动本地核心**：`pnpm start:center`（默认 `127.0.0.1:7420`，读 `config/task-center.json` 或 `TASK_CENTER_CONFIG`；参考 `config/task-center.local.example.json`）。
- **启动桌面端**：开发态 `pnpm desktop:dev`；前端打包校验 `pnpm --filter agent-os-desktop build`；签名构建部署 `pnpm app:deploy`。
- **单测与防漂移**：单域用切片第 5 节的精准 `npx tsx --test ...`；共享底座改动后跑完整 `pnpm test` + `pnpm map:check` + `pnpm build`。
- **全量回归扫查顺序（大改动 / 发版前）**：
  1. `core-runtime-storage-and-ops`（核心启停、迁移、健康自省、`map:check`）
  2. `cockpit-engines-and-accounts`（引擎扫描、驱动与账号池）
  3. `cockpit-projects-and-worktrees`（本地项目、Worktree 快照与 Diff）
  4. `cockpit-sessions`（三引擎会话收发、流式回放、权限与恢复）
  5. `cockpit-workbench-and-inputs` → `cockpit-goal-mode` → `cockpit-handoff-and-collaboration`
  6. `mobile-companion-and-pairing` → `desktop-shell-and-ux`（真机/WKWebView 亮暗与窄窗渲染验收）

---

## 5. 后续开发文档落位规范

- **活文档按功能模块（原地覆盖）**：新功能/重构/修坑的现态事实一律沉淀回 `docs/feature-map/features/<domain>.md`（新独立域或原切片逼近 10 KB 时新建切片并补本页路由）；横切术语进 `CONTEXT.md`，视觉铁律进 `desktop/DESIGN.md`。
- **过程文档按时间（只读归档）**：仅中大型需求或疑难排障产出设计稿（`docs/superpowers/specs/YYYY-MM-DD-*.md`）、切片计划（`docs/plans/`）、验收证据（`docs/acceptance/`）与排障记录（`docs/diagnostics/`）；小改不新建过程文档，合入后冻结为历史档案并在对应切片 frontmatter `specs` 挂接溯源。
- **禁止平铺散文档**：不再往 `docs/` 根目录新增单功能说明 `.md`（仅保留对外 `cockpit-quickstart.md` / `deployment.md`），也不往 `CLAUDE.md` 或 `desktop/PRODUCT.md` 追加迭代流水账。
