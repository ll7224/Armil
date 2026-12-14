# 移动端伴侣接入：Core 后端能力与协议契约设计（M-CORE-01 ~ M-CORE-05）

- **所属仓库**：`cheese-agent-os`（`src/task-center/`，纯后端能力，零 UI 耦合）
- **状态**：已完成（M-CORE-01 ~ M-CORE-05 已落地并通过终验）
- **关联文档**：
  - 阶段 1 品牌与交互定稿：[2026-12-07-mobile-brand-and-ui-phase1.md](./2026-12-07-mobile-brand-and-ui-phase1.md)
  - 桌面端配对与家机管理 Spec：[2026-12-08-desktop-mobile-pairing-design.md](./2026-12-08-desktop-mobile-pairing-design.md)
  - 独立开源 iOS 仓库（Armil）：`/Users/Apple/code/armil/docs/SPEC.md` & `/Users/Apple/code/armil/docs/PROTOCOL.md`

---

## 一、目标与边界

### 1.1 目标
为家机 `task-center` 后端补齐安全、可审计、与客户端解耦的移动端伴侣接入能力，使独立开源的 iOS 客户端 **Armil**（以及未来任何遵循本协议的外部客户端）能够在 Tailscale Serve HTTPS 直连下完成：
1. 2 分钟一次性配对码换取每设备独立令牌、单设备随时吊销；
2. 移动端全流程操作本机驾驶舱（`executor: local`）会话，且审计轨迹准确区分 `admin` 与 `mobile:<deviceId>`；
3. 家机可选 `caffeinate -i -s` 防休眠控制与通用 **Push Relay**（脱敏默认 + 60 秒桌面活跃静默）；
4. 冻结版本化 `/api/v1/*` 协议契约，保障跨仓库独立演进与前后兼容。

### 1.2 非目标与硬边界
- **不承担公网暴露或自建中转服务器**：继续默认监听 `127.0.0.1:7420`，远端访问由用户本机 Tailscale + Tailscale Serve 提供端到端 TLS。
- **不在 Core 内耦合 iOS 私有签名或 Apple Developer 证书**：推送通过通用 Push Relay 抽象（`ntfy / Bark / 自定义 APNs Relay`）送达，保持 `$0` 个人自签零门槛。
- **工厂门禁审批机械禁止移动端操作**：遵循 `desktop/PRODUCT.md:97`（方案/合并/发布三道门禁只能在桌面端决定），本 Spec 要求在 `http.ts` 鉴权层**机械强制返回 `403`**，而非仅靠移动端隐藏入口。

---

## 二、切片设计（M-CORE-01 ~ M-CORE-05）

### M-CORE-01：多设备令牌、审计身份与机械权限隔离

#### 1. 数据库迁移（`src/task-center/db.ts`，Migration `v62`）
当前最新迁移版本为 `v61`（`LATEST_SCHEMA_VERSION = 61`），新增 `v62` 迁移建表（不破坏现有 `admin_tokens`）：

