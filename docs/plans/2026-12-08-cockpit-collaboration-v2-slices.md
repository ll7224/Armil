# 偃师驾驶舱：自主协作模式 2.0 垂直实施切片计划

日期：2026-12-08

状态：CD2-01～CD2-05 全部自动化实现、前后端类型检查、安全红线 50+ 正反用例测试、单轮回退状态机与 HTTP E2E 回归已全部完成；剩余真机打包 `偃师.app` 三引擎真实账号与亮/暗视口实渲染待 HITL 验收。

总设计：[偃师驾驶舱：自主协作模式 2.0 优化与安全护栏设计方案](../superpowers/specs/2026-12-08-cockpit-collaboration-v2-design.md)（下文「设计稿第 N 节」均指它）。

---

## 交付目标与切片依赖图

在既有三引擎自主协作底座（CD-01～CD-06）上完成 **2.0 体验重构与安全加固**：
1. 完整保留显式控制权（开关、允许委派 Agent、单链上限、单/双核专家强模型与推理强度），同时把「兜底校验 / 双引擎复核」默认改为 **仅本轮生效、跑完自动还原原底盘状态**，并保留显式 `持续每轮` 锁定选项；
2. 主控入口收敛至输入框协作胶囊，保持主对话流纯净零打扰；
3. 让「按需自主」由模型依据清晰弹性契机自主判断并复用用户专家配置；
4. 落地覆盖 **红线 1（破坏本地文件与代码历史）**、**红线 2（权限与目录越权）**、**红线 4（敏感凭据与隐私）**、**红线 6（自主 `write` 代码写入确认 + 循环熔断）** 的三引擎安全硬门禁，穿透 `bypassPermissions` 强制冒泡人工确认。

切分为 5 个端到端可独立验证、可独立合入的垂直切片（`CD2-01`～`CD2-05`）：

| 切片 | 可演示的端到端结果 | 类型 | 前置依赖 |
|---|---|---|---|
| **CD2-01** | 生效粒度解耦与单轮自动回退后端状态机：`strategyScope`（默认 `'turn'`）/`returnAfterTurn`/`turnBinding` 领域模型、SQLite 事务读写、HTTP/OpenAPI 增量、轮次消费绑定与轮末/重启幂等自动还原、`/collab-*` 收敛为单轮触发 | AFK | 无 |
| **CD2-02** | 桌面端极简交互收敛：输入框胶囊 4 态（含单轮一键取消 `×`）、Popover `仅本轮 \| 持续每轮` 切换、清除主对话流易误报漏检噪音、前端类型与乐观更新对账单测 | AFK | CD2-01 |
| **CD2-03** | 「按需自主」契机协议与专家偏好联动：重构 `delegation-briefing.ts` 自主介入契机/克制原则与持续模式降噪、`yanshi-collab agents` 透出专家偏好与 `--reason` 触发原因、自主委派自动继承用户底盘强模型/推理强度 | AFK | CD2-01 |
| **CD2-04** | 安全红线 1 / 2 / 4 子任务运行时硬门禁：新增 `delegation-safety.ts` 判定器、Claude/Codex 子会话审批代理模式穿透 `bypassPermissions`、`agy` 命令回调硬拦截 + 提示词 + 快照纵深防护、冒泡审批卡片红线警示标签 | AFK | CD2-01 |
| **CD2-05** | 安全红线 6（自主 `write` 启动前确认 + 循环委派熔断）与全量回归实证验收：SQLite `v65` 增量迁移、`POST /delegations/:id/start-approval`、可写委派冒泡确认卡、同链重复/循环检测、三引擎隔离探针扩展、桌面亮暗渲染与文档同步 | AFK + HITL | CD2-02, CD2-03, CD2-04 |

