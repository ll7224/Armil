# Armil / 偃师驾驶舱：核心版本自动感知、一键平滑重启与开源托管更新设计方案

日期：2026-12-09

状态：`CR-01`～`CR-04` 代码实现与全量自动化回归已完成（含前后端双端类型检查、59 条单测/JSDOM、21 条 HTTP E2E、23 条 Tauri Rust 单测与 Vite 构建验证）；真机打包签名 `Armil.app` 与 `launchd` 一键重启接回闭环待用户实测 HITL。`CR-05`（App 内嵌 Managed Sidecar Core）保留为中长期开源里程碑。配套垂直实施切片见 [2026-12-09-core-version-sync-and-restart-slices.md](../../plans/2026-12-09-core-version-sync-and-restart-slices.md)。

---

## 1. 背景、痛点与产品目标

### 1.1 真实痛点（来自协作 2.0 部署实测）

当前 Armil 桌面端（Tauri macOS App）与任务中心核心（`src/task-center/main.ts`）分离运行。这一架构在工程上具备极高的崩溃隔离性与休眠接回能力（核心崩溃不拖垮独立 `relay.cjs` 子进程），但在版本发布和日常升级中暴露出三类明显体验断层：

1. **版本错配无感知，导致静默失败或界面闪烁**：
   - 当桌面端升级到新版并携带新 API 字段（如协作 2.0 的 `strategyScope: 'turn'`），而后台 `local.agent-os.core` 仍停留在旧版进程时，旧核心的 Zod `.strict()` 校验会直接返回 `400`，前端乐观更新随后立刻回滚，用户肉眼看到的是“点了按钮亮一下又弹回去”，完全不知道原因在于核心尚未重启。
   - `/api/v1/health` 目前只返回 `ok: true` 与 `protocolVersion`，缺少核心版本、数据库 schema 版本、构建 commit 与托管模式等自省元信息。
2. **缺少界面内「一键重启核心」能力**：
   - 此前无论是修改需要重启生效的配置（`SetupSnapshot.restartRequired`），还是更新了新版本代码，都必须让用户打开终端手动敲 `launchctl kickstart -k gui/$(id -u)/local.agent-os.core` 或杀进程重拉，对开源普通用户门槛过高。
3. **版本发布与未来开源分发缺少“更新即同步重启核心”的闭环**：
   - 本地部署只构建替换 `Armil.app` 而不顺带处理核心进程，容易忘记重启；
   - 面向未来开源分发（DMG / 应用内自动更新），普通用户更期望下载安装新版 App 或点击「更新并重启」后，底层核心自动随版本平滑升级重启，零终端介入。

### 1.2 核心设计目标

1. **自动感知、清晰告知、永不静默闪烁**：桌面端自动比对自身期望版本与运行中核心的真实版本/磁盘变更，版本落后时在顶栏清晰提示；在用户尚未重启的过渡窗口期内，前端对已知增量字段自动降级兼容。
2. **界面一键平滑重启，防误触且跨形态通用**：提供统一、安全的「重启核心」按钮——无运行中会话一键直达，有运行中会话弹轻量行内确认；同时兼容 `launchd`、`systemd`、Docker、手动终端启动以及“旧核心尚无重启接口”的首次平滑升级。
3. **短中长期平滑演进**：
   - **短期（当前前后端分离部署）**：落地版本检测 + 界面一键重启 + 旧核心兼容降级 + 一键发布部署脚本（构建签名 `Armil.app` + 安装 + 自动重启验活核心）；
   - **中长期（面向开源用户安装包）**：将核心演进为 App 内嵌托管进程（Tauri Sidecar），随 App 安装与更新自动启停和同步升级，同时完整保留“连接独立/远端核心”的高级模式。

---

