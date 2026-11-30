# 偃师驾驶舱：本地优先的多 Project 架构与交互重设计方案

日期：2026-11-30

状态：需求与设计决策已通过 `/grill-me` 讨论定稿（Q1～Q10 全部收敛）；本文件为正式设计规格，配套实施切片见 [2026-11-30-cockpit-local-projects-slices.md](../../plans/2026-11-30-cockpit-local-projects-slices.md)。暂未修改业务代码。

---

## 1. 背景与问题陈述

驾驶舱在 `MP-01～MP-04` 中解开了单项目绑定，但项目的**添加、管理与心智模型**仍完全沿用「工厂模式」的线上仓库接入流程，带来五项直接摩擦：

1. **添加门槛过高且心智错位**：侧栏 `Projects` 标题旁仅有悬停才显现的「管理」按钮，点击会跳出驾驶舱进入工厂的「设置 → 项目」重表单，强制或引导用户手填项目 ID（`^[a-z0-9][a-z0-9-]*$`）、名称、GitHub/GitLab 仓库 URL、目标分支、令牌与核心主机路径；而本地开发目录本身若有 `.git`，就已经天然绑定了远端仓库，不需要额外做线上绑定。
2. **缺少桌面原生文件夹选择能力**：`desktop/src-tauri` 尚未接入系统原生目录选择器，添加本机目录只能手抄绝对路径，远不如 Codex 等桌面端「点 `+` 选文件夹即刻开工」顺滑。
3. **改完配置必须重启核心**：当前项目增改全部经 `SetupService` 写入 `desktop-setup.json`，而核心启动时在 `AgentRegistry`、`TaskScheduler`、`LocalSkillCatalog`、`RetentionService` 与 `http.ts` 一次性快照了 `config.projects`，必须重启核心才能看到新项目。
4. **0 项目不可启动，本机 Agent 被单项目白名单锁死**：`config.ts` 强制 `projects.min(1)`，`config/task-center.local.example.json` 又默认给 `local-claude` / `local-codex` 写了 `"projects": ["agent-os"]`；哪怕用户费力加出第二个本地项目，新项目也会因为 Agent 白名单限制而不可用，且默认并发 `ProjectSchema.maxConcurrency` 落在 `1`，导致同项目多 Worktree 会话排队卡住。
5. **项目日常操作被迫外溢到工厂**：编辑项目的 Worktree `setupCommand` / `cleanupCommand`、查看路径、改别名、移除无用项目等高频本地操作无法在侧栏自闭环，且多项目下空项目还占用「没有进行中的会话」占位块，拉长侧栏。

### 核心设计目标与原则

1. **本地优先，零线上绑定**：在驾驶舱里，「项目」就是本机的一个文件夹。选定目录即成为完整可用的项目，绝不要求填写仓库地址、分支或平台凭证；若目录在 Git 仓库中，所有 Git 信息由核心自动只读探测。
2. **统一实体，按需分层**：驾驶舱本地项目与工厂自动化配置共享同一 `projectId` 实体。日常只在驾驶舱开发时完全不感知线上配置；未来如需接入工厂的 Docker 交付、Issue 收录、CI/合并/发布门禁，再按需在「工厂 → 设置 → 项目」补充线上层配置。
3. **全程热生效，免重启核心**：添加、重命名、排序、编辑 Worktree 钩子、重新定位目录、软移除与恢复全部在运行中实时生效，并经现有 SSE 事件流同步所有已连接桌面窗口，同时支持 **0 项目启动**。
4. **零破坏与可逆**：绝不删除用户本机磁盘目录；软移除前拦截运行中会话并确认未合入 Worktree；移除后保留数据库历史，重新添加同一目录自动复用原 `projectId` 无损恢复。
5. **侧栏极简、自闭环**：像 Codex 桌面端一样，侧栏 `Projects` 旁常驻 `+` 一键直调系统文件夹选择器（支持一次多选），日常高频操作（新建、Finder、终端、重命名、轻量项目设置、Worktree 清理、移除）全部留在驾驶舱内完成。

---

