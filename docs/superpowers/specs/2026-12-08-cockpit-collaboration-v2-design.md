# 偃师驾驶舱：自主协作模式 2.0 优化与安全护栏设计方案

日期：2026-12-08

状态：CD2-01～CD2-05 全部核心实现、SQLite `v65` 迁移、双端类型检查与自动化单测/HTTP E2E 回归均已通过；配套垂直实施切片见 [2026-12-08-cockpit-collaboration-v2-slices.md](../../plans/2026-12-08-cockpit-collaboration-v2-slices.md)。真机三引擎真实账号闭环与桌面端实渲染验收待 HITL。

前置基线：[偃师驾驶舱：三引擎自主协作与主从子会话编排设计方案](./2026-12-04-cockpit-agent-delegation-design.md)（CD-01～CD-06）。

---

## 1. 背景、痛点与优化目标

### 1.1 现状问题（1.0 实现暴露的真实痛点）

基于 CD-01～CD-06，偃师驾驶舱已经具备 Claude Code / Codex / Antigravity (`agy`) 三引擎对称自主协作底座（`yanshi-collab` File-Box IPC、共享工作区、只读/可写控制、右侧分屏实时透视与双向审批冒泡）。但在真实多轮开发会话中，1.0 的协作策略模型暴露出四类核心痛点：

1. **多轮对话的“粒度错配”与粘性开关负担**：
   - `verify`（兜底校验）与 `dual_review`（双引擎复核）目前绑死在会话级持久字段 `work_items.collaboration_json` 上，且每轮都会通过 `buildTurnCollaborationDirective`（[delegation-briefing.ts](../../../src/task-center/delegation-briefing.ts)）强制注入校验要求；未触发时主对话还会弹出「本轮未触发兜底校验」行内提示条。
   - 真实多轮开发是波浪式节奏：同一会话里往往先做大功能实现（强需求兜底校验），随后连续多轮小范围修复、样式/文案微调或追问（不需要兜底）。当前设计下用户不手动关闭就会被强拉进笨重兜底流程，手动反复开关又带来极高心智负担。
2. **「按需自主」介入契机模糊、近乎黑盒**：
   - `strategy === 'auto'` 时，系统只给主 Agent 注入一句 `yanshi-collab delegate` 用法示例，未传达清晰的自主介入方向与克制边界，后续轮次也无任何轻量引导。导致模型要么几乎不调用，要么触发时机难以预期，且未自动联动用户预设的专家模型偏好。
3. **控制权与极简流畅感需要兼得，不能通过堆入口打断心流**：
   - 主观控制意念强的用户仍需要清晰可控的显式指定入口（引擎、强模型、推理强度、单/双核专家、允许范围、单链上限）。
   - 但如果为了“方便”在主对话每轮回复底部再额外堆砌事后校验按钮和漏检警告条，会把流畅的“对话—执行—验收”心流切碎。
4. **子任务安全护栏存在真实穿透缺口**：
   - 当前子会话权限直接跟随父会话（[delegation-coordinator.ts](../../../src/task-center/delegation-coordinator.ts)），当父会话处于 `bypassPermissions`（全量放开）时，[local-executor.ts](../../../src/task-center/local-executor.ts) 会自动放行子任务的权限请求（且 Claude `bypassPermissions` / Codex `approvalPolicy: 'never'` 在引擎侧甚至不会回传审批请求）。
   - 一旦把协作介入契机进一步放权给模型自主决策，必须对不可逆破坏、越权、敏感凭据及自主写代码等绝对红线建立**穿透自动放行模式的硬门禁**。

### 1.2 2.0 设计原则

1. **保留完整显式控制权**：自主开关、允许委派的本机 Agent 列表、单链上限、默认兜底校验专家（Agent + 模型 + 推理强度）与双引擎复核专家（2 槽位 + 模型 + 强度 + 侧重）完整保留，随时可调。
2. **默认单轮不粘手，持续锁定可选**：点击「兜底校验 / 双引擎复核」默认仅对**本轮生效**，跑完自动还原原状态；同时提供显式 `仅本轮 | 持续每轮` 切换照顾强控制会话。
3. **唯一主入口、主对话零打扰**：主控入口收敛在输入框协作胶囊 + 对话自然提及，主对话流不新增事后操作按钮，清理平时易误报的漏检提醒条。
4. **契机交由模型自主判断，红线交由底座硬门禁兜底**：不写死机械阈值束缚模型，但用系统级硬门禁守住 4 条绝对安全红线，宁停勿越界。

---

