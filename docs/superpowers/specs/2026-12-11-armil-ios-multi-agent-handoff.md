# Armil iOS（`armil-ios`）开放式多 Agent 平台跟进交接文档

- **上游 Core / 桌面端基线**：`cheese-agent-os`（`MA-01`～`MA-05` 已落地并通过终验）
- **协议版本**：`/api/v1/*`（`protocolVersion: 1`，增量向后兼容；`GET /api/v1/health` 新增 `capabilities.dynamicEngines: true`、`capabilities.mcpCollaboration: true`）
- **上游参考文档与真源**：
  - 核心与桌面端设计文档：`docs/superpowers/specs/2026-12-11-multi-agent-platform-design.md`
  - 移动端 Core 协议基线：`docs/superpowers/specs/2026-12-08-mobile-companion-core-api-design.md`
  - 实时 OpenAPI 契约：`GET /api/v1/openapi.json`（源码见 `src/task-center/api-contract.ts` 与 `src/task-center/cockpit-account-contract.ts`）
  - 30+ 单色几何品牌 SVG 参考：`desktop/src/ui/brand-icons.ts`

---

## 一、背景与核心原则

Armil Core 已从固定三引擎（`claude-code / codex / agy`）升级为**开放式多 Agent 平台**，统一纳管 33+ 国内外主流 CLI（`dsh / codebuddy / mcode / zcode / qoder / qwen-code / kimi / mimo / iflow / trae / omp / pi / gemini-cli / opencode / cursor / copilot` 等）及用户自定义 ACP / Pi-RPC 命令。

`armil-ios` 的跟进目标分两层：
1. **P0（必须优先，防崩溃）**：解除所有固定三引擎/来源/账号类型 `enum` 严格解码，确保面对任意新引擎 ID、Pi/OMP 协议字段与 `env_profile` 账号时**零解码失败、正常对话/审批/看 Diff/原地交接**。
2. **P1（体验对齐）**：消费 Core 下发的 `EngineCapabilities`、单色品牌图标元数据、异构交接能力预检（`handoff-preflight`）、只读协作分工预设（`collaboration-presets`）与 `L1/L2/L3` 安全分级徽标，做到**零引擎硬编码**。

> **权限边界（非目标）**：新增的目录发现、官方 ACP Registry 同步、自定义命令接入、引擎增删/排序/模型偏好修改、协作预设增删改等管理写接口在 Core HTTP 层对移动令牌（`mobile:<deviceId>`）**机械返回 `403 DESKTOP_ONLY`**。iOS 端只消费运行态与只读配置，不提供本机 CLI 管理表单。

---

## 二、P0 必改项：解码容错与协议兼容（防白屏/解码报错）

请在 `armil-ios` 全仓搜索 `claude-code`、`codex`、`agy`、`Engine`、`AccountKind`、`ModelSource`、`ContextUsage` 等 `Codable` 定义，逐项核对以下 5 处高危位置：

### 1. 开放 `engine` 字段（高危！）
- **现状风险**：如果 iOS 把 `engine` 声明为固定 Swift `enum`（仅含 `claude-code` / `codex` / `agy`）且无 fallback，当用户在 Mac 桌面端启用 `dsh`、`omp`、`custom:*` 后，`GET /api/v1/cockpit`、`GET /api/v1/cockpit/engines` 或会话详情解码会整包失败。
- **新契约**：`engine` 为开放字符串，匹配 `^[a-z0-9][a-z0-9:_-]{0,63}$`（如 `"dsh"`, `"codebuddy"`, `"omp"`, `"pi"`, `"custom:corp-agent"`）。
- **涉及位置**：
  - `CockpitSnapshot.agents[].engine`
  - `CockpitSnapshot.engines[].engine` 与 `GET /api/v1/cockpit/engines` 的 `engines[].engine`
  - `Session.rounds[].agent.engine`
  - `Session.nativeAgents[agentId].engine`
  - `DelegationRecord` / 协作评审人中的 `engine`
  - `CockpitProject.accountPolicies`（字典 key 已从固定 3 键扩展为任意 `engineId`）
- **建议实现**：改为 `String` 或带 `case other(String)` 的自定义 `Codable` 包装类型。

### 2. `source` 枚举新增 `"pi-rpc"`
- `Session.model.source` 与 `Session.contextUsage.source` 取值范围由 `claude | codex | acp` 扩展为：
  ```
  "claude" | "codex" | "acp" | "pi-rpc"
  ```
