# 桌面端（Armil）：移动端配对、设备治理、家机控制与品牌统一设计（M-DESK-01 ~ M-DESK-05）

- **所属仓库**：`cheese-agent-os`（`desktop/`，Tauri 2 + TypeScript Web 界面）
- **状态**：已完成（M-DESK-01 ~ M-DESK-05 已落地并通过终验）
- **前置依赖**：Core 后端能力 [2026-12-08-mobile-companion-core-api-design.md](./2026-12-08-mobile-companion-core-api-design.md)
- **视觉规范**：严格遵循 [desktop/DESIGN.md](../../../desktop/DESIGN.md)（90/10 中性灰与单一强调色、18/16/14px Geist + Geist Mono、4px 栅格、1.5x 留白、零标语副标题、零嵌套盒与多余分割线、Reicon 18/1.5/24、严禁 `window.confirm/alert/prompt`、CSP 仅 `self`）

---

## 一、定位与入口复用策略

桌面端在本体系中的职责不是重做移动界面，而是作为 **家机主控台与信任根（Root of Trust）**：
1. 负责「**Mac 出码**」签发 2 分钟一次性配对码（二维码 + 同屏可读文字码），让手机零门槛扫码或手输配对；
2. 负责盘点并随时单独吊销已配对的移动设备（审计标识 `mobile:<deviceId>`）；
3. 负责家机防休眠（`caffeinate -i -s`）与通用推送中继（Push Relay）配置，并上报桌面活跃心跳以支撑 60 秒推送静默；
4. 明确并守住产品边界：工厂三道门禁审批留在桌面端，移动端仅承接本机驾驶舱（`executor: local`）日常协作与工具审批。

### 既有架构复用（零新增顶层导航栏）
完全沿用 `desktop/src/ui/processes-settings.ts`（进程治理）已验证的双入口复用模式：
1. **新建复用视图模块**：`desktop/src/ui/mobile-settings.ts`
2. **入口 A（驾驶舱快捷弹窗）**：在 `desktop/src/ui/cockpit.ts` 顶栏菜单中紧邻「本机进程治理…」（`:1592`）增加一项 **`配对手机…`**（`data-open-mobile-pairing`），点击打开圆角 `24px`、内边距 `36px` 的模态弹窗，无需离开驾驶舱即可出码配对或管理设备。
3. **入口 B（工厂设置分页）**：在 `desktop/src/ui/lobby.ts` 的 `SettingsTab` 与 `SETTINGS_TABS` 新增 **`['mobile', '移动端']`**，在 `desktop/src/ui/app.ts` 的 `settingsContent()` 中复用同一视图模块。

---

## 二、切片设计（M-DESK-01 ~ M-DESK-05）

### M-DESK-01：配对手机（Mac 出码 + Tailscale Serve 状态探测）

#### 1. 交互流程
- 点击「生成配对二维码」调用 `POST /api/v1/auth/pair/challenge`：
  - **在线可直连（已检测到 `tailscale.serveUrl`）**：
    - 在单层浅灰表面区居中渲染纯本地内联 SVG 二维码（200×200px，零外部图片/CDN，满足 CSP `default-src 'self'`；使用极简无依赖 TypeScript QR 矩阵编码器落于 `desktop/src/qr.ts`）。
    - 二维码下方以 `Geist Mono 18px` 并排展示：
      - `endpoint`（如 `https://mac-studio.tail1234.ts.net`）+ 一键复制；
      - 8 位一次性文字配对码（如 `K7M4-9X2Q`，供手机端「手动配对」使用）+ 一键复制；
      - 实时倒计时（`1:59` 递减至 `0:00` 后自动置灰二维码并显示「重新生成」主按钮）。
  - **未检测到 Tailscale Serve（`tailscale.serveUrl` 为空）**：
    - 不隐藏配对能力，但以平实状态行如实提示缺失项（遵循 `PRODUCT.md` 如实呈现系统状态原则）：
      - 未安装 Tailscale 或未开启 Serve 时，展示一条可直接复制的本机配置命令：`tailscale serve --bg http://127.0.0.1:7420` + 「重新检测」按钮；
      - 同时仍支持生成配对码用于局域网/本机调试（显示 `http://127.0.0.1:7420` 仅限本机提示）。
