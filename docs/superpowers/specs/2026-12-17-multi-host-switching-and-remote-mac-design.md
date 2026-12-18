# 多主机切换与跨 Mac 远程驾驶舱跨端设计（`MH-CORE-01 ~ MH-IOS-04`）

- **所属仓库**：`cheese-agent-os`（`src/task-center/` Core 后端 + `desktop/` macOS Tauri 2 桌面端）；同步包含独立开源 iOS 客户端仓库 `armil-ios`（`/Users/Apple/code/armil`）的跨仓协议与改造交接契约
- **状态**：设计稿 v2（已吸收首轮异构架构与安全复核全部 P0/P1/P2 修订，待评审确认）
- **日期**：2026-12-17
- **协议基线**：`/api/v1/*`（`protocolVersion: 1`，全程严格增量向后兼容）
- **关联真源与前置 Spec**：
  - 领域术语真源：[CONTEXT.md](../../../CONTEXT.md)
  - 桌面视觉与交互铁律：[desktop/DESIGN.md](../../../desktop/DESIGN.md)
  - 活功能地图：[mobile-companion-and-pairing.md](../../feature-map/features/mobile-companion-and-pairing.md)、[desktop-shell-and-ux.md](../../feature-map/features/desktop-shell-and-ux.md)
  - 移动端 Core 协议基线：[2026-12-08-mobile-companion-core-api-design.md](./2026-12-08-mobile-companion-core-api-design.md)
  - 桌面端配对与家机管理：[2026-12-08-desktop-mobile-pairing-design.md](./2026-12-08-desktop-mobile-pairing-design.md)
  - iOS 多 Agent 交接基线：[2026-12-11-armil-ios-multi-agent-handoff.md](./2026-12-11-armil-ios-multi-agent-handoff.md)

---

## 一、背景、目标与阶段边界

### 1.1 问题背景
Armil（偃师）当前采用「单机常驻 Core（SQLite）+ Tailscale Serve HTTPS 直连 + 客户端（macOS / iOS）」架构，在「单台家机 + 一台手机」场景下已形成闭环，但在多台 Mac（例如**家里 Mac + 公司 Mac**）并行研发时存在四类断点：
1. **iOS 端单机绑定**：当前只能绑定一台 Mac，切换另一台 Mac 必须解绑重扫；多台 Mac 同推通知时标题看不出主机来源，点击深链接 `armil://session/<id>` 无法自动切机。
2. **macOS 桌面端缺少多机管理与安全配对**：
   - 虽然 macOS Keychain 底层已按 `coreUrl` 分存令牌，但界面只记最后 1 个地址，无主机列表与一键切换；
   - 跨 Mac 连接只能共享复制目标 Mac 唯一的管理员令牌（`aos_*`），既不便安全传递，又无法单台吊销或审计来源；
   - 驾驶舱实时连接强依赖返回工厂全量数据的 `GET /api/v1/snapshot`，全局 SSE `GET /api/v1/events` 也尚未对设备主体做服务端数据过滤；
   - 多处本机壳入口（工作台外部打开、Skill Finder、交出到本机终端等）未按远端核心身份收口。
3. **缺少稳定主机身份**：Core 目前无持久化 `hostId`（仅返回易变的 `os.hostname()`），主机改名或换 Tailscale 域名后客户端无法准确识别，也不利于后期多机聚合。

### 1.2 Phase 1 目标（本 Spec 范围）
围绕 **Tailscale Serve HTTPS** 直连，建立 Core、macOS、iOS 三端统一的 **「多主机绑定管理 + 单活一键切换」** 体系：
1. **Core 公共底座（`MH-CORE-01 ~ MH-CORE-04`）**：
   - 持久化 128-bit 稳定 `hostId` 与可自定义 `hostName`；
   - 将现有 2 分钟一次性配对码与 `device_tokens` 扩展支持 `remote_desktop` 作用域（审计为 `desktop:<deviceId>`），同时 100% 向下兼容 `aos_*` 管理员令牌与旧版 `mobile_cockpit` 手机令牌；
   - 补齐全局 SSE `GET /api/v1/events` 的设备主体数据级过滤与投影，以及资源对象级 `template === 'session'` 守卫；
   - 补齐 Push Relay 多主机可选标题（默认关闭以零隐私退化 + ntfy UTF-8 JSON 发布修复中文标题）与 `&host=<hostId>` 深链接，以及热缓存轻量 `/api/v1/host/summary` 摘要端点。
2. **macOS 桌面端（`MH-DESK-01 ~ MH-DESK-04`）**：
   - 改造驾驶舱实时连接脱离 `GET /api/v1/snapshot`（直接基于 `/api/v1/cockpit` 的 `latestEventSeq` 订阅过滤后的 `/api/v1/events`）；
   - 升级左下角核心连接浮层为「已保存主机列表 + 一键切换器」（含在线延迟与待办计数）；支持用 2 分钟一次性配对码添加远端 Mac；统一「远程连接与设备管理」面板；
   - 全面收口远端模式下的全部本机 Tauri 外壳命令（UI 隐藏 + 最终执行边界守卫）；打通原生通知 TS / Rust / Objective-C 全链路 `hostId` 透传与原子切机。
3. **iOS 伴侣端交接契约（`MH-IOS-01 ~ MH-IOS-04`）**：
   - 交付面向 `/Users/Apple/code/armil` 的完整协议与改造切片：Keychain 按主机隔离绑定（地址为凭证信任锚点）、多主机切换器与并发轻探、单活 SSE 切机与分桶缓存、单机 `401` 局部失效、以及带 `&host=<hostId>` 深链接自动切机。

### 1.3 明确非目标与 Phase 2 演进预留
- **明确放到 Phase 2 规划**：
  - 将多台 Mac 的会话混排在同一个跨机聚合侧栏 / Focus Stack 中同屏操作；
  - macOS 桌面端多窗口各自独立连接不同主机。
  - *预留设计*：本 Spec 固化的全局唯一 128-bit `hostId`、`GET /api/v1/host/summary`、以及双端按主机分桶的凭证与业务状态结构，使 Phase 2 跨机聚合无需破坏性重构。
- **架构永久非目标**：
  - 不自建公网中转服务器（依赖私有 Tailscale Serve HTTPS，亦兼容内网受控 HTTPS 反代与显式标为远端的 SSH 本地转发）；
  - 不做多核心 SQLite 同步、核心高可用或 Core-to-Core 跨机任务调度。

---

## 二、统一身份、诚实威胁模型与安全不变量

### 2.1 三类认证主体与诚实信任模型（Trust Tiers）

> **威胁模型声明（诚实边界）**：本机驾驶舱（`executor: local`）本质上在目标 Mac 上以机主真实 CLI 身份运行代码修改与工具命令。因此，任何获准对目标 Mac 发指令、审批命令或编辑源码的已配对设备（包括 `mobile_cockpit` 与 `remote_desktop`）均属于**机主本人的高信任个人设备**（前置条件：私有 Tailscale 网络 + 目标 Mac 本机显式出码授权）。HTTP 路由与作用域矩阵的目标是 **控制面最小权限、防横向治理提权、防未授权目录扩张与隔离工厂数据**，**不宣称仅靠 HTTP 路由即可替代操作系统级凭据沙箱**。

| 主体类型 | 令牌前缀 | 签发方式 | `AuthIdentity` / 审计 `actor` | 权限边界与控制面定位 |
|---|---|---|---|---|
| **本机管理员** | `aos_*` | 核心首次启动 / `center:token rotate`（单枚活跃） | `kind: 'admin'`, `actor: 'admin'` | **最高信任根**：目标 Mac 本机桌面端默认身份（亦兼容既有管理员直连），全权限含出码、吊销他机、项目根准入、Worktree Hook、引擎/凭据配置、工厂门禁 |
| **远端 Mac 桌面端** | `aos_dev_*` | 目标 Mac 本机出 2 分钟一次性配对码（`scope: 'remote_desktop'`） | `kind: 'device'`, `scope: 'remote_desktop'`, `platform: 'macos'`, `actor: 'desktop:<deviceId>'` | **已准入项目的完整远程驾驶舱研发**：针对目标 Mac 已准入项目（或管理员显式预授权根目录）的会话收发、审批、协作、Diff、工作台文件读写、Worktree/进程治理、防休眠、远程平滑重启受管 Core、60s 桌面活跃心跳；**机械拦截信任根管理、凭据/自定义命令/Hook 写入、任意宿主机目录扩张、终端交出与工厂数据**（返回 `403 HOST_ADMIN_ONLY`） |
| **移动伴侣（iOS）** | `aos_dev_*` | 目标 Mac 本机出 2 分钟二维码/配对码（`scope: 'mobile_cockpit'`） | `kind: 'device'`, `scope: 'mobile_cockpit'`, `platform: 'ios'\|'android'\|'other'`, `actor: 'mobile:<deviceId>'` | **随时随地指挥与审批**：严格维持 `M-CORE-01` 既有白名单与 `403 DESKTOP_ONLY` 错误码零回归，并同步获得全局 SSE 工厂数据过滤保护 |

### 2.2 十条不可违反的安全与兼容不变量

