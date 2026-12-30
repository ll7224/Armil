---
id: cockpit-steward
title: 管家 · 跨项目概览、对话、直派、决定、托管、依据、返工、代验与长期托管
status: active
group: cockpit
summary: 跨项目意图整理、直派托管、决定审批、黑盒验收、成果审阅、共享背景、安静护航与 ST-13～16 学习/纠偏/容量/长期托管
keywords: [steward, cockpit, 管家, 待读, 待决定, 待核验, 授权, 领结, 直派, 托管, 约定, 收回, 决定, 权限审批, 合并询问, 受信检查, 验收依据, 成果版本, 定向返工, 止损, 续办占位, 自主验收, 代验, 成果保全, 历史学习, 防复活, 一次纠偏, 容量调度, 长期托管]
owns:
  - src/task-center/steward/*
  - desktop/src/ui/steward/*
  - desktop/src/ui/decision-state.ts
  - scripts/cockpit/steward-node-test.cjs
touches:
  - file: src/task-center/http.ts
    anchors: [/api/v1/steward/, /api/v1/companion/results, openCompanionResultPage, handleStewardRoute, isStewardLocal, userFirst, stewardChange, stewardDispatch, stewardDecisions, stewardRework, stewardAccept, stewardMemory, stewardResults, stewardAttention, stewardLearning, stewardDirectives, stewardCapacity, stewardCharters, companionResults, toollessTextRunner]
  - file: src/task-center/push-relay.ts
    anchors: [extractCockpitPushCandidate, setStewardAttentionHooks, flushDeferred]
  - file: src/task-center/session-accept.ts
    anchors: [executeSessionAccept, SessionAcceptError]
  - file: src/task-center/intake-queue.ts
    anchors: [installStewardDispatchGuard, dispatchPass, cancelItem, withExecutionSlot, acquireContinuationSlot, activateContinuationSlot, releaseContinuationSlot]
  - file: src/task-center/main.ts
    anchors: [protectStewardPush, listEligibleAgents, hasContinuationSlot]
  - file: src/task-center/scheduler.ts
    anchors: [allowedAgentIds]
  - file: src/task-center/outbound-webhooks.ts
    anchors: [isAllowed, deliverToRow]
  - file: src/task-center/agy-live.ts
    anchors: [hasAgyAllowOnceOption, agyApprovalLine]
  - file: src/task-center/api-contract.ts
    anchors: [stewardDispatch, stewardDecisions, stewardRework, stewardAccept, stewardMemory, stewardResults, stewardAttention, stewardLearning, stewardDirectives, stewardCapacity, stewardCharters, companionResults]
  - file: src/task-center/device-route-policy.ts
    anchors: [/api/v1/companion/results, isCompanionProjectAllowed]
  - file: src/task-center/db.ts
    anchors: [steward_settings, steward_access, steward_mandates, steward_messages, steward_epoch_invalidates, steward_checks, steward_requirements, steward_evidence, steward_evidence_refs, steward_dispatch_access, steward_dispatches, steward_settled_answers, steward_decision_deliveries, steward_continuation_slots, steward_reworks, steward_rework_status, steward_accept_access, steward_acceptances, steward_memories, steward_memory_tombstones, steward_results, steward_result_feedback, steward_attention_cursor, steward_attention_seen, steward_learning_config, steward_learning_items, steward_learning_tombstones, steward_directives, steward_directive_targets, steward_capacity_policy, steward_capacity_queue, steward_charters, steward_charter_events, steward_companion_grants, steward_companion_decisions]
  - file: src/task-center/project-registry.ts
    anchors: [revokeRead, inTransaction]
  - file: src/task-center/store.ts
    anchors: [recordStewardSettingsUpdated, recordStewardChanged, listSessionWorkItemsPaged, listPrimaryStageTasksByWorkItemIds, stopTracking, acceptParkedSession, hasHumanAcceptanceIntervention]
  - file: src/task-center/session-followup-queue.ts
    anchors: [beforeManualChange, submitInputLocked, steerItem, resumeQueue]
  - file: src/task-center/local-executor.ts
    anchors: [sessionSnapshotForRuntime, subscribeAnySession, isSessionLeaving, hasExternalProcessForStage, registerLruExemption, captureStewardTreeAsync, pendingApprovalDetails, findInputByDeliveryKeyForAttempt, assertBeforeWrite, acceptedRecordMeta, hasRetireRequest, setStewardMemoryHook]
  - file: src/task-center/delegation-coordinator.ts
    anchors: [buildCollaborationSummariesBatch, assessDeliveryWithSnapshot]
  - file: src/task-center/delegation-safety.ts
    anchors: [isSensitiveCredentialPath]
  - file: desktop/src/notifications.ts
    anchors: [cockpitNotificationCandidate, CockpitNotificationTracker]
  - file: desktop/src/ui/cockpit.ts
    anchors: [syncSteward, setActiveView, focusTask, syncResponsiveNavCollapse, decisionState, steward-charter]
  - file: desktop/src/api.ts
    anchors: [stewardOverview, updateStewardSettings, postStewardMessage, bindSteward, controlSteward, stewardEvidence, verifyStewardMandate, dispatchSteward, stewardDecisions, actStewardDecision, answerStewardDecisionBatch, stewardRework, triggerStewardRework, stewardAcceptances, acceptStewardMandate, stewardMemories, stewardResults, stewardAttention, stewardLearning, stewardDirectives, stewardCapacity, stewardCharters, stewardCompanionGrants, companionResults]
tests:
  - tests/steward-companion.test.mjs
  - tests/steward-learning.test.mjs
  - tests/steward-directives.test.mjs
  - tests/steward-capacity.test.mjs
  - tests/steward-charters.test.mjs
  - tests/steward-v1-e2e.test.mjs
  - tests/steward-attention.test.mjs
  - tests/steward-recovery.test.mjs
  - tests/steward-results.test.mjs
  - tests/desktop-steward-results-dom.test.mjs
  - tests/steward-memory.test.mjs
  - tests/steward-acceptance.test.mjs
  - tests/steward-rework.test.mjs
  - tests/steward-decisions.test.mjs
  - tests/steward-dispatch.test.mjs
  - tests/steward-settings.test.mjs
  - tests/steward-intent.test.mjs
  - tests/steward-control.test.mjs
  - tests/steward-evidence.test.mjs
  - tests/cockpit-followup-queue.test.mjs
  - tests/steward-overview.test.mjs
  - tests/desktop-steward-dom.test.mjs
probes:
  - scripts/probes/cockpit/steward-phase2.mjs
  - scripts/probes/cockpit/steward-v1-responsive.mjs
  - scripts/probes/cockpit/steward-attention.mjs
  - scripts/probes/cockpit/steward-results.mjs
  - scripts/probes/cockpit/steward-memory.mjs
  - scripts/probes/cockpit/steward-acceptance.mjs
  - scripts/probes/cockpit/steward-rework.mjs
  - scripts/probes/cockpit/steward-decisions.mjs
  - scripts/probes/cockpit/steward-dispatch.mjs
  - scripts/probes/cockpit/steward.mjs
  - scripts/probes/cockpit/steward-text.mjs
  - scripts/probes/cockpit/steward-evidence.mjs
specs:
  - docs/acceptance/2026-12-30-steward-phase2.md
  - docs/acceptance/2026-12-30-steward-v1-final.md
  - docs/acceptance/2026-12-30-steward-attention.md
  - docs/acceptance/2026-12-30-steward-results.md
  - docs/acceptance/2026-12-30-steward-memory.md
  - docs/acceptance/2026-12-30-steward-acceptance.md
  - docs/acceptance/2026-12-30-steward-rework.md
  - docs/acceptance/2026-12-30-steward-decisions.md
  - docs/acceptance/2026-12-29-steward-dispatch.md
  - docs/superpowers/specs/2026-12-27-cockpit-steward-design.md
  - docs/plans/2026-12-27-cockpit-steward-slices.md
  - docs/acceptance/2026-12-27-cockpit-steward.md
  - docs/acceptance/2026-12-28-steward-dialogue.md
  - docs/acceptance/2026-12-28-steward-evidence.md
---

# 管家 · 跨项目概览、对话、直派、决定、托管、依据、返工、代验与长期托管

## 1. 功能边界

ST-01～12 首版闭环（概览/对话/托管/直派/决定/受信检查/返工/代验/成果审阅/共享背景/安静护航）；ST-13～16 增强（可追溯历史学习、项目级一次纠偏、判断容量调度、有边界长期托管）。

## 2. 架构不变量与防漂移红线

- 回环+管理员门禁，设备/远端 403 且 SSE 零泄漏；旧核心按能力位降级。
- SQLite v77～78 留上游；v79～88 首版；v89～93 ST-13～17 学习/纠偏/容量/长期托管/跨端授权与单次消费。分代撤权不复活；自动动作均用 `actor:'steward'`、不写 `interventions`。
- 暂停/收回不等锁；`UserPriority` 排除 `acceptedAt`；返工≤2 次且同失败止损；成果反馈用 `owner_kind:'result_feedback'`；代验需黑盒 `verified`、零主观项/纠偏拦截且保全 ≤48 KiB。
- ST-09 服务端实算回归/`O_NOFOLLOW`；ST-10 首轮 `local_admin` nonce 围栏与墓碑；ST-11 `attention-key.ts` 分通道去重与降级。
- ST-13 学习与 Dream 独立、断点游标、召回禁授权、墓碑防复活；ST-14 纠偏仅限托管项目、联动派发/代验、单目标隔离、人接手标 `skipped_human_owned`。
- ST-15 同风格 1 样例、无关并行、手工优先、未知额度保守；ST-16 显式长期托管、静默零耗、一层直派（负责人会话=0）、不接手手开会话、过期/撤权不复燃。
- ST-17 受限 `/api/v1/companion/results*` 按设备对象级授权与脱敏（无路径/本地文件），`/steward/*` 恒 403；SSE/深链受限；跨端单次消费防重放（旧版/已处理 409）。

## 3. 端到端代码导航

- 核心：`src/task-center/steward/{routes,contract,settings,classify,overview,intent,messages,reasoner,mandates,control-fence,dispatch,decisions,checks,verify-runner,evidence,rework,acceptance,memory,results,attention-key,attention,learning,directives,capacity,charters,companion}.ts` · [session-accept.ts](../../../src/task-center/session-accept.ts) · [steward-node-test.cjs](../../../scripts/cockpit/steward-node-test.cjs)。
- 桌面：`desktop/src/ui/steward/{controller,desk,decisions,evidence,memory,results,governance,scope,view,marks,steward.css,motion.css}` · [decision-state.ts](../../../desktop/src/ui/decision-state.ts)。

## 4. 运行时如何到达

本机桌面 → 管家 → 托管范围 / 验收依据抽屉 / 主区「增强与长期托管」；侧栏项目菜单「长期托管…」直达职责页签。

## 5. 如何驱动与验证

`pnpm exec tsx --test tests/steward-*.test.mjs tests/desktop-steward-dom.test.mjs` 与 `steward-phase2.mjs` 等 Chromium 探针。

## 6. 活坑记录

- `acceptParkedSession` 在 `stopTracking` 前同事务将 `pending` 升 `completed`；`follow()`/`inspectInterrupted()` 对已写 `acceptedAt` 补 `inbox.close()`。
- `StewardReader` 逐批清缓存；`reconcileRuntime` 跳过 `inFlightActionKeys`；已结案回查走 `/steward/acceptances`。