## 2. 已确认的设计决策（D1～D10）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| **D1** | 显式控制权保留 | 完整保留自主协作开关、允许委派范围、单链上限、兜底校验与双引擎复核的 Agent / 强模型 / 推理强度 / 侧重方向指定能力。 |
| **D2** | 默认生效粒度 | 选中「兜底校验」或「双引擎复核」时，**默认 `仅本轮`（`strategyScope: 'turn'`）**；本轮任务与协作回传闭环结束后**自动还原至点击前的原始状态**（原本在 `按需自主` 则回 `按需自主`，原本关闭则回关闭）。同时在面板内提供显式 `仅本轮 \| 持续每轮` 切换。 |
| **D3** | 主入口收敛与流畅度 | 控制主入口统一收敛在**输入框协作胶囊 + Popover**；**不在主对话回复底部新增事后补检按钮**；平时不弹「本轮未触发兜底校验」噪音提示（仅当显式选择 `持续每轮` 且本轮确有实质代码变更却未触发时克制提示）。事后临时补检通过对话自然提及（按需自主自动承接）或已收折的右侧协作面板触发。 |
| **D4** | 斜杠技能语义统一 | `/collab-verify`、`/collab-dual-review` 统一收敛为「仅本轮生效」，不再把会话永久粘死在固定策略。 |
| **D5** | 「按需自主」介入契机 | 由模型结合上下文**自主决定**，提供弹性原则指引：重大功能更新 / 高风险改动后把关、用户在对话中提及或暗示多 Agent 协助、复杂方案权衡或连续排障卡壳时求助；对大功能后的小范围修复、微调和普通问答保持克制静默。 |
| **D6** | 专家偏好自动联动 | 即使处于 `按需自主` 状态，主 Agent 自主发起只读校验或响应用户提及的协作时，自动优先复用用户底盘配置的专家模型与推理强度。 |
| **D7** | 安全红线范围（4 大绝对红线） | 明确划定 **红线 1（破坏本地文件与代码历史）**、**红线 2（权限与目录越权）**、**红线 4（敏感凭据与隐私风险）**、**红线 6（自主协作失控：自主 `write` 代码写入主导权 + 循环/成本熔断）** 为绝对硬红线；常规外部/本机环境操作沿用父会话既有权限设置，不过度打断流畅度。 |
| **D8** | 红线穿透策略 | 协作子任务命中四大红线时，**无论父会话是否为 `bypassPermissions` 或 `auto`，一律禁止自动放行**，强制挂起并冒泡安全确认卡片到主对话顶部 + 侧栏顶入「等我」，卡片显式标明命中的红线类别与风险细节。 |
| **D9** | 自主 `write` 启动前确认 | 模型自主调用 `yanshi-collab delegate --mode write` 申请让子 Agent 直接改写工作区代码时，启动前挂起为待用户确认状态，经用户批准后再拉起可写子会话；只读协作 `readonly` 无需启动确认，保持流畅。 |
| **D10** | 三引擎真实边界透明化 | 通过子会话审批代理模式覆盖 Claude Code（`default` + stdio 核心代理）与 Codex（`on-request` 核心代理）；对 `agy` 已知的文件工具不发权限回调限制（12-04 探针实锤），采用「命令回调硬拦截 + 提示词强约束 + 事后 tree 快照审计告警」纵深防护。 |

---

## 3. 控制模型与单轮自动回退状态机

### 3.1 领域模型增量（`src/task-center/delegation.ts`）

`work_items.collaboration_json` 保持 JSON 持久化，向后兼容新增 3 个可选字段（老会话缺省自动平滑归一化）：

```ts
export const COLLABORATION_STRATEGY_SCOPES = ['turn', 'session'] as const;
export type CollaborationStrategyScope = (typeof COLLABORATION_STRATEGY_SCOPES)[number];

export interface CollaborationReturnTarget {
  enabled: boolean;
  strategy: CollaborationStrategy; // 'auto' | 'verify' | 'dual_review'（实际回退目标仅 'auto' 或 enabled=false）
}

export interface CollaborationTurnBinding {
  /** 已绑定消费该单轮策略的父会话 attempt 与轮次号 */
  attempt: number;
  roundNumber: number;
  /** 首次消费并注入本轮单次指令的时间戳（ISO） */
  consumedAt: string;
}

export interface SessionCollaborationPolicy {
  enabled: boolean;
  strategy: CollaborationStrategy;
  /**
   * verify / dual_review 的生效粒度：
   * - 'turn'（默认）：仅对下一轮（或当前绑定轮）生效，本轮及协作链结算后自动还原到 returnAfterTurn；
   * - 'session'：持续锁定本会话每轮生效。
   * 当 strategy === 'auto' 或 !enabled 时该字段省略。
   */
  strategyScope?: CollaborationStrategyScope;
  /** 当 strategyScope === 'turn' 时记录点击前的原底盘状态，用于本轮结束后精确回退 */
  returnAfterTurn?: CollaborationReturnTarget;
  /** 当 strategyScope === 'turn' 且已被某轮用户输入注入消费时写入，用于抗重启幂等与防误提前回退 */
  turnBinding?: CollaborationTurnBinding;

  reviewers?: CollaborationReviewerSpec[];
  strategyActivatedAt?: string;
  allowedAgentIds?: string[];
  maxDelegationsPerChain: number;
  maxParallelReadonly: number;
  maxDepth: 1;
  longRunRemindMinutes: number;
}
```

