---
id: mobile-companion-and-pairing
title: 移动端伴侣接入、配对、防休眠与推送中继
status: active
group: platform
summary: 双主体令牌与 DESKTOP_ONLY 权限隔离、2 分钟一次性二维码与 Tailscale 配对、家机防休眠及脱敏 Push Relay
keywords: [mobile, ios, armil, pairing, qr, token, device, tailscale, keep-awake, caffeinate, push, relay, desktop-only]
owns:
  - src/task-center/auth.ts
  - src/task-center/host-keep-awake.ts
  - src/task-center/tailscale-probe.ts
  - src/task-center/push-relay.ts
  - desktop/src/qr.ts
  - desktop/src/desktop-activity.ts
  - desktop/src/ui/mobile-settings.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - isDeviceAllowedRoute
      - DESKTOP_ONLY
      - /api/v1/auth/pair
      - /api/v1/auth/pair/challenge
      - /api/v1/auth/devices
      - /api/v1/host/keep-awake
      - /api/v1/notifications/push
      - /api/v1/desktop/activity
  - file: src/task-center/db.ts
    anchors:
      - device_tokens
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-mobile-actor
tests:
  - tests/mobile-companion-core.test.mjs
  - tests/desktop-mobile-pairing.test.mjs
specs:
  - docs/superpowers/specs/2026-12-08-mobile-companion-core-api-design.md
  - docs/superpowers/specs/2026-12-08-desktop-mobile-pairing-design.md
  - docs/superpowers/specs/2026-12-11-armil-ios-multi-agent-handoff.md
---

# 移动端伴侣接入、配对、防休眠与推送中继

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 双主体令牌与审计身份：桌面管理员 `aos_*`（`actor: 'admin'`）与每设备独立令牌 `aos_dev_*`（`actor: 'mobile:<deviceId>'`），仅存 SHA-256 哈希；支持单设备随时吊销与 `center:token devices / revoke-device`。
  - 2 分钟一次性配对码与纯本地内联 SVG 二维码、Tailscale Serve 探测与配置指引。
  - 家机防休眠管理（`caffeinate -i -s -w <pid>` 随核心同生共死，附 AC 电源状态读取）。
  - 通用 Push Relay（`ntfy / Bark / Webhook`）：默认脱敏、支持测试推送、经桌面窗口聚焦 15s 活跃心跳驱动 60s 桌面活跃期手机静默。
  - 面向独立开源 iOS 端（`armil-ios`）的稳定 `/api/v1/*` 协议契约与 `armil://session/<id>` 深链接。
- **明确不管（Non-goals）**：
  - 不做公网暴露或自建中转服务器（远端访问依赖用户本机 Tailscale Serve TLS）。
  - 不在 Core 耦合 Apple Developer 私有推送证书。
  - 移动端绝不操作工厂门禁、引擎/密钥写入与核心重启。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **HTTP 层机械权限隔离**：`src/task-center/http.ts` 经 `isDeviceAllowedRoute` 白名单控制 `auth.kind === 'device'`，所有未放行端点（工厂门禁、核心重启、接入/密钥配置、引擎增删改、配对出码、他机吊销）一律返回 `403 DESKTOP_ONLY`，不得仅靠前端隐藏按钮。
2. **令牌轮换不连坐手机**：默认 `pnpm center:token rotate` 只轮换 `admin_tokens`，绝不吊销 `device_tokens`；仅 `--all` 才全量吊销。
3. **机主接管身份兼容**：本机驾驶舱写操作审计记真实 `auth.actor`（`admin` 或 `mobile:<deviceId>`），但接管所有权校验必须认可两者同属机主集合，防止手机审批/打断触发误报 `409`。
4. **零孤儿防休眠进程**：`HostKeepAwakeService` 必须绑定 `-w <pid>`，确保核心异常退出后系统自动回收 `caffeinate`。
5. **推送脱敏与 SSRF 防护**：Push Relay 默认脱敏，关闭脱敏须桌面端行内二次确认；目标 URL 必须经 `validatePushRelayUrl` 拦截非法/内网地址。
6. **iOS `/api/v1/*` 向后兼容**：所有驾驶舱与多引擎接口变更只能做增量字段扩展，不得破坏既有路径、状态码与必填字段语义。