- 建议全部采用未知值容错解码（fallback 到 `.unknown(String)`），避免后续新增协议再触发解码错误。

### 3. 账号 `kind` 枚举新增 `"env_profile"`
- `CockpitEngineStatus.accountsPreview[].kind` 与 `GET /api/v1/cockpit/engines` 的 `accounts[].kind` 取值范围扩展为：
  ```
  "host_default" | "oauth" | "relay" | "api_key" | "env_profile"
  ```

### 4. `ApprovalView.questions` 解除引擎硬编码限制
- Core 已将 Pi / OMP 扩展的 `input / editor / select` 交互请求归一化为标准 `ApprovalView.questions`（结构与 Codex `requestUserInput` 一致，单题 `id = "value"`，`isOther = true` 表示可自由文本输入，`options` 非空表示单选），提交仍走 `POST /api/v1/stages/:stageId/approvals/:requestId`：
  ```json
  { "decision": "allow", "answers": { "value": ["staging"] } }
  ```
- 请确保 iOS 端渲染结构化提问卡片时**只依据 `!(approval.questions?.isEmpty ?? true)` 判断**，不要写死 `engine == .codex`。

### 5. `GET /api/v1/health` 能力探测
- 新增两个可选布尔能力标志：
  ```json
  {
    "ok": true,
    "protocolVersion": 1,
    "capabilities": {
      "mobilePairing": true,
      "keepAwake": true,
      "pushRelay": true,
      "collaborationV2": true,
      "coreRestart": true,
      "dynamicEngines": true,
      "mcpCollaboration": true
    }
  }
  ```
- 当旧版 Core 未返回 `dynamicEngines` 时，优雅回退旧三引擎逻辑。

---

## 三、完整增量数据契约（Core 实装真源）

### 3.1 `EngineCapabilities`（挂在 `agents[]` 与 `engines[]` 上）

```json
{
  "streaming": true,
  "interrupt": true,
  "nativeResume": "native",
  "images": "path-fallback",
  "modelSwitch": "live",
  "allowCustomModel": true,
  "effort": false,
  "serviceTier": false,
  "permissionModes": ["default", "auto", "bypassPermissions"],
  "hostApproval": "acp-host",
  "accountPool": "env-profiles",
  "goalMode": "none",
  "terminalHandoff": "open-cwd",
  "collaboration": {
    "asParent": "mcp",
    "asChild": true,
    "safetyTier": "L2-host-gate"
  }
}
```

字段枚举速查（所有枚举均建议在 Swift 侧做未知字符串兜底）：
- `nativeResume`: `"native" | "none"`
- `images`: `"native" | "path-fallback"`
- `modelSwitch`: `"live" | "next-turn" | "startup-only" | "none"`
- `permissionModes`: `string[]`（如通用 ACP 为 `["default","auto","bypassPermissions"]`；Pi / OMP 为 `["auto"]`）
- `hostApproval`: `"native" | "acp-host" | "pi-host" | "none"`
- `accountPool`: `"full-isolated" | "env-profiles" | "host-only"`
- `goalMode`: `"native" | "marker-loop" | "none"`
- `terminalHandoff`: `"native-resume" | "open-cwd" | "none"`
- `collaboration.asParent`: `"mcp" | "cli" | "host-tool" | "both" | "none"`
- `collaboration.asChild`: `boolean`
- `collaboration.safetyTier`: `"L1-sandbox" | "L2-host-gate" | "L3-snapshot"`

### 3.2 `GET /api/v1/cockpit` 增量字段（`agents[]` 与 `engines[]`）

`agents[]` 单项新增可选字段：
```json
{
  "id": "local-dsh",
  "name": "DSH",
  "engine": "dsh",
  "displayName": "DeepSeek DSH",
  "shortName": "DSH",
  "iconKey": "dsh",
  "protocol": "acp",
  "category": "cn",
  "safetyTier": "L2-host-gate",
  "capabilities": { "...": "..." },
  "permissionMode": "auto",
  "projectIds": ["..."],
  "defaultModel": "deepseek-reasoner",
  "models": [],
  "allowCustomModel": true
}
```