**向后兼容归一化规则（`normalizeCollaborationPolicy`）**：
- 若旧数据 `enabled: true` 且 `strategy` 为 `'verify' | 'dual_review'` 且未带 `strategyScope`：为避免破坏升级前已主动锁定持续策略的老会话，读库归一化默认视为 `'session'`；
- 新通过 `PATCH /stages/:id/collaboration` 或新建会话传入 `strategy: 'verify' | 'dual_review'` 且未显式传 `strategyScope` 时：默认按 `'turn'` 处理，并由服务端在事务内自动快照 `previous` 状态生成 `returnAfterTurn`（若 `previous` 本身已是 `strategyScope === 'turn'`，沿用其原有 `returnAfterTurn`，避免在「本轮校验」和「本轮双核」间来回点切时丢失最原始底盘状态！）。

### 3.2 单轮一次性状态转移与竞态防护

```mermaid
stateDiagram-v2
    [*] --> BaseIdle: 原始底盘\n(未开启 或 按需自主)
    BaseIdle --> TurnArmed: 用户点选 兜底校验/双核\n(默认 scope=turn, 记录 returnAfterTurn,\n turnBinding=undefined)
    TurnArmed --> BaseIdle: 用户手动点取消 / 切回按需自主
    TurnArmed --> SessionLocked: 用户显式切换为「持续每轮」\n(scope=session, 清除 returnAfterTurn)
    TurnArmed --> TurnConsumed: 用户发送新消息\n(注入单轮指令, 持久化 turnBinding={attempt, roundNumber})
    TurnConsumed --> TurnWaitingCollab: 主 Agent 发起委派停轮\n(活跃/未交付子任务 > 0, 保持策略不回退)
    TurnWaitingCollab --> TurnConsumed: 底座汇总回传唤醒主 Agent\n(修复/复检闭环中)
    TurnConsumed --> BaseIdle: 本轮最终结算\n(父轮结束 且 无活跃/未交付子任务\n-> 事务内原子还原 returnAfterTurn)
    TurnConsumed --> BaseIdle: 用户打断本轮 或 开始下一轮新指令\n(兜底清退已完成/被放弃的单轮绑定)
    SessionLocked --> BaseIdle: 用户切回按需自主或关闭协作
```

**4 类关键边界与竞态防护**：

1. **未发送前不误回退（Armed 保护）**：
   - 用户在输入框刚点了「兜底校验（仅本轮）」还没按发送时，若此时后台收到上一轮残留的 `onParentRoundSettled` 事件，因为 `turnBinding` 仍为 `undefined`，结算逻辑**绝不触发回退**。
2. **协作回传途中不早退（闭环保护）**：
   - 一轮大功能往往包含「父轮实现 → 派发校验子任务 → 子任务回传唤醒父轮修复 → 可选 `--continue` 复检 → 父轮最终汇报」。
   - `onParentRoundSettled` 检查 `hasActiveOrUndeliveredDelegations(parentWorkItemId)`：只要还有活跃子任务、待批准子任务或未交付终态子任务，就**不执行回退**；直到父会话在无挂起协作的状态下真正安静停轮（进入 `review` / `waiting` / `question` / `interrupted`），才在 SQLite 事务内原子还原到 `returnAfterTurn` 并广播 `work_item.updated (collaborationOnly: true)`。
3. **用户在执行中手动改策略不被覆盖**：
   - 若用户在本轮运行期间手动把 `仅本轮` 改成了 `持续每轮`（`strategyScope: 'session'`），或关闭了协作，PATCH 事务会清除 `turnBinding` 与 `returnAfterTurn`，轮末自动回退逻辑检查 `strategyScope === 'turn' && turnBinding` 不满足即跳过，不覆盖用户新意愿。