```mermaid
flowchart LR
    CD201["CD2-01\n单轮粒度与自动回退\n后端状态机 · API 契约"]
    CD202["CD2-02\n桌面端极简交互\n胶囊 4 态 · 仅本轮/持续\n主对话流降噪"]
    CD203["CD2-03\n按需自主契机协议\n专家偏好继承 · 触发原因"]
    CD204["CD2-04\n安全红线 1/2/4\n三引擎穿透门禁\n审批卡红线标签"]
    CD205["CD2-05\n安全红线 6 (SQLite v65)\n自主写确认 · 循环熔断\n探针与全量闭环验收"]

    CD201 --> CD202
    CD201 --> CD203
    CD201 --> CD204
    CD202 --> CD205
    CD203 --> CD205
    CD204 --> CD205
```

> 说明：`CD2-02`、`CD2-03`、`CD2-04` 在完成 `CD2-01` 后彼此无强代码耦合，可按序或并行推进，最后在 `CD2-05` 汇总完成红线 6 与全链路闭环验收。

---

## CD2-01：生效粒度解耦与单轮自动回退后端状态机

**用户故事**：用户在开启「兜底校验」或「双引擎复核」时默认仅针对本轮大功能生效；本轮及关联校验回传闭环结束后，后端自动把会话协作策略还原至点击前的原始底盘状态（`按需自主` 或 `未开启`），后续小范围修复不会误入兜底流程；显式切到 `持续每轮` 时则保持每轮生效。

**前置依赖**：无（可立即开工）

### 实现范围（垂直贯穿）

1. **领域类型与归一化（`src/task-center/delegation.ts`）**：
   - 新增 `CollaborationStrategyScope`（`'turn' | 'session'`）、`CollaborationReturnTarget`、`CollaborationTurnBinding`；
   - `SessionCollaborationPolicy` 扩展可选字段 `strategyScope`、`returnAfterTurn`、`turnBinding`；
   - 更新 `normalizeCollaborationPolicy` 与 `collaborationPolicySignature`：
     - 老会话读库若 `enabled && strategy !== 'auto'` 且无 `strategyScope`，兼容归一化为 `'session'`；
     - `strategy === 'auto'` 或 `!enabled` 时自动清理 `strategyScope`、`returnAfterTurn`、`turnBinding`；
     - `collaborationPolicySignature` 包含 `strategyScope`，确保从 `turn` 切 `session` 或还原时触发策略同步。
2. **Store 事务管理与原子回退（`src/task-center/store.ts`）**：
   - 扩展 `patchWorkItemCollaboration` 支持 `strategyScope`：
     - 当策略切到 `verify` / `dual_review` 且 `patch.strategyScope` 未显式指定 `'session'` 时，默认 `'turn'`；
     - 进入 `'turn'` 时记录 `returnAfterTurn`（若 `previous` 已是 `'turn'` 且存在 `returnAfterTurn`，沿用其最原始底盘快照，避免「本轮校验 ↔ 本轮双核」来回点切丢失原始状态）；
     - 显式切到 `'session'`、`'auto'` 或 `enabled: false` 时清空 `returnAfterTurn` 与 `turnBinding`。
   - 新增事务方法：
     - `bindCollaborationTurn(workItemId, { attempt, roundNumber })`：当用户消息实际消费注入单轮策略时原子写入 `turnBinding`；
     - `revertCollaborationAfterTurn(workItemId, actor?)`：仅当 `strategyScope === 'turn'` 且 `turnBinding` 存在时，原子还原至 `returnAfterTurn` 并广播 `work_item.updated (collaborationOnly: true)`。