## 2. 已确认的设计决策（R1～R8）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| **R1** | 范围纳入 | 一并规划并分层落地：① 版本自动感知与旧核心兼容降级；② 界面一键重启核心与运行中会话护栏；③ 标准发布部署脚本 + 面向开源的 App 内嵌 Sidecar 核心架构路线。 |
| **R2** | 防误触确认策略 | **无运行中会话时点击直接重启；当前存在运行中会话时弹出轻量行内确认**（明确展示正在运行的会话数量与说明，支持「立即重启」或「稍后再说」）。 |
| **R3** | 权限与安全边界 | 核心重启属于高权限本机控制动作，**仅允许桌面管理员令牌调用，移动端设备令牌（`aos_dev_*`）在 HTTP 层强制拦截返回 `403 DESKTOP_ONLY`**。 |
| **R4** | 跨平台重启协议 | 优先使用平台无关的核心 HTTP 优雅退出重启接口 `POST /api/v1/core/restart`（核心返回 `202` 后执行既有 `shutdown('API_RESTART')`，由 `launchd` / `systemd` / Docker / Sidecar 宿主自动拉起新版本）；非托管手动启动（`managedBy: 'manual'`）拒绝自杀并给出可复制重启命令。 |
| **R5** | 首次升级鸡生蛋兜底 | 当桌面端连接同机回环旧核心且 `POST /api/v1/core/restart` 返回 `404` 时，macOS Tauri 外壳提供窄白名单命令 `restart_local_launchd_core`（仅允许针对固定标签 `local.agent-os.core` 执行 `launchctl kickstart -k`），消除首次升级死结。 |
| **R6** | 磁盘代码变更感知 | 核心启动时快照自身包版本、`LATEST_SCHEMA_VERSION` 与源码/Git HEAD 标识；运行时定期/按需比对磁盘 `package.json` / `.git/HEAD`（或构建清单）与启动快照，一旦发现磁盘代码已更新（如 `git pull` 完成但进程未重启），自动标出 `codeUpdatePending: true`。 |
| **R7** | 旧核心兼容降级 | 桌面端针对新版本可选增量字段（首期含协作 2.0 `strategyScope` / `returnAfterTurn`）在命中旧核心 `400` 未知字段错误时自动剥离重发，不再静默回滚闪烁，同时触发版本升级横幅引导重启核心。 |
| **R8** | 开源一体化方向 | 面向开源普通用户引入 **Managed Sidecar Core** 模式：App 启动时按需拉起随包分发的同版本核心运行时，App 更新重启时自动优雅替换旧核心并完成 SQLite 自动迁移，且保留“切换至外部/远端核心”能力。 |

---

## 3. 版本感知与自省协议设计

### 3.1 核心 `/api/v1/health` 扩展（`src/task-center/http.ts` & `src/task-center/core-runtime.ts`）

新增轻量模块 `src/task-center/core-runtime.ts`，在核心启动时采集运行时快照，并按需提供轻量磁盘状态检测（带 5 秒缓存避免频繁 I/O）：

```ts
export type CoreManagedBy = 'launchd' | 'systemd' | 'sidecar' | 'docker' | 'manual';

export interface CoreRuntimeMeta {
  coreVersion: string;           // package.json version（如 "1.0.0"）
  schemaVersion: number;         // LATEST_SCHEMA_VERSION（如 65）
  buildCommit?: string;          // 启动时读取的 git HEAD 短哈希或构建清单 commit
  startedAt: string;             // 核心进程启动 ISO 时间
  pid: number;                   // 当前核心进程 PID（供前端判断重启前后是否已切换为新进程）
  managedBy: CoreManagedBy;      // 托管模式探测结果
  canSelfRestart: boolean;       // managedBy !== 'manual'（允许经 API 优雅退出由宿主拉起）
  configRestartRequired: boolean;// 原有 SetupSnapshot.restartRequired 汇总
  codeUpdatePending: boolean;    // 磁盘上的代码 commit 或包版本较启动快照已发生变化
  diskCommit?: string;           // 磁盘当前最新 commit（仅在 codeUpdatePending 时提供）
}
```

