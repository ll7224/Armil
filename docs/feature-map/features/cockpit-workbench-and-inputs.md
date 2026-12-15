---
id: cockpit-workbench-and-inputs
title: 右侧分屏工作台、附件管线、技能与斜杠命令
status: active
group: cockpit
summary: 右侧分屏文件树与 CodeMirror 6 编辑器/对比视图、文件链接与白名单外部打开、附件上传送达、本机/内置技能与斜杠菜单
keywords: [workbench, files, editor, codemirror, merge, etag, links, external-open, attachments, skills, slash, composer]
owns:
  - src/task-center/session-files.ts
  - src/task-center/attachments.ts
  - src/task-center/session-skills.ts
  - desktop/src/workbench.ts
  - desktop/src/attachments.ts
  - desktop/src/links.ts
  - desktop/src/native-open.ts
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
      - data-slash-popover
      - sessionMarkdown
  - file: desktop/src-tauri/src/open_external.rs
    anchors:
      - open_path_with_app
      - reveal_skill_path
      - available_external_apps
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
  - tests/desktop-composer-add-menu-dom.test.mjs
  - tests/desktop-composer-ime-enter-dom.test.mjs
probes:
  - scripts/probes/cockpit/attachments.mjs
specs:
  - docs/superpowers/specs/2026-11-30-cockpit-native-experience-and-workbench-design.md
  - docs/superpowers/specs/2026-11-24-cockpit-skills-and-slash-commands-design.md
---

# 右侧分屏工作台、附件管线、技能与斜杠命令

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 右侧弹性双栏分屏工作台（`.session-workspace`）：多 Tab 文件/Diff 浏览、可折叠筛选文件树（`全部 / 改动` + `M/A/D` 角标）、CodeMirror 6 懒加载编辑与 `@codemirror/merge` 内联/分栏对比、`⌘S`/自动保存与 409 冲突对比、行号选区「引用到对话」插入 `@path:L1-L2` 胶囊。
  - Markdown 链接与安全外部打开：区分网页链接（交系统浏览器）与 worktree 文件（进工作台查看），支持白名单外部应用（`finder / default / vscode / cursor`）打开。
  - 会话附件管线：粘贴/拖放/选择上传，SHA-256 去重存储，图片原生格式送达三引擎与带令牌 `blob:` 预览放大。
  - 本机/内置技能目录扫描、启停、查看与输入框 `/` 斜杠命令浮层（含技能胶囊 token）。
- **明确不管（Non-goals）**：
  - 协作子会话透视 Tab 的编排逻辑归 [cockpit-handoff-and-collaboration.md](./cockpit-handoff-and-collaboration.md)（仅复用本域 `workbench.ts` 容器）。
  - Worktree 底层 Git 快照与卸载归 [cockpit-projects-and-worktrees.md](./cockpit-projects-and-worktrees.md)。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **绝对路径与符号链接防逃逸**：`session-files.ts` 与 Rust `open_external.rs` 均须按 `realpath` 锁定在 worktree 根内，拒绝符号链接逃逸；写操作硬拒绝 `.git` 元数据（`403`）、二进制/超 1 MB 文件，以及运行中/待输入/已卸载/归档/在别处状态（`409`）。
2. **乐观锁原子写回**：`PUT /api/v1/stages/:id/files` 必须校验 `expectedEtag` 并以同目录 `O_EXCL` 临时文件保留 `mode` 原子替换；并发冲突返回 `409` 附最新内容，成功后立即失效改动缓存并推流。
3. **附件与图片安全边界**：单文件 ≤ 20 MB、图片 ≤ 5 MB、单条 ≤ 10 个；图片按文件头验真（PNG/JPEG/GIF/WebP），`/files/raw` 附 `sandbox` CSP；inbox 与回放日志只存公开元数据，不落绝对路径或 base64。
4. **外部打开可执行物降级**：`open_external.rs` 对可执行位、`.app`/`.dmg`/`.pkg`/`.command`/脚本一律降级为 Finder `-R` 展示，绝不直接执行。
5. **编辑器无布局环境可测性**：`file-editor-host.ts` 在 JSDOM 单测自动降级为语义静态宿主并支持注入 `FileEditorHostFactory`，不得把业务逻辑绑死在 CodeMirror 实例内部状态。
6. **技能刷新不清空胶囊**：`skillVersion` 变化只标脏重载，绝不清空 `/` 缓存表，防止输入框已有技能胶囊降级为纯文本。

## 3. 端到端代码导航（Code Map）

- **桌面 UI / Tauri 壳**：
  - `desktop/src/workbench.ts`（分屏状态机、宽度持久化与中/窄屏断点）、`desktop/src/ui/file-editor-host.ts` + `file-editor-loader.ts`（CodeMirror 6 懒加载宿主）。
  - `desktop/src/ui/composer-editor.ts`（`@path:L1-L2` 与 `/skill` 胶囊编辑器）、`composer-add-menu.ts`、`slash-controller.ts`、`slash-popover.ts`、`popover-position.ts`、`skills.ts`、`skills-controller.ts`。
  - `desktop/src/attachments.ts`、`links.ts`、`native-open.ts`、`slash.ts`；Rust 侧 `desktop/src-tauri/src/open_external.rs`。