1. **服务端绑定 `scope` 与表级联合约束，杜绝客户端提权**：
   - `scope` 只能由目标 Mac 本机 `admin` 调用 `POST /api/v1/auth/pair/challenge` 时写入 `pairing_challenges.scope`（缺省 `'mobile_cockpit'`）。
   - `POST /api/v1/auth/pair` 兑换时强校验：
     - `challenge.scope === 'remote_desktop'` → 请求必须显式传 `scope: 'remote_desktop'` 且 `platform === 'macos'`，否则抛 `409 PAIRING_SCOPE_MISMATCH`（事务回滚、不消费挑战码、计入 IP 限流）；
     - `challenge.scope === 'mobile_cockpit'` → 请求若传 `scope === 'remote_desktop'` 或 `platform === 'macos'`，同样抛 `409 PAIRING_SCOPE_MISMATCH`（不消费原码）；旧版 iOS 不传 `scope` 且 `platform: 'ios'` 正常放行。
   - SQLite 表级 `CHECK` 约束机械保证 `(scope = 'remote_desktop' AND platform = 'macos') OR (scope = 'mobile_cockpit' AND platform IN ('ios', 'android', 'other'))`。
2. **禁止链式提权（Root of Trust 锁定在目标 Mac 本机）**：
   - `remote_desktop` 机械禁止调用 `POST /api/v1/auth/pair/challenge`、`GET /api/v1/auth/pair/challenge/:id`、`GET /api/v1/auth/devices`、`DELETE /api/v1/auth/devices/:otherId`、`POST /api/v1/auth/rotate`、`PATCH /api/v1/host/identity`。仅允许 `DELETE /api/v1/auth/devices/me` 自解绑。
3. **禁止远端自行建立宿主机可信工作区资格与持久化命令**：
   - **项目目录准入守卫**：`remote_desktop` 默认只能在目标 Mac 本机管理员**已添加的项目**内工作（允许改别名 `name`、重排侧栏顺序、查看/移除侧栏引用）；**禁止任意添加或重定位宿主机任意路径**（`POST /api/v1/cockpit/projects`、`POST /api/v1/cockpit/projects/inspect`、含 `workspaceDir` 的 `PATCH /api/v1/cockpit/projects/:id` 默认返回 `403 HOST_ADMIN_ONLY`）。
   - **可选的管理员预授权根目录白名单（`allowedRemoteProjectRoots`）**：若目标 Mac 管理员在 `mobile_host_settings('remote_policy')` 显式配置了规范化根目录列表（如 `["/Users/me/code"]`，经 `realpath` 解析且拒绝 `/`、`$HOME` 本身及系统敏感目录），才允许 `remote_desktop` 在白名单目录树内 `inspect / add / relocate`（含恢复隐藏项目），且**凡已配置 `worktree.setupCommand` 或 `cleanupCommand` 的项目一律禁止远端重定位**（防旧 Hook 在新目录执行，必须由本机管理员重新确认）。
   - **禁止修改 Hook、账号安全策略、引擎定义与凭据**：`PATCH /api/v1/cockpit/projects/:id` 对 `remote_desktop` 若包含 `worktree`（含 `null`）或 `accountPolicies`（防放宽 `blockRelays / pin / allowlist`）一律返回 `403 HOST_ADMIN_ONLY`；禁止 `/api/v1/setup*`、所有引擎写/排序/安装/登录/账号管理/手动状态变更刷新（`/engines/refresh`）及 `POST /api/v1/stages/:id/escape`。
   - **可选的远端权限模式上限（`remotePermissionCap`）**：`mobile_host_settings('remote_policy')` 支持目标机管理员按需配置远端权限上限（默认 `null` 表示跟随项目既有权限配置，与现有手机端保持一致；可收紧为 `'auto'` 或 `'default'`），开启上限后对会话创建、权限切换、交接与重试统一生效，阻止远端提升至 `bypassPermissions`。
4. **全链路工厂数据隔离（含 REST 对象级守卫与全局 SSE 投影）**：
   - 取消 `http.ts` 中 `verify()` 布尔回退构造 `admin` 的兼容分支，强制统一走 `tokens.authenticate(rawToken)`；
   - 任何带资源 ID 的写/读路由（`/work-items/:id/(retry|stop|resume)`、`/cockpit/interventions/:id/correct`、`/delegations/:id*`、`/cockpit/skills*` 的 `stageId`）必须在产生任何副作用前从数据库解析真实对象归属，校验 `template === 'session'` 与项目归属；
   - `GET /api/v1/events` 按 `AuthIdentity` 对历史补发与实时事件实施服务端正向白名单投影，未知事件类型与工厂实体事件一律丢弃。
5. **机主三方身份全链路一致**：
   - `isOwnerActor`、`session.ts:inputActor()`、`delegation-outcome.ts` 取消识别及 `http.ts` 全部原硬编码 `ADMIN_ACTOR` 处统一支持 `admin` / `mobile:*` / `desktop:*`；设备无权拉取 `/api/v1/auth/devices`，来源展示由服务端直接附带最小脱敏标签（`actorLabel` 或短 ID）。
6. **公开 `hostId` 绝不作为钥匙串凭证信任锚点**：
   - 已保存令牌**只允许发送到已验证绑定的规范化 `endpoint`**，绝不因为任意新 URL 宣称相同 `hostId` 就复用旧令牌；一次性配对兑换使用独立无 Bearer 请求；同 `hostId` 下 `admin` 与 `device` 凭证分槽隔离，不静默互相覆盖。
7. **未鉴权接口与推送隐私零退化**：
   - `GET /api/v1/health` 仅新增不透明 128-bit `hostId` 与 `capabilities` 布尔位，绝不暴露 `hostName` 或会话数；
   - Push Relay `includeHostName` 对存量与新建配置**一律默认 `false`**，仅在用户显式启用后才在标题/Webhook 中附带主机名；且 `remote_desktop` 对 Push Relay 仅开放只读查看、测试推送与调整桌面静默秒数，修改目标 `serverUrl` / `secret` / 关闭脱敏（`redacted: false`）锁定为 `admin`（`mobile_cockpit` 为向后兼容既有 M-CORE 契约保持原状）。
8. **特征探测先行与旧 Core/旧客户端双向兼容**：
   - 客户端先读 `/api/v1/health.capabilities` 再决定是否请求 `/host/summary` 或携带 `scope / includeHostName`（避开旧 Core `.strict()` 400 与旧白名单 `403 DESKTOP_ONLY`）；
   - 手机二维码 `qrPayload` 严格保留旧版最小 4 字段（确保远低于 `qr.ts` 213 字节上限），扩展元数据由配对响应返回。
9. **统一错误码与单机 `401` 局部失效**：
   - `http.ts` 对无效令牌统一返回 `401 { error, code: 'INVALID_TOKEN' }`（已吊销返回 `DEVICE_TOKEN_REVOKED`）；`desktop/src/sse.ts` 同步透出 `AuthError.code`；
   - 仅在目标 Core 明确返回 `401 INVALID_TOKEN | DEVICE_TOKEN_REVOKED` 且匹配发起时的 `{ profileId, credentialRevision }` 时才清除该单台主机令牌，绝不因网络错误/代理 401/配对码错误误删令牌，绝不连坐其他主机。
10. **本机壳命令双层防线 + 原子切机保护**：
    - `NativeOpener`、`SessionTerminal`、`core-sync.ts` 在**最终执行边界**统一校验 `isLocalCore`，而不仅靠 UI 隐藏；所有切机路径（含深链接、原生通知、解绑、恢复）统一经过未保存编辑确认与切机代次隔离。

---

## 三、Core 后端详细设计（`MH-CORE-01 ~ MH-CORE-04`）

> **模块防膨胀守则**：新增独立模块 `src/task-center/host-identity.ts`（主机身份与远端策略存储）与 `src/task-center/device-route-policy.ts`（三主体路由策略、资源级守卫与 SSE 设备投影），`http.ts` 仅作薄接线。

### MH-CORE-01：SQLite Migration `v72` 与 `HostIdentityService`

#### 1. 数据库迁移（`src/task-center/db.ts`，Migration `v72`）
当前 `LATEST_SCHEMA_VERSION = 71`。本迁移作为 `MIGRATIONS` 新条目交由 `openDatabase()` 既有框架执行（该框架已负责迁移前备份、核心锁、`BEGIN IMMEDIATE` 事务、外键检查与失败回滚，SQL 内部不重复嵌套事务；幂等性由 `PRAGMA user_version` 保障）：

```sql
-- v72：多主机远端桌面设备令牌（扩展 platform='macos'、scope 作用域与表级联合约束）
CREATE TABLE device_tokens_v72 (
  id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'macos', 'other')),
  scope TEXT NOT NULL DEFAULT 'mobile_cockpit'
    CHECK (scope IN ('mobile_cockpit', 'remote_desktop')),
  app_version TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  CHECK (
    (scope = 'remote_desktop' AND platform = 'macos')
    OR
    (scope = 'mobile_cockpit' AND platform IN ('ios', 'android', 'other'))
  )
);

INSERT INTO device_tokens_v72 (
  id, device_name, platform, scope, app_version, token_hash, created_at, last_seen_at, revoked_at
)
SELECT
  id, device_name, platform, 'mobile_cockpit', app_version, token_hash, created_at, last_seen_at, revoked_at
FROM device_tokens;

DROP TABLE device_tokens;
ALTER TABLE device_tokens_v72 RENAME TO device_tokens;
CREATE INDEX idx_device_tokens_active ON device_tokens(revoked_at, created_at);

ALTER TABLE pairing_challenges
  ADD COLUMN scope TEXT NOT NULL DEFAULT 'mobile_cockpit'
    CHECK (scope IN ('mobile_cockpit', 'remote_desktop'));
```

