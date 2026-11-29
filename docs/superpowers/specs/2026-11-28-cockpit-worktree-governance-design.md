# 偃师驾驶舱：多项目本机 Worktree 治理与生命周期设计方案

日期：2026-11-28

状态：需求与设计决策已通过 `/grill-me` 讨论定稿（Q1～Q13 全部收敛）；本文件为正式设计规格，配套实施切片见 [2026-11-28-cockpit-worktree-governance-slices.md](../../plans/2026-11-28-cockpit-worktree-governance-slices.md)。暂未修改业务代码。

---

## 1. 背景与问题陈述

偃师驾驶舱（`executor: local`）目前已接入本机 Claude Code、Codex 与 Antigravity（`agy`）三套 CLI，但工作区管理仍沿用单项目试用期策略，存在四项直接痛点：

1. **无条件 1:1 建 Worktree 与分支污染**：每次新建本机会话都在 `LocalStageExecutor.run` 无条件执行 `git worktree add -b agent-os/<uuid> ~/.agent-os/worktrees/<uuid>`。哪怕是纯讨论、调研、`/grill-me` 访谈或快速提问，也会在磁盘留下完整 checkout，并在主仓库留下 `agent-os/<uuid>` 本地分支。
2. **归档与验收都不释放 Worktree**：会话「归档」与「验收通过」仅改变数据库与控制目录状态，worktree 与分支永久遗留；目前只有「删除会话」提供清理 worktree 的勾选项，代价是连带销毁对话历史与介入统计。
3. **自动清理存在盲区，内部 Git 引用持续泄露**：`RetentionService` 只清理工厂模式的 `worktrees-v2/`，完全不扫描本机驾驶舱的 `~/.agent-os/worktrees/` 与主仓库分支；同时每轮快照写入的 `refs/agent-os/snapshots/*` 与转交写入的 `refs/agent-os/handoffs/*` 从未被回收，连删除会话时也会残留。
4. **多项目扩展后的摩擦放大**：后续驾驶舱将从单一固定项目扩展为接入本机大量项目（含未入库 `.env`、庞大 `node_modules`/构建产物，甚至非 Git 目录）。继续强制全量建 worktree 会在几十个项目仓库里散落大量孤儿目录与无意义分支，且平铺的 UUID 目录名无法分辨归属项目。

### 核心设计目标与原则

1. **以 Project 为中心，零概念割裂**：所有对话（无论跑在 Local 还是 Worktree）统一归属在各自 Project 下，不新增独立的「工作区」一级导航。
2. **默认轻量，按需隔离**：借鉴 Codex 桌面端治理思路并适配三引擎边界——日常单线/调研/非 Git 对话直接跑在 **Local（本地项目目录）**；并行开发或需强隔离改动时使用 **Detached HEAD 托管 Worktree**，不在主仓库预建垃圾分支。
3. **对话历史与磁盘目录彻底解耦（可脱水、可复水）**：Worktree 降级为可随时卸载的运行时目录；卸载前将未合入改动冻结到 Git 隐藏快照引用，保证卸载后**完整对话、历史 Diff、Apply 回本地、创建分支**全部可用，且重开时能按原路径无损复水接回原 CLI 会话。
4. **未合入代码零静默丢失**：零改动/已合入项目静默回收，未合入代码永远先存快照保护、绝不按天数自动删除；外部终端占用、运行中及用户锁定的 worktree 严格豁免淘汰。
5. **诚实面对三引擎 `cwd` 约束**：已通过隔离探针确认 Claude Code 按编码 `cwd` 定位会话、`agy` 锁定创建目录不可改写；因此不做中途原地搬移 `cwd`，改用同项目下的快照转出与改动 Apply 衔接。

---