## 3. 端到端代码导航（Code Map）

- **桌面 UI**：
  - `desktop/src/ui/mobile-settings.ts`（驾驶舱「配对手机…」与设置 → 「移动端」共用视图：扫码出码、Tailscale 探测、已配对设备盘点与单台行内确认吊销、防休眠开关、Push Relay 配置与测试）。
  - `desktop/src/qr.ts`（纯本地内联 SVG 二维码生成，零外网依赖）、`desktop/src/desktop-activity.ts`（窗口聚焦 15s 活跃心跳）。
  - `desktop/src/ui/cockpit.ts`（`data-mobile-actor` 展示手机端发言来源）。
- **API 契约与 HTTP 路由**：
  - `src/task-center/http.ts`：`isDeviceAllowedRoute`、`/api/v1/auth/{whoami,pair,pair/challenge,devices,devices/me,rotate}`、`/api/v1/host/keep-awake`、`/api/v1/notifications/push`、`/notifications/push/test`、`/api/v1/desktop/activity`。
- **核心服务**：
  - `src/task-center/auth.ts`（`AdminTokenStore` 双主体鉴权、60s 节流 `touchDeviceLastSeen`、`DEVICE_TOKEN_REVOKED` 错误码）。
  - `src/task-center/host-keep-awake.ts`（`HostKeepAwakeService` + `pmset` 电源解析）、`src/task-center/tailscale-probe.ts`（`probeTailscaleServe`）、`src/task-center/push-relay.ts`（`PushRelayService`、`extractCockpitPushCandidate`、`armilDeepLink`）。
- **持久化**：
  - SQLite `device_tokens`、`pairing_challenges`、`mobile_host_settings`（见 `src/task-center/db.ts`）。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：启动本机核心与桌面端（管理员令牌）；真实跨网配对需本机运行 Tailscale Serve 代理至核心端口。
- **用户视角入口**：
  - 驾驶舱顶栏菜单点「配对手机…」或设置页进入「移动端」，点击生成 2 分钟一次性二维码/文字码。
  - 在同一页面切换防休眠开关、配置 Push Relay 并点击「发送测试推送」、或在设备列表行内二次确认吊销单台设备。
- **关键观察点**：`GET /api/v1/health` 含 `capabilities.mobilePairing / keepAwake / pushRelay`；手机令牌调用 `POST /api/v1/core/restart` 或 `GET /api/v1/setup` 必须返回 `403 DESKTOP_ONLY`。

## 5. 如何驱动与验证（How to Drive & Verify）

- **Core 与桌面端全套自动化单测**：
  ```bash
  npx tsx --test tests/mobile-companion-core.test.mjs tests/desktop-mobile-pairing.test.mjs
  ```
- **API 权限边界快速实测**：用配对生成的 `aos_dev_*` 分别请求 `GET /api/v1/cockpit`（200）与 `POST /api/v1/core/restart`（403 `DESKTOP_ONLY`），吊销后确认返回 `401 DEVICE_TOKEN_REVOKED`。
- **CLI 应急验证**：`pnpm center:token devices` 核对设备列表与最后活跃时间。

## 6. 活坑记录（Gotchas）

- **移动端操作接管中会话触发 `409`** → 若接管所有权硬编码比对 `stage.takeover?.by !== 'admin'`，则 `mobile:<deviceId>` 调用 `/interrupt` 或审批会失败 → 驾驶舱机主操作必须以机主主体集合判断归属，同时保留真实 `mobile:<deviceId>` 审计轨迹（`tests/mobile-companion-core.test.mjs`）。
- **桌面端开着前台看会话时手机仍收到轰炸推送** → 缺少活跃心跳上报或窗口失焦状态未同步 → 依赖 `DesktopActivityHeartbeat` 每 15s 上报 `/api/v1/desktop/activity` 驱动 60s 静默窗，改动主窗口挂载流程时不可漏掉 `activityHeartbeat.start()` / `stop()`。
