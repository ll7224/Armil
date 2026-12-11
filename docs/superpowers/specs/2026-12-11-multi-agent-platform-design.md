# Armil 驾驶舱：开放式多 Agent 接入平台、异构交接协作与 UI 整体重设计方案

日期：2026-12-11

状态：`MA-01`（开放式底座、33 个内置声明式 Preset、SQLite `v67`、两级扫描、目录/自定义/排序/模型偏好 API 及 iOS 增量能力元数据）与 `MA-02`（原生 `PiRpcDriver` 覆盖 `pi`/`omp`、通用 `UniversalAcpDriver`、`agent-os-relay` 协议化快照、`LocalStageExecutor` 全链路接入及 `probe-custom` 现场握手）均已完成并回归通过；架构与 UI 原型见 [assets/2026-12-11-multi-agent-redesign/prototype.html](./assets/2026-12-11-multi-agent-redesign/prototype.html)；待推进 `MA-03`～`MA-05`。

前置基线：
- [驾驶舱 Agent 扫描与多账号池设计](./2026-12-02-cockpit-agent-discovery-and-account-pool-design.md)（AP-01～AP-05）
- [驾驶舱自主协作与主从子会话编排](./2026-12-04-cockpit-agent-delegation-design.md)（CD-01～CD-06）
- [自主协作 2.0 优化与安全护栏](./2026-12-08-cockpit-collaboration-v2-design.md)（CD2-01～CD2-05）
- [移动端伴侣 Core API 与协议契约](./2026-12-08-mobile-companion-core-api-design.md)（M-CORE-01～M-CORE-05）

---

## 1. 目标、边界与设计原则

### 1.1 目标
将 Armil 本机驾驶舱（`executor: local`）从写死 **Claude Code / OpenAI Codex / Antigravity (`agy`)** 的三引擎工作台，重构为**开放式多 Agent 接入与协同平台**：
1. **开放接入 30+ 国内外主流 Coding Agent 及未来新秀**：参考 **Orca**（声明式 `ACP_LAUNCH_SPECS` + 通用 ACP Runtime）与 **T3 Code**（动态能力投影 + 官方 ACP Registry + 自定义命令 + 模型偏好 + 多端解耦），后续新增主流或内部 Agent 只需添加声明式配置或走标准 ACP/Pi-RPC，**零核心代码改动**。
2. **保留老三家极致体验，不降级妥协**：Claude Code 与 Codex 继续保持深度原生驱动（多号池隔离、原生 Goal Mode、OS 只读沙箱、速度档位）；`agy` 收敛为通用 ACP 驱动上的原生扩展插件。
3. **原生零桥接支持 `Pi` 与 `OMP`**：内置轻量 JSONL `--mode rpc` 驱动，覆盖 `pi` 与 `oh-my-pi (omp)`，零外部桥接门槛。
4. **全拓扑异构交接与自主协作升级**：任意已启用 Agent 之间均可执行**本会话原地接力（自动降级摘要）**与**另开 Worktree 分叉转交**，带交接前能力落差透明预检；新增零网络本机 **MCP 协作服务**与 **ACP/Pi 宿主级四大红线硬拦截**，让新接入的 Agent 既能当子 Agent 也能当主控 Agent。
5. **桌面端 UI 整体重设计 + iOS 伴侣端无痛兼容**：彻底重做 4 个高频界面以从容容纳 30+ Agent；Core 通过 `/api/v1/*` 增量下发引擎展示元数据与能力表，保障独立开源的 `armil-ios` 客户端零破坏平滑兼容。

### 1.2 非目标与硬边界
- **以本机驾驶舱（`executor: local`）为主**：不触动工厂容器 Worker 模式与 GitHub PR/CI 流水线既有配置契约。
- **不接入无结构化双向审批协议的纯 TUI 终端工具**（如早期纯文本交互式 Aider）：避免引入脆弱的 PTY 屏刮与正则状态机；若社区提供标准 ACP 桥接，用户可直接经「自定义 ACP」零代码接入。
- **移动端权限隔离不变**：已配对手机（`aos_dev_*`）继续在 HTTP 层机械拒绝引擎增删改与密钥配置（`403 DESKTOP_ONLY`），仅消费 Core 下发的已启用 Agent 能力进行会话、审批、交接与协作操作。

