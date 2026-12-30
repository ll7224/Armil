---
id: desktop-shell-and-ux
title: 桌面端原生外壳、连接、通知与视觉渲染规范
status: active
group: platform
summary: Tauri 原生桥、独立预览窗、HTML 沙箱与截图、连接切换、会话滚动与 WKWebView 验收
keywords: [desktop, tauri, rust, keychain, updater, release, deep-link, notification, scroll, design, css, wkwebview, fonts, icon, connect, PreviewRegistry]
owns:
  - desktop/src-tauri/src/**
  - desktop/src/main.ts
  - desktop/src/app-updater.ts
  - desktop/src/sidecar-core.ts
  - desktop/src/hosts.ts
  - desktop/src/credentials.ts
  - desktop/src/deep-link.ts
  - desktop/src/notifications.ts
  - desktop/src/env.d.ts
  - desktop/src/ui/connect.ts
  - desktop/src/ui/host-switcher.ts
  - desktop/src/ui/dom.ts
  - desktop/src/ui/icons.ts
  - desktop/src/ui/session-log-scroll.ts
touches:
  - file: desktop/src/cockpit.css
    anchors:
      - .cockpit-composer
      - .session-workspace
      - .session-log
      - .cockpit-sidebar
      - .is-nav-collapsed
  - file: desktop/src-tauri/build.rs
    anchors: [preview_open_static_html, preview_capture_screenshot]
  - file: desktop/src-tauri/objc/preview_webview.m
    anchors: [armil_preview_capture, takeSnapshotWithConfiguration]
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - class CockpitApp
      - sessionLogKey
  - file: desktop/DESIGN.md
    anchors:
      - Geist
tests:
  - tests/desktop-app-updater.test.mjs
  - tests/desktop-native-dialogs.test.mjs
  - tests/desktop-session-log-scroll.test.mjs
  - tests/desktop-quiet-rendering.test.mjs
  - tests/desktop-core-switch-dom.test.mjs
  - tests/desktop-multi-host.test.mjs
  - tests/desktop-native-open.test.mjs
  - tests/desktop-preview-host-dom.test.mjs
  - tests/desktop-cockpit-terminal-dom.test.mjs
  - tests/sidecar-core-bootstrap.test.mjs
  - tests/desktop-cockpit-markdown-c.test.mjs
  - tests/desktop-popover-positioning-dom.test.mjs
probes:
  - scripts/probes/cockpit/quiet-webkit.sh
  - desktop/src-tauri/examples/preview_webkit.rs
specs:
  - docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md
  - desktop/DESIGN.md
  - desktop/PRODUCT.md
  - docs/superpowers/specs/2026-12-17-multi-host-switching-and-remote-mac-design.md
  - docs/superpowers/specs/2026-12-23-desktop-open-in-and-browser-preview-design.md
---

# 桌面端原生外壳、连接、通知与视觉渲染规范

## 1. 功能边界

- **Tauri 2 macOS 外壳**：钥匙串（`agent-os.task-center`）、`CoreSupervisor` 托管 Sidecar（`sidecar_core_status / ensure_sidecar_core / stop_sidecar_core`）、`armil://session/<id>` 与 `agent-os://task/<id>` 深链、`UNUserNotificationCenter` 通知与聚焦、白名单应用/终端、独立预览窗、本地 CLI 只读探测与 `restart_local_launchd_core`。
- **AppUpdater**：GitHub Release `latest.json`、系统代理、60s 零字节失速保护与断点续传、SHA-256/可选 Ed25519、`codesign --verify --deep --strict` 与同签名者校验、APFS `renamex_np(RENAME_SWAP)` 原子换包。运行中旧包退至 `.armil-update-retired/<pid>/bundle`，支持管理员兜底与独立退避重启。
- **多主机**：`HostRegistry` 按机绑定 `keychainAccount` + `credentialRevision`，防异步 401 误删。`switchHost()` 原子切换 SSE、心跳和偏好；`scopedOpener` / `scopedSessionTerminal` / `scopedPreview` 限制远端本机能力。`armil://session/<id>?host=`、`armil://host?host=` 与通知 `hostId` 支持跨机路由。
- **呈现**：`SessionLogScroll` 管贴底与阅读锚定。遵守 [DESIGN.md](../../../desktop/DESIGN.md) 的 90/10 中性色、4px 栅格、Reicon 18/1.5/24 与 Markdown 方案 C「对话」排版及代码块复制。业务视图归驾驶舱切片。

## 2. 架构不变量与防漂移红线

1. **行内确认**：禁止 `window.confirm` / `alert` / `prompt`（WKWebView 静默取消），见 `tests/desktop-native-dialogs.test.mjs`。
2. **令牌零明文落盘**：管理员令牌只进 macOS 钥匙串，绝不写入 `localStorage`、URL 参数或日志；Rust 本地 CLI 探测绝不向外吐出真实凭据值。
3. **禁止对会话轮次启用 `content-visibility: auto`**：WKWebView 原生滚动锚定不补偿占位高度撑开，会造成成段跳动；`.session-log` 保持关闭 `overflow-anchor`，全部滚动由 `SessionLogScroll` 接管。
4. **视觉**：遵循 `desktop/DESIGN.md`，禁嵌套卡片、多余分割线、装饰渐变与冗余解释；次要控件按意图显现，多级菜单保留开关延时与安全三角区。
5. **本地字体满足 CSP `self`**：仅使用经 `pnpm desktop:fonts` 本地打包的 `Geist` / `Geist Mono`，禁止运行时请求外部 CDN 字体。
6. **签名与钥匙串稳定性**：`pnpm desktop:build` 优先使用带 Apple Team ID 的 `Apple Development` 证书签名，避免每次构建改变 `cdhash` 导致钥匙串反复弹授权。
7. **主 WebView 专属 IPC**：`capabilities/` 仅授权 `webviews: ["main"]`；`trusted_main_handler` 再验标签与来源。增删命令须同步 `build.rs`、`generate_handler!`、`main-commands.json`。

## 3. 端到端代码导航

- **Tauri 2 Rust 原生桥（`desktop/src-tauri/src/`）**：
  - `lib.rs` 注册命令与生命周期。`core_supervisor.rs` 管托管核心与钥匙串自愈；`app_updater.rs` 管换包重启。另见 `main.rs`、`notifications.rs`、`open_external.rs`、`session_terminal.rs`、`local_cli.rs`。
  - [服务预览](./cockpit-preview-and-ports.md)：`local_ports.rs` 独立单飞采样，不参与核心身份校验。`preview_webview.rs` 的 `PreviewRegistry` 只管一个无 IPC 的无痕 `preview-*` 窗。静态模式由 `preview_webview/static_html.rs` 提供内存回环文档、真实 CSP sandbox 与一次性路径；换模式销毁旧窗。主窗关闭、退出和换包前 `freeze_and_close_all`，仅更新失败解冻。通知聚焦和预览事件都指向 `main`。
  - `objc/preview_webview.m`：WebKit 历史、动态页公开检查接口、主线程异步截图。后台只传递 CGImage，限边 2400px，PNG 超 5 MiB 转 JPEG 再校验。Rust 返回二进制前复核实例、修订与冻结。
  - `open_external/discovery.rs` + `objc/app_discovery.m`：LaunchServices 发现与 Bundle/CLI 复验。终端打开目录不交出会话；续接按 `cwdRelativeToWorktree` 校验子目录，Terminal/iTerm2 原生续接，其余返回 `copyOnly`。
- **桌面前端底座（`desktop/src/`）**：
  - `main.ts`（启动迁移、首次即开即用拉起内置核心、原子 `switchHost` 与深链/通知 `hostId` 路由）、`app-updater.ts`（一键自更新控制器、运行中会话行内确认拦截与单横幅投影）、`sidecar-core.ts`、`hosts.ts`（`HostRegistry`、CSP 端点校验、远端配对兑换与轻探）、`credentials.ts`、`deep-link.ts`、`notifications.ts`。
  - `ui/cockpit.ts`：侧栏默认 268px，主机、接入、技能与主题不随列表刷新。收起后工具转顶栏；≤820px 覆盖，821–1279px 开工作台临时收起，手动偏好独立。
  - `ui/connect.ts`（管理员令牌 / 远端 Mac 配对双模式）、`ui/host-switcher.ts`（主机切换器与添加远端 Mac 弹层）、`ui/dom.ts`、`ui/icons.ts`、`ui/session-log-scroll.ts`。
- **样式与设计真源**：
  - `desktop/src/cockpit.css`（`.cockpit-composer` / `.session-workspace` / `.session-log`）、`desktop/src/styles.css`、`desktop/DESIGN.md`、`desktop/.impeccable/design.json`。

## 4. 运行时如何到达

- `pnpm desktop:dev` 启动 Tauri + Vite；`pnpm desktop:build` 签名打包到 `desktop/src-tauri/target/release/bundle/macos/`，`pnpm app:deploy` 部署。
- 无令牌进入连接画面；已保存核心可留空令牌重连。长会话初始贴底，上翻后流式输出不抢位置。本机按 `⌘⌥B` 预览已启动的服务，或在 HTML 文件工具栏打开静态预览。相机只加草稿，关主窗同步关闭预览窗。

## 5. 如何驱动与验证

- **前端底座与守卫单测**：`pnpm exec tsx --test` 加上方 `tests` 文件。
- **实窗**：`sh scripts/probes/cockpit/quiet-webkit.sh "$(mktemp -d)" scroll-child 1440 900` 跑主子滚动，`compose-dark` 检查输入焦点。
- **前端类型与打包检查**：`pnpm --filter agent-os-desktop build`。
- **原生**：在 `desktop/src-tauri` 跑 `cargo test`、`cargo run --example preview_webkit`，追加 `-- --noise` 验证 JPEG 回退。
- **视觉与滚动**：JSDOM 无真实盒模型。排版、弹窗定位、折行与滚动必须在浏览器或 macOS WKWebView 实测亮暗及 600px 窄窗。

## 6. 活坑记录

- **切回本机报 os error 35 或首屏超时** → 慢响应被误判 → 握手与首探共用 40 秒，可取消；核验 PID 与管理员后首屏另限 30 秒（`sidecar-core-bootstrap`）。
- **中宽窗打开工作台后空白** → 导航与分隔条隐藏后内容落入零宽列 → 折叠态只留一个内容格，WKWebView 以 1024px 宽复验。
- **长会话跳动或被拉回底部** → WKWebView 不补偿占位变化，按离底距离回写 `scrollTop` 也会抢位置 → 由 `SessionLogScroll` 按滚轮/按键意图脱底并保持视口顶边锚点；离屏 `document.hidden` 不出帧，须用可见窗口实测（`tests/desktop-session-log-scroll.test.mjs`）。
- **自签名证书重新构建仍每次弹钥匙串授权** → 无 Apple Team ID 时钥匙串按构建 `cdhash` 登记 `partition_id` → 用免费 Apple ID 在 Xcode 生成带 Team ID 的 `Apple Development` 证书签名，可用 `security dump-keychain -a` 核对 `partition_id`。
- **`tauri dev` 下无法触发自定义协议深链接** → macOS 仅对写入 `.app/Contents/Info.plist` 的打包应用路由 `agent-os://` 与 `armil://`，验证深链接与原生通知权限必须测打包 `.app`。
- **公开发布的安装包带出开发者身份** → `pnpm desktop:build` 默认用 Apple Development 证书签名，`codesign -dvv` 能读出证书里的开发者邮箱与 Team ID → 对外 Release 用 `APPLE_SIGNING_IDENTITY=- pnpm desktop:build` 做 ad-hoc 构建，再 `hdiutil create -format UDZO` 打 DMG；产物未公证且仅 arm64，下载后需在「系统设置 → 隐私与安全性」允许打开或 `xattr -dr com.apple.quarantine`。
