# 偃师驾驶舱：Agent 扫描接入、多账号管理与自动轮换设计方案

日期：2026-12-02

状态：需求与设计决策已通过 `/grill-me` 讨论定稿（Q1～Q11 全部收敛）；本文件为正式设计规格，配套实施切片见 [2026-12-02-cockpit-agent-discovery-and-account-pool-slices.md](../../plans/2026-12-02-cockpit-agent-discovery-and-account-pool-slices.md)。暂未修改业务代码。

---

## 1. 背景与问题陈述

当前偃师驾驶舱（`executor: local`）在开源交付给外部开发者使用时存在四项明显瓶颈：

1. **静态绑定本机单一 CLI，缺少扫描与免配置接入**：启动时从 `config/task-center.json` 静态读取 `agents` 与单条 `claudeCommand` / `codexCommand` / `agyCommand`；桌面端已有的 `desktop/src-tauri/src/local_cli.rs` 仅服务于工厂模式的「导入连接」（未覆盖 `agy`，且跳过登录态）。外部用户首次下载使用时仍需手写配置，也无法查看未安装引擎的引导或覆盖自定义路径/参数。
2. **每家引擎仅支持单账号/单通道**：[session-model.ts](../../../src/task-center/session-model.ts) 的 `LocalModelCatalog` 与左侧引擎弹窗卡片按引擎维度只缓存一条 `accountLabel` / `quota`，无法在驾驶舱内直接登录、管理多个账号或将「官方订阅账号 + 中转/API Key」纳入同一引擎池。
3. **跨引擎切号能力不对称**：仓库已在 [agy-auth.ts](../../../src/task-center/agy-auth.ts) 与 [local-executor.ts](../../../src/task-center/local-executor.ts) 为 `agy` 建好了独立 `HOME` 凭据隔离和 `reconcileAgyAccountChange` 切号回收，但仅限被动监听外部 Antigravity 桌面端切号，尚未扩展到驾驶舱主动登录/切号，也尚未覆盖 Claude Code 与 Codex。
4. **撞限额时缺少平滑接力**：5 小时/7 天额度用尽或触发 `429` 时，用户需要去外部终端手动退出、重登再回到对话重试；同时多账号混用时缺乏项目级安全护栏（存在私有仓库误切到个人号或第三方中转的风险）。

### 核心设计目标、合规边界与外部参考

1. **BYOS（Bring Your Own Subscription）本机自用边界**：
   - 严格调用**未修改的官方 CLI**（`claude`、`codex app-server`、`agy acp`）及其原生登录命令，绝不自建非官方 OAuth 客户端，绝不抽取 OAuth token 做对外模型中转或多人共享池；
   - 契合 **Google Antigravity（agy）新条款**（明确允许通过未修改的 `agy acp` + 个人账号登录作为第三方交互 UI / 子代理调用，但反对抽 token 做裸代理和消费号高并发刷池）以及 **Anthropic / OpenAI** 对消费订阅的合规要求；
   - 默认提供「多账号管理 + 额度聚合展示 + 手动一键切号」，将**自动故障转移（限额/429 后切下一个）**与**阈值预切**设计为用户显式开启的开关，并在开启时展示清晰的厂商 ToS 风险说明。
2. **原对话不另开、优先原生续接**：
   - 无论是手动切号还是自动轮换，会话始终留在**原对话（同一工作项、同一 Worktree、同一轮次时间线）**中；
   - 通过隔离目录选择性软链共享三家本地会话历史目录（`agy` 的 `conversations/` + `brain/`、`Claude Code` 的 `projects/`、`Codex` 的 `sessions/`），优雅回收旧账号子进程后，新账号直接按原 `sessionId / threadId` 原生 `session/load` / `--resume` / `thread/resume` 续接；仅当上游偶发拒绝跨号/跨中转加载时，原地降级为 `handoff-briefing` 摘要续接。
3. **提炼自 T3 Code（`pingdotgg/t3code`）与 Orca（`stablyai/orca`）的成熟实践**：
   - **借鉴 T3 Code**：BYOS 定位、自动扫描 + 自定义二进制路径、点「登录」直连浏览器 OAuth 并支持内嵌终端兜底、聚合 Limits 额度视图、底层按标准 ACP 抽象预留通用扩展位；
   - **借鉴 Orca**：Preflight 扫描带缓存与超时且跳过已禁用引擎、按引擎覆盖 `二进制路径 / 参数 / 环境变量`、项目级账号绑定与白名单；
   - **主动规避 Orca 的两个典型坑**：① 不拷贝静态 `auth.json`、不让多个进程/外部终端并发覆写同一托管凭据目录，避免 OAuth **refresh token 轮转互踢导致反复 401**；② Codex 切号前必须确认旧 `app-server` 优雅退出并释放 `thread-writer-locks`，避免 `-32600 thread already has an active writer`。

---