**托管模式 `managedBy` 探测规则（零外部命令依赖，纯环境变量/特征探测）**：
1. 若 `process.env.ARMIL_MANAGED_BY === 'sidecar'` → `'sidecar'`；
2. 若 `process.env.INVOCATION_ID` 存在（Linux systemd 标准注入） → `'systemd'`；
3. 若 `process.env.XPC_SERVICE_NAME` 存在且不为 `'0'` 且不以 `com.apple.Terminal` / `com.googlecode.iterm2` 等终端前缀开头（macOS `launchd` 托管进程特征），或存在显式 `ARMIL_MANAGED_BY=launchd` → `'launchd'`；
4. 若 `existsSync('/.dockerenv')` 或 `ARMIL_MANAGED_BY === 'docker'` → `'docker'`；
5. 其余情况 → `'manual'`（终端手动运行 `pnpm start:center`）。

> **增强建议**：在 `deploy/` 与 macOS LaunchAgent 模板中显式写入 `ARMIL_MANAGED_BY=launchd`（Linux systemd 模板写 `ARMIL_MANAGED_BY=systemd`），实现 100% 确定性识别，不完全依赖启发式环境变量。

**`/api/v1/health` 响应增量（完全向后兼容）**：
```json
{
  "ok": true,
  "protocolVersion": 1,
  "capabilities": {
    "mobilePairing": true,
    "keepAwake": true,
    "pushRelay": true,
    "collaborationV2": true,
    "coreRestart": true
  },
  "runtime": {
    "coreVersion": "1.0.0",
    "schemaVersion": 65,
    "buildCommit": "1b7eb9e",
    "startedAt": "2026-12-08T16:00:00.000Z",
    "pid": 42108,
    "managedBy": "launchd",
    "canSelfRestart": true,
    "configRestartRequired": false,
    "codeUpdatePending": false
  }
}
```

### 3.2 桌面端期望版本注入与失配判定（`desktop/vite.config.ts` & `desktop/src/core-sync.ts`）

- 在 `desktop/vite.config.ts` 中通过 `define` 在构建期静态注入：
  - `__ARMIL_DESKTOP_VERSION__`（`desktop/package.json` 版本）
  - `__ARMIL_EXPECTED_SCHEMA_VERSION__`（构建时静态读取 `src/task-center/db.ts` 的最新迁移版本号，或由共享常量导出）
  - `__ARMIL_BUILD_COMMIT__`（构建时 `git rev-parse --short HEAD`，无 git 时为空串）
- 新增纯函数模块 `desktop/src/core-sync.ts` 计算 `CoreUpdateBannerState`：
  1. **核心版本明显落后于桌面端**：`health.runtime` 缺失（旧核心）或 `health.runtime.schemaVersion < EXPECTED_SCHEMA_VERSION` 或 `!health.capabilities?.collaborationV2` → `reason: 'core_outdated'`，文案：「桌面端已更新，当前核心仍在运行旧版本，部分新功能需重启核心生效」；
  2. **磁盘源码已更新待重启**：`health.runtime.codeUpdatePending === true` → `reason: 'code_updated'`，文案：「检测到核心代码已更新（`buildCommit → diskCommit`），重启核心即可生效」；
  3. **配置修改待重启**：`health.runtime.configRestartRequired === true`（整合既有 `SetupSnapshot.restartRequired`）→ `reason: 'config_changed'`，文案：「核心接入配置已变更，重启核心后生效」；
  4. **桌面端落后于核心（极少见提示）**：`health.runtime.schemaVersion > EXPECTED_SCHEMA_VERSION` → 仅在菜单/设置处轻提示「核心版本较新，建议更新桌面端」，不弹重启核心横幅。

---

## 4. 「一键重启核心」全流程设计与安全护栏

### 4.1 后端接口：`POST /api/v1/core/restart`