`engines[]` 单项（`CockpitEngineStatus`）与 `GET /api/v1/cockpit/engines` 新增可选字段：`displayName`、`shortName`、`iconKey`、`protocol`、`category`、`sortOrder`、`safetyTier`、`capabilities`、`modelPrefs`（`{ defaultModel?, customModels?, hiddenModels?, modelOrder? }`）。

### 3.3 移动端白名单新增接口（均已对 `mobile:<deviceId>` 放行）

1. **异构交接能力落差预检（只读）**
   - `GET /api/v1/stages/:stageId/handoff-preflight?agentId=<targetAgentId>&mode=inplace|fork`
   - 响应 `200 OK`：
     ```json
     {
       "mode": "inplace",
       "sourceEngine": "claude-code",
       "targetEngine": "dsh",
       "targetCapabilities": { "...": "..." },
       "nativeResumeAvailable": false,
       "forceFreshBriefing": false,
       "degradations": [
         { "code": "images_path_fallback", "message": "历史图片将转为本地路径引用交给 DSH" },
         { "code": "goal_mode_not_continued", "message": "当前目标模式不会延续至 DSH" }
       ],
       "noticeText": "历史图片将转为本地路径引用交给 DSH；当前目标模式不会延续至 DSH"
     }
     ```
   - `degradations[].code` 取值：`"native_resume_unavailable" | "images_path_fallback" | "goal_mode_not_continued" | "safety_tier_snapshot_only"`。
   - **注意**：Core 不返回 `severity` 字段，iOS 侧不要将 `severity` 设为必填。

2. **协作分工预设列表（只读）**
   - `GET /api/v1/cockpit/collaboration-presets`
   - 响应 `200 OK`：
     ```json
     {
       "presets": [
         {
           "id": "builtin-dual-sota",
           "name": "Claude 主写 + Codex / DSH 复核",
           "label": "Claude 主写 + Codex / DSH 复核",
           "description": "高风险改动由 Claude 主控实现，Codex 与 DeepSeek DSH 并行只读双核复核",
           "primaryEngine": "claude-code",
           "strategy": "dual_review",
           "defaultScope": "turn",
           "slots": [
             { "role": "逻辑与回归复核", "engine": "codex", "mode": "readonly" },
             { "role": "深度边界排查", "engine": "dsh", "mode": "readonly" }
           ],
           "isBuiltin": true,
           "sortOrder": 10,
           "createdAt": "...",
           "updatedAt": "..."
         }
       ]
     }
     ```
   - 注意：`POST/PATCH/DELETE /api/v1/cockpit/collaboration-presets*` 对移动令牌返回 `403 DESKTOP_ONLY`。

3. **原地交接响应增量字段**
   - `POST /api/v1/stages/:stageId/switch` 响应 `202 Accepted` 新增可选 `degradations?: string[]`。
   - 备注：`POST /api/v1/stages/:stageId/handoff`（另开 Worktree 分叉交接）当前尚未加入移动端白名单（仅原地 `switch` 与 `fork-summary` 放行）；如需在 iOS 上开放分叉交接，须同步在 Core `src/task-center/http.ts:isDeviceAllowedRoute` 增补白名单。

---

## 四、P1 交互与 UI 迭代清单（按优先级拆分切片）

### 切片 `IOS-MA-01`：模型层开放化与零崩溃兼容（P0，最先落地）
- [ ] 全仓排查 `engine` / `source` / `kind` / `protocol` / `safetyTier` 严格枚举，改造为开放 `String` 或带 `.other(String)` 兜底的 `Codable`。
- [ ] 在 `CockpitAgent`、`CockpitEngineStatus`、`CockpitEngineFullView`、`HealthCapabilities` 中新增 `displayName / shortName / iconKey / protocol / category / sortOrder / safetyTier / capabilities / modelPrefs`。
- [ ] 核对审批表单卡片：`questions` 渲染与提交只依赖 `questions` 非空，不判断引擎类型（确保 Pi / OMP `input/editor/select` 正常作答）。
- [ ] 单测覆盖：构造包含 `dsh`（`acp` / `env_profile`）、`omp`（`pi-rpc` / `L3-snapshot` / `permissionModes:["auto"]`）、`custom:corp`（`nativeResume:"none"`）的 `/api/v1/cockpit` 与 `/api/v1/cockpit/engines` JSON 快照解码 100% 通过。

