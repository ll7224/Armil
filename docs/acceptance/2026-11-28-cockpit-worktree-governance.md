# 驾驶舱多项目 Worktree 治理验收记录（WT-01 ～ WT-07）

- **日期**：2026-11-29
- **关联设计**：[2026-11-28-cockpit-worktree-governance-design.md](../superpowers/specs/2026-11-28-cockpit-worktree-governance-design.md)
- **实施切片**：[2026-11-28-cockpit-worktree-governance-slices.md](../plans/2026-11-28-cockpit-worktree-governance-slices.md)

---

## 1. 自动化验证结论（已全部通过）

全部七个垂直切片（WT-01 ～ WT-07）均已通过真实 Git 仓库测试、HTTP/OpenAPI 契约测试、三引擎（Claude Code / Codex / `agy` 假 CLI）端到端测试、桌面端 JSDOM 交互测试以及完整 TypeScript / Vite 构建。

| 切片 | 核心验证内容 | 自动化测试位置 | 状态 |
|---|---|---|---|
| **WT-01** | Local / Worktree 双模式、SQLite v56、按项目分层 Detached HEAD（零自动 `agent-os/<uuid>` 分支）、自定义 `baseRef`、非 Git 锁定 Local、并发 Local 软提醒、旧平铺兼容 | `tests/cockpit-worktrees.test.mjs`<br>`tests/desktop-cockpit-workspace-dom.test.mjs` | 通过 |
| **WT-02** | 归档/验收/手动快照卸载（`refs/agent-os/archived/<id>`）、卸载态直读主仓库 `.git` Diff/文本/图片、原路径无损复水（修改/新增/删除/二进制/忽略文件）、三引擎假 CLI 复水续接、删除预检 `archivedSnapshot` 标红与内部 refs 清理 | `tests/cockpit-worktrees.test.mjs`<br>`tests/desktop-cockpit-workspace-dom.test.mjs` | 通过 |
| **WT-03** | 挂载态与卸载态统一四态 `changeStatus`（`clean`/`merged`/`dirty`/`unmerged`）、零破坏预检 `applyToLocal`（直接 `--check` + 临时 index `merge-tree`、冲突 `409` 不改主仓库工作区与 `.git/index`）、挂载/卸载态 `createBranch`（含 WIP 自动提交与 `userBranch` 保留）、`discardArchivedSnapshot` | `tests/cockpit-worktrees.test.mjs`<br>`tests/desktop-cockpit-workspace-dom.test.mjs` | 通过 |
| **WT-04** | 全局策略（`worktreeAutoCleanup=true`、`worktreeMaxRetained=15`、`cockpit-worktree-prefs.json` 0600 原子持久化、`GET`/`PATCH /api/v1/cockpit/worktrees/settings`）、会话锁定 `worktreePinned`、跨项目 LRU 淘汰与三类豁免（运行中/待审批、外部终端/`elsewhere`、已锁定）、`RetentionService.sweep()` 分级 Ref GC（永不按天数删未合入 `archived/*`） | `tests/cockpit-worktrees.test.mjs`<br>`tests/desktop-cockpit-workspace-dom.test.mjs` | 通过 |
| **WT-05** | 项目级可选 `worktree.setupCommand` / `cleanupCommand`、`SetupService` 覆写与清除、三项环境变量注入（`AGENT_OS_WORKTREE`/`AGENT_OS_PROJECT_DIR`/`AGENT_OS_WORK_ITEM_ID`）、超时独立进程组强杀（子进程树干净终止）、`local.json.hookError` 持久化与会话顶部呈现、未配置项目零隐式 `.env` 复制 | `tests/cockpit-worktrees.test.mjs`<br>`tests/desktop-cockpit-workspace-dom.test.mjs` | 通过 |
| **WT-06** | 四类存量盘点（活跃托管 / 历史平铺 / 孤儿目录 / 遗留 `agent-os/<uuid>` 分支）与异步限并发体积估算、`GET /api/v1/cockpit/worktrees` & `POST /api/v1/cockpit/worktrees/cleanup` 安全边界（拒绝根目录外/运行中/外部占用/用户分支/未确认脏项 + `git worktree prune`）、驾驶舱无独立「工作区」一级导航、Project 行 `…` 清理弹窗与工厂「设置 → Worktrees」 | `tests/cockpit-worktrees.test.mjs`<br>`tests/desktop-cockpit-workspace-dom.test.mjs` | 通过 |
| **WT-07** | Local → Worktree 同项目同 Agent / 换 Agent 转出、`includeLocalDirty: true/false` 两种模式（冻结带入主仓库未提交改动 vs 干净 `HEAD`）、幂等重试、来源回跳、非 Git 拒绝、桌面端弹窗与菜单 | `tests/cockpit-worktrees.test.mjs`<br>`tests/desktop-cockpit-workspace-dom.test.mjs` | 通过 |

