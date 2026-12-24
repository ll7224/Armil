# 桌面端系统集成增强：全量 Open in…、访达定位、本地端口感知与原生浏览器预览

> 日期：2026-12-23  
> 状态：已通过 Codex 架构与安全复核（`d_my05brmm_87e9bc`）。**S0–S4b 已全部交付验收**（2026-12-24）；S4c 实验性内嵌子 WebView 保留为独立后续演进项。
>
> 适用范围：macOS Tauri 2 桌面端（`desktop/`）+ 控制核心增量字段（`src/task-center/`）

---

## 1. 背景与目标

Armil 驾驶舱已具备 Worktree 隔离、文件树/Diff 编辑、多主机切换与自主协作能力，但在两类高频桌面系统体验上仍明显偏弱：
1. **访达定位与外部移交（Open in…）**：当前仅支持 4 项窄白名单（`finder / default / vscode / cursor`），入口藏在项目菜单与单个文件 Tab 中，不支持会话 Worktree 级一键打开、不支持主流 IDE/多终端/Git 客户端、不支持带行列号跳转、缺全场景右键菜单与路径复制，且终端硬编码 AppleScript `Terminal.app` 易触发 `-1743` 权限报错。
2. **浏览器预览与本地端口感知**：当前仅能把网页链接丢给系统默认浏览器，不感知会话/Worktree 启动的本地开发端口，缺少应用内预览窗、视口切换、静态 HTML 安全预览及截图回传对话能力。

本设计保留两大模块的完整产品目标，同时落实 Codex 架构复核的全部 P0/P1/P2 安全与工程要求，按 **「安全基座 → Open in… 全量闭环 → 端口感知 → 独立原生预览窗 → 截图与静态 HTML 隔离预览（→ 实验性内嵌子 WebView）」** 分波推进。

---

## 2. 强制安全不变量与 P0 前置红线（S0）

所有新增系统能力与原生预览必须先满足以下 4 条硬性边界：

### 2.1 P0-1 · Tauri Capability 精确到可信 WebView（绝不使用窗口级通配）
- `desktop/src-tauri/capabilities/default.json` 移除 `"windows": ["main"]`，改为精确 `"webviews": ["main"]`。
- `desktop/src-tauri/build.rs` 启用 `tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[...])))` 显式列出可信主界面允许调用的自定义命令，并由测试/构建保证与 `lib.rs` 注册表同步。
- 敏感 Rust 命令（钥匙串、Sidecar、外部打开、终端续接、本地端口扫描、应用更新、预览控制）统一在入口经辅助函数 `require_trusted_main_webview(&webview)` 校验调用者 WebView 标签为 `"main"` 且来源可信（非外部未授信网页）。
- 预览窗口/WebView 标签由 Rust `PreviewRegistry` 统一分配（固定前缀 `preview-`），绝不接受前端自定义任意标签或复用 `"main"`。
- 预览导航、重定向、新窗口请求、下载与深链接分别受策略约束：禁止导航至 `tauri://`、`ipc://`、`file://`、`armil://`、`agent-os://` 或 Armil 开发主界面来源；事件定向发送至可信主 WebView（`emit_to("main", ...)`），敏感事件不全局广播。

### 2.2 P0-2 · HTML 预览严禁复用 `/files/raw` 或交付核心令牌
- `src/task-center/http.ts` 与 `src/task-center/session-files.ts` 的 `/files/raw` 保持只允许受支持图片（非图片返回 `415`）及 Bearer 鉴权语义不变。
- HTML 明确拆分两种路径：
  - **静态 HTML 预览**：可信主界面经现有 `sessionFile()` 读取完整文本（受截断保护提示），交由 Rust `PreviewRegistry` 在**无 IPC、禁用脚本、非持久化存储、真实响应头 `Content-Security-Policy: sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:`** 的隔离环境渲染；禁止外链加载、弹窗与自导航。
  - **动态网页预览**：由用户在本地/Worktree 启动开发服务器，经受控 `http://` / `https://` 预览。

### 2.3 P0-3 · 多主机作用域统一收口（`scopedPreview`）
- 新增与 `scopedOpener` 同级的 `scopedPreview`（绑定 `hosts.ts` 的 `isLocalHostContext()`）：
  - **可信同机**：允许提取输出 URL、用户点击后打开回环地址、本机 `LISTEN` 端口扫描、打开原生预览窗与 Finder/IDE/Terminal 移交。
  - **远端主机 / 移动端设备令牌 / 未确认非默认端口隧道**：允许提取输出 URL（清晰标注来源）与**复制地址**，保留普通公网网页在默认浏览器打开；**硬禁止**在本机直接打开远端输出中的回环地址（`localhost` / `127.0.0.1` / `[::1]` / `0.0.0.0`）、禁止本机端口扫描、禁止 Finder/IDE/Terminal。
