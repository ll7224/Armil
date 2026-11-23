# 驾驶舱三引擎状态刷新、左侧图标栏与思考强度设计计划

> 基线分支：`release/1.0.0`（`74fd558`）
> 目标：分 2 个串行小 PR 落地经确认的「方案 A+」驾驶舱升级。

## 动手前只读探针实测结论

1. **agy 防历史污染探测已核实**：
   - `agy acp` 仅执行 `initialize` → `authenticate`（不调用 `session/new`）即可获取 `agentInfo.version` 与 `_meta.antigravity.tier`（如 `Google AI Pro` / `Google AI Ultra`），不产生任何空会话记录。
   - `agy models` 返回带思考强度后缀的全量模型表；按同基名前缀归并（≥2 档合并为基础模型 ID 并提取有序 `supportedEfforts` 与默认档，单档如 `gpt-oss-120b-medium` 保留原 ID）与 `agy acp` 的 `configOptions[id="model"]` 11/11 精确一致。
2. **Claude 运行中思考强度切换已核实**：
   - `claude -p --input-format stream-json --output-format stream-json --verbose` 下发送 `control_request { subtype: "apply_flag_settings", settings: { effortLevel } }` 收到 `{ subtype: "success" }`，且 `initialize.models[]` 原生返回 `supportedEffortLevels`。
3. **Codex 单次握手已核实**：
   - `codex app-server` 单次握手可并行读取 `account/read`、`account/rateLimits/read`、`model/list`（含 `supportedReasoningEfforts` 与 `defaultReasoningEffort`），且运行时会推送 `account/updated`、`account/rateLimits/updated`。

---

## PR 1（分支：`cockpit/engine-status-and-rail`）

### 范围
1. **后端：三引擎模型目录（含 `supportedEfforts`）+ 账号/中转/额度状态 + 自动/手动刷新**
   - 扩展 [session-model.ts](../../src/task-center/session-model.ts)：
     - `SessionModelOption` 新增可选字段 `supportedEfforts?: string[]`、`defaultEffort?: string`。
     - 新增 `parseAgyModelsOutput()`（从 `agy models` 解析基础模型与每模型支持档位）与 `probeAgyStatusAndModels()`（`agy acp` 停在 `authenticate` + `agy models`，零会话污染）。
     - 升级 `probeClaudeInitialize()`（提取 `version`、`account`、`models` 含 `supportedEffortLevels`、并结合 `ANTHROPIC_BASE_URL` / `settings.json` / 模型路由前缀推导 `routeKind` 与脱敏 `routeLabel`，如 `中转 · vm2api` / `中转 · api.xxx.com` / `官方直连`）。
     - 升级 `probeCodexStatusAndModels()`（单次握手拉取 `model/list`、`account/read`、`account/rateLimits/read`，结合 `OPENAI_BASE_URL` / `config.toml` `model_provider` 判断官方直连 vs 中转/API Key，脱敏邮箱仅展示 `a***@domain`）。
     - 统一产出 `CockpitEngineStatus`（`engine`、`version`、`routeKind`、`routeLabel`、`accountLabel`、`quotaState`、`quota`、`modelCount`、`lastRuntimeAlert`、`probedAt`、`refreshing`、`stale`、`error`），严格过滤所有明文密钥/Token，不持久化敏感信息。
     - 刷新机制：
       1. 监听本机凭据/配置文件 `mtime`（`~/.claude/settings.json`、`~/.claude/.credentials.json`、`~/.codex/auth.json`、`~/.codex/config.toml` 及环境变量覆盖目录），变更后防抖 2.5s 自动刷新对应引擎；
       2. 周期巡检（默认 12 分钟，仅在服务存活期间按需静默执行，零计费 prompt，单飞并发合并）；
       3. 新增 `POST /api/v1/cockpit/engines/refresh`（可选 `{ engine }` 指定单引擎或刷新全部）。
     - 运行时被动同步（[local-executor.ts](../../src/task-center/local-executor.ts)）：
       - 捕获 `401 / 403 / 429 / api_key_expired / rate_limit / quota` 等运行中报错写入 `lastRuntimeAlert`（脱敏摘要 + 时间）；该引擎后续轮次正常完成或手动刷新成功时自动清除；
       - 消费 Codex `account/rateLimits/updated` 通知实时更新额度。
   - [http.ts](../../src/task-center/http.ts)：`/api/v1/cockpit` 快照新增 `engines: CockpitEngineStatus[]`，新增 `POST /api/v1/cockpit/engines/refresh`。