## 2. 已确认的设计决策（Q1～Q13）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| Q1 | 根架构模型 | 采纳**适配三引擎的类 Codex 治理模型**：① 新建会话可选 `Local` 或 `Worktree`（非 Git 目录自动锁定 Local）；② Worktree 按项目分层存放在托管目录，默认 **Detached HEAD** 启动（不预建 `agent-os/<uuid>` 分支）；③ 归档/验收与数量上限自动回收，删前存快照；④ 中途不做强改 `cwd` 的原地迁移，改用同项目「快照转出到 Worktree」与「Apply / 创建分支」衔接。 |
| Q2 | 治理与收口边界 | 一并纳入：① 存量旧 worktree 与遗留 `agent-os/*` 分支盘点与一键清理；② 自动感知改动状态（零改动 / 已合入 / 有未提交改动 / 有未合并提交）；③ 轻量代码收口（创建分支 + 将改动应用回本地主仓库，遇冲突拒绝并引导终端合并）；**不做**内置冲突编辑器与远端 PR 发布流。 |
| Q3 | 卸载后的会话能力 | 采纳**层级 3（完整可读 + 原路径无损复水）**：卸载 worktree 后，完整对话与每轮/累计历史 Diff 保持可读，且取消归档/重开时自动在原确定性路径重建 worktree 并恢复未提交快照，无缝接回 Claude Code / Codex / `agy` 原生会话。 |
| Q4 | 新建会话默认模式 | **默认选中 `Local`**，并按项目记住用户上次选择的模式；非 Git 目录锁定为 `Local`。 |
| Q5 | Local 模式并发边界 | **软提醒、不硬锁**：允许同一项目同时运行多个 Local 会话（便于一边改代码一边只读提问），但新建/发送时若该项目已有运行中的 Local 会话，给出醒目提示推荐改用 Worktree；Local 改动视图注明基线口径（含期间同目录外部改动）。 |
| Q6 | 归档 / 验收卸载时机 | 归档或验收通过时（且未在外部终端占用），**立即静默存快照并卸载磁盘 worktree 目录**：零改动/已合入直接删目录；有未提交/未合并改动先写入内部快照引用再删目录；若用户已显式为该会话创建具名分支，则**保留该具名分支**只删目录。卸载后仍可直接 Apply、创建分支或恢复工作区。 |
| Q7 | 后台上限淘汰（LRU） | 启用**全局托管 Worktree 数量上限**（默认保留最近活跃 **15 个**，可在设置中调整或关闭），超限时按最近活跃时间淘汰最旧空闲 worktree（删前存快照、随时可复水）。严格豁免三类：① 运行中或有待处理工具审批；② 已交出外部终端（`elsewhere`）或检测到外部进程占用；③ 用户手动标记「固定 / 锁定不自动清理」的会话。 |
| Q8 | 忽略文件与项目钩子 | 明确约定**快照与复水仅覆盖 Git 跟踪文件及未忽略的新增文件**（`node_modules`、构建缓存、`.env` 等忽略文件随卸载丢弃）；在项目配置中预留可选的 `worktree.setupCommand`（创建/复水后运行）与 `worktree.cleanupCommand`（卸载前运行），未配置时不做任何隐式拷贝或软链。 |
| Q9 | Apply 回本地语义 | 采用**安全 Patch 应用到主仓库工作区（保持未提交状态）**，不自动改写主仓库提交历史或分支指针；应用前执行冲突预检，有冲突则零破坏拒绝并列出冲突文件，引导改用「创建分支」去终端合并。 |
| Q10 | 新建 Worktree 基线 | 默认从该项目主仓库**当前 `HEAD` 的干净提交**创建 Detached HEAD（新建时允许按需切选其他本地分支），默认不把主仓库当前的未提交脏改动静默带入新 Worktree。 |
| Q11 | `refs/agent-os/*` 分级清理 | ① `refs/agent-os/archived/<workItemId>`：仅未合入时写入，绝不按天数自动删除，直到已合入收口、手动丢弃快照或删除会话才清理（删除含未合入快照的会话时预检标红预警）；② `refs/agent-os/snapshots/<stageId>-a*/*`：删除会话时立即清理，已归档/验收会话的逐轮快照保留与日志一致的周期（默认 30 天）；③ `refs/agent-os/handoffs/*`：来源与下游会话均清理后自动回收。 |
| Q12 | 创建分支语义 | 默认预填可读分支名（如 `agent-os/<标题slug或短ID>`）且确认前可手改；worktree 在磁盘时直接 `git switch -c` 保留工作区未提交改动；若从已卸载且含未提交改动的归档快照建分支，自动将未提交改动封为一笔顶部 WIP 提交（如 `wip: snapshot from #<shortId>`）落在新分支顶部，不强制重建磁盘目录。 |
| Q13 | 界面融入与转出入口 | **不新增独立的「工作区」侧栏导航**：① Local / Worktree 会话统一留在各自 Project 下，用轻量图标/徽标区分状态，单会话操作在会话头部与右键菜单完成；② 每个 Project 行右侧菜单提供「清理本项目 Worktree 与遗留分支」；全局自动清理开关、上限数值与跨项目存量/孤儿清理收进**设置 → Worktrees**；③ Local 会话菜单提供同项目「转到独立 Worktree 继续」（复用 CK-09 并允许转给**同一个 Agent**，可选带入主仓库未提交改动）。 |

---

## 3. 用户故事

1. 作为同时维护十几个本地代码库的工程师，我希望新建会话默认跑在项目的本地目录（Local），以便调研、问答、`/grill-me` 和单线修改不会在各个仓库里产生多余的 worktree 与分支。
2. 作为需要处理非 Git 本地目录的用户，我希望驾驶舱自动识别非 Git 项目并锁定为 Local 模式，以便无需初始化 Git 也能正常开展会话。
3. 作为并行推进多个功能的工程师，我希望在新建会话时一键切换到「独立 Worktree」模式并可选基准分支（默认主仓库当前 `HEAD`），以便多个 Agent 同时改代码互不干扰。
4. 作为在 Local 模式下工作的用户，我希望在同项目已有运行中 Local 会话时收到温和提醒（但不被硬性阻断），以便既能防止无意踩踏文件，又能灵活开启旁路只读提问。
5. 作为使用 Local 会话聊到一半决定大改代码的工程师，我希望一键点击「转到独立 Worktree 继续」（可保持同一 Agent 或换 Agent，并可选带入主仓库未提交改动），以便在同一 Project 下无缝切入隔离开发。
6. 作为习惯在多个项目间来回切换的开发者，我希望每个 Worktree 默认以 Detached HEAD 启动、按项目归类存放在统一托管目录，以便主仓库的 `git branch` 列表永远保持干净。
7. 作为刚验收完或随手归档一个 Worktree 会话的用户，我希望系统立即自动保存快照并卸载磁盘目录，以便不再需要手动删除 worktree，也不用担心丢失还没合并的代码。
8. 作为点完「归档」后又想回看改动细节的工程师，我希望卸载 worktree 后依然能打开改动抽屉查看每一轮增量和累计 Diff。
9. 作为希望把 Worktree 改动合回主仓库的用户，我希望无论目录还在磁盘上还是已经卸载，都能一键「应用回本地」把改动安全叠加到主仓库工作区，有冲突时原样中止并告诉我冲突文件。
10. 作为希望保留提交历史或走终端合并/PR 的用户，我希望一键「创建分支」（支持修改默认可读分支名），即使 worktree 已卸载也能把未提交改动连同提交完整落到新分支上，且后续卸载目录时不会误删我显式创建的分支。
11. 作为偶发需要继续追问已归档 Worktree 会话的用户，我希望取消归档或点「恢复工作区」时，系统自动在原路径重建 worktree 并还原未提交文件，让我直接续接原来的 Claude Code / Codex / `agy` 会话上下文。
12. 作为经常忘记归档旧会话的用户，我希望系统按全局上限（默认保留最近 15 个）自动把最旧的空闲 worktree 存快照并卸载，同时绝不碰正在运行、待审批、在外部终端打开或我手动锁定的会话。
13. 作为维护复杂工程（需要 `.env` 或依赖安装）的工程师，我希望给项目配置可选的 `setupCommand` 与 `cleanupCommand`，以便 Worktree 创建和复水后自动就绪，而不必由核心黑盒拷贝忽略文件。
14. 作为已经用了一段时间旧版驾驶舱的用户，我希望能在项目菜单或「设置 → Worktrees」中一眼看清所有活跃 worktree、历史平铺旧目录、孤儿目录与遗留 `agent-os/*` 本地分支的状态与体积，并一键清理所有零改动或已合入项。
15. 作为执行「删除会话」的用户，我希望删除 Local 会话绝不触碰项目主目录，删除 Worktree 会话时连带清理内部 `refs/agent-os/*` 引用，并且若已卸载的归档快照中仍有未合入代码，删除弹窗会清晰警告以防误删。