## 2. 已确认的设计决策（Q1～Q11）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| Q1 | 核心对象模型 | **引擎 + 账号池**：驾驶舱以 `Claude Code` / `Codex` / `agy` 为一级引擎，每个引擎下挂多账号/通道（官方 OAuth、API Key、中转）；新建会话默认选引擎并由账号池调度，允许单会话或单项目可选固定账号。 |
| Q2 | 合规边界与自动轮换定位 | **本机自用 + 保守默认**：绝不抽 token 对外代理；默认提供多账号管理、额度聚合展示与手动一键切号；自动故障转移（限额/429 切号）与按额度阈值预切作为用户显式开关并附带 ToS 风险提示；同引擎不默认并发刷池。 |
| Q3 | Agent 扫描与添加首版范围 | **首版聚焦三家一等公民（Claude Code / Codex / agy）+ 架构预留自定义 ACP**：启动与管理页自动扫描三家路径/版本/登录态，支持启用禁用、覆盖二进制路径/启动参数/环境变量、未安装展示安装指引；数据模型与接口预留 `custom-acp` 扩展位，通用 ACP Registry 留二期。 |
| Q4 | 凭据隔离模式 | **宿主默认开箱即用 + 托管多账号全隔离目录**：首次启动自动识别宿主已登录的默认 CLI 作为默认条目（零重新登录上手）；在驾驶舱内新增的 OAuth / API Key / 中转账号全部落在 `<dataDir>/accounts/<engine>/<accountId>/` 独立隔离目录，绝不覆盖或污染宿主 Keychain / `~/.codex` / `~/.claude`；启用多号池时提示用户可停用宿主条目防 token 互踢。 |
| Q5 | 账号登录与添加交互流 | **浏览器直连引导 + 内嵌终端（PTY）兜底，同弹窗兼容官方 OAuth 与 API Key/中转**：官方登录 100% 调未修改原生 CLI（Codex `account/login` 或 `codex login`、Claude `claude auth login`、agy `agy acp --login`），自动捕获授权 URL 拉起系统浏览器并在完成后自动探测身份入池；遇到 SSO/设备码/交互异常可一键展开内嵌终端完成。 |
| Q6 | 同对话原地切号与连续性 | **不另开会话、原生续接优先**：将现有 `reconcileAgyAccountChange` 泛化为三家通用的 `reconcileAccountChange`（空闲立即回收，运行中等本轮结束回收）；下一轮在原对话内用新账号按原 `sessionId / threadId` 直接原生续接；偶发跨号/跨中转被上游拒绝时原地降级为 `handoff-briefing`；撞限额中途若本轮无工具副作用则切号后自动重发，若已产生写文件/命令副作用则切好号后停在原对话等一键确认继续。 |
| Q7 | 选号策略与三家额度差异 | **默认顺位粘性 + 故障转移，可选剩余额度优先**：池内账号支持拖拽排序（默认官方号在前、API Key/中转在后兜底）；顺位粘性保护 Prompt Cache 命中率与降低风控；达到可选预切阈值或运行时 `quota_exceeded` / `429` / `auth_expired` 时标记冷却至 `resetsAt`（或默认冷却期）并顺位切下一个；**Claude Code 坚持只做运行时被动限额感知**，不爬非官方额度接口。 |
| Q8 | 账号绑定粒度 | **全局池默认 + 项目级可选锁定/白名单 + 会话级可见可切**：默认所有项目共享引擎全局池；项目级可按需限制仅允许使用指定账号或禁止切到外部中转（保护公司私有代码不外流）；会话页显示当前账号标签并支持随时手动切号。 |
| Q9 | 开源冷启动与持久化 | **驾驶舱零配置冷启动 + 独立运行时注册表全热生效**：无需手写 `config/task-center.local.example.json` 里的 `agents`，启动自动扫描启用已安装引擎；引擎配置、账号池、排序与轮换策略存 SQLite 并在运行中**全部免重启热生效**，经 SSE 实时同步；与 Docker 工厂模式 `SetupService` / `desktop-setup.json` 保持解耦。 |
| Q10 | 密钥存储与共享/隔离清单 | OAuth token 由各家 CLI 原生管理在各自隔离目录中；用户手填的 **API Key / 中转 Key / 敏感 Header** 统一存入 `<dataDir>/cockpit-account-secrets.json`（`0600` 原子写入，沿用 [setup-overrides.ts](../../../src/task-center/setup-overrides.ts) 惯例，避免后台核心在 macOS 锁屏时读 Keychain 弹窗或失败），接口与日志严格脱敏。共享软链：本地对话目录、Skills/Rules/Plugins/MCP、`.ssh`/`.gitconfig`；严格隔离：token/`auth.json`/`.credentials.json`、中转 `baseUrl`/`env`、`cache/`、SQLite 索引锁文件。 |
| Q11 | UI 布局与多账号探测节流 | **左侧快捷弹窗保持轻量 + 独立「引擎与账号管理」视图**（与现有「管理技能 →」同范式）：快捷卡片展示当前激活账号、额度条、池摘要、**卡片内快捷切号下拉**与「管理账号 →」入口，弹窗顶部提供「扫描 / 添加」；完整管理视图承载扫描结果、路径覆盖、多账号池、排序、登录与轮换配置。探测节流：仅激活号常规轮后（60s 冷却）与周期（12min）刷新，备用号仅在打开管理页、手动刷新、接近预切阈值或冷却到期时**按需串行（并发=1 + 缓存）**探测。 |

---

## 3. 用户故事

1. 作为首次下载开源版偃师的开发者，我希望零配置直接启动驾驶舱后，系统自动扫描出我本机已安装的 Claude Code、Codex 与 `agy`（包含版本与已有登录态）并立刻可用；未安装的引擎清晰标示并提供官方安装命令，无需手写 JSON 或重启核心。
2. 作为通过 `nvm`、Homebrew、独立安装器或包装命令（如 Magpie）安装 CLI 的开发者，我希望在「引擎与账号管理」里手动覆盖某个引擎的二进制路径、启动参数与环境变量，并能随时禁用我不想用的引擎（禁用后不再触发任何后台扫描或探测）。
3. 作为拥有多个个人/工作订阅账号的开发者，我希望在某个引擎下点击「添加账号」，直接点「官方账号登录」拉起浏览器完成原生 OAuth 登录（遇到 SSO/设备码时能展开内置终端完成），且新登录的账号完全独立隔离，不会顶掉我平时在系统终端里登录的默认账号。
4. 作为同时使用官方订阅和本地/第三方中转（如 `127.0.0.1` 中转或 API Key）的用户，我希望在同一个「添加账号」弹窗中也能配置中转地址、API Key、自定义请求头与模型，并把中转排在官方账号之后作为额度用尽时的无缝兜底。
5. 作为正在驾驶舱里与 `agy`、Codex 或 Claude Code 深度对话的用户，我希望在左侧引擎快捷卡片里一键切换当前激活账号（或在当前会话顶部直接切号），切完后直接在**原对话**里发下一条消息继续流转，不需要另开新会话，也不丢失上下文与技能配置。
6. 作为开启了「限额自动轮换」的重度用户，我希望当某轮对话撞到 `Individual quota reached` / `429` 时，系统自动把当前账号标为冷却（按重置时间自动恢复），在**原对话**里自动切到下一个可用账号继续：若刚发出还没执行工具则无感重发；若已跑了一半命令或改过文件，则切好新号并暂停等我确认继续，绝不误重跑破坏性命令。
7. 作为在公司私有仓库开发代码的工程师，我希望为该公司项目设置账号白名单（例如「只允许公司官方账号，禁止切到第三方中转或个人号」），确保自动轮换绝不会把私有代码误发给不允许的上游。
8. 作为在同一个引擎下挂了 3～5 个账号的用户，我希望系统不会因为后台疯狂轮询所有备用账号而拖慢机器或触发厂商风控，仅保持当前激活号实时刷新，打开账号管理页或准备切号时才串行按需刷新备用号额度。

---

## 4. 系统架构与核心状态机

### 4.1 运行时架构与模块边界