2. **前端：最左侧 52px 图标栏（方案 A+）+ 三引擎状态 Popover**
   - [desktop/src/api.ts](../../desktop/src/api.ts)、[desktop/src/cockpit.ts](../../desktop/src/cockpit.ts)：补齐 `CockpitEngineStatus`、`supportedEfforts`、`defaultEffort` 与 `refreshEngines()`。
   - [desktop/src/ui/cockpit.ts](../../desktop/src/ui/cockpit.ts) & [desktop/src/cockpit.css](../../desktop/src/cockpit.css)：
     - 取消驾驶舱全局顶栏 `.top`，改为最左侧 `52px` 图标导航栏（移动端/窄屏自动回退为顶部紧凑图标条）：
       - 顶部：`偃` 品牌徽章、会话图标（可折叠/展开左侧会话列表）、工厂图标（`data-factory`）；
       - 底部：本机引擎状态图标（带正常蓝点 / 告警红点 + 向右弹出三引擎状态 Popover 与刷新按钮）、明暗外观图标（弹出白天/夜间/跟随系统）、核心连接图标（带在线状态点 + 弹出连接状态、今日介入、`切换核心`、`断开`）。
     - 保留现有 DOM 钩子（`data-cockpit-connection`、`data-cockpit-today`、`data-switch-core`、`data-cockpit-disconnect`、`data-cockpit-theme`、`data-factory`）兼容所有现有桌面端 DOM 测试。
     - 在「开始新会话」底部增加当前引擎通道摘要与「重新检测本机模型与状态」快捷刷新按钮。
3. **验证**：单测（三引擎解析、脱敏、中转识别、mtime 变更防抖、刷新接口、桌面端图标栏与 Popover DOM 测试）+ 全量构建与测试套件回归。

---

## PR 2（后续分支：`cockpit/composer-effort-slider`）

### 范围
1. **后端思考强度协议**：
   - `POST /api/v1/work-items`（新建会话）与 `POST /api/v1/stages/:id/effort`（运行中切换）支持 `effort` 字段，按所选模型的 `supportedEfforts` 校验与回落。
   - Claude：启动 `--effort <level>`；运行中发送 `control_request { subtype: "apply_flag_settings", settings: { effortLevel } }`。
   - Codex：`turn/start.effort`（下一轮生效）。
   - agy：ACP `session/set_config_option({ configId: "thought_level", value })`。
   - 会话状态返回 `session.effort`（`requested`、`value`、`supported`、`defaultEffort`、`switchable`、`pending`、`appliesNextTurn`、`error`）。
2. **前端发送栏重构与思考强度滑杆（方案 A+ 下半部）**：
   - 会话头部精简为 2 行（`#编号 标题 + 动作按钮`，下方 `分支 · 状态`）。
   - 权限、模型（合并引擎名如 `Opus 5.5 · Claude`，弹层附通道与刷新）、思考强度双胶囊统一下沉至回复发送栏，与新建会话栏完全对齐。
   - 主题色分段滑杆弹层（动态刻度点、拖拽/点击/键盘切换、右上角 `↻` 恢复模型默认档、不兼容自动回落提示）。
3. **验证**：单测 + 三引擎隔离实测探针 + 桌面端构建与全量回归。
