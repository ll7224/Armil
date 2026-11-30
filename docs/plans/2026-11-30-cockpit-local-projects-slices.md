# 偃师驾驶舱：本地优先的多 Project 实施切片计划

日期：2026-11-30

状态：LP-01～LP-05 的实现与自动化验收均已完成（LP-01、LP-02、LP-04、LP-05 本地待提交，LP-03 已合入主分支 `f038b07`）；只剩打包 App 真机 HITL，清单见 [验收记录](../acceptance/2026-11-30-cockpit-local-projects.md)。

总设计：[偃师驾驶舱：本地优先的多 Project 架构与交互重设计方案](../superpowers/specs/2026-11-30-cockpit-local-projects-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付目标与切片依赖图

把驾驶舱多项目管理从「跳去工厂填线上仓库表单 + 手抄路径 + 重启核心 + Agent 白名单锁死」彻底重构为**类似 Codex 桌面端的本地优先体验**：支持 0 项目启动、侧栏 `+`（`⇧⌘O`）直调 macOS 原生文件夹多选器零表单秒加、核心运行中热生效免重启、`.git` 信息自动只读探测、本机 Agent 默认全局可用、极简紧凑侧栏与拖拽排序、自闭环 `⋯` 菜单（含轻量项目设置与 Worktree 钩子热保存）、以及软移除安全守卫与同路径无损恢复。

每片均为端到端可独立验证、可独立合入的切片（其中 `LP-03` 纯属 Tauri 原生命令层，无核心接口前置依赖，可与 `LP-01` / `LP-02` 并行推进）。

| 切片 | 可演示的端到端结果 | 类型 | 前置依赖 |
|---|---|---|---|
| **LP-01** | SQLite v57 `local_projects` 与运行时 `ProjectRegistry` 底座：支持 0 项目启动、合并静态与动态项目、本机 CLI Agent 全局可用与全局并发、技能目录监听动态更新 | AFK | 无 |
| **LP-02** | 目录边界（去重/恢复、Monorepo 子目录 Worktree、托管目录防套娃、失联探测）、脱敏 Git remote 探测、软移除守卫与全套 `/api/v1/cockpit/projects*` API / SSE / OpenAPI + 工厂 `SetupService` 兼容 | AFK | LP-01 |
| **LP-03** | Tauri 原生能力：`pick_local_folders`（支持多选文件夹）、`open_project_in_finder`、`open_project_in_terminal` 及前端 `native-open.ts` 封装与安全单测 | AFK | 无 |
| **LP-04** | 驾驶舱侧栏零表单添加与多项目体验：常驻 `+` / `⇧⌘O`、0 项目空态、极简紧凑行（空项目单行）、同名父目录消歧、拖拽排序、新加即切项目联动、远端核心/浏览器路径预览降级 | AFK | LP-02、LP-03 |
| **LP-05** | 自闭环 `⋯` 菜单（Finder/终端、重命名、轻量「项目设置…」热改 Worktree 钩子、失联重定位、软移除确认）+ 工厂「设置 → 项目」本机项目适配 + 打包 macOS Tauri 真机 HITL 验收 | HITL | LP-04 |

```mermaid
flowchart LR
    LP01["LP-01\nSQLite v57 + ProjectRegistry\n0 项目启动 · Agent 全局可用"]
    LP02["LP-02\n目录边界 · Git/Monorepo\n/cockpit/projects API & SSE"]
    LP03["LP-03\nTauri 原生目录多选\nFinder & 终端打开命令"]
    LP04["LP-04\n侧栏常驻 + / 0 项目空态\n紧凑行 · 消歧 · 拖拽排序"]
    LP05["LP-05\n自闭环 ⋯ 菜单 · 轻量设置\n工厂适配 · 真机 HITL 验收"]

    LP01 --> LP02
    LP02 --> LP04
    LP03 --> LP04
    LP04 --> LP05
```

---

## LP-01：SQLite v57、运行时 `ProjectRegistry` 与 0 项目/全局 Agent 底座

**用户故事**：核心即使一个项目都没配也能干净启动；运行中增删改排序本地项目无需重启核心；新加进来的任何本机目录自动获得全部本机 CLI Agent 与全局并发额度，技能目录监听也随项目集合自动同步。

**前置依赖**：无（可立即开工）

### 实现范围（垂直贯穿）

- **数据层迁移（SQLite v57）**：
  - 在 `src/task-center/db.ts` 追加迁移 `v57`，创建 `local_projects` 表及 `canonical_dir` 唯一索引、`(hidden_at, sort_order, created_at)` 索引（详见设计稿第 5.1 节）。
  - 在 `src/task-center/store.ts` 新增 `cockpit.projects.updated` 事件类型及 `appendProjectEvent` 帮助方法，复用既有 SSE 流与 `Last-Event-ID` 补发机制。
- **新增运行时项目注册表（`src/task-center/project-registry.ts`）**：
  - 统一管理静态配置项目（`config.projects`）与 SQLite `local_projects` 的实时合并、确定性内部 `projectId` slug 生成（URL 与分层 Worktree 路径安全、非 ASCII / 冲突自动短哈希去重）、置顶排序、重排、别名覆写、Worktree 钩子覆写、重定位与软隐藏/同路径恢复；
  - 提供 `activeCockpitProjects()`、`allProjects()`、`getById(id)`、`getByIdIncludingHidden(id)` 与变更订阅回调 `onChange(...)`；
  - 动态添加的项目默认 `maxConcurrency = config.concurrency.global`（不套用旧 `ProjectSchema` 默认值 `1`）。
- **配置与 0 项目启动兼容**：
  - `src/task-center/config.ts`：`projects` 默认允许为空数组；`executor: local` 下 `resolveCockpitProjects` 在 0 项目时返回 `{ defaultProjectId: undefined, projects: [] }` 不抛错；
  - 更新 `config/task-center.local.example.json`，移除本机 Agent 上硬编码的 `"projects": ["agent-os"]`。
- **核心下游全部改为动态读取 `ProjectRegistry`**：
  - `src/task-center/agents.ts`：`AgentRegistry` 接收动态项目读取函数；在 `nativeLocal` 模式下，驾驶舱三引擎（`claude-code` / `codex` / `agy`）的本机 Agent 默认对所有活跃本地项目全局可用（解除历史单项目白名单锁死），工厂与非 `local` 模式权限契约严格不变；
  - `src/task-center/scheduler.ts`、`src/task-center/retention.ts`、`src/task-center/main.ts`：不再持有启动期静态项目数组快照，改为实时读取 `ProjectRegistry`；
  - `src/task-center/session-skills.ts`：`LocalSkillCatalog` 新增 `updateMonitoredProjects(projects)` 方法，项目热增删/重定位时即时同步监视路径指纹与缓存失效，免重启核心。

### 验收标准

- [x] 以 `projects: []` 的 `executor: local` 配置可正常启动核心，`GET /api/v1/cockpit` 返回 `available: true, projects: [], items: []`。
- [x] `ProjectRegistry` 热添加、重命名、重排、改钩子、软隐藏、同路径恢复后，不重启核心，`AgentRegistry`、`TaskScheduler`、`RetentionService`、`LocalSkillCatalog` 立即可见最新集合；重启核心后状态完整持久保留。
- [x] 旧配置中写了 `"projects": ["agent-os"]` 的本机 Claude / Codex / `agy` Agent，在热添加第二个本地项目后立即可被调度与选用；工厂模式下 `direct` / Docker Agent 的项目白名单限制保持不变。
- [x] 热添加的本地项目默认并发额度等于 `concurrency.global`，同项目并行启动 2 个 Worktree 会话不会被误卡在 `maxConcurrency: 1`。
- [x] 自动化测试：`tests/cockpit-local-projects-registry.test.mjs` 覆盖 v57 迁移、静态+动态合并、slug 碰撞/中文目录、0 项目启动、Agent 全局可用与技能监听热更新。

**主要落点**：新增 `src/task-center/project-registry.ts`、`tests/cockpit-local-projects-registry.test.mjs`；改动 `src/task-center/db.ts`、`config.ts`、`store.ts`、`agents.ts`、`scheduler.ts`、`retention.ts`、`session-skills.ts`、`main.ts`、`config/task-center.local.example.json`。

---

## LP-02：目录边界、脱敏 Git/Monorepo 支持、软移除守卫与管理 API

**用户故事**：无论我选的是普通 Git 仓库、非 Git 文件夹、Monorepo 子目录、软链接重复目录，还是误点了托管 Worktree 目录，核心都能自动探测并按安全规则妥善处理；移除项目时既保护运行中会话和未合入 Worktree，又不删源码、日后加回还能恢复历史。

**前置依赖**：LP-01

### 实现范围（垂直贯穿）

- **Git 探测扩展与脱敏（`src/task-center/local-worktrees.ts`）**：
  - 扩展 `inspectProjectGit(workspaceDir)` 返回 `pathExists`、`isGitRepo`、`gitRoot`、`relativeSubdir`、`currentBranch`、`headSha`、`branches`、`remoteLabel`；
  - 实现 `parseScrubbedRemoteLabel(rawUrl)`：支持 HTTPS / SSH 格式，严格剥离 `userinfo`（用户名/密码/token）、query 与 fragment，只保留 `host/org/repo` 展示串；
  - 补齐路径校验工具：`validateLocalProjectPath(rawPath, worktreeDir)`（展开前导 `~/`、检查绝对路径/存在性/目录类型/`realpath` 归一、拒绝落在或包含 `worktreeDir` 的目录）。
- **Monorepo 子目录 Worktree 支持（`local-worktrees.ts` + `local-executor.ts`）**：
  - Local 模式会话 `cwd` 直接使用 `project.workspaceDir`（子目录）；
  - Worktree 模式从 `gitRoot` 检出 `<worktreeDir>/<projectId>/<workItemId>`，在 `LocalWorkspaceRecord` 记录 `sessionCwd = join(worktreeRoot, relativeSubdir)`（若所选历史 `baseRef` 缺失该子目录则回退到 `worktreeRoot` 并附提示）；
  - 三引擎（Claude / Codex / `agy`）启动、终端续接与 `setupCommand`/`cleanupCommand`（额外注入 `AGENT_OS_WORKTREE_CWD`）对齐有效 `sessionCwd`，而 Git 快照、Diff、Apply、建分支、卸载/复水稳定操作 `worktreeRoot`。
- **软移除守卫与全套 HTTP / OpenAPI 接口（`http.ts`、`api-contract.ts`）**：
  - `POST /api/v1/cockpit/projects`（支持单个与批量路径，单条无效 400、批量返回逐项 `added | restored | existing | rejected`）；
  - `POST /api/v1/cockpit/projects/inspect`（远端核心/浏览器路径预览与 Git 检测）；
  - `PATCH /api/v1/cockpit/projects/:id`（热更新别名、`worktree.{setupCommand,cleanupCommand}` 或重定位 `workspaceDir`，重定位时校验不与其他项目 `canonicalDir` 冲突）；
  - `PUT /api/v1/cockpit/projects/order`（侧栏排序持久化）；
  - `POST /api/v1/cockpit/projects/:id/remove`（实现设计稿第 6.3 节三步守卫：运行中/待处理会话 409 阻断、外部占用 409 阻断、未合入挂载 Worktree 支持 `dryRun` 与 `worktreeAction: 'unload' | 'keep'`，成功后写 `hidden_at` 并广播 SSE）；
  - 扩展 `GET /api/v1/cockpit` 返回每项 `workspaceDir`、`pathExists`、`gitRoot`、`relativeSubdir`、`remoteLabel`、`origin`、`customName`、`worktree` 钩子；活跃会话列表与 `todayInterventions` 仅统计当前可见驾驶舱项目（隐藏项目的历史工作项按 ID 单独查询仍可读不 404）；
  - 同步更新 `src/task-center/api-contract.ts` OpenAPI 文档与 Zod 校验。
- **工厂接入层兼容（`src/task-center/setup.ts`）**：
  - `SetupService.view()` 合并 `ProjectRegistry` 中当前活跃的 `origin: 'cockpit'` 本地项目并附带 `origin` 与 `detectedRemote`；允许工厂按需为同一 `projectId` 补配 `repositoryUrl` / `issues` / `release`。

### 验收标准

- [x] `https://ghp_secret@github.com/org/repo.git`、`git@gitlab.example.com:team/sub/app.git` 等格式均正确脱敏为 `github.com/org/repo`、`gitlab.example.com/team/sub/app`，绝不泄露凭证。
- [x] 选择软链接重复路径正确去重；选择曾软移除的路径自动恢复原 `projectId` 与全部历史会话；选择托管 `worktreeDir` 内部或父包含目录返回 `400` 拒绝。
- [x] 真实临时 Monorepo 仓库下，选择 `packages/web` 子目录建项：Local 会话跑在 `packages/web`，Worktree 会话从仓库根检出且执行目录落于 `<worktree>/packages/web`，快照、Diff、Apply、卸载与复水全通过。
- [x] 目录在磁盘删除后 `GET /api/v1/cockpit` 返回 `pathExists: false` 且不报错，历史日志与已卸载 Diff 照常可读；调用 `PATCH` 重定位到新路径后 `pathExists` 恢复 `true` 且保留原 `projectId`。
- [x] 软移除接口准确执行：运行中会话 409 阻断；脏挂载 Worktree 返回待确认清单，传 `worktreeAction: 'unload'` 时冻结快照并释放磁盘后隐藏，传 `'keep'` 时保留目录仅隐藏，任何路径绝不删除项目原目录。
- [x] 自动化测试：`tests/cockpit-local-projects-boundary.test.mjs`（真实临时 Git/非 Git/Monorepo/软链接）与 `tests/cockpit-local-projects-http.test.mjs`（全套路由、SSE 推送、OpenAPI 校验与 `SetupService` 兼容）。

**主要落点**：`src/task-center/local-worktrees.ts`、`local-executor.ts`、`http.ts`、`api-contract.ts`、`setup.ts`、`desktop/src/board.ts`、`desktop/src/types.ts`；新增 `tests/cockpit-local-projects-boundary.test.mjs`、`tests/cockpit-local-projects-http.test.mjs`。

---

## LP-03：Tauri 原生文件夹多选器与 Finder / 终端打开命令

**用户故事**：在 macOS 桌面端点击 `+` 可以直接呼起系统原生文件夹选择器一次多选多个本地目录，不需要手抄路径；在项目菜单里点击「在 Finder 中显示」或「在终端中打开」可直接呼起系统 Finder 或 Terminal.app 定位到该项目目录。

**前置依赖**：无（可与 LP-01、LP-02 并行）

### 实现范围（垂直贯穿）

- **依赖与插件装配**：
  - `desktop/src-tauri/Cargo.toml` 新增 `tauri-plugin-dialog = "2"`，`desktop/src-tauri/src/lib.rs` 注册 `.plugin(tauri_plugin_dialog::init())`；
  - 保持 `desktop/src-tauri/tauri.conf.json` 中 `"dragDropEnabled": false` 不变，保持 `capabilities/default.json` 最小权限原则（文件选择封装在窄边界自定义 Rust 命令内，不向 WebView 暴露任意文件系统读写权限）。
- **新增 3 个安全自定义 Rust 命令（`lib.rs` + `open_external.rs` / `session_terminal.rs`）**：
  - `pick_local_folders(default_path: Option<String>, multiple: bool) -> Result<Vec<String>, String>`：调用系统目录选择器（允许新建文件夹，取消时返回空数组而非错误，只返回真实目录路径字符串）；
  - `open_project_in_finder(workspace_dir: String) -> Result<(), String>`：校验绝对路径、无 NUL、存在且为目录后调用 `/usr/bin/open <canonical_dir>`；
  - `open_project_in_terminal(workspace_dir: String) -> Result<(), String>`：校验绝对路径、无 NUL、存在且为目录后，复用 `session_terminal.rs` 的 `shell_quote` + `/usr/bin/osascript` argv 传参打开 Terminal.app 并 `cd -- <quoted_dir>`，处理 `-1743` 权限错误提示。
- **前端原生能力封装（`desktop/src/native-open.ts`）**：
  - 扩展 `NativeOpener` 增加 `pickFolders?(options?: { defaultPath?: string; multiple?: boolean }): Promise<string[]>`、`openProjectInFinder?(workspaceDir: string): Promise<void>`、`openProjectInTerminal?(workspaceDir: string): Promise<void>`；
  - 新增 `isLoopbackCoreUrl(baseUrl: string): boolean` 纯函数，供桌面端区分「同机 Tauri 核心」与「远端核心 / 浏览器模式」。

### 验收标准

- [x] `cargo test` 在 `desktop/src-tauri` 下全部通过，覆盖 `open_project_in_finder` 与 `open_project_in_terminal` 的路径合法性、普通文件拒绝、相对路径拒绝、缺失目录拒绝、含单引号/空格/中文/`$(...)` 路径的防注入 shell 转义测试。
- [x] `pnpm --filter agent-os-desktop build`（TypeScript + Vite）编译通过，浏览器降级模式下调用返回友好错误或走降级分支不崩溃。
- [x] `capabilities/default.json` 不新增宽泛 `fs` 权限，`tauri.conf.json` 的 `dragDropEnabled` 保持 `false`。

**主要落点**：`desktop/src-tauri/Cargo.toml`、`desktop/src-tauri/src/lib.rs`、`open_external.rs`、`session_terminal.rs`、`desktop/src/native-open.ts`。

---

## LP-04：驾驶舱侧栏零表单添加、0 项目空态、极简项目行与拖拽排序

**用户故事**：我在驾驶舱左侧 `Projects` 旁直接点 `+`（或按 `⇧⌘O`）选中本机文件夹，项目立刻置顶出现在侧栏并成为新建页目标；空项目只占清爽一行，同名文件夹自动带父目录区分，我能直接拖拽排顺序；哪怕还没加任何项目，也能在空态引导下一步开始；连远端核心或浏览器调试时点 `+` 会自动弹出带 Git 预览的轻量路径框。

**前置依赖**：LP-02、LP-03

### 实现范围（垂直贯穿）

- **前端 API 与纯逻辑层（`desktop/src/api.ts`、`desktop/src/cockpit.ts`）**：
  - 扩展 `CoreClient` 接入 `addCockpitProjects`、`inspectCockpitProjectPath`、`updateCockpitProject`、`reorderCockpitProjects`、`removeCockpitProject`；
  - 扩展 `CockpitProject` 类型字段；
  - 在 `desktop/src/cockpit.ts` 新增纯函数：
    - `disambiguateProjectNames(projects)`：按最小可区分父目录段为同名项目计算副标签（如 `web · work`），自定义别名不撞名时不附加；
    - `reorderProjectList(projects, fromId, toId)`：拖拽重排纯函数；
    - 兼容 0 项目下 `resolveNewSessionProject` 返回 `undefined` 且不抛异常。
- **侧栏重塑与添加入口（`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`）**：
  - `Projects` 标题栏移除悬停「管理」，改为**常驻 `+` 图标按钮**，绑定全局快捷键 `⇧⌘O`（输入焦点安全防误触）；
  - **本机 Tauri 核心**：点 `+` 直调 `opener.pickFolders({ multiple: true })` → 调 `addCockpitProjects` → 若返回 `added/restored` 则置顶展开并自动将新建页项目选择器切换至首个新项目；若命中 `existing` 则展开并高亮提示；若部分拒绝则给出清晰内联提示；
  - **浏览器或远端核心**：点 `+` 打开轻量路径输入弹层，输入防抖调用 `inspectCockpitProjectPath` 实时展示目录存在性、建议名与 Git 分支/remote 预览，回车确认即添加；
  - **极简项目行**：空项目仅渲染单行 `<summary>`（移除多项目时的「没有进行中的会话」占位块）；悬停 tooltip 展示完整路径 + Git 分支 / `remoteLabel`（或「非 Git 目录」）；失联目录（`pathExists === false`）呈现警示态并隐藏悬停 `+`；
  - **拖拽排序与折叠持久化**：项目行支持指针/原生拖拽重排并显示插入线，松手乐观更新并调用 `reorderCockpitProjects`（失败回滚）；折叠状态按核心地址持久化到 `localStorage`。
- **0 项目空态与跨视图即时联动**：
  - 0 项目时侧栏与右侧主区展示简洁引导空态 + 「选择本地文件夹」CTA，禁用新建区输入与提交；
  - 收到 SSE `cockpit.projects.updated` 后自动刷新侧栏、新建页项目选择器、Git 分支列表、`Local / Worktree` 模式、`/` 技能目录、技能页与 `⌘K`。

### 验收标准

- [x] 0 项目下打开驾驶舱无报错，主区与侧栏均清晰展示「选择本地文件夹」入口且禁用发送；添加首个文件夹后立即退出空态并可选中开聊。
- [x] 同机 Tauri 模式下点击 `+` 与按 `⇧⌘O` 均触发原生目录多选器；批量选中 2 个文件夹后零表单即刻出现在侧栏顶部，且新建页自动切换至新加项目并刷新其分支与 `/` 技能。（自动化以假 opener 覆盖；打包 App 真机核实并入 LP-05 HITL）
- [x] 浏览器模式或非 loopback 核心地址下点击 `+` 打开轻量路径输入弹层，实时预览目录状态与 Git 信息并成功添加。
- [x] 5 个空项目在侧栏各只占 1 行；添加 `~/work/web` 与 `~/personal/web` 自动消歧显示为 `web · work` 与 `web · personal`；拖拽排序后发送正确顺序并在刷新后保持。
- [x] 自动化测试：`tests/desktop-cockpit-local-projects-dom.test.mjs` 全面覆盖上述交互与边界状态。

**实现备注**：
- 新建页项目选择器底部加「添加本地项目…」（`⇧⌘O`），选择器与会话徽标同样用消歧后的名字；失联项目在选择器里标「目录不存在」，选中时说明原因并停用发送。
- 键盘重排：聚焦项目行按 `⌥⇧↑ / ↓`；拖拽期间暂停侧栏重画，保存未返回前轮询带回的旧顺序按本地顺序显示，失败回滚并在 Projects 下写一行提示。
- 折叠状态按核心地址存进具名界面偏好 `collapsedProjects`；`groupActiveSessionsByProject` 在 0 项目时不再虚构 `agent-os` 分组。
- 只有一个项目且没有会话时保留原起步说明；多项目时空项目只占一行。

**主要落点**：`desktop/src/api.ts`、`desktop/src/cockpit.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`；新增 `tests/desktop-cockpit-local-projects-dom.test.mjs`。

---

## LP-05：自闭环 `⋯` 菜单、轻量项目设置、工厂适配与真机 HITL 验收

**用户故事**：我在侧栏点任意项目的 `⋯`，就能直接打开 Finder/终端、重命名别名、打开轻量「项目设置…」实时修改 Worktree 钩子（免重启核心）、在目录移动后一键「重新定位文件夹…」，或者安全地「从列表移除」；如果以后偶尔切到「工厂 → 设置 → 项目」，也能看到这些本机项目并按需补配线上仓库与自动化。

**前置依赖**：LP-04

### 实现范围（垂直贯穿）

- **自闭环 `⋯` 菜单与轻量弹层（`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`）**：
  - 扩展项目 `⋯` 菜单：
    1. `在此项目新建会话`（失联态禁用）
    2. `重新定位文件夹…`（失联态置顶，调用单选原生文件夹选择器或路径弹层 → `PATCH /api/v1/cockpit/projects/:id`）
    3. `在 Finder 中显示`（同机 Tauri 且目录存在）
    4. `在终端中打开`（同机 Tauri 且目录存在）
    5. `重命名…`（轻量弹窗：支持输入新别名，留空恢复目录默认名，热保存）
    6. `项目设置…`（轻量弹窗：只读展示完整本地路径、Git 仓库根/相对子目录/当前分支/脱敏 remote，可直接编辑 `worktree.setupCommand` 与 `worktree.cleanupCommand` 并热保存免重启）
    7. `清理本项目 Worktree 与遗留分支…`（沿用 WT-06 弹窗与角标）
    8. 分割线 + `从列表移除`（先调 `dryRun: true` 预检：运行中会话直接列出并提示阻断；存在未合入挂载 Worktree 时弹出双选项确认「冻结快照并释放磁盘后移除（推荐）」/「保留磁盘目录仅隐藏」；无风险时简洁确认后软移除）
- **工厂侧展示适配（`desktop/src/ui/setup.ts`、`desktop/src/types.ts`）**：
  - 升级 `projectSummary(p)`：未配线上 `repository` 但有本地路径的项目展示 `本机项目 · ${p.detectedRemote || p.workspaceDir}`，不再误报「尚未配置仓库」；
  - 在工厂「设置 → 项目」编辑 `origin: 'cockpit'` 项目时正常回填其 `id` / `name` / `workspaceDir` / `worktree` 钩子，允许按需补配线上仓库。
- **文档同步与真机打包 HITL 验收**：
  - 更新 `CLAUDE.md` 与 `desktop/PRODUCT.md` 中关于多项目接入与驾驶舱侧栏能力的说明；
  - 新增验收记录 `docs/acceptance/2026-11-30-cockpit-local-projects.md`，执行打包 macOS Tauri 真机端到端验收（覆盖设计稿第 10.2 节全部核验项）。

### 验收标准

- [x] 项目 `⋯` 菜单完整可用：重命名、轻量「项目设置…」修改 `setupCommand`/`cleanupCommand` 免重启立即生效、失联目录重定位保留原 `projectId` 与会话、软移除准确触发运行中阻断与脏 Worktree 确认并在重新加回同目录时完整恢复历史。（恢复历史由 LP-02 的 HTTP 测试覆盖）
- [x] 工厂「设置 → 项目」正确展示驾驶舱热添加的本机项目（显示 `本机项目 · ...`），并支持按需补充仓库配置。
- [x] 全量自动化测试（`pnpm build`、`pnpm test`、`cargo test`、`pnpm --filter agent-os-desktop build`）全部通过，零回归。
- [ ] 打包 macOS Tauri 真机 HITL 验收通过（原生文件夹多选、0 项目启动、Finder/终端打开、三引擎并发运行、附件拖放零回归）并记录在 `docs/acceptance/2026-11-30-cockpit-local-projects.md`。（待人工）

**实现备注**：
- 菜单顺序：新建会话、重新定位文件夹（目录不在时置顶）、在 Finder 中显示、在终端中打开（只在同机核心的偃师 App 里出现，目录不在时停用）、重命名、项目设置、清理 Worktree、分割线、从列表移除。
- 重新定位：同机用原生单选，远端核心复用路径输入框（标题「重新定位文件夹」，按钮「重新定位」，不会新增项目）。
- 从列表移除：先 `dryRun` 预检；阻断时列出会话并可点开；未合入 Worktree 默认选「冻结快照并释放磁盘后移除」；确认时情况变了按核心最新结果重新确认。
- 工厂项目表单对驾驶舱添加的项目加一行说明：驾驶舱使用不需要仓库，要用 PR / CI / Issue 自动化时再补。

**主要落点**：`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`、`desktop/src/ui/setup.ts`、`desktop/src/types.ts`、`tests/desktop-cockpit-local-projects-dom.test.mjs`、`CLAUDE.md`、`desktop/PRODUCT.md`；新增 `docs/acceptance/2026-11-30-cockpit-local-projects.md`。