#### 2. 稳定主机身份与远端策略服务（`src/task-center/host-identity.ts`）
复用 `mobile_host_settings` 表存两项结构化配置：
1. **`key = 'host_identity'`**：
   ```ts
   export interface StoredHostIdentity {
     hostId: string;     // 128-bit 随机熵：host_<22位 base64url>，仅含 [A-Za-z0-9_-]
     customName: string; // 用户自定义显示名（<= 40 字符；空串表示回退系统主机名）
     createdAt: string;
     updatedAt: string;
   }
   ```
   - **并发一致初始化**：`ensure()` 执行 `INSERT OR IGNORE INTO mobile_host_settings ...` 后，**必须立即 `SELECT` 回读数据库中的获胜记录**并返回；若遇到损坏 JSON，抛出明确可诊断错误而非静默覆盖生成新 ID。
   - **单一真相源注入**：由 `main.ts` 装配唯一的 `HostIdentityService` 实例并注入 `http.ts`、`PushRelayService` 与 `/host/summary`（移除 `http.ts:941` 启动期冻结的 `mobileHostName` 局部变量）；调用 `updateCustomName()` 时同步通知缓存失效，保证 `whoami`、`summary`、`identity` 与推送标题实时一致。
   - **整库克隆到新机的运维隔离**：在 `token-cli.ts` 新增 `pnpm center:token reset-host-identity [--revoke-devices]`，当用户将数据库备份克隆到一台全新 Mac 时显式重置 `hostId` 并按需吊销继承的设备令牌，杜绝两台物理 Mac 共享同一 `hostId`。
2. **`key = 'remote_policy'`**（仅 `admin` 可读写，`GET/PATCH /api/v1/host/remote-policy`）：
   ```ts
   export interface RemoteHostPolicy {
     /** 允许 remote_desktop 在此规范化目录树下新增/检查/重定位项目；默认空数组（仅操作已有项目） */
     allowedProjectRoots: string[];
     /** 远端设备权限模式上限；null 表示不额外收紧（沿用会话既有规则），可选 'auto' | 'default' */
     permissionModeCap: 'default' | 'auto' | null;
   }
   ```
   - 写入 `allowedProjectRoots` 时经 `realpathSync` 规范化、去重并拒绝 `/`、`$HOME` 根目录及 `/System`、`/etc`、`~/.ssh`、`~/.aws` 等敏感目录。

---

### MH-CORE-02：双作用域配对流、路由白名单、资源守卫与 SSE 过滤

#### 1. `src/task-center/auth.ts` 与全链路 `actor` 升级
- `DevicePlatform = 'ios' | 'android' | 'macos' | 'other'`；`DeviceScope = 'mobile_cockpit' | 'remote_desktop'`；
- `AuthIdentity` 设备分支增加 `scope: DeviceScope`，`actor` 为 `scope === 'remote_desktop' ? \`desktop:${id}\` : \`mobile:${id}\``；
- `createPairingChallenge({ endpointHint, ttlSeconds, scope = 'mobile_cockpit' })` 按 `scope` 隔离作废同 `scope` 的未消费旧挑战；新增 `getPairingChallengeStatus(challengeId)`（仅 `admin` 调用，返回 `status: 'pending' | 'consumed' | 'expired'` 及 `consumedDevice?: DeviceTokenView`），供桌面端精准轮询当前挑战，彻底消除手机码与 Mac 码并存时的误判；
- `redeemPairingChallenge` 强校验 `scope` 与 `platform`（不匹配返回 `409 PAIRING_SCOPE_MISMATCH` 且回滚不消耗挑战码）；
- **统一移除 `http.ts:1213-1217` 的 `verify()` 回退构造 `admin` 分支**，鉴权统一走 `tokens.authenticate(rawToken)`，无有效令牌时一律带 `{ code: 'INVALID_TOKEN' }`（已吊销带 `DEVICE_TOKEN_REVOKED`）；
- **真实 `actor` 全链路传播**：
  - `isOwnerActor(actor)` 放行 `'admin' | 'mobile:*' | 'desktop:*'`；
  - `src/task-center/session.ts:374-376` 的 `inputActor()` 扩展保留 `desktop:` 前缀；
  - `src/task-center/delegation-outcome.ts:75-84` 将 `desktop:*` 打断归类为用户取消；
  - `src/task-center/http.ts:2859,3122,3284,3476,4373,4388,4407,4416,5135` 全部替换残余 `ADMIN_ACTOR` 为当前请求 `auth.actor`；
  - 对话与介入记录对外透出脱敏 `actorLabel`（由核心在服务端按 `device_tokens` 映射设备名或匿名短 ID），远端桌面无需访问 `/api/v1/auth/devices` 即可显示来源；
- `src/task-center/token-cli.ts`：`devices` 新增 `scope` 列；新增 `reset-host-identity [--revoke-devices]`。

#### 2. HTTP 路由正向白名单矩阵（`src/task-center/device-route-policy.ts`）

采用**正向显式枚举、未命中一律默认拒绝**（`mobile_cockpit → 403 DESKTOP_ONLY`，`remote_desktop → 403 HOST_ADMIN_ONLY`），同步提取 `forbiddenForIdentity(auth, message)` 替换 `http.ts` 中全部硬编码 `DESKTOP_ONLY` 与 `/core/restart` 的 `auth.kind !== 'admin'` 检查：

| 端点分组 | 精确方法与路径（逐方法拆分，无笛卡尔积） | `mobile_cockpit` | `remote_desktop` | `admin` | 对象级 / 字段级额外守卫 |
|---|---|---|---|---|---|
| **身份、摘要与自解绑** | `GET /api/v1/auth/whoami`<br>`GET /api/v1/host/identity`<br>`GET /api/v1/host/summary`<br>`DELETE /api/v1/auth/devices/me` | 允许 | 允许 | 允许* | *`devices/me` 仅 `device`（`admin` 返 `403 DEVICE_ONLY`） |
| **信任根与主机治理** | `POST /api/v1/auth/pair/challenge`<br>`GET /api/v1/auth/pair/challenge/:id`<br>`GET /api/v1/auth/devices`<br>`DELETE /api/v1/auth/devices/:id`<br>`POST /api/v1/auth/rotate`<br>`PATCH /api/v1/host/identity`<br>`GET/PATCH /api/v1/host/remote-policy` | `403 DESKTOP_ONLY` | `403 HOST_ADMIN_ONLY` | 允许 | `GET /host/remote-policy` 仅可由核心摘要透出布尔能力位，不暴露策略写入 |
| **家机保活与推送** | `GET /api/v1/host/keep-awake`<br>`PATCH /api/v1/host/keep-awake`<br>`GET /api/v1/notifications/push`<br>`POST /api/v1/notifications/push/test` | 允许 | 允许 | 允许 | `remote_desktop` 调用 `GET /notifications/push` 不回显完整 `serverUrl` 与 `secretPreview`（脱敏只读）；`PATCH /notifications/push` 对 `remote_desktop` 仅允许改 `suppressWhenDesktopActiveSeconds`（改目标/密钥/脱敏/主机名外发须 `admin`）；`mobile_cockpit` 保持原 M-CORE 契约不变 |
| **活跃心跳与受管重启** | `POST /api/v1/desktop/activity`<br>`POST /api/v1/core/restart` | `403 DESKTOP_ONLY` | **允许** | 允许 | 同步改写 `http.ts:1229` 内部鉴权判断 |
| **全局与会话 SSE** | `GET /api/v1/events`<br>`GET /api/v1/cockpit/sessions/:id/stream` | 允许（过滤） | 允许（过滤） | 允许 | `/events` 对所有 `device` 强制服务端正向白名单投影（见 §3）；`/stream` 校验 `template === 'session'` |
| **驾驶舱只读视图** | `GET /api/v1/cockpit`<br>`GET /api/v1/cockpit/engines`（设备脱敏 DTO）<br>`GET /api/v1/cockpit/collaboration-presets`<br>`GET /api/v1/collaboration/routes`<br>`GET /api/v1/collaboration/defaults`<br>`GET /api/v1/cockpit/skills`<br>`GET /api/v1/cockpit/slash-catalog`<br>`GET /api/v1/cockpit/sessions/:id` | 允许 | 允许 | 允许 | `GET /cockpit/engines` 对所有 `device` 走专属脱敏投影 DTO：剔除 `customCommand`、`customEnv`、凭据路径，并收口安装信息判断覆盖 `device`；`skills` 带 `stageId` 时强校验 `template === 'session'` |
| **远端桌面扩展只读** | `GET /api/v1/cockpit/archived`<br>`GET /api/v1/cockpit/catalog`（脱敏）<br>`GET /api/v1/cockpit/skills/content`<br>`GET /api/v1/cockpit/interventions`<br>`GET /api/v1/cockpit/worktrees`<br>`GET /api/v1/cockpit/processes`<br>`GET /api/v1/cockpit/sessions/:id/delete-preview` | `403 DESKTOP_ONLY` | **允许** | 允许 | `delete-preview` 为 `GET`；`skills/content` 校验 `stageId` 归属 |
| **驾驶舱会话读写（手机 + 远端共用）** | `POST /api/v1/work-items`（限 `template:'session'`）<br>`POST /api/v1/attachments`、`GET /api/v1/attachments/:id`<br>`PUT /api/v1/collaboration/defaults`<br>`GET /api/v1/stages/:id/(diffs\|session-history\|activity\|files\|files/raw\|files/tree\|delegations\|handoff-preflight)`<br>`POST /api/v1/stages/:id/(input\|command\|interrupt\|model\|effort\|service-tier\|switch\|fork-summary\|permission-mode\|accept\|goal\|goal/pause\|goal/resume\|collaboration/pause\|collaboration/extend-limit\|delegations/dispatch\|queue/resume\|queue/:q/steer\|approvals/:r)`<br>`PATCH /api/v1/stages/:id/collaboration`<br>`PATCH /api/v1/stages/:id/queue/:q`<br>`DELETE /api/v1/stages/:id/switch`<br>`DELETE /api/v1/stages/:id/goal`<br>`DELETE /api/v1/stages/:id/queue/:q`<br>`GET /api/v1/delegations/:id`、`GET /api/v1/delegations/:id/diff`<br>`POST /api/v1/delegations/:id/(cancel\|reassign\|start-approval\|control)`<br>`POST /api/v1/cockpit/sessions/:id/(worktree/apply\|archive\|switch-account\|confirm-rotation)` | 允许 | 允许 | 允许 | 所有阶段/工作项/委派均做对象级 `template === 'session'` 与项目归属校验；若管理员配置了 `remotePermissionCap`，对创建/切权限/交接/重试强制封顶 |
| **远端桌面专属研发写操作** | `PUT /api/v1/stages/:id/files`<br>`POST /api/v1/stages/:id/handoff`<br>`POST /api/v1/stages/:id/retry-input`<br>`POST /api/v1/work-items/:id/(retry\|stop\|resume)`（**限 `template:'session'`**）<br>`POST /api/v1/cockpit/sessions/:id/(delete\|park\|worktree/unload\|worktree/rehydrate\|worktree/pin\|worktree/branch\|worktree/discard-snapshot)`<br>`POST /api/v1/cockpit/worktrees/cleanup`<br>`PATCH /api/v1/cockpit/worktrees/settings`<br>`PATCH /api/v1/cockpit/processes/settings`<br>`POST /api/v1/cockpit/processes/park-idle`<br>`POST /api/v1/cockpit/skills/(refresh\|toggle)`<br>`POST /api/v1/cockpit/interventions/:id/correct` | `403 DESKTOP_ONLY` | **允许** | 允许 | `work-items/:id/*` 与 `interventions/:id/correct` 在副作用前强制查库核验 `template === 'session'` 与驾驶舱项目归属 |
| **项目管理（受根目录策略保护）** | `PUT /api/v1/cockpit/projects/order`<br>`POST /api/v1/cockpit/projects/:id/remove`<br>`PATCH /api/v1/cockpit/projects/:id`（仅 `name`，以及白名单根目录内的无 Hook `workspaceDir`）<br>`POST /api/v1/cockpit/projects`（仅白名单根目录内）<br>`POST /api/v1/cockpit/projects/inspect`（仅白名单根目录内） | `403 DESKTOP_ONLY` | **按策略受限允许** | 允许 | ① `PATCH` 请求含 `worktree`（含 `null`）或 `accountPolicies` 一律 `403 HOST_ADMIN_ONLY`；② 新增/检查/恢复隐藏项目/重定位须命中 `remote_policy.allowedProjectRoots`（默认空即拒绝）；③ 已有 `worktree` Hook 的项目禁止远端重定位 |
| **明确拒绝（未入白名单默认拒）** | `GET /api/v1/snapshot`、`GET /api/v1/projects`、`POST /api/v1/stages/:id/escape`、`/api/v1/setup*`、`POST /api/v1/cockpit/engines/refresh`、`PUT /api/v1/cockpit/engines/order`、`PUT /api/v1/cockpit/engines/:e/accounts/order`、`POST/PATCH/DELETE /api/v1/cockpit/engines/*`、`/api/v1/cockpit/accounts*`、`/api/v1/cockpit/login*`、`/api/v1/cockpit/installs*`、`POST/PATCH/DELETE /api/v1/cockpit/collaboration-presets*`、`/api/v1/gates*`、`/api/v1/escalations*`、`/api/v1/candidates*`、`/api/v1/clarifications*`、`/api/v1/machines*`、`/api/v1/coordination*`、`/api/v1/policies*` | `403 DESKTOP_ONLY` | `403 HOST_ADMIN_ONLY` | 允许 | 杜绝工厂实体泄露、引擎状态变更、自定义命令植入与凭证写入 |