---

## 4. 系统架构与核心状态机

### 4.1 整体架构与模块边界

为了避免继续膨胀超过 3000 行的本机执行器，并建立单一高内聚测试接缝，核心侧新增 **`LocalWorktreeManager`** 作为本机工作区治理的唯一真相操作层：

```mermaid
flowchart LR
    subgraph Desktop["偃师桌面端"]
        Nav["Project 会话树\nLocal / Worktree 徽标\n项目清理菜单"]
        Comp["新建 / 会话头部\n模式切换 · 基线选择\nApply · 建分支 · 恢复 · 锁定"]
        Set["设置 → Worktrees\n全局上限 · 自动清理\n跨项目存量/孤儿清理"]
    end

    subgraph Core["任务中心核心"]
        HTTP["管理 API\n会话创建/归档/验收/删除\nworktree 收口与清理路由"]
        Exec["LocalStageExecutor\n三引擎会话生命周期\n调用 Worktree 准备/复水"]
        WM["LocalWorktreeManager (新增)\n创建 · 状态识别 · 快照冻结\n卸载 · 复水 · Apply · 建分支\nLRU 淘汰 · Ref GC · 存量扫描"]
        Ret["RetentionService\n定时触发 LRU 淘汰\n与逐轮/转交 Ref 清理"]
        Store["TaskStore (SQLite v56)\nworkspace_mode · base_ref\nworktree_pinned"]
        HTTP --> Exec
        HTTP --> WM
        HTTP --> Store
        Exec --> WM
        Ret --> WM
        WM --> Store
    end

    subgraph Disk["本机文件系统与 Git"]
        Proj["各本地项目仓库\n主目录 (Local) + .git 对象库\nrefs/agent-os/{snapshots,archived,handoffs}/*"]
        WT["托管根目录\n~/.agent-os/worktrees/<projectId>/<workItemId>\n(兼容旧平铺 <workItemId>)"]
        WM <--> Proj
        WM <--> WT
    end

    Nav <--> HTTP
    Comp <--> HTTP
    Set <--> HTTP
```

### 4.2 Worktree 会话工作区状态机

仅 `workspaceMode === 'worktree'` 的会话进入下述工作区状态机；`workspaceMode === 'local'` 恒为 `local`（永不触发卸载、LRU 淘汰或目录删除）。

```mermaid
stateDiagram-v2
    [*] --> mounting: 创建 Worktree 会话
    mounting --> mounted: git worktree add --detach + setupCommand

    mounted --> mounted: 创建具名分支 (git switch -c)
    mounted --> mounted: Apply 回本地 (预检 + patch)
    mounted --> mounted: 锁定 / 解锁 (worktree_pinned)

    mounted --> unloading: 归档 / 验收 / 手动卸载 / LRU 超限淘汰
    state unloading {
        [*] --> inspect: 检测外部占用 & 改动状态
        inspect --> freeze: 有未提交或未合并改动 → 冻结 refs/agent-os/archived/<id>
        inspect --> skip_freeze: 零改动或已合入 → 不写归档快照
        freeze --> cleanup: 执行 cleanupCommand + 移除目录 (保留用户具名分支)
        skip_freeze --> cleanup
    }
    unloading --> unloaded: 目录已清理，历史 Diff / Apply / 建分支仍可用

    unloaded --> unloaded: 基于快照 Apply 回本地 / 创建分支 / 丢弃快照
    unloaded --> rehydrating: 取消归档续接 / 恢复工作区 / 在别处打开
    rehydrating --> mounted: 原路径重建 worktree + 还原未提交文件 + setupCommand

    mounted --> deleted: 删除会话 (清目录/未保护分支/全部 refs)
    unloaded --> deleted: 删除会话 (清归档快照与全部 refs)
    deleted --> [*]
```

---

## 5. 数据模型与存储契约

### 5.1 数据库迁移（SQLite v56）

当前核心数据库最高版本为 `v55`，新增迁移 **`v56`**，全部列向后兼容（旧工作项默认 `NULL` / `0`）：

```sql
ALTER TABLE work_items ADD COLUMN workspace_mode TEXT;
ALTER TABLE work_items ADD COLUMN workspace_base_ref TEXT;
ALTER TABLE work_items ADD COLUMN worktree_pinned INTEGER NOT NULL DEFAULT 0;
```

字段语义：
- `workspace_mode`：`'local' | 'worktree'`。`NULL` 在读取时对历史 `template === 'session'` 工作项回退为 `'worktree'`，保证存量会话行为完全不变。
- `workspace_base_ref`：创建 Worktree 会话时用户选定的起始分支/引用（如 `main`）；`NULL` 表示启动时取主仓库当前 `HEAD`。
- `worktree_pinned`：`0 | 1`，为 `1` 时豁免后台 LRU 自动淘汰（不影响用户主动归档/手动卸载）。

### 5.2 控制目录持久化扩展（`local.json`）

