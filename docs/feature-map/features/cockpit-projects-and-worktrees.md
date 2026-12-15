---
id: cockpit-projects-and-worktrees
title: 本地多项目管理、Worktree 治理与按轮快照 Diff
status: active
group: cockpit
summary: 本地文件夹热增删排序、Local/Worktree 双模式隔离、按轮完整树快照、卸载冻结/无损复水/应用回本地与安全清理
keywords: [project, local-project, worktree, snapshot, diff, unload, rehydrate, apply, branch, pin, cleanup, hook]
owns:
  - src/task-center/local-worktrees.ts
  - src/task-center/project-registry.ts
  - src/task-center/project-inspection.ts
  - src/task-center/fs-snapshot.ts
  - docker/worker/local-snapshots.cjs
  - desktop/src/ui/worktrees-settings.ts
  - desktop/src/ui/project-inspection.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - /api/v1/cockpit/projects
      - /api/v1/cockpit/projects/inspect
      - /api/v1/cockpit/projects/order
      - /api/v1/cockpit/worktrees
      - /api/v1/cockpit/worktrees/cleanup
      - /api/v1/cockpit/worktrees/settings
  - file: src/task-center/local-executor.ts
    anchors:
      - inspectProjectGit
      - captureWorktreeTree
      - diffWorktreeTrees
      - validateBaseRef
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-worktree-unloaded-banner
      - data-worktree-change
      - data-worktree-hook-error
  - file: src/task-center/db.ts
    anchors:
      - worktree_pinned
tests:
  - tests/cockpit-worktrees.test.mjs
  - tests/cockpit-diffs.test.mjs
  - tests/cockpit-local-projects-registry.test.mjs
  - tests/cockpit-local-projects-http.test.mjs
  - tests/cockpit-local-projects-boundary.test.mjs
  - tests/cockpit-multi-project.test.mjs
  - tests/cockpit-multi-project-http.test.mjs
  - tests/fs-snapshot.test.mjs
  - tests/desktop-cockpit-local-projects-dom.test.mjs
  - tests/desktop-cockpit-diff-dom.test.mjs
probes:
  - scripts/probes/cockpit/claude-snapshot-boundary.mjs
specs:
  - docs/superpowers/specs/2026-11-28-cockpit-worktree-governance-design.md
  - docs/superpowers/specs/2026-11-30-cockpit-local-projects-design.md
---

# 本地多项目管理、Worktree 治理与按轮快照 Diff

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 本地优先多项目热管理：添加本地文件夹（含非 Git 目录）、实时预览、自定义重命名、拖拽/`⌥⇧↑/↓` 排序、失联目录重新定位、安全移除（先 `dryRun` 预检，绝不删磁盘文件）。
  - Local / Worktree 双模式：新建默认 `local` 并按项目记住选择；Worktree 按 `<worktreeDir>/<projectId>/<workItemId>` 以 Detached HEAD 启动（可选 `workspaceBaseRef`）。
  - 按轮快照与只读 Diff：`docker/worker/local-snapshots.cjs` 在每轮结束行前保存临时 index 完整 tree 至 `refs/agent-os/snapshots/<尝试>/*`，支持累计与逐轮增量 Diff。
  - Worktree 生命周期治理：卸载自动冻结未提交改动至 `refs/agent-os/archived/<workItemId>`、卸载态直接从主仓库 `.git` 只读看 Diff/文件/图片、无损复水、零破坏冲突预检「应用回本地」、建分支（含 WIP 封装）、全局 LRU 保留策略、项目级 `setupCommand`/`cleanupCommand` 钩子与存量安全清理。
- **明确不管（Non-goals）**：
  - 文件树浏览与在线编辑归 [cockpit-workbench-and-inputs.md](./cockpit-workbench-and-inputs.md)。
  - Local → Worktree 转出与跨 Agent 快照转交归 [cockpit-handoff-and-collaboration.md](./cockpit-handoff-and-collaboration.md)。
  - 工厂 Docker 容器裸镜像 `core-repos/` 归 [deprecated-factory-and-coordination.md](./deprecated-factory-and-coordination.md)。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **绝不触碰非 Git 用户目录**：非 Git 文件夹自动锁定 `local` 模式，快照优雅降级为 `{ version: 1, nonGit: true, rounds: [] }`，移除项目或删除会话绝不删除用户工作目录。
2. **零分支污染**：新建 Worktree 一律 `git worktree add --detach`，禁止自动创建 `agent-os/<uuid>` 本地分支；向下兼容历史平铺目录与旧分支清理。
3. **未合入归档快照不可按天数自动销毁**：`RetentionService.sweep()` 的跨项目 LRU 卸载豁免运行中/待审批/外部终端占用与已锁定会话，且**绝不按天数自动删除** `refs/agent-os/archived/*`。
4. **冲突预检零副作用**：`worktree/apply` 必须先经 `--check` 与对象库 `git merge-tree --write-tree` 预检，有冲突返回 `409 { conflict: true, files }`，严禁改坏主仓库工作区或 `.git/index`。
5. **零隐式环境复制**：未配置 `project.worktree.setupCommand` 时不做任何隐式 `.env` 复制；钩子在独立进程组运行并超时强杀，错误写 `local.json.hookError`。
6. **防误删资产**：`docker/worker/local-snapshots.cjs` 是本机驾驶舱强依赖运行时，移除工厂 Docker 时不可误删。