- **鉴权与准入**：
  - 必须携带有效桌面管理员令牌；移动端令牌直接 `403 DESKTOP_ONLY`；
  - 请求体 `{ force?: boolean; reason?: string }`（`CoreRestartRequestSchema`）；
- **活跃运行态检查（对应 R2 防误触）**：
  - 核心查询当前处于 `running` 状态的本机会话列表（含活跃协作子任务计数）；
  - 若 `runningSessions.length > 0 && !body.force` → 返回 `409`：
    ```json
    {
      "error": "当前有 2 个会话正在执行中，确认要立即重启核心吗？",
      "code": "ACTIVE_SESSIONS_RUNNING",
      "runningSessions": [{ "workItemId": "...", "title": "...", "agentId": "..." }]
    }
    ```
  - 若 `!runtime.canSelfRestart`（即 `managedBy === 'manual'`）→ 返回 `409`：
    ```json
    {
      "error": "当前核心由终端手动启动，无法在进程退出后自动拉起，请在原终端重跑 pnpm start:center",
      "code": "CORE_MANUAL_MANAGED",
      "managedBy": "manual"
    }
    ```
- **安全优雅重启执行**：
  - 校验通过后，先发送 `202 Accepted`：
    ```json
    {
      "restarting": true,
      "previousPid": 42108,
      "previousStartedAt": "2026-12-08T16:00:00.000Z",
      "managedBy": "launchd"
    }
    ```
  - 监听 HTTP 响应 `finish`（加 `120ms` 兜底定时器）后调用既有 `shutdown('API_RESTART')`（安全关闭监听、释放 SQLite `core_lock`、保留独立 `relay.cjs` 子会话进程，以退出码 `0` 退出）；
  - 守护进程（`launchd` / `systemd` / Docker / Sidecar）自动拉起新版本核心，执行 SQLite 自动迁移并幂等接回各 `relay` 会话。

### 4.2 首次升级兜底：Tauri 窄白名单命令 `restart_local_launchd_core`

针对“当前核心仍运行在旧版本，根本还没有 `POST /api/v1/core/restart` 接口”的过渡期：
- 在 `desktop/src-tauri/src/lib.rs` 中新增受限命令 `restart_local_launchd_core()`（仅 macOS 编译生效）：
  - **严格零参数化**：不接收任何来自前端的命令名或服务标签，写死仅校验 `~/Library/LaunchAgents/local.agent-os.core.plist` 存在后，执行 `launchctl kickstart -k gui/<current_uid>/local.agent-os.core`；
  - 若该 plist 不存在则返回明确错误码 `LAUNCHD_PLIST_NOT_FOUND`，绝不执行任何其他外部命令。
- 前端仅在「当前核心地址为本机回环（`127.0.0.1` / `localhost`）且 `POST /api/v1/core/restart` 返回 `404`」时自动调用该 Tauri 兜底命令（远端核心则明确提示需在远端主机重启服务）。

### 4.3 前端交互与自动无感重连状态机

```mermaid
flowchart TD
    Trigger["触发入口：\n1) 顶栏版本失配/待重启提示条「一键重启核心」\n2) 顶栏菜单 / 设置页常驻「重启核心」"] --> CheckRunning{"前端本地检查\n是否有 running 会话？"}
    CheckRunning -->|"无 running 会话"| CallApi["直接调用 POST /api/v1/core/restart"]
    CheckRunning -->|"有 running 会话"| InlineConfirm["弹出轻量行内确认：\n当前 N 个会话正在运行，\n独立 relay 会尽量接回，但正在输出的一轮可能中断\n[立即重启核心] [稍后再说]"]
    InlineConfirm -->|"取消"| Idle["保持现状"]
    InlineConfirm -->|"确认"| CallApiForce["调用 POST /api/v1/core/restart { force: true }"]

    CallApi --> Resp{"响应结果"}
    CallApiForce --> Resp
    Resp -->|"409 ACTIVE_SESSIONS_RUNNING"| InlineConfirm
    Resp -->|"409 CORE_MANUAL_MANAGED"| ManualHint["提示手动重启命令\n(带一键复制)"]
    Resp -->|"404 且同机 Tauri"| LaunchdFallback["调用 Tauri 窄命令\nrestart_local_launchd_core()"]
    Resp -->|"202 Accepted"| Polling["进入「核心重启中…」状态\n每 500ms 轮询 GET /api/v1/health\n(最长 25s)"]
    LaunchdFallback --> Polling

    Polling -->|"新 pid 或新 startedAt 且 ok=true"| Reconnect["重新拉取全量快照 + 重连 SSE\n收起提示条 · 轻提示「核心已重启并就绪」"]
    Polling -->|"超时未就绪"| Timeout["提示重启超时，给「重试连接」与排障命令"]
```