在最新尝试的 `local.json` 中扩展以下可选字段，使重启接回、只读视图与复水不依赖扫描磁盘目录：

```ts
export type SessionWorkspaceMode = 'local' | 'worktree';
export type WorktreeLifecycleState = 'mounted' | 'unloaded';
export type WorktreeUnloadReason = 'archive' | 'accept' | 'lru' | 'manual';

export interface LocalWorktreeMeta {
  workspaceMode: SessionWorkspaceMode;
  /** 本次会话使用的工作目录：local 模式下为 project.workspaceDir；worktree 模式下为确定性托管路径 */
  worktree: string;
  /** 是否为非 Git 目录（仅 local 模式可能为 true） */
  isGitRepo: boolean;
  /** Detached HEAD 模式下为空；仅当用户显式创建分支或存量旧会话时有值 */
  branch?: string;
  /** 用户显式创建（或保留）的具名分支名；卸载目录时绝不自动删除此分支 */
  userBranch?: string;
  /** 历史兼容标记：旧版自动建的 agent-os/<uuid> 分支（清理策略区别于 userBranch） */
  legacyAutoBranch?: boolean;
  /** 工作区基线提交 SHA（非 Git 目录为空） */
  base?: string;
  /** worktree 物理状态；local 模式省略 */
  worktreeState?: WorktreeLifecycleState;
  unloadedAt?: string;
  unloadReason?: WorktreeUnloadReason;
  /** 卸载时冻结的内部归档快照引用，如 refs/agent-os/archived/<workItemId> */
  archiveRef?: string;
  /** 冻结时的 HEAD 提交 SHA、工作树 Tree SHA、是否含未提交改动 */
  archiveHead?: string;
  archiveTree?: string;
  archiveDirty?: boolean;
  /** 最近一次成功 Apply 回主仓库的时间与目标 HEAD，用于状态感知提示 */
  appliedAt?: string;
  appliedToHead?: string;
  /** 最近一次 setup/cleanup 钩子报错信息（不静默吞错） */
  hookError?: string;
}
```

### 5.3 配置与持久化设置扩展

1. **项目级配置（`config.ts` 的 `ProjectSchema` 及设置覆写）**：
   ```ts
   worktree: z.object({
     /** 创建或复水 Worktree 后在 worktree 目录内执行的命令（超时默认 120s） */
     setupCommand: z.string().trim().min(1).max(2000).optional(),
     /** 卸载或删除 Worktree 前在 worktree 目录内执行的命令（超时默认 60s） */
     cleanupCommand: z.string().trim().min(1).max(2000).optional(),
   }).optional(),
   ```
2. **本机驾驶舱全局配置（`config.ts` 的 `local` 节 + 运行时设置覆写文件）**：
   ```ts
   worktreeAutoCleanup: z.boolean().default(true),
   /** 全局保留最近活跃托管 Worktree 上限；0 表示关闭上限淘汰 */
   worktreeMaxRetained: z.number().int().min(0).max(200).default(15),
   ```
   - 支持在「设置 → Worktrees」中实时修改并持久化到 `<dataDir>/cockpit-worktree-prefs.json`（权限 `0600`，原子写），无需重启核心即刻生效。
3. **Git 内部引用命名空间契约（主仓库 `.git` 内）**：
   - `refs/agent-os/snapshots/<stageId>-a<attempt>/{initial,round-N}`：每轮快照树对象锚点（既有）。
   - `refs/agent-os/archived/<workItemId>`：卸载冻结快照提交（新增；父提交为卸载时 `HEAD`，树对象为含未提交文件的完整 working tree；仅在有未提交改动或未合并提交时写入）。
   - `refs/agent-os/handoffs/<requestId>`：转交冻结快照提交（既有）。

---

## 6. 核心 Git 操作与治理规则细化

### 6.1 确定性目录路径与旧版兼容

- **新 Worktree 路径**：`<config.local.worktreeDir>/<projectId>/<workItemId>`（`<projectId>` 已受正则 `^[a-z0-9][a-z0-9-]*$` 约束，无路径穿越风险）。
- **存量兼容不变量**：
  - 既有活跃会话继续沿用其 `local.json` 记录的平铺路径 `<worktreeDir>/<workItemId>`，**绝不强行搬移目录**，确保已有 Claude Code / `agy` 原生会话可持续续接。
  - `assertWorktree` 放宽为：路径经 `realpath` 后位于 `worktreeDir` 内部即可（同时兼容一级 `<workItemId>` 与二级 `<projectId>/<workItemId>`），并在 Detached HEAD 模式下允许 `branch --show-current` 为空。

### 6.2 Worktree 创建与 Local 启动

- **Local 模式**：
  - 直接以 `project.workspaceDir` 作为 CLI `cwd`。
  - 启动前探测 `git -C <dir> rev-parse --is-inside-work-tree`：
    - 是 Git 仓库：记录 `isGitRepo: true`、`base = HEAD`，沿用临时 index 写出 `initialTree`（不改动用户真实 `.git/index` 与工作区），按轮/累计 Diff 照常可用。
    - 非 Git 目录：记录 `isGitRepo: false`，跳过快照与 Diff，文件只读浏览仍可用，UI 明确显示「非 Git 目录，无改动视图」。
- **Worktree 模式**：
  - 拒绝非 Git 项目创建 Worktree（返回 `400` 提示改用 Local）。
  - 解析基线：`workspaceBaseRef` 优先（校验在主仓库存在），否则取主仓库当前 `HEAD^{commit}`。
  - 执行 `git -C <source> worktree add --detach <worktreePath> <baseCommit>`（若来自带快照的转交，从快照提交创建并还原未提交树）。
  - 若项目配置了 `worktree.setupCommand`，在新建的 `worktreePath` 内执行（注入环境变量 `AGENT_OS_WORKTREE`、`AGENT_OS_PROJECT_DIR`、`AGENT_OS_WORK_ITEM_ID`）。执行失败时将清晰错误写入 `hookError` 并返回/展示，不静默忽略。