- 所有异步端口扫描、预览导航与截图上传必须绑定 `hostId + connectionGeneration + workItemId + stageId + attempt`，切换主机/会话时立即作废旧结果。

### 2.4 P0-4 · 可信外部应用注册表（发现与执行分离）
- `Path::exists()` 仅用于低成本发现提示，**不能直接作为执行 Bundle 内嵌 CLI 的信任依据**。
- 建立静态可信应用注册表（`TrustedAppSpec`），每个枚举成员显式声明：
  - `id`、`category`（`filesystem | editor | terminal | git`）、期望 `bundle_ids`、标准 App 名称与允许的 Bundle 内相对 CLI 路径；
  - 优先经 macOS LaunchServices / `NSWorkspace`（通过已有 ObjC ARC 桥接 `URLForApplicationWithBundleIdentifier:`，测试态支持注入目录解析器）解析真实 `.app` Bundle，核验 Bundle `realpath`、`CFBundleIdentifier` 归属以及内嵌 CLI 真实路径严格位于该 `.app` Bundle 内部且为普通可执行文件（不从普通 `PATH` 任意查找）。
  - 若 CLI 不存在，回退至**同一个已验证 `.app` Bundle** 的打开路径；身份校验失败直接拒绝报错，不静默降级为系统默认程序。

---

## 3. 模块 ①：访达定位 + 全量 `Open in…` 统一移交体系

### 3.1 应用清单与能力矩阵
- **文件系统**：
  - 保留历史 `finder` ID（维持 reveal `-R` 语义向后兼容），新增 `finder-open`（目录直接进入窗口，`.app` 等可执行包降级 `-R`）、`finder-reveal`（统一 `-R` 定位选中）、`default`（系统默认应用，可执行物/脚本统一走前置风险分类）。
- **编辑器 / IDE（支持行列跳转适配器）**：
  - `cursor`、`vscode`、`vscode-insiders`、`zed`、`windsurf`、`antigravity`、`xcode`、`sublime`、`webstorm`、`intellij`、`pycharm`、`goland`、`rustrover`（兼容 JetBrains Toolbox 安装位置，且仍须验证真实 Bundle 归属）。
  - 统一前置文件风险分类管线：`解析目标 → 校验根目录边界（不盲目 trim 破坏合法文件名）→ 文件类型与执行风险分类 → 允许动作判断 → 应用适配器生成独立 argv（绝不拼 Shell）`。
  - 明确统一规则：对 `default` 打开，可执行位与脚本/安装包一律降级 `finder-reveal`；对源码编辑器打开，纯文本源码脚本（如 `.sh`/`.py`）允许在编辑器打开阅读编辑，安装包与可执行 Bundle（`.app/.dmg/.pkg/.command/...`）一律降级 `finder-reveal`（并同步更新 Feature Map 描述与单测，消除漂移）。
  - 行列适配器（`line?: u32, column?: u32`，1-based 正整数、有界、不允许仅有列号）：
    - VS Code / Cursor / Windsurf / Antigravity / VS Code Insiders：验证内嵌 CLI 后以 `[worktree_if_present, "--goto", format!("{path}:{line}[:{col}]")]`（单文件无 worktree 时省略 worktree）；
    - Zed / Sublime：`[format!("{path}:{line}[:{col}]")]`；
    - JetBrains：`["--line", line, "--column", col, path]`；
    - Xcode：`/usr/bin/xed --line <line> <path>`（验证系统路径）。
- **外部终端能力矩阵（`openDirectory` / `nativeResume` / `copyOnly`）**：
  - 支持 `terminal`、`ghostty`、`iterm`、`warp`、`wezterm`、`kitty`、`alacritty`；
  - 目录打开按终端独立适配，**不统一加 `-n`，不使用 `.output()` 死等 GUI 进程，派发不确定时不自动重试以免重复开窗**：
    - `terminal`：`open -b com.apple.Terminal <dir>`（无需 AppleScript 权限）；
    - `ghostty`：`open -b com.mitchellh.ghostty <dir>`；
    - `iterm`：`open -b com.googlecode.iterm2 <dir>`；
    - `warp`：经官方 URI `warp://action/new_tab?path=<encoded>` 或 `open -b dev.warp.Warp-Stable <dir>`；
    - `wezterm`：已验证 bundle 内嵌 `wezterm start --cwd <dir>`，回退 `open -b`；
    - `kitty`：已验证 bundle 内嵌 `kitty --directory <dir>` 或 `open -b`；
    - `alacritty`：已验证 bundle 内嵌 `alacritty --working-directory <dir>` 或 `open -b`。
  - **会话交出与续接（修复 Monorepo cwd 偏差）**：
    - 严格分离「在此目录打开终端」与「交出会话并在终端续接」，前者绝不改动会话状态；
    - 核心 `src/task-center/local-executor.ts` / 会话响应增量补充 `cwdRelativeToWorktree?: string`（相对 `worktree` 的安全相对路径），Rust 结合 `worktree` 重新做 `realpath` 校验，修复 Monorepo 子目录续接落回根目录的既有偏差；
    - 交出前先校验引擎 `terminalHandoff` 能力与所选终端 `nativeResume` 能力：已验证支持的终端（`terminal` AppleScript、`iterm` 专用 AppleScript 等）直跑续接，未支持原生命令注入的终端诚实标为 `copyOnly`（打开目录 + 一键复制续接命令），不盲目交出后卡死。