- **配对成功即时反馈**：
  - 桌面端既有 SSE 订阅（或 2s 短轮询，仅在配对码存活期间）检测到新设备入库后，立即收起失效二维码并显示简洁回执（如 `已配对：iPhone 16 Pro · mobile:dev_8f3a1c2b`），同步刷新下方设备列表。

---

### M-DESK-02：已配对移动设备盘点与单台吊销

- **数据来源**：`GET /api/v1/auth/devices`。
- **视觉结构（严守 `DESIGN.md` 单层扁平与无分割线）**：
  - 每台设备占一行（`surface` 底色、`12px` 圆角、`8px` 间距，无横线分割）：
    - 左侧：设备名（`16px medium`，如 `iPhone 16 Pro`）+ 单行元数据（`14px Geist Mono`，`mobile:dev_8f3a1c2b · iOS 0.1.0 · 最近活跃 2 分钟前`）。
    - 右侧：按意图显现/清晰的「吊销」按钮；点击后采用**行内二次确认**（「取消」/「确认吊销」，严禁 `window.confirm`），确认后调用 `DELETE /api/v1/auth/devices/:deviceId`，该手机下一次请求立即收到 `401 DEVICE_TOKEN_REVOKED` 并清空钥匙串。
  - 审计透出联动：驾驶舱时间线/干预记录中已有的 `actor` 字段展示，当 `actor` 以 `mobile:` 开头时映射显示对应设备名（如 `来自 iPhone 16 Pro`），回退显示 `mobile:<短ID>`。

---

### M-DESK-03：家机防休眠、Push Relay 配置与 60 秒活跃心跳

#### 1. 家机防休眠区块
- 数据来源：`GET / PATCH /api/v1/host/keep-awake`。
- 展示内容：
  - 开关行：「阻止 Mac 休眠（`caffeinate -i -s`）」切换控件，即切即生效（无需重启核心）；
  - 电源状态提示：如实展示 `AC 供电` 或 `电池供电`（电池供电开启防休眠时展示温和中性提示「当前使用电池供电」，不用夸张红色警告）；
  - 非 macOS 核心返回 `supported: false` 时置灰并注明「仅 macOS 支持」。

#### 2. Push Relay 推送中继区块
- 数据来源：`GET / PATCH /api/v1/notifications/push` 与 `POST /api/v1/notifications/push/test`。
- 表单字段（单层扁平、4px 栅格、1.5x 留白，无冗长解释段）：
  - 通道选择：`关闭` / `ntfy` / `Bark` / `自定义 Webhook`；
  - 对应必填项：如 `ntfy` 的服务器地址（默认 `https://ntfy.sh`）、Topic 与可选访问令牌（密码框、已保存态只显示掩码、提交留空不覆盖）；
  - 隐私开关：「推送内容脱敏（默认开启）」——关闭脱敏切换为全文预览时，触发**界面内二次确认条**（明确提示将经由所选推送通道发送命令/摘要原文，确认后随 `confirmFullPreview: true` 提交）；
  - 操作行：「保存配置」（主按钮）+「发送测试推送」（次级按钮，返回可达状态与耗时）。

#### 3. 桌面活跃心跳（与 `CK-10` 通知去重协同）
- 在 `desktop/src/ui/app.ts` 监听窗口 `focus`、`pointerdown`、`keydown` 事件（仅在已连接支持 `capabilities.pushRelay` 的核心时启用）：
  - 窗口处于可见且聚焦状态，并且距上次用户交互 ≤ 30 秒时，每 **15 秒**节流发送一次 `POST /api/v1/desktop/activity`；
  - 失败静默忽略，绝不弹出报错干扰主界面；
  - 由此驱动 Core 的 **60 秒桌面活跃静默窗口**：用户在 Mac 前办公时，原生 macOS 通知（`desktop/src/notifications.ts`）正常接管，手机不重复响铃；离开 Mac 超过 60 秒后，Push Relay 自动把待审批/提问/待验收事件推送到手机。