对照 `ProjectRegistry`（LP-01）的成熟模式，新增 **`EngineAccountRegistry`**、**`CliScanner`**、**`AccountAuthManager`** 与 **`AccountPoolSelector`**，并让 `AgentRegistry`、`LocalModelCatalog`、`LocalStageExecutor`、`LocalSkillCatalog` 与 `http.ts` 动态消费实时视图：

```mermaid
flowchart LR
    subgraph Desktop["偃师桌面端（Tauri / Browser）"]
        Popover["左侧引擎快捷弹窗\n当前激活号 · 额度条 · 池摘要\n一键切号下拉 · 扫描入口"]
        MgrView["独立「引擎与账号管理」视图\n扫描结果 · 路径/参数覆写\n账号池 · 排序 · 轮换开关"]
        LoginModal["添加账号弹窗\n官方 OAuth (浏览器+PTY兜底)\nAPI Key / 中转配置"]
        SessBar["会话顶部账号胶囊\n当前账号展示 · 原地切号"]
    end

    subgraph Core["任务中心核心（免重启热生效）"]
        HTTP["HTTP & SSE API\n/api/v1/cockpit/engines*\n/api/v1/cockpit/accounts*\n/sessions/:id/switch-account"]
        Reg["EngineAccountRegistry (新增)\n合并扫描态 + 静态兼容 + SQLite v58\n热更新引擎/账号/项目白名单"]
        DB["SQLite (v58)\nlocal_engines · local_accounts\nlocal_project_account_policies"]
        Secrets["cockpit-account-secrets.json\n0600 原子写入 · 仅存 API/中转 Key"]
        Scanner["CliScanner (新增)\nPATH / Homebrew / codex-bin / App\n缓存 · 超时 · 跳过禁用引擎"]
        AuthMgr["AccountAuthManager (新增)\n三家隔离目录构造 + 软链共享\n原生登录编排 (URL捕获 + PTY)"]
        Selector["AccountPoolSelector (新增)\n顺位粘性 / 剩余额度优先\n项目白名单 · 冷却管理"]
        Catalog["LocalModelCatalog (升级)\n按 (engine, accountId) 缓存状态\n激活号常规刷新 · 备用号串行节流"]
        Exec["LocalStageExecutor (升级)\n三家统一 reconcileAccountChange\n同对话原生续接 + handoff 兜底"]

        HTTP <--> Reg
        Reg <--> DB
        Reg <--> Secrets
        HTTP --> Scanner
        HTTP --> AuthMgr
        AuthMgr --> Reg
        Reg --> Catalog
        Reg --> Selector
        Exec --> Selector
        Exec --> AuthMgr
        Exec --> Catalog
    end

    Popover <--> HTTP
    MgrView <--> HTTP
    LoginModal <--> HTTP
    SessBar <--> HTTP
```

### 4.2 账号状态机（单账号健康与冷却生命周期）

```mermaid
stateDiagram-v2
    [*] --> unauthenticated: 新建 OAuth 槽位 / 扫描发现未登录
    [*] --> ready: 宿主已登录 / 添加有效中转或 Key

    unauthenticated --> authenticating: 点击「登录」拉起原生 CLI
    authenticating --> ready: OAuth 完成并探测到 accountKey
    authenticating --> unauthenticated: 用户取消或登录超时

    ready --> active: 被设为当前主号 / 被会话选中
    active --> ready: 用户手动切到其他号 / 排序下调

    active --> cooling: 触发 429 / quota_exceeded / 达到预切阈值
    ready --> cooling: 探测发现 5h 或 7d 已达 100%
    cooling --> ready: 到达 resetsAt / 冷却超时 / 用户手动解除冷却

    active --> auth_expired: 运行时 401 / 403 / refresh token 失效
    ready --> auth_expired: 探测返回鉴权失败
    auth_expired --> authenticating: 点击「重新登录」

    ready --> disabled: 用户手动停用
    active --> disabled: 用户手动停用 (触发切至下一个可用号)
    cooling --> disabled: 用户手动停用
    disabled --> ready: 用户重新启用
```

### 4.3 同对话原地切号与限额轮换时序

```mermaid
sequenceDiagram
    participant User as 用户 / 驾驶舱
    participant Core as LocalStageExecutor
    participant Pool as AccountPoolSelector
    participant OldCLI as 旧账号 CLI 子进程
    participant NewCLI as 新账号 CLI 子进程

    alt 场景 A：用户在账号界面或会话顶部手动切号
        User->>Core: 切换激活账号为 Account B
        Core->>OldCLI: 写 retire-request.json (reason: account_changed)
        Note over OldCLI: 空闲立即休眠退出；跑轮中待本轮 end_turn 后退出
        OldCLI-->>Core: 优雅退出 (Codex 释放 thread-writer-lock)
        User->>Core: 在原对话发送下一条消息
        Core->>NewCLI: 用 Account B 隔离目录启动 (共享本地会话软链)
        NewCLI->>NewCLI: 原生 session/load / --resume / thread/resume
        NewCLI-->>User: 在原对话无缝继续流转
    else 场景 B：开启自动轮换，本轮中途撞 429 / 额度用尽
        OldCLI-->>Core: 返回 quota_exceeded / rate_limited (附可选 resetsAt)
        Core->>Pool: 标记 Account A 冷却，按项目白名单与策略选 Account B
        Core->>OldCLI: 优雅停止旧进程
        Core->>NewCLI: 在同一工作项 & Worktree 启动 Account B 尝试原 sessionId 续接
        alt 原生续接偶发被上游拒绝
            Core->>NewCLI: 原对话内自动降级为 handoff-briefing 新原生会话
        end
        alt 本轮尚未产生工具/文件副作用
            Core->>NewCLI: 自动重发刚才被中断的用户消息
            NewCLI-->>User: 几乎无感完成回复（顶部胶囊显示已切至 Account B）
        else 本轮已执行工具调用或修改文件
            Core-->>User: 原对话内提示「已切换至 Account B，点击继续」避免重复副作用
        end
    end
```

---

## 5. 数据模型、存储与隔离目录契约

### 5.1 SQLite 迁移（`v58`）