---

## 2. 已确认的核心架构决策（D1～D10）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| **D1** | 协议内核收敛 | 全系统仅维护 **4 个协议内核**：`ClaudeStreamDriver`（保留）、`CodexAppServerDriver`（保留）、`UniversalAcpDriver`（从 `agy-live.ts` 提纯并支持 ACP v2→v1 协商）、`PiRpcDriver`（原生 `--mode rpc` JSONL，一驱双吃 `pi` 与 `omp`）。 |
| **D2** | 开放式声明注册表 | 废除全仓 `'claude-code' \| 'codex' \| 'agy'` 硬编码枚举，升级为开放字符串 `EngineId`（`^[a-z0-9][a-z0-9:_-]{0,63}$`）+ `AgentLaunchSpec` + `EngineCapabilities`。内置 30+ 国内外主流 Preset + 官方 ACP Registry 只读发现 + 用户自定义 ACP/Pi-RPC 命令。 |
| **D3** | 两级 Preflight 扫描 | Tier 1 纯文件系统/PATH 极速探测（< 50ms、零子进程）识别本机已安装 CLI；Tier 2 懒探测（3s 超时 + 30s 缓存）仅对**已启用或当前打开详情的 Agent** 拉起版本/模型探测，跳过未安装与未启用项。 |
| **D4** | 账号与认证分层 | 按 `capabilities.accountPool` 分三级：`full-isolated`（Claude / Codex / agy 保留多号隔离池、5H/7D 额度与自动轮换）、`env-profiles`（主流 ACP / Pi-RPC 支持复用宿主登录态 + 轻量环境变量/API Key Profile 切换）、`host-only`（仅宿主环境）；绝不向不支持查额度的 Agent 硬塞空额度条。 |
| **D5** | 异构交接双模式 + 降级 | 同时支持 `inplace`（本会话原地接力）与 `fork`（另开 Worktree 分叉转交）。`inplace` 切回已参与 Agent 时，若 `nativeResume === 'native'` 则原生续接并补发增量轮次；若目标不支持原生恢复，**原地无缝降级为 16K 分层 `handoff-briefing`**，保持单条连续时间线不断裂。 |
| **D6** | 交接能力落差预检 | 基于双方 `EngineCapabilities` 自动比对，仅存在实际落差时（不支持原生续接、历史图片转路径引用、Goal 不延续、权限模式收紧）在交接面板底部展示单行诚实提示并自动完成安全降级。 |
| **D7** | 双通道协作（CLI + 本机 MCP） | 保留现有零网络 `yanshi-collab` File-Box CLI；新增零网络本机 stdio MCP Server（`src/task-center/collab-mcp-server.ts`），底层复用 `sendFileBoxRequest()` 与随机 `nonce`。ACP Agent 经 `session/new.mcpServers` 自动注入，`Pi / OMP` 经 `host-tool` 原生注册，免 Shell 白名单折腾。 |
| **D8** | 协作安全红线分级透明 | 将 [delegation-safety.ts](../../../src/task-center/delegation-safety.ts) 四大红线统一接入 `UniversalAcpDriver` 与 `PiRpcDriver` 的宿主审批网关，形成三级透明防护：`L1 沙箱`（Codex OS 沙箱 / Claude 禁写工具代理）、`L2 审批拦截`（通用 ACP 宿主硬拦截，协作子会话下自动降级线协议模式避免原生 bypass 绕过并穿透 `bypassPermissions` 冒泡）、`L3 快照`（Pi / OMP 等内置工具默认不发宿主确认事件的引擎及不发审批的自定义 CLI，诚实隐藏未落地的权限档位，依赖 `beforeTree/afterTree` Git 快照审计并在扩展发出 `extension_ui_request` 时照常拦截）。 |
| **D9** | UI 四大界面整体重设计 | 严格遵循 [desktop/DESIGN.md](../../../desktop/DESIGN.md)（90/10 中性秩序、60px 深墨锚轨、Geist 字体、4px 栅格、Reicon 18/1.5/24、统一单色几何品牌 SVG 避免 30 色彩虹盘）：重做「Agent 接入中心」「组合选择器与能力顶栏」「异构交接弹层」「协作分工预设与分屏工作台」。 |
| **D10** | iOS `/api/v1/*` 向后兼容 | 既有端点路径、状态码与字段语义 100% 不变；仅增量附加 `displayName / shortName / iconKey / protocol / capabilities / safetyTier`。老版 iOS 遇到新引擎 ID 自动回退默认图标正常对话与审批；新版 iOS 直接按 `capabilities` 动态显隐控件。 |