### 6.3 改动状态自动识别（Worktree 与归档快照统一口径）

定义统一的改动状态对象 `WorktreeChangeStatus`，无论目录在磁盘上还是已卸载为快照均可计算：

| 状态分类 | 判定规则 | 界面标签 |
|---|---|---|
| `clean` | 无未提交改动（忽略 `.gitignore`）且 `HEAD` 与 `base` 一致（或无新提交） | 零改动 |
| `merged` | 无未提交改动，且所有新提交已可达主仓库当前 `HEAD` 或项目主分支（或最新改动已成功 Apply 且无新变化） | 已合入 |
| `dirty` | 存在未提交改动（含未跟踪非忽略文件），可同时伴随未合并提交 | 有未提交改动（N 个文件） |
| `unmerged` | 工作区干净，但存在尚未合入主仓库 `HEAD`/主分支的提交 | 有 M 个未合并提交 |

### 6.4 卸载（脱水）与原路径复水算法

**卸载（`unloadWorktree`）**——由归档、验收、手动卸载或 LRU 淘汰统一调用（在阶段独占锁 `runExclusiveSessionAction` 下执行）：

1. **安全前置检查**：
   - 若为 `local` 模式：直接返回 no-op。
   - 若目录已卸载：幂等返回成功。
   - 检测驾驶舱进程或外部终端占用（`elsewhere` / `hasExternalProcess`）：
     - 归档/验收/LRU 自动触发遇到外部占用 → **跳过卸载并保留目录**，给出清晰状态提示，绝不强删外部终端正在用的目录；
     - 手动卸载遇到外部占用 → 返回 `409` 拒绝并提示先关闭外部终端。
2. **计算改动状态与快照冻结**：
   - 若为 `dirty` 或 `unmerged`：
     - 使用临时 index 写出完整工作树 `tree`（含未跟踪非忽略文件，不含被忽略文件）；
     - 执行 `git commit-tree <tree> -p <head>` 生成冻结提交对象（commit message 仅记机器元数据：`workItemId`、`head`、`dirty` 标志，不写用户隐私正文）；
     - 原子更新 `refs/agent-os/archived/<workItemId>` 指向该冻结提交；
     - 在 `local.json` 写入 `archiveRef`、`archiveHead`、`archiveTree`、`archiveDirty`。
   - 若为 `clean` 或 `merged`：
     - 不写 `archiveRef`（若此前存在旧 `archiveRef` 一并删除）。
3. **执行清理钩子并移除目录**：
   - 若配置了 `worktree.cleanupCommand` 且目录存在，先在目录内执行（失败记入 `hookError`，不阻断磁盘清理或可按手动/自动策略提示）。
   - 执行 `git -C <source> worktree remove --force <worktreePath>`（失败回退 `rmSync` + `git worktree prune`）。
   - **分支保留规则**：
     - 若存在用户显式创建的 `userBranch`：**保留该分支**（用户可能还要 push/PR）。
     - 若仅是旧版自动创建的 `legacyAutoBranch`（`agent-os/<uuid>`）且状态为 `clean` 或 `merged`：**一并删除该旧分支**；若仍有未合并提交且未转存或用户需可见，按冻结快照保留并清理冗余自动分支（已通过 `archiveRef` 保护代码不丢）。
4. **回写 `local.json`**：标记 `worktreeState = 'unloaded'`、`unloadedAt`、`unloadReason`。

**原路径无损复水（`rehydrateWorktree`）**——由手动「恢复工作区」、取消归档后点击「接着这次会话」、发唤醒消息或「在别处打开」自动触发：

1. 读取 `local.json`，目标路径固定为原 `record.worktree`（确保三引擎原生 `cwd` 绑定 100% 匹配）。
2. 确定检出目标：
   - 若 `record.userBranch` 仍在主仓库存在：`git worktree add <worktreePath> <userBranch>`；
   - 否则若存在 `record.archiveHead` 且对象仍在 `.git`：`git worktree add --detach <worktreePath> <archiveHead>`；
   - 否则回退到 `record.base`（零改动归档的会话）：`git worktree add --detach <worktreePath> <base>`。
3. **还原未提交工作区改动**：
   - 若 `record.archiveDirty && record.archiveTree`：在新建的 `worktreePath` 内，使用临时 index 执行 `git read-tree <archiveTree>` + `git checkout-index -a -f`（同步清理 `archiveHead` 中有而 `archiveTree` 中已删除的文件），同时保持真实 `.git/index` 对齐 `HEAD`，使 `git status` 与卸载前完全一致。
4. 若项目配置了 `worktree.setupCommand`，执行钩子。
5. 回写 `local.json`：`worktreeState = 'mounted'`，清除 `unloadedAt` / `unloadReason`。

### 6.5 主仓库直读 Diff（卸载后不失效）

改造 `LocalStageExecutor.diff()`：
- 只要 `record.isGitRepo !== false`，**不再要求 `existsSync(record.worktree)`**：
  - 浏览历史单轮 Diff（`round !== undefined`）：直接以 `existsSync(record.worktree) ? record.worktree : project.workspaceDir` 为 `-C` 仓库目录执行 `git diff <base> <roundTree>`。
  - 浏览累计总 Diff（`round === undefined`）：
    - 若 worktree 在磁盘上：实时 `captureTree` 计算（与现有一致）；
    - 若 worktree 已卸载：以 `record.archiveTree ?? lastRoundSnapshot.tree ?? record.base` 对 `record.base` 在 `project.workspaceDir` 上计算完整只读 Diff（并标注「来自归档快照」）。
- 文件只读预览（`GET /api/v1/stages/:id/files`）：
  - worktree 在磁盘上时照常读工作区文件；
  - worktree 已卸载时，对文本文件与图片可回退用 `git -C <project.workspaceDir> show <snapshotTree>:<relPath>` 只读返回，保持对话里的文件/图片引用链接依然可点开查看。

