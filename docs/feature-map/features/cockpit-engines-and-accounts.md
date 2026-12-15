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
  - src/task-center/cli-scanner.ts
  - src/task-center/cli-installer.ts
  - src/task-center/cockpit-account-contract.ts
  - src/task-center/cockpit-engines-routes.ts
  - src/task-center/engine-account-registry.ts
  - src/task-center/local-processes.ts
  - desktop/src/ui/engines-accounts.ts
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
  - tests/cockpit-idle-park.test.mjs
probes:
  - scripts/probes/cockpit/session-models.mjs
  - scripts/probes/cockpit/agy-magpie-session.mjs
  - scripts/probes/cockpit/codex-background.mjs
specs:
  - docs/superpowers/specs/2026-12-11-multi-agent-platform-design.md
  - docs/superpowers/specs/2026-12-02-cockpit-agent-discovery-and-account-pool-design.md
---

# 开放式多 Agent 引擎接入、多账号池与进程治理

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 开放式 `EngineId` 注册表与 4 协议内核：`claude-stream`、`codex-rpc`、`UniversalAcpDriver`（含 `agy-extension`）与 `PiRpcDriver`（原生覆盖 `pi` / `omp`）。
  - 33+ 内置声明式 Preset（`native / cn / global / oss`）、官方 ACP Registry 只读发现与自定义 ACP/Pi-RPC 现场握手接入。
  - 两级 CLI Preflight 扫描（Tier 1 毫秒级零子进程 + Tier 2 按需懒探测）、引导安装与登录态接管。
  - 多账号隔离池（独立 HOME/凭证封装、5H/7D 额度遥测、429 轮换）与桌面双栏「Agent 接入中心」。
  - 本机热驻留进程盘点、空闲休眠（`park-idle`）、LRU 回收与外部配置漂移退场治理。
- **明确不管（Non-goals）**：
  - 会话逐轮回放与交互控制归 [cockpit-sessions.md](./cockpit-sessions.md)。
  - 异构交接预检与协作安全红线执行归 [cockpit-handoff-and-collaboration.md](./cockpit-handoff-and-collaboration.md)。
  - 工厂容器 Worker 镜像与远端机器池归 [deprecated-factory-and-coordination.md](./deprecated-factory-and-coordination.md)。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **禁止恢复三引擎硬编码枚举**：全仓必须使用开放 `EngineId` + 声明式 `AgentLaunchSpec` + `EngineCapabilities`；新增主流 Agent 优先在 `src/task-center/engines/presets/` 追加纯数据定义，不往核心驱动塞分支。
2. **协议内核锁定为 4 个**：不接入无结构化双向审批协议的纯 TUI 屏刮工具；自定义工具一律走标准 ACP 或 Pi-RPC 握手接入。
3. **官方 Registry 只读不执行**：`registry-sync.ts` 只拉取缓存目录并提供安装命令复制，绝不隐式下载执行外部二进制。
4. **账号能力诚实分层**：仅 `accountPool: 'full-isolated'` 展示多号池与 5H/7D 额度；`env-profiles` / `host-only` 绝不渲染空白配额条。
5. **移动端权限墙**：引擎增删改、自定义命令、账号登录/密钥写入在 HTTP 层强制拦截移动端令牌（`403 DESKTOP_ONLY`）；`/api/v1/*` 只做增量元数据投影，不破坏旧版 iOS 客户端。
6. **配置与版本漂移即时退场**：追踪外部配置文件变更时，空闲热驻留进程立即休眠、运行中标记 `retireAfterTurn`，回收时连带清理独立 PGID 后代进程。
7. **防误删资产**：`desktop/src/ui/usage-format.ts` 归属本域服务多账号额度展示，移除工厂用量页时不可连带删除。

## 3. 端到端代码导航（Code Map）

- **桌面 UI**：
  - `desktop/src/ui/engines-accounts.ts` + `desktop/src/ui/engines-accounts-controller.ts`（双栏 Master-Detail 接入中心、3 Tab 发现/Registry/自定义弹窗与现场握手）。
  - `desktop/src/ui/brand-icons.ts`（33+ 单色几何品牌 SVG）、`desktop/src/ui/usage-format.ts`、`desktop/src/ui/processes-settings.ts`（进程治理与休眠阈值设置）。
