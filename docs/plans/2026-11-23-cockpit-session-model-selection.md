# 偃师驾驶舱：按 CLI 选择与切换会话模型开发文档

日期：2026-11-23  
状态：设计已确认，待实施  
适用范围：驾驶舱本机会话（`executor: 'local'`，`template: 'session'`），覆盖 Claude Code、Codex、agy (ACP) 三个引擎。**本次不改动工厂模式（Docker / 远端 Worker / 模型代理）的静态 Agent 配置与计费规则**，待驾驶舱跑通顺畅后再向工厂模式演进。

---

## 1. 背景与目标

### 1.1 现状问题
1. **新建会话不能选模型**：驾驶舱新建表单（`desktop/src/ui/cockpit.ts`）只有 `Agent` 与 `权限` 两个选择器；`GET /api/v1/cockpit` 只下发 `{ id, name, engine, permissionMode }`，不含任何模型目录信息。
2. **数据层缺少会话级模型字段**：`work_items` 表有 `permission_mode` 覆写字段，但没有 `model` 字段。若要切换不同模型，管理员只能为每个模型重复配置多个 Agent 条目。
3. **三引擎模型下发与回显割裂**：
   - Claude Code 仅在启动时按 `agent.model !== 'default'` 传 `--model`，未回读 `system/init` 中的运行时模型，也不支持会话中切模。
   - Codex 仅在启动时传 `-c model=...`，未回读 `thread/start` 返回的运行时模型，也不支持会话中切模。
   - agy (ACP) 在 `local-executor.ts` 里仅写入 `AGENT_OS_GEMINI_MODEL` 环境变量，但 ACP 并不读取该变量；`session/new` 后也未调用 `session/set_config_option`。且 `agy-live.ts` 中 `config_option_update` 的解析与实测协议格式不一致。
4. **无法按 CLI 动态呈现对应模型**：不同 CLI 的模型体系完全不同（Anthropic / OpenAI / Gemini ACP），新建或会话中需要按当前所选 CLI 引擎严格隔离并展示对应模型列表。

### 1.2 已确认的设计决策
| 维度 | 已确认决定 |
| :--- | :--- |
| 模型列表来源 | **方案 C（混合策略）**：配置优先（`agent.models`）+ 本机 CLI 轻量探测与缓存 + 运行时同步 + 引擎内置兜底 |
| 改造范围 | **一步到位**：新建会话按 CLI 选模型 + 会话头部统一回显实际模型 + 会话运行中动态切换模型 |
| 自定义模型输入 | **支持**：Claude Code 与 Codex 支持在下拉末项选「自定义…」展开紧凑输入框手填任意模型 ID；agy 受 ACP 枚举约束不开放任意手填 |
| agy 非枚举模型处理 | 新建会话时由后端按已知 ACP 枚举拦截；若运行期 ACP 仍拒绝（如 `-32602`），记录明确 `modelError` 提示用户，以 ACP 当前模型继续，不中断会话 |
| 影响范围 | 仅改驾驶舱本机会话（`session`），不改工厂模式 |

---

## 2. 前置协议核实结论（2026-11-23 隔离探针）

以下结论均于 2026-11-23 在本机隔离临时目录 + localhost 假模型（未触碰真实账号、真实模型或公网）下实测确认，作为本文档协议实现的直接依据：

| 引擎（实测版本） | 模型列表发现 | 启动指定模型 | 运行时回显来源 | 会话中切模方式 | 实测结论与关键边界 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Claude Code** (`2.1.311`) | `control_request: { subtype: 'initialize' }` 响应 `response.models`（零网络，实测返回 6 项：`default / opus / fable / sonnet / haiku / claude-sonnet-4-6`）+ 读取 `~/.claude/settings.json` | `--model <model>`（`default` 时省略） | `system/init` 事件的 `model` 字段；`set_model` 的 `control_response` | `control_request` `{ subtype: 'set_model', model }` | 实测从 `claude-sonnet-4-6` 切到 `claude-opus-4-6` 及自定义名 `custom-model-abc` 均生效，后续请求与 `system/init` 均切换为新模型。**注意**：`set_model` 会触发 CLI 向模型上游发一次非流式校验请求，校验失败返回 `control_response: { subtype: 'error', error, error_code, model }` 并保留原模型 |
| **Codex** (`0.171.0`) | `codex app-server` 的 `model/list` RPC（**纯本地离线可用**，实测返回 11 个模型含 `id / model / displayName / isDefault`）+ 读取 `~/.codex/config.toml` | `thread/start` / `thread/resume` 传 `model`（同时保留 `-c model=...` 启动参数） | `thread/start` / `thread/resume` 响应的 `result.model` | 下一次 `turn/start` 传 `model` | 实测第 1 轮使用 `thread/start.model`，第 2 轮 `turn/start` 传入新 `model` 后实际请求即切换；官方 JSON Schema 明确说明 `turn/start.model` 为 *"Override the model for this turn and subsequent turns."*，UI 需标注「下一轮生效」 |
| **agy** (`1.5.12`) | `agy models` 需要登录态且联网，**不用于离线探测**；新建会话目录使用持久化缓存的 ACP `configOptions` + 配置 + 内置兜底；进入会话后以本次 `session/new` / `session/load` 实时返回的 `configOptions` 为准 | `session/new` / `session/load` 完成后，若指定模型非 `default` 且不同于 `currentValue`，发 `session/set_config_option` | `session/new` / `session/load` 的 `configOptions` 与 `session/update(config_option_update)` | `session/set_config_option` `{ sessionId, configId, value }` | 实测 `session/new` 返回 8 个模型选项（`{ value, name }`），`session/set_config_option` 切到 `gemini-4-neon` 后实际请求 URL 变为 `/v1beta/models/gemini-4-neon:streamGenerateContent`。**已知边界**：Magpie 自定义模型传给 ACP 返回 `-32602`（见 `2026-11-20-cockpit-verification.md`）。**发现现有缺陷**：`agy 1.5.12` 的 `config_option_update` 载荷为 `{ sessionUpdate: 'config_option_update', configOptions: [...] }`（数组），而当前 `src/task-center/agy-live.ts` 只解析平铺的 `update.configId / update.value`，本次一并修复 |