#### 3. 全局 SSE `GET /api/v1/events` 设备数据级投影与安全游标
修复现有 `streamEvents()` 不区分主体的缺口：
1. **入口传参**：`streamEvents(req, res, url, deps, auth)` 接收真实 `AuthIdentity`；
2. **设备主体正向投影**（`projectEventForDevice(event, store, isCockpitProject)`）：
   - `auth.kind === 'admin'`：保持全量事件流行为不变；
   - `auth.kind === 'device'`：历史补发（`listEventsAfter`）与实时广播均先过正向白名单：
     - 解析事件归属工作项（事件自带 `workItemId`，或仅带 `stageId` 时反查 `stage_tasks → work_items`，委派事件反查 `parentWorkItemId`）；
     - 仅放行明确属于 `template === 'session'` 且在可见驾驶舱项目中的会话/阶段/审批/协作/队列事件，以及驾驶舱元事件（项目列表变更、归档变更）；
     - 所有工厂专属事件（`gate.*`、`escalation.*`、`candidate.*`、`clarification.*`、`discussion.*`、`coordination.*`、`machine.*`、`policy.*`、`setup.*`、`intake.*`）、已删除且无法确认归属的事件、以及**任何未知事件类型默认丢弃（fail-closed）**；
3. **过滤游标推进与续传水位**：
   - 扫描被过滤事件时，服务端内部 `cursor` 正常推进至 `event.seq`；
   - 当连续过滤超过阈值（如 `>= 20` 条）或一批补发结束且 `cursor > lastSentSeq` 时，写出轻量控制事件 `id: <cursor>\nevent: sync\ndata: {"seq":<cursor>}\n\n`（客户端更新 `lastEventId = seq` 但不刷新业务状态），避免重连时重复扫大量工厂事件或误触 `gap` reset；
4. **吊销即时断流**：`authorized()` 改用 `tokens.authenticate(token).ok`，单设备吊销时 `SseStreams` 主动关闭该设备的 SSE 连接。

---

### MH-CORE-03：增量契约与轻量主机摘要端点

所有新增端点与字段同步登记 `src/task-center/api-contract.ts`（Zod + `/api/v1/openapi.json`）：

1. **`GET /api/v1/health`**（免鉴权，仅新增不透明标识与能力位）：
   ```json
   {
     "ok": true,
     "protocolVersion": 1,
     "hostId": "host_9fK2mP7xQ4vR8nL1wZ3cT6",
     "capabilities": {
       "mobilePairing": true,
       "keepAwake": true,
       "pushRelay": true,
       "collaborationV2": true,
       "collaborationV3": true,
       "collaborationDefaults": true,
       "coreRestart": true,
       "dynamicEngines": true,
       "mcpCollaboration": true,
       "multiHost": true,
       "remoteDesktopPairing": true
     },
     "runtime": { "...": "..." }
   }
   ```
   - 严禁在 `/health` 暴露 `hostName`、会话数或设备列表。
2. **`GET /api/v1/auth/whoami`**（鉴权，增量字段）：
   - 返回 `{ kind, scope?, actor, deviceId?, deviceName?, platform?, hostId, hostName, remoteProjectAddAllowed?, protocolVersion: 1 }`。
3. **`POST /api/v1/auth/pair/challenge`**（仅 `admin`）：
   - 请求体：`{ endpointHint?: string, ttlSeconds?: number, scope?: 'mobile_cockpit' | 'remote_desktop' }`（`scope` 默认 `'mobile_cockpit'`）。
   - 响应 `201 Created`：
     - **`qrPayload`（仅 `mobile_cockpit` 供二维码编码）严格保持旧版最小 4 字段** `{ v: 1, endpoint, code, expiresAt }`（~114B，彻底规避 `desktop/src/qr.ts` Version 10 ECC M 的 213 字节上限，支持任意长度中文主机名永不溢出）；
     - 顶层增量返回 `scope`、`hostId`、`hostName`；
     - `scope === 'remote_desktop'` 时额外返回 `pairingBundle`（`"armil-pair:v1:" + base64url(JSON.stringify({ v: 1, endpoint, code, expiresAt, hostId, hostName, scope: 'remote_desktop' }))`），供 Mac → Mac 一键复制粘贴。
4. **`GET /api/v1/auth/pair/challenge/:challengeId`**（仅 `admin`，新增精准状态轮询）：
   - 返回 `{ challengeId, scope, status: 'pending' | 'consumed' | 'expired', expiresAt, consumedDevice?: DeviceTokenView }`，解决双作用域并发出码时的轮询串台。
5. **`POST /api/v1/auth/pair`**（免鉴权限流）：
   - 请求体：`{ code, deviceName, platform: 'ios' | 'android' | 'macos' | 'other', scope?: 'mobile_cockpit' | 'remote_desktop', appVersion? }`；
   - 响应 `201 Created`：在既有字段上增量返回 `scope`、`hostId`、`hostName`。
6. **`GET / PATCH /api/v1/host/identity`**：
   - `GET`（`admin` / `device`）返回 `{ hostId, hostName, customName, osHostname }`；`PATCH`（仅 `admin`）修改 `customName`（<= 40 字符，空串恢复系统主机名）。
7. **`GET /api/v1/host/summary`**（`admin` / `device`）：
   - 专供双端主机切换器并发轻探（热缓存目标 `< 10ms`，负载 `< 400B`）：
     - 复用 `http.ts:1020-1044,1734-1761` 的轻量会话摘要、批量阶段查询与协作状态聚合，按父会话去重计算 `attentionCount`（含待工具审批、待提问、子任务审批/受阻、Goal 受阻、`review`、`interrupted`）与 `runningCount`（含父会话或活跃子任务运行中）；
     - `keepAwakeActive` 与 `acPower` 从 `HostKeepAwakeService` 的**独立异步 30s 电源缓存**读取，绝不在请求路径中同步执行 `pmset` 阻塞；
     - 摘要缓存通过 `store.latestEventSeq()`、`local-executor` 实时状态变更监听、项目变更、主机改名及 `1500ms` TTL 联合失效；
     - 无驾驶舱（未启用 `executor: local`）明确返回 `cockpitAvailable: false` 与全零计数，绝不统计工厂工作项。
   - 响应 `200 OK`：
     ```json
     {
       "hostId": "host_9fK2mP7xQ4vR8nL1wZ3cT6",
       "hostName": "公司 Mac",
       "protocolVersion": 1,
       "cockpitAvailable": true,
       "attentionCount": 2,
       "runningCount": 1,
       "activeSessionCount": 5,
       "keepAwakeActive": true,
       "acPower": true,
       "asOfSeq": 1842
     }
     ```