---

## 3. 系统架构与核心模块拆解

### 3.1 分层架构总览

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  多端控制面（零引擎硬编码，纯消费 Core 投影的元数据 + EngineCapabilities）      │
│  • Armil for macOS (Tauri 2)            • Armil for iOS (armil-ios, /api/v1) │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼ HTTP JSON + SSE（增量字段，向下兼容）
┌──────────────────────────────────────────────────────────────────────────────┐
│  Armil Core 公共治理层（协议无关）                                             │
│  • engines/catalog.ts      — Built-in 30+ Presets + ACP Registry + Custom    │
│  • engine-account-registry — SQLite 引擎状态、模型偏好、账号池 / Env Profile   │
│  • local-executor.ts       — 瘦身后的会话生命周期、Worktree、休眠池、Diff 编排  │
│  • handoff-engine.ts       — 原地接力 / 分叉转交 / 能力落差预检 / 摘要降级      │
│  • delegation-coordinator  — 协作状态机 + File-Box IPC + collab-mcp-server    │
└──────────┬────────────────────┬──────────────────────┬───────────────────────┘
           ▼                    ▼                      ▼                       ▼
  ┌─────────────────┐  ┌─────────────────┐   ┌────────────────────┐   ┌─────────────────┐
  │ ClaudeStream    │  │ CodexAppServer  │   │ UniversalAcpDriver │   │ PiRpcDriver     │
  │ (stream-json)   │  │ (app-server)    │   │ (ACP v2/v1 + 钩子)  │   │ (--mode rpc)    │
  └────────┬────────┘  └────────┬────────┘   └─────────┬──────────┘   └────────┬────────┘
           │                    │                      │                       │
      Claude Code          OpenAI Codex       Antigravity (agy 扩展)       Pi / OMP
                                              + 25+ 国内外主流 ACP         (原生直连)
                                              + ACP Registry / Custom