---

## 3. 核心设计原则与不变量

1. **不拿配置冒充运行时实际模型**：延续驾驶舱既有诚实原则，严格区分 `requested`（用户请求/切换的目标模型）与 `value` + `source`（CLI 实际回报的运行时模型）。若 CLI 尚未回报或切模失败，界面如实展示状态或错误，不伪造已生效。
2. **严格按引擎隔离，绝不跨引擎串模**：
   - 切换 Agent 时联动刷新模型选项与默认值；
   - 跨引擎转交（Handoff）时不继承源会话的 `model`，默认使用目标 Agent 的默认模型；
   - 后端校验拒绝明显的非法输入（空字符串、超长、控制字符、agy 非枚举值）。
3. **本机探测非阻塞、零计费、零登录弹窗**：
   - `GET /api/v1/cockpit` 永远同步读取内存/文件缓存，不等待外部子进程完成；
   - 探测在核心启动后异步触发、带超时控制与防重入锁；Claude 仅做 `initialize` 握手后立即关闭 stdin，Codex 仅做 `initialize → initialized → model/list` 后退出，agy 不调用联网命令 `agy models`，仅消费真实 ACP 会话回写的 `configOptions` 缓存。
4. **持久化与重启可重放**：
   - 会话初始选模落库 `work_items.model`；
   - 运行态与切模状态落控制目录 `local.json` / `agy.json` / `codex.json`，控制指令落 `inbox/`，核心重启后重放日志结论一致；
   - 续接（`resume`）同一会话时默认沿用上一次尝试最后生效的模型（`previous.requestedModel`）。

---

## 4. 模块详细设计

### 4.1 模型目录与本机探测：`src/task-center/session-model.ts`（新增）

#### 数据结构
```ts
export type SessionModelEngine = 'claude-code' | 'codex' | 'agy';
export type SessionModelOptionSource = 'default' | 'config' | 'cli' | 'builtin';

export interface SessionModelOption {
  value: string;
  label: string;
  source: SessionModelOptionSource;
}

export interface AgentModelCatalog {
  defaultModel: string;
  options: SessionModelOption[];
  allowCustom: boolean;
  probedAt?: string;
}
```

#### 模型名校验规则
```ts
/** 允许常见模型 ID、别名、斜杠/冒号/点/括号后缀（如 claude-sonnet-4-6[1m]、org/model），禁止控制字符与首尾空白 */
export const SESSION_MODEL_PATTERN = /^[^\s\x00-\x1f\x7f]{1,160}$/;
```
- 值为 `undefined`、空串或 `'default'` 统一归一化为 `'default'`（表示跟随 CLI / Agent 默认）。
- `validateSessionModel(engine, model, catalog?)`：
  - 基础格式校验不通过抛出 `400`；
  - 若 `engine === 'agy'` 且 `model !== 'default'` 且已知 ACP 缓存/运行时选项非空，且不在选项列表中，抛出明确错误（提示 agy ACP 仅支持其公布的内置模型）。

#### 候选合并顺序（去重保序，按 `value` 去重）
1. 固定首项：`{ value: 'default', label: '跟随 CLI 默认', source: 'default' }`（若本机 CLI 配置中读到了具体默认模型名，可在 label 中轻提示，例如 `跟随 CLI 默认（当前 claude-sonnet-4-6）`，但 `value` 仍保持 `'default'`）。
2. Agent 配置中显式声明的 `agent.model`（若非 `'default'`）及 `agent.models[]`（`source: 'config'`）。
3. 本机 CLI 探测/运行时缓存的模型列表（`source: 'cli'`）。
4. 引擎内置兜底列表（`source: 'builtin'`，防止探测失败或首次启动无缓存时下拉为空）：
   - `claude-code`：`opus`、`sonnet`、`haiku`
   - `codex`：当 `model/list` 尚未完成或失败时保留 `default`（或读取 `~/.codex/config.toml` 的 `model`）；探测成功后直接用 `model/list` 全量结果。
   - `agy`：`gemini-4-neon`、`gemini-4-argon`、`gemini-3.8-flash`（已在 `agy 1.5.12` 实测确认，一旦有过真实 ACP 会话回写缓存，优先展示 ACP 真实选项）。