```sql
CREATE TABLE device_tokens (
  id TEXT PRIMARY KEY,              -- 例如 dev_<8位短随机ID>
  device_name TEXT NOT NULL,        -- 例如 "iPhone 16 Pro"
  platform TEXT NOT NULL,           -- "ios" | "android" | "other"
  app_version TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,  -- SHA-256(明文令牌)，绝不存明文
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE TABLE pairing_challenges (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,   -- SHA-256(标准化一次性配对码)
  endpoint_hint TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,         -- created_at + 120s
  consumed_at TEXT,
  consumed_device_id TEXT
);

CREATE TABLE mobile_host_settings (
  key TEXT PRIMARY KEY,             -- 'keep_awake' | 'push_relay'
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

#### 2. 令牌格式与双主体鉴权（`src/task-center/auth.ts`）
- 管理员令牌维持现有 `aos_<32B base64url>` 不变，保证存量桌面端零迁移成本。
- 移动设备令牌采用明确区分前缀 **`aos_dev_<32B base64url>`**（同为 32 字节密码学随机数 + SHA-256 存储，明文仅在 `POST /api/v1/auth/pair` 返回一次）。
- 扩展 `AdminTokenStore`（或新增 `AuthTokenStore` 包装）提供 `authenticate(token): AuthIdentity | null`：
  ```ts
  export type AuthIdentity =
    | { kind: 'admin'; actor: 'admin' }
    | { kind: 'device'; deviceId: string; deviceName: string; actor: `mobile:${string}` };
  ```
- 保留原 `verify(token): boolean` 兼容内部旧调用，同时新增 `touchDeviceLastSeen(deviceId)`（内存节流每台设备最多每 `60s` 写库一次，避免高频轮询写放大）。
- 当收到已吊销的 `aos_dev_*` 令牌时，返回 `401 Unauthorized` 且响应体附机器可读错误码：`{ error: '设备令牌已吊销，请重新配对', code: 'DEVICE_TOKEN_REVOKED' }`。

#### 3. 命令行轮换隔离（`src/task-center/token-cli.ts`）
明确回答阶段 1 复检备忘中提出的轮换语义：
- `pnpm center:token rotate`：**仅轮换 `admin_tokens`**，**绝不连带吊销** `device_tokens` 中已配对手机（避免找回桌面端令牌导致手机被迫重新扫码）。
- `pnpm center:token rotate --all`：紧急处置模式，同时轮换管理员令牌并吊销全部移动设备令牌。
- `pnpm center:token devices`：列出已配对设备（`id / name / createdAt / lastSeenAt / status`）。
- `pnpm center:token revoke-device <deviceId|--all>`：无桌面端时的 CLI 应急吊销入口。

#### 4. `http.ts` 审计注入与接管兼容（关键缺陷前置规避）
- **审计身份替换**：将 `http.ts` 中驾驶舱写操作（`recordStageInput`、`recordApproval`、`recordTakeoverInterrupt`、`recordSessionIntervention`、`recordModelChange`、`recordEffortChange`、`recordPermissionModeChange`、交接/验收/目标/协作/归档等）原硬编码的 `ADMIN_ACTOR` 改为当前请求解析出的 `auth.actor`（桌面端仍记 `'admin'`，手机端记 `'mobile:<deviceId>'`）。
- **接管所有权兼容（规避 409 陷阱）**：现行 `http.ts:3179` 与 `http.ts:3213` 严格比对 `stage.takeover?.by !== ADMIN_ACTOR`。若移动端以 `mobile:<deviceId>` 调用 `/interrupt` 或 `/approvals/:reqId` 会触发误报 `409`。改造规则：
  - 新增 `isOwnerActor(actor: string): boolean`（匹配 `actor === 'admin' || actor.startsWith('mobile:')`）。
  - 对于本机驾驶舱会话（`workItem.template === 'session'`），当 `stage.takeover?.by` 与当前 `auth.actor` 同属机主主体集合时放行，同时在审计记录中保留真实执行者 `auth.actor`。
- **HTTP 层机械权限隔离（`403 Forbidden`）**：
  - `auth.kind === 'device'` **允许访问**：
    - `GET /api/v1/auth/whoami`、`DELETE /api/v1/auth/devices/me`
    - `GET /api/v1/cockpit`、`GET /api/v1/cockpit/sessions/:id`、`GET /api/v1/cockpit/sessions/:id/stream`、`GET /api/v1/cockpit/engines`、`GET /api/v1/cockpit/skills`、`GET /api/v1/cockpit/slash-catalog`
    - `POST /api/v1/cockpit/sessions/:workItemId/worktree/apply`、`POST /api/v1/cockpit/sessions/:stageId/switch-account`、`POST /api/v1/cockpit/sessions/:workItemId/archive`
    - `POST /api/v1/work-items`（限定 `template === 'session'`，拒绝工厂模板）
    - `POST /api/v1/attachments`、`GET /api/v1/attachments/:id`
    - 全部本机驾驶舱 `/api/v1/stages/:stageId/*` 接口（`input`, `command`, `interrupt`, `approvals/:reqId`, `model`, `effort`, `switch`, `fork-summary`, `permission-mode`, `goal*`, `collaboration*`, `diffs`, `files*`, `session-history`, `accept`）
    - `GET /api/v1/events`
    - `GET/PATCH /api/v1/host/keep-awake`、`GET/PATCH /api/v1/notifications/push`、`POST /api/v1/notifications/push/test`
  - `auth.kind === 'device'` **机械拒绝（`403`）**：
    - 工厂门禁审批（`/api/v1/gates/*`）、澄清/建议区/入站策略/发布回执等工厂写接口
    - 供应商密钥与接入配置（`/api/v1/setup*`）、引擎账号增删改与登录（`/api/v1/cockpit/engines/:e/accounts*`, `/api/v1/cockpit/login*`）
    - 配对出码（`POST /api/v1/auth/pair/challenge`）、查看或吊销其他设备（`GET /api/v1/auth/devices`、`DELETE /api/v1/auth/devices/:otherId`）
    - 桌面活跃心跳（`POST /api/v1/desktop/activity`）

---

### M-CORE-02：2 分钟一次性配对接口与设备管理

#### 1. 生成一次性配对挑战（桌面端调用）
- **接口**：`POST /api/v1/auth/pair/challenge`（仅 `admin`）
- **逻辑**：
  1. 作废此前尚未过期的旧挑战码（任意时刻仅保留最新 1 枚活跃挑战，防止堆积）；
  2. 生成 8 位 Crockford Base32 字符（去除 `I/L/O/U`，格式化为 `XXXX-XXXX`，40-bit 熵，兼顾扫码与手输）；
  3. 仅在数据库写入 `SHA-256(normalize(code))`，有效期 `120` 秒；
  4. 尽力探测本机 Tailscale Serve HTTPS 地址（执行只读 `tailscale status --json` 与 `tailscale serve status --json`，超时 2s，失败不阻塞，返回 `tailscale: { installed, serveUrl, warning? }`）。
- **响应 `201 Created`**：
  ```json
  {
    "challengeId": "pch_...",
    "code": "K7M4-9X2Q",
    "expiresAt": "2026-12-08T01:32:00.000Z",
    "ttlSeconds": 120,
    "endpoint": "https://mac-studio.tail1234.ts.net",
    "qrPayload": "{\"v\":1,\"endpoint\":\"https://mac-studio.tail1234.ts.net\",\"code\":\"K7M4-9X2Q\",\"expiresAt\":\"2026-12-08T01:32:00.000Z\"}",
    "tailscale": {
      "installed": true,
      "serveUrl": "https://mac-studio.tail1234.ts.net"
    }
  }
  ```

#### 2. 换取独立设备令牌（移动端扫码 & 手动回退共用）
- **接口**：`POST /api/v1/auth/pair`（无需既有令牌；内置内存速率限制：单来源每分钟最多 `5` 次失败，超限返回 `429 Too Many Requests`）
- **请求体**：
  ```json
  {
    "code": "K7M4-9X2Q",
    "deviceName": "iPhone 16 Pro",
    "platform": "ios",
    "appVersion": "0.1.0"
  }
  ```
- **原子状态机（`BEGIN IMMEDIATE`）**：
  - 标准化 `code`（去空白、去连字符、转大写）后查 `code_hash`；
  - 未命中 → `401` `{ error: "配对码无效", code: "PAIRING_CODE_INVALID" }`；
  - `consumed_at IS NOT NULL` → `409` `{ error: "配对码已被使用，请在 Mac 重新生成", code: "PAIRING_CODE_USED" }`；
  - `now > expires_at` → `409` `{ error: "配对码已过期，请在 Mac 重新生成", code: "PAIRING_CODE_EXPIRED" }`；
  - 校验通过 → 同事务标记 `consumed_at` 并插入 `device_tokens`，返回明文令牌（仅此一次）。
- **响应 `201 Created`**：
  ```json
  {
    "deviceId": "dev_8f3a1c2b",
    "deviceName": "iPhone 16 Pro",
    "actor": "mobile:dev_8f3a1c2b",
    "token": "aos_dev_<43 chars>",
    "protocolVersion": 1
  }
  ```

#### 3. 设备列表与单设备吊销
- `GET /api/v1/auth/devices`（仅 `admin`）：返回全部设备摘要（含已吊销最近 30 天记录，**绝不返回 `token_hash`**）。
- `DELETE /api/v1/auth/devices/:deviceId`（仅 `admin`）：设置 `revoked_at = now`，立即生效。
- `DELETE /api/v1/auth/devices/me`（仅 `device`）：手机端主动解除配对并吊销自身令牌。

---

### M-CORE-03：健康能力协商、轻鉴权与桌面活跃心跳

1. **`GET /api/v1/health`**（继续免鉴权，仅判网络连通与协议版本）：
   ```json
   {
     "ok": true,
     "protocolVersion": 1,
     "capabilities": {
       "mobilePairing": true,
       "keepAwake": true,
       "pushRelay": true
     }
   }
   ```
2. **`GET /api/v1/auth/whoami`**（需有效 `admin` 或 `device` 令牌）：
   - 供 iOS 冷启动第 2 步轻量核验钥匙串令牌（不触发完整 cockpit 扫描）；
   - 返回 `{ kind, actor, deviceId?, deviceName?, hostName, protocolVersion: 1 }`；
   - 令牌失效或被吊销直接返回 `401`（`code: 'DEVICE_TOKEN_REVOKED'`），触发 iOS 清空钥匙串并进入重新配对。
3. **`POST /api/v1/desktop/activity`**（仅 `admin`）：
   - 桌面端窗口聚焦或有交互时每 15 秒上报一次（可空体 `{ active: true }`）；
   - Core 仅在内存中记录 `lastDesktopActivityAt` 时间戳（不落库），用于 Push Relay 的 60 秒桌面活跃静默抑制。

---

### M-CORE-04：家机保活（`caffeinate -i -s`）与通用推送中继（Push Relay）

#### 1. 家机保活（`src/task-center/host-keep-awake.ts`）
- **接口**：
  - `GET /api/v1/host/keep-awake`（`admin` / `device`）
  - `PATCH /api/v1/host/keep-awake`（`admin` / `device`，体 `{ enabled: boolean }`）
- **安全实现**：
  - 仅在 `process.platform === 'darwin'` 时支持；非 macOS 返回 `{ supported: false, enabled: false, active: false, acPower: null }`。
  - 启动子进程固定参数：`caffeinate -i -s -w <process.pid>`（`-w` 绑定 Core 进程 PID，即使 Core `SIGKILL` 崩溃也能自动退出，**零孤儿进程**；且在 Core `SIGINT/SIGTERM` 停机钩子中显式清理）。
  - 通过只读 `pmset -g batt`（超时 1.5s）解析 `acPower: boolean | null`（`AC Power` vs `Battery Power`），供桌面端与手机端如实提示电源状态。
  - 开关状态持久化到 `mobile_host_settings('keep_awake')`，Core 重启后按上次设定自动恢复。

#### 2. 通用推送中继（`src/task-center/push-relay.ts`）
- **接口**：
  - `GET /api/v1/notifications/push`（`admin` / `device`；返回脱敏配置，密钥类字段仅返回 `hasSecret: boolean` + 末 4 位掩码）
  - `PATCH /api/v1/notifications/push`（`admin` / `device`；修改 `redacted: false` 时强制要求请求体携带 `confirmFullPreview: true`，否则 `400`）
  - `POST /api/v1/notifications/push/test`（`admin` / `device`；发送一条测试脱敏推送验证通道可达）
- **通道适配（统一接口 `PushProvider`）**：
  - `none`（默认关闭）
  - `ntfy`（`serverUrl` 默认 `https://ntfy.sh` 或自建地址 + `topic` + 可选 `token`）
  - `bark`（`serverUrl` + `deviceKey`）
  - `webhook`（通用 HTTPS POST 中继，用于自建 APNs 网关或 Pushover/Gotify 桥接）
  - **SSRF 防护**：所有中继 URL 强制要求 `https://`（仅测试环境允许 `http://127.0.0.1`），超时 `5s`，绝不跟随重定向泄露凭证。
- **触发规则与隐私约束**：
  - 复用 `desktop/src/notifications.ts` 相同的可行动事件集合（`approval`, `question`, `review`, `interrupted`, `goal_attention`, `delegation_approval`），按稳定去重键（如 `${workItemId}:${attempt}:approval:${approvalId}`）仅发一次，不重复轰炸。
  - **60 秒桌面活跃静默**：若 `Date.now() - lastDesktopActivityAt < suppressWhenDesktopActiveSeconds * 1000`（默认 `60s`），记录 suppressed 跳过外发。
  - **默认脱敏**：`redacted: true` 时标题仅含 `Armil · #<4位呼号>`、正文仅含类型短语（如 `Approval needed` / `Question waiting` / `Ready for review`），**绝不外发命令正文、代码 Diff、文件路径或对话内容**；附带深链接 `armil://session/<workItemId>?event=<kind>`。

---

### M-CORE-05：冻结移动端 `/api/v1/*` 契约清单（单点真相源）

以下端点为独立仓库 `/Users/Apple/code/armil` 对接的完整接口集（同时同步登记进 `src/task-center/api-contract.ts` 生成的 `/api/v1/openapi.json`）：

| 模块 | 方法与路径 | 说明与状态码 |
|---|---|---|
| 健康与鉴权 | `GET /api/v1/health` | 免鉴权；`200` 返回 `protocolVersion` 与 `capabilities` |
| | `POST /api/v1/auth/pair` | 免鉴权限流；`201` 换取 `aos_dev_*`；`401` 无效；`409` 过期/已用；`429` 限流 |
| | `GET /api/v1/auth/whoami` | 鉴权核验；`200` 返回身份；`401`（`DEVICE_TOKEN_REVOKED`） |
| | `DELETE /api/v1/auth/devices/me` | 手机自解绑；`200` |
| 队列与实时流 | `GET /api/v1/cockpit?history=summary&limit=10` | 拉取驾驶舱快照、项目、引擎、模型目录与会话列表 |
| | `GET /api/v1/cockpit/sessions/:id` | 单会话最新状态（`:id` 同时支持 `workItemId` 与 `stageId`） |
| | `GET /api/v1/cockpit/sessions/:id/stream` | 单会话 SSE 流式推送（`:id` 同时支持 `workItemId` 与 `stageId`） |
| | `GET /api/v1/events` | 全局 SSE 事件流（支持 `Last-Event-ID` 断点续传） |
| | `GET /api/v1/stages/:stageId/session-history?attempt=N&beforeRound=M` | 历史轮次分页补读（推荐传 `attempt` 校验乐观锁，省略时默认当前最新尝试） |
| 对话与打断 | `POST /api/v1/stages/:stageId/input?attempt=N` | 发送多行消息与附件 ID；向 V3 协作子会话发补充指令需带 `clientMessageId` 与 `delegation: { revision, runNo, attemptNo }`；`202` / `409` |
| | `POST /api/v1/stages/:stageId/command?attempt=N` | 执行斜杠命令；`202` / `409` |
| | `POST /api/v1/stages/:stageId/interrupt?attempt=N` | 打断当前运行轮；`202` / `409` |
| | `POST /api/v1/attachments` / `GET /api/v1/attachments/:id` | 原始字节上传（`X-Attachment-Name`）与带令牌下载 |
| 审批与提问 | `POST /api/v1/stages/:stageId/approvals/:requestId?attempt=N` | 工具批准/拒绝（支持 `message`）与结构化提问回答（`answers`）；`202` / `409` |
| 模型与控制 | `POST /api/v1/stages/:stageId/model?attempt=N` | 切换模型（可带 `effort`）；`202` / `400` / `409` |
| | `POST /api/v1/stages/:stageId/effort?attempt=N` | 切换思考强度；`202` / `400` / `409` |
| | `POST / DELETE /api/v1/stages/:stageId/switch?attempt=N` | Agent 交接排队与取消；`202` / `200` / `409` |
| | `POST /api/v1/stages/:stageId/permission-mode?attempt=N` | 仅 `default` / `auto` / `bypassPermissions`；`202` / `400` / `409` |
| | `POST /api/v1/cockpit/sessions/:stageId/switch-account` | 切换引擎账号；`200` / `409` |
| | `POST / DELETE /api/v1/stages/:stageId/goal?attempt=N`（及 `/pause`, `/resume`） | 目标模式启停与 Codex 暂停恢复；`202` / `409` |
| | `PATCH /api/v1/stages/:stageId/collaboration` | 协作复核与 V3 策略（V3 会话须带 `version: 3` 与当前 `revision`）；`200` / `409` |
| 协作 3.0 | `GET /api/v1/collaboration/routes?stageId=...` | 读取当前项目/会话已脱敏的可用协作组合（只读，不含凭据或地址，不开放账号增删）；`200` / `404` / `409` |
| | `GET /api/v1/stages/:stageId/delegations` | 读取会话协作状态、`activeChainSummary` 与子任务摘要；`200` / `404` / `409` |
| | `GET /api/v1/delegations/:id` | 读取子任务详情、子会话快照、`attempts`、`controls` 与 `chainSummary`；`200` / `404` / `409` |
| | `POST /api/v1/delegations/:id/control` | V3 统一版本化控制（`approve / deny / takeover / handback / return / stop-relay / cancel / reassign / waive`，审计 `mobile:<deviceId>`）；`200` / `400` / `409` |
| | `POST /api/v1/delegations/:id/(cancel\|reassign\|start-approval)` | 兼容旧版 V2 子任务操作（对 V3 任务返回 `409` 提示改走 `/control`）；`200` / `409` |
| Diff 与验收 | `GET /api/v1/stages/:stageId/diffs?attempt=N` | 读取逐轮与累计 Diff |
| | `POST /api/v1/stages/:stageId/accept?attempt=N` | 遵循 `canAccept` 与 V3 `deliveryGap` 门禁验收并冻结；`202` / `409` |
| | `POST /api/v1/cockpit/sessions/:workItemId/worktree/apply` | Worktree 改动应用回本地（非运行态）；`200` / `409` |
| 新建任务 | `POST /api/v1/work-items` | 仅 `template: "session"`（本机驾驶舱）；`201` / `400` |
| 家机与推送 | `GET / PATCH /api/v1/host/keep-awake` | `caffeinate -i -s` 状态、AC 电源与开关 |
| | `GET / PATCH /api/v1/notifications/push` & `/test` | Push Relay 配置、隐私开关与连通测试 |

> **自主协作 3.0 移动端分阶段对接指南**：完整的阶段 1～3 契约、字段定义、状态映射与验收清单见 [2026-12-13-cockpit-collaboration-v3-design.md §7.2](./2026-12-13-cockpit-collaboration-v3-design.md#72-移动端armil-ios协同契约与分阶段落地)。

---

## 三、测试与验收清单（执行阶段必过）

新增单元测试与集成测试 `tests/mobile-companion-core.test.mjs`，覆盖：
1. **迁移 `v62`**：从 `v61` 无损升级、重复打开幂等、原 `admin_tokens` 零回归。
2. **令牌生命周期**：配对码正常换取 `aos_dev_*`、二次重放返回 `409 PAIRING_CODE_USED`、超时返回 `409 PAIRING_CODE_EXPIRED`、连续错误触发 `429`、单设备吊销后立即 `401 DEVICE_TOKEN_REVOKED`。
3. **轮换隔离**：`AdminTokenStore.issue()`（即 `center:token rotate`）后已有 `device_tokens` 仍可用；`--all` 模式全部吊销。
4. **机械权限边界**：`mobile:<deviceId>` 调用 `/api/v1/gates/*`、`/api/v1/setup*`、`/api/v1/auth/pair/challenge`、工厂模板 `POST /api/v1/work-items` 均稳定返回 `403`。
5. **接管与审计**：`mobile:<deviceId>` 对 `admin` 创建的驾驶舱会话执行 `approvals` 与 `interrupt` 均成功返回 `202`，且数据库干预/审计表准确记录 `actor = 'mobile:<deviceId>'`。
6. **保活与推送**：注入假进程验证 `caffeinate -i -s -w <pid>` 启停清理；验证默认脱敏不泄露命令正文、未传 `confirmFullPreview: true` 拒绝关闭脱敏、桌面活跃 `60s` 内静默抑制、去重键不重复推送。