```

### 3.2 新增与重构模块清单（`src/task-center/`）

将当前 10,000+ 行的 [local-executor.ts](../../../src/task-center/local-executor.ts) 与散落三家分支的 [agy-live.ts](../../../src/task-center/agy-live.ts)、[cli-scanner.ts](../../../src/task-center/cli-scanner.ts)、[session-model.ts](../../../src/task-center/session-model.ts) 拆分为清晰边界：

- `src/task-center/engines/types.ts`：`EngineId`、`EngineProtocol`、`EngineSource`、`EngineCapabilities`、`AgentLaunchSpec`、`SessionDriver` 统一接口与归一化事件流定义。
- `src/task-center/engines/catalog.ts`：聚合内置 Preset、官方 ACP Registry 缓存与数据库自定义引擎；提供只读查询、图标键映射与启动命令解析（支持 `${env:VAR}` 从登录 Shell 惰性求值，不落明文密钥）。
- `src/task-center/engines/presets/`：纯数据声明式档案目录（后续新增主流 Agent 仅需在此追加 1 份 ~35 行对象）：
  - `native.ts`：`claude-code`、`codex`、`agy`
  - `cn.ts`：`dsh`（DeepSeek Harness）、`codebuddy`（腾讯 CodeBuddy / WorkBuddy）、`mcode`（MiniMax Code）、`zcode`（智谱 ZCode）、`qoder`（阿里 Qoder / Qoder CN）、`qwen-code`、`kimi`、`mimo`（小米 MiMo Code）、`iflow`、`trae`
  - `global.ts`：`gemini-cli`、`cursor`、`copilot`、`grok`、`kiro`、`devin`、`droid`、`auggie`、`junie`、`vibe`（Mistral）、`muse`（Meta）、`amp`
  - `oss.ts`：`omp`（oh-my-pi）、`pi`、`opencode`、`cline`、`kilo`、`goose`、`hermes`、`openclaw`
- `src/task-center/engines/registry-sync.ts`：按需只读拉取并本地缓存 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`（带超时、离线回退内置快照，首期只提供只读目录发现与官方安装命令复制，不隐式下载执行外部二进制）。
- `src/task-center/engines/drivers/claude-driver.ts`：从 `local-executor.ts` + `live-input.ts` 抽离的 Claude Code 原生驱动。
- `src/task-center/engines/drivers/codex-driver.ts`：从 `local-executor.ts` + `codex-live.ts` 抽离的 Codex 原生驱动。
- `src/task-center/engines/drivers/acp-driver.ts`：从 [agy-live.ts](../../../src/task-center/agy-live.ts) 提纯的通用标准 ACP 驱动：
  - 支持 ACP v2→v1 能力协商与方言钩子（`quirks`）；
  - 动态投影 `configOptions`（模型列表、思考强度、模式）；
  - `session/new` 自动注入协作 `mcpServers`；
  - `session/request_permission` 统一过 [delegation-safety.ts](../../../src/task-center/delegation-safety.ts) 红线检查与只读禁写拦截；
  - 现场握手探针（供「测试连接」与自定义 ACP 添加前验活）。
- `src/task-center/engines/drivers/pi-rpc-driver.ts`：原生轻量 `pi --mode rpc` / `omp --mode rpc` JSONL 驱动：
  - 映射 ready frame、`RpcCommand` / `RpcResponse`、会话流事件、打断与原生会话恢复；
  - 映射模型列表与思考强度；
  - 诚实标注 `L3-snapshot` 与 `permissionModes: ['auto']`，当 Pi 扩展发出 `extension_ui_request` 时继续承载宿主确认、红线拦截与结构化向人提问（`input/editor/select` 永不被自动空答）。
- `src/task-center/engines/extensions/agy-extension.ts`：承载 Antigravity 专属扩展（`agy-auth.ts` 独立 HOME 隔离、Magpie 包装识别、额度解析、Goal 标记推断），挂载至 `acp-driver`。
- `src/task-center/collab-mcp-server.ts`：轻量本机 stdio MCP Server（零监听端口、复用 `sendFileBoxRequest` 与随机 `nonce`），暴露 `armil_list_agents`、`armil_delegate`、`armil_delegation_status` 三个标准工具。
- `src/task-center/handoff-preflight.ts`：纯函数能力落差预检引擎（供 Core 执行前二次兜底与桌面端即时渲染复用）。

---

## 4. 领域契约与数据库演进（SQLite `v66` → `v67`）

### 4.1 关键接口契约（`EngineCapabilities` & `ModelPreferences`）