#### 探测与缓存实现（`LocalModelCatalog`）
- 持久化文件：`<dataDir>/local-model-catalog.json`（权限 `0o600`，原子写 `.tmp` + `rename`），按引擎记录 `{ options, detectedDefault?, probedAt }`。
- **异步探测入口**：`warm(engines: SessionModelEngine[])` 在 `src/task-center/main.ts` 启动本机驾驶舱时调用（fire-and-forget，错误仅记 warn，不阻塞核心启动）：
  - `claude-code`：
    1. 读取 `CLAUDE_CONFIG_DIR`（默认 `~/.claude`）下的 `settings.json` 中的 `model`（只读、忽略不存在/解析错误）。
    2. 启动 `claudeCommand` 加 `-p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --mcp-config '{"mcpServers":{}}'`，发送 `{"type":"control_request","request_id":"catalog-init","request":{"subtype":"initialize"}}`，收到对应 `control_response` 提取 `response.models` 后立即关闭 stdin 并退出（超时 8s，强杀清理子进程）。
  - `codex`：
    1. 读取 `CODEX_HOME`（默认 `~/.codex`）下的 `config.toml` 中顶层 `model = "..."`（轻量正则/行解析，不引入重依赖）。
    2. 启动 `codexCommand`（默认 `codex app-server`），发送 `initialize` → `initialized` → `model/list`（`{}`），收到 `result.data` 后立即结束进程（超时 8s）。
  - `agy`：
    - 不主动联网运行 `agy models`；读取 `<dataDir>/local-model-catalog.json` 中已缓存的 ACP `configOptions`。
- **运行时回写**：`recordRuntimeOptions(engine, options)`
  - Claude 会话在 `LocalStageExecutor.follow()` 收到 `cockpit-snapshot-initialize` 响应时调用；
  - agy 会话在 `AgyDriver` 收到 `session/new` / `session/load` / `config_option_update` 的 `configOptions` 时调用。
- **可测试性**：`LocalModelCatalog` 接受可注入的 `probe` 回调与 `env`，单测与集成测试不启动真实外部 CLI。

---

### 4.2 配置与数据持久化

#### 1. `src/task-center/config.ts`
- `AgentSchema` 新增可选字段：
  ```ts
  /** 本机驾驶舱可选模型目录（可选）；未配置时由本机 CLI 探测与内置列表提供 */
  models: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
  ```
- 保持 `model` 现有含义不变（作为该 Agent 的默认模型，可为 `'default'` 或具体模型 ID）。

#### 2. `src/task-center/db.ts`（迁移 v51；注：v50 已由统一三档权限占用）
- 当前 `LATEST_SCHEMA_VERSION` 为 `50`，新增迁移 **v51**：
  ```ts
  { version: 51, sql: `ALTER TABLE work_items ADD COLUMN model TEXT;` },
  ```
- 不加枚举 `CHECK` 约束，以兼容用户自定义模型与未来新发布模型；旧工作项保持 `NULL`。

#### 3. `src/task-center/store.ts`
- `WorkItem` 接口新增 `model?: string`。
- `NewWorkItem` 接口新增 `model?: string`。
- `mapWorkItem` / `createWorkItem` 读写 `model` 列（空值存 `NULL`）。
- 新增审计事件方法 `recordModelChange(stage: StageTask, from: string | undefined, to: string, seq: number | undefined, actor: string)`，复用与 `recordPermissionModeChange` 一致的事件记录机制（写入 `task_events` 便于时间线追溯，不改变介入计数分类）。
- `createSessionHandoff`：允许传入可选 `model`，若未显式传入则不复制源工作项的 `model`（保持 `undefined`，由目标 Agent 默认模型决定）。

---

### 4.3 API 契约与 HTTP 路由

#### 1. `src/task-center/api-contract.ts`
- `WorkItemSchema`、`NewWorkItemSchema` 新增 `model: z.string().trim().min(1).max(160).optional()`。
- 新增 `SessionModelOptionSchema`、`SessionModelStateSchema`、`SessionModelChangeSchema`：
  ```ts
  export const SessionModelOptionSchema = z.object({
    value: z.string(),
    label: z.string(),
    source: z.enum(['default', 'config', 'cli', 'builtin']).optional(),
  });

  export const SessionModelStateSchema = z.object({
    requested: z.string().optional(),
    value: z.string().optional(),
    source: z.enum(['claude', 'codex', 'acp']).optional(),
    options: z.array(SessionModelOptionSchema).optional(),
    switchable: z.boolean(),
    appliesNextTurn: z.boolean().optional(),
    error: z.string().optional(),
  });

  export const SessionModelChangeSchema = z.object({
    model: z.string().trim().min(1).max(160),
  });
  ```