3. **执行链路绑定与轮末/重启回退（`src/task-center/local-executor.ts`、`src/task-center/delegation-runtime.ts`、`src/task-center/delegation-coordinator.ts`）**：
   - 在 `local-executor.ts` 发送用户输入（`actor !== 'core'`）注入本轮协作指令时：
     - 若处于 `strategyScope === 'turn'` 且尚未绑定，调用 `bindCollaborationTurn` 绑定当前 `attempt` 与 `roundNumber`；
     - 若存在已绑定旧轮次（如上一轮被中途打断后用户直接发了新一轮消息），先在注入前触发清理/回退，确保旧单轮指令绝不泄漏到下一轮。
   - 在 `delegation-coordinator.ts` 的 `onParentRoundSettled` 与 `reconcileOnStartup` 中：
     - 先跑 `maybeWakeParent`；
     - 若父轮已结束、无活跃子任务、无待审批子任务且无未交付终态子任务，且 `policy.strategyScope === 'turn' && policy.turnBinding` 成立，调用 `revertCollaborationAfterTurn` 原子还原并调用 `notifyParentChanged`；
     - 若 `returnAfterTurn.enabled === true`（原底盘为 `auto`），保持父进程协作环境存活零重启；若原底盘为 `enabled: false`，仅更新策略状态，不强制杀进程打断会话。
4. **HTTP / OpenAPI 契约与 `/collab-*` 技能收敛（`src/task-center/api-contract.ts`、`src/task-center/http.ts`、`src/task-center/session-skills.ts`）**：
   - `StageCollaborationPatchSchema` 与 `SessionCollaborationPolicySchema` 同步增加 `strategyScope`、`returnAfterTurn`、`turnBinding`；
   - 新建工作项（`POST /api/v1/work-items`）传入 `collaboration: { enabled: true, strategy: 'verify' | 'dual_review' }` 若未显式传 `strategyScope`，默认 `'turn'`，`returnAfterTurn` 默认 `{ enabled: true, strategy: 'auto' }`（或尊重显式传入）。
   - 前端或后端触发 `/collab-verify` / `/collab-dual-review` 时均以 `strategyScope: 'turn'` 生效。

### 验收标准

- [x] 新增单元测试 `tests/cockpit-collaboration-v2-scope.test.mjs`，全覆盖设计稿第 3.2 节状态转移与 4 类竞态：
  - 未开启 → 本轮校验 → 消费并完成协作回传闭环 → 自动回退未开启；
  - 按需自主 → 本轮双核 → 子任务回传唤醒修复 + `--continue` 复检期间不提前回退 → 最终停轮后自动回退按需自主；
  - 选中本轮校验但尚未发消息（`turnBinding` 为空）时收到 `onParentRoundSettled` 绝不误回退；
  - 本轮校验 ↔ 本轮双核互切保留最原始 `returnAfterTurn`；
  - 本轮执行中用户手动改切为 `持续每轮` 后，轮末绝不覆盖回退；
  - 核心重启后 `reconcileOnStartup()` 对已结算单轮幂等回退；
  - 老数据无 `strategyScope` 读库兼容归类为 `'session'`。
- [x] `tests/cockpit-delegation-store.test.mjs`、`tests/cockpit-delegation-coordinator.test.mjs`、`tests/cockpit-delegation-http.test.mjs` 全部通过无回归。

**主要落点**：修改 `src/task-center/delegation.ts`、`src/task-center/store.ts`、`src/task-center/local-executor.ts`、`src/task-center/delegation-runtime.ts`、`src/task-center/delegation-coordinator.ts`、`src/task-center/api-contract.ts`、`src/task-center/http.ts`、`src/task-center/session-skills.ts`；新增 `tests/cockpit-collaboration-v2-scope.test.mjs`。

---

## CD2-02：桌面端极简交互收敛与主对话流纯净

**用户故事**：用户在输入框协作胶囊一眼看清当前是「自主协作」「本轮校验/双核」还是「持续校验/双核」；面板里点选校验或双核默认「仅本轮」，可一键切换「持续每轮」或随时取消回到轻态；主对话流不再出现打扰阅读的漏检警告或额外事后按钮，保持顺滑心流。

**前置依赖**：CD2-01

### 实现范围（垂直贯穿）

1. **前端类型同步（`desktop/src/types.ts`、`desktop/src/cockpit.ts`）**：
   - `SessionCollaborationPolicy` 与 `SessionCollaborationPolicyInput` 同步 `strategyScope`、`returnAfterTurn`、`turnBinding`；
   - 更新 `collabPolicyFieldsEqual` 乐观锁比对逻辑，将 `strategyScope` 纳入比较且忽略 `turnBinding` 内部时间戳抖动。