- **Git 客户端（仅确证 Git 工作区时显示，兼容 linked worktree 的 `.git` 文件）**：
  - `fork`、`tower`、`github-desktop`、`sourcetree`。

### 3.2 API 兼容演进与前端交互（严守 `desktop/DESIGN.md`）
- **兼容演进**：保留旧 `available_external_apps() -> Vec<&'static str>`，新增 `list_external_apps() -> Vec<ExternalAppDescriptor>`（含 `id / category / label / openFile / openDirectory / gotoLine / gotoColumn / nativeResume / gitRootOnly`）；支持探测失败后重试刷新。
- **全链路行列号贯通**：扩展 `desktop/src/links.ts` 的 `FileRef` 保留 `column?: number`（同步更新单测），扩展 `file-editor-host.ts` 增加 `getCaret(): { line: number; column?: number } | null`，Diff 仅对有效新侧行号（`newLine`）带行跳转（删除文件/历史快照自动降级为打开文件或复制路径）。
- **独立模块与 UI**：
  - `desktop/src/external-apps.ts`：静态能力目录、偏好拆分为 `preferredEditorApp` / `preferredTerminalApp` / `preferredDirectoryApp`、路径复制与 `OpenTarget` 构造。
  - `desktop/src/ui/context-menu.ts`：通用桌面右键菜单，复用 `session-switch.ts` 的 `pointInSafeTriangle()` 与 `popover-position.ts` 的 `applyFixedViewportCoords()`，支持靠近右缘时子菜单向左翻转展开、键盘上下左右/Escape、滚动关闭，以及打开瞬间冻结目标防止流式重绘漂移。
  - 入口覆盖：会话顶栏紧凑「打开 ⌄」Split Button（窄屏收为图标+菜单）、工作台文件树、Diff 文件列表/头、文件 Tab 工具栏、回复文件路径链接右键、项目 `⋯` 菜单；`⌘⇧R` 仅在可信本机且有有效目标时定位访达。

---

## 4. 模块 ②：双通道本地端口感知与原生浏览器预览

### 4.1 双通道端口感知（`desktop/src/preview-ports.ts` + `desktop/src-tauri/src/local_ports.rs`）
- **通道 1 · 会话输出 URL 提取**：
  - 在 SSE 增量流合并完成后按 step 尾部解析（绝不扫 DOM、不扫用户输入/隐藏推理），处理跨 chunk、ANSI 转义、中英文尾部标点与快照重连替换；
  - 严格 URL 校验（拒绝内嵌 userinfo）、支持 `[::1]`，对 `0.0.0.0` / `[::]` 标记为监听地址并仅在可信本机点击时归一化为回环目标；
  - 动态排除当前实际核心端点（含 7420 / 17420–17460 / 动态核心端口）与 Armil 开发前端地址；输出只产生候选项，不自动访问或探测。
- **通道 2 · 本机 `LISTEN` 端口扫描（仅可信本机前台按需执行）**：
  - 首版采用 `lsof`（单次机器解析枚举当前用户可见 TCP `LISTEN`，再批量查候选 PID 的 `cwd` 与父 PID），在独立 Rust 后台单飞执行，10–30s 缓存、硬超时与进程回收、输出体积上限；无权限优雅返回部分结果，绝不提权，**严禁改动既有 `core_supervisor.rs` 的 Sidecar 精确回环身份校验**。
  - 置信度分级：
    - `high`：监听进程真实 `cwd` 位于当前 Worktree 内（含 Monorepo 子目录）；
    - `medium`：父进程树归属或与本会话输出端口吻合；
    - `unknown`：共享 pnpm/turbo 守护进程、`cwd` 不可读、Docker Desktop（`com.docker.backend`）等，归入折叠次级分组「本机其他端口」，不外传进程命令行或全机端口清单。
- **顶栏入口**：无端口时显示克制 24px Reicon 预览图标按钮；有端口时单入口收拢展示（如 `:5173 ⌄`），点击切换端口或直接打开预览；快捷键 `⌘⌥B` 按物理 `event.code === 'KeyB'` 处理防 macOS Option 字符冲突。

