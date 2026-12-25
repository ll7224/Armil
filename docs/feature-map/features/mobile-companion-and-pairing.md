---
id: mobile-companion-and-pairing
title: 移动端伴侣、多主机切换、远端 Mac 配对与推送中继
status: active
group: platform
summary: 主机稳定身份、双作用域设备令牌（mobile_cockpit / remote_desktop）、二维码与配对串、SSE 隔离、热缓存摘要、防休眠与推送中继
keywords: [mobile, ios, armil, multi-host, remote-desktop, host-identity, pairing, qr, token, device, tailscale, keep-awake, caffeinate, push, relay, desktop-only, host-admin-only]
owns:
  - src/task-center/auth.ts
  - src/task-center/host-identity.ts
  - src/task-center/device-route-policy.ts
  - src/task-center/host-keep-awake.ts
  - src/task-center/tailscale-probe.ts
  - src/task-center/push-relay.ts
  - desktop/src/actor-format.ts
  - desktop/src/qr.ts
  - desktop/src/desktop-activity.ts
  - desktop/src/ui/mobile-settings.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - isDeviceAllowedRoute
      - DESKTOP_ONLY
      - HOST_ADMIN_ONLY
      - /api/v1/auth/pair
      - /api/v1/auth/pair/challenge
      - /api/v1/auth/devices
      - /api/v1/host/identity
      - /api/v1/host/remote-policy
      - /api/v1/host/summary
      - /api/v1/host/keep-awake
      - /api/v1/notifications/push
      - /api/v1/desktop/activity
  - file: src/task-center/main.ts
    anchors:
      - buildLivePushCandidate
  - file: src/task-center/db.ts
    anchors:
      - device_tokens
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-mobile-actor
tests:
  - tests/mobile-companion-core.test.mjs
  - tests/cockpit-delegation-http.test.mjs
  - tests/multi-host-core.test.mjs
  - tests/desktop-mobile-pairing.test.mjs
specs:
  - docs/superpowers/specs/2026-12-08-mobile-companion-core-api-design.md
  - docs/superpowers/specs/2026-12-08-desktop-mobile-pairing-design.md
  - docs/superpowers/specs/2026-12-11-armil-ios-multi-agent-handoff.md
  - docs/superpowers/specs/2026-12-17-multi-host-switching-and-remote-mac-design.md
---

# 移动端伴侣、多主机切换、远端 Mac 配对与推送中继

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - 主机稳定身份与远端策略：`HostIdentityService` 持久化 128-bit 随机 `hostId` 与可读别名（`GET/PATCH /api/v1/host/identity`，`center:token reset-host-identity`），以及目标机管理员维护的 `remote_policy`（`allowedProjectRoots` 与 `permissionModeCap`）。
  - 双主体、双作用域令牌：`aos_*`（`admin`）与每设备独立 `aos_dev_*`（`mobile_cockpit` → `mobile:<deviceId>`、`remote_desktop` → `desktop:<deviceId>`），经 `device-route-policy.ts` 正向白名单 + 对象级模板校验 + SSE 事件投影严格隔离（`403 DESKTOP_ONLY` / `403 HOST_ADMIN_ONLY`）。
  - 2 分钟一次性配对：按 `scope` 独立轮换，手机端保留 4 字段最小二维码负载，远端 Mac 提供 `armil-pair:v1:` 配对串与 `GET /api/v1/auth/pair/challenge/:id` 精确状态轮询。
  - 热缓存轻量摘要 `GET /api/v1/host/summary`（1.5s TTL + 事件/身份失效，无同步 `pmset` 阻塞）、家机防休眠（`caffeinate -i -s -w <pid>`）与多主机 Push Relay（默认 `includeHostName: false`，支持 `&host=<hostId>` 深链接与 ntfy UTF-8 JSON 发布）。
- **明确不管（Non-goals）**：
  - 不做公网暴露或自建中转服务器（远端访问依赖用户本机 Tailscale Serve TLS）。
  - 不在 Core 耦合 Apple Developer 私有推送证书。
  - 任何设备令牌绝不越权读取工厂实体（含全局 SSE）、修改宿主机凭据/Hook/账号策略或跨出管理员预授权项目根目录。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **HTTP 层正向白名单 + 对象级与 SSE 投影隔离**：`src/task-center/device-route-policy.ts` 按 `scope` 精确枚举放行端点（`mobile_cockpit` 拒绝 `403 DESKTOP_ONLY`，`remote_desktop` 拒绝 `403 HOST_ADMIN_ONLY`）；通用工作项/技能/介入/委派路由额外校验 `template === 'session'`；`GET /api/v1/events` 对设备令牌经 `projectTaskEventForDevice` 过滤并下发 `event: sync` 续传水位，绝不泄漏工厂实体。
