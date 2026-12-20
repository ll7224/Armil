---
id: desktop-shell-and-ux
title: 桌面端原生外壳、连接、通知与视觉渲染规范
status: active
group: platform
summary: Tauri 2 Rust 原生桥（钥匙串/原地自更新/深链接/macOS 通知/外部打开）、连接切换、会话滚动锚定及 DESIGN.md 视觉与 WKWebView 验收约束
keywords: [desktop, tauri, rust, keychain, updater, release, deep-link, notification, scroll, design, css, wkwebview, fonts, icon, connect]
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
  - tests/desktop-core-switch-dom.test.mjs
  - tests/desktop-multi-host.test.mjs
  - tests/sidecar-core-bootstrap.test.mjs
  - tests/desktop-cockpit-markdown-c.test.mjs
  - tests/desktop-popover-positioning-dom.test.mjs
  - tests/desktop-ui.test.mjs
specs:
  - desktop/DESIGN.md
  - desktop/PRODUCT.md
  - docs/superpowers/specs/2026-12-17-multi-host-switching-and-remote-mac-design.md
---

# 桌面端原生外壳、连接、通知与视觉渲染规范

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - **Tauri 2 macOS 原生外壳**（`desktop/src-tauri/src/`）：macOS 钥匙串读写令牌（`agent-os.task-center`）、`CoreSupervisor` 内嵌 Sidecar Core 托管（`sidecar_core_status / ensure_sidecar_core / stop_sidecar_core`）、`AppUpdater` 应用内原地自更新（GitHub Release `latest.json` 检查、系统代理 + 60s 零字节失速保护断点续传、`SHA-256`/可选 Ed25519 校验、`codesign --verify --deep --strict` 与同签名者校验、APFS `renamex_np(RENAME_SWAP)` 原子换包 + 运行中旧包退役至 `.armil-update-retired/<pid>/bundle`、管理员提权兜底与独立退避重拉起）、`armil://session/<id>` 与 `agent-os://task/<id>` 深链接、macOS 原生 `UNUserNotificationCenter` 通知桥与点击聚焦、白名单外部应用/终端拉起、本地 CLI 只读探测与 `restart_local_launchd_core`。
  - **连接、多主机切换与凭证管理**：`HostRegistry` 管理多台 Mac 主机列表（每台绑定独立 `keychainAccount` + `credentialRevision` 防异步 401 误删），`switchHost()` 原子切换活跃 SSE、桌面心跳与偏好作用域；`scopedOpener` / `scopedSessionTerminal` 双层收口远端本机外壳能力；支持 `armil://session/<id>?host=`、`armil://host?host=` 与原生通知 `hostId` 跨机路由。
  - **会话日志滚动引擎**：`SessionLogScroll` 统一处理进入贴底、向上阅读即刻脱底、视口顶边元素锚点保持与点击重绘不跳动。
  - **全局视觉系统与资产**：严格遵守 [DESIGN.md](../../../desktop/DESIGN.md)（苹果极简、90/10 中性色、Geist 本地字体、4px 硬栅格、Reicon 18/1.5/24、Markdown 方案 C「对话」排版与代码块复制）。
- **明确不管（Non-goals）**：
  - 各具体业务视图的领域状态机归对应驾驶舱切片。
  - 工厂大厅 `desktop/src/ui/app.ts` 归 [deprecated-factory-and-coordination.md](./deprecated-factory-and-coordination.md)（仅在 `main.ts` 保留切换接线）。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **严禁浏览器原生弹窗**：`desktop/src/` 内**禁止调用** `window.confirm` / `alert` / `prompt`（WKWebView 静默按取消处理），由 `tests/desktop-native-dialogs.test.mjs` 机械守卫；一律改用界面内行内确认。
2. **令牌零明文落盘**：管理员令牌只进 macOS 钥匙串，绝不写入 `localStorage`、URL 参数或日志；Rust 本地 CLI 探测绝不向外吐出真实凭据值。
3. **禁止对会话轮次启用 `content-visibility: auto`**：WKWebView 原生滚动锚定不补偿占位高度撑开，会造成成段跳动；`.session-log` 保持关闭 `overflow-anchor`，全部滚动由 `SessionLogScroll` 接管。
4. **视觉设计强制铁律**：所有新增或修改的界面与组件必须严格遵循 `desktop/DESIGN.md`（禁止大框套小框/嵌套卡片/多余分割线/装饰性渐变霓虹/冗余副标题解释文字；次要控件按意图显现；多级菜单带开启/关闭延时与安全三角区）。
5. **本地字体满足 CSP `self`**：仅使用经 `pnpm desktop:fonts` 本地打包的 `Geist` / `Geist Mono`，禁止运行时请求外部 CDN 字体。
6. **签名与钥匙串稳定性**：`pnpm desktop:build` 优先使用带 Apple Team ID 的 `Apple Development` 证书签名，避免每次构建改变 `cdhash` 导致钥匙串反复弹授权。

## 3. 端到端代码导航（Code Map）