**UI 落点（克制、不打断对话心流）**：
1. **顶栏非阻断提示条**：仅在检测到 `core_outdated` / `code_updated` / `config_changed` 时出现（支持单次临时收起 `×`，重开应用或版本再次变化时恢复），右侧直出主操作按钮 `重启核心`；
2. **顶栏核心菜单（与「切换核心」「断开连接」并列）**：常驻「重启核心」菜单项（旁边显示核心版本号/托管态），用户任何时候都能手动点；
3. **工厂设置页（`restartRequired` 提示区）**：把原有纯文字“保存后须重启核心”升级为直接附带「立即重启核心」按钮。

### 4.4 旧核心协作 PATCH 兼容降级（根治静默闪烁）

在 `desktop/src/ui/cockpit.ts` 的 `enqueueCollabPatch` 中：
- 维护按核心实例缓存的 `legacyCollabPatchHosts` 标记；
- 当 `PATCH /api/v1/stages/:id/collaboration` 包含 `strategyScope` 或 `returnAfterTurn` 且失败返回 `400`（识别 `Unrecognized key` 或当前核心 `capabilities.collaborationV2 !== true`）时：
  1. 自动剥离 `strategyScope` 与 `returnAfterTurn` 立即重发一次 1.0 兼容 PATCH；
  2. 切换策略立即成功落地、彻底消除点击闪烁弹回；
  3. 同步触发顶栏版本提示条（`core_outdated`），引导用户一键重启核心以解锁 2.0 完整单轮粒度与安全红线能力。

---

## 5. 发布更新与开源一体化演进路线

### 5.1 短期：标准一键部署脚本（`scripts/ops/deploy-app.sh` + `pnpm app:deploy`）

每次发布或本地构建更新，用一条标准命令取代零散手工步骤：
1. 校验主仓库工作区与当前分支（可选 `--pull` 自动 `git pull --ff-only`）；
2. 自动探测本机登录钥匙串有效的 `Apple Development` / `Developer ID` 证书并调用 `pnpm desktop:build` 构建签名 `Armil.app`；
3. 原子替换部署至 `~/Applications/Armil.app`（支持 `--app-dir` 覆盖）并执行 `codesign --verify --deep --strict` 校验；
4. 检查本机核心状态：
   - 若为 `launchd` 托管且无 `--no-restart-core`：在安全确认（或 `--force-restart-core`）后自动执行重启，轮询 `http://127.0.0.1:<port>/api/v1/health` 校验 `schemaVersion` 与新 `pid` 就绪；
   - 若正在进行中的会话不适合立即重启（如被 Agent 自身调用），通过 `--defer-core-restart` 跳过强杀并交由新版 `Armil.app` 启动后在顶栏直接呈现「一键重启核心」提示条；
5. 重新拉起新版 `Armil.app`。

### 5.2 中长期（开源正式版）：App 内嵌托管核心（Managed Sidecar Core）

为了让开源普通用户**下载一个 `.dmg` 拖进应用程序就能用，且未来点一次「更新并重启 Armil」就自动连带升级核心**，规划如下 Sidecar 架构（作为独立里程碑切片 `CR-05`）：