- `SessionSchema.model` 升级为 `SessionModelStateSchema.optional()`。
  - **向后兼容说明**：旧字段为 `{ value: string, source: 'acp' }`；新结构保留 `value` 与 `source`（扩展为 `'claude' | 'codex' | 'acp'`），并补充 `requested / options / switchable / appliesNextTurn / error`。
- `CockpitSchema.agents[]` 补充：
  ```ts
  defaultModel: z.string().optional(),
  models: z.array(SessionModelOptionSchema).optional(),
  allowCustomModel: z.boolean().optional(),
  ```
- OpenAPI 路径补充 `POST /api/v1/stages/{id}/model`。

#### 2. `src/task-center/http.ts`
- **`GET /api/v1/cockpit`**：
  - `agents` 从 `cockpit.modelCatalog` 取各 Agent 的 `defaultModel`、`models`、`allowCustomModel` 随响应下发。
  - `items` 构建每个 `session` 时，透传 `workItem.model` 与 `agent?.model` 供未启动前展示初始模型。
- **`POST /api/v1/work-items`**：
  - 当 `template === 'session'`：
    - 校验 `input.model`（若传了值）：格式合法；若目标 Agent 为 `agy` 且已知 ACP 模型目录非空，校验在目录内（或为 `'default'`），否则返回 `400`。
    - 未传 `input.model` 时保持 `undefined`（执行时回退 `agent.model` → `'default'`）。
  - 当 `template !== 'session'` 且传了 `input.model`：返回 `400`（「会话模型仅适用于本机驾驶舱会话」，与 `permissionMode` 对称）。
- **`POST /api/v1/stages/:id/model?attempt=<n>`**（新增，与 `/permission-mode` 对称）：
  - 校验：仅本机驾驶舱 `session` 模板可用；`attempt` 必须匹配当前 `stage.attempts`（否则 `409`）；`stage.status === 'claimed'`。
  - 校验请求体 `{ model }` 合法性（`SessionModelChangeSchema` + `validateSessionModel`）。
  - 调用 `deps.cockpit.executor.setModel(stage, model, ADMIN_ACTOR)`。
  - 若模型有变化，调用 `store.recordModelChange(...)`。
  - 返回 `202 { model, ...(appliesNextTurn ? { appliesNextTurn: true } : {}) }`。
- **`POST /api/v1/stages/:id/handoff?attempt=<n>`**：
  - 跨引擎转交时不复制源工作项的 `model`；保持 `undefined` 使用目标 Agent 默认模型（后续也可按需在转交请求体扩展可选 `model` 字段）。

---

### 4.4 执行器与三引擎协议适配

#### 1. `src/task-center/local-executor.ts`
- **`LocalRecord` 新增字段**：
  ```ts
  requestedModel?: string;      // 用户请求或切换的模型（'default' 或具体模型名）
  runtimeModel?: string;        // CLI 实际回报的当前运行模型
  runtimeModelSource?: 'claude' | 'codex' | 'acp';
  runtimeModelOptions?: SessionModelOption[]; // 本次会话 CLI 实时上报的可选模型（如 Claude initialize / agy configOptions）
  modelError?: string;          // 最近一次模型设置/切换失败的原因（成功切换后清空）
  ```
- **有效启动模型解析（`run()`）**：
  ```ts
  const requestedModel = normalizeRequestedModel(previous?.requestedModel ?? workItem.model ?? agent.model);
  // normalizeRequestedModel: undefined / '' / 'default' → 'default'，否则原样 trimmed
  ```
  - 写入 `local.json` 的 `requestedModel`。
- **各引擎启动透传（`run()`）**：
  - **Claude Code**：`requestedModel === 'default'` 不传 `--model`，否则传 `['--model', requestedModel]`。
  - **Codex**：
    - 启动参数：`requestedModel === 'default'` 不传 `-c model=...`，否则传 `['-c', `model=${JSON.stringify(requestedModel)}`]`；
    - 同时在 `codexHandshake` 的 `thread/start` / `thread/resume` 参数中传入 `...(requestedModel !== 'default' ? { model: requestedModel } : {})`（确保续接时也能覆写模型）。
  - **agy (ACP)**：
    - 不依赖 `AGENT_OS_GEMINI_MODEL` 环境变量选模（仍可保留 env 供兼容性，但真实选模走 ACP 协议）；
    - 将 `requestedModel` 传入 `AgyDriver` 初始状态。