2. **输入框胶囊 4 态与 Popover 分段切换（`desktop/src/ui/delegation-ui.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`）**：
   - 更新 `collaborationToggleMeta`：
     - 关闭：`协作`；
     - 按需自主：`自主协作`；
     - `strategyScope === 'turn'`：`本轮校验 · <短目标>` / `本轮双核 · <引擎>`（渲染紧凑一键取消按钮 `data-collab-clear-turn` 直接还原至 `returnAfterTurn`）；
     - `strategyScope === 'session'`：`持续校验 · <短目标>` / `持续双核 · <引擎>`；
     - 活跃子任务中：`协作中 · N`。
   - 更新 `collaborationComposerControlHtml` 与原地补丁方法 `patchCollabControlInPlace`：
     - 选中 `verify` / `dual_review` 时，在专家槽位上方展示轻量分段切换 `[ 仅本轮 | 持续每轮 ]`（`data-collab-scope-opt="turn|session"`）及单行极简说明；
     - 点击 `兜底校验` / `双引擎复核` 卡片时，默认带 `strategyScope: 'turn'` 提交；
     - 完整保留专家槽位（Agent + 模型 + 推理强度）与折叠区「委派范围与上限」；
     - 触发 `/collab-verify` / `/collab-dual-review` 技能时同步以 `strategyScope: 'turn'` 激活。
3. **主对话流纯净降噪（`desktop/src/ui/delegation-ui.ts`、`desktop/src/ui/cockpit.ts`）**：
   - 不在每轮回复底部新增事后校验/复核按钮；
   - 收紧 `roundCollaborationStepperHtml` 的未触发提示条件：
     - `strategy === 'auto'` 与 `strategyScope === 'turn'` 彻底不展示「本轮未触发…」行内条；
     - 仅当 `strategyScope === 'session'` 且本轮确有实质改动时才克制展示（并在文档明确：已保留右侧协作面板的按需补派入口，不干扰主对话流）。

### 验收标准

- [x] 扩展 `tests/desktop-delegation-ui.test.mjs`，覆盖：
  - 胶囊 4 态文案渲染与本轮态一键取消按钮；
  - Popover 在 `auto` 隐藏粒度切换，在 `verify`/`dual_review` 显示 `仅本轮 | 持续每轮` 分段条并支持零销毁原地补丁；
  - `strategyScope === 'turn'` 时主对话流不渲染「本轮未触发兜底校验」行内警告条；
  - 后端推送轮末自动回退 SSE 后，输入框胶囊与面板无闪烁回到原底盘态。
- [x] `npm run typecheck` 与 `tests/desktop-delegation-workbench.test.mjs` 全部通过。

**主要落点**：修改 `desktop/src/types.ts`、`desktop/src/cockpit.ts`、`desktop/src/ui/delegation-ui.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/cockpit.css`、`tests/desktop-delegation-ui.test.mjs`。

---

## CD2-03：「按需自主」介入契机协议重构与专家偏好联动

**用户故事**：当会话处于「按需自主」状态时，主 Agent 清楚自己何时应主动请外援（重大功能更新/高风险改动、用户在对话中提及协助、复杂方案权衡或卡点）、何时应克制静默（小范围修复/微调/简单问答），并且自主发起委派时自动复用用户配好的强模型与推理强度，同时用一句话透明交代介入原因。

**前置依赖**：CD2-01

### 实现范围（垂直贯穿）