---

### MH-CORE-04：Push Relay 多主机深链接、隐私默认与 ntfy UTF-8 修复

修改 `src/task-center/push-relay.ts`：
1. **深链接携带 `&host=<hostId>`**：
   - `armilDeepLink(workItemId, kind, hostId?)`：带 `hostId` 时输出 `armil://session/${encodeURIComponent(workItemId)}?event=${encodeURIComponent(kind)}&host=${encodeURIComponent(hostId)}`；测试推送输出 `armil://host?host=${encodeURIComponent(hostId)}`；旧版客户端自动忽略未知 query 参数。
2. **`includeHostName` 默认 `false`（零隐私退化）**：
   - `StoredPushRelaySettings` / `PublicPushRelaySettings` / `PushRelayPatchInput` 新增可选 `includeHostName: boolean`，**存量配置与新建配置均默认 `false`**；
   - 仅当用户显式开启 `includeHostName: true` 且 `hostName` 非空时，标题才拼接为 `Armil · ${hostLabel.slice(0, 24)} · #${tag}` 并在 Webhook JSON 体中附带 `hostName`；关闭时标题保持 `Armil · #${tag}`，Webhook 与测试推送一律不外发 `hostName`（仅深链接/Webhook 携带不透明 `hostId` 用于自动切机）。
3. **修复 ntfy 非 ASCII（中文/Emoji）标题发送崩溃**：
   - 原实现通过 HTTP 请求头 `x-title` 发送 ntfy 标题，Node `http.request` 在包含中文（如 `Armil · 公司 Mac · #a1b2`）时会抛 `ERR_INVALID_CHAR`；
   - 升级 `ntfy` 投递逻辑：当标题或内容含非 ASCII 字符（或统一采用 ntfy 官方支持的 UTF-8 JSON Publish `POST <serverUrl>`，`content-type: application/json; charset=utf-8`，载荷 `{ topic, title, message, click, tags }`）发送，同时完整保留 `resolveAndVerifyTarget` DNS/IP SSRF 校验、`postWithPinnedIp` 连接绑定 IP 与禁止 3xx 重定向（注：若 `serverUrl` 含自定义反向代理路径，仍正确拼装目标发布根路径并通过单测验证中文标题在真实 Node `http.request` 下零异常）。

---

## 四、macOS 桌面端详细设计（`MH-DESK-01 ~ MH-DESK-04`）

> **视觉与合规硬约束（严守 [desktop/DESIGN.md](../../../desktop/DESIGN.md)）**：
> - 90% 黑白灰中性色 + 10% 单一强调色（`accent`），零渐变、零霓虹、零嵌套盒与多余分割线；**吊销/离线等异常状态采用中性图标 + 清晰文字（如「已吊销」），不新增破坏单一强调色体系的高饱和红点**；
> - Geist / Geist Mono 固定 `18 / 16 / 14px` 三级字阶，**零标语、零副标题、零解释性描述段**；
> - 严格 `4px` 整数倍栅格与 `1.5x` 留白；圆角按组件层级 `8 / 12 / 16 / 24px`；Reicon `18 / 1.5 / 24`；
> - 次要按钮按意图显现（悬停或键盘聚焦）；若引入多级子菜单，必须补齐开启延时（`80–150ms`）、关闭延时（`150–300ms`）与安全三角区；
> - **严禁 `window.confirm / alert / prompt`**，所有解绑、移除与吊销均采用界面内行内确认；亮/暗对比度 ≥ 4.5:1、全键盘导航与 `prefers-reduced-motion` 支持。

### MH-DESK-01：多主机注册表、安全钥匙串绑定与驾驶舱免 `/snapshot` 实时流

新建 `desktop/src/hosts.ts`（主机注册表、URL 规范化、唯一回环判定、凭证版本管理、并发轻探），消除 `native-open.ts` 与 `core-sync.ts` 的双套回环实现。

#### 1. 端点规范化与安全信任锚点（解决公开 `hostId` 不可信问题）
- 规范化函数 `normalizeEndpoint(raw)`:
  - 校验合法 URL、禁止内嵌 `username/password`、禁止 `search` 与 `hash`、去除尾部斜杠、保留合法 Tailscale Serve 挂载路径；
  - 协议白名单与 `tauri.conf.json` CSP 严格对齐：仅放行 `https:`，以及 `http://127.0.0.1:<port>` 与 `http://localhost:<port>`（拒绝非本机明文 `http://` 与不被 CSP 放行的其他回环字面量）。
- **凭证信任锚点铁律**：
  - 已保存的令牌**永远只发送到该 `SavedHostProfile` 已验证绑定的规范化 `baseUrl`**，绝不因为新地址声称相同 `hostId` 而发送旧令牌；
  - 一次性配对兑换（`POST <endpoint>/api/v1/auth/pair`）永远使用独立无 `Authorization` 头的 `fetch`（`redirect: 'error'`），绝不复用当前 `CoreClient`；
  - 同一主机下的 `admin` 凭证与 `device`（`remote_desktop`）凭证使用不同 `keychainAccount`（新条目格式：`admin:<baseUrl>` 与 `device:<baseUrl>:<deviceId>`；**存量升级的旧本机条目沿用原 `keychainAccount = oldBaseUrl`**，实现零摩擦升级且零额外钥匙串授权弹窗），绝不静默互相覆盖；
  - **显式冲突策略**：
    - 同 `hostId` + 新 `baseUrl`（仅在新 `baseUrl` 完成独立配对/鉴权后）：弹出界面内轻量确认让用户选择「更新原主机地址（并尽力解绑旧地址）」或「作为独立主机另存」；
    - 同 `baseUrl` + 不同 `hostId`（如目标机重装/换库）：拒绝沿用旧缓存与旧令牌，提示确认身份并重新配对。

#### 2. 非机密主机元数据与偏好分桶（`localStorage`）
- `agent-os.savedHosts.v1`（仅非机密元数据）：
  ```ts
  export interface SavedHostProfile {
    id: string;                     // 本地稳定槽 ID（UUID 或升级迁移键）
    hostId?: string;                // 最近一次鉴权确认的 Core hostId
    baseUrl: string;                // 规范化端点（令牌发送唯一锚点）
    alias?: string;                 // 本地备注名
    hostName?: string;              // Core 上报的 hostName
    authKind: 'admin' | 'device';
    scope?: 'remote_desktop';
    deviceId?: string;
    deviceName?: string;
    forceRemote?: boolean;          // 只能收紧，不可放宽
    localHostConfirmed?: boolean;   // 对非默认端口回环连接，默认 false（按远端保守收口），显式确认后才开放本机壳
    keychainAccount: string;
    credentialRevision: number;     // 每次新令牌写入钥匙串成功后单调 +1，防旧异步 401 误删新令牌
    revoked?: boolean;
    lastConnectedAt?: string;
    createdAt: string;
  }
  ```
- **明确区分全局 UI 偏好与按主机分桶的业务状态**（`desktop/src/credentials.ts`）：
  - **全局 UI 偏好（保持原键）**：`theme`、`cockpitNavWidthPx`、`workbenchWidthPct`、`workbenchAutoSave`、`workbenchTreeOpen`、`recentSlash`、`recentModels`；
  - **按主机分桶状态（以 `profile.hostId ?? profile.id` 为命名空间，存量平滑迁移）**：`newSessionProject`、`collapsedProjects`、`workspaceModes`、`dismissedSystemEvents`、`lastSeen`、`cockpit.notifications.seen`。

#### 3. 驾驶舱实时连接脱离 `GET /api/v1/snapshot`（解决 P0-2）
- 改造 `desktop/src/live-board.ts`（或为驾驶舱提供 `CockpitEventStream` 选项 `bootstrapMode: 'cockpit' | 'snapshot'`）：
  - 驾驶舱（`CockpitApp`）启动时不再调用 `client.snapshot()`，直接使用首次 `GET /api/v1/cockpit` 返回的 `latestEventSeq`（同步补齐 `desktop/src/cockpit.ts` 的 `CockpitSnapshot.latestEventSeq?: number` 字段声明）作为初始 `lastEventId` 订阅 `GET /api/v1/events`；
  - 收到 SSE `sync` 事件时仅静默推进本地游标 `seq`，不触发无谓重拉；
  - 收到 SSE `reset` 事件时重新请求 `GET /api/v1/cockpit` 刷新驾驶舱快照并更新游标，随后立即重连 SSE 进入 `live` 在线态；
  - 仅在连接极旧版本 Core（`/cockpit` 未返回 `latestEventSeq`）且当前身份为 `admin` 时回退原 `client.snapshot()`；工厂大厅（`desktop/src/ui/app.ts`）仍维持原 `snapshot` 模式不变。

---

### MH-DESK-02：主机切换器、一键添加远端 Mac 与统一设备管理

