# 驾驶舱自主协作 v4：全流程弹性闭环设计（支柱 2）

> 日期：2026-12-21  
> 状态：实施中（基于 v3 过程/交付正交架构增量扩展，严格向后兼容 `version: 3` 与 `/api/v1/*`）

## 1. 背景与目标

v3 自主协作解决了「单轮实现后的交付复核与故障接力」，但日常复杂任务仍需人工分段推动「分析拆解 → 方案评审 → 分步落地 → 独立验收」。面向 24 小时可无人值守、可随时人工介入的驾驶舱体验，v4 将自主协作升级为**全流程弹性闭环**，同时严格保留轻量日常模式：

1. **模式正交与渐进开启**：默认保持现有轻量模式（`lifecycleMode: 'standard'`）；用户可按需一键切换至「全流程闭环（`lifecycleMode: 'full_cycle'`）」，支持 `仅本轮`（`turn`）或 `持续生效`（`session`），并可保存为全局/项目默认（供后续外部任务队列默认继承）。
2. **三段式状态机**：
   - **Phase 1：分析与方案论证（`analyze` → `awaiting_plan_approval`）**  
     主 Agent 读仓拆解子任务，在可用异构引擎 > 1 时先发起至少一次只读跨引擎方案质疑（`intent: '方案质疑'`），再通过 File-Box CLI/MCP 提交结构化方案与风险评估（`plan`）。核心执行机械风险门控：低/中风险且无待决问题且无阻塞质疑时**自动放行**进入执行；高风险、命中高风险触发器、存在未决问题、存在未解决阻塞质疑或策略为 `always_ask` 时**暂停并通知人类**（桌面「等我」+ macOS 通知 + iOS Push Relay）。
   - **Phase 2：执行落地（`execute`）**  
     单 Worktree 主 Agent 串行把控全局，通过 `plan_step` 实时推进结构化子任务状态（`pending | in_progress | done | blocked`）；按需并行派发只读侦查/阶段复核。可选开启 `allowPlanWriteDelegation` 对已批方案内指定子任务免除逐次启动弹窗，但 `delegation-safety.ts` 的破坏性/越界/凭据三大红线永不降级。
   - **Phase 3：独立验收与交付（`verify` → `delivered`）**  
     全部子任务完成后自动转入 `verify`；主 Agent 跑验证命令、满足 v3 独立复核与回执要求后提交 `deliver` 结构化交付报告。交付边界严格停在本机已验证 Worktree（`ready_for_review`）或可选整理到本机独立分支 `armil/<slug>`（`commit_branch`），**绝不在核心内执行 `git push` 或远端 MR/PR 操作**。

## 2. 数据契约与存储

### 2.1 策略增量字段（向后兼容 `SessionCollaborationPolicy`）

- `lifecycleMode?: 'standard' | 'full_cycle'`（默认 `'standard'`）
- `lifecycleScope?: 'turn' | 'session'`（`full_cycle` 下生效，默认 `'turn'`；写入 `collaboration_defaults` 时仅保留 `session` 长期默认）
- `planApprovalPolicy?: 'auto_unless_high_risk' | 'always_ask'`（默认 `'auto_unless_high_risk'`）
- `planChallengeRequired?: boolean`（默认 `true`，仅单一引擎可用时优雅降级为 `skipped_single_engine`）
- `highRiskTriggers?: HighRiskTrigger[]`（默认 `['db_migration', 'breaking_api', 'auth_security', 'destructive_change', 'wide_refactor']`）
- `deliveryAction?: 'ready_for_review' | 'commit_branch'`（默认 `'ready_for_review'`）
- `allowPlanWriteDelegation?: boolean`（默认 `false`）

### 2.2 SQLite 持久化（迁移 v73，严格只追加）

新增独立表 `session_collaboration_lifecycles`（按 `chain_id` 主键外键级联删除）：
- `chain_id TEXT PRIMARY KEY REFERENCES session_collaboration_chains(chain_id) ON DELETE CASCADE`
- `parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE`
- `phase TEXT NOT NULL CHECK (phase IN ('analyze', 'awaiting_plan_approval', 'execute', 'verify', 'delivered'))`
- `plan_json TEXT`
- `delivery_json TEXT`
- `updated_at TEXT NOT NULL`

## 3. 零网络 File-Box CLI & stdio MCP 协议扩展

保持单会话主控、嵌套深度机械 = 1（子会话不注入环境变量与 MCP）：
- `plan` / `yanshi-collab plan` / `collab_plan`：提交或修订结构化方案与风险评估，核心校验跨引擎方案质疑并运行风险门控。
- `plan_step` / `yanshi-collab plan-step` / `collab_plan_step`：推进方案子任务状态，全量完成后自动切换至 `verify`。
- `deliver` / `yanshi-collab deliver` / `collab_deliver`：校验子任务完整性、测试结果与 v3 交付复核证据后落盘结构化交付报告，可选在本地分支提交（绝不 `git push`）。

## 4. HTTP 接口与设备权限策略

- 新增 `POST /api/v1/stages/:stageId/collaboration/plan-decision`：支持 `approve` / `request_changes` / `reject`、问题逐项作答与备注。批准/要求修改后自动唤醒父会话注入人类决策。
- `device-route-policy.ts` 向 `mobile_cockpit` 与 `remote_desktop` 放行 `plan-decision`，iOS 伴侣端与远端桌面均可随时审批。
- `SessionCollaborationState` 增量透出可选字段 `lifecycle?: CollaborationLifecycleState`，旧客户端安全忽略。
- `/api/v1/health` 能力声明增量增加 `collaborationV4: true`。

## 5. 桌面端 UI 约束（严守 `desktop/DESIGN.md`）

- 不新增第四栏：复用现有会话输入框上方状态条（紧凑 3 步进度条 + 内联方案审批卡片）与右侧工作台「协作链路」抽屉（顶部展示方案子任务、质疑结论与交付报告）。
- 90% 中性灰 + 10% 单一强调色、4px 栅格、Geist 字体、无大框套小框、无 `window.confirm/alert/prompt`。