## 2. 已确认的设计决策（Q1～Q10）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| Q1 | 驾驶舱与工厂边界 | **统一项目实体、按需分层**：基础层（驾驶舱）只需本地文件夹，零线上绑定；工厂的仓库 URL、GitHub App / GitLab 令牌、Issue 收录与发布流水线保留为「工厂 → 设置」里的可选增强层，对纯本地驾驶舱用户完全隐藏不打扰。 |
| Q2 | 热生效、持久化与 0 项目启动 | **核心运行时热生效（免重启）+ SQLite 持久化**：放开 `executor: local` 必须至少配置 1 个项目的限制，允许 0 项目启动；原有 `config/task-center.json` 中的本机项目自动兼容纳入并支持隐藏/排序/改名，无需手动迁移。 |
| Q3 | 左侧栏添加交互 | `Projects` 标题栏移除悬停「管理」，改为**常驻 `+` 按钮**（配快捷键 `⇧⌘O`）；macOS 桌面端连本机核心时直调原生文件夹选择器，**零表单即选即加**（目录名作显示名、自动生成内部 ID）；浏览器模式或连接远端核心时自动降级为轻量路径输入弹层。 |
| Q4 | `.git` 自动识别与非 Git 支持 | 核心自动只读探测目录的 `.git`（是否仓库、仓库根、当前分支、本地分支、`origin`/首个 remote 的脱敏展示名、Worktree 能力），绝不索要线上仓库地址或凭证；**非 Git 普通文件夹**同等支持，自动锁定「本地」模式，后续若 `git init` 自动感知升级。 |
| Q5 | 本机 Agent 全局可用 | 驾驶舱（`executor: local`）下的本机 CLI Agent（Claude Code / Codex / `agy`）默认对**所有本地项目全局可用**；移除示例配置里的 `"projects": ["agent-os"]` 限制，并放开历史单项目本地配置对本机 CLI Agent 的白名单约束，确保新加目录立即可聊。 |
| Q6 | 软移除与历史保护 | 绝不删除本机磁盘文件；有运行中/待处理会话时阻止移除并提示先停止或归档；有未合入改动挂载 Worktree 时弹窗确认先冻结快照卸载（或保留快照）；移除后在库中标记隐藏（含静态配置项目），归档抽屉与 `⌘K` 默认隐藏其条目保持干净；日后重新添加**同一路径**自动复用原 `projectId` 无损恢复全部历史。 |
| Q7 | 侧栏密度、排序、`⋯` 菜单与并发 | 项目行保持极简（文件夹图标 + 名称 + 悬停 `+` + `⋯` + 遗留角标），**空项目只占一行**；悬停 tooltip 展示完整路径与 Git 分支/remote；支持拖拽排序持久化、新加项目默认置顶并展开（不再依赖 `local.projectId` 固定置顶）；同名不同路径自动带父目录消歧，支持自定义别名重命名；`⋯` 菜单自闭环（新建、Finder、终端、重命名、轻量「项目设置…」含 Worktree 钩子热保存、清理 Worktree、移除）；热加项目默认 `maxConcurrency` 跟随 `concurrency.global`。 |
| Q8 | 本地目录四类边界 | ① 重复路径（含软链接 `realpath` 归一）：高亮/展开原项目或恢复已隐藏项，不重复建项；② Git 子目录（Monorepo）：允许直接以子目录建项，Local 直接在该子目录跑，Worktree 从上层 Git 根检出并将会话 cwd 定位到对应相对子目录；③ 托管 `worktreeDir` 内部目录：明确拒绝防套娃；④ 目录被移动/删除：不崩溃、保留只读日志与已卸载 Diff，侧栏标出「目录不存在」并禁用新建，`⋯` 提供「重新定位文件夹…」无损续用原 `projectId`。 |
| Q9 | 0 项目空态与跨视图同步 | 0 项目时侧栏与主区展示「选择本地文件夹」引导空态并禁新建输入；项目变更经 SSE 实时同步所有窗口，热更新调度器、Agent 注册表、技能目录监听（`LocalSkillCatalog`）、新建页选择器、技能页与 `⌘K`；新加项目自动成为新建页默认目标；工厂「设置 → 项目」同步展示热添加的本地项目并标为「本机项目」（副标题显示路径或探测到的 remote，不再误报「尚未配置仓库」）。 |
| Q10 | 原生多选器 vs Finder 拖拽 | 为保持 `tauri.conf.json` 的 `dragDropEnabled: false` 对输入框附件拖放零回归风险，首版聚焦 **`+` 直调原生文件夹选择器（支持一次多选多个文件夹 + `⇧⌘O`）**；「从 Finder 拖文件夹到侧栏」留作可选的独立后续切片（需统一切换 Tauri 原生拖拽并桥接输入框文件读取）。 |

---

## 3. 用户故事

1. 作为首次打开驾驶舱的用户，我希望即使 `config/task-center.json` 里一个项目都没配也能正常启动，并在空白界面直接点击「选择本地文件夹」开启第一个项目，无需手改 JSON 或重启服务。
2. 作为同时开发多个本机仓库的工程师，我希望在左侧 `Projects` 旁点击 `+`（或按 `⇧⌘O`）直接弹出 macOS 系统文件夹选择器，一次勾选两三个目录就立刻出现在侧栏，不用填项目 ID、仓库地址、分支或令牌。
3. 作为同时维护多个同名目录（如 `~/work/web` 和 `~/personal/web`）的开发者，我希望侧栏自动用父目录帮我区分它们，并允许我右键/点 `⋯` 重命名为更好认的别名，且绝不影响磁盘目录名和已有会话。
4. 作为在非 Git 目录（如文档库、脚本集或新原型目录）里使用 Agent 的用户，我希望直接选中该文件夹即可开聊（自动锁定「本地」模式），等我哪天在里面 `git init` 后，驾驶舱自动识别并开放 Worktree 能力。
5. 作为在 Monorepo 子目录（如 `packages/console`）专注工作的工程师，我希望直接把该子目录加为项目，Local 会话就在子目录里执行，开 Worktree 时也自动从上层 Git 根检出并落到对应的相对子目录里。
6. 作为需要为特定项目配置 Worktree 初始化脚本（如复制 `.env`）的工程师，我希望在项目行 `⋯ → 项目设置…` 里直接填写 `setupCommand` / `cleanupCommand` 并立刻生效，不必跳去「工厂 → 设置」再重启核心。
7. 作为日常习惯把项目按优先级摆放的用户，我希望在侧栏直接拖拽调整项目顺序，且没有进行中会话的项目只占清爽的一行，并能一键在 Finder 或终端里打开该项目目录。
8. 作为整理工作区的用户，我希望随时把暂时不做的项目「从列表移除」来保持侧栏、归档抽屉与 `⌘K` 整洁；如果该项目里还有运行中会话或未合入 Worktree，系统先拦住提醒保护我；哪天我再把同一个文件夹加回来，原来的全部历史会话都在。
9. 作为偶尔重命名或搬移本机代码目录的开发者，我希望原目录失效时驾驶舱不会崩溃，历史会话和已卸载 Diff 照常可读，我在 `⋯` 菜单点「重新定位文件夹…」指到新位置即可无缝恢复。
10. 作为通过浏览器调试或连接远端任务中心核心的用户，我希望点击 `+` 时自动弹出轻量路径输入框，输入核心主机路径时能即时预览目录是否存在以及自动探测到的 Git 信息，而不必回退到旧的工厂重表单。