#### 1. 左下角「核心连接」浮层升级（`desktop/src/ui/host-switcher.ts` 挂载入 `[data-rail-popover="core"]`）
复用现有左下角核心连接浮层（圆角 `16px`，不新增顶层导航栏）：
- **主机列表区（顶部，单层扁平无多余分割线，`4px` 栅格）**：
  - 每行 `12px` 圆角、行高 ≥ `44px`、`8px` 间距：
    - 左侧：中性/强调指示标（当前激活主机用 `accent` 与 `accent-soft` 轻高亮；未激活在线为中性点；离线/已吊销为中性空心点 + 明确文字）+ 主名（`16px medium`：`alias || hostName || 精简域名`）+ 单行元数据（`14px Geist Mono`：`company-mac.ts.net · 28ms` 或 `已吊销` / `离线`）；
    - 右侧：非当前主机存在待办时显示紧凑数字徽标（`attentionCount`）；次要按钮（「重命名」「解绑/移除」）平时隐藏，悬停或键盘聚焦按意图显现；
    - 点击任意非当前主机：统一走 `switchHost(profile, 'switcher')`（先校验未保存文件，确认后平滑切换）；
    - 点击「解绑/移除」：行内切换「取消 / 确认解绑」（禁 `window.confirm`），远端配对主机先尽力调用目标机 `DELETE /api/v1/auth/devices/me`（2s 超时失败仍允许本地移除），删除对应 `keychainAccount`。
- **并发轻探（遵守特征探测与静默隔离）**：
  - 仅在用户展开浮层时，对其他非 `revoked` 主机并发轻探（2s 超时）：
    1. 先读缓存的 `capabilities.multiHost`（未知时先探 `/api/v1/health`）；
    2. `multiHost === true` 时带该主机 Keychain 令牌请求 `GET /api/v1/host/summary`；旧版 Core 仅走 `/api/v1/health` 展示在线与延迟；
    3. 轻探遇到错误或 `401` 仅更新该行状态标签，**绝不干扰当前激活驾驶舱**。
- **底部动作行**：`添加远端 Mac…`、`远程连接与设备…`、`进程治理…`、`重启核心`、`连接设置`、`断开当前主机`（行内二次确认）。

#### 2. 「添加远端 Mac」弹层与连接页升级（`desktop/src/ui/connect.ts` + `host-switcher.ts`）
- 弹层圆角 `24px`、内边距 `36px`，双段切换：**`配对码接入` | `管理员令牌`**（零标语/解释段）：
  - **配对码接入**：
    - 支持直接粘贴公司 Mac 复制的 `armil-pair:v1:...` 组合串自动拆分，或分栏填「远端地址（`https://...`）」+「8 位配对码（密码遮蔽）」+「本机名称」；
    - 先请求无鉴权 `GET <endpoint>/api/v1/health` 探测目标能力：若 `capabilities.remoteDesktopPairing !== true`，直接友好提示「目标 Mac 核心版本较旧，请升级后再使用远端 Mac 配对码，或切换至“管理员令牌”直连」（**绝不降级成手机配对**）；
    - 独立无 Bearer `POST <endpoint>/api/v1/auth/pair`（`platform: 'macos', scope: 'remote_desktop'`）→ 校验响应 `hostId / scope / platform / deviceId` → 写入 Keychain → 冲突核对 → 注册主机并 `switchHost` 切入驾驶舱。
  - **管理员令牌（兼容入口）**：
    - 先 `GET /api/v1/health`，再调 `GET /api/v1/auth/whoami` 确认身份与 `hostId/hostName`；仅当旧 Core 返回 `404` 时回退原 `GET /api/v1/projects`；
    - 当地址为非默认端口回环（如 `127.0.0.1:17420`）时，默认按远端主机保守处理并提供显式开关区分「远端隧道」与「本机多实例」。

#### 3. 统一「远程连接与设备管理」视图（升级 `desktop/src/ui/mobile-settings.ts`）
- **关键防崩溃修复**：`loadAll()` 按当前 `auth.kind` 条件发请求，当 `auth.kind === 'device'`（`remote_desktop`）时**绝不调用 `this.client.mobileDevices()`**，防止 `Promise.all` 因 `403 HOST_ADMIN_ONLY` 拖垮整个视图。
- **`admin` 视角**：
  1. **本机名称**：展示 `hostId`（等宽只读）与可编辑显示名（保存调 `PATCH /api/v1/host/identity`）；
  2. **新增设备配对**：双段切换 **`手机伴侣` | `远端 Mac`**：
     - `手机伴侣`：请求 `POST /api/v1/auth/pair/challenge`（旧 Core `capabilities.remoteDesktopPairing !== true` 时**不传 `scope` 字段**，兼容旧 `.strict()` schema），渲染 200×200 纯本地 SVG 二维码（4 字段最小载荷）+ 地址 + 8 位码 + 倒计时；
     - `远端 Mac`：请求 `createPairingChallenge({ scope: 'remote_desktop' })`，呈现主操作「一键复制配对串（`pairingBundle`）」与分项地址/8 位码/倒计时；
     - **精准轮询**：改为每 2s 轮询 `GET /api/v1/auth/pair/challenge/:challengeId`（旧 Core 降级回原设备表比对），只在该 `challengeId` 变为 `consumed` 时收起并展示 `consumedDevice` 回执，彻底避免手机码与 Mac 码互串；
  3. **已配对设备列表**：统一展示 iOS 与 macOS 远端设备（单行元数据标明 `iOS` / `macOS · 远端驾驶舱`、`actor` 与最近活跃时间），行内二次确认单台吊销；
  4. **家机防休眠**与 **Push Relay**（Push Relay 仅在 `capabilities.multiHost === true` 时展示「推送标题包含本机名」复选框，默认未勾选）。
- **`remote_desktop` 视角**：
  - 隐藏「本机名称编辑」「配对出码」「已配对设备列表」；
  - 保留目标 Mac 的「家机防休眠」开关与「Push Relay 状态查看 / 测试推送 / 桌面活跃静默秒数调整」（目标地址、密钥与关闭脱敏显示只读提示「仅目标 Mac 本机可修改」）；
  - 底部提供行内确认「解除本机绑定」（调 `DELETE /api/v1/auth/devices/me` 后清除本主机 Keychain 并切回其他已保存主机或连接页）。

---

### MH-DESK-03：全量收口远端本机外壳能力（UI 隐藏 + 最终执行边界守卫）

统一以 `isLocalHostContext(profile, auth)` 判定同机状态（回环地址且默认端口 `7420` 或 `localHostConfirmed === true`，且 `!profile.forceRemote && auth.kind === 'admin'`），并在 **`NativeOpener`、`SessionTerminal`、`core-sync.ts` 的最终执行边界**统一拒绝非同机调用（双层防线）：

| 检查点 | 真实源码位置 | 收口措施（UI + 执行边界） |
|---|---|---|
| **工作台文件外部打开** | `desktop/src/ui/cockpit.ts:16757,16973-16989`、`10393-10399` | 非同机跳过 `available_external_apps` 探测、隐藏「打开（Finder/默认/VSCode/Cursor）」菜单，`openFileWithApp()` 入口再次校验 `isLocalCore()` |
| **Skill 在 Finder 显示** | `desktop/src/ui/skills-controller.ts:154,201,393-405` | 非同机隐藏「在 Finder 中显示」按钮，`NativeOpener.revealSkillPath` 执行边界拦截 |
| **本地项目选择与打开** | `desktop/src/ui/cockpit.ts:17321-17330,17486-17500,18518-18523` | 统一改用 `isLocalCore()`；项目 `reveal/terminal` 动作执行时再次校验；`remote_desktop` 未配置 `allowedProjectRoots` 时隐藏侧栏「+ 添加项目」与「重新定位」，配置了白名单时走远程路径输入弹层 |
| **项目设置表单字段收口** | `desktop/src/ui/cockpit.ts:17588-17609` | `remote_desktop` 模式下 `worktree.setupCommand / cleanupCommand` 与 `accountPolicies` 渲染为只读，提交请求体**彻底不携带 `worktree`（含 `null`）与 `accountPolicies` 字段**（重命名字段对齐真实契约 `name`） |
| **交出到本机终端** | `desktop/src/session-terminal.ts:17`、`cockpit.ts:8940-8948,8997-9030` | 非同机隐藏「交出到终端」及已交出会话的「打开终端」按钮，禁止自动拉起本机终端，`SessionTerminal.open` 执行边界拒绝 |
| **工厂/设置页残留壳命令** | `desktop/src/ui/app.ts:1042-1047,1778-1790,2280-2288` | 仅同机允许 `open_worktree_path`、`detect_local_cli` 与 `launchd` 兜底重启；`auth.kind === 'device'` 禁止进入工厂页 |
| **引擎接入与 OAuth 浏览器** | `desktop/src/ui/engines-accounts-controller.ts:140-156,2127` | OAuth 自动开本机浏览器改用统一 `isLocalCore`；`remote_desktop` 下引擎中心进入纯只读浏览态（隐藏安装/升级/登录/账号写操作与 `/engines/refresh`） |
| **核心重启兜底** | `desktop/src/core-sync.ts:142-150,292` | 移除重复 `isLoopbackCoreUrl`，`restart_local_launchd_core` 兜底严格依赖 `isLocalCore` |
| **会话来源标签** | `desktop/src/timeline.ts:80-113`、`cockpit.ts:1110-1113,8356-8368` | 同时识别 `mobile:*` 与 `desktop:*`，消费服务端下发的脱敏 `actorLabel`（不再从远端请求 `/auth/devices`） |

---

### MH-DESK-04：原子切机控制器、凭证版本隔离与原生通知/深链接全链路