### 6.6 轻量收口：Apply 回本地与创建分支

1. **应用回本地（`applyToLocal`）**：
   - 适用对象：`workspaceMode === 'worktree'`（无论 `mounted` 还是 `unloaded`）。
   - 取变动范围：`base = record.base`，`targetTree = mounted ? captureTree(worktree).tree : (record.archiveTree ?? record.archiveHead)`。
   - 若 `base === targetTree`（无差异）：返回 `{ applied: false, reason: '当前没有可应用的改动' }`。
   - **安全预检（零破坏保证）**：
     - 从主仓库生成完整 patch（`git diff --binary <base> <targetTree>`）；
     - 在主仓库执行 `git -C <source> apply --check --3way`（或先 `--check`，不修改工作区与 index）；
     - 若预检失败：解析冲突文件列表，返回 `409 { conflict: true, files: [...], message: '与主仓库当前改动存在冲突，未改动主仓库；建议先「创建分支」后在终端合并' }`。
   - **应用**：预检通过后执行 `git -C <source> apply --3way`（落到主仓库工作区，不自动 commit）；在 `local.json` 记录 `appliedAt` 与主仓库当前 `HEAD`。
2. **创建分支（`createBranch`）**：
   - 输入：`branchName`（前端默认预填可读 slug，如 `agent-os/<slug-or-shortId>`，用户可编辑），校验符合 `git check-ref-format --branch` 且未重名。
   - 若 worktree 在磁盘上（`mounted`）：执行 `git -C <worktreePath> switch -c <branchName>`，未提交改动自然保留在工作区；在 `local.json` 记录 `branch = branchName`、`userBranch = branchName`、`legacyAutoBranch = false`。
   - 若 worktree 已卸载（`unloaded`）：
     - 若无未提交改动（`!archiveDirty`）：直接 `git -C <source> branch <branchName> <archiveHead ?? base>`；
     - 若含未提交改动（`archiveDirty && archiveTree`）：基于 `archiveHead` 与 `archiveTree` 生成一笔清晰的顶部提交 `wip: snapshot from #<shortId>`，再执行 `git -C <source> branch <branchName> <wipCommit>`；
     - 在 `local.json` 记录 `branch = branchName`、`userBranch = branchName`。

### 6.7 后台 LRU 自动淘汰、Ref 分级清理与存量盘点

1. **全局 LRU 淘汰（挂载进 `RetentionService.sweep()`，并支持配置保存后即时触发）**：
   - 当 `worktreeAutoCleanup === true` 且 `worktreeMaxRetained > 0` 时：
   - 收集全部项目中处于 `mounted` 状态的托管 worktree；
   - 按 `stage.updatedAt`（最近活跃时间）倒序排列；
   - 超出 `worktreeMaxRetained` 的较旧条目，逐个检查豁免条件：
     - 跳过 `stage.status === 'claimed'` 或存在待处理审批的会话；
     - 跳过 `elsewhere` 或检测到外部进程占用的会话；
     - 跳过 `workItem.worktreePinned === true` 的会话；
   - 对未豁免的超限条目调用 `unloadWorktree(..., reason: 'lru')` 直到总数降至上限以下（或无可淘汰项）。
2. **`refs/agent-os/*` 分级清理**：
   - **删除会话 (`cleanupSession`)**：
     - 删除 `refs/agent-os/archived/<workItemId>`；
     - 删除该阶段全部尝试的 `refs/agent-os/snapshots/<stageId>-a*/*`；
     - 仅当 `workspaceMode === 'worktree'` 且勾选清理时才删 worktree 目录与分支（Local 模式硬禁止删 `project.workspaceDir`）。
   - **周期清理（`RetentionService.sweep()`）**：
     - 对已归档或已结束超过 `retention.logDays`（默认 30 天）的会话，清理其逐轮中间引用 `refs/agent-os/snapshots/<stageId>-a*/*`（**绝不清理未合入的 `refs/agent-os/archived/<workItemId>`**）；
     - 对 `refs/agent-os/handoffs/<requestId>`：当来源会话与所有下游引用会话均已删除或结束超过保留期时清理；
     - 对 `refs/agent-os/archived/<workItemId>`：当用户显式点「丢弃快照」或删除会话，或系统确认已合并/应用且已验收归档收口时清理。
3. **存量与孤儿盘点（`inventoryWorktrees`）**：
   - 支持按单项目（`projectId`）或跨全部已接入项目扫描，返回四类条目（含磁盘体积估算、改动状态、是否受保护）：
     1. **活跃托管 Worktree**：关联到现存会话的新分层目录；
     2. **历史平铺 Worktree**：旧版 `~/.agent-os/worktrees/<uuid>`（无论原会话是否存在）；
     3. **孤儿 Worktree**：磁盘存在或 `git worktree list` 中登记、但数据库已无对应会话（或会话已删除）的目录；
     4. **遗留本地分支**：主仓库中历史 `agent-os/<uuid>` 本地分支（标注「零改动 / 已合并 / 有未合并提交」）。
   - 一键批量安全清理默认仅勾选 `clean` / `merged` 且无外部进程占用的项；含未提交或未合并改动的条目默认不勾选并标红警告，须用户显式勾选确认。

---

## 7. HTTP API 契约变更