1. **重构协作提示词与单轮指令（`src/task-center/delegation-briefing.ts`）**：
   - 升级 `buildParentCollaborationHint`：
     - `auto` 模式输出清晰、简洁的「自主介入契机与克制原则」协议（重大功能/高风险改动、用户提及多 Agent 协助、复杂权衡或排障卡点；小范围修复/局部微调/普通问答直接闭环；自主委派简要说明原因；优先 `readonly`，`write` 需经用户确认）；
     - 无论何种策略，只要用户在 `policy.reviewers` 里配好了首选兜底专家或双核专家，均在提示中透出专家偏好（Agent + 模型 + 推理强度），引导模型按需优先选用；
   - 升级 `buildTurnCollaborationDirective`：
     - `strategyScope === 'turn'`：明确强调「用户本轮显式指定了兜底校验 / 双引擎复核」，完成后务必闭环；
     - `strategyScope === 'session'`：降噪表述，明确区分支撑性代码/方案改动与极小微调/纯追问，避免小修被迫进重流程。
2. **CLI 与协调器专家偏好继承 + 触发原因透出（`scripts/cockpit/yanshi-collab.cjs`、`src/task-center/delegation-ipc.ts`、`src/task-center/delegation-coordinator.ts`、`src/task-center/delegation-runtime.ts`、`desktop/src/ui/delegation-ui.ts`）**：
   - `yanshi-collab agents` 返回结果增加 `preferredRole` / `preferredModel` / `preferredEffort` 字段（源自 `policy.reviewers`）；
   - `yanshi-collab delegate` 新增可选参数 `--reason "<简短触发原因>"`（向后兼容，上限 160 字），记录至委派记录的 `triggerReason`（CD2-05 一并落 SQLite 列，或在 CD2-03 先透出到运行态/任务单；建议如需要持久落列可提前于 CD2-03 规划或与 CD2-05 合并迁移，**约定**：为避免连续建两个迁移版本，CD2-03 可先通过 `triggerReason` 内存/回传或将轻量 `v65` 迁移前置到 CD2-03 一次建齐 `start_approval_status` + `start_approval_reason` + `trigger_reason` 三列！）；
   - `handleDelegateRequest` 当模型通过引擎别名或 Agent ID 委派且未显式传 `--model`/`--effort` 时，稳定继承 `policy.reviewers` 中匹配的强模型与推理强度；
   - `delegationFeedCardsHtml` 在卡片副标题/摘要处轻量展示 `triggerReason`（若有）。

> **迁移合并约定**：为保持 SQLite 版本号干净紧凑，建议 `v65` 的 3 个纯增量可空列（`start_approval_status`、`start_approval_reason`、`trigger_reason`）在 `CD2-03` 或 `CD2-04` 首次需要落库时一次性建齐，`CD2-05` 直接复用，避免同一特性占多个 schema 版本号。

### 验收标准

- [x] 新增单元测试 `tests/cockpit-collaboration-v2-briefing.test.mjs`：
  - 校验 `auto` / `verify(turn)` / `verify(session)` / `dual_review(turn)` / `dual_review(session)` 各自生成的初始提示词与单轮指令符合设计稿第 4.1 节约束；
  - 校验自主委派使用引擎别名（如 `--to codex`）且省略 `--model`/`--effort` 时自动继承 `policy.reviewers` 中的强模型与推理强度；
  - 校验 `yanshi-collab agents` 透出专家偏好与 `delegate --reason` 正常解析截断。

**主要落点**：修改 `src/task-center/delegation-briefing.ts`、`scripts/cockpit/yanshi-collab.cjs`、`src/task-center/delegation-ipc.ts`、`src/task-center/delegation-coordinator.ts`、`desktop/src/ui/delegation-ui.ts`；新增 `tests/cockpit-collaboration-v2-briefing.test.mjs`。

---

## CD2-04：安全红线 1 / 2 / 4 子任务运行时硬门禁

**用户故事**：无论父会话是否开启 `bypassPermissions`（全量放开）或 `auto`，协作子任务一旦尝试删除文件/破坏 Git 历史（红线 1）、只读越权或操作工作区外路径/提权改系统配置（红线 2）、或接触 `.env`/私钥/凭据等敏感信息（红线 4），执行底座必须硬拦截并冒泡带明确风险标签的安全确认卡片，经用户明确批准才放行。

**前置依赖**：CD2-01

### 实现范围（垂直贯穿）