```ts
export type EngineId = string; // 校验正则：/^[a-z0-9][a-z0-9:_-]{0,63}$/
export type EngineProtocol = 'claude-stream' | 'codex-rpc' | 'acp' | 'pi-rpc';
export type EngineSource = 'native' | 'builtin-preset' | 'acp-registry' | 'custom';
export type SafetyTier = 'L1-sandbox' | 'L2-host-gate' | 'L3-snapshot';

export interface EngineCapabilities {
  streaming: boolean;
  interrupt: boolean;
  nativeResume: 'native' | 'none';
  images: 'native' | 'path-fallback';
  modelSwitch: 'live' | 'next-turn' | 'startup-only' | 'none';
  allowCustomModel: boolean;
  effort: boolean;
  serviceTier: boolean;
  permissionModes: readonly UnifiedCockpitPermissionMode[];
  hostApproval: 'native' | 'acp-host' | 'pi-host' | 'none';
  accountPool: 'full-isolated' | 'env-profiles' | 'host-only';
  goalMode: 'native' | 'marker-loop' | 'none';
  terminalHandoff: 'native-resume' | 'open-cwd' | 'none';
  collaboration: {
    asParent: 'mcp' | 'cli' | 'host-tool' | 'both' | 'none';
    asChild: boolean;
    safetyTier: SafetyTier;
  };
}

export interface EngineModelPreferences {
  defaultModel?: string;
  customModels?: string[];
  hiddenModels?: string[];
  modelOrder?: string[];
}
```

### 4.2 SQLite 迁移 `v67`（紧接 [db.ts](../../../src/task-center/db.ts#L1722) 当前 `v66`）

现有 `local_engines.engine` 已为无枚举约束的 `TEXT PRIMARY KEY`，仅需重建放宽 `CHECK` 约束并补充开放式元数据与协作预设表：