- **日志跟随回读（`follow()`）**：
  - **Claude Code**：
    - 解析 `control_response`（`request_id === 'cockpit-snapshot-initialize'`）：提取 `response.models` 写入 `record.runtimeModelOptions` 并回写 `modelCatalog.recordRuntimeOptions('claude-code', ...)`；
    - 解析 `system/init` 事件：提取 `event.model` 更新 `record.runtimeModel`、`record.runtimeModelSource = 'claude'`；
    - 解析 `control_response`（`request_id` 以 `model-` 开头）：
      - `subtype === 'success'`：更新 `record.runtimeModel = response.model ?? pendingRequested`，清空 `record.modelError`；
      - `subtype === 'error'`：保留原有 `record.runtimeModel`，将 `record.requestedModel` 回滚为 `record.runtimeModel ?? previous`，写入 `record.modelError = error`（例如上游不支持该模型）。
  - **Codex**：
    - `CodexDriver` 同步 `codex.json` 的 `model`（来自 `thread/start` / `thread/resume` 响应及已发送的 `turn/start.model`）到 `local.json` 的 `runtimeModel`（`source: 'codex'`）。
  - **agy**：
    - `AgyDriver` 同步 `agy.json` 的 `model`、`modelOptions`、`modelError` 到 `local.json`，并把 `modelOptions` 回写 `modelCatalog.recordRuntimeOptions('agy', ...)`。
- **运行时切模方法 `setModel(stage, model, actor)`**：
  - 前置检查：`liveState(stage).available` 必须为 `true`，且有 `record`；
  - 归一化 `target = normalizeRequestedModel(model)`；
  - 若与当前 `record.requestedModel` 相同且无 `modelError`，直接幂等返回；
  - 分引擎执行：
    - **Claude Code**：
      - 通过 `inbox.send(seq => claudeModelLine(seq, target), { kind: 'model', actor, text: target })` 发送 `control_request: { subtype: 'set_model', model: target }`；
      - 更新 `local.json` 的 `requestedModel = target`，清空旧 `modelError`（若后续收到 CLI error response，会在 `follow()` 里回写 `modelError` 并恢复 `requestedModel`）。
    - **Codex**：
      - 更新 `local.json` 的 `requestedModel = target` 并清空 `modelError`；不发独立控制 RPC（Codex 在下一次 `turn/start` 携带 `model` 生效，返回 `{ from, appliesNextTurn: true }`）。
    - **agy (ACP)**：
      - 检查 `agyState.modelConfigId` 与 `agyState.modelOptions`：若 `target === 'default'`，回退到 `agyState.initialModel`（建会话时 ACP 默认模型）；否则校验 `target` 在 `agyState.modelOptions` 中（不在直接抛 `400/409` 错误，不盲发 `-32602`）；
      - 通过 `inbox.send(seq => agyConfigOptionLine(seq, sessionId, modelConfigId, resolvedTarget), { kind: 'model', actor, method: 'session/set_config_option', text: resolvedTarget })` 发送切换请求；
      - 更新 `local.json` 的 `requestedModel = resolvedTarget`，清空旧 `modelError`。
- **会话视图聚合（`session()`）**：
  - 构建 `session.model`：
    - `requested`：`record?.requestedModel ?? initialModel`
    - `value`：`record?.runtimeModel ?? agyState?.model ?? codexState?.model`
    - `source`：`record?.runtimeModelSource ?? (engine === 'agy' ? 'acp' : engine === 'codex' ? 'codex' : 'claude')`（仅在 `value` 存在时附带 `source`）
    - `options`：`record?.runtimeModelOptions ?? agyState?.modelOptions`
    - `switchable`：`stage.status === 'claimed' && !record?.handedOffAt && !record?.acceptedAt && (engine !== 'agy' || Boolean(agyState?.modelConfigId && agyState?.modelOptions?.length))`
    - `appliesNextTurn`：`engine === 'codex' ? true : undefined`
    - `error`：`record?.modelError ?? agyState?.modelError`
  - **缓存签名更新**：`sessionSignature()` 纳入 `initialModel`，确保模型状态变化立刻失效缓存。

#### 2. `src/task-center/live-input.ts`（Claude 协议扩展）
- 新增：
  ```ts
  export const CLAUDE_MODEL_ID_PREFIX = 'model-';

  export function claudeModelLine(seq: number, model: string): string {
    return JSON.stringify({
      type: 'control_request',
      request_id: `${CLAUDE_MODEL_ID_PREFIX}${seq}`,
      request: { subtype: 'set_model', model },
    });
  }
  ```
- 辅助解析函数（纯函数，便于单测）：
  - `claudeInitModel(line: string): string | undefined`（解析 `type === 'system' && subtype === 'init'` 的 `model`）
  - `claudeInitializeModels(line: string): Array<{ value: string; label: string }> | undefined`（解析 `cockpit-snapshot-initialize` 响应里的 `response.models`）
  - `claudeModelResponse(line: string): { requestId: string; ok: boolean; model?: string; error?: string } | undefined`（解析 `request_id.startsWith('model-')` 的 `control_response`）

#### 3. `src/task-center/codex-live.ts`（Codex 协议扩展）
- `codexHandshake` 参数扩展 `model?: string`：
  - 非 `'default'` 时写入 `thread/start` 或 `thread/resume` 的 `params.model`。
- `CodexState` 扩展：
  ```ts
  /** thread/start 或 thread/resume 首次回报的默认/初始模型，供运行中切回 'default' 使用 */
  initialModel?: string;
  /** 当前线程最近一次已确认或已发送的模型 */
  model?: string;
  ```