- **Tauri 2 Rust 原生桥（`desktop/src-tauri/src/`）**：
  - `lib.rs`（全部 `#[tauri::command]` 导出）、`core_supervisor.rs`（内置托管核心与钥匙串自愈）、`app_updater.rs`（应用内原地自更新与原子换包重启）、`main.rs`、`notifications.rs`、`open_external.rs`、`session_terminal.rs`、`local_cli.rs`。
- **桌面前端底座（`desktop/src/`）**：
  - `main.ts`（启动迁移、首次即开即用拉起内置核心、原子 `switchHost` 与深链/通知 `hostId` 路由）、`app-updater.ts`（一键自更新控制器、运行中会话行内确认拦截与单横幅投影）、`sidecar-core.ts`、`hosts.ts`（`HostRegistry`、CSP 端点校验、远端配对兑换与轻探）、`credentials.ts`、`deep-link.ts`、`notifications.ts`。
  - `ui/connect.ts`（管理员令牌 / 远端 Mac 配对双模式）、`ui/host-switcher.ts`（主机切换器与添加远端 Mac 弹层）、`ui/dom.ts`、`ui/icons.ts`、`ui/session-log-scroll.ts`。
- **样式与设计真源**：
  - `desktop/src/cockpit.css`（`.cockpit-composer` / `.session-workspace` / `.session-log`）、`desktop/src/styles.css`、`desktop/DESIGN.md`、`desktop/.impeccable/design.json`。

## 4. 运行时如何到达（How to Reach It）

- **开发预览**：`pnpm desktop:dev`（拉起 Tauri 窗口 + Vite 热更）或仅起前端构建 `pnpm --filter agent-os-desktop build`。
- **打包签名与本地安装**：`pnpm desktop:build`（产物在 `desktop/src-tauri/target/release/bundle/macos/`）或一站部署 `pnpm app:deploy`。
- **关键观察点**：无令牌打开进入连接画面；已保存核心点击「切换核心」允许令牌留空重连；打开长会话进入即停在最新一轮，滚轮轻滑上翻立即停止贴底且流式输出不把视口拽回底部。

## 5. 如何驱动与验证（How to Drive & Verify）

- **前端底座与守卫单测**：
  ```bash
  npx tsx --test tests/desktop-native-dialogs.test.mjs tests/desktop-session-log-scroll.test.mjs tests/desktop-core-switch-dom.test.mjs tests/desktop-cockpit-markdown-c.test.mjs tests/desktop-popover-positioning-dom.test.mjs tests/desktop-ui.test.mjs
  ```
- **前端类型与打包检查**：`pnpm --filter agent-os-desktop build`。
- **Rust 单测（有 Rust 工具链时）**：在 `desktop/src-tauri` 执行 `cargo test`。
- **真实视觉与滚动验收（关键！）**：JSDOM 无真实盒模型布局，凡涉及 CSS 排版、弹窗定位、折行遮挡或滚动行为，**必须**在真实浏览器或打包 macOS WKWebView 窗口（覆盖常规亮/暗模式与 600px 窄窗）下目视/量测验收。

## 6. 活坑记录（Gotchas）

- **会话列表进入停在中间或上滚成段跳动（近千像素）** → 对已结束轮次加 `content-visibility: auto` 后 WKWebView 滚动锚定不补偿，且按离底距离回写 `scrollTop` 会把用户拽回底部 → 严禁轮次用 `content-visibility`，统一交由 `SessionLogScroll` 按滚轮/按键意图脱底并按视口顶边锚点保持；用离屏窗口测 WKWebView 会因 `document.hidden === true` 不出帧，必须用可见（可透明不吃鼠标）窗口实测（`tests/desktop-session-log-scroll.test.mjs`）。
- **点击确认类按钮毫无反应且核心未收请求** → 使用了 `window.confirm` 在 Tauri macOS WKWebView 中静默返回 `false` → 一律界面内行内确认（`tests/desktop-native-dialogs.test.mjs`）。
- **自签名证书重新构建仍每次弹钥匙串授权** → 无 Apple Team ID 时钥匙串按构建 `cdhash` 登记 `partition_id` → 用免费 Apple ID 在 Xcode 生成带 Team ID 的 `Apple Development` 证书签名，可用 `security dump-keychain -a` 核对 `partition_id`。
- **`tauri dev` 下无法触发自定义协议深链接** → macOS 仅对写入 `.app/Contents/Info.plist` 的打包应用路由 `agent-os://` 与 `armil://`，验证深链接与原生通知权限必须测打包 `.app`。
- **公开发布的安装包带出开发者身份** → `pnpm desktop:build` 默认用 Apple Development 证书签名，`codesign -dvv` 能读出证书里的开发者邮箱与 Team ID → 对外 Release 用 `APPLE_SIGNING_IDENTITY=- pnpm desktop:build` 做 ad-hoc 构建，再 `hdiutil create -format UDZO` 打 DMG；产物未公证且仅 arm64，下载后需在「系统设置 → 隐私与安全性」允许打开或 `xattr -dr com.apple.quarantine`。