```sql
-- 1. 重建 local_engines：放宽 kind，补充 protocol / spec_json / model_prefs_json / sort_order
CREATE TABLE local_engines_v67 (
  engine TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'builtin-preset'
    CHECK (kind IN ('native', 'builtin', 'builtin-preset', 'acp-preset', 'acp-registry', 'custom-acp', 'custom', 'pi-rpc')),
  protocol TEXT NOT NULL DEFAULT 'acp'
    CHECK (protocol IN ('claude-stream', 'codex-rpc', 'acp', 'pi-rpc')),
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 100,
  custom_command_json TEXT,
  custom_env_json TEXT,
  spec_json TEXT,                 -- 自定义或 Registry 引擎的命令/参数/图标/能力覆写
  model_prefs_json TEXT,          -- EngineModelPreferences JSON
  active_account_id TEXT,
  rotation_enabled INTEGER NOT NULL DEFAULT 0,
  rotation_strategy TEXT NOT NULL DEFAULT 'priority' CHECK (rotation_strategy IN ('priority', 'quota')),
  rotation_preempt_percent INTEGER,
  tos_acknowledged_at TEXT,
  last_detected_path TEXT,
  last_detected_version TEXT,
  last_scanned_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO local_engines_v67 (
  engine, kind, protocol, display_name, enabled, sort_order,
  custom_command_json, custom_env_json, active_account_id,
  rotation_enabled, rotation_strategy, rotation_preempt_percent,
  tos_acknowledged_at, last_detected_path, last_detected_version,
  last_scanned_at, created_at, updated_at
)
SELECT
  engine,
  CASE WHEN engine IN ('claude-code','codex','agy') THEN 'native' ELSE kind END,
  CASE engine
    WHEN 'claude-code' THEN 'claude-stream'
    WHEN 'codex' THEN 'codex-rpc'
    ELSE 'acp'
  END,
  display_name, enabled,
  CASE engine WHEN 'claude-code' THEN 10 WHEN 'codex' THEN 20 WHEN 'agy' THEN 30 ELSE 100 END,
  custom_command_json, custom_env_json, active_account_id,
  rotation_enabled, rotation_strategy, rotation_preempt_percent,
  tos_acknowledged_at, last_detected_path, last_detected_version,
  last_scanned_at, created_at, updated_at
FROM local_engines;

DROP TABLE local_engines;
ALTER TABLE local_engines_v67 RENAME TO local_engines;

-- 2. 重建 local_accounts：新增 'env_profile' 类型给轻量 ACP / Pi-RPC 环境配置复用
CREATE TABLE local_accounts_v67 (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL REFERENCES local_engines(engine) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('host_default', 'oauth', 'relay', 'api_key', 'env_profile')),
  label TEXT NOT NULL,
  account_key TEXT,
  account_label TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  route_kind TEXT NOT NULL DEFAULT 'unknown' CHECK (route_kind IN ('official', 'relay', 'api-key', 'unknown')),
  route_label TEXT,
  base_url TEXT,
  auth_mode TEXT,
  config_json TEXT,
  secret_ref TEXT,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('unauthenticated', 'ready', 'cooling', 'auth_expired')),
  cooldown_until TEXT,
  cooldown_reason TEXT,
  last_error TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  credential_slot TEXT
);
INSERT INTO local_accounts_v67 SELECT
  id, engine, kind, label, account_key, account_label, sort_order, enabled,
  route_kind, route_label, base_url, auth_mode, config_json, secret_ref,
  status, cooldown_until, cooldown_reason, last_error, last_used_at,
  created_at, updated_at, credential_slot
FROM local_accounts;
DROP TABLE local_accounts;
ALTER TABLE local_accounts_v67 RENAME TO local_accounts;
CREATE INDEX idx_local_accounts_engine_order ON local_accounts(engine, enabled, sort_order, created_at);

-- 3. 协作分工预设表（用户自定义/置顶常用复核搭档组合）
CREATE TABLE collaboration_presets (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('auto', 'verify', 'dual_review')),
  default_scope TEXT NOT NULL DEFAULT 'turn' CHECK (default_scope IN ('turn', 'session')),
  reviewers_json TEXT NOT NULL,   -- CollaborationReviewerSpec[]
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

---

## 5. HTTP / SSE 接口与 iOS 伴侣端兼容契约

### 5.1 新增与扩展的桌面管理接口（仅 `admin`，移动端继续返回 `403 DESKTOP_ONLY`）

| 方法与路径 | 用途 |
|---|---|
| `GET /api/v1/cockpit/catalog` | 返回合并后的完整可发现目录（30+ 内置 Preset + 缓存的 ACP Registry + Tier 1 本机已安装状态），零重子进程开销 |
| `POST /api/v1/cockpit/catalog/registry/sync` | 手动触发只读刷新官方 ACP Registry 缓存 |
| `POST /api/v1/cockpit/engines/custom` | 新建自定义 ACP 或 Pi-RPC 引擎（名称、协议、路径、逐行参数、环境变量模板、图标键） |
| `DELETE /api/v1/cockpit/engines/:engine` | 删除用户自定义引擎（内置引擎拒绝删除，仅可禁用） |
| `PUT /api/v1/cockpit/engines/order` | 持久化左侧「已启用」拖拽顺序（同步影响新建与交接默认排序） |
| `PATCH /api/v1/cockpit/engines/:engine/model-prefs` | 保存 `EngineModelPreferences`（默认模型、隐藏列表、排序、自定义模型 ID） |
| `POST /api/v1/cockpit/engines/probe-custom` | 自定义引擎保存前现场握手测试（执行 `initialize`，返回探测到的协议版本、模型数与支持能力） |
| `GET / POST / PATCH / DELETE /api/v1/cockpit/collaboration-presets` | 管理用户协作分工预设 |

### 5.2 既有移动端接口的增量向后兼容（`admin` 与 `mobile:<deviceId>` 共用）

- `GET /api/v1/health`：`capabilities` 增量添加 `dynamicEngines: true`、`mcpCollaboration: true`。
- `GET /api/v1/cockpit` 与 `GET /api/v1/cockpit/engines`：
  - 既有字段（`id / role / engine / models / permissionModes / accounts / status`）结构与语义 100% 保持不变；
  - 增量下发 `displayName`、`shortName`、`iconKey`、`protocol`、`category`、`capabilities: EngineCapabilities`、`safetyTier`。
- `POST /api/v1/stages/:stageId/switch` 与 `POST /api/v1/stages/:stageId/handoff`：
  - 放开三家引擎写死校验；响应体增量附带 `degradations?: string[]`（记录实际生效的降级说明，如摘要原地接力、图片路径引用、权限收紧）。

---

## 6. 已定稿 UI 整体重设计规范（视觉与交互基准）

所有界面严格遵循 [desktop/DESIGN.md](../../../desktop/DESIGN.md)：**90% 黑白灰中性留白 + 10% 单一信号蓝强调色（`#1f5fae` / `#6eb2ff`）、60px 深墨锚轨、本地 Geist / Geist Mono 字体、4px 严格栅格、Reicon 18/1.5/24、禁止嵌套框与单侧彩色竖条、禁止营销标语与冗余说明文案**。全套 30+ Agent 采用**统一单色几何品牌 SVG（`currentColor`）**，避免多色彩虹盘破坏秩序感。