- **API 契约与 HTTP 路由**：
  - `src/task-center/cockpit-engines-routes.ts` + `src/task-center/cockpit-account-contract.ts`：`/api/v1/cockpit/engines*`（扫描、排序、自定义、probe-custom、model-prefs、install、login、accounts、switch-account）。
  - `src/task-center/http.ts`：`/api/v1/cockpit/processes`、`/processes/park-idle`、`/processes/settings`。
- **引擎内核与注册表**：
  - `src/task-center/engines/{types,catalog,registry-sync,index}.ts`、`presets/{native,cn,global,oss}.ts`、`drivers/{acp-driver,pi-rpc-driver}.ts`、`extensions/agy-extension.ts`。
  - `src/task-center/engine-account-registry.ts`、`cli-scanner.ts`、`cli-installer.ts`、`codex-bin.ts`、`agy-auth.ts`。
- **多账号隔离、遥测与进程治理**：
  - `src/task-center/account-{auth,isolation,pool,secrets,usage}.ts`、`src/task-center/local-processes.ts`；在 `local-executor.ts` 经 `reconcileAccountChange` / `reconcileCodexConfigDrift` / `inventoryProcesses` / `parkSession` 联动。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：启动本机核心与桌面端（桌面管理员令牌；移动端仅可读已启用引擎列表）。
- **用户视角入口**：
  - 驾驶舱顶栏或侧栏打开「Agent 接入中心」查看全部已启用/已发现引擎、添加自定义 ACP/Pi-RPC 或管理多账号池。
  - 在设置 → 「进程治理」查看当前热驻留与活跃 CLI 进程、一键休眠空闲进程或热改休眠/长时提醒阈值。
- **关键观察点**：`GET /api/v1/cockpit/engines` 返回各引擎 `protocol`、`capabilities`、`safetyTier` 与安装态；`GET /api/v1/cockpit/processes` 返回托管与外部进程盘点。

## 5. 如何驱动与验证（How to Drive & Verify）

- **多 Agent 底座与驱动单测**：
  ```bash
  npx tsx --test tests/cockpit-multi-agent-foundation.test.mjs tests/cockpit-multi-agent-drivers.test.mjs tests/cockpit-multi-agent-ui.test.mjs
  ```
- **账号池、遥测与进程治理单测**：
  ```bash
  npx tsx --test tests/cockpit-account-auth.test.mjs tests/cockpit-account-isolation.test.mjs tests/cockpit-account-pool.test.mjs tests/cockpit-account-usage-and-redesign.test.mjs tests/cockpit-process-governance.test.mjs tests/cockpit-idle-park.test.mjs
  ```
- **CLI 扫描与安装单测**：
  ```bash
  npx tsx --test tests/cockpit-cli-scanner.test.mjs tests/cockpit-cli-installer.test.mjs tests/cockpit-engine-accounts-http.test.mjs
  ```
- **隔离探针**：`node scripts/probes/cockpit/session-models.mjs`（三家选模协议）、`node scripts/probes/cockpit/codex-background.mjs`（后台命令与进程句柄边界）。

## 6. 活坑记录（Gotchas）

- **Magpie 改 Codex 模型列表不生效、双算终端进程或残留子进程** → ① Magpie 只写 `model_catalog_json` 指向的 `magpie-desktop-models.json` 不改 `config.toml`；② `relay` 把 CLI 路径挂 `argv` 会被外部扫描器双算；③ 正常休眠与临时探测可能漏掉独立 PGID 的 `codex-code-mode-host` → `codexConfigWatchFiles` 同时跟踪 `config.toml`、`model_catalog_json` 与 `magpie-desktop-models.json`（排除 `auth.json` OAuth 刷新）并触发 `reconcileCodexConfigDrift`；本机 `relay` 改经 `relay-command.json` 传参；休眠/EOF/探测统一走后代 PGID 清理（`tests/cockpit-process-governance.test.mjs`、`tests/session-model.test.mjs`）。
- **Magpie 自定义模型与 ACP 实际选模不一致** → Magpie 顶层 CLI 与 ACP 共用历史，但自定义模型未进入 ACP 实际请求 → 界面模型只认 ACP `configOptions` 上报，不可拿 Magpie 顶层配置充数（`scripts/probes/cockpit/agy-magpie-session.mjs`）。
- **Pi / OMP 内置工具权限不要伪装成 L1/L2** → Pi / OMP 内置工具默认不发宿主确认事件 → `capabilities.collaboration.safetyTier` 诚实标 `L3-snapshot`，仅在扩展发 `extension_ui_request` 时走宿主拦截，并隐藏未落地的权限切换档位。