```mermaid
flowchart LR
    subgraph Bundle["Armil.app (开源一体化安装包)"]
        UI["Tauri Webview 前端\n(dist/)"]
        RustHost["Tauri Rust 宿主\nCoreSupervisor 生命周期管理"]
        Sidecar["内嵌 Core Runtime\n(预编译 dist/task-center + 内置 Node 运行时)"]
    end

    subgraph Modes["两种连接模式并存"]
        Managed["默认模式：本机内置核心\n随 App 启动/关闭/更新自动重启\nARMIL_MANAGED_BY=sidecar"]
        External["高级模式：连接外部/远端核心\n(launchd / systemd / 服务器 / Tailscale)"]
    end

    RustHost -->|"托管子进程\n自动端口+随机 token\n版本随 App 一致"| Sidecar
    UI --> Managed
    UI --> External
```

**关键架构约束与演进平滑性**：
1. **双模式零冲突**：
   - 默认模式（开源新用户零配置）：`Armil.app` 启动时先检查用户是否配置了外部核心地址；若未配置或选了「内置本机核心」，由 Rust `CoreSupervisor` 自动启动随包携带的同版本核心（数据目录默认 `~/Library/Application Support/Armil/core/`，与开发库隔离，并支持迁移向导）；
   - 高级/团队模式（现有开发者 & 远端核心用户）：通过「切换核心」指向任意本机 `launchd` 或远端 `systemd` 核心，关闭内置 Sidecar，完整沿用 `CR-01`～`CR-04` 的版本检测与远程/本机重启能力。
2. **应用内自动更新联动（Tauri Updater）**：
   - 开源后接入 GitHub Releases + `tauri-plugin-updater`；
   - 用户点击「更新并重启 Armil」时：下载校验新版 `.app` → `CoreSupervisor` 向旧内置核心发送优雅停机（确保 `core_lock` 释放、`relay.cjs` 保留存活）→ 安装新版并重启 App → 新版 App 自动拉起新版内置核心完成 SQLite 迁移并无缝接回所有会话。
3. **退出策略可配置**：
   - 提供设置项「关闭窗口时保持核心后台运行（推荐）」（默认开启，支持手机伴侣持续访问与长任务不中断；关闭时随 App 退出优雅停机）。

---

## 6. 风险、边界条件与测试策略

1. **避免重启死循环或竞态**：
   - 前端点击重启后立即加单飞锁 `coreRestarting = true` 禁用重复点击；
   - 后端 `POST /api/v1/core/restart` 若已处于 `shuttingDown`，幂等返回 `202` 而不重复触发关闭流程；
   - 轮询重连时必须校验 `nextHealth.runtime.pid !== previousPid || nextHealth.runtime.startedAt !== previousStartedAt`，避免读到旧进程退出前最后一次回包就误判为重启完成。
2. **运行中会话与 `relay.cjs` 兼容性**：
   - `main.ts` 既有的 `shutdown()` 不会杀死已 detached 的 `relay.cjs`，新核心启动时会自动对账接回并保持协作子任务幂等唤醒（已在 CD-02 / P1 #3 实测验证）。但正在流式输出的一轮可能出现短暂停顿或需断点续接，因此有活跃 `running` 会话时必须经行内二次确认。
3. **测试覆盖**：
   - 后端单测：`/api/v1/health` 元信息与 `managedBy` 探测、`codeUpdatePending` 磁盘变更检测、`POST /api/v1/core/restart` 鉴权（拒移动端 `403`）、运行中会话 `409` 护栏 + `force: true` 放行、`manual` 模式拒绝自杀；
   - 前端单测：`core-sync.ts` 全场景失配判定、旧核心 400 剥离 `strategyScope` 自动降级重试且无闪烁、重启状态机轮询校验新 `pid` 重连；
   - Tauri Rust 单测：验证 `restart_local_launchd_core` 严格写死服务标签且在缺失 plist 时安全报错。