当前数据库最高版本为 `v57`（见 [db.ts](../../../src/task-center/db.ts#L1388-L1412)），新增只追加迁移 **`v58`**：

```sql
CREATE TABLE local_engines (
  engine TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'builtin' CHECK (kind IN ('builtin', 'custom-acp')),
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  custom_command_json TEXT,        -- 可选 JSON 字符串数组，覆盖默认命令/路径，如 ["/custom/codex","app-server"]
  custom_env_json TEXT,            -- 可选非机密环境变量 JSON 对象（如 HTTPS_PROXY）
  active_account_id TEXT,          -- 当前用户选定/活跃的主账号 ID
  rotation_enabled INTEGER NOT NULL DEFAULT 0,
  rotation_strategy TEXT NOT NULL DEFAULT 'priority' CHECK (rotation_strategy IN ('priority', 'quota')),
  rotation_preempt_percent INTEGER, -- 可选预切阈值（例如 95，NULL 表示仅撞限额时切号）
  tos_acknowledged_at TEXT,        -- 用户开启自动轮换时确认 ToS 风险提示的时间
  last_detected_path TEXT,
  last_detected_version TEXT,
  last_scanned_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE local_accounts (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL REFERENCES local_engines(engine) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('host_default', 'oauth', 'relay', 'api_key')),
  label TEXT NOT NULL,             -- 用户可读名称，如「本机默认」「工作 Ultra」「本地中转」
  account_key TEXT,                -- 不可逆账号指纹（如 sub:sha256 / email:sha256），用于去重与切号识别
  account_label TEXT,              -- 脱敏展示身份，如 q***@gmail.com
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  route_kind TEXT NOT NULL DEFAULT 'unknown' CHECK (route_kind IN ('official', 'relay', 'api-key', 'unknown')),
  route_label TEXT,                -- 如 Google AI Ultra / ChatGPT Pro / 中转 · 127.0.0.1
  base_url TEXT,                   -- 仅 relay/api_key 非机密地址（不含 userinfo/query）
  auth_mode TEXT,                  -- 如 bearer / x-api-key / x-goog-api-key
  config_json TEXT,                -- 非机密扩展配置（如自定义模型列表、非机密固定请求头、Codex model_provider）
  secret_ref TEXT,                 -- 指向 cockpit-account-secrets.json 中的键名（绝不存明文密钥）
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('unauthenticated', 'ready', 'cooling', 'auth_expired')),
  cooldown_until TEXT,             -- ISO 时间戳；到达后自动恢复 ready
  cooldown_reason TEXT,
  last_error TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_local_accounts_engine_order
  ON local_accounts(engine, enabled, sort_order, created_at);

CREATE TABLE local_project_account_policies (
  project_id TEXT NOT NULL,
  engine TEXT NOT NULL REFERENCES local_engines(engine) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'inherit' CHECK (mode IN ('inherit', 'pin', 'allowlist')),
  allowed_account_ids_json TEXT,   -- JSON 数组（pin 时长度=1，allowlist 时为允许列表）
  block_relays INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, engine)
);

-- 会话级账号绑定：允许新建或运行中的驾驶舱工作项记录指定/上次使用的账号
ALTER TABLE work_items ADD COLUMN account_id TEXT;
ALTER TABLE work_items ADD COLUMN account_pinned INTEGER NOT NULL DEFAULT 0;
```

字段与合并约束：
- **零配置冷启动兼容**：首次启动且 `local_engines` 为空时，自动写入三家内置引擎记录（`claude-code`、`codex`、`agy`），执行一次 Preflight 扫描：检测到本机可执行文件的引擎自动 `enabled = 1`，未检测到的默认 `enabled = 0`（用户可在管理页看到并随时一键查看安装指引或手动指定路径启用）；同时为检测到本机配置或登录态的引擎自动建一条 `kind = 'host_default'` 的默认账号条目。
- **静态配置平滑兼容**：若用户现有 `config/task-center.json` 显式配置了 `local.claudeCommand` / `local.codexCommand` / `local.agyCommand` 或 `agents`，将其作为初始默认命令与并发上限参考；一旦用户在驾驶舱内修改了引擎路径或启停，以 SQLite `local_engines` 为准，免重启生效。
- **工厂模式完全解耦**：仅在 `config.executor === 'local'` 时启用 `EngineAccountRegistry` 与上述表；Docker 工厂模式继续完全使用 `SetupService`、`desktop-setup.json` 与 `ModelProxy`，零影响。

### 5.2 受限密钥文件（`<dataDir>/cockpit-account-secrets.json`）

沿用 [setup-overrides.ts](../../../src/task-center/setup-overrides.ts) 的原子写入与权限规范：
- 文件权限强制 `0o600`，目录权限 `0o700`，写入采用「同目录 `wx` 临时文件 + `renameSync`」原子替换；
- 结构仅保存用户手填的敏感项（`apiKey`、以及含凭证的自定义请求头值），键名为 `local_accounts.secret_ref`；
- **严格红线**：密钥文件绝不进入 SQLite、绝不通过 HTTP/SSE 返回给前端、绝不写入日志或诊断摘要（API 仅返回 `secretConfigured: boolean`）；删除账号时同步清理对应密钥条目并安全删除隔离目录。

### 5.3 三家隔离目录布局与「共享 vs 隔离」清单

所有托管账号（`kind !== 'host_default'`）的运行根目录统一落在 `<dataDir>/accounts/<engine>/<accountId>/`（目录名严格校验安全边界，清理复用 [agy-auth.ts](../../../src/task-center/agy-auth.ts#L551-L580) 的 `removeTreeWithoutFollowingSymlinks`，**绝不跟随符号链接误删真实 `$HOME`**）：

| 引擎 | 注入环境变量 | 必须严格隔离（独立文件/目录） | 选择性软链共享（指向宿主目录） |
|---|---|---|---|
| **Claude Code** | `CLAUDE_CONFIG_DIR=<acctDir>`（中转/Key 场景额外注入 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`） | `.credentials.json`、macOS Keychain 槽（Claude 原生按 `CLAUDE_CONFIG_DIR` 哈希自动隔离）、`settings.json`（由模板合并公共偏好 + 本账号中转 env，不反写宿主）、`cache/`、`statsig/` | `projects/`（**跨号原地 `--resume` 关键**）、`skills/`、`commands/`、`agents/`、`plugins/`、`CLAUDE.md` |
| **Codex** | `CODEX_HOME=<acctDir>`（中转/Key 场景按隔离 `config.toml` 配置 `model_provider` + `base_url` + 临时 env key） | `auth.json`（0600，绝不跨账号拷贝防 refresh token 失效）、`config.toml`（独立写入中转或官方配置）、`log/`、`cache/`、`tmp/` | `sessions/`（**跨号原地 `thread/resume` 关键**）、`skills/`、`AGENTS.md` |
| **agy** | `HOME=<acctDir>`、`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`（非登录态运行附加 `SSH_CONNECTION` 防弹浏览器；API Key 场景注入 `GEMINI_API_KEY`） | `.gemini/antigravity-cli/antigravity-oauth-token`（0600）、`cache/`、`conversation_summaries.db*`（防 SQLite WAL 锁冲突）、`jetski-standalone-oauth-token` | 顶层 `.ssh`/`.gitconfig`/`.config`/`.local`/`.agents`/`Library`；`.gemini/` 下 `config`/`rules`/`skills`/`plugins`；`.gemini/antigravity-cli/` 下 `conversations/` + `brain/`（**跨号原地 `session/load` 关键**）+ `settings.json` |

> **关键防坑规则（来自 Orca 经验）**：
> - 对 `host_default` 条目，沿用宿主默认路径；当同一引擎下用户添加了托管 OAuth 账号并开启自动轮换时，UI 给出温和提示：「宿主默认账号与外部终端共享登录态，若同时在外部终端使用同一账号可能导致 refresh token 刷新冲突，建议在偃师内独立登录或停用宿主默认条目」。
> - 对 **agy** 托管账号：执行 `agy acp --login` 时**不设置 `SSH_CONNECTION`**（允许拉起或输出 OAuth URL），登录完成后令牌直接落在 `<acctDir>/.gemini/antigravity-cli/antigravity-oauth-token`（因为设了 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`，绝不碰 macOS 系统 Keychain）；平时运行 `agy acp` 与探测命令时直接复用该持久化隔离目录（并在需要时同步刷新缺失的顶层软链）。

---

## 6. 三家 CLI 适配器与核心编排契约

### 6.1 Preflight CLI 扫描器（`src/task-center/cli-scanner.ts`）

借鉴 Orca 的 `installed-agent-detection` 与仓库已有的 [codex-bin.ts](../../../src/task-center/codex-bin.ts)：
- **扫描位置（跨平台友好）**：
  - `Claude Code`：`PATH`、`~/.local/bin/claude`、`/opt/homebrew/bin/claude`、`/usr/local/bin/claude`；
  - `Codex`：直接复用 [resolveCodexBinary](../../../src/task-center/codex-bin.ts#L171)（支持 `~/.local/bin/codex`、独立安装器、PATH、`ChatGPT.app` / `Codex.app` 内置包，按 SemVer 选最新版本）；
  - `agy`：`PATH`、`~/.local/bin/agy`、`/opt/homebrew/bin/agy`、`/Applications/magpie.app/Contents/MacOS/magpie`（标注为 Magpie 包装，可选原生 `agy` 优先或沿用用户覆盖）。
- **扫描输出（只读、零副作用、单命令 3s 超时）**：
  - `installed: boolean`、`candidates: Array<{ path, version?, source }>`、`selectedPath?: string`、`version?: string`、`hostAuthDetected: 'oauth' | 'relay' | 'api-key' | 'none'`、`installHint: { command: string; docsUrl: string }`；
  - **跳过禁用引擎**：后台周期刷新绝不对 `enabled = 0` 的引擎拉起任何子进程；仅在用户手动点「重新扫描」或首次冷启动时扫描全量三家安装路径。
  - **自定义路径校验**：用户手动覆盖路径时，校验文件存在且可执行，并可一键执行轻量 `--version` / 协议握手连通性检测。

### 6.2 统一官方 OAuth 登录编排器（`src/task-center/account-auth.ts`）

借鉴 T3 Code 的「浏览器直连 + 终端兜底」登录体验，核心维护短生命周期的 `LoginSession`（单账号单飞，超时自动清理）：

| 引擎 | 隔离目录登录命令 / 协议 | URL 捕获与浏览器直连 | PTY 终端兜底 | 登录完成后的身份回读 |
|---|---|---|---|---|
| **Codex** | 优先通过 `codex app-server`（设 `CODEX_HOME=<acctDir>`）调用 `account/login`；旧版回退 `codex login` | 直接读取 `account/login` 返回的 `authUrl`（或捕获 stdout 中的 `https://auth.openai.com/...`），由桌面端自动打开系统浏览器 | 支持切换展开内嵌 PTY 交互（支持 device auth / 手动回调） | `account/read` 获取 `email`、`planType`、`workspaceName` 与 `account/rateLimits/read` |
| **Claude Code** | `CLAUDE_CONFIG_DIR=<acctDir> claude auth login [--claudeai \| --console \| --sso]` | 捕获 stdout/stderr 授权 URL 自动拉起浏览器（允许透传可选 `--email` 预填） | 同上，内嵌 PTY 实时透传终端输出与按键（支持粘贴回调码 / SSO 选择） | `CLAUDE_CONFIG_DIR=<acctDir> claude auth status --json` 读取登录方式与账号邮箱 |
| **agy** | `HOME=<acctDir> AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy acp --login` | 捕获 stdout/stderr 中的 `https://accounts.google.com/o/oauth2/auth...` 自动拉起浏览器 | 同上，内嵌 PTY 兜底（处理终端确认或手动粘贴 code） | 解析 `<acctDir>/.gemini/antigravity-cli/antigravity-oauth-token` JWT 提取稳定 `accountKey` / `accountLabel`，并跑一次轻量 `agy acp initialize -> authenticate` 读取套餐档位（如 `Google AI Ultra`） |

**API Key / 中转通道创建流程**：
- 无需登录进程：表单接收 `label`、`kind ('relay' | 'api_key')`、`baseUrl`、`apiKey`、`authMode`、`headers`、可选 `models`；
- URL 复用 [setup.ts](../../../src/task-center/setup.ts) 安全校验（拒绝内嵌 `userinfo`、非法协议）；
- 生成隔离目录配置（Claude 写隔离 `settings.json` env，Codex 写隔离 `config.toml` `[model_providers.<id>]`，agy 注入 `GEMINI_API_KEY`），密钥原子写入 `cockpit-account-secrets.json`；
- 保存前/保存后提供「测试连通性」按钮（拉起一次零计费的 `initialize` / `model/list` / `models` 探针验证通道可用）。

### 6.3 账号池调度与轮换算法（`src/task-center/account-pool.ts`）

给定 `(engine, projectId, sessionAccountConstraint?)`，选号顺序严格按以下管道执行：

1. **候选集过滤**：
   - 取该引擎下 `enabled = 1` 的全部账号；
   - 应用**项目级策略**（`local_project_account_policies`）：
     - `block_relays = 1` → 剔除 `kind = 'relay'`（及自定义非官方 `base_url`）的账号；
     - `mode = 'pin'` → 仅保留指定 `accountId`；
     - `mode = 'allowlist'` → 仅保留白名单内的账号；
   - 若会话显式锁定了账号（`account_pinned = 1`），仅使用该账号（不自动跨号轮换，但允许用户在会话内手动改选）；
   - **自动清理已过期的冷却**：若 `status = 'cooling'` 且 `cooldown_until <= now`，自动复位为 `ready`。
2. **健康过滤**：
   - 剔除 `status` 为 `unauthenticated`、`auth_expired`、`cooling` 的账号；
   - 若用户开启了自动轮换且配置了**预切阈值**（如 `rotation_preempt_percent = 95`），对有精确额度的引擎（`agy` / `codex`），若某账号任意主窗口（5h 或 7d，agy 对应当前所选模型分组 `Gemini` 或 `Claude/GPT`）`usedPercent >= threshold`，在池内**存在其他更健康候选号**时跳过该账号（如果所有号都超阈值，则不盲目拒服，回落选剩余最高或顺位第一并给出告警）。
3. **排序选号**：
   - **`priority` 模式（默认，顺位粘性）**：优先沿用引擎的 `active_account_id`（若其在健康候选集中），否则按 `sort_order ASC` 取第一顺位；保证同一工作时段内粘在同一个账号上，最大化 Prompt Cache 命中率、降低并发多号风控；
   - **`quota` 模式（可选，剩余额度优先）**：对 `agy` / `codex` 按「5h 剩余比例降序 → 7d 剩余比例降序 → `sort_order ASC`」排序；对无精确额度数字的账号（Claude OAuth、中转、API Key）维持 `sort_order ASC`。
4. **运行时限额/鉴权错误回写与冷却**：
   - 扩展 [classifyRuntimeAlert](../../../src/task-center/session-model.ts#L232) 同步提取重置时间（例如 agy 的 `Resets in 2h47m37s`、Codex `rateLimits.primary.resetsAt`、Claude 429 报错中的重置提示）：
     - `quota_exceeded` / `rate_limited` → 写入 `status = 'cooling'`，`cooldown_until = parsedResetsAt ?? now + defaultCooldownMs`（默认：agy/Codex 解析不到重置时间按 15 分钟，Claude 按 30 分钟）；
     - `auth_expired`（401/403/令牌失效）→ 写入 `status = 'auth_expired'`，标红提示重新登录，不再自动重试该号直至重新认证；
   - 允许用户在管理页对任意冷却账号点击「立即恢复可用」手动清除冷却。

### 6.4 三家统一的同对话原地切号（`LocalStageExecutor` 升级）

将 [local-executor.ts](../../../src/task-center/local-executor.ts#L623) 现有的 `reconcileAgyAccountChange` 泛化为 **`reconcileAccountChange(engine, nextAccountId, reason)`**：
- 扩展 `activeRuns` 跟踪表覆盖 `claude-code`、`codex`、`agy` 三家正在运行的本地会话，在 `LocalRecord` 中记录 `accountId`、`accountLabel`、`accountKey` 与 `isolatedHomeDir`；
- **场景 1：用户在账号面板切换引擎主账号（或宿主默认账号变更）**：
  - 筛选该引擎下未锁定账号（`account_pinned !== 1`）且当前运行账号 ≠ 新账号的常驻会话；
  - 向其控制目录写入 `retire-request.json`（`reason: 'account_changed'`）：
    - 空闲会话立即优雅退出休眠（Codex 确保退出后校验无残留 `thread-writer-locks`）；
    - 正在跑轮的会话设置 `retireAfterTurn = true`，待当前轮 `end_turn` 结束后优雅退出休眠；
  - 用户下次在**原对话**发消息时，自动以新账号的隔离目录唤醒，按原 `sessionId / threadId` 执行原生 `resume / session/load`。
- **场景 2：用户在当前会话顶部手动切号（`POST /api/v1/cockpit/sessions/:stageId/switch-account`）**：
  - 仅针对该单个会话：更新其目标 `accountId`（按用户勾选决定是否仅本会话临时锁定），优雅停掉旧账号子进程；若当前空闲可立即静默或待下条消息以新账号原生续接。
- **场景 3：开启自动轮换，本轮运行中撞到 `quota_exceeded` / `rate_limited`**：
  - 判定条件：`engine.rotationEnabled === true`、`!workItem.accountPinned`、本次用户消息自动轮换重试次数 `< maxRotationsPerTurn`（默认 `Math.min(poolSize - 1, 3)` 防死循环）；
  - 标记原账号进入 `cooling`，向 `AccountPoolSelector` 请求下一个健康账号 `nextAccount`；
  - 优雅停止旧账号进程，在**同一工作项、同一 Worktree** 创建新 Attempt（`a(n+1)`），写入一条柔和的系统事件条（如 `账号 A 额度已达上限，已切换至账号 B 继续`）；
  - **原地续接与降级**：优先传原 `sessionId / threadId` 走原生 `session/load` / `--resume` / `thread/resume`；若握手/加载阶段收到明确跨号不兼容错误（如 `trajectory not found` / `unauthorized` / Codex 加密内容不兼容），**自动在原对话内降级为 `handoff-briefing`** 重启一次原生新线程（用户视角仍在同一个对话流里）；
  - **副作用分级保护**：检查本轮已解析的 `SessionStep` 是否出现过非只读工具调用（`edit` / `command` / MCP 写操作）：
    - **零副作用**（例如刚发出提示词就 429，或只读过文件）：通过现有 `pending-wakeup.json` 自动重发刚被中断的那条用户消息；
    - **已有副作用**：新账号就绪后将轮次落为 `waiting`，展示醒目提示条「已切换至账号 B，因上一轮已执行工具操作，请核对当前改动后点击继续」，并提供「继续完成原任务」一键按钮。

### 6.5 多账号探测节流（`LocalModelCatalog` 升级）

将 [session-model.ts](../../../src/task-center/session-model.ts) 的缓存键从单维度 `Record<SessionModelEngine, CatalogEngineEntry>` 升级为双维度 `(engine, accountId)`（向下兼容对外 `engineStatus(engine)` 返回当前激活账号的状态 + 池摘要 `poolSummary`）：
- **激活账号**：保持现有节奏——轮次结束后静默刷新（`agy` 60s 冷却节流，Codex 实时收 `account/rateLimits/updated` 零子进程开销）、后台周期刷新（12 分钟）、宿主默认条目继续监听本地凭据/配置变更；
- **备用账号**：**不参与后台高频轮询**；仅在以下 4 个时机进入全局串行探测队列（每引擎并发 = 1，带 5 分钟结果缓存）：
  1. 用户打开「引擎与账号管理」视图；
  2. 用户手动点击「刷新全部额度」或单账号刷新；
  3. 激活账号某窗口接近预切阈值（例如已用 ≥ `threshold - 10%`）或刚撞限额准备选号时；
  4. 某冷却账号到达 `cooldown_until` 自动唤醒验活时。

---

## 7. HTTP 与 SSE 接口契约

所有新接口均受管理员 Bearer 令牌保护，仅在 `executor: local` 下可用，并同步补充至 [api-contract.ts](../../../src/task-center/api-contract.ts) OpenAPI 文档：

### 7.1 引擎扫描与配置接口
- `GET /api/v1/cockpit/engines`：返回三家引擎的完整配置（启用态、自定义路径/参数/环境变量、扫描发现路径与版本、轮换策略配置、当前激活账号与账号池全量状态、池摘要）。
- `POST /api/v1/cockpit/engines/scan`：主动触发一次本机 Preflight CLI 扫描，返回各引擎发现的可执行文件列表、版本、宿主登录态与安装指引，并自动补充新发现且尚未配置过的引擎状态。
- `PATCH /api/v1/cockpit/engines/:engine`：热更新引擎开关 `enabled`、自定义命令 `customCommand`（传 `null` 恢复自动探测）、非机密 `customEnv`、轮换开关 `rotationEnabled`（开启时要求 `acknowledgeTos: true`）、策略 `rotationStrategy`、预切阈值 `rotationPreemptPercent`。
- `POST /api/v1/cockpit/engines/:engine/test`：按草稿或已保存命令执行一次轻量连通性与版本检测，不落库。

### 7.2 账号池、登录与切换接口
- `POST /api/v1/cockpit/engines/:engine/accounts`：添加 `relay` 或 `api_key` 账号（校验 URL 与参数、写入隔离目录配置与 `0600` 密钥文件，返回脱敏账号视图）；支持 `dryRun: true` 先测连通性。
- `POST /api/v1/cockpit/engines/:engine/accounts/login/start`：为新增 OAuth 账号或对 `auth_expired` 账号重新登录，创建隔离目录并启动原生登录子进程（返回 `{ loginId, accountId, authUrl?, status: 'pending' | 'waiting_browser' | 'succeeded' | 'failed', ptySupported: true }`）。
- `GET /api/v1/cockpit/login/:loginId`：轮询/订阅登录会话状态、捕获到的 `authUrl`、最近终端输出片段（供展开内嵌终端展示）及完成后的账号信息。
- `POST /api/v1/cockpit/login/:loginId/input`：内嵌终端兜底模式下向登录 PTY 写入用户输入（如手动粘贴 OAuth code / 按回车）。
- `POST /api/v1/cockpit/login/:loginId/cancel`：取消进行中的登录并清理未完成的空隔离目录。
- `PATCH /api/v1/cockpit/accounts/:accountId`：编辑别名、启用/禁用、更新中转地址/模型/替换 Key、或手动解除冷却（`clearCooldown: true`）。
- `DELETE /api/v1/cockpit/accounts/:accountId`：删除托管账号（先阻断或优雅回收占用该账号的活跃会话，安全清理隔离目录与密钥条目；`host_default` 仅支持停用不支持物理删除宿主文件）。
- `PUT /api/v1/cockpit/engines/:engine/accounts/order`：拖拽重排某引擎下账号的优先级 `sort_order`。
- `POST /api/v1/cockpit/engines/:engine/accounts/:accountId/activate`：将指定账号设为该引擎当前激活主号，并立即触发 `reconcileAccountChange`（原对话无损切号）。
- `POST /api/v1/cockpit/engines/:engine/accounts/refresh`：按需串行刷新该引擎（或单个 `accountId`）的模型与额度状态。

### 7.3 会话与项目绑定扩展
- `POST /api/v1/cockpit/sessions/:stageId/switch-account`：请求体 `{ accountId: string; pinToSession?: boolean }`，对指定会话触发同对话原地切号。
- `PATCH /api/v1/cockpit/projects/:id`：在现有别名与 Worktree 钩子基础上扩展可选字段 `accountPolicies?: Record<Engine, { mode: 'inherit' | 'pin' | 'allowlist'; allowedAccountIds?: string[]; blockRelays?: boolean }>`，免重启热生效。
- `GET /api/v1/cockpit` 扩展（向后兼容旧桌面端）：
  - `engines[]` 每项追加 `enabled`、`installed`、`activeAccountId`、`poolSummary: { total, ready, cooling, authExpired, rotationEnabled, rotationStrategy }`、`accountsPreview: Array<{ id, label, accountLabel?, routeKind, routeLabel, status, cooldownUntil? }>`；
  - 每个会话摘要追加 `account?: { id, label, accountLabel?, routeLabel, pinned }`。
- **SSE 增量事件**：新增 `cockpit.engines.updated` 与 `cockpit.accounts.updated`，多窗口实时同步状态与额度条。

---

## 8. 桌面端界面与交互设计

### 8.1 左侧引擎快捷弹窗（承接现有截图风格）
保持现有紧凑卡片密度，仅做克制增强（[desktop/src/ui/cockpit.ts](../../../desktop/src/ui/cockpit.ts#L2159-L2202)）：
- **弹窗顶部栏**：标题「引擎与额度」+ 轻量「扫描 / 添加」按钮 + 刷新按钮；
- **每张已启用引擎卡片**：
  - 顶行：`[状态圆点] 引擎名 + 版本` | `[套餐/中转标签]`（沿用原视觉）；
  - 账号切换行：展示当前激活账号（如 `q***@gmail.com`）；当该引擎下账号数 `>= 2` 时，渲染为轻量**下拉选择器**，点击即可在卡片内一键切换主账号（展示池内各号状态圆点与剩余额度简标）；
  - 中部：保持原 5h / 7d 进度条或「中转接入 · 额度由服务端管理」；额外在下方一行展示轻量池摘要（如 `池内 2/3 可用 · 顺位自动轮换已开`）；
  - 底行：左侧技能计数，右侧并列两个轻量链接按钮——**`管理账号 →`** 与 **`管理技能 →`**；
- **0 已安装引擎冷启动态**：若新用户首次打开时三家 CLI 均未检测到，弹窗与新建页展示清晰引导卡片（列出三家官方安装命令与「重新扫描」「手动指定路径」按钮）。

### 8.2 独立「引擎与账号管理」视图（同「技能管理」全页范式）
点击「管理账号 →」或「扫描 / 添加」进入独立全页视图（`activeView === 'engines'`，不跳去工厂设置页）：
1. **顶部扫描栏**：「重新扫描本机 CLI」按钮 + 上次扫描时间；
2. **左侧/顶部引擎标签页**：`Claude Code`、`Codex`、`agy`（每项带已安装/未安装状态点与池内可用账号数），底部灰显占位「自定义 ACP Agent（即将支持）」体现清晰架构位；
3. **当前引擎基础配置区（可折叠）**：
   - 启用/禁用开关；
   - 自动发现的可执行文件路径（可一键切换多候选路径或手动输入路径 + 启动参数 + 非机密环境变量 +「检测连接」按钮）；
   - 未安装时内联展示官方安装命令复制框；
4. **账号池与轮换策略区（核心区域）**：
   - **自动轮换控制条**：显式开关「限额后自动轮换」（首次打开弹出精简 ToS 风险确认框）+ 策略选择（`顺位故障转移（默认）` / `剩余额度优先`）+ 可选预切阈值（仅 agy/Codex 显示，如 `已用 ≥ 95% 时预切`）；
   - **可拖拽排序的账号卡片列表**：
     - 显示顺序号（优先级）、状态点（激活中 / 可用 / 冷却倒计时 / 需重登 / 已停用）、名称与脱敏身份、路由标签、各窗口 5h/7d 进度条（Claude 官方号标注「运行时限额感知」）；
     - 宿主默认账号带 `本机默认` 徽标（多号开启轮换时附 token 冲突提示）；
     - 操作按钮：「设为当前」「刷新」「编辑」「解除冷却（冷却态）」「重新登录（失效态）」「停用/删除」；
   - **「+ 添加账号」按钮**：弹出双 Tab 模态框：
     - **Tab 1 官方账号登录**：说明「将调用本机官方 CLI 在隔离目录中完成登录，不上传凭据」→ 点击开始后自动拉起系统浏览器并展示等待态；附带「浏览器没打开？复制链接」与「展开终端完成登录（PTY 兜底）」折叠区；
     - **Tab 2 API Key / 中转**：填写名称、`baseUrl`、API Key（密码框不回显）、鉴权方式、可选模型与请求头 → 支持先点「检测连接」再保存。

### 8.3 会话页与项目设置联动
- **会话顶部状态条**：在现有模型/思考强度胶囊旁新增轻量**账号胶囊**（显示当前账号简称与路由类型）；点击弹出该引擎池内账号下拉，支持「切换到此账号（原对话续接）」以及勾选「锁定本会话使用此账号（不随全局切号或自动轮换）」。
- **撞限额提示条**：自动轮换触发且无副作用时在时间线记一条轻量系统横幅；若本轮已有副作用，则展示操作卡「账号 A 已达限额，已切至账号 B 并保留当前改动，核对后点继续」。
- **项目 `⋯ → 项目设置…`**：在现有 Worktree 钩子下方新增「账号策略（可选）」折叠区，可按引擎选择 `跟随全局池（默认）` / `仅限指定账号` / `勾选「禁止自动切到外部中转」`，免重启热保存。

---

## 9. 测试策略、验收标准与非目标

### 9.1 分层自动化测试
1. **数据层与注册表单测**：SQLite `v58` 迁移幂等性、零配置冷启动自动入库、静态配置合并、`cockpit-account-secrets.json` `0600` 原子写入与彻底脱敏、软链安全清理（绝不跟随 symlink 删除宿主文件）。
2. **三家隔离与扫描器单测**：假 PATH / 多版本二进制扫描、禁用引擎跳过探测、三家隔离目录（`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、独立 `HOME`）构造与共享会话软链验证、Codex `config.toml` / Claude `settings.json` 中转生成校验。
3. **登录编排与池调度单测**：模拟 CLI 输出授权 URL 捕获、PTY 输入透传与超时取消清理；`priority` / `quota` 策略、预切阈值、项目白名单与 `blockRelays` 拦截、Claude 无额度 API 的被动 429 冷却与到期自动恢复、自动轮换防死循环上限。
4. **同对话原地切号集成测试**：用假 CLI 分别覆盖 Claude / Codex / agy 的：手动切号回收（空闲立即停 + 跑轮中 `retireAfterTurn`）+ 原生 `resume / session/load / thread/resume` 续接；跨号加载报错自动原地降级 `handoff-briefing`；撞限额无副作用自动重发 vs 有副作用暂停等确认；探测节流（激活号刷新不触发备用号并发风暴）。
5. **HTTP / OpenAPI 与桌面端 DOM 测试**：全套 `/api/v1/cockpit/engines*`、`/accounts*`、`/login*` 与 `/switch-account` 路由、SSE 广播、左侧卡片快捷切号下拉、管理视图拖拽排序与 ToS 确认弹窗、项目账号策略设置。

### 9.2 真机 HITL 验收清单（收官必做）
- 以空配置（无 `agents`、无 `projects`）冷启动核心并打开打包桌面端，验证自动扫出本机已安装的 Claude Code / Codex / `agy`；
- 分别用真实 Claude Code、Codex、`agy` 在隔离目录完成「浏览器直连 OAuth 登录」与「中转账号添加」，确认宿主系统终端原有登录态与钥匙串零污染、无 refresh token 互踢；
- 在三个引擎的活跃对话中分别执行「左侧卡片切号」与「会话顶部切号」，验证**留在原对话**无缝续接且历史上下文、Worktree 与 Skills 均保持连贯；
- 模拟/触发一次真实限额或低阈值预切，验证自动故障转移、冷却倒计时与冷却到期恢复，以及公司项目开启「禁止切到中转」后的拦截行为。

### 9.3 明确非目标（Out of Scope）
- **对外暴露 OAuth 代理或 OpenAI/Anthropic 兼容 API 网关**：严格禁止把个人消费订阅 OAuth 包装成对外中转服务给第三方工具或多人共享。
- **首版接入通用第三方 ACP Registry（如 Copilot / OpenCode / Kimi 等）**：首版仅预留 `kind: 'custom-acp'` 字段与 Adapter 扩展接口，UI 与协议适配留作二期。
- **自动代用户安装/升级底层 CLI 二进制**：未安装时仅展示官方安装命令与文档链接，不静默下载或执行远程安装脚本。
- **抓取 Claude Code 非官方未公开额度 API**：坚持只依赖官方 CLI 状态与运行时错误感知，保证合规与版本韧性。
- **修改 Docker 工厂模式与远端 Worker 的模型代理计费契约**：本设计严格限定在驾驶舱本机执行模式（`executor: local`）。