1. **统一红线判定器（新增 `src/task-center/delegation-safety.ts`）**：
   - 定义 `SafetyRedlineCode`、`SafetyRedlineHit` 与纯函数 `evaluateChildSafetyRedlines(request, ctx)`；
   - 完整实现设计稿第 5.2 节红线 1（`destructive_fs`）、红线 2（`privilege_or_scope_breach`，含 `readonly` 写越权、工作区外路径与符号链接逃逸检查、提权与敏感配置目录）、红线 4（`sensitive_credentials`，豁免 `.env.example`/`.env.sample`/`.env.template`）的识别规则；
   - 支持解析 Claude Code / Codex / `agy` 三引擎各自的工具名与参数形态（`Bash`/`run_command`/`exec_command` 命令串、文件工具 `file_path`/`path`/`paths`/`target_file` 等），并处理复合 shell 串联与子 shell 规避绕过。
2. **三引擎子会话审批代理模式（`src/task-center/local-executor.ts`、`src/task-center/codex-live.ts`、`src/task-center/live-input.ts`、`src/task-center/delegation-briefing.ts`）**：
   - **Claude Code 子会话**：当 `isDelegationChild === true` 且父会话为 `bypassPermissions` 时，CLI 进程启动传 `--permission-mode default` + `--permission-prompt-tool stdio`（保留 `readonly` 的 `--disallowedTools Edit,Write,NotebookEdit`），确保工具请求回传核心；
   - **Codex 子会话**：当 `isDelegationChild === true` 时，`codexTurnSettings` 固定 `approvalPolicy: 'on-request'`（保留 `readonly` 的 OS `readOnly` 沙箱），不再传 `'never'`；
   - **Antigravity (`agy`) 子会话**：`run_command` 权限回调必经统一判定器；`buildChildDelegationPrompt` 注入明确红线禁令；事后快照核验增强对文件删除（`D`）与 `readonly` 越权的标红告警；
   - **核心统一拦截点（`local-executor.ts:3340-3359`）**：
     - 当 `record.isDelegationChild` 收到审批请求，先调用 `evaluateChildSafetyRedlines(request, { engine, mode, worktree, homeDir })`；
     - 若 `hits.length > 0`：**强制绕过 `activeMode === 'bypassPermissions'` 自动放行**，将 `safetyHits` 附着持久化到 `inbox.recordRequest(request)`，并立刻调用 `onChildApprovalChanged(stage.id, true)` 冒泡至主会话与侧栏「等我」；
     - 若 `hits.length === 0` 且父有效模式为 `bypassPermissions`：毫秒级自动放行，保持开发流畅度零损耗。
3. **审批冒泡卡片红线标签呈现（`src/task-center/delegation.ts`、`src/task-center/delegation-runtime.ts`、`src/task-center/api-contract.ts`、`desktop/src/types.ts`、`desktop/src/ui/delegation-ui.ts`、`desktop/src/cockpit.css`）**：
   - `DelegationPendingApproval` 与 `StageApproval` 增加可选字段 `safetyHits?: SafetyRedlineHit[]`；
   - 主对话顶部与右侧子会话工作台审批卡片在存在 `safetyHits` 时高亮展示红线警示徽章（如 `红线拦截 · 删除/破坏性操作`、`红线拦截 · 敏感凭据`、`红线拦截 · 权限/目录越权`）及具体命中理由。

### 验收标准

- [x] 新增单元测试 `tests/cockpit-delegation-safety.test.mjs`（50+ 正反用例）：
  - 红线 1：覆盖 `rm`、`rmdir`、`git rm`、`git reset --hard`、`git clean -fd`、`git checkout --`、串联 `&& rm`、管道/子 shell 变形等全部拦截；
  - 红线 2：覆盖 `readonly` 写命令/工具、工作区外绝对路径与 `../` 越界、`sudo`、`~/.ssh`/`~/.claude` 修改全部拦截；合法工作区内只读命令（`npm test`、`tsc --noEmit`、`git diff`、`> /dev/null`）零误拦；
  - 红线 4：覆盖 `.env`、`id_rsa`、`*.pem`、`~/.aws/credentials`、`printenv`、`echo $OPENAI_API_KEY`、`security find-generic-password` 全部拦截；`.env.example`/`.env.sample` 零误拦。
