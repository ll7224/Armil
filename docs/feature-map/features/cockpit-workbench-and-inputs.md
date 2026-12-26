---
id: cockpit-workbench-and-inputs
title: 右侧分屏工作台、附件管线、技能与斜杠命令
status: active
group: cockpit
summary: 右侧分屏文件树与 CodeMirror 6 编辑器/对比视图、文件链接与白名单外部打开、附件上传送达、本机/内置技能与斜杠菜单
keywords: [workbench, files, editor, codemirror, merge, etag, links, external-open, open-in, context-menu, attachments, skills, slash, composer]
owns:
  - src/task-center/session-files.ts
  - src/task-center/attachments.ts
  - src/task-center/session-skills.ts
  - desktop/src/workbench.ts
  - desktop/src/attachments.ts
  - desktop/src/links.ts
  - desktop/src/native-open.ts
  - desktop/src/external-apps.ts
  - desktop/src/ui/context-menu.ts
  - desktop/src/ui/session-open.ts
  - desktop/src/slash.ts
  - desktop/src/ui/file-editor-host.ts
  - desktop/src/ui/file-editor-loader.ts
  - desktop/src/ui/composer-add-menu.ts
  - desktop/src/ui/composer-editor.ts
  - desktop/src/ui/skills.ts
  - desktop/src/ui/skills-controller.ts
  - desktop/src/ui/slash-controller.ts
  - desktop/src/ui/slash-popover.ts
  - desktop/src/ui/popover-position.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - /api/v1/attachments
      - /api/v1/cockpit/skills
      - /api/v1/cockpit/skills/content
      - /api/v1/cockpit/skills/toggle
      - /api/v1/cockpit/slash-catalog
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-wb-tabs
      - sessionOpen.context
      - data-wb-open-menu
      - data-session-copy-command
      - data-slash-popover
      - sessionMarkdown
  - file: desktop/src-tauri/src/open_external.rs
    anchors:
      - open_path_with_app
      - reveal_skill_path
      - available_external_apps
      - open_worktree_target
      - list_external_apps
tests:
  - tests/session-files.test.mjs
  - tests/cockpit-workbench-files-http.test.mjs
  - tests/cockpit-attachments.test.mjs
  - tests/session-skills.test.mjs
  - tests/cockpit-skills-version-dom.test.mjs
  - tests/cockpit-skills-slash-dom.test.mjs
  - tests/desktop-cockpit-workbench-dom.test.mjs
  - tests/desktop-cockpit-workbench-nx08-dom.test.mjs
  - tests/desktop-cockpit-workbench-unsaved-nav.test.mjs
  - tests/desktop-cockpit-attachments-dom.test.mjs
  - tests/desktop-cockpit-links-dom.test.mjs
  - tests/desktop-links.test.mjs
  - tests/desktop-native-open.test.mjs
  - tests/desktop-external-apps-context-menu-dom.test.mjs
  - tests/desktop-cockpit-terminal-dom.test.mjs
  - tests/desktop-composer-add-menu-dom.test.mjs
  - tests/desktop-composer-ime-enter-dom.test.mjs
probes:
  - scripts/probes/cockpit/attachments.mjs
specs:
  - docs/superpowers/specs/2026-11-30-cockpit-native-experience-and-workbench-design.md
  - docs/superpowers/specs/2026-11-24-cockpit-skills-and-slash-commands-design.md
  - docs/superpowers/specs/2026-12-23-desktop-open-in-and-browser-preview-design.md
---

# 右侧分屏工作台、附件管线、技能与斜杠命令

## 1. 功能边界

- 右侧分屏文件/Diff 多 Tab、文件树（全部/改动、M/A/D）、CodeMirror 6 编辑、内联/分栏对比、⌘S/自动保存、409 冲突对比及行号选区「引用到对话」。
- 回复中的文件进工作台；顶栏和右键可选访达、编辑器、终端与 Git 客户端。回环链接归 [端口与预览](./cockpit-preview-and-ports.md)。
- 附件粘贴/拖放/选择、SHA-256 去重、图片原生格式送达与放大；外部/插件/项目技能管理视图（自动过滤 Agent/Armil 内置技能，`/` 菜单保持全集）与斜杠命令胶囊；MCP 管理见 [cockpit-mcp](./cockpit-mcp.md)。
- [协作透视](./cockpit-handoff-and-collaboration.md) 复用 Tab 容器；[工作区管理](./cockpit-projects-and-worktrees.md) 负责快照与卸载。

## 2. 架构不变量与防漂移红线

1. **绝对路径与符号链接防逃逸**：`session-files.ts` 与 Rust `open_external.rs` 均须按 `realpath` 锁定在 worktree 根内，拒绝符号链接逃逸；写操作硬拒绝 `.git` 元数据（`403`）、二进制/超 1 MB 文件，以及运行中/待输入/已卸载/归档/在别处状态（`409`）。
2. **乐观锁原子写回**：`PUT /api/v1/stages/:id/files` 必须校验 `expectedEtag` 并以同目录 `O_EXCL` 临时文件保留 `mode` 原子替换；并发冲突返回 `409` 附最新内容，成功后立即失效改动缓存并推流。
3. **附件与图片安全边界**：单文件 ≤ 20 MB、图片 ≤ 5 MB、单条 ≤ 10 个；图片按文件头验真（PNG/JPEG/GIF/WebP），`/files/raw` 附 `sandbox` CSP；inbox 与回放日志只存公开元数据，不落绝对路径或 base64。
4. **外部打开**：默认应用遇脚本或可执行位仅 Finder `-R`；编辑器可读源码脚本，安装包、可执行 Bundle 和 `.command` 仍仅定位。CLI 限已核验的 Bundle 内，Git 客户端限已确认仓库根。应用缺失或失败不改调默认程序。远端和已卸载 Worktree 仅复制路径，不复水、不改开项目根。
5. **编辑器无布局环境可测性**：`file-editor-host.ts` 在 JSDOM 单测自动降级为语义静态宿主并支持注入 `FileEditorHostFactory`，不得把业务逻辑绑死在 CodeMirror 实例内部状态。
6. **技能刷新不清空胶囊**：`skillVersion` 变化只标脏重载，绝不清空 `/` 缓存表，防止输入框已有技能胶囊降级为纯文本。