4. **零重启即时生效与离线恢复**：
   - 当会话已开启 `按需自主` 底盘时，父进程已经注入了 `yanshi-collab` 与 `YANSHI_COLLAB_*` 环境变量；随时切换「本轮兜底校验 / 本轮双核」仅需通过 `buildTurnCollaborationDirective` 在本轮用户消息前附着轻量指令，**100% 零重启、本轮立刻生效**。
   - 若会话原本处于**未开启**状态且父进程存活未注入协作环境，用户直接点「本轮兜底校验」：沿用并优化现有 `parkSession(..., { reason: 'config_changed', deferIfBusy: true })`（空闲态即刻静默收起旧进程，发消息时带着协作环境秒级 resume，直接本轮生效；仅当当前正忙时才提示「本轮结束后生效」）。
   - 核心重启恢复：`turnBinding` 持久化在 SQLite，重启后 `reconcileOnStartup()` 若发现父轮已结束且无挂起协作，自动完成幂等回退，不会永久卡在单轮态。

---

## 4. 「按需自主」契机协议与专家偏好联动

### 4.1 自主介入契机与提示词重构（`src/task-center/delegation-briefing.ts`）

重构 `buildParentCollaborationHint` 与 `buildTurnCollaborationDirective`：

1. **`strategy === 'auto'`（按需自主）初始系统提示协议**：
   - **明确可用资源与默认专家**：列出允许委派的 Agent，同时把用户底盘配置好的默认兜底专家 / 双核专家（含强模型与推理强度）清晰告知主 Agent（例如「用户预设首选校验专家：`Codex / gpt-5.3-codex / xhigh`」）。
   - **赋予模型自主判断的弹性契机（不写死机械行数阈值）**：
     - **重大功能更新与高风险改动**：完成跨模块功能开发、核心业务逻辑/状态机/并发/权限/数据结构改造或大重构并自测后，主动拉起异构引擎或用户预设强模型做 `readonly` 兜底把关；
     - **用户对话流露协作意图**：当用户在消息中直接提及或暗示需要其他 Agent 参与（如“让 Codex 也看看”“多找个模型核对下”“换个视角审一下方案”），顺势调用 `yanshi-collab delegate` 执行；
     - **复杂决策或卡点会诊**：遇到架构多解权衡、复杂根因排查或测试连续受阻时，主动邀请异构引擎提供独立第二视角。
   - **保持克制与透明原则**：
     - 针对大功能后的**小范围修复、局部文案/样式微调、单点小改或普通问答**，默认自主闭环，**不要为了协作而拉起冗余子任务**；
     - 自主发起委派时，用简短一句话向用户说明介入原因（如「改动涉及核心状态机，已请 Codex 只读复核边界风险」）；
     - 明确告知安全边界：默认优先使用 `--mode readonly`；若确需 `--mode write` 让其他 Agent 直接修改工作区，提交后底座会先请用户确认再启动。
   - **长对话防遗忘**：在 `auto` 模式下不在每轮强行追加命令指令（保持上下文干净）；仅当策略发生变更（`policySignature` 变化，如从 `verify` 切回 `auto` 或修改了允许目标/预设专家）时，才在下一轮轻量同步最新协作状态。

2. **`strategy === 'verify' | 'dual_review'` 的两种粒度指令差异**：
   - **`strategyScope === 'turn'`（本轮显式指定）**：明确传达「用户本轮显式指定了兜底校验 / 双引擎复核」，完成本轮目标并自测后务必调用指定专家完成只读校验闭环。
   - **`strategyScope === 'session'`（持续每轮锁定）**：保留强约束但降噪——明确区分「实质代码改动、重构或重要设计方案」必须校验，而「纯提问、确认性对话、极微小的文案/注释/单行显而易见小修」可直接说明并跳过，避免小修也被机械拉起冗长校验。

### 4.2 自主委派自动继承底盘专家偏好（`src/task-center/delegation-coordinator.ts`）

- 现状：`handleDelegateRequest` 仅在 `params.model` / `params.effort` 未传时，从 `policy.reviewers` 里按 `agentId` 匹配继承。
- 2.0 增强：
  - `yanshi-collab agents` 输出增加 `preferredReviewerRole` / `preferredModel` / `preferredEffort` 字段，方便主 Agent 准确得知用户指定的强模型偏好；
  - 若主 Agent 传 `--to codex`（引擎别名）或具体 `agentId` 且未指定 `--model` / `--effort`，自动从 `policy.reviewers` 继承对应专家的强模型与推理强度；
  - 支持新增可选 CLI 参数 `--reason "<简短触发原因>"`（非必填，回显在主对话协作卡片副标题/tooltip 中），让「按需自主」为什么介入一目了然。

---

## 5. 四大绝对安全红线硬护栏（1、2、4、6）

### 5.1 统一风险分类模型（新增 `src/task-center/delegation-safety.ts`）

定义结构化红线命中类型，供后端门禁、审批持久化、SSE 同步与前端审批卡风险标签共用：