- [x] 在 executor / 协议测试中验证：父会话处于 `bypassPermissions` 时，Claude Code 与 Codex 子会话分别以 `default` / `on-request` 启动代理模式，非红线工具自动允许，命中红线 1/2/4 的请求强制挂起并携带 `safetyHits` 冒泡。
- [x] 前端测试 `tests/desktop-delegation-ui.test.mjs` 覆盖红线标签在冒泡审批卡片上的正确渲染。

**主要落点**：新增 `src/task-center/delegation-safety.ts`、`tests/cockpit-delegation-safety.test.mjs`；修改 `src/task-center/live-input.ts`、`src/task-center/codex-live.ts`、`src/task-center/local-executor.ts`、`src/task-center/delegation.ts`、`src/task-center/delegation-runtime.ts`、`src/task-center/delegation-briefing.ts`、`src/task-center/api-contract.ts`、`desktop/src/types.ts`、`desktop/src/ui/delegation-ui.ts`、`desktop/src/cockpit.css`。

---

## CD2-05：安全红线 6（自主写确认 + 循环熔断）与全量回归实证验收

**用户故事**：主 Agent 自主发起 `write`（可写）委派前，驾驶舱先挂起并弹出「可写委派确认」卡片，经用户批准再真正启动可写子会话（拒绝则温和回传主 Agent 改为自修或只读，不误触连续失败熔断）；同链重复/循环委派触发自动熔断进「等我」；最终完成三引擎探针、全量回归、亮暗视口核验与文档同步。

**前置依赖**：CD2-02、CD2-03、CD2-04

### 实现范围（垂直贯穿）

1. **SQLite `v65` 增量迁移与 Store 支持（`src/task-center/db.ts`、`src/task-center/store.ts`）**：
   - `v65` 迁移为 `session_delegations` 新增 `start_approval_status`、`start_approval_reason`、`trigger_reason`（若 CD2-03 已前置建齐则直接复用）；
   - `createDelegationAtomic` 支持 `requireStartApproval: boolean`：为 `true` 时，委派初始 `status = 'waiting_approval'`、`start_approval_status = 'pending'`，且内部隐藏子工作项的 stage 初始置为 `pending`（不被调度器认领启动）；
   - 新增事务方法 `resolveDelegationStartApproval(delegationId, { allow, reason, actor })`：
     - `allow: true`：重新校验同父会话无其他活跃 `write`（防审批等待期间冲突），将 `start_approval_status = 'approved'`、`status = 'queued'` 并把子阶段推进为 `ready` 触发调度；
     - `allow: false`：将 `start_approval_status = 'denied'`、`status = 'failed'`、`error = 用户拒绝可写委派...`（**不增加 `consecutiveFailures`**），标记子工作项为 `stopped`。
2. **协调器红线 6 逻辑与循环熔断（`src/task-center/delegation-coordinator.ts`、`src/task-center/delegation-runtime.ts`、`src/task-center/http.ts`、`src/task-center/api-contract.ts`）**：
   - 自主 `write` 门禁：`handleDelegateRequest` 收到 `mode === 'write'` 时传入 `requireStartApproval: true`，立即返回 `{ ok: true, status: 'waiting_approval', awaitingUserApproval: true }` 给父 CLI 并触发 `notifyParentChanged`；人类在驾驶舱手动调用 `dispatchManualDelegations` 时保持 `requireStartApproval: false`；
   - 冒泡集成：`listChildPendingApprovals` 汇总处于 `waiting_approval` 且 `startApprovalStatus === 'pending'` 的委派，输出 `kind: 'write_delegation'` 与 `safetyHits: [{ code: 'write_delegation', label: '可写委派确认', ... }]`；
   - 新增路由 `POST /api/v1/delegations/:id/start-approval`，经批准后拉起子会话，拒绝后触发 `maybeWakeParent` 将拒绝说明回传主 Agent；
   - 同链重复/循环检测：在 `handleDelegateRequest` 与 `buildCollaborationState` 中检测同链连续重复委派（同目标 + 同模式 + 近似标题/指令，或同一 `delegationId` 连续 `--continue` 超阈值 3 次），触发 `blockedReason = 'loop_detected'` 暂缓自动续跑进「等我」（支持用户一键放行或取消）；
   - 核心重启恢复：`reconcileOnStartup` 识别 `startApprovalStatus === 'pending'` 的记录保持 `waiting_approval` 等待用户拍板，不误判为进程异常退出。
