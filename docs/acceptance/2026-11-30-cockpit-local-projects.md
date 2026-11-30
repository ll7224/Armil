# 驾驶舱本地优先多 Project 验收记录（LP-01 ～ LP-05）

- **日期**：2026-11-30
- **关联设计**：[2026-11-30-cockpit-local-projects-design.md](../superpowers/specs/2026-11-30-cockpit-local-projects-design.md)
- **实施切片**：[2026-11-30-cockpit-local-projects-slices.md](../plans/2026-11-30-cockpit-local-projects-slices.md)

---

## 1. 自动化验证结论

| 切片 | 核心验证内容 | 自动化测试位置 | 状态 |
|---|---|---|---|
| **LP-01** | SQLite v57 `local_projects`、运行时 `ProjectRegistry`（静态 + 动态合并、slug 去重、置顶、重排、别名、钩子覆写、软隐藏与同路径恢复）、0 项目启动、本机 Agent 全局可用、热加项目并发跟随全局、技能监听随项目集合更新 | `tests/cockpit-local-projects-registry.test.mjs`<br>`tests/cockpit-multi-project.test.mjs` | 通过 |
| **LP-02** | 路径校验（`~/` 展开、realpath 去重、托管 `worktreeDir` 防套娃）、脱敏 remote、Monorepo 子目录 Worktree（`sessionCwd`）、`/api/v1/cockpit/projects*` 增 / 预检 / 排序 / 改 / 移除（运行中阻断、外部占用阻断、未合入 Worktree 二选一）、工厂 `SetupService` 合并本机项目 | `tests/cockpit-local-projects-boundary.test.mjs`<br>`tests/cockpit-local-projects-http.test.mjs` | 通过 |
| **LP-03** | Tauri 原生文件夹多选、在 Finder / 终端中打开（Rust 侧校验路径）与前端封装 | `tests/desktop-native-open.test.mjs`<br>`cargo test`（`desktop/src-tauri`） | 通过 |
| **LP-04** | 侧栏常驻「+」/ `⇧⌘O`、0 项目空态、紧凑项目行、同名父目录消歧、拖拽与键盘排序（失败回滚）、折叠状态按核心记住、新加即切新建页项目、远端核心路径输入框实时预检 | `tests/desktop-cockpit-local-projects-dom.test.mjs` | 通过 |
| **LP-05** | `⋯` 菜单（失联时「重新定位」置顶、依赖目录的项停用；远端核心不显示 Finder / 终端）、Finder / 终端打开与失败提示、重命名（失败留在弹窗、留空恢复文件夹名）、项目设置（只读事实 + 热存钩子，空白发 `null`）、原生单选 / 路径框重新定位（原 id 与会话不变）、从列表移除三分支（阻断列出会话可跳转 / 未合入二选一 / 无风险简洁确认）、工厂「本机项目 · …」副标题 | `tests/desktop-cockpit-local-projects-dom.test.mjs` | 通过 |

### 构建与回归基线

- `pnpm build`、`pnpm --filter agent-os-desktop build`：通过（零 TypeScript / Vite 错误）。
- `pnpm test`：**1086 pass / 0 fail / 1 skipped（既有环境跳过项）**，共 1087 条，耗时 109.1s（其中 `tests/desktop-cockpit-local-projects-dom.test.mjs` 8 条全部通过）。
- `cargo test`（`desktop/src-tauri`）：21 passed / 0 failed。
- `pnpm desktop:build`：已用 Apple Development 证书签名打包，产物 `desktop/src-tauri/target/release/bundle/macos/偃师.app`（11.97 MiB，未公证）。
- 界面在 Chromium 里用模拟核心数据做了渲染核对（侧栏、0 项目空态、项目选择器、路径输入框、`⋯` 菜单正常 / 失联两态、项目设置、移除预检）；临时页面已删除。

- 顺带修正：`tests/desktop.test.mjs` 的「Rust 侧只碰钥匙串」检查在 LP-03 后误报（`lib.rs` 末尾 `#[cfg(test)]` 单元测试用 `std::fs` 搭临时目录），改为只核对单元测试之前的产品代码。

---

## 2. 真机打包 macOS Tauri HITL 核验清单（待本机人工确认）

没有 GUI 自动化环境，原生 `NSOpenPanel`、Finder、Terminal 与真实三引擎 CLI 只能在本机打包应用（`pnpm desktop:build`）里人工核验。逐项打勾，发现问题记在第 3 节。

1. **0 项目启动与添加**
   - [ ] 用 `projects: []` 的 `executor: local` 配置启动核心并连接：侧栏与主区只有「选择本地文件夹」，没有输入框。
   - [ ] 点「+」与按 `⇧⌘O` 都弹出原生文件夹选择器；一次多选三类目录（Git 仓库、非 Git 文件夹、Monorepo 子目录）后全部出现在侧栏顶部，新建页切到第一个新项目，分支 / `本地 · Worktree` 切换 / `/` 技能随之更新。
   - [ ] 取消选择器不添加任何项目；再选一个已在列表里的目录（含软链接路径）只展开高亮、不重复添加。
   - [ ] 选中偃师托管的 `worktreeDir` 内部目录被拒绝并写明原因。
2. **热生效与三引擎**
   - [ ] 不重启核心，在新加项目里分别用 Claude Code / Codex / agy 开会话并发运行；同项目同时开 2 个 Worktree 会话不排队。
   - [ ] 项目设置里改 Worktree 准备命令后，下一个新建的 Worktree 会话立即执行新命令（不重启核心）。
3. **侧栏与 `⋯` 菜单**
   - [ ] 悬停项目行显示完整路径、分支与远端（非 Git 写明）；空项目只占一行；`~/work/web` 与 `~/personal/web` 显示为 `web · work` / `web · personal`。
   - [ ] 拖拽重排后重开偃师顺序保持；`⌥⇧↑/↓` 同样生效；折叠的项目组重开后仍折叠。
   - [ ] 「在 Finder 中显示」「在终端中打开」打开正确目录。
   - [ ] 「重命名…」改名后侧栏、新建页、⌘K 同步；留空恢复文件夹名。
   - [ ] 在 Finder 里移走一个项目目录：侧栏标「目录不存在」、行内「+」消失、菜单里「重新定位文件夹…」置顶；重新定位后原会话与历史仍在。
4. **从列表移除与恢复**
   - [ ] 有运行中会话的项目：移除被阻断并列出会话，点会话能打开它。
   - [ ] 有未合入改动的 Worktree：分别实测「冻结快照并释放磁盘后移除」与「保留目录，只从列表隐藏」。
   - [ ] 移除后磁盘文件不变；重新添加同一文件夹，历史会话、归档快照与 Diff 全部恢复。
5. **工厂与回归**
   - [ ] 工厂「设置 → 项目」里驾驶舱添加的项目显示「本机项目 · 远端或路径」，编辑时回填路径与钩子，补仓库地址后可保存。
   - [ ] 输入框拖放 / 粘贴图片与文件附件无回归（`dragDropEnabled: false` 未改动）。

---

## 3. 问题记录

（HITL 时填写：现象 → 原因 → 处理。）