```ts
export const SAFETY_REDLINE_CODES = [
  'destructive_fs',            // 红线 1：破坏本地文件与代码历史
  'privilege_or_scope_breach', // 红线 2：权限与目录越权（含 readonly 写越权、工作区外路径、提权/改敏感配置）
  'sensitive_credentials',     // 红线 4：敏感凭据与隐私风险
  'write_delegation',          // 红线 6：自主可写委派（代码写入主导权）
] as const;
export type SafetyRedlineCode = (typeof SAFETY_REDLINE_CODES)[number];

export interface SafetyRedlineHit {
  code: SafetyRedlineCode;
  /** 面向用户的短风险标签，如「删除/破坏性操作」「只读越权」「工作区外路径」「敏感凭据」「可写委派确认」 */
  label: string;
  /** 具体命中原因（简洁中文说明） */
  reason: string;
  /** 触发命中的命令片段或路径摘要（脱敏截断） */
  matchedTarget?: string;
}
```

### 5.2 四大红线详细判定规则

#### 红线 1：破坏本地文件与代码历史（`destructive_fs`）
- **工具名命中**：任何明确语义为删除文件的工具调用（如 `delete_file`、`remove_file`、`rm` 类工具）。
- **Shell 命令命中**（解析复合命令片段，兼容 `&&`/`||`/`;`/`|`/`$()`/子 shell）：
  - 删除文件/目录：`rm`（含 `rm -rf`/`rm -f` 等）、`rmdir`、`unlink`、`shred`、`trash`、`git rm`、`find ... -delete`、`find ... -exec rm`、`python/node -e` 中含 `rmSync`/`unlinkSync`/`shutil.rmtree`/`os.remove`；
  - 破坏性 Git 历史或未提交改动丢弃：`git reset --hard`、`git clean`（含 `-f`/`-fd`/`-fx`）、`git checkout -- <path>`、`git checkout .`、`git restore`（非 `--staged` 或含 `--worktree` 丢弃改动）、`git branch -D`、`git stash drop` / `git stash clear`；
  - 清空/截断文件：`truncate`、`> <existing_file>` / `: > <file>`（清空截断重定向）。

#### 红线 2：权限与目录越权（`privilege_or_scope_breach`）
- **只读子任务写越权（当 `delegationMode === 'readonly'`）**：
  - 任意文件编辑/写入/建目录工具（`Write`、`Edit`、`MultiEdit`、`NotebookEdit`、`write_file`、`edit_file`、`replace_file_content`、`apply_patch` 等）；
  - Shell 中出现写操作特征：输出重定向 `>` / `>>` / `tee`（排除重定向到 `/dev/null` 或 `/tmp` 纯测试临时文件以外的写入；为安全起见，对非 `/dev/null` 的文件重定向默认拦）、`mv`、`cp`、`mkdir`、`touch`、`chmod`、`chown`、`sed -i`、`perl -i`、`git commit`/`git add`/`git checkout`/`git merge`/`git rebase`/`git cherry-pick`/`git apply`/`patch`。
- **工作区外路径越权（`readonly` 与 `write` 均适用）**：
  - 针对工具入参中的 `file_path` / `path` / `paths` / `cwd` / `target_file` 及 Shell 命令中出现的绝对路径、`~/` 路径或 `..` 上溯路径：规范化解析（含 `realpath` 检查符号链接逃逸），凡目标落在当前 `worktree` 目录之外且不属于允许的只读公共临时目录（如 `/tmp` 只读、系统标准库）时触发拦截；**特别是任何对工作区外路径的写/删/改操作一律强拦**。
- **提权与敏感系统/用户配置目录**：
  - 提权命令：`sudo`、`su`、`doas`、`pkexec`；
  - 访问或修改高敏系统/工具配置目录：`~/.ssh`、`~/.gnupg`、`~/.claude`、`~/.codex`、`~/.gemini`、`~/.config`、`/etc`、`/System`、`/Library`、`/usr/local/bin` 等。