2. **令牌轮换不连坐设备**：默认 `pnpm center:token rotate` 只轮换 `admin_tokens`，绝不吊销 `device_tokens`；仅 `--all` 或 `reset-host-identity --revoke-devices` 才全量吊销。
3. **机主接管身份兼容**：本机驾驶舱写操作审计记真实 `auth.actor`（`admin` / `mobile:<deviceId>` / `desktop:<deviceId>`），接管所有权与打断归属校验统一认可机主集合，并经 `actorLabels` 下发最小设备显示名。
4. **宿主机信任边界**：`remote_desktop` 仅可操作已有项目或在 `remote_policy.allowedProjectRoots` 内新增/检查/重定位无 Hook 项目，绝不改 `worktree` 生命周期钩子、账号安全策略、Push 目标/密钥/脱敏，亦受 `permissionModeCap` 约束；设备读取引擎目录必须经 `engine-view-projector.ts` 脱敏。
5. **零孤儿防休眠进程**：`HostKeepAwakeService` 必须绑定 `-w <pid>`，摘要路径使用异步缓存 `cachedSummaryStatus()` 不阻塞事件循环。
6. **推送隐私与向后兼容**：Push Relay 默认脱敏且 `includeHostName` 默认 `false`；中文标题走 ntfy UTF-8 JSON 投递避开 Node Header `ERR_INVALID_CHAR`；`/api/v1/*` 与手机 4 字段二维码保持严格向后兼容。

## 3. 端到端代码导航（Code Map）

- **桌面 UI**：
  - `desktop/src/ui/mobile-settings.ts`（扫码出码、Tailscale 探测、已配对设备盘点与吊销、防休眠开关、Push Relay 配置与测试）。
  - `desktop/src/qr.ts`（纯本地内联 SVG 二维码，Version 1–10 上限 213 字节）、`desktop/src/desktop-activity.ts`（15s 活跃心跳）。
  - `desktop/src/ui/cockpit.ts`（`data-mobile-actor` 展示远端设备发言来源）。
- **API 契约与 HTTP 路由**：
  - `src/task-center/device-route-policy.ts`（双作用域正向白名单、`checkDeviceRouteAccess`、`projectTaskEventForDevice`）。
  - `src/task-center/http.ts`：`/api/v1/auth/{whoami,pair,pair/challenge,pair/challenge/:id,devices,devices/me,rotate}`、`/api/v1/host/{identity,remote-policy,summary,keep-awake}`、`/api/v1/notifications/push*`、`/api/v1/desktop/activity`。
- **核心服务**：
  - `src/task-center/host-identity.ts`（`HostIdentityService`、`RemoteHostPolicy`、敏感路径与权限上限守卫）。
  - `src/task-center/auth.ts`（`AdminTokenStore` 双作用域鉴权、配对挑战隔离与状态查询、`DEVICE_TOKEN_REVOKED` / `INVALID_TOKEN` / `PAIRING_SCOPE_MISMATCH`）。
  - `src/task-center/host-keep-awake.ts`、`src/task-center/tailscale-probe.ts`、`src/task-center/push-relay.ts`。
  - `main.ts::buildLivePushCandidate` → `extractCockpitPushCandidate`：全量放开时，Agent 控制的子会话仅以文本提出的方向题交回主 Agent，不向用户推送。仍待回答的卡片、人工接管和安全审批照常通知。
- **持久化**：
  - SQLite `device_tokens`（v72 含 `scope` 与 `(scope, platform)` 联合约束）、`pairing_challenges`（含 `scope`）、`mobile_host_settings`（含 `host_identity` / `remote_policy`，见 `src/task-center/db.ts`）。

## 4. 运行时如何到达（How to Reach It）

- **前置条件**：启动本机核心与桌面端（管理员令牌）；真实跨网配对需本机运行 Tailscale Serve 代理至核心端口。
- **用户视角入口**：
  - 驾驶舱顶栏菜单点「配对手机…」或设置页进入「移动端」，点击生成 2 分钟一次性二维码/文字码。
  - 在同一页面切换防休眠开关、配置 Push Relay 并点击「发送测试推送」、或在设备列表行内二次确认吊销单台设备。
- **关键观察点**：`GET /api/v1/health` 含 `capabilities.mobilePairing / keepAwake / pushRelay`；手机令牌调用 `POST /api/v1/core/restart` 或 `GET /api/v1/setup` 必须返回 `403 DESKTOP_ONLY`。

## 5. 如何驱动与验证（How to Drive & Verify）

- **Core 与桌面端全套自动化单测**：
  ```bash
  pnpm exec tsx --test tests/mobile-companion-core.test.mjs tests/desktop-mobile-pairing.test.mjs tests/cockpit-delegation-http.test.mjs
  ```
- **API 权限边界快速实测**：用配对生成的 `aos_dev_*` 分别请求 `GET /api/v1/cockpit`（200）与 `POST /api/v1/core/restart`（403 `DESKTOP_ONLY`），吊销后确认返回 `401 DEVICE_TOKEN_REVOKED`。
- **CLI 应急验证**：`pnpm center:token devices` 核对设备列表与最后活跃时间。

## 6. 活坑记录（Gotchas）

- **移动端操作接管中会话触发 `409`** → 若接管所有权硬编码比对 `stage.takeover?.by !== 'admin'`，则 `mobile:<deviceId>` 调用 `/interrupt` 或审批会失败 → 驾驶舱机主操作必须以机主主体集合判断归属，同时保留真实 `mobile:<deviceId>` 审计轨迹（`tests/mobile-companion-core.test.mjs`）。
- **桌面端开着前台看会话时手机仍收到轰炸推送** → 缺少活跃心跳上报或窗口失焦状态未同步 → 依赖 `DesktopActivityHeartbeat` 每 15s 上报 `/api/v1/desktop/activity` 驱动 60s 静默窗，改动主窗口挂载流程时不可漏掉 `activityHeartbeat.start()` / `stop()`。
