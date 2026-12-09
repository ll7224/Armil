# Armil / 偃师驾驶舱：核心版本自动感知、一键平滑重启与开源托管更新垂直实施切片计划

日期：2026-12-09

状态：`CR-01`～`CR-03` 全部完成并通过自动化验收，`CR-04` 自动化回归与文档同步已完成（真机打包 HITL 待实测）；`CR-05`（App 内嵌 Sidecar 核心）留待后续开源里程碑推进。

总设计：[Armil / 偃师驾驶舱：核心版本自动感知、一键平滑重启与开源托管更新设计方案](../superpowers/specs/2026-12-09-core-version-sync-and-restart-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付目标与切片依赖图

彻底消除“更新桌面端或代码后核心仍运行旧版导致静默报错/闪烁”以及“开源用户必须手动敲命令重启核心”的割裂体验，同时打通通往开源一体化安装包（App 内嵌 Sidecar 核心）的平滑演进路线。

切分为 5 个可独立验证、可独立合入的垂直切片（`CR-01`～`CR-05`）：

| 切片 | 可演示的端到端结果 | 类型 | 前置依赖 |
|---|---|---|---|
| **CR-01** | 核心运行时自省与安全重启控制面：`core-runtime.ts`（版本 / `LATEST_SCHEMA_VERSION` / `buildCommit` / `managedBy` / `codeUpdatePending` 磁盘变更检测）、`/api/v1/health` 扩展、桌面管理员专属 `POST /api/v1/core/restart`（运行中会话 `409` 护栏 + `force` + 拒移动端 `403` + 非托管拒自杀） | AFK | 无 |
| **CR-02** | 桌面端版本自动感知、旧核心降级兜底与一键重启 UI：Vite 构建期注入期望版本、`core-sync.ts` 失配判定、顶栏非阻断升级提示条 + 菜单/设置页常驻「重启核心」按钮（无活跃直启 / 有活跃行内确认 / 轮询新 `pid` 自动重连）、旧核心协作 PATCH 400 自动剥离降级消除闪烁 | AFK | CR-01 |
| **CR-03** | 首次升级兜底（Tauri 窄命令 `restart_local_launchd_core`）+ 标准一键发布部署脚本 `scripts/ops/deploy-app.sh`（`pnpm app:deploy`）：支持从无 `/core/restart` 的旧核心一键平滑升级，且后续发版一条命令完成构建签名、安装、核心重启与 `/health` 验活 | AFK + HITL | CR-02 |
| **CR-04** | 全量自动化回归、亮/暗主题提示条与行内确认弹窗浏览器实渲染、`launchd` 真机一键重启接回活跃会话闭环核验与文档同步（`PRODUCT.md` / `CLAUDE.md` / `CONTEXT.md`） | HITL | CR-03 |
| **CR-05** | **（中长期开源里程碑）** App 内嵌托管核心（Managed Sidecar Core）与 Tauri Updater 自动更新联动：内置预编译核心与 Node 运行时、Rust `CoreSupervisor` 生命周期管理、内置/外部双核心无缝切换、应用内更新自动平滑替换并重启核心 | AFK + HITL | CR-04 |

```mermaid
flowchart LR
    CR01["CR-01\n核心版本自省 /health\nPOST /api/v1/core/restart\n运行中会话 409 护栏"]
    CR02["CR-02\n桌面端版本失配横幅\n一键重启与新 PID 重连\n旧核心 PATCH 兼容降级"]
    CR03["CR-03\nTauri launchd 首次升级兜底\n标准 deploy-app.sh 脚本"]
    CR04["CR-04\n真机重启接回闭环\n全量回归与文档同步"]
    CR05["CR-05 (开源里程碑)\nApp 内嵌 Sidecar 核心\nUpdater 自动同步更新"]

    CR01 --> CR02 --> CR03 --> CR04 --> CR05
```

> **推进建议**：`CR-01`～`CR-04` 为当前架构下立竿见影的短平快闭环（改动聚焦、零破坏性）；`CR-05` 作为面向开源 DMG 分发的独立中期里程碑推进。

---

## CR-01：核心运行时自省与安全重启控制面

**用户故事**：任何客户端都能通过 `/api/v1/health` 准确获知核心运行的版本、Schema 版本、托管方式以及磁盘代码/配置是否已有更新待生效；桌面管理员可通过 `POST /api/v1/core/restart` 在安全护栏下触发核心优雅重启，而移动端和手动终端启动的场景均受严格保护。

**前置依赖**：无（可立即开工）

### 实现范围（垂直贯穿）

1. **核心运行时自省模块（新增 `src/task-center/core-runtime.ts`）**：
   - 启动时采集不可变启动快照：`coreVersion`（读 `package.json`）、`schemaVersion`（`LATEST_SCHEMA_VERSION`）、`buildCommit`（优先读环境变量/构建清单，其次只读 `.git/HEAD` 指向的短哈希，无 `.git` 时优雅省略）、`startedAt`、`pid`、`managedBy`（`sidecar` / `systemd` / `launchd` / `docker` / `manual`，优先认 `ARMIL_MANAGED_BY` 环境变量，辅以 `INVOCATION_ID` / `XPC_SERVICE_NAME` / `/.dockerenv` 探测）；
   - 提供带 5s TTL 缓存的 `inspectRuntime(opts)`：实时比对磁盘 `package.json` 版本与 `.git/HEAD`（或构建清单）较启动快照是否变化，输出 `codeUpdatePending` 与 `diskCommit`，并汇总 `configRestartRequired`。
2. **HTTP / OpenAPI 扩展（`src/task-center/http.ts`、`src/task-center/api-contract.ts`、`src/task-center/main.ts`）**：
   - `GET /api/v1/health` 增加 `capabilities.collaborationV2: true`、`capabilities.coreRestart: true` 与 `runtime: CoreRuntimeMeta`（零破坏兼容老客户端）；
   - 新增 `POST /api/v1/core/restart`（请求体 `CoreRestartRequestSchema = { force?: boolean; reason?: string }`）：
     - 移动端设备令牌强制 `403 DESKTOP_ONLY`；
     - 若 `!runtime.canSelfRestart`（`managedBy === 'manual'`）返回 `409 { code: 'CORE_MANUAL_MANAGED' }`；
     - 统计当前正在运行的本机会话（`runningSessions`）：若 `runningSessions.length > 0 && !force` 返回 `409 { code: 'ACTIVE_SESSIONS_RUNNING', runningSessions }`；
     - 校验通过后返回 `202 Accepted { restarting: true, previousPid, previousStartedAt, managedBy }`，响应 `finish`（加 `120ms` 兜底）后触发 `main.ts` 既有的 `shutdown('API_RESTART')` 优雅停机退出（释放 `core_lock`、保留 detached `relay.cjs`）；若已在停机中则幂等返回 `202`。
   - 同步补齐 OpenAPI Schema（`CoreRuntimeMetaSchema`、`CoreRestartRequestSchema`、`CoreRestartResponseSchema`）及 `deploy/systemd/` 文档中 `ARMIL_MANAGED_BY` 建议配置。

### 验收标准

- [x] 新增单元测试 `tests/core-runtime-restart.test.mjs`，覆盖：
  - `managedBy` 5 种托管模式探测（含 `ARMIL_MANAGED_BY` 覆盖与非终端 `XPC_SERVICE_NAME` 识别）；
  - `codeUpdatePending` 在模拟磁盘 `package.json` / `.git/HEAD` 变更后准确变为 `true`；
  - `GET /api/v1/health` 透出完整 `runtime` 与 `capabilities`；
  - `POST /api/v1/core/restart`：拒未认证 `401`、拒移动端令牌 `403 DESKTOP_ONLY`、`manual` 模式返 `409 CORE_MANUAL_MANAGED`、有运行中会话且 `force=false` 返 `409 ACTIVE_SESSIONS_RUNNING`、`force=true` 或空闲时返 `202` 并仅触发一次 `onRequestRestart` 回调（防重复触发）。
- [x] `tsc --noEmit` 与现有 `tests/mobile-companion-core.test.mjs`、`tests/cockpit-delegation-http.test.mjs` 全绿无回归。

**主要落点**：新增 `src/task-center/core-runtime.ts`、`tests/core-runtime-restart.test.mjs`；修改 `src/task-center/http.ts`、`src/task-center/api-contract.ts`、`src/task-center/main.ts`。

---

## CR-02：桌面端版本自动感知、旧核心兼容降级与一键重启 UI

**用户故事**：打开桌面端连上旧核心（或代码/配置已更新待生效）时，顶栏清晰提示并给出「一键重启核心」按钮；无运行中会话一键直启、有运行中会话弹轻量行内确认；重启期间自动轮询直到新 PID 就绪后无感重连；即使尚未重启，旧核心协作策略切换也自动兼容降级、绝不再出现点击闪烁弹回。

**前置依赖**：CR-01

### 实现范围（垂直贯穿）

1. **构建期版本注入与失配判定（`desktop/vite.config.ts`、`desktop/src/env.d.ts`、新增 `desktop/src/core-sync.ts`）**：
   - `vite.config.ts` 通过 `define` 注入 `__ARMIL_DESKTOP_VERSION__`、`__ARMIL_EXPECTED_SCHEMA_VERSION__`（解析 `src/task-center/db.ts` 最新版本号）与 `__ARMIL_BUILD_COMMIT__`；
   - `core-sync.ts` 提供纯函数 `evaluateCoreSyncState(health, expected, setupRestartRequired)`：输出 `'ok' | 'core_outdated' | 'code_updated' | 'config_changed' | 'desktop_outdated'`、简洁中文文案与是否展示重启按钮。
2. **API 客户端扩展（`desktop/src/api.ts`、`desktop/src/types.ts`）**：
   - 扩展 `health()` 返回 `capabilities` 与 `runtime?: CoreRuntimeMeta`；
   - 新增 `restartCore(opts?: { force?: boolean; reason?: string })` 调用 `POST /api/v1/core/restart`。
3. **一键重启状态机与 UI 落点（`desktop/src/ui/cockpit.ts`、`desktop/src/ui/app.ts`、`desktop/src/cockpit.css`）**：
   - **顶栏非阻断提示条**：当 `evaluateCoreSyncState` 命中 `core_outdated` / `code_updated` / `config_changed` 时展示克制横幅 + 「重启核心」主按钮 + 可临时忽略 `×`；
   - **顶栏核心菜单 & 工厂设置页**：在「切换核心」旁常驻「重启核心」菜单项（带当前版本/托管方式副标签）；在工厂设置 `restartRequired` 提示处直接挂接「立即重启核心」按钮；
   - **防误触确认（R2）**：先检本地是否有 `state === 'running'` 会话（或接口返回 `409 ACTIVE_SESSIONS_RUNNING`），无运行中会话直接发起重启；有运行中会话弹出轻量行内确认（列出运行中会话数与说明）再 `force: true`；
   - **新 PID 轮询重连**：触发重启后置单飞状态 `coreRestarting = true` 显示「核心重启中…」，每 500ms 轮询 `GET /api/v1/health`（最长 25s），严格校验 `next.pid !== previousPid || next.startedAt !== previousStartedAt` 后自动刷新全量快照、重连 SSE 并给出成功轻提示；`CORE_MANUAL_MANAGED` 时展示可复制重启命令。
4. **旧核心协作 PATCH 兼容降级（`desktop/src/ui/cockpit.ts`）**：
   - 在 `enqueueCollabPatch` 中针对携带 `strategyScope` / `returnAfterTurn` 却遭遇旧核心 `400` 未知字段错误时，自动剥离这两个 2.0 字段重发一次 1.0 兼容 PATCH，标记当前核心为 `core_outdated` 展示升级横幅，彻底根治点击切换闪烁弹回。

### 验收标准

- [x] 新增前端测试 `tests/desktop-core-sync-and-restart.test.mjs`（纯状态 + JSDOM）：
  - 覆盖 `core_outdated`、`code_updated`、`config_changed`、`desktop_outdated`、`ok` 5 种状态判定；
  - 验证无运行中会话点击「重启核心」直接发 `POST /api/v1/core/restart` 并等待新 PID 重连；
  - 验证有运行中会话时先弹行内确认，确认后才发 `force: true`；
  - 验证 `CORE_MANUAL_MANAGED` 展示手动命令提示而非崩溃；
  - 验证旧核心返回 `400 Unrecognized key: strategyScope` 时前端自动降级重发成功、零闪烁并激活版本失配横幅。
- [x] `tsc -p desktop/tsconfig.json --noEmit` 与 `tests/desktop-delegation-ui.test.mjs` 全部通过。

**主要落点**：修改 `desktop/vite.config.ts`、`desktop/src/types.ts`、`desktop/src/api.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/ui/app.ts`、`desktop/src/cockpit.css`；新增 `desktop/src/core-sync.ts`、`tests/desktop-core-sync-and-restart.test.mjs`。

---

## CR-03：Tauri 首次升级窄兜底命令与标准一键发布部署脚本

**用户故事**：哪怕用户首次从没有 `/api/v1/core/restart` 的旧版核心升级到新版桌面端，点击「重启核心」也能在同机 macOS 自动触发 `launchd` 平滑重启；同时维护者和开源贡献者有一条标准的 `pnpm app:deploy` 脚本，发版更新一步到位不漏重启核心。

**前置依赖**：CR-02

### 实现范围（垂直贯穿）

1. **Tauri 窄白名单兜底命令（`desktop/src-tauri/src/lib.rs`、`desktop/src/api.ts`、`desktop/src/ui/cockpit.ts`）**：
   - 在 `desktop/src-tauri/src/lib.rs` 新增 `#[tauri::command] async fn restart_local_launchd_core() -> Result<String, String>`（macOS 生效，非 macOS 返回 `UNSUPPORTED_PLATFORM`）；
   - 写死服务标签 `local.agent-os.core`，先检查 `~/Library/LaunchAgents/local.agent-os.core.plist` 是否存在，再通过 `Command::new("launchctl").args(["kickstart", "-k", &format!("gui/{uid}/local.agent-os.core")])` 执行，绝不接受前端传入任意命令参数；
   - 前端在 `POST /api/v1/core/restart` 返回 `404` 且核心 URL 属于本机回环（`127.0.0.1` / `localhost`）且处于 Tauri 环境时，自动调用该命令并照常进入新 PID 轮询重连流程。
2. **标准一键部署更新脚本（新增 `scripts/ops/deploy-app.sh`、`package.json` 增加 `app:deploy`）**：
   - 支持参数：`--pull`（可选同步最新分支）、`--app-dir <路径>`（默认 `~/Applications`）、`--defer-core-restart`（仅部署 App，延迟核心重启交由桌面端提示条处理）、`--force-restart-core`（跳过交互直接平滑重启并等待 `/api/v1/health` 校验新 PID 与 `schemaVersion` 就绪）；
   - 串联完成：自动识别 `Apple Development` / `Developer ID` 签名指纹 → `pnpm desktop:build` → 原子 `ditto` 替换 `Armil.app` → `codesign --verify --deep --strict` → 按选项重启 `local.agent-os.core` 并验活 → 重新拉起 `Armil.app`。

### 验收标准

- [x] `cargo test`（`desktop/src-tauri`）与 `cargo check` 通过，包含 `restart_local_launchd_core` 缺失 plist 安全报错单测；
- [x] 前端测试覆盖「`POST /api/v1/core/restart` 返 `404` + 同机 Tauri → 自动走 `restart_local_launchd_core` → 轮询重连成功」与「远端核心返 `404` → 给出远端升级提示、不误调本机 `launchctl`」；
- [x] `sh -n scripts/ops/deploy-app.sh` 语法检查通过，并验证 `--help` 与 `--defer-core-restart` 干跑/实跑流程正常。

**主要落点**：修改 `desktop/src-tauri/src/lib.rs`、`desktop/src/ui/cockpit.ts`、`package.json`；新增 `scripts/ops/deploy-app.sh`。

---

## CR-04：全量回归、真机平滑重启验收与文档同步

**用户故事**：经过真实 `Armil.app` 与 `local.agent-os.core` 的重启闭环核验，确保重启前后会话历史完整、运行中 `relay` 接回无误、新旧版本检测横幅亮/暗主题视觉自然，并同步全部项目文档。

**前置依赖**：CR-03

### 实现范围（垂直贯穿）

1. 运行全量前后端 `tsc --noEmit`、后端与前端自动化测试、Rust `cargo check`；
2. 打包签名 `Armil.app` 做真机 HITL 验收：
   - 场景 1：旧核心未重启时打开新版 App → 顶栏出现版本失配提示条 → 点协作策略不闪烁 → 点「重启核心」自动完成迁移并重连，横幅消失；
   - 场景 2：有运行中会话时点击菜单「重启核心」→ 弹出轻量行内确认 → 取消不中断，确认后重启并接回；
   - 场景 3：亮/暗主题及窄窗下顶栏提示条与确认弹窗无换行错位或遮挡；
3. 同步更新 `desktop/PRODUCT.md`、`CONTEXT.md`、`CLAUDE.md` 与本切片验收状态。

### 验收标准

- [x] 全量自动化测试与双端类型检查全绿；
- [ ] 真机 `Armil.app` 完成上述 3 项 HITL 核验并沉淀验收记录（需在主仓合并部署后由用户触发重启现网 `local.agent-os.core` 验证）；
- [x] 文档全部同步完成。

---

## CR-05（中长期开源里程碑）：App 内嵌托管核心（Managed Sidecar Core）与自动更新联动

**用户故事**：面向开源普通用户发布独立安装包（`.dmg`）——用户下载打开 `Armil.app` 零配置即可开箱使用内置核心；未来发布新版本并在 App 内点击「更新并重启 Armil」时，新版本 App 自动优雅替换并重启内置核心、跑完 SQLite 迁移，彻底告别终端和守护进程手工配置，同时完整保留连接外部/远端核心的高级模式。

**前置依赖**：CR-04

### 实现范围（里程碑拆分指引）

1. **核心可分发构建产物**：
   - 将 `src/task-center/main.ts` 及依赖打包为独立自包含产物（配合 Tauri `externalBin` / resources 携带对应架构的轻量 Node 运行时与核心 bundle），不再要求普通开源用户本机预装 Node 24 与 `pnpm`/`tsx`；
   - 运行时统一注入 `ARMIL_MANAGED_BY=sidecar`，默认数据目录落于 `~/Library/Application Support/Armil/core/`。
2. **Rust `CoreSupervisor` 生命周期管理（`desktop/src-tauri/src/core_supervisor.rs`）**：
   - 启动管理：App 启动处于「内置本机核心」模式时，自动分配固定/可用回环端口、首次自动签发管理员令牌并存入钥匙串、拉起内嵌核心并等待 `/api/v1/health` 就绪；
   - 崩溃自恢复与单实例保护：借助现有 `core_lock` 防止双核心竞争，异常退出按退避策略自动拉起；
   - 退出与后台保活策略：提供设置项「关闭窗口时保持核心后台运行（推荐）」（通过 macOS 托盘/状态栏驻留，保障手机伴侣与长耗时任务不中断），完全退出 App 时优雅 `SIGTERM` 停机。
3. **双模式切换与 Tauri Updater 更新联动**：
   - 启动引导与「切换核心」支持在「内置本机核心（默认）」与「外部/远端核心（开发者/团队）」之间自由切换，并支持将已有 `launchd` 数据目录平滑导入；
   - 集成 `tauri-plugin-updater`（对接 GitHub Releases 签名更新清单）：用户点击「更新并重启」时，先对内置 Sidecar 核心发优雅停机等待 `core_lock` 释放（保留独立 `relay.cjs`），随后安装新版并重启 App，新版启动后自动拉起同版本新核心并无缝接回历史会话。

### 验收标准

- [ ] 全新干净 macOS 环境（未装 Node / pnpm / git 克隆仓库）直接拖入 `Armil.dmg` 即可启动内置核心并运行驾驶舱；
- [ ] 模拟 `vN → vN+1` 应用内更新：更新重启后 `/api/v1/health` 的 `coreVersion` 与 `schemaVersion` 自动同步至 `vN+1`，历史会话零丢失；
- [ ] 切换至外部 `launchd` 或远端核心时，内置 Sidecar 自动停机不占端口，切换回内置模式正常恢复。

**主要落点**：新增 `desktop/src-tauri/src/core_supervisor.rs`、核心单包构建脚本、Tauri Updater 配置；修改 `desktop/src-tauri/tauri.conf.json`、`desktop/src-tauri/src/lib.rs`、`desktop/src/ui/cockpit.ts`、`desktop/src/ui/app.ts`。