- **API 契约与 HTTP 路由**：
  - `src/task-center/http.ts`：`GET/PUT /api/v1/stages/:id/files`、`/files/tree`、`/files/raw`、`POST /api/v1/attachments`、`GET /api/v1/attachments/:id`、`/api/v1/cockpit/skills*`、`/api/v1/cockpit/slash-catalog`。
- **核心服务**：
  - `src/task-center/session-files.ts`、`src/task-center/attachments.ts`（`AttachmentStore`，30 天未引用清理）、`src/task-center/session-skills.ts`（`LocalSkillCatalog` 与内容哈希 `skillVersion`）。
- **持久化 / 文件系统**：
  - `<dataDir>/attachments/blobs/` 与 `<dataDir>/attachments/work-items/<workItemId>/`；`work_items.attachments`；内置只读协作技能位于 `agent/skills/`。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：启动本机核心与桌面端；外部编辑器打开与 Finder 显示需同机 macOS Tauri App（且 `tauri.conf.json` 关闭原生 `dragDropEnabled` 以让 WebView 接管文件拖放）。
- **用户视角入口**：
  - 会话头部点击文件/改动按钮，或直接点击助手回复中的文件路径/代码块路径，右侧展开分屏工作台（`data-wb-tabs`）。
  - 输入框按 `/` 唤起 `data-slash-popover` 技能与命令菜单；点 `+` 或直接粘贴/拖放截图上传附件；顶栏进入「技能」管理页启停或查看本机技能。
- **关键观察点**：编辑文件按 `⌘S` 后检查 `PUT /api/v1/stages/:id/files` 返回新 `etag`；粘贴截图后检查 `POST /api/v1/attachments` 返回 SHA-256 id 且缩略图经 `blob:` 渲染。

## 5. 如何驱动与验证（How to Drive & Verify）

- **后端文件、附件与技能单测**：
  ```bash
  npx tsx --test tests/session-files.test.mjs tests/cockpit-workbench-files-http.test.mjs tests/cockpit-attachments.test.mjs tests/session-skills.test.mjs
  ```
- **桌面工作台、斜杠与链接 DOM 单测**：
  ```bash
  npx tsx --test tests/desktop-cockpit-workbench-dom.test.mjs tests/desktop-cockpit-workbench-nx08-dom.test.mjs tests/desktop-cockpit-workbench-unsaved-nav.test.mjs tests/cockpit-skills-version-dom.test.mjs tests/cockpit-skills-slash-dom.test.mjs tests/desktop-composer-ime-enter-dom.test.mjs tests/desktop-cockpit-attachments-dom.test.mjs tests/desktop-links.test.mjs tests/desktop-native-open.test.mjs
  ```
- **附件三引擎隔离探针**：`node scripts/probes/cockpit/attachments.mjs`。
- **真机验证点**：打包签名 `.app` 内实测 Finder 拖放文件、剪贴板粘贴图片、「在 Finder / VS Code / Cursor 打开」及 820px–1279px 中屏自动折叠左栏行为。

## 6. 活坑记录（Gotchas）

- **卸载本机技能后驾驶舱仍显示旧技能，或清空缓存把输入框技能胶囊降级成纯文本** → 技能快照曾只在首次拉取，而清空 `/` 缓存会触发 `syncComposerTokens` 把已插入胶囊变回纯文本 → 核心在 1.5 秒引擎状态轮询带内容哈希 `skillVersion`，桌面端变化时后台重拉、仅标脏不清空 `/` 目录且内容未变不重建 DOM（`tests/cockpit-skills-version-dom.test.mjs`）。
- **WebView 拿不到 Finder 拖放的文件** → Tauri 原生 `dragDropEnabled` 开启时会截走拖放事件 → `tauri.conf.json` 必须关闭原生 `dragDropEnabled`，CSP `img-src` 显式放行 `blob:`。
- **WKWebView 点击网页链接把整个应用导航走** → WKWebView 默认不处理 `target=_blank` → 所有外部链接统一经 `links.ts` 分类并由 `installExternalLinks` / `open_external_url` 交给系统浏览器（`tests/desktop-native-open.test.mjs`）。
- **macOS WKWebView 输入法按 Enter 上屏后多插换行/误发，或取消组字留下幽灵 `\n`** → WebKit 在 `compositionend` 后 0～1ms 补发 `isComposing=false, keyCode=229` 的 `keydown`，且删空/胶囊后取消组字会留下裸占位 `<br>` → 统一经 `isImeKeyEvent`（`isComposing / Process / keyCode=229` + 20ms `compositionend` 兜底）放行 IME，`Enter` 发送、`Shift/Option+Enter` 换行、`⌘↩` 兼容，并忽略空编辑区及胶囊后尾随占位 `<br>`（`tests/desktop-composer-ime-enter-dom.test.mjs`）。
