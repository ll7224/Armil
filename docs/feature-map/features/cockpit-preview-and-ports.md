---
id: cockpit-preview-and-ports
title: 会话服务端口与浏览器预览
status: active
group: cockpit
summary: 合并服务端口，本机独立窗预览 HTTP(S) 或静态 HTML，截图加入对话草稿；远端回环只复制
keywords: [preview, ports, localhost, loopback, browser, scopedPreview, lsof, PreviewRegistry, static-html, sandbox, 预览, 端口, 视口, 截图, 草稿]
owns:
  - desktop/src/preview-ports.ts
  - desktop/src/preview-bridge.ts
  - desktop/src/ui/preview-host.ts
touches:
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - sessionOpen.sync
      - sessionOpen.shortcut
      - sessionOpen.reset
      - sessionOpen.preview.openLink
      - sessionOpen.previewHost.mount
      - sessionOpen.previewHost.closeTab
      - sessionOpen.previewHost.fileControl
  - file: desktop/src/ui/session-open.ts
    anchors:
      - data-session-preview
      - showPreview
      - previewScopeKey
      - mergeServices
      - data-wb-static-preview
  - file: desktop/src/attachments.ts
    anchors: [ComposerAttachments, MAX_IMAGE_BYTES, MAX_ATTACHMENTS_PER_MESSAGE]
  - file: desktop/src/workbench.ts
    anchors:
      - WorkbenchPreviewTab
      - previewTabId
  - file: desktop/src/cockpit.css
    anchors:
      - .session-preview-entry
      - .wb-preview
      - .wb-static-preview
  - file: desktop/src-tauri/src/local_ports.rs
    anchors:
      - list_local_ports
      - fn sample
      - fn confidence
  - file: desktop/src-tauri/src/preview_webview.rs
    anchors:
      - PreviewRegistry
      - check_preview_url
      - allows_navigation
      - preview_open_static_html
      - preview_capture_screenshot
      - freeze_and_close_all
      - preview-state-changed
  - file: desktop/src-tauri/src/preview_webview/static_html.rs
    anchors: [StaticDocument, Content-Security-Policy]
  - file: desktop/src-tauri/src/lib.rs
    anchors:
      - trusted_main_handler
      - apply_app_update_and_relaunch
  - file: desktop/src/hosts.ts
    anchors:
      - isLocalHostContext
  - file: desktop/src/main.ts
    anchors:
      - connectionGeneration
tests:
  - tests/desktop-preview-ports.test.mjs
  - tests/desktop-preview-host-dom.test.mjs
  - tests/desktop-native-open.test.mjs
  - tests/desktop-cockpit-workbench-dom.test.mjs
  - tests/desktop-cockpit-session-stream-dom.test.mjs
  - tests/desktop-multi-host.test.mjs
  - tests/cockpit-workbench-files-http.test.mjs
  - tests/cockpit.test.mjs
probes:
  - desktop/src-tauri/examples/preview_webkit.rs
specs:
  - docs/superpowers/specs/2026-12-23-desktop-open-in-and-browser-preview-design.md
---

# 会话服务端口与浏览器预览

## 1. 功能边界

顶栏聚合会话输出与本机 TCP LISTEN 两类线索。可信同机 Tauri 的「预览」Tab 控制一个独立原生窗口，可预览 HTTP(S) 服务或工作台 HTML 文本，截图加入当前对话草稿。浏览器调试态只开网页新标签，远端仅复制服务地址。内嵌子 WebView 未启用。文件外部打开与菜单见[工作台](./cockpit-workbench-and-inputs.md)。

## 2. 架构不变量与防漂移红线

- 不扫 DOM、用户输入、工具入参或隐藏推理。输出只产生候选，不发请求、不探活、不自动导航。拒绝 userinfo，排除当前核心和 Sidecar 的实际端口及开发前端 1420，不整段屏蔽候选范围。
- `scopedPreview` 在点击时复核 `isLocalHostContext`。远端、设备令牌、未确认隧道不能借正文链接或菜单打开本机回环；公网网页保持系统浏览器行为。通配监听地址只在可信点击时转为对应回环，复制保留原地址。
- `PreviewScope` 绑定 hostId、connectionGeneration、workItemId、stageId、attempt 与 coreUrl。切换、卸载或断开即作废旧结果并回收原生窗；仅按主机保存安全 origin 和视口，不存路径、查询、片段、用户信息、置顶状态或端口清单。
- 仅可信同机、在线、可见的 Tauri 主界面触发采样。首次进入、回前台、展开菜单或面板按需刷新；面板可见时每 15 秒检查一次。非 root 的 `lsof` 与 `ps` 共享 2.3 秒 / 512 KiB 预算，强杀并回收超时进程。单飞缓存原始采样 12 秒，强刷间隔至少 2 秒；归属与排除按每次请求重算。采样不参与 Sidecar 身份校验。
- 原生实例由 Rust 命名 `preview-*`，非持久化存储，无 IPC 授权，拒绝弹窗与下载。动态创建、导航、重定向复用 `check_preview_url`，拒绝内部来源与非 HTTP(S)。控制栏只在 main，页面不注入控制脚本；`preview-state-changed` 仅发给 main。
- 静态文档仅来自 `sessionFile()` 已加载的完整文本，优先未保存草稿（含空串），不触发写盘。截断或超过 2 MiB 不开窗。不传核心令牌，不改 `/files/raw` 的图片限制和 Bearer 鉴权。静态状态只回传脱敏文件名，不向前端暴露临时 URL；端口采样排除桌面进程自己的监听。
- 截图不阻塞关窗；请求与回执均复核作用域、实例、修订和草稿余量，导航或上下文变化即丢弃。图片非空、≤ 5 MiB，复用 `ComposerAttachments.add` 即时上传，最多 10 个附件，**不自动发送**。

