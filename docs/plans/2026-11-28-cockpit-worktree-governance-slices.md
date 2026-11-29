# 偃师驾驶舱：多项目本机 Worktree 治理实施切片

日期：2026-11-28

状态：设计已定稿；WT-01～WT-04 已完成并验证，待推进 WT-05～WT-07。

总设计：[偃师驾驶舱：多项目本机 Worktree 治理与生命周期设计方案](../superpowers/specs/2026-11-28-cockpit-worktree-governance-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付目标与切片依赖图

把本机驾驶舱从「强制每会话建平铺 worktree + 预建 `agent-os/<uuid>` 分支 + 归档永不释放」升级为**以 Project 为中心、适配三引擎的类 Codex 治理体系**：默认 Local、按需 Detached HEAD Worktree、归档/验收与全局上限自动快照卸载、随时无损复水与轻量 Apply/建分支收口、以及存量与 Git 内部引用彻底清理。

每片均为端到端垂直切片（覆盖核心、接口、桌面端与测试，可独立验证与合入；`WT-02` 完成后 `WT-03`、`WT-04`、`WT-05` 可并行推进）。

| 切片 | 可演示的端到端结果 | 类型 | 前置依赖 |
|---|---|---|---|
| **WT-01** | 新建会话默认 Local / 可选 Detached HEAD Worktree（按项目分层、可选基准分支、Local 并发软提醒、非 Git 兼容） | AFK | 无 |
| **WT-02** | 归档与验收立即静默存快照并卸载 Worktree；卸载后仍可看历史与累计 Diff、可原路径无损复水续接；删除会话同步清内部 refs 与预警未合入快照 | AFK | WT-01 |
| **WT-03** | 改动状态自动感知 + 一键「应用回本地（预检冲突安全 Patch）」与「创建分支（支持已卸载快照）」 | AFK | WT-02 |
| **WT-04** | 全局托管 Worktree 数量上限（默认 15）LRU 自动淘汰、会话锁定豁免保护，以及 `refs/agent-os/*` 分级定时回收 | AFK | WT-02 |
| **WT-05** | 项目级 `worktree.setupCommand` / `cleanupCommand` 生命周期钩子与项目配置表单支持 | AFK | WT-02 |
| **WT-06** | Project 菜单按项目清理 + 「设置 → Worktrees」全局策略与跨项目存量/孤儿/遗留 `agent-os/*` 分支一键安全清理 | AFK | WT-03、WT-04 |
| **WT-07** | Local 会话同项目「转到独立 Worktree 继续」（支持同 Agent 与带入脏改动）+ 打包 Tauri 三引擎真机端到端验收 | HITL | WT-01、WT-02、WT-03 |

```mermaid
flowchart LR
    WT01["WT-01\n双模式 + Detached HEAD\nLocalWorktreeManager 底座"]
    WT02["WT-02\n主仓库直读 Diff\n快照卸载与原路径复水"]
    WT03["WT-03\n状态感知\nApply 回本地 & 创建分支"]
    WT04["WT-04\nLRU 上限淘汰 · 锁定\nrefs/agent-os/* 分级清理"]
    WT05["WT-05\n项目级 setup / cleanup\n生命周期钩子"]
    WT06["WT-06\nProject 清理菜单\n设置 → Worktrees 存量盘点"]
    WT07["WT-07\nLocal → Worktree 转出\n三引擎真机 HITL 验收"]

    WT01 --> WT02
    WT02 --> WT03
    WT02 --> WT04
    WT02 --> WT05
    WT03 --> WT06
    WT04 --> WT06
    WT01 --> WT07
    WT02 --> WT07
    WT03 --> WT07
```

---

## WT-01：多项目托管底座、Local / Worktree 双模式与 Detached HEAD

**用户故事**：接入多个本地项目后，我在新建会话时默认在本地目录（Local）直接开工，非 Git 目录也能正常聊；需要隔离改代码时切到 Worktree（默认从主仓库当前 `HEAD` 起干净的 Detached HEAD，不再往主仓库塞 `agent-os/<uuid>` 分支）；如果同项目已有运行中的 Local 会话，界面温和提醒但不强锁。

**前置依赖**：无（可立即开工）

### 实现范围（垂直贯穿）

- **前置重构（建立核心测试接缝）**：新增 `src/task-center/local-worktrees.ts`（`LocalWorktreeManager`），将 `LocalStageExecutor` 中分散的 worktree 路径解析、创建、校验逻辑收口到该模块。
- **数据层（SQLite v56）**：`db.ts` 迁移新增 `work_items.workspace_mode`、`workspace_base_ref`、`worktree_pinned`；`store.ts` 读写上述字段（历史 `NULL` 回退为 `'worktree'`，零破坏兼容）。
- **双模式创建与 Detached HEAD**：
  - `Local` 模式直接使用 `project.workspaceDir`；自动识别是否 Git 仓库（非 Git 时跳过快照与 Diff、标记 `isGitRepo: false`）。
  - `Worktree` 模式拒绝非 Git 项目；按 `<worktreeDir>/<projectId>/<workItemId>` 创建目录，默认从主仓库当前 `HEAD`（或用户所选 `workspaceBaseRef`）执行 `git worktree add --detach`；存量平铺 `<worktreeDir>/<workItemId>` 活跃会话完全照常续接。
  - `Local` 模式下的删除与归档硬隔离，永不触碰项目主目录。
- **API 契约**：扩展 `POST /api/v1/work-items`、`GET /api/v1/cockpit`（返回项目 Git 状态、当前分支、本地分支列表、活跃 Local 计数及会话 `workspace` 摘要）。
- **桌面端**：新建会话工具栏新增 `本地 | Worktree` 分段切换（默认 `本地`、按项目记忆上次选择、非 Git 锁定 `本地`）、Worktree 基线分支选择胶囊、以及同项目并发 Local 软提醒条；会话行与头部展示轻量 `本地` / `Worktree` 标识。

### 验收标准

- [x] 新建 Local 会话不创建任何 worktree 目录与 Git 分支；非 Git 项目自动锁定 Local 并可正常跑通多轮对话（无 Diff 报错）。
- [x] 新建 Worktree 会话在 `<worktreeDir>/<projectId>/<workItemId>` 以 Detached HEAD 启动，主仓库 `git branch` 列表不新增 `agent-os/<uuid>` 分支；支持指定其他本地分支作为起点，不带入主仓库未提交脏改动。
- [x] 同项目已有运行中 Local 会话时，新建区展示并发提醒并可一键切 Worktree，但仍允许用户继续创建 Local 会话。
- [x] 旧版平铺路径（`<worktreeDir>/<workItemId>`）与自动分支的既有会话在升级后读取、续接、删除全部保持兼容。
- [x] 测试覆盖：`LocalWorktreeManager` 真实临时 Git 仓库单测（Git/非 Git、Detached HEAD、自定义 baseRef、旧路径兼容）、HTTP 契约测试、桌面端新建模式切换与软提醒 DOM 测试。

**主要落点**：新增 `src/task-center/local-worktrees.ts`；改动 `src/task-center/db.ts`、`store.ts`、`local-executor.ts`、`api-contract.ts`、`http.ts`、`desktop/src/cockpit.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`。

---

## WT-02：主仓库直读 Diff、快照卸载与原路径无损复水

**用户故事**：我点「归档」或「验收通过」后，Worktree 磁盘目录立刻干净释放；之后随时回来还能完整看对话、看每一轮和累计代码改动；万一想继续聊，取消归档或点「恢复工作区」就能按原路径无损恢复目录和未提交文件，接回原来的 Claude / Codex / `agy` 会话。

**前置依赖**：WT-01

### 实现范围（垂直贯穿）

- **主仓库直读 Diff 与文件回退**：改造 `LocalStageExecutor.diff()`、`file()`、`fileImage()`——worktree 卸载后，直接以 `project.workspaceDir` 读取 `.git` 对象库计算逐轮增量与基于归档快照的累计 Diff，并支持通过 `git show <tree>:<path>` 只读查看文件与图片。
- **快照冻结与卸载（`unloadWorktree`）**：
  - 归档（`POST /api/v1/cockpit/sessions/:id/archive`）与验收（`POST /api/v1/stages/:id/accept`）以及新增的手动卸载接口（`POST /api/v1/cockpit/sessions/:id/worktree/unload`）统一在阶段独占锁内调用 `unloadWorktree`。
  - 检测到外部终端占用时自动跳过卸载并记录原因；有未提交改动或未合并提交时用临时 index 写出完整树并生成冻结提交锚定到 `refs/agent-os/archived/<workItemId>`；零改动/已合入不写归档快照；卸载目录时严格保留用户显式创建的 `userBranch`。
- **原路径无损复水（`rehydrateWorktree`）**：
  - 新增 `POST /api/v1/cockpit/sessions/:id/worktree/rehydrate`；同时在取消归档续接、唤醒休眠与「在别处打开」入口自动按需触发复水。
  - 在原确定性路径重建 worktree，按 `userBranch → archiveHead → base` 检出，并精确还原 `archiveDirty` 标记下的所有未提交修改、新增与删除文件（保持真实 `.git/index` 对齐 `HEAD`）。
- **删除预检与引用清理补齐**：
  - 升级 `delete-preview`：对已卸载但仍有未合入 `archiveRef` 的会话给出标红警告；Local 会话不展示可清理 worktree 选项。
  - 升级 `cleanupSession`：删除会话时同步清理 `refs/agent-os/archived/<workItemId>` 与该阶段全部 `refs/agent-os/snapshots/<stageId>-a*/*`。
- **桌面端**：已卸载会话顶部显示「工作区目录已释放」轻横幅与「恢复工作区」按钮；活跃 Worktree 会话右键菜单增加「立即卸载释放磁盘」；删除弹窗展示未合入归档快照警告。

### 验收标准

- [x] 含未提交修改/新增/删除文件与未合并提交的 Worktree 会话，在归档或验收通过后目录立即从磁盘消失，同时写入 `refs/agent-os/archived/<id>`。
- [x] 卸载后打开该会话的改动抽屉，逐轮 Diff、累计 Diff 与文件只读预览均正常可用。
- [x] 点击「恢复工作区」或取消归档续接后，目录在**完全相同的原路径**重建，`git status` 与文件内容（含修改/新增/删除）与卸载前完全一致，假 CLI 三引擎（Claude / Codex / `agy`）均能成功续接原 `sessionId`。
- [x] 零改动会话归档卸载后不残留 `refs/agent-os/archived/<id>`；外部终端占用中的会话归档不强删目录。
- [x] 删除会话时彻底清理关联的 `refs/agent-os/archived/*` 与 `refs/agent-os/snapshots/*`；删除含未合入归档快照的会话时预检返回明确警告；删除 Local 会话绝不改动项目主目录。

**主要落点**：`src/task-center/local-worktrees.ts`、`local-executor.ts`、`http.ts`、`api-contract.ts`、`desktop/src/api.ts`、`desktop/src/ui/cockpit.ts`。

---

## WT-03：改动状态感知与轻量代码收口（Apply 回本地 & 创建分支）

**用户故事**：不管 Worktree 目录还在磁盘上还是已经卸载，我都能一眼看出它目前是「零改动 / 已合入 / 有未提交改动 / 有未合并提交」；点一下「应用回本地」就能安全把改动叠加到主仓库工作区（有冲突零破坏拒绝），或者点「创建分支」把改动落到我命名的本地分支上。

**前置依赖**：WT-02

### 实现范围（垂直贯穿）

- **改动状态识别**：在 `LocalWorktreeManager` 实现四态统一判定（`clean` / `merged` / `dirty` / `unmerged`，含文件数与未合并提交数），接入 `GET /api/v1/cockpit`（带轻量版本缓存，避免轮询抖动）。
- **应用回本地（`POST /api/v1/cockpit/sessions/:id/worktree/apply`）**：
  - 同时支持 `mounted`（实时 tree）与 `unloaded`（`archiveTree`）；
  - 主仓库执行 `git apply --check --3way` 零破坏预检，冲突时返回 `409` + 冲突文件清单（绝不污染主仓库工作区）；
  - 预检通过后应用为未提交改动并记录 `appliedAt` / `appliedToHead`。
- **创建分支（`POST /api/v1/cockpit/sessions/:id/worktree/branch`）**：
  - 校验合法分支名与重名冲突；
  - `mounted` 状态直接 `git switch -c <name>`；
  - `unloaded` 状态且 `archiveDirty` 时自动封装顶部 WIP 提交（`wip: snapshot from #<shortId>`）后建分支，并记为 `userBranch`（后续卸载目录不删该分支）。
- **丢弃归档快照（`POST /api/v1/cockpit/sessions/:id/worktree/discard-snapshot`）**：支持显式丢弃不再需要的未合入归档快照。
- **桌面端**：Worktree 会话头部（含已卸载/已归档态）展示改动状态徽标、「应用回本地」与「创建分支」按钮；Apply 冲突弹窗列出冲突文件并提供一键转点「创建分支」引导；建分支弹窗预填可读默认名并支持编辑。

### 验收标准

- [x] 四种改动状态（零改动 / 已合入 / 有未提交改动 / 有未合并提交）在挂载态与卸载态下均判定准确。
- [x] 无冲突时，从挂载中与已卸载的 Worktree 均可成功将改动（含二进制与文件增删）Apply 到主仓库工作区（即便主仓库有其他不冲突的未提交改动也能叠加成功）。
- [x] 存在行级冲突时，Apply 返回 `409` 且主仓库工作区与 index 字节级保持原样，弹窗清晰列出冲突文件。
- [x] 创建分支在挂载态保留未提交改动，在已卸载且含未提交改动时新分支顶部自动包含完整 WIP 提交；之后卸载 worktree 目录时该具名分支保持完好。

**主要落点**：`src/task-center/local-worktrees.ts`、`local-executor.ts`、`http.ts`、`api-contract.ts`、`desktop/src/api.ts`、`desktop/src/ui/cockpit.ts`。

---

## WT-04：全局 LRU 上限淘汰、会话锁定保护与 `refs/agent-os/*` 分级清理

**用户故事**：就算我忘了手动归档，系统也会自动把全局托管 Worktree 数量控制在上限以内（默认保留最近活跃 15 个），悄悄存好快照并释放最旧的空闲目录；而我正在跑的、在终端打开的、或者手动锁定的会话绝对不会被清掉；同时 `.git` 里的历史逐轮与转交引用也会按期回收不膨胀。

**前置依赖**：WT-02

### 实现范围（垂直贯穿）

- **全局策略配置与持久化**：`config.ts` 新增 `local.worktreeAutoCleanup`（默认 `true`）与 `local.worktreeMaxRetained`（默认 `15`）；支持运行时覆写文件 `<dataDir>/cockpit-worktree-prefs.json` 与 `PATCH /api/v1/cockpit/worktrees/settings`。
- **会话锁定开关**：新增 `POST /api/v1/cockpit/sessions/:id/worktree/pin` 更新 `work_items.worktree_pinned`，桌面端会话右键菜单与头部提供「锁定（不自动清理）」切换及锁定小图标。
- **定时淘汰与分级 Ref GC**：扩展 `RetentionService.sweep()`：
  - 按最近活跃时间对跨项目全部 `mounted` 托管 worktree 执行全局 LRU 淘汰，严格跳过：① `claimed` 或有待审批；② `elsewhere` 或外部进程占用；③ `worktreePinned === true`；
  - 对已归档/结束超过 `retention.logDays`（默认 30 天）的会话清理冗余 `refs/agent-os/snapshots/<stageId>-a*/*`；
  - 对来源与下游均已清理的 `refs/agent-os/handoffs/*` 自动回收；
  - **绝对不按天数删除未合入的 `refs/agent-os/archived/<workItemId>`**。

### 验收标准

- [x] 构造超过上限（如上限 2、活跃 4 个空闲 worktree）的跨项目场景，一轮 sweep 后自动快照卸载最旧 2 个，保留最新 2 个；关闭开关或上限设为 `0` 时不淘汰。
- [x] 三类豁免（运行中/待审批、外部终端进程占用、已锁定 `worktreePinned`）在超限时均严格不被卸载。
- [x] 超过 `logDays` 的已归档会话逐轮 `snapshots/*` refs 被清理，而未合入的 `archived/<id>` ref 始终保留不受影响；孤儿 `handoffs/*` refs 被清理。
- [x] 锁定状态在核心重启与页面刷新后持久保留。

**主要落点**：`src/task-center/config.ts`、`local-worktrees.ts`、`retention.ts`、`main.ts`、`store.ts`、`http.ts`、`api-contract.ts`、`desktop/src/ui/cockpit.ts`。

---

## WT-05：项目级 Worktree 生命周期钩子（`setupCommand` / `cleanupCommand`）

**用户故事**：对需要初始化 `.env` 或执行轻量化准备命令的特定项目，我可以在项目配置里填好可选的 `setupCommand` 和 `cleanupCommand`，让 Worktree 在创建、复水和卸载时自动运行，而未配置的项目保持零隐式行为。

**前置依赖**：WT-02

### 实现范围（垂直贯穿）

- **配置与覆写支持**：`config.ts` 的 `ProjectSchema` 与 `setup-overrides.ts` / `setup.ts` 新增可选 `worktree: { setupCommand?, cleanupCommand? }`。
- **执行与边界处理**：
  - 在 `LocalWorktreeManager` 创建与复水 worktree 后执行 `setupCommand`（默认 120s 超时、传入 `AGENT_OS_WORKTREE` / `AGENT_OS_PROJECT_DIR` / `AGENT_OS_WORK_ITEM_ID` 环境变量、独立进程组超时清理）；
  - 在卸载或删除 worktree 前执行 `cleanupCommand`（默认 60s 超时）；
  - 钩子执行失败时保留可诊断错误信息写入 `local.json.hookError` 并在会话顶部呈现，绝不静默吞错。
- **桌面端**：工厂「设置 → 项目配置」编辑抽屉中新增可选的「Worktree 准备命令」「Worktree 清理命令」两项输入与说明。

### 验收标准

- [x] 配置了 `setupCommand` 的项目，在新建 Worktree 和卸载后复水时均会收到正确环境变量并执行成功。
- [x] 配置了 `cleanupCommand` 的项目，在归档卸载与删除 Worktree 前自动触发。
- [x] 钩子返回非零退出码或超时时，进程被干净终止且会话界面明确呈现失败原因，不阻塞核心其他会话。
- [x] 未配置钩子的项目完全不执行任何额外 shell 命令，也不自动复制或软链 `.env`。

**主要落点**：`src/task-center/config.ts`、`setup.ts`、`setup-overrides.ts`、`local-worktrees.ts`、`desktop/src/ui/setup.ts`、`desktop/src/ui/cockpit.ts`。

---

## WT-06：以 Project 为中心的存量盘点、按项目清理与「设置 → Worktrees」

**用户故事**：升级后我不用去终端手动翻 `~/.agent-os/worktrees` 和 `git branch`——在任意 Project 右侧菜单就能清理这个项目遗留的旧 worktree 和 `agent-os/*` 分支；在「设置 → Worktrees」能统一调整全局上限、查看跨项目孤儿并一键清空所有零改动和已合入项。

**前置依赖**：WT-03、WT-04

### 实现范围（垂直贯穿）

- **四类存量与孤儿扫描引擎**：在 `LocalWorktreeManager` 实现 `inventoryWorktrees(projectId?)`，异步计算目录体积并识别：① 活跃托管 worktree；② 历史平铺 `~/.agent-os/worktrees/<uuid>`；③ 磁盘或 `git worktree list` 中的孤儿项；④ 主仓库历史 `agent-os/<uuid>` 本地分支（标注零改动/已合入/有未合并提交）。
- **批量安全清理接口**：新增 `GET /api/v1/cockpit/worktrees` 与 `POST /api/v1/cockpit/worktrees/cleanup`，对每个目标做安全校验（路径必须在托管根目录内、分支必须为受管分支、拒绝清理外部活跃进程占用项、未合入项需显式 `forceDirty: true`），清理结束后自动执行 `git worktree prune`。
- **桌面端两处自然融入（不新增侧栏「工作区」导航）**：
  - **Project 分组行右侧 `…` 菜单**：新增「清理本项目 Worktree 与遗留分支…」，在驾驶舱内弹出紧凑清理面板，默认勾选所有 `clean` / `merged` 项，一键批量清理；
  - **工厂「设置 → Worktrees」分页**（扩展 `SETTINGS_TABS`）：配置自动清理开关、全局上限数值（实时显示 `活跃数 / 上限`）、托管目录路径展示，以及跨项目四类存量/孤儿盘点与一键安全清理表。

### 验收标准

- [x] 盘点准确识别四类条目（含历史平铺目录、数据库已删的孤儿目录、历史 `agent-os/<uuid>` 分支）及对应合并状态与体积估算，且不阻塞驾驶舱主轮询。
- [x] 默认批量清理只清零改动与已合入项，绝不误删未合并分支、脏目录或外部终端占用目录；用户显式勾选并二次确认后可清理脏项。
- [x] 驾驶舱左侧图标栏与主会话列表未引入独立「工作区」导航，所有会话仍归属各自 Project；Project 菜单清理与「设置 → Worktrees」均正常可用。
- [x] 后端盘点/安全边界单测 + 桌面端 Project 清理弹窗与设置分页 DOM 测试全部绿灯。

**主要落点**：`src/task-center/local-worktrees.ts`、`http.ts`、`api-contract.ts`、`desktop/src/api.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/ui/lobby.ts`、`desktop/src/ui/app.ts`（新增 `desktop/src/ui/worktrees-settings.ts` 拆分设置页渲染）。

---

## WT-07：Local → Worktree 同项目快捷转出与三引擎真机验收（HITL）

**用户故事**：我在项目的 Local 会话里跟 Agent 讨论完方案，决定正式大改代码，直接点「转到独立 Worktree 继续」（可沿用同一个 Agent 或换人，可选把主仓库未提交改动一起带走），在同一 Project 下立刻开出隔离 Worktree 会话；并在真实 macOS 打包应用里把三家引擎全流程验通。

**前置依赖**：WT-01、WT-02、WT-03

### 实现范围（垂直贯穿）

- **同项目 Local → Worktree 转出**：
  - 扩展 `POST /api/v1/stages/:id/handoff` 与 `prepareSessionHandoff`：当来源为 `local` 且目标为 `workspaceMode: 'worktree'` 时，允许 `targetAgentId === currentAgentId`（放开同 Agent 限制）；支持 `includeLocalDirty`（勾选时把主仓库当前未提交改动一并冻结进转交快照带入新 Worktree；不勾选则基于干净 `HEAD` 创建）；新会话保持在同一 `projectId` 下，并可回跳原 Local 会话。
- **桌面端**：Local 会话头部与菜单提供「转到独立 Worktree 继续…」，弹窗可勾选「带入主仓库当前未提交改动」、选保留当前 Agent 或切换 Agent、填补充说明。
- **真机端到端 HITL 验收与文档同步**：
  - 在打包 macOS Tauri 应用中分别对 **Claude Code**、**Codex**、**`agy`** 实测完整闭环：
    1. 多项目 Local 会话默认启动 + 并发软提醒 + 同 Agent 转出到 Worktree；
    2. Worktree（Detached HEAD）修改代码 → 归档自动快照卸载 → 主仓库无新分支残留 → 历史与累计 Diff 正常查看；
    3. 已卸载态直接 Apply 回主仓库（含冲突拒绝路径）与创建分支（含未提交 WIP 提交）；
    4. 已卸载态点击「恢复工作区」/ 取消归档续接 → 验证三家引擎原路径复水后均成功接回原原生会话上下文；
    5. 验证 LRU 上限淘汰、锁定豁免、Project 菜单清理与「设置 → Worktrees」存量清理。
  - 同步更新 `CLAUDE.md` 模块地图、`desktop/PRODUCT.md` 能力说明，并在 `docs/acceptance/` 落盘实机验收证据。

### 验收标准

- [x] Local 会话可一键转出到同项目下的独立 Worktree，支持保持同一 Agent，带入/不带入未提交改动两种模式均表现准确。
- [ ] 真机打包应用中 Claude Code、Codex、`agy` 三引擎全部通过「卸载 → 原路径复水续接」实机核验，无 `cwd` 失联或会话丢失（自动化假 CLI 三引擎闭环已通过；真机打包 macOS Tauri 实测清单见 `docs/acceptance/2026-11-28-cockpit-worktree-governance.md`）。
- [x] 全量自动化测试与构建绿灯，`CLAUDE.md`、`desktop/PRODUCT.md` 与验收记录更新完备。

**主要落点**：`src/task-center/local-executor.ts`、`http.ts`、`api-contract.ts`、`desktop/src/ui/cockpit.ts`、`CLAUDE.md`、`desktop/PRODUCT.md`、新增 `docs/acceptance/2026-11-28-cockpit-worktree-governance.md`。