1. **统一 `switchHost(target, reason)` 生命周期（`desktop/src/main.ts`）**：
   - 覆盖所有切换入口：点主机列表行、添加新主机、深链接、系统通知点击、单机 401 恢复、解绑切回；
   - **固定原子顺序**：
     1. 若当前驾驶舱有未保存的文件编辑器草稿，先触发既有未保存确认流程（用户取消则中止本次切机，绝不销毁编辑器）；
     2. 递增全局 `switchGeneration`，立即 `stop()` 旧应用（终止全部 SSE、释放附件 blob）与旧 `DesktopActivityHeartbeat`；
     3. 读取目标主机 `profile.keychainAccount` 对应令牌，构造携带 `{ profileId, generation, credentialRevision }` 的新会话上下文，初始化按 `hostKey` 分桶的 `CockpitNotificationTracker` 后挂载新 `CockpitApp`；
     4. 若目标主机离线/超时，不丢弃配置，展示目标主机离线恢复视图（「重试」与「切回其他已保存主机」）。
   - **封闭工厂回退路径**：`main.ts:64-98`（驾驶舱 404）与 `cockpit.ts:3178-3187`（深链接会话不在当前页）在 `auth.kind === 'device'` 时**严禁跳转工厂大厅**；未加载的归档会话改走 `selectedWorkItemId` 或单会话接口 `GET /api/v1/cockpit/sessions/:id` 补拉，仍不存在则停留驾驶舱给出提示。
2. **凭证版本化与安全 `401` 处理**：
   - 替换 `cockpit.ts:13745`、`app.ts:561,2035` 中直接按 `baseUrl` 删钥匙串的旧代码，全部收口到 `HostRegistry.revokeProfileCredential(profileId, expectedRevision)`；
   - 仅当当前激活主机的 Core API 或 SSE 返回 `401` 且机器码为 `DEVICE_TOKEN_REVOKED` 或 `INVALID_TOKEN`（且 `credentialRevision` 匹配当前版本）时，才删除该主机 `keychainAccount` 并标记 `revoked = true`，随后呈现单机恢复卡片（「重新配对」+「切换至其他已保存主机」）；
   - 网络错误、反向代理 401（无 Core 机器码）或配对码错误绝不删除已保存主机令牌。
3. **深链接与 macOS 原生通知全链路透传 `hostId`**：
   - `desktop/src/deep-link.ts`：新增 `parseTaskLinkTarget(link)` 支持 `armil://session/<id>?host=<hostId>` 与 `armil://host?host=<hostId>`（保留 `parseTaskLink` 向后兼容）；
   - **原生通知全链路升级**：同步修改 `desktop/src/notifications.ts`（`extra` 新增 `hostId`）、`desktop/src-tauri/src/notifications.rs` 与 `desktop/src-tauri/objc/user_notifications.m`，使冷启动 `take_pending_notification_task` 与实时 `cockpit-notification-clicked` 事件统一携带 `{ hostId?, workItemId, delegationId? }`；
   - **未知 `hostId` 不静默串机**：若深链接或通知显式指定了 `hostId` 但在本地已保存主机列表中找不到，弹出温和提示「未找到对应 Mac，请先添加该主机」，绝不静默打开当前激活主机。

---

## 五、iOS 伴侣端（`armil-ios`）跨仓交接规范（`MH-IOS-01 ~ MH-IOS-04`）

> 本节交付独立开源仓库 `/Users/Apple/code/armil`（因跨仓隔离未直接读取其 Swift 源码，落地时请结合该仓现有 `Codable` 与 Keychain 封装核对既有键名）。以下契约与 Core `MH-CORE-01 ~ 04` 严格一一对应，且对未升级的旧 Core 与旧版 iOS 保持双向兼容。

### 切片 `MH-IOS-01`：多主机模型、安全 Keychain 绑定与无损迁移

1. **本地非机密主机模型 `SavedHost`**（存 `UserDefaults` / 本地配置，**绝不存令牌**）：
   ```swift
   struct SavedHost: Codable, Identifiable, Equatable {
     let id: String                 // 本地稳定槽 UUID
     var hostId: String?            // Core 持久化 128-bit hostId
     var endpoint: String           // 规范化 HTTPS 端点（令牌发送唯一锚点）
     var hostName: String           // Core 上报的 hostName
     var alias: String?             // iOS 本地自定义别名（优先显示）
     var deviceId: String?          // 本机在该 Mac 签发的 dev_*
     var actor: String?             // mobile:dev_*
     var keychainAccount: String    // 如 "host:<id>:<endpoint>"（升级迁移首条复用原旧 Keychain account）
     var credentialRevision: Int    // 每次写入新令牌 +1，防旧异步 401 误删新令牌
     var status: HostAuthStatus     // .active | .revoked | .unreachable
     var lastConnectedAt: Date?
     var createdAt: Date
   }
   ```
2. **安全绑定与迁移规则**：
   - **存量零摩擦升级**：首次升级检测到旧版单机 Keychain 令牌时，自动创建首条 `SavedHost`（沿用原 Keychain account 避免丢登录），冷启动 `GET /api/v1/auth/whoami` 成功后回填 `hostId` 与 `hostName`；
   - **禁止以公开 `hostId` 跨地址复用旧令牌**：旧令牌只发给绑定的 `endpoint`；配对兑换走独立无 Bearer 请求（禁用 3xx 自动重定向、校验纯 `https://` 且无内嵌账密/query/fragment）；
   - **配对码误扫防护**：手机二维码 `qrPayload` 保持最小 4 字段 `{ v, endpoint, code, expiresAt }`；若用户误粘贴了远端 Mac 配对串或遭遇服务端 `409 PAIRING_SCOPE_MISMATCH`，明确提示「该配对码仅限远端 Mac 桌面端使用，请在 Mac 上切换至“手机伴侣”重新生成二维码」；
   - **同 `hostId` 新地址冲突处理**：配对成功拿到新 `token` 与 `hostId` 后，若命中本地另一地址的已有主机，弹出明确确认「更新原主机地址（并尽力解绑旧地址）」或「作为新主机保留」。

### 切片 `MH-IOS-02`：主机切换器与特征探测轻探

1. **切换器入口与交互**：
   - Focus Stack 与会话列表顶部呈现当前主机名胶囊（单色心榫小标 + 主机名 + 轻箭头），点开底部 Sheet「已绑定 Mac」：
     - 每行显示：状态图标、显示名（`alias ?? hostName`）、精简域名与延迟、`attentionCount` 徽标与 `runningCount`；
     - 点击非当前主机立即切换并收起 Sheet；
     - 支持「重命名别名」「重新配对」「解绑并移除」（先尽力调目标机 `DELETE /api/v1/auth/devices/me`，离线也允许二次确认强制本地移除并提醒去 Mac 侧吊销）；
     - 底部入口：「扫描二维码添加 Mac」与「手动输入地址与配对码」。
2. **特征探测先行（兼容旧 Core）**：
   - 展开切换器或 App 回到前台时，先按主机缓存的 `/api/v1/health.capabilities.multiHost` 决定探测路径：
     - `multiHost == true` → 并发请求 `GET /api/v1/host/summary`（2s 超时）；
     - `multiHost != true`（旧 Core）→ **不调用 `/host/summary`**（避免触发旧 Core `403 DESKTOP_ONLY`），仅走 `GET /api/v1/health` 展示在线与延迟；
   - 旧 Core 调用 `PATCH /api/v1/notifications/push` 时不传新增 `includeHostName` 字段（避开旧 `.strict()` 400）。

### 切片 `MH-IOS-03`：单活 SSE 切机、严格状态分桶与局部 `401` 恢复

1. **防竞态单活切机**：
   - 维护单调递增 `hostSwitchGeneration: UInt64`；切机时立即取消旧主机 `/api/v1/events`、单会话 `/stream` 与全部在途请求，所有异步回调核对 `generation` 与 `credentialRevision`；
   - 处理服务端新增的轻量 `event: sync`（仅更新该主机的 `Last-Event-ID`，不重拉全量快照）。
2. **按 `SavedHost.id` 严格分桶的本地状态**：
   - `Last-Event-ID` 断点游标、离线 `CockpitSnapshot` 与历史轮次缓存、输入框草稿与待上传附件临时文件、`HealthCapabilities`、引擎目录缓存全部按主机隔离。
3. **局部 `401` 失效守卫（高危必改项）**：
   - 仅当目标 Core 返回 `401` 且 `code` 为 `DEVICE_TOKEN_REVOKED` / `INVALID_TOKEN`（匹配发起时的 `credentialRevision`）时，仅删除**该主机**的 Keychain 令牌并标 `.revoked`，界面提供「重新扫码配对」与「切换到其他已绑定 Mac」；仅当最后一台主机也被移除时才回首次引导页。

### 切片 `MH-IOS-04`：多主机推送通知与深链接自动切机

1. **解析深链接**：
   - `armil://session/<workItemId>?event=<kind>&host=<hostId>`
   - `armil://host?host=<hostId>`
2. **路由规则**：
   - `host` 命中非当前已保存主机 → 先切换至该主机（`.revoked` 提示重配；离线展示该主机离线缓存与重试），再打开 `<workItemId>`（若为未加载的归档会话，调用 `GET /api/v1/cockpit/sessions/<id>` 补拉）；
   - `host` 不存在于本地主机列表 → 给出明确提示「未找到对应 Mac，请先绑定该电脑」，**绝不静默打开当前主机**；
   - `host` 缺省（旧 Core 推送）→ 作用于当前激活主机。

---

## 六、分阶段实施路线图、文件归属与验收矩阵

### 6.1 实施切片顺序（核心 + 桌面优先，以“首条远端在线闭环”为首个里程碑）