- `CodexDriver.response` 处理 `thread/start` / `thread/resume` 响应时，读取 `message.result?.model` 持久化到 `state.model`（且若 `initialModel` 为空则一并记录）。
- `codexSendText` 参数扩展 `model?: string`：
  - 在 `turn/start` 路径中：解析实际 `turnModel = model === 'default' ? state.initialModel : model`；若 `turnModel` 存在且与 `state.model` 不同（或显式指定了覆写），在 `turn/start` 参数中带上 `model: turnModel`，并在收到 `turn/start` 成功响应后更新 `state.model = turnModel`。
  - 注意：`turn/steer`（运行中并入当前轮）协议不支持改模型，仍照常发 `turn/steer`，新模型在下一轮 `turn/start` 生效（与 UI「下一轮生效」一致）。
  - `CodexDriver.retry`（`steer ↔ start` 自动兜底重试）同样沿用 `options.model?.()` 传入 `turn/start`。

#### 4. `src/task-center/agy-live.ts`（ACP 协议扩展 + Bug 修复）
- `AgyState` 扩展：
  ```ts
  requestedModel?: string;
  initialModel?: string;
  model?: string;
  modelConfigId?: string;
  modelOptions?: Array<{ value: string; name?: string }>;
  modelError?: string;
  ```
- 新增协议构造器：
  ```ts
  export function agyConfigOptionLine(seq: number, sessionId: string, configId: string, value: string): string {
    return agyRequestLine(seq, 'session/set_config_option', { sessionId, configId, value });
  }
  ```
- **修复 `readModelOption` 与 `onUpdate`**：
  - 提取公共方法 `applyConfigOptions(options: unknown)`：
    - 从数组中找到 `category === 'model' || id.toLowerCase() === 'model'` 的配置项；
    - 提取 `currentValue` → `this.state.model`（首次非空记为 `initialModel`）；
    - 提取 `id` → `this.state.modelConfigId`；
    - 提取扁平化的 `options` 数组（兼容分组 `option.options` 与平铺 `{ value, name }`）→ `this.state.modelOptions`。
  - `onUpdate` 处理 `sessionUpdate === 'config_option_update'` 时：
    - 优先检查 `Array.isArray(update.configOptions)` → 调用 `applyConfigOptions(update.configOptions)`（修复 `agy 1.5.12` 实测载荷）；
    - 同时保留对旧平铺格式 `update.configId / update.value` 的兼容。
- **握手期选模顺序**：
  - `initialize → authenticate → session/new (或 session/load) → [可选 session/set_mode] → [可选 session/set_config_option(model)] → ready & queueInitialPrompt`。
  - 当 `requestedModel` 非空且非 `'default'` 且不同于 `state.model`：
    - 若 `modelConfigId` 存在且 `requestedModel` 在 `modelOptions` 中 → 发送 `session/set_config_option`；
    - 若 `requestedModel` 不在 `modelOptions` 中 → 写入 `state.modelError = 'agy ACP 当前不支持模型 <x>，已使用默认模型 <y>'`，不发非法 RPC，直接进入 `ready` 并继续首轮 prompt（符合已确认决策）。
- **处理 `session/set_config_option` 响应**：
  - 成功：若 `message.result?.configOptions` 存在则调用 `applyConfigOptions(...)`，否则按 `entry.text` 更新 `state.model`，清空 `state.modelError`；若仍在启动握手期则进入 `ready` 并 `queueInitialPrompt()`。
  - 失败（例如 `-32602`）：**不调用 `this.fail(...)` 杀死整个会话**，改为记录 `state.modelError`，保留 `state.model` 原值；若在启动握手期仍继续 `ready` 与首轮 prompt。

---

### 4.5 驾驶舱桌面端 UI

#### 涉及文件
- `desktop/src/types.ts`：`WorkItem.model?`、`NewWorkItem.model?`
- `desktop/src/cockpit.ts`：`SessionModelOption`、`SessionModelState`、`CockpitSnapshot.agents[]` 扩展字段、纯函数辅助（`modelLabel`、`effectiveAgentModels`、`formatSessionModel`）
- `desktop/src/api.ts`：新增 `setSessionModel(stageId, attempt, model)`
- `desktop/src/ui/cockpit.ts` & `desktop/src/cockpit.css`

#### 1. 新建会话栏（`renderNew()`）
- 在 `cockpit-composer-controls` 中，紧跟 `Agent`、`权限` 之后新增第三个 pill 控件 `模型`：
  ```
  [ Agent: Claude ▾ ]  [ 权限: auto ▾ ]  [ 模型: 跟随 CLI 默认 ▾ ]
  ```
- **联动行为**：
  - 选中某个 `Agent` 时，同步读取该 Agent 的 `models`、`defaultModel`、`allowCustomModel`；
  - 切换 `Agent` 时自动重置 `newModel` 为新 Agent 的 `defaultModel`（如 `'default'`）并退出自定义输入态，同时刷新 `模型` 下拉选项（与现有切换 `Agent` 联动刷新 `权限` 保持一致）。