已确认的可交互原型与真实 Chrome 视觉验证稿：
- 可交互展示页：[prototype.html](./assets/2026-12-11-multi-agent-redesign/prototype.html)

### 6.1 视图一：「Agent 接入中心」（取代原顶部横向 5 卡栏）
- **两栏 Master-Detail 布局**：左侧 `268px` 导航分为「全部总览」「已启用（支持拖拽排序，决定全局顺序）」「本机已发现·未启用（一键启用）」，底部固定「浏览全部 30+ 目录…」与「+ 自定义 ACP / Pi-RPC」。
- **右侧按 `capabilities` 自适应渲染**：
  - `full-isolated`（Claude / Codex / agy）：保留多账号遥测小方块网格、5H/7D 进度条、7D 折算金额/Token 与自动轮换链（[暗色效果图](./assets/2026-12-11-multi-agent-redesign/02-agents-center-claude-dark.png)）。
  - `env-profiles` / `host-only`（DSH / OMP / CodeBuddy / Gemini / OpenCode 等）：呈现能力条、折叠命令抽屉、本机默认环境与轻量 Profile 切换（未登录时直接提供可复制登录命令）+ 模型偏好列表，**零空额度条**（[亮色效果图](./assets/2026-12-11-multi-agent-redesign/01-agents-center-dsh-light.png)）。
- **「发现与接入 Agent」三 Tab 弹层**：主流目录 30+ 检索与分类过滤（[效果图](./assets/2026-12-11-multi-agent-redesign/03-agents-discovery-modal-light.png)）、ACP Registry 同步清单、以及自定义命令与现场握手测试表单（[效果图](./assets/2026-12-11-multi-agent-redesign/08-custom-acp-modal-dark.png)）。

### 6.2 视图二：「Agent + 模型」组合选择器与能力驱动底栏
- 新建会话与会话顶栏收敛为统一触发胶囊（`[单色图标] Agent · Model ▾`）。
- 弹层顶部带即时搜索与「最近常用」快捷组合，主体采用双栏结构（保留开启/关闭延时与 Safe-Triangle，左栏只列已启用 Agent + 底部「管理/发现更多」弱入口，右栏展示过滤后的可见模型与按需显现的思考强度）。
- 输入框底部控制胶囊（`◎ 目标`、`思考强度`、`速度档`、`账号`）**严格按当前 Agent 的 `capabilities` 显隐**，不支持项不占位（[宽屏效果图](./assets/2026-12-11-multi-agent-redesign/04-combo-picker-light.png) · [600px 窄窗效果图](./assets/2026-12-11-multi-agent-redesign/07-narrow-600-light.png)）。

### 6.3 视图三：异构跨 Agent 交接弹层
- 左栏顶部固定 `本会话接力 | 另开会话` 分段切换 + 筛选搜索；列表明确分区「当前」「曾参与本会话（置顶，优先原生接回）」「其他已启用」。
- 底部仅当双方存在真实能力落差时显示单行柔和提示（无落差零占位），紧接可选单行「给下一棒的补充指令」与主操作按钮（[效果图](./assets/2026-12-11-multi-agent-redesign/05-handoff-diff-light.png)）。

### 6.4 视图四：多 Agent 自主协作面板与红线分屏工作台
- 协作策略弹层保留 `仅本轮 | 持续每轮` 与三态策略图；新增「常用分工预设」一行快选（点击自动填满评审槽位），每槽位以克制中性标签透出该 Agent 的真实防护等级（`L1 沙箱` / `L2 审批拦截` / `L3 快照`），底栏标明主控协作通道（`MCP 自动挂载` / `Host Tool` / `CLI`）。
- 右侧分屏工作台展示跨引擎并发委派链路及全边框（无单侧色条）L2 红线冒泡确认卡（[暗色效果图](./assets/2026-12-11-multi-agent-redesign/06-collab-workbench-dark.png)）。