### 自动化构建与回归基线（含 Code Review P0/P1/P2 修复回归）

- `pnpm build && pnpm --filter agent-os-desktop build`：通过（零 TypeScript / Vite 错误）。
- `pnpm test`：**1026 pass / 0 fail / 1 skipped（既有跳过项）**，共 1027 条用例，耗时 91.3s（其中 `tests/cockpit-worktrees.test.mjs` 13 条与 `tests/desktop-cockpit-workspace-dom.test.mjs` 11 条全部通过）。
- `cargo test --manifest-path desktop/src-tauri/Cargo.toml open_external`：2 passed / 0 failed。
- `pnpm desktop:build`：已用 Apple Development 证书打包通过，产物位于 `desktop/src-tauri/target/release/bundle/macos/偃师.app`（11.30 MiB）。

---

## 2. 真机打包 macOS Tauri 三引擎 HITL 核验清单（待本机人工确认）

受限于无 GUI 自动化环境，以下真实打包 macOS 应用（`pnpm desktop:build`）与真实 **Claude Code / Codex / `agy`** CLI 的端到端真机核验需在用户本机执行并逐项打勾：

1. **多项目默认 Local 与快捷转出**：
   - [ ] 新建会话默认落在 `本地`；切到 `Worktree` 后再新建，按当前项目记住上次选择；非 Git 目录灰显 `Worktree`。
   - [ ] 同一项目已有运行中 Local 会话时，再选 `本地` 出现柔和提示条与一键切 `Worktree` 按钮。
   - [ ] 在 Local 会话完成首轮讨论后，点头部/菜单「转到独立 Worktree 继续…」，分别实测「保持同一 Agent + 勾选带入主仓库未提交改动」与「不勾选（干净 HEAD）」，确认新会话归属同一 Project 且支持回跳原 Local 会话。
2. **三引擎「Worktree 修改 → 归档快照卸载 → 查看 Diff → 原路径复水续接」闭环**：
   - [ ] **Claude Code**：Worktree（Detached HEAD，确认主仓库 `git branch` 无新增 `agent-os/<uuid>`）修改代码 → 归档自动释放目录 → 仍可查看逐轮/累计 Diff 与文件 → 取消归档并直接发消息，确认在原路径自动复水且接回同一原生 Claude 会话上下文（无 `cwd` 失联）。
   - [ ] **Codex**：同上完整闭环，确认复水后成功接回原 Codex thread。
   - [ ] **`agy`**：同上完整闭环，确认复水后成功接回原 `agy` ACP session 且工具 `pwd -P` 保持原 worktree 路径。
3. **收口动作（已卸载态 & 挂载态）**：
   - [ ] 在已卸载态点击「应用回本地」：无冲突时改动准确以未提交状态落到主仓库；制造行级冲突时返回冲突文件清单且主仓库与暂存区零改动，支持一键转「创建分支」。
   - [ ] 在已卸载含未提交改动状态下点击「创建分支」，确认自动封装顶部 `wip: snapshot from #<shortId>` 提交，且后续卸载目录不删该用户分支。
4. **生命周期钩子、自动上限与存量清理**：
   - [ ] 在工厂「设置 → 项目配置」填入 `setupCommand`（如复制 `.env`）并重启核心，验证新建与复水均自动触发；配置错误命令时会话顶部清晰呈现 `hookError`。
   - [ ] 调整工厂「设置 → Worktrees」全局保留上限并锁定其中一个 Worktree，验证超限时锁定项与外部终端占用项均被豁免、其余最旧空闲项自动快照卸载。
   - [ ] 通过 Project 行右侧 `…` →「清理本项目 Worktree 与遗留分支…」与「设置 → Worktrees」实测一键清理零改动/已合入历史项，确认未合并项默认不勾选且标红提示。