- **自定义模型输入交互（当 `allowCustomModel === true`，即 Claude / Codex）**：
  - 下拉框最后一项为 `<option value="__custom__">自定义模型…</option>`；
  - 选中后，该 pill 原地切换为紧凑输入框：`<input type="text" placeholder="输入模型 ID" maxlength="160">` + 确认（`✓` / Enter）+ 取消（`✕` / Esc，恢复上次选择）；
  - 确认后把自定义值加入当前下拉展示并选中，提交表单时随 `publish({ ..., model })` 发送（若为 `'default'` 可省略或原样发送）。
  - `agy` 因 `allowCustomModel: false`，不展示「自定义模型…」选项。

#### 2. 会话顶部元信息区（`renderSession()`）
- 替换现有仅针对 `agy` 的 `modelHtml`，三个引擎统一渲染模型控件：
  - **可切换状态**（`session.model.switchable && this.online && !this.busy`）：
    - 渲染 `<label class="session-mode session-model">模型 <select data-session-model>...</select>...</label>`；
    - 选项来源：`session.model.options`（若有，如 agy 实时 ACP 选项 / Claude `initialize` 选项）优先与该 Agent 目录合并去重，并在当前运行时/请求模型不在列表中时补入当前值，避免 `<select>` 显示错位；
    - Claude / Codex 支持下拉末项「自定义模型…」，原地展开紧凑输入框，确认后调用 `POST /api/v1/stages/:id/model`；
    - Codex 旁显示 `<span class="setup-note">下一轮生效</span>`（与权限模式标注一致）。
  - **只读状态**（已验收 / 在别处 / 已中断 / 离线 / 准备中）：
    - 禁用选择器或展示静态文本（如 `模型 claude-opus-4-6`；若 `agy` 且 ACP 尚未报告则保留 `ACP 未报告模型`）。
  - **诚实偏差与错误提示**：
    - 当 `session.model.value` 与 `session.model.requested` 不同（且 `requested !== 'default'`），在旁以轻提示展示实际运行模型（如 `实际 gemini-3.1-pro`）；
    - 当 `session.model.error` 存在时，以柔和警告态展示具体原因（如 Claude 上游拒绝某自定义模型），不阻塞用户继续对话。
  - **渲染稳定性**：
    - 当用户正在头部自定义模型输入框内打字时，1.5s 轮询 `renderSession()` 不破坏输入焦点与草稿（通过 `customModelDraft` 状态和 `headerKey` 控制）。

---

## 5. 边界条件与异常处理矩阵

| 场景 | 预期行为 |
| :--- | :--- |
| 旧版本核心 / 旧工作项（无 `model` 字段） | 桌面端缺省回退显示 Agent 默认或隐藏切模器，不报错；后端 `work_items.model` 为 `NULL` 视为沿用 Agent 配置 |
| 核心启动时本机未安装某个 CLI 或探测超时（> 8s） | 探测静默降级到内置列表 + `default`，不阻塞启动与 `/api/v1/cockpit` |
| Claude 会话中切换到一个上游不存在的自定义模型 | CLI 返回 `control_response: error` → `follow()` 保留旧 `runtimeModel`，回滚 `requestedModel` 并写入 `modelError` → 界面明确展示错误原因，会话不中断 |
| Codex 会话中先切到模型 A，再切回「跟随 CLI 默认」 | 下一轮 `turn/start` 传入 `codex.json` 保存的 `initialModel`（确保真正切回线程初始默认模型，而不是继续沿用模型 A） |
| Codex 运行中切模时当前轮正在执行 | 新模型写入 `local.json`，若用户此刻发补充消息走 `turn/steer` 不影响当前轮，下一轮 `turn/start` 自动生效 |
| agy 新建时选了非法模型（经 API 直接调用） | `POST /api/v1/work-items` 按缓存 ACP 枚举拦截并返回 `400`；若无缓存进入启动后 ACP 仍拒收，记录 `modelError` 并以 ACP 当前模型继续 |
| 会话中断后续接（`resume`） | 沿用 `previous.requestedModel`：Claude 传 `--model`，Codex 传 `thread/resume.model` + `-c model`，agy 传 `requestedModel` 并在 `session/load` 后同步 |
| 交出到终端（`escape`）后再接回（`resume`） | 终端中若未改模则保持原请求模型；若终端中改了模型，接回后以 CLI 运行时新上报的 `system/init` / `thread/resume` / `session/load` 刷新 `runtimeModel` |
| 跨引擎转交（如 Claude → Codex） | 新会话不继承源会话的 `model`，使用目标 Agent 的默认模型，避免把 Anthropic 模型名传给 OpenAI CLI |

---

## 6. 建议实施切片与顺序

按「底层纯逻辑 → 数据与接口 → 三引擎协议 → 桌面端 UI → 端到端回归与文档」拆为 5 个可独立验证的切片：