---

## 4. 系统架构与核心状态机

### 4.1 运行时架构与模块边界

现有架构中 `config.projects` 在启动时被分别传给 `AgentRegistry`、`TaskScheduler`、`RetentionService`、`LocalSkillCatalog`、`SetupService` 与 `createTaskCenterHandler`，形成 6 处只读快照。重设计引入统一的运行时 **`ProjectRegistry`** 作为所有项目的唯一活数据视图：

```mermaid
flowchart LR
    subgraph Desktop["偃师桌面端（Tauri / Browser）"]
        Picker["Tauri 原生能力\npick_local_folders (多选)\nopen_project_in_finder\nopen_project_in_terminal"]
        Sidebar["左侧栏 Projects\n常驻 + / ⇧⌘O · 紧凑项目行\n拖拽排序 · 同名消歧 · ⋯ 菜单"]
        Dialogs["驾驶舱轻量弹层\n项目设置(含Hooks) · 重命名\n软移除守卫 · 远端路径输入"]
        FactoryUI["工厂 设置 → 项目\n展示本机项目 · 可选补配仓库/CI"]
    end

    subgraph Core["任务中心核心（免重启热生效）"]
        HTTP["HTTP API\n/api/v1/cockpit/projects*\nGET /api/v1/cockpit\nGET /api/v1/setup"]
        Reg["ProjectRegistry (新增)\n合并静态配置 + SQLite local_projects\n实时 CRUD / 排序 / 隐藏 / 重定位\n按变更触发订阅回调"]
        DB["SQLite (v57)\nlocal_projects 表\nevents 表 (SSE 广播)"]
        Agents["AgentRegistry\n动态读 ProjectRegistry\nlocal CLI Agent 全局可用"]
        Sched["TaskScheduler\n动态轮转活跃项目"]
        Skills["LocalSkillCatalog\n动态同步监听目录集合"]
        WT["LocalWorktreeManager\nGit/remote 探测 · 防套娃\nMonorepo 子目录 Worktree"]
        Ret["RetentionService\n动态读项目做 LRU 与清理"]

        HTTP <--> Reg
        Reg <--> DB
        Reg --> Agents
        Reg --> Sched
        Reg --> Skills
        Reg --> Ret
        HTTP --> WT
    end

    Picker --> Sidebar
    Sidebar <--> HTTP
    Dialogs <--> HTTP
    FactoryUI <--> HTTP
```

### 4.2 本地项目生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> active: 侧栏添加文件夹 / 静态配置加载

    active --> active: 重命名别名 / 拖拽排序 / 编辑 Worktree 钩子
    active --> missing: 磁盘目录被移动或删除 (运行时探测)
    missing --> active: 重新定位文件夹 (保留原 projectId)

    active --> removing: 点击「从列表移除」
    missing --> removing: 点击「从列表移除」
    state removing {
        [*] --> check_running: 检查运行中 / 待处理会话
        check_running --> blocked: 存在活跃会话 → 阻断并提示先停止/归档
        check_running --> check_wt: 无活跃会话 → 检查挂载 Worktree
        check_wt --> confirm_wt: 存在脏/未合入挂载 Worktree → 弹窗确认冻结卸载或保留
        check_wt --> hide: 无未保护 Worktree → 写 hidden_at
        confirm_wt --> hide: 用户确认后写 hidden_at
    }
    removing --> active: 阻断或取消
    removing --> hidden: 软移除成功 (源码不动，历史保留)

    hidden --> active: 重新添加同一路径 (自动复用原 projectId 与历史)
