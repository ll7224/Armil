---
id: cockpit-engines-and-accounts
title: 开放式多 Agent 引擎接入、多账号池与进程治理
status: active
group: cockpit
summary: 四协议驱动纳管 33+ 国内外 CLI、ACP Registry/自定义发现、多账号隔离池与 5H/7D 额度遥测、热驻留进程治理
keywords: [engine, acp, pi-rpc, preset, catalog, account, pool, quota, usage, scanner, installer, process, idle, park, magpie]
owns:
  - src/task-center/engines/**
  - src/task-center/account-auth.ts
  - src/task-center/account-isolation.ts
  - src/task-center/account-pool.ts
  - src/task-center/account-secrets.ts
  - src/task-center/account-usage.ts
  - src/task-center/agy-auth.ts
  - src/task-center/codex-bin.ts
  - src/task-center/probe-env.ts
  - src/task-center/cli-scanner.ts
  - src/task-center/cli-installer.ts
  - src/task-center/cli-updater.ts
  - src/task-center/cockpit-account-contract.ts
  - src/task-center/cockpit-engines-routes.ts
  - src/task-center/engine-account-registry.ts
  - src/task-center/engine-view-projector.ts
  - src/task-center/engine-lifecycle-coordinator.ts
  - src/task-center/local-processes.ts
  - desktop/src/ui/engines-accounts.ts
  - desktop/src/ui/engines-store.ts
  - desktop/src/ui/engines-sync.ts
  - desktop/src/ui/engines-accounts-controller.ts
  - desktop/src/ui/brand-icons.ts
  - desktop/src/ui/processes-settings.ts
  - desktop/src/ui/usage-format.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - /api/v1/cockpit/engines
      - /api/v1/cockpit/processes
      - /api/v1/cockpit/processes/park-idle
      - /api/v1/cockpit/processes/settings
  - file: src/task-center/local-executor.ts
    anchors:
      - reconcileAccountChange
      - reconcileCodexConfigDrift
      - reconcileEngineVersionChange
      - inventoryProcesses
      - parkSession
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - engines-accounts-controller
tests:
  - tests/cockpit-multi-agent-foundation.test.mjs
  - tests/cockpit-multi-agent-drivers.test.mjs
  - tests/cockpit-multi-agent-ui.test.mjs
  - tests/cockpit-account-auth.test.mjs
  - tests/cockpit-account-isolation.test.mjs
  - tests/cockpit-account-pool.test.mjs
  - tests/cockpit-account-usage-and-redesign.test.mjs
  - tests/cockpit-engine-account-registry.test.mjs
  - tests/cockpit-engine-accounts-http.test.mjs
  - tests/cockpit-process-governance.test.mjs
  - tests/cockpit-cli-scanner.test.mjs
  - tests/cockpit-cli-installer.test.mjs
  - tests/cockpit-cli-updater.test.mjs
  - tests/cockpit-engine-architecture-invariants.test.mjs
  - tests/cockpit-idle-park.test.mjs
probes:
  - scripts/probes/cockpit/session-models.mjs
  - scripts/probes/cockpit/agy-magpie-session.mjs
  - scripts/probes/cockpit/codex-background.mjs
  - scripts/probes/cockpit/verify-preset-installs.mjs
specs:
  - docs/superpowers/specs/2026-12-11-multi-agent-platform-design.md
  - docs/superpowers/specs/2026-12-02-cockpit-agent-discovery-and-account-pool-design.md
---

# 开放式多 Agent 引擎接入、多账号池与进程治理

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 开放式 `EngineId` 注册表与 4 协议内核（`claude-stream`、`codex-rpc`、`UniversalAcpDriver`、`PiRpcDriver`）及 33+ 内置 Preset、官方 ACP Registry 只读发现、自定义握手接入。
  - 两级 CLI 扫描、受控白名单安装、按来源识别的远端版本检查与一键升级（升级后自动热回收旧进程）及登录态接管。
  - 多账号隔离池（独立 HOME、5H/7D 额度、429 轮换）、桌面「Agent 接入中心」与进程休眠/LRU/配置漂移治理。
- **明确不管**：会话回放见 [cockpit-sessions.md](./cockpit-sessions.md)；交接与协作见 [cockpit-handoff-and-collaboration.md](./cockpit-handoff-and-collaboration.md)；工厂容器见 [deprecated-factory-and-coordination.md](./deprecated-factory-and-coordination.md)。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **禁止恢复三引擎硬编码枚举**：全仓必须使用开放 `EngineId` + 声明式 `AgentLaunchSpec` + `EngineCapabilities`；新增主流 Agent 优先在 `src/task-center/engines/presets/` 追加纯数据定义，不往核心驱动塞分支。
2. **协议内核锁定为 4 个**：不接入无结构化双向审批协议的纯 TUI 屏刮工具；自定义工具一律走标准 ACP 或 Pi-RPC 握手接入。
3. **官方 Registry 只读不执行**：`registry-sync.ts` 只拉取缓存目录并提供安装命令复制，绝不隐式下载执行外部二进制。
4. **账号能力诚实分层**：仅 `accountPool: 'full-isolated'` 展示多号池与 5H/7D 额度；`env-profiles` / `host-only` 绝不渲染空白配额条。
5. **移动端权限墙**：引擎增删改、自定义命令、账号登录/密钥写入在 HTTP 层强制拦截移动端令牌（`403 DESKTOP_ONLY`）；`/api/v1/*` 只做增量元数据投影，不破坏旧版 iOS 客户端。
6. **配置与版本漂移即时退场**：追踪外部配置文件变更时，空闲热驻留进程立即休眠、运行中标记 `retireAfterTurn`，回收时连带清理独立 PGID 后代进程。
7. **防误删资产**：`desktop/src/ui/usage-format.ts` 归属本域服务多账号额度展示，移除工厂用量页时不可连带删除。
8. **严守 CQRS 与无环收敛**：`GET /engines`、`POST /check-updates` 及前端 `open()/load()` 严禁写库或广播扫描事件；后端 `EngineLifecycleCoordinator` 统一编排冷启动（跳过禁用引擎）与 6h 远端缓存刷新（仅跃迁时广播 `updates_checked`），前端借 `EnginesStore`（单调 `asOfSeq` + 脏草稿保护）与 `EnginesSync`（防抖单飞 + 自回流抑制）收敛。

## 3. 端到端代码导航（Code Map）

- **桌面 UI**：
  - `desktop/src/ui/engines-{accounts,store,sync,accounts-controller}.ts`（双栏接入中心、分层 Store/SSE 防抖同步、槽位局部渲染与 IME/草稿保护）。
  - `desktop/src/ui/brand-icons.ts`（33+ 品牌 SVG）、`usage-format.ts`、`processes-settings.ts`。
- **API 契约与编排投影**：
  - `src/task-center/cockpit-engines-routes.ts`、`cockpit-account-contract.ts`、`engine-view-projector.ts`（编译期只读投影）、`engine-lifecycle-coordinator.ts`（挂入 `main.ts` 生命周期）；`http.ts` 承接 `/cockpit/processes*`。
- **引擎内核与探测注册表**：
  - `src/task-center/engines/{types,catalog,registry-sync,index}.ts`、`presets/{native,cn,global,oss}.ts`、`drivers/{acp-driver,pi-rpc-driver}.ts`、`extensions/agy-extension.ts`。
  - `src/task-center/{engine-account-registry,probe-env,cli-scanner,cli-installer,cli-updater,codex-bin,agy-auth}.ts`。
- **多账号隔离、遥测与进程治理**：
  - `src/task-center/account-{auth,isolation,pool,secrets,usage}.ts`、`src/task-center/local-processes.ts`；在 `local-executor.ts` 经 `reconcileAccountChange` / `reconcileCodexConfigDrift` / `inventoryProcesses` / `parkSession` 联动。

## 4. 运行时如何到达（How to Reach It）

- **入口与观察点**：桌面端「Agent 接入中心」管理引擎发现/安装/升级与多账号池，设置→「进程治理」管休眠与阈值（移动端仅可读已启用列表）；`GET /api/v1/cockpit/engines` 与 `/processes` 返回实时元数据与进程盘点。

## 5. 如何驱动与验证（How to Drive & Verify）

- **多 Agent 底座与驱动单测**：
  ```bash
  npx tsx --test tests/cockpit-multi-agent-foundation.test.mjs tests/cockpit-multi-agent-drivers.test.mjs tests/cockpit-multi-agent-ui.test.mjs
  ```
- **账号池、遥测与进程治理单测**：
  ```bash
  npx tsx --test tests/cockpit-account-auth.test.mjs tests/cockpit-account-isolation.test.mjs tests/cockpit-account-pool.test.mjs tests/cockpit-account-usage-and-redesign.test.mjs tests/cockpit-process-governance.test.mjs tests/cockpit-idle-park.test.mjs
  ```
- **CLI 扫描、安装与升级单测**：
  ```bash
  npx tsx --test tests/cockpit-cli-scanner.test.mjs tests/cockpit-cli-installer.test.mjs tests/cockpit-cli-updater.test.mjs tests/cockpit-engine-accounts-http.test.mjs
  ```
- **隔离探针**：`node scripts/probes/cockpit/session-models.mjs`（三家选模协议）、`node scripts/probes/cockpit/codex-background.mjs`（后台命令与进程句柄边界）、`npx tsx scripts/probes/cockpit/verify-preset-installs.mjs`（33 项内置预设上游安装源实网可达性巡检）。

## 6. 活坑记录（Gotchas）

- **Magpie 改 Codex 模型列表不生效 / 双算进程 / 残留子进程** → `codexConfigWatchFiles` 同时跟踪 `config.toml`、`model_catalog_json` 与 `magpie-desktop-models.json` 触发 `reconcileCodexConfigDrift`；本机 `relay` 改经 `relay-command.json` 传参；休眠/EOF/探测统一按独立 PGID 清理后代进程（`tests/cockpit-process-governance.test.mjs`）。
- **Magpie 自定义模型与 ACP 选模不一致** → 界面模型只认 ACP `configOptions` 上报，不拿 Magpie 顶层配置充数（`scripts/probes/cockpit/agy-magpie-session.mjs`）。
- **Pi / OMP 权限诚实降级** → 内置工具默认不发宿主确认，`safetyTier` 标 `L3-snapshot`，仅扩展发 `extension_ui_request` 时走宿主拦截。
- **内置预设安装与升级防冲突** → 改预设必跑 `verify-preset-installs.mjs`；升级按 `realPath` 同源识别，拦截 App Bundle/自定义命令/shim；`brew` 注 `HOMEBREW_DOWNLOAD_CONCURRENCY=1` 透出 `curl` stderr 并折叠 `\r`；远端仅存 `RemoteVersionCache`。
- **版本管理器扫描与运行断链** → `probe-env.ts` 统一扫描 `fnm`/`nvm`/`mise`/`asdf`/`nodenv`/`pnpm`/`~/.npmrc`、归一化 `fnm_multishells` 并后移打包 Node，供扫描/运行/同版本 `npm` 升级共用；`core_supervisor.rs` 定界抓 PATH 并补静态目录。
- **防检查更新 SSE 死循环** → 经 `probe-env.ts` 补 PATH 并按指纹缓存+退避；`syncScanResults` 语义脏检查+合并事件；读路径禁写库（`tests/cockpit-engine-architecture-invariants.test.mjs`）。
- **测试漏本机 relay 与假 Agent** → 起真实会话测试收尾须调 `tests/helpers/session-processes.mjs` 的 `stopLocalSessions`（含子任务），有残留即判失败。