3. **前端可写委派确认卡片与循环熔断提示（`desktop/src/api.ts`、`desktop/src/ui/delegation-ui.ts`、`desktop/src/ui/cockpit.ts`）**：
   - `api.ts` 新增 `resolveDelegationStartApproval(delegationId, allow, reason?)`；
   - `delegationApprovalCardsHtml` 针对 `kind === 'write_delegation'` 渲染专属确认卡片（标题、目标引擎/模型、任务摘要、重点文件、「批准并启动修改」/「拒绝并说明」按钮）；
   - Dock Bar 支持 `blockedReason === 'loop_detected'` 的明确提示与继续/暂停动作。
4. **全量回归、探针实测与文档同步**：
   - 扩展三引擎隔离探针脚本（`scripts/probes/cockpit/{claude,codex,agy}-delegation.mjs`）核验 `bypassPermissions` 下红线拦截与常规只读零弹窗放行；
   - 运行全量后端与前端单测及 `npm run typecheck`；
   - 桌面端亮/暗主题与宽/中/窄视口浏览器实渲染验收（覆盖 Popover `仅本轮 | 持续每轮`、胶囊 4 态、主对话纯净无漏检噪音、红线 1/2/4 拦截卡、红线 6 可写委派确认卡）；
   - 同步更新 `desktop/PRODUCT.md`、`CLAUDE.md`、`CONTEXT.md` 中关于自主协作 2.0 的行为描述。

### 验收标准

- [x] 新增端到端测试 `tests/cockpit-delegation-write-gate.test.mjs`，覆盖：
  - 模型自主 `write` 委派挂起为 `waiting_approval` 且子阶段未启动 → 冒泡到 `pendingApprovals (kind: 'write_delegation')` → 批准后正常拉起执行并回传；
  - 拒绝自主 `write` 委派后温和回传父 Agent 且 `consecutiveFailures` 不累加、不误触发连续失败熔断；
  - 审批等待期间若出现 write 冲突，批准时正确返回 409 保护工作区；
  - 核心重启后待确认的自主 `write` 委派仍稳定停在 `waiting_approval`；
  - 同链重复/高频循环委派触发 `blockedReason = 'loop_detected'` 并顶入「等我」。
- [ ] 三引擎隔离探针（Claude / Codex / `agy`）真实 CLI 复跑（需本地端口与真机 CLI 环境 HITL 核验）。
- [x] 全量协作自动化测试集（55 项单测与 HTTP E2E）与双端类型检查全绿，无回归。
- [ ] 桌面端亮/暗主题与关键交互状态经真机/浏览器核验无视觉缺陷（待 HITL）。

**主要落点**：修改 `src/task-center/db.ts`、`src/task-center/store.ts`、`src/task-center/delegation.ts`、`src/task-center/delegation-coordinator.ts`、`src/task-center/delegation-runtime.ts`、`src/task-center/http.ts`、`src/task-center/api-contract.ts`、`desktop/src/api.ts`、`desktop/src/ui/delegation-ui.ts`、`desktop/src/ui/cockpit.ts`、`desktop/PRODUCT.md`、`CLAUDE.md`、`CONTEXT.md`；新增 `tests/cockpit-delegation-write-gate.test.mjs`。