1. **切片 1：模型目录、配置与数据层**
   - 新增 `src/task-center/session-model.ts`（模型目录合并、校验、本机探测与缓存）。
   - 更新 `src/task-center/config.ts`（`AgentSchema.models`）、`src/task-center/db.ts`（迁移 v50）、`src/task-center/store.ts`（`WorkItem.model`、`recordModelChange`）。
   - 补齐对应单测（目录合并/去重、校验、v50 迁移、探测超时降级）。
2. **切片 2：三引擎协议与本机执行器**
   - 更新 `src/task-center/live-input.ts`（Claude `set_model` + `init` / `initialize` 解析）。
   - 更新 `src/task-center/codex-live.ts`（`thread/start` / `thread/resume` / `turn/start` 的 `model` 支持与 `initialModel` 记录）。
   - 更新 `src/task-center/agy-live.ts`（修复 `config_option_update.configOptions[]`、启动与运行中 `session/set_config_option`、非阻塞错误处理）。
   - 更新 `src/task-center/local-executor.ts`（`LocalRecord` 扩展、`run()` 透传、`follow()` 回读、`setModel()`、`session()` 模型视图与签名缓存）。
   - 补齐假 Claude / 假 Codex / 假 ACP 集成回归测试。
3. **切片 3：HTTP API 与契约**
   - 更新 `src/task-center/api-contract.ts`、`src/task-center/http.ts`、`src/task-center/main.ts`（接入 `LocalModelCatalog`、扩展 `/api/v1/cockpit` 与 `POST /api/v1/work-items`、新增 `POST /api/v1/stages/:id/model`）。
   - 补齐 API 契约与路由单测（含 400 / 409 / 202 与非 `session` 模板拒收）。
4. **切片 4：驾驶舱桌面端 UI**
   - 更新 `desktop/src/types.ts`、`desktop/src/cockpit.ts`、`desktop/src/api.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`。
   - 补齐 DOM 测试（新建页 Agent 切换联动模型、自定义输入框确认/取消、会话头部切模、Codex 下一轮标注、agy 禁用自定义、错误提示与轮询保焦点）。
5. **切片 5：回归验证与文档同步**
   - 沉淀三引擎隔离假模型切模探针到 `scripts/probes/cockpit/session-models.mjs`。
   - 跑全量 `pnpm build`、`pnpm test` 及三引擎隔离探针。
   - 按仓库规范同步更新 `CLAUDE.md` 模块地图、`desktop/PRODUCT.md` 及 `docs/superpowers/specs/2026-11-20-cockpit-verification.md` 核实记录。

---

## 7. 测试与验收清单

### 自动验证（开发完成前必过）
- [ ] `pnpm build`（核心与桌面端均无 TypeScript 编译错误）
- [ ] `pnpm test` 全量通过，新增测试覆盖：
  - `tests/session-model.test.mjs`：模型目录优先级合并、去重、非法字符拦截、agy 枚举拦截、探测失败/超时降级与缓存读写。
  - `tests/cockpit.test.mjs`：Claude 启动 `--model`、运行中 `set_model` 成功/失败回滚、`system/init` 回显、`cockpit-snapshot-initialize` 缓存回写、续接保持模型。
  - `tests/codex-cockpit.test.mjs` & `tests/codex-live.test.mjs`：Codex `thread/start.model`、运行中切模下一轮 `turn/start.model` 生效、切回 `default` 恢复 `initialModel`、续接保持模型。
  - `tests/agy-cockpit.test.mjs`：agy `config_option_update.configOptions[]` 解析修复、握手期 `session/set_config_option`、运行中切模、非法模型 `-32602` 非阻塞报错。
  - `tests/cockpit-handoff.test.mjs`：跨引擎转交不串模。
  - `tests/desktop-cockpit-dom.test.mjs`（或新增 `tests/desktop-cockpit-model-dom.test.mjs`）：新建联动、自定义输入、会话头部切模与错误展示、轮询不丢焦点。
- [ ] 隔离真实 CLI 假模型探针 `node scripts/probes/cockpit/session-models.mjs` 通过（Claude `2.1.311` / Codex `0.171.0` / agy `1.5.12`）。

### 实机人工验收（HITL）
- [ ] 驾驶舱新建会话：依次切换 Claude / Codex / agy，确认 `模型` 下拉立即切换为对应 CLI 目录；Claude / Codex 可选「自定义模型…」手填，agy 仅列 ACP 选项。
- [ ] Claude 会话中切换模型（如 Sonnet ↔ Opus），下一轮确认实际生效且头部显示一致；输入不存在的模型名时能看到明确错误提示且会话不崩。
- [ ] Codex 会话中切换模型，界面提示「下一轮生效」，下一轮发送后生效。
- [ ] agy 会话中在 ACP 提供的内置模型间切换，界面同步更新且下一轮生效。
- [ ] 跨引擎转交（例如 Claude 会话交给 Codex），新会话使用 Codex 默认模型，不会报错或带入 Claude 模型名。