---

### M-DESK-04：`desktop/PRODUCT.md` 产品边界更新（随代码落地同步更新）

在执行阶段完成 `M-DESK-01 ~ M-DESK-05` 并验收后，同步更新 `desktop/PRODUCT.md`：
1. 在「Capabilities and Constraints」新增移动端伴侣能力条目（Mac 出码 2 分钟配对、多设备独立吊销、`caffeinate` 防休眠、Push Relay 脱敏推送与 60s 桌面静默）；
2. 在「约束」第 97 行旁保持「门禁审批只能在桌面端操作」不变，并补充一句明确区分：「已配对移动端仅允许操作本机驾驶舱（`executor: local`）的会话对话、模型/权限控制、工具审批/提问与验收，Core 在 HTTP 层对工厂门禁与接入配置返回 `403`」；
3. 在「Brand Commitments」将产品名称更新为纯 **`Armil`**、应用图标更新为 **四级几何心榫（Keystone Joint）**（同步 `desktop/DESIGN.md` 头部 `name: Armil`）。

---

### M-DESK-05：桌面端应用名称与图标统一（纯 `Armil` + 四级几何心榫）

将 `cheese-agent-os` 桌面端对外可见品牌与 iOS 端彻底统一为纯 **`Armil`** 与 **心榫图标系统**，同时保留底层标识符与脚本兼容，避免影响存量钥匙串、通知权限与自动化链路。

#### 1. 应用名称、窗口标题与深链接（`desktop/src-tauri/tauri.conf.json`）
- `productName`：`"偃师"` → **`"Armil"`**（macOS 打包产物变为 `Armil.app`）；
- `app.windows[0].title`：`"偃师"` → **`"Armil"`**；
- `plugins.deep-link.desktop.schemes`：保留 `"agent-os"` 兼容既有链接，并列追加 `"armil"`（`["agent-os", "armil"]`）；
- **明确保留不变**：`identifier` 继续保持 `"local.agent-os.desktop"`（保护现有 macOS Keychain 管理员令牌、系统通知权限与 WKWebView 本地存储不丢失）；npm/Cargo 内部包名（`cheese-agent-os`、`agent-os-desktop`）、CLI 命令（`yanshi-collab`）与历史归档 Spec 不做破坏性重命名。

#### 2. 应用图标替换为心榫系统（`desktop/src-tauri/icons/` & `scripts/desktop-icon.ts`）
- 替换矢量源文件：
  - `desktop/src-tauri/icons/source/icon.svg` ← 替换为 **Ⅲ 轴测·枢** 亮色标准 1024×1024 源图（与 `/Users/Apple/code/armil/assets/icons/ios_app_icon_1024.svg` 保持同源）；
  - `desktop/src-tauri/icons/source/icon-dark.svg` ← 替换为 **Ⅲ 轴测·枢** 深色分层源图（与 `3_dark.svg` 同源，保留供 Icon Composer / macOS Liquid Glass 适配）；
- 运行既有脚本 `pnpm desktop:icon`（`scripts/desktop-icon.ts`），重新生成并规范化排序全部 7 个桌面图标产物（`32x32.png`、`64x64.png`、`128x128.png`、`128x128@2x.png`、`icon.png`、`icon.icns`、`icon.ico`）；更新 `scripts/desktop-icon.ts` 顶部注释指向 Armil 心榫源图。