## 3. 端到端代码导航

- **桌面 UI / Tauri 壳**：
  - `desktop/src/workbench.ts`（分屏状态机、宽度持久化与中/窄屏断点）、`desktop/src/ui/file-editor-host.ts` + `file-editor-loader.ts`（CodeMirror 6 懒加载宿主）。
  - `desktop/src/ui/composer-editor.ts`（`@path:L1-L2` 与 `/skill` 胶囊编辑器）、`composer-add-menu.ts`、`slash-controller.ts`、`slash-popover.ts`、`popover-position.ts`、`skills.ts`、`skills-controller.ts`。
  - `desktop/src/links.ts` 保留行列；`external-apps.ts` 负责结构化路径、三类偏好、能力过滤和复制；`ui/session-open.ts` 组装入口，`ui/context-menu.ts` 冻结目标、定位与键鼠控制。`native-open.ts` 对接 `desktop/src-tauri/src/open_external.rs`。
- **API 契约与 HTTP 路由**：
  - `src/task-center/http.ts`：`GET/PUT /api/v1/stages/:id/files`、`/files/tree`、`/files/raw`、`POST /api/v1/attachments`、`GET /api/v1/attachments/:id`、`/api/v1/cockpit/skills*`、`/api/v1/cockpit/slash-catalog`。
- **核心服务**：
  - `src/task-center/session-files.ts`、`src/task-center/attachments.ts`（`AttachmentStore`，30 天未引用清理）、`src/task-center/session-skills.ts`（`LocalSkillCatalog` 与内容哈希 `skillVersion`）。
- **持久化 / 文件系统**：
  - `<dataDir>/attachments/blobs/` 与 `<dataDir>/attachments/work-items/<workItemId>/`；`work_items.attachments`；内置只读协作技能位于 `agent/skills/`。

## 4. 运行时如何到达

- 会话头部点文件/改动，或左键回复路径进工作台。右键文件树、Diff 列表/文件头、文件 Tab 或回复路径。工具栏「打开」取修改侧光标，不保存；`⌘⇧R` 定位当前文件或工作区。
- 可信本机 macOS 壳：顶栏「打开」使用目录偏好，文件与终端偏好独立。项目 `⋯` 可打开或复制目录。开终端不交出会话；「在别处打开」先核验引擎和终端，按 `cwdRelativeToWorktree` 续接，`copyOnly` 需手动粘贴命令。
- 输入 `/` 选技能或命令，点 `+`、粘贴或拖放上传附件。检查文件保存返回新 etag、图片上传返回内容 id 并经 `blob:` 预览。

## 5. 如何驱动与验证

- **后端文件、附件与技能单测**：
  ```bash
  npx tsx --test tests/session-files.test.mjs tests/cockpit-workbench-files-http.test.mjs tests/cockpit-attachments.test.mjs tests/session-skills.test.mjs
  ```
- **桌面工作台、斜杠与链接 DOM 单测**：
  ```bash
  npx tsx --test tests/desktop-cockpit-workbench-dom.test.mjs tests/desktop-cockpit-workbench-nx08-dom.test.mjs tests/desktop-cockpit-workbench-unsaved-nav.test.mjs tests/cockpit-skills-version-dom.test.mjs tests/cockpit-skills-slash-dom.test.mjs tests/desktop-composer-ime-enter-dom.test.mjs tests/desktop-cockpit-attachments-dom.test.mjs tests/desktop-links.test.mjs tests/desktop-native-open.test.mjs tests/desktop-external-apps-context-menu-dom.test.mjs tests/desktop-cockpit-terminal-dom.test.mjs
  ```
- **附件三引擎隔离探针**：`node scripts/probes/cockpit/attachments.mjs`。
- **真机验证点**：打包签名 `.app` 内实测 Finder 拖放文件、剪贴板粘贴图片、访达、编辑器行列和终端续接及 820px–1279px 中屏自动折叠左栏行为。

## 6. 活坑记录

- 文件名含 `:12` 被误跳行 → 只解析回复文本，树和 Diff 直传结构化路径；仅有效新侧 `newLine` 可带行（`tests/desktop-external-apps-context-menu-dom.test.mjs`）。
- 技能过期或胶囊丢失 → 1.5 秒轮询 `skillVersion`，变更后重拉但只标脏斜杠目录，内容不变不重建 DOM（`tests/cockpit-skills-version-dom.test.mjs`）。
- **WebView 拿不到 Finder 拖放的文件** → Tauri 原生 `dragDropEnabled` 开启时会截走拖放事件 → `tauri.conf.json` 必须关闭原生 `dragDropEnabled`，CSP `img-src` 显式放行 `blob:`。
- **WKWebView 点击网页链接把整个应用导航走** → WKWebView 默认不处理 `target=_blank` → 经 `links.ts` 分类，回复先检查 `scopedPreview`，再由 `open_external_url` 打开（`tests/desktop-native-open.test.mjs`）。
- IME 上屏误发/多换行 → WebKit 可在组字结束后补发 229 → 用 `isImeKeyEvent` 和 20ms 兜底，忽略空区及胶囊后占位 `<br>`，保留 Enter/⌘↩ 发送、Shift/Option+Enter 换行（`tests/desktop-composer-ime-enter-dom.test.mjs`）。