### 切片 `IOS-MA-02`：能力驱动会话控件与统一品牌图标（P1）
- [ ] **单色品牌图标库**：按 `iconKey` 映射常用主流 Agent 单色 SF Symbol / 矢量图标（`claude / codex / agy / dsh / codebuddy / mcode / zcode / qoder / qwen / kimi / mimo / iflow / trae / omp / pi / gemini / opencode / cursor / copilot / custom`），未知键平滑回退通用终端图标；展示名优先 `shortName ?? displayName ?? name`。
- [ ] **能力驱动显隐**（新建会话页 + 会话底栏/抽屉）：
  - `Goal 模式`：仅 `capabilities?.goalMode != .none` 时显示；
  - `速度档位`：仅 `capabilities?.serviceTier == true` 时显示；
  - `思考强度`：仅 `capabilities?.effort == true || !(effort?.supported?.isEmpty ?? true)` 时显示；
  - `权限模式`：按 `capabilities?.permissionModes` 过滤可选项；当仅支持 `["auto"]` 且 `hostApproval == "none"`（如 Pi / OMP）时，隐藏「逐项询问 / 全量放开」并展示 1 行 L3 快照兜底提示。
- [ ] **引擎/账号视图自适应**：
  - `accountPool == "full-isolated"`：保持现有多账号卡片与 5H/7D 额度进度条；
  - `accountPool == "env-profiles"` 或 `"host-only"`：仅展示当前环境 Profile 列表与切换按钮（`switch-account`），**不渲染空的 5H/7D 额度条**。

### 切片 `IOS-MA-03`：多 Agent 选择器与异构交接预检（P1）
- [ ] **可搜索 Agent 选择器**：当已启用 `agents.count > 4` 时，在新建会话与原地切换 Sheet 顶部展示搜索框（匹配 `displayName / shortName / engine`），保持按 `sortOrder` 排序。
- [ ] **异构交接 Sheet（`switch`）增强**：
  - 列表分区展示：`当前` / `曾参与本会话（优先原生接回，依据 session.nativeAgents）` / `其他已启用`；
  - 选中目标 Agent 时调用 `GET /api/v1/stages/:stageId/handoff-preflight?agentId=...&mode=inplace`；
  - 若 `noticeText` 非空，在确认按钮上方展示单行中性柔和提示条（无落差时不占位）；
  - 切回不支持原生续接的引擎（如 `custom:*`）正常走 `POST /switch`（Core 自动通过 `skipNativeResume` 降级为 16K 分层摘要，不再 409）。

### 切片 `IOS-MA-04`：协作预设快选与 L1/L2/L3 防护分级（P1）
- [ ] 打开协作配置 Sheet 时调用只读 `GET /api/v1/cockpit/collaboration-presets`，顶部展示「常用分工预设」横向胶囊条；点击后按预设的 `strategy`、`defaultScope` 与 `slots` 自动匹配当前已启用的 Agent 填满评审槽位（未启用的槽位跳过并温和提示）。
- [ ] 评审槽位与子任务卡片展示克制中性防护标签：
  - `L1-sandbox` → `L1 沙箱`
  - `L2-host-gate` → `L2 审批拦截`
  - `L3-snapshot` → `L3 快照`
- [ ] 协作面板底部标明当前主控会话的协作通道（按主控 Agent `capabilities.collaboration.asParent`：`mcp` → `MCP 自动挂载`，`host-tool` → `Host Tool`，`cli` / `both` → `本机 CLI`）。

---

## 五、端到端验收核对清单

1. **旧/新 Core 双向兼容**：连接未升级旧 Core（无 `capabilities` / 无 `dynamicEngines`）与新 Core（含 33+ 引擎及 `custom:*`）均无崩溃或解码错误。
2. **非三家引擎完整闭环**：在 Mac 桌面端启用 `dsh`、`omp` 与 1 个 `custom:*` 引擎后，在 iOS 上完成：新建会话 → 流式回复 → 查看 Diff → 审批/Pi 结构化提问作答 → 原地切换到另一个引擎（触发 `handoff-preflight` 提示）→ 验收。
3. **能力显隐准确**：切到 `dsh` 时隐藏 Goal 与速度档；切到 `omp` 时权限只保留 `auto` 且显示 L3 说明；引擎详情中非老三家不出现空 5H/7D 进度条。
4. **协作与红线**：在 iOS 套用协作预设后，查看主控通道与槽位 `L1/L2/L3` 标签；通用 ACP 子任务命中 L2 红线时，iOS 正常收到审批弹窗并可允许/拒绝。
