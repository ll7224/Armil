# 偃师驾驶舱：Agent 扫描接入、多账号管理与自动轮换实施切片计划

日期：2026-12-02

状态：AP-01 ～ AP-06 编码与自动化验证已完成（真机三家 CLI HITL 清单沉淀于 `docs/acceptance/2026-12-02-cockpit-agent-discovery-and-account-pool.md`）。

总设计：[偃师驾驶舱：Agent 扫描接入、多账号管理与自动轮换设计方案](../superpowers/specs/2026-12-02-cockpit-agent-discovery-and-account-pool-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付目标与切片依赖图

把偃师驾驶舱从「静态配置文件写死单个本机 CLI + 单账号展示」升级为面向开源发布开箱即用的 **Agent 自动扫描接入 + 引擎多账号池（官方 OAuth / API Key / 中转）+ 同对话原地切号与可选自动轮换** 体系，完整覆盖 **Claude Code、Codex、agy** 三家引擎，并吸收 **T3 Code** 与 **Orca** 的成熟实践。

每片均为端到端可独立验证、可独立合入的垂直切片（`AP-01`～`AP-06`）：

| 切片 | 可演示的端到端结果 | 类型 | 前置依赖 |
|---|---|---|---|
| **AP-01** | SQLite `v58`（`local_engines` / `local_accounts` / `local_project_account_policies` / `work_items.account_*`）、`0600` 密钥文件存储、`EngineAccountRegistry` 热生效底座与驾驶舱零配置冷启动 | AFK | 无 |
| **AP-02** | 三家 Preflight `CliScanner`（复用 `codex-bin.ts`、跳过禁用引擎）+ 三家隔离目录构造器（泛化 `agy-auth.ts` 至 `CLAUDE_CONFIG_DIR` 与 `CODEX_HOME`，软链共享本地会话/技能、严格隔离凭据与锁） | AFK | AP-01 |
| **AP-03** | 统一 `AccountAuthManager`（官方 OAuth 浏览器直连 + PTY 兜底登录、API Key/中转配置与连通性测试）+ 全套 `/cockpit/engines*`、`/accounts*`、`/login*` HTTP / SSE / OpenAPI 接口 | AFK | AP-02 |
| **AP-04** | `AccountPoolSelector`（顺位粘性 / 剩余额度优先 / 预切阈值 / 项目白名单 / Claude 被动冷却）、`LocalModelCatalog` 双维度探测节流、以及三家统一同对话原地切号与限额自动轮换（原生续接 + `handoff-briefing` 降级 + 副作用分级） | AFK | AP-02、AP-03 |
| **AP-05** | 桌面端 UI 升级：左侧引擎快捷弹窗（卡片内一键切号下拉、池摘要、扫描入口、「管理账号 →」）+ 独立「引擎与账号管理」视图 + 添加/登录弹窗（含浏览器跳转、内嵌 PTY 与 ToS 确认）+ 会话顶部账号胶囊与切号交互 | AFK | AP-03、AP-04 |
| **AP-06** | 项目设置「账号策略 / 禁止切到中转」UI、0 引擎冷启动引导、端到端回归与真机三家 CLI 多账号登录/原地切号/自动轮换 HITL 验收 | HITL | AP-05 |

```mermaid
flowchart LR
    AP01["AP-01\nSQLite v58 · 密钥存储\nEngineAccountRegistry · 零配置启动"]
    AP02["AP-02\nCliScanner · 三家隔离目录\n会话软链共享 · 凭据安全隔离"]
    AP03["AP-03\nAccountAuthManager (OAuth+PTY/中转)\n/cockpit/engines & accounts API/SSE"]
    AP04["AP-04\nAccountPoolSelector · 探测节流\n三家同对话切号 · 限额轮换与兜底"]
    AP05["AP-05\n左侧快捷切号卡片 · 管理全页视图\n登录弹窗 · 会话账号胶囊"]
    AP06["AP-06\n项目白名单 UI · 冷启动空态\n真机三家 CLI HITL 验收"]

    AP01 --> AP02
    AP02 --> AP03
    AP02 --> AP04
    AP03 --> AP04
    AP03 --> AP05
    AP04 --> AP05
    AP05 --> AP06
```

---

## AP-01：SQLite `v58`、`EngineAccountRegistry` 与零配置冷启动底座

**用户故事**：即使开源用户首次启动时没有手写 `config/task-center.json` 里的 `agents`，驾驶舱核心也能干净启动并持久化三家引擎与账号池配置；所有增删改、排序与启停变更全热生效，免重启核心，且与 Docker 工厂模式零冲突。

**前置依赖**：无（可立即开工）

### 实现范围（垂直贯穿）
- **数据库迁移（`src/task-center/db.ts`）**：追加 `v58` 迁移，建立 `local_engines`、`local_accounts`、`local_project_account_policies` 三张表，并在 `work_items` 追加 `account_id`、`account_pinned` 两列（详见设计稿第 5.1 节）。
- **受限密钥存储（新增 `src/task-center/account-secrets.ts`）**：沿用 `setup-overrides.ts` 原子写入模式，在 `<dataDir>/cockpit-account-secrets.json`（`0o600`）读写和清理托管 API Key / 中转 Key / 敏感 Header，提供脱敏辅助函数确保密钥绝不泄露到日志与 API 响应。
- **运行时注册表（新增 `src/task-center/engine-account-registry.ts`）**：
  - 管理引擎启停、自定义命令/环境变量、轮换开关与策略、账号 CRUD、拖拽排序、激活主号切换、冷却状态写入/到期自动复位、以及项目级账号策略；
  - 兼容历史 `config.local.*Command` 与 `config.agents` 静态配置；支持 `executor: local` 下 `agents: []` 零配置启动并动态合成已启用驾驶舱引擎对应的 `AgentConfig`；
  - 变更时通知进程内订阅者并经 `store.ts` 记录 `cockpit.engines.updated` / `cockpit.accounts.updated` SSE 事件。
- **核心装配解耦（`src/task-center/config.ts`、`agents.ts`、`main.ts`、`store.ts`）**：
  - 放宽 `executor: local` 模式下 `agents` 为空数组的启动约束；更新 `config/task-center.local.example.json` 展示极简零 Agent 配置示例；
  - `AgentRegistry` 在 `nativeLocal` 模式下改为动态读取 `EngineAccountRegistry` 中当前已启用的引擎集合，工厂/Docker 模式行为严格不变。

### 验收标准
- [x] `agents: []`、`projects: []` 的极简 `executor: local` 配置可正常启动核心，自动初始化三家引擎元数据不报错。
- [x] `EngineAccountRegistry` 热修改引擎启停、自定义路径、账号增删改排序与项目白名单后，不重启核心即刻生效；重启后完整恢复；`cockpit-account-secrets.json` 权限严格 `0600` 且任何序列化视图不含明文密钥。
- [x] Docker 工厂模式所有既有测试零回归。
- [x] 自动化测试：`tests/cockpit-engine-account-registry.test.mjs`。

**主要落点**：新增 `src/task-center/account-secrets.ts`、`src/task-center/engine-account-registry.ts`、`tests/cockpit-engine-account-registry.test.mjs`；改动 `src/task-center/db.ts`、`config.ts`、`store.ts`、`agents.ts`、`main.ts`。

---

## AP-02：三家 Preflight 扫描器与全隔离账号目录构造器

**用户故事**：核心启动或点击扫描时能准确找到本机安装的 Claude Code、Codex、agy 及其版本与宿主登录态，跳过已禁用引擎；每个托管账号拥有独立隔离目录，既绝不互相覆盖 OAuth refresh token 或系统钥匙串，又通过软链共享本地对话目录和技能，保证后续原地切号无缝续接。

**前置依赖**：AP-01

### 实现范围（垂直贯穿）
- **Preflight 扫描器（新增 `src/task-center/cli-scanner.ts`）**：
  - 统一探测三家可执行文件候选路径（`Claude Code` 扫 PATH + `~/.local/bin` + Homebrew；`Codex` 直接复用 `codex-bin.ts`；`agy` 扫 PATH + `~/.local/bin` + `magpie.app`）、静态/轻量版本读取（单命令 3s 超时 + 缓存）、宿主默认登录态与中转识别、以及未安装时的官方安装指引；
  - 支持仅扫描已启用引擎（后台刷新）或全量扫描（冷启动/手动点扫描）；提供自定义路径合法性与连通性检测方法。
- **统一隔离目录管理器（新增 `src/task-center/account-isolation.ts`，复用并重构 `agy-auth.ts` 公共原语）**：
  - 为每个托管账号在 `<dataDir>/accounts/<engine>/<accountId>/` 构建并维护隔离环境（详见设计稿第 5.3 节对照表）：
    - **Claude Code**：隔离 `CLAUDE_CONFIG_DIR`（生成隔离 `settings.json` 注入中转/Key 或继承公共偏好），软链共享宿主 `projects/`、`skills/`、`commands/`、`agents/`、`plugins/`、`CLAUDE.md`；
    - **Codex**：隔离 `CODEX_HOME`（生成独立 `config.toml`，绝不拷贝他人 `auth.json`），软链共享宿主 `sessions/`、`skills/`、`AGENTS.md`；
    - **agy**：复用 [agy-auth.ts](../../../src/task-center/agy-auth.ts) 隔离 `HOME` 与 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`，软链共享 `conversations/`、`brain/`、`settings.json` 与顶层环境目录，严格隔离 `antigravity-oauth-token`、`cache/`、`conversation_summaries.db*`；
  - 统一边界断言与安全删除（复用 `lstatSync` 不跟随符号链接清理树，删除账号时绝不触碰宿主真实目录）。

### 验收标准
- [x] 在隔离临时 PATH / HOME 环境下，扫描器准确识别三家安装状态、多版本优先级、Magpie 包装及宿主默认 OAuth/中转态；已禁用引擎不产生任何探测子进程。
- [x] 三家托管账号隔离目录均正确生成软链与隔离文件；删账号清理目录时，宿主真实 `projects/`、`sessions/`、`conversations/` 与 `skills/` 文件 100% 完好无损。
- [x] 中转账号正确写出隔离 `settings.json` / `config.toml` 且不包含越权 URL 凭证。
- [x] 自动化测试：`tests/cockpit-cli-scanner.test.mjs`、`tests/cockpit-account-isolation.test.mjs`。

**主要落点**：新增 `src/task-center/cli-scanner.ts`、`src/task-center/account-isolation.ts`、`tests/cockpit-cli-scanner.test.mjs`、`tests/cockpit-account-isolation.test.mjs`；小幅重构 `src/task-center/agy-auth.ts` 导出通用软链安全清理工具。

---

## AP-03：统一登录编排器（浏览器 OAuth + PTY 兜底）与管理 HTTP/SSE 接口

**用户故事**：在驾驶舱里点「添加账号」，既能走未修改的原生 CLI 一键拉起浏览器完成 Claude / Codex / agy 的官方登录（遇到 SSO/设备码可切到内嵌终端完成），也能配 API Key/中转并先测连通性；全部操作通过完整 API 与 SSE 实时同步。

**前置依赖**：AP-02

### 实现范围（垂直贯穿）
- **统一登录编排器（新增 `src/task-center/account-auth.ts`）**：
  - 管理 `LoginSession` 生命周期（创建隔离目录、拉起原生登录进程、捕获授权 URL、缓冲终端输出流供内嵌终端回显、接收用户输入写入 PTY/stdin、超时与取消清理）；
  - 适配三家登录协议与完成后身份探测：
    - **Codex**：优先 `codex app-server` 的 `account/login`（回退 `codex login`）→ 完成后调 `account/read` 与 `account/rateLimits/read`；
    - **Claude Code**：`claude auth login`（支持 `--claudeai`/`--console`/`--sso`/`--email`）→ 完成后调 `claude auth status --json`；
    - **agy**：隔离 `HOME` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`（不设 `SSH_CONNECTION`）执行 `agy acp --login` → 解析令牌 JWT 提取 `accountKey`/`accountLabel` 并跑 `agy acp initialize -> authenticate` 拿套餐档位；
  - 同一引擎按 `accountKey` 自动检测重复登录（如重登同一邮箱则刷新现有账号凭据并解除 `auth_expired`，不产生重复僵尸条目）；
  - 提供中转/API Key 零计费连通性探测（`initialize` / `model/list` / `models`）。
- **HTTP / SSE / OpenAPI 接口（`src/task-center/http.ts`、`api-contract.ts`、`desktop/src/api.ts`、`desktop/src/types.ts`）**：
  - 实现设计稿第 7 节全套路由：`/api/v1/cockpit/engines*`、`/api/v1/cockpit/accounts*`、`/api/v1/cockpit/login/:loginId*`、`/api/v1/cockpit/projects/:id` 扩展 `accountPolicies`；
  - 扩展 `GET /api/v1/cockpit` 返回 `engines[].poolSummary`、`accountsPreview` 与会话级 `account` 元数据；
  - 同步更新 OpenAPI 契约与桌面端 `CoreClient` / 类型定义。

### 验收标准
- [x] 使用假 CLI 验证三家 OAuth 登录全流程：URL 捕获、浏览器完成回调入库、PTY 交互输入透传、取消清理空目录、重复邮箱重登去重与 `auth_expired` 恢复。
- [x] 中转/API Key 创建与 `dryRun` 连通性测试通过，拒绝非法/含凭证 URL，响应与日志零明文密钥。
- [x] 全套 HTTP 路由、权限鉴权、SSE 事件广播与 OpenAPI 契约测试通过。
- [x] 自动化测试：`tests/cockpit-account-auth.test.mjs`、`tests/cockpit-engine-accounts-http.test.mjs`。

**主要落点**：新增 `src/task-center/account-auth.ts`、`tests/cockpit-account-auth.test.mjs`、`tests/cockpit-engine-accounts-http.test.mjs`；改动 `src/task-center/http.ts`、`api-contract.ts`、`desktop/src/api.ts`、`desktop/src/types.ts`、`desktop/src/board.ts`。

---

## AP-04：账号池调度、探测节流与三家统一同对话原地切号

**用户故事**：在账号界面或会话内手动切换 Claude / Codex / agy 账号，原对话无需另开即可无缝原生续接；开启自动轮换后，撞限额自动按顺位（或剩余额度）切到池内下一个合规账号，无副作用自动重发、有副作用暂停确认；多号后台探测保持节流不拖慢机器。

**前置依赖**：AP-02、AP-03

### 实现范围（垂直贯穿）
- **账号池调度器（新增 `src/task-center/account-pool.ts`）**：
  - 实现设计稿第 6.3 节完整选号管道：启用态过滤 → 项目级策略（`pin` / `allowlist` / `blockRelays`）→ 会话锁定检查 → 过期冷却自动复位 → 健康/预切阈值过滤 → `priority`（顺位粘性）或 `quota`（剩余额度优先）排序；
  - 增强 [classifyRuntimeAlert](../../../src/task-center/session-model.ts#L232) 解析三家限额错误与重置时间（`agy` 的 `Resets in ...`、Codex `rateLimits`、Claude 429 冷却默认 30min）。
- **`LocalModelCatalog` 双维度升级与探测节流（`src/task-center/session-model.ts`）**：
  - 缓存结构从按 `engine` 升级为按 `(engine, accountId)`（保留 `engineStatus(engine)` 聚合当前激活号 + `poolSummary`）；
  - 激活号沿用现有轮后/周期刷新节奏；备用号接入每引擎并发=1 的按需串行队列（5 分钟缓存，仅在打开管理页、手动刷新、接近预切阈值或冷却到期时探测）。
- **三家统一同对话原地切号与限额轮换（`src/task-center/local-executor.ts`、`http.ts`、`main.ts`）**：
  - 将 `activeAgyRuns` / `reconcileAgyAccountChange` 泛化为三家通用的 `activeRuns` / `reconcileAccountChange`，并在 `LocalRecord` 持久化 `accountId`、`accountLabel`、`accountKey`；
  - 三家启动时通过 `AccountIsolation` 注入所选账号的隔离环境变量与路径；Codex 优雅退出时核实 `thread-writer-locks` 释放；
  - 实现 `POST /api/v1/cockpit/sessions/:stageId/switch-account` 单会话原地切号；
  - 实现本轮中途撞 `quota_exceeded` / `rate_limited` 时的自动轮换接力：标记原号冷却 → 选新号 → 停旧进程 → 同工作项/Worktree 原生续接（若跨号加载报错自动原地降级 `handoff-briefing`，绝不新开会话）→ 按本轮是否已产生工具/文件副作用决定自动重发或停下等一键确认继续，并记录防死循环重试上限与系统时间线横幅。

### 验收标准
- [x] `AccountPoolSelector` 单测覆盖顺位粘性、剩余额度优先、预切阈值、项目 `blockRelays` / `allowlist` / `pin` 过滤、Claude 429 被动冷却与自动到期恢复。
- [x] 假 CLI 集成测试覆盖 Claude / Codex / agy 三家：手动切号（空闲立即休眠、运行中 `retireAfterTurn`）后下轮原对话原生续接成功；模拟跨号加载拒绝时自动原地降级 `handoff-briefing` 仍停留在原对话。
- [x] 假 CLI 集成测试覆盖限额自动轮换：无副作用撞 429 自动切号重发成功；已有 `edit/command` 步骤后撞 429 切号停在原对话等确认，不重跑副作用；连续失败不超过最大轮换次数上限。
- [x] 探测节流测试验证备用号按并发=1 串行执行并命中缓存 TTL。
- [x] 自动化测试：`tests/cockpit-account-pool.test.mjs`、`tests/cockpit-engine-accounts-http.test.mjs`、`tests/agy-lifecycle.test.mjs`。

**主要落点**：新增 `src/task-center/account-pool.ts`、`tests/cockpit-account-pool.test.mjs`、`tests/cockpit-account-switch-e2e.test.mjs`；改动 `src/task-center/session-model.ts`、`local-executor.ts`、`http.ts`、`main.ts`。

---

## AP-05：桌面端交互（左侧快捷切号、管理视图、登录弹窗与会话账号胶囊）

**用户故事**：在截图同款的左侧引擎弹窗里一眼看清当前激活号、额度和池状态并可直接下拉一键切号；点「管理账号 →」或「扫描 / 添加」进入独立管理视图，一站式扫描本机 CLI、改路径、加官方 OAuth/中转账号、拖拽调优先级并配置自动轮换；在会话顶部随时查看或切换当前对话账号。

**前置依赖**：AP-03、AP-04

### 实现范围（垂直贯穿）
- **左侧引擎快捷弹窗升级（`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`）**：
  - 弹窗顶部增加「扫描 / 添加」入口；
  - 每张已启用引擎卡片在账号行支持多账号快捷下拉一键切号，展示轻量池摘要（如 `2/3 可用 · 顺位轮换已开`），底行并列「管理账号 →」与「管理技能 →」。
- **独立「引擎与账号管理」视图（新增 `desktop/src/ui/engines-accounts.ts`、`desktop/src/ui/engines-accounts-controller.ts`）**：
  - 沿用 `SkillsController` 的全页视图架构（`activeView === 'engines'`）；
  - 包含：顶部「重新扫描本机 CLI」、三家引擎标签页（附自定义 ACP 占位说明）、可折叠基础配置区（启用开关、候选/自定义二进制路径、参数、环境变量、连通性测试、未安装命令指引）、自动轮换控制条（首次开启弹 ToS 风险确认框、策略下拉、agy/Codex 预切阈值）、可拖拽排序账号池卡片列表（状态点、额度条、冷却倒计时、设为当前/刷新/编辑/解除冷却/重登/删除）；
  - 双 Tab「添加账号」弹窗：Tab 1 官方 OAuth 登录（自动调 `openExternal` 拉起浏览器 + 复制链接 + 可展开内嵌终端交互区）；Tab 2 API Key / 中转（表单 + 先测连通性再保存）。
- **会话顶部账号胶囊与撞限额横幅（`desktop/src/ui/cockpit.ts`）**：
  - 在模型/思考强度胶囊旁新增当前账号胶囊与原地切号下拉（支持勾选锁定本会话）；
  - 渲染自动轮换系统横幅，以及「已有副作用撞限额」时的原对话内「继续完成原任务」确认操作条。

### 验收标准
- [x] 左侧弹窗在单账号时保持原有紧凑外观，多账号时下拉一键切号即刻生效并同步 SSE 状态。
- [x] 独立管理视图完整覆盖扫描、改路径、开启自动轮换（首次必经 ToS 确认）、排序调整、添加官方 OAuth（含浏览器 URL 与 PTY 折叠交互）及添加中转账号。
- [x] 会话顶部账号胶囊准确展示当前账号，手动切号留在原对话；撞限额有副作用提示条可一键继续。
- [x] 自动化测试：`tests/desktop-cockpit-engines-accounts-dom.test.mjs`；`pnpm --filter agent-os-desktop build` 编译通过。

**主要落点**：新增 `desktop/src/ui/engines-accounts.ts`、`desktop/src/ui/engines-accounts-controller.ts`、`tests/desktop-cockpit-engines-accounts-dom.test.mjs`；改动 `desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.ts`、`desktop/src/cockpit.css`。

---

## AP-06：项目级账号白名单 UI、冷启动引导与真机 HITL 验收

**用户故事**：我可以在公司私有项目的「项目设置…」里勾选「仅允许公司账号 / 禁止切到外部中转」，保护代码不外流；全新开源用户在未安装任何 CLI 时也能看到清晰引导；经过真机打包和三家真实 CLI 实测验证后达到可发布水准。

**前置依赖**：AP-05

### 实现范围（垂直贯穿）
- **项目级账号策略 UI（`desktop/src/ui/cockpit.ts`）**：在项目 `⋯ → 项目设置…` 弹窗的 Worktree 钩子下方新增可折叠「账号策略（可选）」区域，支持按引擎选「跟随全局池 / 锁定单账号 / 白名单」及勾选「禁止自动切到外部中转」，免重启热保存并即时校验。
- **0 引擎冷启动空态与开源文档同步（`desktop/src/ui/cockpit.ts`、`README.md` / `SETUP.md`）**：
  - 三家 CLI 均未安装或全部禁用时，新建页与左侧弹窗展示清晰引导空态（含安装命令与「重新扫描 / 手动配置路径」按钮），禁用发送；
  - 补充开源文档说明 BYOS 原则、三家 CLI 安装与多账号合规边界。
- **真机打包 HITL 验收（沉淀验收记录至 `docs/acceptance/`）**：
  - 0 配置冷启动扫描验证；
  - 真实 Claude Code / Codex / `agy` 隔离 OAuth 登录与中转添加验证（核查宿主 `~/.claude`、`~/.codex` 与 macOS Keychain 零污染）；
  - 三家真实对话中手动切号与触发限额自动轮换验证（核实原对话续接、Worktree 保留、无 refresh token 互踢）；
  - 项目白名单拦截中转与长时多号探测节流验证。

### 验收标准
- [x] 项目设置热保存账号策略后，新建会话与自动轮换严格遵守白名单与 `blockRelays`，违规配置给出明确中文原因而非静默跳号。
- [x] 0 引擎冷启动空态体验完整无报错，安装或手动指定路径后热恢复可用。
- [x] 自动化测试与双端构建全绿，验收文档与真机 HITL 清单已沉淀至 `docs/acceptance/2026-12-02-cockpit-agent-discovery-and-account-pool.md`（真机三家真实 CLI OAuth/限额实测待本机人工勾选）。

**主要落点**：`desktop/src/ui/cockpit.ts`、`README.md`、`SETUP.md`、新增 `docs/acceptance/2026-12-02-cockpit-agent-discovery-and-account-pool.md`。