### 4.2 浏览器预览分期演进（先独立原生窗，再实验性内嵌）
- **核心架构**：前端 `workbench.ts` / `ui/preview-host.ts` 管理逻辑预览状态与控制栏，Rust `preview_webview.rs` 通过 `PreviewRegistry` 独立管理原生实例、非持久化隔离存储（macOS 13.5+ 兼容）、导航白名单与清理钩子。
- **S4a · 首版稳定交付：独立原生预览窗（`WebviewWindow`）**：
  - 避开当前 `Cargo.lock` 锁定 `wry 0.57.0` 的子 WebView 已知缺陷（0.57.1 焦点/拖放、0.57.2 热更新文件面板、0.57.4 坐标）与原生层级遮挡问题；
  - 由可信主界面侧工作台「预览控制 Tab」管理地址栏、后退/前进/刷新、端口切换、视口尺寸预设（`自适应 / 桌面 1280 / 平板 768 / 手机 390`，按真实窗口内容区设置尺寸）、置顶开关与系统浏览器打开；**不向不可信网页注入 Armil 控制脚本**；
  - 统一接入窗口关闭、切主机、断开连接、`notifications.rs` 主窗恢复与 `app_updater.rs` 原地更新前冻结/销毁预览实例；首版限 1 个活跃原生预览实例，URL 偏好仅保存安全 origin 与视口预设（不存 query/fragment/userinfo）；生产版探索仅对预览实例设置公共 `WKWebView.isInspectable` 供 Safari Develop 调试。
- **S4b · 截图添加到对话 & 静态 HTML 沙箱隔离预览**：
  - 截图经 `with_webview` 在主线程调 macOS `WKWebView.takeSnapshotWithConfiguration:completionHandler:` 异步生成 PNG/JPEG（限像素、校 ≤ 5 MiB），二次核验 `host + generation + workItem + stage/attempt` 一致后才经 `ComposerAttachments.add()` 加入草稿（按钮明确为「截图添加到对话」，绝不自动发送）；
  - 静态 HTML 预览走无 IPC、禁 JS、非持久化、真实响应头 `CSP sandbox` 隔离渲染，文件 Tab 遇到 `.html/.htm` 提供「静态预览」按钮。
- **S4c · 实验性工作台内嵌子 WebView（门控演进）**：
  - 仅在核实兼容升级 `wry ≥ 0.57.4`、完成计数租约 `PreviewOverlayCoordinator` 及真实签名包多屏/输入法/浮层/更新实测通过后，再以实验开关启用并逐步升级默认体验。

---

## 5. 分波实施计划与 Feature Map 归属

因 `cockpit-workbench-and-inputs.md`（剩 356 B）与 `desktop-shell-and-ux.md`（剩 849 B）逼近 10 KiB 上限：
- **Open in… 前端模块**归属 `cockpit-workbench-and-inputs.md`（适度精简旧描述腾出余量）；
- **浏览器预览与端口发现前端模块**新建独立 Active 切片 `docs/feature-map/features/cockpit-preview-and-ports.md` 并登记到 `docs/feature-map/README.md`；
- **新增 Rust 源码**继续由 `desktop-shell-and-ux.md`（`desktop/src-tauri/src/**`）拥有，其他切片通过 `touches + anchors` 关联。

### 执行波次（严格串行可写委派 + 每波主控验证）
1. **Wave 1（S0 + S1a/S1b/S1c）**：Tauri ACL/命令清单/WebView 校验基座 + `open_external.rs` 可信应用注册表/统一风险分类/IDE 行列跳转/Git 客户端 + `session_terminal.rs` 多终端能力矩阵 + 核心 `cwdRelativeToWorktree` 修复 + Rust & 核心单测。
2. **Wave 2（S2 + S3a）**：`external-apps.ts` + `links.ts` 列号 + `file-editor-host.ts` `getCaret()` + `ui/context-menu.ts` + 会话顶栏「打开 ⌄」Split Button & 4 入口右键 + `preview-ports.ts` 通道 1 输出 URL 提取 & `scopedPreview` + 顶栏 `:port ⌄` 入口 + 桌面 DOM 单测。
3. **Wave 3（S3b + S4a）**：`local_ports.rs` 非 root `lsof` 端口扫描归属 + `preview_webview.rs` 独立原生预览窗与 `PreviewRegistry` 生命周期（含通知聚焦/更新退出清理/IPC 拒绝测试）+ `ui/preview-host.ts` & `workbench.ts` `WorkbenchPreviewTab` + 桌面构建与全套单测。
4. **Wave 4（S4b + Feature Map + 全量回归）**：`WKWebView` 异步截图添加到对话 + 静态 HTML 沙箱隔离预览 + 新建 `cockpit-preview-and-ports.md` 切片 + 全量 `pnpm map:check` / `pnpm test` / `pnpm --filter agent-os-desktop build` / `cargo test`；并汇报 `wry` 升级可行性以决定是否追加 S4c。