#### 3. 桌面端 Web 界面品牌展示统一（纯 `Armil`，去除界面内「偃师」字样）
- `desktop/index.html`：`<title>` 改为 `Armil`；`<link rel="icon">` 替换为 **Ⅱ 平面·芯** 16×16 内联 SVG（纯本地 Data URI，符合 CSP `'self'`）。
- `desktop/src/ui/cockpit.ts`：
  - 左侧栏顶角 `.cockpit-rail-brand`（`:1553`）由文字 `偃` 替换为 **Ⅱ 平面·芯** 内联 SVG 徽标，`title` 改为 `Armil`；
  - 界面内文案（如通知授权提示 `:2355`、链接悬停标题 `:238` 等）统一替换为 `Armil`。
- `desktop/src/ui/connect.ts`（`:22-23`）与 `desktop/src/ui/lobby.ts`（`:44`）：主品牌名改为纯 `Armil`（去除 `偃师` 及多余副标题标签，符合 `DESIGN.md` 去副标题原则）。
- `desktop/src/ui/app.ts`（`:2199` 等面向用户的错误提示）：`请在偃师桌面应用中…` 改为 `请在 Armil 桌面应用中…`。

---

## 三、改动文件清单与验收矩阵

### 预计涉及文件（执行阶段）
- `desktop/src/qr.ts`（新增：零外部依赖本地 SVG QR 编码器，遵循 CSP `'self'`）
- `desktop/src/api.ts`（新增：配对挑战、设备列表/吊销、家机保活、Push Relay、桌面活跃心跳类型与方法）
- `desktop/src/ui/mobile-settings.ts`（新增：驾驶舱弹窗与设置分页共用的移动端管理视图）
- `desktop/src/ui/lobby.ts` / `desktop/src/ui/app.ts` / `desktop/src/ui/cockpit.ts` / `desktop/src/ui/connect.ts`（挂载设置分页 `mobile`、驾驶舱菜单入口、15s 活跃心跳及界面品牌统一为纯 `Armil` + 心榫图标）
- `desktop/src-tauri/tauri.conf.json`（`productName`、`windows[0].title` 改 `Armil`，`schemes` 并列追加 `armil`，保留 `identifier: "local.agent-os.desktop"`）
- `desktop/src-tauri/icons/source/{icon.svg,icon-dark.svg}`、`desktop/src-tauri/icons/*`、`scripts/desktop-icon.ts`、`desktop/index.html`（替换心榫图标并重新生成 7 个图标产物）
- `desktop/src/styles.css` / `desktop/src/cockpit.css`（按 `DESIGN.md` 补齐二维码容器、设备行与侧栏心榫图标样式，经 `impeccable detect` 校验 0 新增违规）
- `desktop/PRODUCT.md` / `desktop/DESIGN.md`（验收后补录能力、边界与 `Armil` 品牌约定）

### 验收项
1. **单测与图标生成**：QR SVG 编码器输出有效矩阵与容错；`api.ts` 错误码解析（`401/409/429`）；心跳节流逻辑（后台窗口不发、聚焦每 15s 最多一次）；`pnpm desktop:icon` 生成全部 7 个图标无报错且 `.icns` 确定性排序通过。
2. **真机/无头浏览器渲染验收（亮/暗/窄窗）**：
   - 核查 `配对手机…` 弹窗与 `设置 → 移动端` 分页无横向溢出、无嵌套框、无多余分割线、零标语副标题、字号严格 `14/16/18px`、间距严格 4px 倍数；
   - 核查倒计时归零自动置灰与重新生成、吊销与关闭脱敏的界面内二次确认（零 `window.confirm`）；
   - 核查连接页、驾驶舱侧栏顶角心榫徽标、大厅顶栏与窗口标题均已统一为纯 `Armil`（无残留「偃师」用户可见文案）。
3. **打包与联调闭环**：打包出 `Armil.app` 且既有 `local.agent-os.desktop` 钥匙串令牌免重登；用手机端 Armil 扫描桌面端屏幕上的真实 SVG 二维码完成配对 → 桌面端列表即时出现该 iPhone → 桌面端点「吊销」→ 手机端下一次刷新收到 `401` 并清空钥匙串。