## 3. 端到端代码导航（Code Map）

- **桌面 UI**：
  - `desktop/src/ui/cockpit.ts`（左侧项目分组、`⇧⌘O` 添加项目、项目 `⋯` 菜单、卸载横幅 `data-worktree-unloaded-banner`、四态改动角标 `data-worktree-change`、钩子报错 `data-worktree-hook-error`）。
  - `desktop/src/ui/worktrees-settings.ts`（存量盘点、全局上限与安全清理弹窗/设置页）、`desktop/src/ui/project-inspection.ts`（项目巡检）。
- **API 契约与 HTTP 路由**：
  - `src/task-center/http.ts`：`/api/v1/cockpit/projects`、`/projects/inspect`、`/projects/order`、`PATCH/DELETE /cockpit/projects/:id`、`/cockpit/worktrees`、`/worktrees/cleanup`、`/worktrees/settings`、`/cockpit/sessions/:id/worktree/{unload,rehydrate,apply,branch,pin,discard-snapshot}`。
- **核心治理层**：
  - `src/task-center/local-worktrees.ts`（`LocalWorktreeManager`、`inventoryWorktrees`、`cleanupWorktrees`）、`src/task-center/project-registry.ts`（热增删改排序）、`src/task-center/fs-snapshot.ts`、`src/task-center/project-inspection.ts`。
  - `docker/worker/local-snapshots.cjs`（由 `agent-os-relay --local` 加载）。
  - `src/task-center/local-executor.ts`（`inspectProjectGit`、`captureWorktreeTree`、`diffWorktreeTrees`、`validateBaseRef`）。
- **持久化 / Git Refs**：
  - SQLite `work_items`（`workspace_mode` / `workspace_base_ref` / `worktree_pinned`）；`<dataDir>/cockpit-worktree-prefs.json`；主仓库 Git refs：`refs/agent-os/snapshots/*`、`refs/agent-os/archived/*`。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：启动本机核心与桌面端（本机目录选择需同机 Tauri 应用；浏览器/远端核心走路径输入框 + `/projects/inspect` 预览）。
- **用户视角入口**：
  - 左栏 `Projects` 旁 `+` 或 `⇧⌘O` 添加本地项目；项目行 `⋯` 菜单可重定位、在 Finder/终端打开、改名、配置 Worktree 钩子、清理 Worktree 或移除项目。
  - 新建会话切换 `本地 | Worktree`；Worktree 会话顶部状态栏操作卸载/复水/应用回本地/建分支/锁定。
  - 工厂/设置 → 「Worktrees」查看跨项目存量体积与四类条目清理。
- **关键观察点**：确认 `GET /api/v1/cockpit/worktrees` 返回四态盘点；卸载后会话顶部出现 `data-worktree-unloaded-banner` 且右侧工作台仍可查看历史 Diff。

## 5. 如何驱动与验证（How to Drive & Verify）

- **Worktree 与 Diff 核心单测**：
  ```bash
  npx tsx --test tests/cockpit-worktrees.test.mjs tests/cockpit-diffs.test.mjs tests/fs-snapshot.test.mjs
  ```
- **本地多项目与边界单测**：
  ```bash
  npx tsx --test tests/cockpit-local-projects-registry.test.mjs tests/cockpit-local-projects-http.test.mjs tests/cockpit-local-projects-boundary.test.mjs tests/cockpit-multi-project.test.mjs tests/cockpit-multi-project-http.test.mjs
  ```
- **桌面 DOM 单测**：
  ```bash
  npx tsx --test tests/desktop-cockpit-local-projects-dom.test.mjs tests/desktop-cockpit-diff-dom.test.mjs
  ```
- **真实 CLI 快照边界探针**：
  ```bash
  pnpm build && node scripts/probes/cockpit/claude-snapshot-boundary.mjs
  ```

## 6. 活坑记录（Gotchas）

- **「本轮改动」混入前几轮或漏掉强制暂存的 ignored 文件** → 比较起点若依赖核心异步读日志 offset 会错位，临时 index 也会漏掉被 `git add -f` 的 ignored 新文件 → 必须由独立 `relay` 在每轮完成行前保存 tree，按相邻 tree 比较，并将真实 `.git/index` 中跟踪清单补入临时 index（`tests/cockpit-diffs.test.mjs`）。
- **卸载态复水破坏真实 `.git/index`** → 直接在真实 index 上 `read-tree` 会把未提交改动错放进暂存区 → 复水必须经临时 index `read-tree -m -u` 精确还原工作区，保持真实 `.git/index` 对齐 `HEAD`（`tests/cockpit-worktrees.test.mjs`）。
- **移除项目误阻断或误删文件** → 未结束会话或外部终端占用必须被 `dryRun` 预检阻断，有未合入 Worktree 时只允许「冻结快照释放」或「保留目录」，绝不碰项目原始目录（`tests/cockpit-local-projects-boundary.test.mjs`）。