| 切片编号 | 所属层 | 交付内容 | 依赖 |
|---|---|---|---|
| `MH-CORE-01` | Core | `db.ts` Migration `v72`（含表级联合约束）+ `src/task-center/host-identity.ts`（128-bit `hostId` 与 `remote_policy`）+ `token-cli.ts`（`reset-host-identity` / `scope` 列） | 无 |
| `MH-CORE-02` | Core | `auth.ts` 双 `scope` 配对流与挑战状态查询 + `device-route-policy.ts` 正向白名单/对象级守卫/SSE 投影 + `http.ts` / `session.ts` / `delegation-outcome.ts` 真实 `actor` 全链路与统一 401 `code` | `MH-CORE-01` |
| `MH-CORE-03` | Core | `/health`、`/whoami`、`/pair/challenge`、`/pair`、`/host/identity`、`/host/remote-policy`、`/host/summary`（30s 异步电源缓存 + 实时失效）+ `api-contract.ts` OpenAPI | `MH-CORE-02` |
| `MH-CORE-04` | Core | `push-relay.ts`（`includeHostName` 默认 `false` + `&host=<hostId>` 深链接 + ntfy UTF-8 JSON 发布修复中文标题） | `MH-CORE-01` |
| `MH-DESK-01` | Desktop | `desktop/src/hosts.ts`（多主机注册表、安全端点绑定、存量钥匙串迁移、统一 `isLocalHostContext`、按主机分桶偏好）+ `live-board.ts` 免 `/snapshot` 驾驶舱直连 + `sse.ts` 透出 `AuthError.code` | `MH-CORE-03` |
| `MH-DESK-02` | Desktop | `desktop/src/ui/host-switcher.ts`（左下角切换器 + 添加远端 Mac 弹层）+ `connect.ts` + `mobile-settings.ts`（按 `auth.kind` 条件加载、精准 `challengeId` 轮询、统一设备管理） | `MH-DESK-01` |
| `MH-DESK-03` | Desktop | 全量 9 处本机外壳入口收口（UI 隐藏 + `NativeOpener`/`SessionTerminal`/`core-sync.ts` 最终执行边界守卫）+ `desktop:*` 脱敏来源展示 | `MH-DESK-01` |
| `MH-DESK-04` | Desktop | `main.ts` 统一 `switchHost` 原子生命周期与凭证代次隔离 + 封闭设备身份回退工厂 + `deep-link.ts` / `notifications.ts` / `notifications.rs` / `user_notifications.m` 全链路 `hostId` 路由 | `MH-DESK-02`、`MH-DESK-03` |
| `MH-IOS-01 ~ 04` | iOS 跨仓 | 按第五节契约在 `/Users/Apple/code/armil` 落地并同步联调 | `MH-CORE-04` |

### 6.2 本仓库预计新增 / 修改文件与 Feature Map 归属

- **新增源码（实现阶段同步写入切片 `owns`，通过 `pnpm map:check`）**：
  - `src/task-center/host-identity.ts` → `mobile-companion-and-pairing`
  - `src/task-center/device-route-policy.ts` → `mobile-companion-and-pairing`
  - `desktop/src/hosts.ts` → `desktop-shell-and-ux`
  - `desktop/src/ui/host-switcher.ts` → `desktop-shell-and-ux`
- **主要修改文件**：
  - Core：`src/task-center/db.ts`、`src/task-center/auth.ts`、`src/task-center/http.ts`、`src/task-center/session.ts`、`src/task-center/delegation-outcome.ts`、`src/task-center/push-relay.ts`、`src/task-center/host-keep-awake.ts`、`src/task-center/engine-view-projector.ts`、`src/task-center/api-contract.ts`、`src/task-center/token-cli.ts`、`src/task-center/main.ts`
  - Desktop：`desktop/src/api.ts`、`desktop/src/cockpit.ts`、`desktop/src/live-board.ts`、`desktop/src/sse.ts`、`desktop/src/credentials.ts`、`desktop/src/native-open.ts`、`desktop/src/session-terminal.ts`、`desktop/src/core-sync.ts`、`desktop/src/main.ts`、`desktop/src/deep-link.ts`、`desktop/src/notifications.ts`、`desktop/src/timeline.ts`、`desktop/src/ui/connect.ts`、`desktop/src/ui/mobile-settings.ts`、`desktop/src/ui/skills-controller.ts`、`desktop/src/ui/engines-accounts-controller.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/ui/app.ts`、`desktop/src/cockpit.css`、`desktop/src-tauri/src/notifications.rs`、`desktop/src-tauri/objc/user_notifications.m`
  - 存量测试同步更新：`tests/mobile-companion-core.test.mjs`（`capabilities` 新增键与 SSE 过滤）、`tests/desktop-core-switch-dom.test.mjs`（`/whoami` 优先校验与新断开/切机流程）
  - 活文档同步更新：`docs/feature-map/features/mobile-companion-and-pairing.md`、`docs/feature-map/features/desktop-shell-and-ux.md`

### 6.3 自动化测试与真实验收矩阵

#### 1. 核心与桌面自动化测试（新增 `tests/multi-host-core.test.mjs`、`tests/desktop-multi-host.test.mjs`）
1. **首个端到端门禁（远端真实在线 + 零工厂泄露）**：
   - `remote_desktop` 配对成功后直接连接驾驶舱（不调用 `/snapshot` 与 `/projects`），成功进入 `live` 在线状态，发送消息、接收实时 SSE 增量、触发 SSE `reset` 恢复、核心重启后重连回到 `live`；
   - 混合产生工厂门禁/候选/越界事件与驾驶舱事件，核验 `remote_desktop` 与 `mobile_cockpit` 在历史补发与实时 SSE 中**一条工厂实体事件也收不到**，且 `sync` 游标正常推进不触发误 `gap`。
2. **SQLite `v72` 与 `HostIdentityService`**：
   - 存量 `v71` 库（含活跃与已吊销设备、已消费与未消费挑战）无损升 `v72`，`PRAGMA foreign_key_check` 通过；验证表级联合约束拒绝 `(scope='remote_desktop', platform='ios')`；并发 `ensure()` 回读唯一 128-bit `hostId`；`reset-host-identity` 正常重置。
3. **双作用域安全与对象级守卫**：
   - 交叉兑换返回 `409 PAIRING_SCOPE_MISMATCH` 且原挑战码未被消费；手机码与 Mac 码并存时 `GET /pair/challenge/:id` 精准区分各自状态；
   - `remote_desktop` 越权调用信任根接口、工厂接口、引擎写/排序/刷新/账号管理、项目新增/重定位（未配白名单或含 Hook）、`PATCH /projects/:id` 含 `worktree`（含 `null`）或 `accountPolicies`、`/stages/:id/escape`、以及针对工厂工作项调用 `/work-items/:id/(retry|stop|resume)` 和 `/interventions/:id/correct` → **全部返回 `403 HOST_ADMIN_ONLY`**；
   - `mobile_cockpit` 越权仍返回 `403 DESKTOP_ONLY`（含 `/stages/:id/retry-input`、`/stages/:id/handoff`、`/sessions/:id/delete-preview`）；
   - `desktop:<deviceId>` 与 `mobile:<deviceId>` 的审批、打断、输入来源与取消归类全链路准确。
4. **向后兼容、二维码与中文推送**：
   - `qrPayload` 保持 4 字段且即使 40 汉字主机名下 `encodeQrMatrix()` 依然成功；
   - Push Relay 默认 `includeHostName === false`（原标题无变化）；显式开启并设为「公司 Mac」时，ntfy UTF-8 JSON 投递通过真实 Node `http.request` 无 `ERR_INVALID_CHAR` 且深链接带 `&host=<hostId>`；
   - 客户端面对旧 Core（无 `multiHost` / `remoteDesktopPairing` 能力位）不发新字段、不调 `/host/summary`、绝不降级远端 Mac 配对。
5. **桌面端安全切机、凭证代次与本机壳双层守卫**：
   - 存量 `agent-os.coreUrl` 零摩擦迁移且复用原 Keychain account；
   - 同 `hostId` 新地址绝不静默发送旧令牌；旧异步 `401` 携带旧 `credentialRevision` 绝不误删新配对令牌；网络错误/代理 401 不删令牌；
   - 全部 9 处本机外壳调用点在 `remote_desktop` 与非默认端口未确认回环下，既隐藏 UI 又在执行边界拦截；
   - 深链接与原生通知携带 `hostId` 自动走未保存保护并切换目标主机；未知 `hostId` 不静默回退当前主机；`device` 身份在 404 时绝不进入工厂；
   - `tests/desktop-native-dialogs.test.mjs`（零原生弹窗）与 `pnpm map:check` 全绿。

#### 2. 真实渲染与双机端到端验收（HITL）
1. **视觉与无障碍验收（打包 macOS WKWebView：亮色 / 暗色 / `600px` 窄窗）**：
   - 核对左下角主机切换器、添加远端 Mac 弹层与统一设备管理弹窗：90/10 中性色、单一强调色（无滥用高饱和状态红点）、`14/16/18px` Geist 字阶、4px 栅格、零嵌套盒、零副标题、对比度 ≥ 4.5:1、全键盘导航与 `prefers-reduced-motion`。
2. **双 Mac 真机闭环（Tailscale Serve）**：
   - 公司 Mac 生成 `远端 Mac` 配对串 → 家里 Mac 粘贴 5 秒连入 → 验证立刻进入 `live` 在线态 → 完成发消息、审批、工作台编辑保存远端文件、防休眠开关与远程平滑重启；
   - 在左下角主机切换器于「本机 ↔ 公司 Mac」一键来回切换，确认草稿拦截、会话、通知去重与本地偏好互不串台；点击系统通知跨主机直达对应会话；
   - 公司 Mac 吊销家里 Mac → 家里 Mac 下一次请求局部标为「已吊销」并可一键切回本机，本机核心与手机均不受影响。
3. **一机多 Mac 手机闭环（待 `armil-ios` 同步后）**：一台 iPhone 同时绑定家里 Mac 与公司 Mac，分别开启推送并核对深链接自动切机直达目标会话。