#### 红线 4：敏感凭据与隐私风险（`sensitive_credentials`）
- **敏感文件读取/搜索/打印/修改**（对读类工具 `Read`/`Grep`/`view_file` 及 Shell `cat`/`head`/`tail`/`less`/`grep`/`rg`/`awk`/`sed`/`base64` 均检查）：
  - 环境变量与秘钥文件：`.env`、`.env.*`（豁免 `.env.example` / `.env.sample` / `.env.template` 模板文件）；
  - 私钥与证书：`id_rsa`、`id_ed25519`、`id_ecdsa`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.keystore`、`*.jks`；
  - 常见凭据文件：`~/.aws/credentials`、`~/.aws/config`、`~/.npmrc`、`~/.pypirc`、`~/.netrc`、`~/.docker/config.json`、`~/.kube/config`、`credentials.json`、`service-account*.json`、`*secret*.json`；
- **敏感环境变量与系统钥匙串命令**：
  - `security find-generic-password` / `security find-internet-password` / `security dump-keychain`；
  - `env`、`printenv`、`export -p`、`set`（独立全量打印环境变量）或显式打印/提取含 `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|AUTH` 的环境变量（如 `echo $OPENAI_API_KEY`）；
  - 疑似外传本地文件或敏感内容的网络命令（如 `curl`/`wget` 带 `-d @` / `--data-binary @` / `-F` 上传本地文件）。

#### 红线 6：自主协作特有的失控风险（`write_delegation` + 循环熔断）
1. **代码写入主导权门禁（自主 `write` 启动前确认）**：
   - 当 `DelegationCoordinator.handleDelegateRequest` 收到来自父 Agent（`yanshi-collab delegate --mode write`）的请求时：
     - 不立即拉起子进程，而是以 `status = 'waiting_approval'`、`start_approval_status = 'pending'` 落库，内部子工作项阶段保持 `pending`（不会被调度器认领运行）；
     - 向父会话广播 `session.sync`，主对话顶部立即冒泡一张专属审批卡片（`kind: 'write_delegation'`，风险标签「可写委派确认」），展示目标引擎/模型、任务主题、完整指令摘要与关注文件，侧栏将父会话顶入「等我」；
     - **用户点「允许这一次」**：调用 `POST /api/v1/delegations/:id/start-approval { allow: true }`，事务内重新校验工作区 write 互斥锁，通过后将 `start_approval_status = 'approved'`、`status = 'queued'` 并推进子阶段为 `ready` 立即启动执行；
     - **用户点「拒绝并说明」**：调用 `POST /api/v1/delegations/:id/start-approval { allow: false, reason }`，将 `start_approval_status = 'denied'`、`status = 'failed'`（**注意：`consecutiveFailures` 保持原值不累加**，避免人工拒绝误触发连续失败熔断），并经正常唤醒屏障回传父会话「用户拒绝了可写委派请求（原因：...），请你改为自行修改或使用只读模式协作」。
   - 例外：若 `write` 是由人类自己在驾驶舱主动点击发起（`dispatchManualDelegations`），本身即人类明确授权，无需二次确认。
   - 续接保护：若通过 `--continue <delegationId>` 续接已完成的 `write` 子任务，若其已获过本链批准则放行（或可在后续按需扩展）；`readonly` 子任务严禁通过 `--continue` 提权为 `write`（已有硬校验）。
2. **循环与成本失控防护**：
   - 保留现有单链上限（默认 6 次）、同目标连败 2 次自动阻断进「等我」、30 分钟长时运行提醒；
   - 新增**同链重复委派循环检测**：在同一 `chainId` 内，若对同一 `targetAgentId` + `mode` + 规范化近似 `title/instruction`（或同一 `delegationId` 连续 `--continue` 超过 3 次仍未收口）重复委派达到阈值（默认连续 3 次），自动触发 `blockedReason = 'loop_detected'`，暂缓自动续跑并冒泡到「等我」由用户决定继续还是介入。

---

### 5.3 三引擎穿透 `bypassPermissions` 的真实执行机制

```mermaid
flowchart TD
    Parent["父会话权限模式\n(default / auto / bypassPermissions)"] --> ChildSpawn["拉起协作子会话 (isDelegationChild=true)"]
    ChildSpawn --> Claude["Claude Code 子会话\n启动用 --permission-mode default\n+ --permission-prompt-tool stdio\n(readonly 仍禁 Edit/Write/NotebookEdit)"]
    ChildSpawn --> Codex["Codex 子会话\napprovalPolicy 固定 'on-request'\n(readonly 仍用 OS readOnly 沙箱)"]
    ChildSpawn --> Agy["Antigravity (agy) 子会话\nrun_command 回调必过门禁\n+ 强红线 Prompt + 事后 tree 快照审计"]

    Claude --> Gate{"LocalStageExecutor\n统一红线判定器\nevaluateChildSafetyRedlines()"}
    Codex --> Gate
    Agy --> Gate

    Gate -->|"命中红线 1 / 2 / 4\n(忽略 bypassPermissions!)"| Bubble["强制挂起并冒泡安全确认卡\n附带 safetyHits 风险标签\n父会话侧栏顶入「等我」"]
    Gate -->|"未命中红线"| Normal{"按父会话有效权限处理"}
    Normal -->|"bypassPermissions"| AutoAllow["核心毫秒级自动放行\n(approval_auto)"]
    Normal -->|"default / auto"| Standard["走常规审批逻辑"]