## 3. 端到端代码导航

- `desktop/src/main.ts` 注入连接代次；`desktop/src/ui/cockpit.ts` 在会话渲染时调用 `sessionOpen.sync`，离开时 `sessionOpen.reset`。
- `desktop/src/preview-ports.ts`：`PreviewPorts.update` 按轮次、step 和输出字段复用索引，快照替换移除旧候选。`mergePreviewPorts` 保留输出的协议和多条路由，同端口匹配至少 medium；其次为当前工作区 high、祖先归属 medium。unknown 仅进折叠组。`scopedPreview` 统一校验菜单、地址栏和正文链接。
- `desktop/src/ui/session-open.ts`：`sync` / `scan` 复核作用域与可见性，`showPreview` 复用工作台菜单。`desktop/src/preview-bridge.ts` 封装 IPC、定向事件和跨连接串行清理。`desktop/src/ui/preview-host.ts` 管理控制栏、服务分组、原生状态同步和偏好；`workbench.ts` 的 `previewTabId()` 对应唯一预览 Tab。切到其他 Tab 仅隐藏，关闭或被 12 Tab 上限淘汰才释放窗口。
- [桌面壳](./desktop-shell-and-ux.md) 的 `local_ports.rs` 批量读取监听 PID、父链和 cwd。真实目录在工作区内才直接归属；共享守护进程、Docker、缺少 cwd 退回 unknown。只交付端口、回环 URL、监听标记、置信度和可选短进程名。`preview_webview.rs` 管导航、历史、内容区尺寸和冻结；`lib.rs` 接入主窗关闭、退出和应用更新。
- `PreviewHost.fileControl` → `openStaticHtml` → `preview_open_static_html`。`StaticDocument` 只在 `127.0.0.1:0` 服务单份内存文本，严格匹配 Host 与随机路径 GET。真实 CSP 响应头启用 sandbox，禁脚本、外链、表单，只许内联样式与 data 图片/字体。按实例锁定精确 URL；换文档或跨模式换窗，关闭、切机、冻结时立即撤销监听。
- `PreviewHost.capture` → `PreviewBridge.captureScreenshot` → `preview_capture_screenshot`。二进制回执前 17 字节为实例与修订（小端 u64）、格式（1 PNG / 2 JPEG），只有后续图片字节转为 File。

## 4. 运行时如何到达

在会话工作区启动开发服务，点顶栏 `:5173` 或按 `⌘⌥B` 打开预览；已有窗口时快捷键聚焦。下拉菜单可切服务、复制或交系统浏览器。无主组候选时点预览图标输入地址，或手动展开「本机其他端口」。在控制 Tab 切视口、置顶、后退/前进、刷新；关闭原生窗后仍可在面板重新打开。切到远端确认仅能复制，正文回环链接也不能本机打开。

打开 `.html` / `.htm`，修改后点「静态预览」，确认显示草稿且文件仍未保存。静态栏标识文件名、脚本与外链禁用，隐藏历史和外部打开。点相机「截图添加到对话」，检查输入框附件；在地址栏回车或点服务切回动态网页。

## 5. 如何驱动与验证

```bash
pnpm exec tsx --test tests/desktop-preview-ports.test.mjs tests/desktop-preview-host-dom.test.mjs tests/desktop-native-open.test.mjs tests/desktop-cockpit-workbench-dom.test.mjs tests/desktop-cockpit-session-stream-dom.test.mjs tests/desktop-multi-host.test.mjs tests/cockpit-workbench-files-http.test.mjs tests/cockpit.test.mjs
(cd desktop/src-tauri && cargo test)
(cd desktop/src-tauri && cargo run --example preview_webkit && cargo run --example preview_webkit -- --noise)
pnpm build
pnpm --filter agent-os-desktop build
pnpm map:check
pnpm test
```

实机核对亮暗与 600px 窄窗；点击 `http://[::]:3030/docs` 打开 IPv6 回环地址，复制保留原监听地址。检查桌面 1280×800、平板 768×1024、手机 390×844 的逻辑内容区；切机、关主窗与更新前不可遗留窗口。macOS 探针验证脚本不能改写标题，普通页产出 PNG，高细节页触发 JPEG 回退。

## 6. 活坑记录

- 流式端口残留短前缀 → 将每个 chunk 当完整 URL → 重读未闭合尾部，快照更换时按新内容替换（`tests/desktop-preview-ports.test.mjs`）。
- macOS Option 改变字符 → `event.key` 不一定是 B → 使用物理 `KeyB` 与 Meta+Alt，避开组字与阻断弹窗。
- 切机时旧关闭误伤新窗 → 主界面共享一个原生槽位 → 串行执行旧打开、旧关闭、新打开；按实例号与修订序号过滤迟到事件，开窗回执前的重定向也要对账（`tests/desktop-preview-host-dom.test.mjs`）。
- 原始 302 `Location` 与导航回调不完全相同 → macOS WebKit 可能先剥离 userinfo → 对命令原串与 `on_navigation` 收到的每个有效目标都严格校验。直接输入及网页直接导航带 userinfo 会被拒绝；已剥离的重定向可能继续到合规 URL。不能把导航回调当作原始响应头过滤器。