在现有管理 API 基础上新增与扩展以下接口（所有变更操作遵循 `runExclusiveSessionAction` 阶段独占锁，避免与运行中会话并发踩踏）：

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/v1/work-items` | `POST` | 扩展请求体：`workspaceMode?: 'local' \| 'worktree'`（`session` 模板缺省 `'local'`）、`workspaceBaseRef?: string`；校验非 Git 项目拒绝 `'worktree'`。 |
| `/api/v1/cockpit` | `GET` | `projects[]` 补充 `isGitRepo`、`currentBranch`、`headSha`、`branches[]`、`activeLocalCount`、`worktreeCount`、`legacyCleanupCount`；每个 `session` 补充 `workspace` 摘要（`mode`、`state`、`branch`、`userBranch`、`pinned`、`changeStatus`、`appliedAt`、`unloadedAt`、`unloadReason`、`hookError`）。 |
| `/api/v1/cockpit/sessions/:id/archive` | `POST` | 归档 `archived: true` 时，Worktree 会话同步触发 `unloadWorktree(reason: 'archive')`；响应补充 `worktreeUnloaded` 与 `snapshotSaved`。 |
| `/api/v1/stages/:id/accept` | `POST` | 验收通过后，Worktree 会话同步触发 `unloadWorktree(reason: 'accept')`（无外部占用时）。 |
| `/api/v1/cockpit/sessions/:id/worktree/unload` | `POST` | 手动卸载单个会话的 worktree（存快照清目录）。 |
| `/api/v1/cockpit/sessions/:id/worktree/rehydrate` | `POST` | 手动按原路径复水 worktree（含还原未提交文件与执行 `setupCommand`）。 |
| `/api/v1/cockpit/sessions/:id/worktree/pin` | `POST` | 请求体 `{ pinned: boolean }`，切换「锁定不自动清理」标记。 |
| `/api/v1/cockpit/sessions/:id/worktree/apply` | `POST` | 安全预检并将改动以 Patch 方式应用到主仓库工作区；有冲突返回 `409 { conflict: true, files }`。 |
| `/api/v1/cockpit/sessions/:id/worktree/branch` | `POST` | 请求体 `{ name: string }`，在当前 worktree 或归档快照上创建具名分支。 |
| `/api/v1/cockpit/sessions/:id/worktree/discard-snapshot` | `POST` | 手动丢弃已卸载会话的未合入归档快照 `refs/agent-os/archived/<id>`（需二次确认）。 |
| `/api/v1/stages/:id/handoff` | `POST` | 扩展可选参数 `workspaceMode?: 'worktree'`、`includeLocalDirty?: boolean`、`allowSameAgent?: boolean`；支持 Local 会话同 Agent 转出到独立 Worktree。 |
| `/api/v1/cockpit/sessions/:id/delete-preview` | `GET` | 扩展返回：`workspaceMode`、`archivedSnapshot?: { ref, dirty, unmergedCommits, hasChanges }`；Local 模式不返回可删 worktree；含未合入归档快照时标红提示。 |
| `/api/v1/cockpit/worktrees` | `GET` | 查询参数 `projectId?: string`；返回托管配置（`autoCleanup`、`maxRetained`、`worktreeDir`、`activeCount`）与四类盘点清单（活跃 / 历史平铺 / 孤儿 / 遗留分支）。 |
| `/api/v1/cockpit/worktrees/settings` | `PATCH` | 更新全局 `autoCleanup` 与 `maxRetained`，立即持久化并按需触发一次 LRU 检查。 |
| `/api/v1/cockpit/worktrees/cleanup` | `POST` | 请求体 `{ targets: Array<{ kind, projectId, path?, branch?, workItemId? }>, forceDirty?: boolean }`，批量安全清理勾选的存量 worktree、孤儿目录与遗留 `agent-os/*` 分支。 |

---

## 8. 驾驶舱桌面端界面与交互设计

严格遵循 [desktop/DESIGN.md](../../../desktop/DESIGN.md) 视觉规范与「以 Project 为中心」原则：

### 8.1 侧栏 Project 树（零新导航）

- **不新增「工作区」一级侧栏入口**；所有会话继续按 Project 折叠展示在左侧列表中。
- 每个会话行保持简洁，Worktree 会话仅在副标/微图标上轻提示（例如分支/分离图标、已锁定时显示小锁图标、已归档区卸载项悬停提示「已释放磁盘，随时可恢复」）。
- 每个 Project 分组行右侧（悬停显现）增加轻量的 `…` 菜单：
  - 「在此项目新建会话」
  - 「清理本项目 Worktree 与遗留分支…」（当该项目存在可安全清理的旧项时带轻量计数提示）→ 打开紧凑的项目清理弹窗/抽屉，直接勾选一键清理，不跳离驾驶舱。

### 8.2 新建会话发送区

- 在模型 / 权限控制条旁新增紧凑分段切换：**`本地` | `Worktree`**（默认 `本地`，按当前项目记忆上次选择；非 Git 项目灰显 `Worktree` 并提示「非 Git 目录仅支持本地模式」）。
- 选中 **`Worktree`** 时，旁边出现紧凑基线选择胶囊（默认显示 `基于当前 HEAD (<branch或短SHA>)`，点击可切选其他本地分支）。
- 选中 **`本地`** 且检测到该项目已有运行中 Local 会话时，在输入框上方展示一条克制的淡提示条：「该项目有 N 个运行中的本地会话，为避免文件改动冲突建议改用 Worktree」并附一键切 `Worktree` 按钮（不阻断直接发送）。

### 8.3 会话头部与菜单

- **Local 会话**：
  - 头部显示 `本地 · <当前分支或非Git>`，菜单提供 **「转到独立 Worktree 继续…」**（弹窗可选择保持当前 Agent 或换 Agent、是否带入主仓库当前未提交改动、输入可选说明）。
- **Worktree 会话（磁盘挂载中）**：
  - 头部显示 `Worktree · <具名分支 或 分离 HEAD>` + 改动状态微标签 + 快捷操作：**「应用回本地」**、**「创建分支」**、改动抽屉入口；
  - 更多/右键菜单提供：**「锁定（不自动清理）」**、**「立即卸载释放磁盘」**。
- **Worktree 会话（已卸载 / 已归档 / 已验收）**：
  - 顶部横幅轻提示：「工作区目录已释放（改动已安全保存在快照中）」；
  - 直接在头部保留操作按钮：**「应用回本地」**、**「创建分支」**、**「查看改动」**、**「恢复工作区」**（点击后原路径复水）；
  - 若在取消归档后直接发消息或点「接着这次会话」，自动透明完成复水再恢复 CLI 会话，无需额外步骤。

### 8.4 设置 → Worktrees（全局治理页）

在工厂「设置」分页（`SETTINGS_TABS`）中新增 **`Worktrees`** 分页（不占用驾驶舱左侧主导航），分两区：
1. **自动回收策略**：托管根目录路径展示（只读，含「在 Finder 中显示」）、自动清理开关、全局保留上限输入框（默认 `15`，提示当前 `活跃数 / 上限`）。
2. **跨项目存量与遗留盘点表**：按项目分组列出活跃托管 worktree、历史平铺 `~/.agent-os/worktrees/<uuid>`、孤儿目录与历史 `agent-os/*` 本地分支，展示磁盘占用、状态与「清理全部零改动/已合入项」一键按钮。

---

## 9. 测试策略与主要接缝

### 9.1 测试接缝选择

以 **`LocalWorktreeManager`** 作为单一核心业务接缝（配合真实临时本地 Git 仓库，不 mock `git` 命令，直接验证真实 Git 对象图、工作树与分支状态），外加三层端到端契约测试：

1. **核心 Git 行为测试（直接驱动 `LocalWorktreeManager` + 真实临时 Git 仓库）**：
   - 验证：Local（Git / 非 Git）与 Worktree（Detached HEAD、自定义 baseRef、项目分层路径、旧平铺路径兼容）创建；
   - 验证：零改动 / 已合入 / 未提交 / 未合并四态准确判定；
   - 验证：卸载冻结 → 删除目录后主仓库直读历史每轮与累计 Diff → 原路径复水（精确还原修改、新增、删除文件与真实 `.git/index` 对齐 `HEAD`，忽略文件不进入快照）；
   - 验证：Apply 回本地（无冲突成功叠加到脏/净主仓库工作区；有冲突零破坏拒绝并返回冲突文件清单）；
   - 验证：创建分支（挂载中 `switch -c`、已卸载含未提交改动自动封 WIP 提交、卸载时保留用户具名分支）；
   - 验证：LRU 超限淘汰顺序及三类豁免（运行中、外部占用、`worktreePinned`）；
   - 验证：`refs/agent-os/{archived,snapshots,handoffs}/*` 分级清理与 `setupCommand`/`cleanupCommand` 钩子执行及报错透出；
   - 验证：存量平铺目录、孤儿目录、历史 `agent-os/*` 分支盘点与安全清理。
2. **执行器与 HTTP 集成测试**（参考既有 [cockpit-session-archive-delete.test.mjs](../../../tests/cockpit-session-archive-delete.test.mjs)、[cockpit-diffs.test.mjs](../../../tests/cockpit-diffs.test.mjs)、[cockpit-handoff.test.mjs](../../../tests/cockpit-handoff.test.mjs)）：
   - 验证归档/验收原子卸载、取消归档自动复水接回假 CLI（覆盖 Claude / Codex / `agy`）、Local 同 Agent 转出 Worktree、`delete-preview` 未合入快照警告、Local 删除永不触碰主目录。
3. **桌面端纯函数与 DOM 交互测试**（参考既有 [desktop-cockpit-dom.test.mjs](../../../tests/desktop-cockpit-dom.test.mjs)、[desktop-cockpit-diff-dom.test.mjs](../../../tests/desktop-cockpit-diff-dom.test.mjs)）：
   - 验证新建表单模式切换与按项目记忆、Local 并发软提醒、已卸载会话头部的 Apply/建分支/恢复按钮、Project 菜单清理弹窗与设置 → Worktrees 分页。
4. **真机三引擎 HITL 验收**：
   - 在打包 macOS Tauri 应用中，分别用真实 Claude Code、Codex、`agy` 验证「Worktree 产出代码 → 归档卸载 → 看历史 Diff → 原路径复水续接同一原生会话」无 `cwd` 失联。

---

## 10. 明确不在本期范围（Out of Scope）

1. 内置可视化三方 Git 合并冲突编辑器与逐行代码评论。
2. 驾驶舱内直接推送远端、创建/合并 GitHub/GitLab PR 与触发发布流（归属工厂模式）。
3. 将同一个已运行的 Claude Code / `agy` 原生 CLI 进程中途原地搬移到另一个 `cwd` 目录。
4. 工厂模式（Docker Worker / 远端机器）的 `worktrees-v2/` 架构改造（维持现有逻辑不变）。
5. 自动跨项目智能复制或软链 `.env` / `node_modules`（明确交由可选的 `worktree.setupCommand` 配置）。

---

## 11. 风险与缓解

| 风险 | 缓解措施 |
|---|---|
| 卸载后复水遇上外部用户手动修改/删除了主仓库的 `userBranch` | 复水按 `userBranch → archiveHead → base` 逐级降级，并在 UI 清晰提示实际恢复基线。 |
| `setupCommand` 耗时过长或失败卡死新建/复水 | 命令带硬超时（默认 120s）与进程组终止；失败不隐藏错误，允许用户修好配置后重试或跳过。 |
| 归档卸载瞬间有外部终端刚打开该 worktree | 复用现有 `hasExternalProcess` + `lsof`（agy DB）检测，在阶段独占锁内二次核对；检测到占用则跳过卸载并提示。 |
| 大仓库多项目盘点 `du` 统计体积拖慢主线程 | 目录体积计算异步限并发执行，不阻塞 `GET /api/v1/cockpit` 主轮询；盘点接口按需触发。 |
| 误删含未合入代码的归档快照 | `archived` ref 永不按 TTL 自动删；`delete-preview` 与清理弹窗对含未合入快照的会话显式标红且默认不勾选强制清理。 |