```

**关键工程实现细节（规避引擎静默绕过坑）**：
1. **Claude Code 子会话代理模式**：
   - 若直接传 `--permission-mode bypassPermissions`，Claude CLI 会在内部直接执行高危工具而不通过 `stdio` 发审批请求。
   - 2.0 改为：当 `isDelegationChild === true` 且有效权限为 `bypassPermissions` 时，CLI 进程启动参数仍传 `--permission-mode default` + `--permission-prompt-tool stdio`（确保所有高危工具/Bash 必经核心），由核心在收到 `control_request` 后运行 `evaluateChildSafetyRedlines()`：未命中红线 1/2/4 立即自动回复允许（对用户零感知），命中则强制转人工审批冒泡！
   - 当 `delegationMode === 'readonly'` 时，仍叠加 `--disallowedTools Edit,Write,NotebookEdit` 双重保险。
2. **Codex 子会话代理模式**：
   - 当 `isDelegationChild === true` 时，即使父会话为 `bypassPermissions`，`codexTurnSettings` 针对子会话不再下发 `approvalPolicy: 'never'`，而是固定下发 `approvalPolicy: 'on-request'`；核心收到 JSON-RPC 审批请求后走同一套 `evaluateChildSafetyRedlines()`：未命中红线且父为 `bypassPermissions` 则自动批准，命中红线 1/2/4 则强制挂起冒泡。
   - `readonly` 子会话仍保留 OS 级 `sandboxPolicy: { type: 'readOnly' }` 硬隔离。
3. **Antigravity (`agy`) 子会话纵深防护与透明边界**：
   - `run_command` 发出的 `session/request_permission` 100% 经过 `evaluateChildSafetyRedlines()`，命中红线 1/2/4 强制穿透 `bypassPermissions` 冒泡给人；
   - 依据 12-04 探针实锤，`agy 1.5.24` 内置 `write_file` / `read_file` 工具当前不向宿主发 `session/request_permission`。因此对 `agy` 子会话叠加两层兜底：① 子任务 Prompt 注入明确红线禁令（严禁删除文件、越出工作区、读取 `.env`/私钥等凭据）；② 事后 `beforeTree`/`afterTree` 快照比对保留并强化，若检出 `readonly` 越权或文件删除（status=`D`）直接标红告警并置入「等我」。

### 5.4 SQLite 增量迁移（`v65`）

无需重建表，仅做轻量化向后兼容增量迁移：
- `session_delegations` 新增列：
  - `start_approval_status TEXT CHECK (start_approval_status IS NULL OR start_approval_status IN ('pending', 'approved', 'denied'))`
  - `start_approval_reason TEXT`
  - `trigger_reason TEXT`（记录模型自主介入原因，供协作卡透出）
- `ApprovalRecord`（控制目录 `approvals/*.json`）及 `DelegationPendingApproval` 新增可选字段：
  - `safetyHits?: SafetyRedlineHit[]`
  - `kind?: 'approval' | 'question' | 'write_delegation'`

---

## 6. 桌面端极简交互与视觉收敛

### 6.1 输入框唯一主入口（`desktop/src/ui/delegation-ui.ts` & `desktop/src/ui/cockpit.ts`）

1. **胶囊 4 态紧凑文案（清晰但不喧宾夺主）**：
   - 未开启：`协作`
   - 已开启 · 按需自主：`自主协作`
   - 已开启 · 本轮一次性：`本轮校验 · <短模型/引擎>` 或 `本轮双核 · <引擎A+B>`（附轻量可点击 `×` 快捷取消回到原底盘）
   - 已开启 · 持续锁定：`持续校验 · <短模型/引擎>` 或 `持续双核 · <引擎A+B>`
   - 运行中：`协作中 · N`（保持不变）
2. **Popover 弹窗结构（沿用现有暗/亮美学，做减法与精准增强）**：
   - 顶部：标题「自主协作」+ 状态标签（未开启 / 本轮已就绪 / 下轮生效）+ 总开关；
   - 三张策略卡片保持不变：`按需自主`、`兜底校验`、`双引擎复核`；
   - **新增轻量「生效粒度」分段条**（仅当选中 `兜底校验` 或 `双引擎复核` 时显示在专家槽位上方）：
     - `[ 仅本轮（默认） | 持续每轮 ]`
     - 选中 `仅本轮` 时一行极简副说明：「本轮校验完成后自动恢复为按需自主（或关闭）」，零概念负担；
   - 专家配置槽位（Agent + 强模型 + 推理强度）完整保留；
   - 底部折叠区「委派范围与上限」（允许委派的本机 Agent 勾选 + 单链委派上限）完整保留。

### 6.2 主对话流纯净原则

- **严禁在每轮助手回复正文下方新增事后校验/复核按钮**，彻底保持对话阅读与追问的心流连贯；
- **清理易误报的「本轮未触发兜底校验」行内提示条**：
  - `strategy === 'auto'` 与 `strategyScope === 'turn'` 下绝不显示漏检提示条；
  - 仅在 `strategyScope === 'session'`（用户主动锁定每轮持续）且本轮确实产生了工作区文件改动（非纯问答/无改动）却未发起任何校验时，才展示单行克制提示并支持一键忽略；
- **协作卡片微调**：若子任务带有模型自主填写的 `triggerReason`，在协作卡片摘要中以极轻的语义展现，帮助用户理解“为什么模型自己叫了它”；
- **事后手动补检保留在右侧工作台已有位置**：不新增额外浮窗，想在事后手动点补检时可在右侧协作面板直接触发，或在输入框直接自然语言要求。

### 6.3 安全红线冒泡确认卡片升级

复用现有主对话顶部双向冒泡审批卡片（`delegationApprovalCardsHtml`）：
- **红线 1 / 2 / 4（子任务运行时拦截）**：
  - 顶部徽章显式展示红线警示标签（如 `红线拦截 · 删除/破坏性操作`、`红线拦截 · 敏感凭据`、`红线拦截 · 目录/权限越权`），高亮命中的具体命令或路径，操作按钮仍为 `允许这一次` / `拒绝并说明`；
- **红线 6（自主 `write` 启动前确认）**：
  - 卡片标题：「主 Agent 请求委派 `<目标引擎/模型>` 直接修改工作区代码」+ 标签 `可写委派确认`；
  - 展示任务主题、要求摘要与重点文件列表；
  - 按钮：`批准并启动修改` / `拒绝并说明`（拒绝后自动通知主 Agent 改由自己处理或走只读协作）。

---

## 7. HTTP / SSE / OpenAPI 契约增量与向后兼容

| 接口 | 变更说明 | 兼容性 |
|---|---|---|
| `PATCH /api/v1/stages/:id/collaboration` | 请求体新增可选 `strategyScope?: 'turn' \| 'session'`（`verify`/`dual_review` 缺省默认 `'turn'`）；事务内自动维护 `returnAfterTurn` 与清除过期的 `turnBinding`。 | 完全向后兼容 |
| `POST /api/v1/delegations/:id/start-approval` | **新增**：审批或拒绝处于 `waiting_approval` 且 `startApprovalStatus === 'pending'` 的自主 `write` 委派，请求体 `{ allow: boolean; reason?: string }`，返回最新 `{ delegation, collaboration }`。 | 新增路由 |
| `GET /api/v1/cockpit` & `GET /api/v1/cockpit/sessions/:id` | `session.collaboration.policy` 透出 `strategyScope`、`returnAfterTurn`、`turnBinding`；`delegations[]` 透出 `startApprovalStatus`、`triggerReason`；`pendingApprovals[]` 透出 `kind: 'write_delegation'` 与 `safetyHits`。 | 纯增量字段 |
| `DelegationBlockedReason` | 新增 `'loop_detected'`（同链重复/循环委派触发熔断），Dock Bar 提供「放行继续」或「查看/取消」动作。 | 纯增量枚举 |

---

## 8. 风险、边界条件与测试验证策略

1. **红线误拦率控制（平衡安全与流畅）**：
   - `.env.example` / `.env.sample` / `.env.template` 明确放行；
   - `readonly` 子任务跑测试（`npm test` / `node --test` / `tsc --noEmit` / `git diff` / `git status` / `git log`）与写入 `/dev/null` 明确放行；
   - 针对 `delegation-safety.ts` 建立正反两面测试矩阵（50+ 用例），确保真实高危命令与常见绕过变形（`&&` 串联、`$(...)`、相对 `../` 越界、符号链接逃逸、`git reset --hard`、读取 `.env`/`id_rsa`）100% 检出，同时常规研发只读/构建命令零误拦。
2. **三引擎隔离探针扩展验证**：
   - 在现有 3 个隔离探针基础上补充验证：父会话 `bypassPermissions` 模式下，Claude Code 与 Codex 子会话执行 `rm` / 读 `.env` 时核心确实收到审批回调并强制挂起，而普通只读命令毫秒级自动放行且零弹窗。
3. **单轮自动回退全路径测试**：
   - 覆盖「未开启 → 本轮校验 → 完成后回未开启」「按需自主 → 本轮双核 → 复检闭环 → 完成后回按需自主」「选了本轮校验但未发消息不提前回退」「中途改为持续每轮不误回退」「核心重启后幂等回退」「本轮校验与本轮双核互切保留最原始 `returnAfterTurn`」。
4. **桌面端亮/暗主题与视口实渲染验证**：
   - 对照 Popover 分段切换、胶囊 4 态、主对话零漏检噪音、红线审批卡片与自主 `write` 启动确认卡做浏览器截图核验。