---

## 7. 分阶段垂直实施切片与验收标准（`MA-01`～`MA-05`）

| 切片 | 目标与核心变更 | 必过验证门槛 |
|---|---|---|
| **MA-01**<br>开放底座与驱动分层 | • `db.ts` `v67` 迁移与 `EngineId` / `EngineCapabilities` 开放化<br>• 拆解 `local-executor.ts`，抽离 `ClaudeDriver` / `CodexDriver` / `UniversalAcpDriver` + `agy-extension`<br>• `cli-scanner.ts` 升级为两级（Tier 1 毫秒静态探测 + Tier 2 懒探测）<br>• `/api/v1/cockpit` 与 `/engines` 增量下发元数据与能力表（兼容 iOS） | 既有全量 `pnpm test` 与桌面/核心 `tsc` 100% 绿灯；Claude / Codex / agy 行为零退化；Tier 1 扫描耗时 < 100ms |
| **MA-02**<br>`PiRpcDriver` 与首批高频实测 | • 实现轻量原生 `PiRpcDriver`（覆盖 `pi` & `omp`）<br>• 落地 `presets/{native,cn,global,oss}.ts` 首批高频档案（`dsh / codebuddy / mcode / zcode / kimi / qwen-code / gemini-cli / opencode / cursor / copilot / omp / pi`）<br>• 打通自定义 ACP / Pi-RPC 增删改与现场 `probe-custom` 握手测试 | 单测覆盖 ACP v2/v1 协商与 Pi JSONL 状态机；真实或隔离 Mock 探针跑通流式对话、打断、审批、模型切换与 Worktree Diff |
| **MA-03**<br>异构交接与 MCP/红线协作 | • 新增 `collab-mcp-server.ts`（ACP `mcpServers` + Pi `host-tool` 零配置挂载）<br>• `delegation-safety.ts` 四大红线接入 ACP 与 Pi 宿主审批网关（L2 硬拦截）<br>• 实现 `handoff-preflight.ts`、异构 `inplace` 自动降级摘要与 `fork` 校验<br>• 落地 `collaboration_presets` API 与存储 | 自动化 E2E 覆盖：异构 A↔B 原地/分叉交接、无原生续接自动摘要降级、ACP/Pi 主控通过 MCP 发起并发委派、L2 红线穿透 `bypassPermissions` 冒泡阻断 |
| **MA-04**<br>桌面端 UI 整体重设计 | • 按定稿原型重构 `engines-accounts.ts`（两栏接入中心 + 3 Tab 发现/自定义弹层）<br>• 重构组合选择器、能力驱动顶栏/底栏、交接弹层与协作分工预设面板<br>• 补齐 30+ 统一单色几何 SVG 图标并清理前端 200+ 处三家写死分支 | 桌面端单测与 `pnpm --filter desktop typecheck` 通过；亮色/暗色/600px 窄窗真实浏览器视觉走查零截断零重叠 |
| **MA-05**<br>全量 30+ 生态、Registry 与文档闭环 | • 补全剩余内置 Preset（`qoder / mimo / iflow / trae / grok / kiro / devin / droid / auggie / junie / vibe / muse / amp / cline / kilo / goose / hermes / openclaw`）<br>• 接入官方 ACP Registry 只读同步与缓存<br>• 同步更新 `CONTEXT.md`、`desktop/PRODUCT.md` 与移动端协议增量文档 | 全量 Preset Schema 校验与端到端回归 100% 通过；新 Core 与旧版移动端接口兼容回归通过 |

---

## 8. 落地状态

- `MA-01` ～ `MA-05` 已全部完成实现、自动化测试与桌面端实渲染视觉核验（2026-12-11）。