```

---

## 5. 数据模型与存储契约

### 5.1 数据库迁移（SQLite v57）

当前数据库最高版本为 `v56`（见 `src/task-center/db.ts`），新增只追加迁移 **`v57`**：

```sql
CREATE TABLE local_projects (
  id TEXT PRIMARY KEY,
  workspace_dir TEXT NOT NULL,
  canonical_dir TEXT NOT NULL,
  name TEXT NOT NULL,
  custom_name INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  worktree_setup_command TEXT,
  worktree_cleanup_command TEXT,
  source TEXT NOT NULL DEFAULT 'cockpit',
  hidden_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_local_projects_canonical_dir
  ON local_projects(canonical_dir);
CREATE INDEX idx_local_projects_visible_order
  ON local_projects(hidden_at, sort_order, created_at);
```

字段语义与约束：
- `id`：内部唯一标识，满足 `^[a-z0-9][a-z0-9-]{0,63}$`（URL 与 `<worktreeDir>/<projectId>/<workItemId>` 安全）。UI 中不暴露给用户填写；新建时自动由目录名生成可读 slug（如 `my-app`；纯中文/非 ASCII 或发生 ID 冲突时追加 6 位短哈希后缀，如 `project-a1b2c3` / `web-4f9c12`）。一旦创建永不改变，确保历史 `work_items.project_id`、Worktree 路径与统计归属稳定。
- `workspace_dir`：用户选择或重定位时的规范化绝对路径（`path.resolve` 后的路径，保留用户习惯的符号链接展示形式）。
- `canonical_dir`：路径存在时经 `fs.realpathSync` 解析后的真实物理路径（macOS 上统一 `/var` → `/private/var` 与软链接指向）；用于绝对去重与软移除后的同路径无损恢复。若重定位到已被另一个项目占用的 `canonical_dir`，明确返回 `409` 避免合并冲突。
- `name` / `custom_name`：`custom_name = 0` 时取 `basename(workspace_dir)`，当用户通过「重新定位文件夹…」换到新名字目录时可同步更新默认名；`custom_name = 1` 表示用户显式重命名过别名，重定位不覆盖别名。
- `sort_order`：整型排序权值（数值越小越靠前）。新加项目取 `min(sort_order) - 10` 实现**默认置顶**；拖拽排序经 `PUT /api/v1/cockpit/projects/order` 一次性重排为 `0, 10, 20, ...`。
- `worktree_setup_command` / `worktree_cleanup_command`：可选的项目级 Worktree 钩子（上限 2000 字符，空值/NULL 清除）；优先生效于 `config/task-center.json` 中的同名配置，修改后立即可用，免重启核心。
- `source`：`'cockpit'`（驾驶舱热添加）或 `'config'`（由静态 `config/task-center.json` 衍生的覆写记录，用于保存对静态项目的排序、重命名、钩子覆写或软隐藏）。
- `hidden_at`：ISO 时间戳；非 NULL 表示已从驾驶舱侧栏软移除。

### 5.2 静态配置与运行时表的合并规则

`ProjectRegistry` 在核心启动时及每次变更后，按确定性规则将「静态配置项目（`config.projects` + `desktop-setup.json`）」与「SQLite `local_projects`」合并：

1. **可见驾驶舱本地项目集合（`cockpitProjects`）**：
   - 先收集所有静态配置里的本机项目（`isLocalCockpitProject(project)`，即非 `managedSource` 自动克隆项）；
   - 再叠加 SQLite `local_projects` 中所有记录：
     - 同 `id` 的静态项目：应用 SQLite 中的 `name`（若 `custom_name = 1`）、`workspace_dir`（若重定位过）、`sort_order`、`worktree` 钩子与 `hidden_at`；
     - 仅在 SQLite 中存在且 `source = 'cockpit'` 的项目：构造标准 `ProjectConfig`（`maxConcurrency` 取 `config.concurrency.global`，`baseRef: 'HEAD'`，`egress` / `delivery` / `ci` / `limits` 取默认安全值，`repository: undefined`）；
   - 过滤掉 `hidden_at !== null` 的项目，按 `(sort_order ASC, created_at ASC)` 排序；
   - **首次升级兼容**：如果某静态项目尚无 SQLite `local_projects` 覆写行，其初始 `sort_order` 保持原顺序（若配置了 `local.projectId`，仅作为首次初始化排序置顶参考，一旦用户新加项目或拖拽排序后完全以 `sort_order` 为准）。
2. **全量运行项目集合（`allProjects`）**：
   - 包含活跃驾驶舱本地项目 + 工厂自动克隆项目（`managedSource: true`）；
   - **已软移除（`hidden_at != null`）的本地项目**：从侧栏列表、新建会话可选列表、活跃技能目录监听、默认归档抽屉与 `⌘K` 移出；但核心内部保留只读元数据映射（`getByIdIncludingHidden(id)`），以确保历史工作项查询、历史日志与已卸载 Diff 查看、工厂历史统计不会因项目隐藏而 404 或崩溃。
3. **配置校验放宽（`src/task-center/config.ts`）**：
   - `TaskCenterConfigSchema.projects` 改为允许空数组（`z.array(ProjectSchema).default([])`）——在 `executor === 'local'` 时允许 0 个静态项目启动；在非 `local`（工厂 `docker` / `mock`）模式下保持原有行为或同样允许空数组待接入。
   - `resolveCockpitProjects` 在 0 项目时返回 `{ defaultProjectId: undefined, projects: [] }`，不再抛异常阻塞启动。
4. **本机 CLI Agent 全局可用规则（`src/task-center/agents.ts`）**：
   - 在 `nativeLocal`（`executor === 'local'`）模式下，对于驾驶舱三引擎（`claude-code` / `codex` / `agy`）且具备 `develop` 能力的 Agent：
     - 默认对**所有活跃驾驶舱本地项目**全局可用，无视历史单项目配置中残留的 `"projects": ["agent-os"]` 限制；
     - 更新 `config/task-center.local.example.json`，移除 `local-claude` / `local-codex` 上的 `"projects": ["agent-os"]` 字段，使示例配置与新模型完全一致；
     - 非驾驶舱引擎（如工厂 `direct` / `gemini-cli` 或非 `local` 执行器）严格保持原有 `agent.projects` 授权语义不变。
5. **与 `SetupService`（工厂「设置 → 项目」）的协作**：
   - `GET /api/v1/setup` 返回的 `projects` 列表合并 `ProjectRegistry` 中当前活跃的驾驶舱热添加项目，每项附带只读标记 `origin: 'cockpit' | 'config'` 与探测到的 `detectedRemote?: string`。
   - 若管理员在工厂「设置 → 项目」里选中一个 `origin: 'cockpit'` 项目并补充 `repositoryUrl` / `issues` / `release` 保存，写入 `desktop-setup.json`（沿用原重启核心生效契约），项目 ID 与本地路径保持完全一致，实现无缝升级为工厂自动化项目。

---

## 6. 目录边界、Git 自动探测与安全守卫

### 6.1 自动只读 Git 探测扩展（`src/task-center/local-worktrees.ts`）

扩展 `LocalWorktreeManager.inspectProjectGit(workspaceDir)`（沿用现有轻量缓存，避免高频轮询反复起子进程）：

```ts
export interface ProjectGitInfo {
  pathExists: boolean;
  isGitRepo: boolean;
  /** Git 仓库顶层真实路径；项目本身为子目录时与 workspaceDir 不同 */
  gitRoot?: string;
  /** 相对 gitRoot 的子目录路径（位于仓库根时为空字符串） */
  relativeSubdir?: string;
  currentBranch?: string;
  headSha?: string;
  branches: string[];
  /** 已脱敏的远端展示标识（如 github.com/owner/repo），仅作 UI 展示，不参与任何鉴权或自动推送 */
  remoteLabel?: string;
}
```

`remoteLabel` 解析与脱敏规则：
- 按顺序尝试 `git remote get-url origin`，若不存在 `origin` 则取 `git remote` 的第一条 remote；
- 解析 HTTPS（`https://user:pass@host/org/repo.git`）、SSH（`git@host:org/repo.git` 或 `ssh://git@host/org/repo.git`）地址，**严格剥离任何 `userinfo`（用户名 / 密码 / PAT token）、query 与 fragment**，规范化为 `host/path`（去掉末尾 `.git`）；
- 绝不在任何日志、API 或 tooltip 中泄露原始 URL 里可能内嵌的凭证；无 remote 或解析失败时省略该字段。

### 6.2 四类目录边界契约

| 边界场景 | 核心判定逻辑 | 系统行为与用户体验 |
|---|---|---|
| **1. 重复路径 / 软链接** | 解析 `canonicalDir = realpathSync(dir)`，查 `local_projects.canonical_dir` 与静态项目真实路径。 | 若已在活跃侧栏：不重复新建，接口返回 `{ status: 'existing', project }`，桌面端自动展开并高亮该项目；若曾被软移除（`hidden_at != null`）：清除 `hidden_at`、移到排序顶部，返回 `{ status: 'restored', project }`，全部历史会话立即恢复。 |
| **2. Git 仓库子目录（Monorepo）** | `git rev-parse --show-toplevel` 得到 `gitRoot`，计算 `relativeSubdir = relative(gitRoot, realWorkspaceDir)`。 | 允许直接以子目录建项：① **Local 模式**：CLI 的 `cwd` 直接设为 `project.workspaceDir`（子目录）；② **Worktree 模式**：`git worktree add --detach <worktreeRoot>` 从 `gitRoot` 检出，将实际会话启动 `cwd` 设为 `join(worktreeRoot, relativeSubdir)`（若选定的历史 `baseRef` 尚未包含该子目录，则明确提示并回退到 `worktreeRoot`）；`LocalWorkspaceRecord` 记录 `worktree`（worktree 根）与 `sessionCwd`（有效执行子目录）；快照、Diff、Apply、建分支、卸载/复水作用于 `worktreeRoot`，`setupCommand` / `cleanupCommand` 额外注入 `AGENT_OS_WORKTREE_CWD` 环境变量。 |
| **3. 托管 `worktreeDir` 内部目录** | 解析 `worktreeDir` 真实路径并复用 `pathsOverlap(canonicalDir, managedWorktreeRoot)`；同时检查 `gitRoot` 是否落在 `worktreeDir` 内。 | **明确拒绝（400）**，提示「不能将偃师托管的 Worktree 目录添加为项目，请选择原始本地项目文件夹」，杜绝套娃与清理误伤。 |
| **4. 目录事后被移动或删除** | `existsSync(workspaceDir) && statSync(workspaceDir).isDirectory()` 为假。 | 绝不崩溃、不隐藏历史会话；`GET /api/v1/cockpit` 返回 `pathExists: false`；侧栏该行显示失联警告图标，禁用该项目的「新建会话」与「Finder/终端打开」；已有会话的对话回放与已卸载 Worktree Diff 照常可读；`⋯` 菜单置顶展示「重新定位文件夹…」，允许选新目录（调用 `PATCH /api/v1/cockpit/projects/:id` 更新 `workspaceDir` 与 `canonicalDir`，保留原 `projectId` 与全部会话历史）。 |

### 6.3 软移除守卫契约

`POST /api/v1/cockpit/projects/:id/remove` 支持两段式（或带预检查询 `dryRun: true`）：

1. **检查活跃会话（硬阻断）**：统计该项目下未归档且处于运行中/等待中/待审批/待回答的会话（非 `accepted` 且 `stage.status` 为 `claimed` / `ready` / `waiting_human`）。若数量 > 0，返回 `409 { blocked: true, reason: 'active_sessions', activeSessions: [...] }`，引导用户先停止或归档这些会话。
2. **检查挂载态 Worktree（二次确认）**：扫描该项目下所有 `workspaceMode === 'worktree'` 且 `worktreeState !== 'unloaded'` 的会话（含外部占用、有未提交改动或未合并提交的脏 Worktree）。
   - 若存在外部终端占用中的 Worktree：返回 `409` 提示先关闭外部终端；
   - 若存在含未合入改动的挂载 Worktree 且未传 `worktreeAction`：返回 `200 { requiresConfirmation: true, dirtyWorktrees: [...] }`，由桌面端弹窗让用户选择：
     - **「冻结快照并释放磁盘后移除」（默认推荐）**：逐个调用 `unloadWorktree` 冻结到 `refs/agent-os/archived/<workItemId>` 并释放目录，再软移除项目；
     - **「保留磁盘目录仅从列表隐藏」**：跳过卸载直接写 `hidden_at`。
   - 若所有挂载 Worktree 均为零改动/已合入或数量为 0：直接执行软移除（可顺手静默卸载已归档的干净 Worktree）。
3. **软移除后效果**：
   - 在 `local_projects` 写入 `hidden_at = now`（静态配置项目同步落一行 `source = 'config', hidden_at = now`）；
   - 从 `LocalSkillCatalog` 监听集合移出该目录；
   - 写 `cockpit.projects.updated` SSE 事件通知全部窗口；
   - 磁盘上项目原文件夹 **0 改动**；数据库里该项目所有历史 `work_items`、事件与归档快照原样保留，仅在 `GET /api/v1/cockpit` 过滤掉已隐藏项目，使侧栏、归档抽屉、`⌘K` 与「今日介入数」均保持干净。

---

## 7. HTTP 与 SSE 接口契约（`src/task-center/http.ts` / `src/task-center/api-contract.ts`）

所有新接口均受管理员 Bearer 令牌保护，且仅在 `executor: local`（驾驶舱启用）时返回 `2xx`（否则返回 `409`）。

### 7.1 `POST /api/v1/cockpit/projects`（单个 / 批量添加本地项目）
- **请求体**：`{ paths: string[] }`（至少 1 个、单次最多 50 个绝对路径，支持原生选择器一次多选）。
- **校验与处理**：
  - 每条路径校验：必须是绝对路径、存在且为目录、非托管 `worktreeDir` 内部或父包含关系；
  - 对有效路径按 `canonicalDir` 去重（单批内重复也自动合并）；
  - 逐项执行新增（`sort_order` 置顶）或恢复已软移除项或命中已存在项；
  - 如有任意新增或恢复，触发 `ProjectRegistry` 热更新 + `LocalSkillCatalog` 监听更新 + 写入 `cockpit.projects.updated` SSE 事件。
- **响应体（`200`）**：
  ```json
  {
    "results": [
      { "path": "/Users/me/code/web", "status": "added" | "restored" | "existing" | "rejected", "project": { "id": "...", "name": "..." }, "error": "..." }
    ],
    "projects": [ /* 最新完整 CockpitProject[] */ ]
  }
  ```
  （当单条提交且被拒绝时，如仅传 1 条路径且失败，返回 `400` + 清晰中文错误原因；批量多选时允许部分成功、返回每项结果以便桌面端精准提示。）

### 7.2 `POST /api/v1/cockpit/projects/inspect`（远端核心 / 浏览器路径预览）
- **请求体**：`{ path: string }`（支持展开前导 `~/` 为核心进程 `os.homedir()`）。
- **响应体（`200`）**：
  ```json
  {
    "resolvedPath": "/Users/me/code/my-app",
    "exists": true,
    "isDirectory": true,
    "suggestedName": "my-app",
    "alreadyAdded": false,
    "existingProjectId": null,
    "hiddenProjectId": null,
    "rejectedReason": null,
    "git": { "isGitRepo": true, "gitRoot": "...", "relativeSubdir": "", "currentBranch": "main", "remoteLabel": "github.com/me/my-app" }
  }
  ```

### 7.3 `PATCH /api/v1/cockpit/projects/:id`（热更新别名、Worktree 钩子或重定位目录）
- **请求体**：
  ```json
  {
    "name": "可选：1~100字符别名；传 null 恢复目录默认名",
    "workspaceDir": "可选：重定位的新绝对目录路径",
    "worktree": {
      "setupCommand": "可选：字符串或 null 清除",
      "cleanupCommand": "可选：字符串或 null 清除"
    }
  }
  ```
- **语义**：全部立即写入 SQLite 并热更新 `ProjectRegistry`（免重启）；若包含 `workspaceDir` 重定位，同样校验存在性、目录类型、非托管 `worktreeDir`、且 `canonicalDir` 不与其他活跃/隐藏项目冲突，并刷新 Git 缓存与技能目录监听。写入 `cockpit.projects.updated` 事件。

### 7.4 `PUT /api/v1/cockpit/projects/order`（侧栏拖拽排序持久化）
- **请求体**：`{ projectIds: string[] }`
- **语义**：按提交顺序重排当前所有可见驾驶舱项目的 `sort_order`（未列出但仍存在的可见项目顺延排在末尾），写入 SQLite 并广播 `cockpit.projects.updated` 事件。

### 7.5 `POST /api/v1/cockpit/projects/:id/remove`（软移除与预检）
- **请求体**：`{ dryRun?: boolean; worktreeAction?: 'unload' | 'keep' }`
- **语义**：见第 6.3 节守卫规则；成功移除后返回 `{ removed: true, projectId, unloadedWorktrees: number }` 并广播 `cockpit.projects.updated`。

### 7.6 `GET /api/v1/cockpit` 扩展字段（完全向后兼容旧桌面端）
每个 `projects[]` 元素新增：
- `workspaceDir: string`（本机绝对路径，供 tooltip、项目设置、Finder/终端打开使用）
- `pathExists: boolean`（磁盘目录当前是否可访问）
- `gitRoot?: string`、`relativeSubdir?: string`、`remoteLabel?: string`
- `origin: 'cockpit' | 'config'`
- `customName?: boolean`
- `worktree?: { setupCommand?: string; cleanupCommand?: string }`（供驾驶舱轻量「项目设置…」弹窗读取与回显）
- 当 0 项目时，`projects` 为 `[]`，`defaultProjectId` 与 `project` 为 `undefined`，`items` 为 `[]`，`available` 仍为 `true`（区别于未启用 `executor: local` 时的 `available: false`）。

### 7.7 SSE 事件扩展（`src/task-center/store.ts` / `desktop/src/board.ts`）
- 新增事件类型 `cockpit.projects.updated`，payload 为 `{ action: 'added' | 'restored' | 'updated' | 'reordered' | 'removed'; projectIds: string[] }`。
- `LiveBoard` 收到后自动递增 `board.seq` 并触发 `CockpitApp.refresh()`，多窗口天然实时同步；旧桌面端命中 `applyEvent` 的 `default: break` 安全忽略。

---

## 8. Tauri 原生能力与安全边界

为了在不暴露宽泛文件系统读写权限给 WebView 的前提下实现原生体验，在 Rust 侧（`desktop/src-tauri/src/lib.rs`）提供 3 个窄边界自定义命令（前端统一经 `desktop/src/native-open.ts` 调用）：

1. **`pick_local_folders(default_path?: Option<String>, multiple: bool) -> Result<Vec<String>, String>`**
   - 接入官方 `tauri-plugin-dialog`（在 `Cargo.toml` 启用，仅在 Rust 侧调用 `app.dialog().file().set_can_create_directories(true)`，无需在 `capabilities/default.json` 暴露任意 JS 文件读写权限）；
   - 使用异步回调转为 `Result<Vec<String>, String>`，取消选择时返回空数组 `Ok(vec![])`（不报错）；
   - `multiple = true` 用于侧栏 `+` 批量添加，`multiple = false` 用于失联项目的「重新定位文件夹…」。
2. **`open_project_in_finder(workspace_dir: String) -> Result<(), String>`**
   - 复用 `desktop/src-tauri/src/open_external.rs` 路径校验：必须是绝对路径、真实存在且 `is_dir()`，拒绝包含 NUL 字符；
   - macOS 下调用 `/usr/bin/open <canonical_dir>`（打开目录窗口，或 `-R` 在父目录高亮；对目录用 `/usr/bin/open` 直接进入目录更符合开发者习惯，且目录不会触发可执行文件运行）。
3. **`open_project_in_terminal(workspace_dir: String) -> Result<(), String>`**
   - 复用 `desktop/src-tauri/src/session_terminal.rs` 的 `shell_quote` + `osascript` `argv` 传参模式（绝不向 AppleScript 字符串插值）；
   - 校验绝对路径且为已存在目录后，执行 `cd -- '<quoted_canonical_dir>'`；若未授权自动化权限（`-1743`），返回与现有终端接管一致的清晰引导提示。

### 本机核心 vs 远端核心 / 浏览器判定
- 桌面端按 `inTauri() && isLoopbackBaseUrl(this.client.baseUrl)`（`127.0.0.1` / `localhost` / `[::1]`）判断桌面端与核心同机：
  - **同机 Tauri**：`+` / `⇧⌘O` 与「重新定位文件夹…」直接弹出原生文件夹选择器；`⋯` 菜单显示「在 Finder 中显示」与「在终端中打开」；
  - **浏览器模式或远端核心**：`+` / `⇧⌘O` 与「重新定位文件夹…」打开轻量路径输入弹层（实时调用 `POST /api/v1/cockpit/projects/inspect` 预览目录与 Git 状态）；`⋯` 菜单隐藏 Finder/终端项（或给出复制路径）。
- **关于 `dragDropEnabled: false`**：首版保持 `desktop/src-tauri/tauri.conf.json` 中 `"dragDropEnabled": false` 不变，保证输入框图片/文件附件 HTML5 拖放零回归；Finder 拖拽文件夹到侧栏作为独立可选后续切片规划。

---

## 9. 桌面端界面与交互设计（`desktop/src/ui/cockpit.ts` & `desktop/src/ui/setup.ts`）

### 9.1 左侧栏 `Projects` 区域
- **标题栏**：`Projects` 左侧标题 + 右侧**常驻 `+` 图标按钮**（`aria-label="添加本地项目"`，`title="添加本地项目 (⇧⌘O)"`，彻底移除悬停「管理」按钮）。
- **项目行极简布局**：
  - 正常态：`[文件夹图标] [显示名（含同名消歧副标签）] [悬停「+」新建会话] [遗留 Worktree 角标] [「⋯」菜单]`；
  - 失联态（`pathExists === false`）：文件夹图标换为警示样式，行尾带柔和「目录不存在」标识，隐藏悬停 `+`；
  - **空项目紧凑化**：当项目下没有活跃会话时，**只渲染项目行本身**（不渲染「没有进行中的会话」占位行），确保 5～15 个项目在侧栏一目了然；
  - **悬停 tooltip**：展示完整 `workspaceDir` +（若为 Git）`branch · remoteLabel`（若为子目录额外标注仓库根）或「非 Git 目录」。
- **同名消歧算法（纯函数，放 `desktop/src/cockpit.ts`）**：
  - 仅对未自定义别名（或别名恰巧撞名）且存在多个相同展示名的活跃项目计算最小可区分父目录段（如 `~/work/web` → `web · work`，`~/personal/web` → `web · personal`；若直接父目录也同名则再往上一级直至区分）；单项目或名称唯一时不显示父目录后缀。
- **拖拽排序**：
  - 项目行支持原生轻量拖拽重排（显示插入指示线，避免与 `<details>` 折叠误触：仅在明显拖拽开始时激活，松手后乐观更新顺序并调用 `PUT /api/v1/cockpit/projects/order`，失败回滚）；
  - 每个项目的折叠状态持久化到 `localStorage`（按核心地址 + `projectId` 作用域存储）。
- **`⋯` 菜单项（自闭环）**：
  1. `在此项目新建会话`（失联态禁用）
  2. `重新定位文件夹…`（仅失联态置顶显示；正常态也可在「项目设置…」中查看路径）
  3. `在 Finder 中显示`（仅本机 Tauri 且目录存在）
  4. `在终端中打开`（仅本机 Tauri 且目录存在）
  5. `重命名…`（弹出轻量单字段输入框，可清空恢复默认目录名）
  6. `项目设置…`（轻量弹窗：只读展示路径、Git 仓库根/分支/remote 摘要，直接编辑 `worktree.setupCommand` 与 `worktree.cleanupCommand` 并热保存）
  7. `清理本项目 Worktree 与遗留分支…`（沿用 WT-06 弹窗，附带遗留角标）
  8. 分割线 + `从列表移除`（危险态样式，走软移除预检/确认流）

### 9.2 0 项目空态与新加项目联动
- **0 项目空态**：
  - 侧栏 `Projects` 下显示紧凑引导卡片（提示「还没有本地项目」+「选择本地文件夹」按钮）；
  - 右侧新建主区替换为居中空态（图标 +「添加一个本地项目开始」+ 说明「直接选择本机目录，Git 仓库会自动识别，非 Git 目录也可使用」+ 主按钮「选择本地文件夹」），禁用输入框、模型/权限/模式选择与发送。
- **添加即聚焦联动**：
  - 成功添加（或恢复）1 个或多个项目后，桌面端立即把列表第一个新加项目设为 `newProjectId` 并展开该项目；
  - 若当前处于新建会话视图，项目选择器立刻切到该新项目，同步刷新可用 Agent、Git 分支列表、`Local / Worktree` 默认模式及 `/` 技能目录；
  - 技能页（`SkillsController`）、已归档抽屉、`⌘K` 跳转面板随快照热更新，零手动刷新。

### 9.3 工厂侧展示同步（`desktop/src/ui/setup.ts`）
- `projectSummary(p)` 升级：
  - 若已配置 `p.repository`：沿用原展示（`owner/repo` 与 GitLab 令牌到期提醒）；
  - 若未配置 `p.repository` 但有 `p.workspaceDir`：显示 `本机项目 · ${p.detectedRemote || p.workspaceDir}`，不再误导性地显示「尚未配置仓库」。
- 在工厂「设置 → 项目」里点击某个 `origin: 'cockpit'` 项目进入编辑表单时，预填其 `id`（只读）、`name`、`workspaceDir` 与现有 Worktree 钩子，允许按需补填 `repositoryUrl` / `issues` 等工厂增强配置。

---

## 10. 测试策略、验收标准与非目标

### 10.1 分层自动化测试
1. **核心存储与注册表单测**：SQLite `v57` 迁移与幂等重启、`ProjectRegistry`（合并静态+动态、0 项目启动、slug 唯一性、置顶排序、重排、重命名、软移除/同路径恢复、静态项目软隐藏）、`AgentRegistry`（`executor: local` 全局可用放开历史白名单、工厂模式权限不变）、`LocalSkillCatalog` 动态增删监听目录。
2. **目录边界与 Git 真实临时仓库测试**：`realpath` 软链接去重、Git remote 脱敏（含内嵌密码/token 剥离）、Monorepo 子目录 Local/Worktree `cwd` 与 Diff/Apply/卸载复水、托管 `worktreeDir` 嵌套拒绝、目录删除/移动后的 `pathExists: false` 降级与重定位恢复、软移除三类守卫（运行中阻断、脏 Worktree 卸载/保留、外部占用拦截）。
3. **HTTP / OpenAPI 契约测试**：全套 `/api/v1/cockpit/projects*` 接口、批量添加部分成功/单项 400、SSE `cockpit.projects.updated` 推送、`GET /api/v1/cockpit` 0 项目与多项目响应、`GET /api/v1/setup` 展示本机项目、OpenAPI 文档同步。
4. **Rust 单测（`cargo test`）**：`open_project_in_finder` / `open_project_in_terminal` 路径与注入边界测试（非绝对路径、不存在目录、文件而非目录、特殊字符路径）。
5. **桌面端 DOM / 交互测试**：常驻 `+` 按钮与 `⇧⌘O`、0 项目空态、添加后自动切项目联动、空项目紧凑单行、同名父目录消歧、拖拽排序请求、失联目录警告与重定位、`⋯` 菜单（含轻量项目设置热保存与软移除弹窗）、远端/浏览器路径预览弹层、工厂 `projectSummary` 展示。

### 10.2 真机打包 HITL 验收清单（收官必做）
- 打包 macOS Tauri 应用，以 0 项目配置启动核心并连接，验证空态引导与点击 `+` / `⇧⌘O` 呼起原生 `NSOpenPanel` 一次多选添加多个目录（含 Git 仓库、非 Git 目录、Monorepo 子目录）；
- 验证新加目录免重启核心即可直接用 Claude / Codex / `agy` 开多会话并发运行，`/` 技能与 Worktree 钩子热生效；
- 验证 `⋯` 菜单「在 Finder 中显示」「在终端中打开」、拖拽重排、重命名、失联重定位、软移除（运行中阻断 + 脏 Worktree 冻结确认）及重新加回同路径恢复历史；
- 验证输入框拖放图片/文件附件无回归。

### 10.3 明确非目标（Out of Scope）
- **Finder 拖拽文件夹到侧栏**：因 `tauri.conf.json` 当前为 `dragDropEnabled: false` 以兼容 HTML5 附件拖放，留作独立后续切片，不纳入首期范围。
- **自动从 `.git` remote 推导并启用工厂线上 PR/CI/Issue 自动化**：驾驶舱只读探测 remote 仅作展示；工厂自动化涉及平台凭证与写权限，仍由用户在工厂设置显式开启。
- **多用户项目权限隔离与团队共享项目列表**：留待后续多人协作阶段设计。
