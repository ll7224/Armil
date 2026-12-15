---
id: deprecated-factory-and-coordination
title: "[Deprecated] 工厂自动化流水线、容器 Worker 与总协调大厅"
status: deprecated
group: deprecated
summary: 待移除的历史包袱（工厂容器流水线、门禁、远端机、双代理、总协调与大厅）；日常驾驶舱开发请勿阅读或新增依赖
keywords: [deprecated, factory, docker, worker, remote, proxy, gate, merge, release, coordination, lobby, policy, intake, gitlab]
owns:
  - src/task-center/activity.ts
  - src/task-center/agents.ts
  - src/task-center/ci-check.ts
  - src/task-center/classifier.ts
  - src/task-center/code-host.ts
  - src/task-center/connection-diagnostics.ts
  - src/task-center/coordination.ts
  - src/task-center/coordination-contract.ts
  - src/task-center/delivery.ts
  - src/task-center/delivery-checks.ts
  - src/task-center/discussion.ts
  - src/task-center/docker.ts
  - src/task-center/docker-executor.ts
  - src/task-center/egress-proxy.ts
  - src/task-center/gateway.ts
  - src/task-center/git-workspace.ts
  - src/task-center/gitlab-host.ts
  - src/task-center/gitlab-token-alerts.ts
  - src/task-center/intake.ts
  - src/task-center/legacy-mirror.ts
  - src/task-center/machines.ts
  - src/task-center/merge-gate.ts
  - src/task-center/model-proxy.ts
  - src/task-center/model-settlement.ts
  - src/task-center/model-usage.ts
  - src/task-center/policies.ts
  - src/task-center/product.ts
  - src/task-center/progress.ts
  - src/task-center/project-plans.ts
  - src/task-center/release-gate.ts
  - src/task-center/remote-executor.ts
  - src/task-center/repository-source.ts
  - src/task-center/usage-alerts.ts
  - src/task-center/usage-ledger.ts
  - src/task-center/work-item-control.ts
  - src/task-center/work-item-instruction.ts
  - src/task-center/work-item-relations.ts
  - src/task-center/worker-command.ts
  - src/task-center/worker-daemon.ts
  - src/task-center/worker-entry.ts
  - src/task-center/worker-git.ts
  - src/task-center/worker-image.ts
  - src/task-center/worker-main.ts
  - src/task-center/workflow-triggers.ts
  - desktop/src/agent-choice.ts
  - desktop/src/archive.ts
  - desktop/src/board.ts
  - desktop/src/connection-diagnostics.ts
  - desktop/src/coordination.ts
  - desktop/src/decisions.ts
  - desktop/src/discussion.ts
  - desktop/src/engines.ts
  - desktop/src/instructions.ts
  - desktop/src/lobby.ts
  - desktop/src/local-setup.ts
  - desktop/src/progress.ts
  - desktop/src/relations.ts
  - desktop/src/timeline.ts
  - desktop/src/ui/activity.ts
  - desktop/src/ui/app.ts
  - desktop/src/ui/coordination.ts
  - desktop/src/ui/detail.ts
  - desktop/src/ui/discussion.ts
  - desktop/src/ui/lobby.ts
  - desktop/src/ui/machines.ts
  - desktop/src/ui/progress-graph.ts
  - desktop/src/ui/project-plans.ts
  - desktop/src/ui/setup.ts
  - desktop/src/ui/usage.ts
  - scripts/ops/worker-image.ts
tests:
  - tests/docker-worker.test.mjs
  - tests/remote-worker.test.mjs
  - tests/coordination.test.mjs
  - tests/policies.test.mjs
  - tests/merge-gate.test.mjs
  - tests/release-gate.test.mjs
probes:
  - scripts/probes/pc07/run.sh
  - scripts/acceptance/preflight.ts
specs:
  - docs/superpowers/specs/2026-10-21-swarm-task-center-design.md
  - docs/superpowers/specs/2026-11-12-lobby-design.md
---

# [Deprecated] 工厂自动化流水线、容器 Worker 与总协调大厅

## 1. 隔离与冻结红线（Quarantine Rules）

- **日常开发跳过**：本切片对应**已计划移除的工厂模式、容器/远端 Worker、模型/出口双代理、门禁流水线与总协调大厅**。日常驾驶舱与平台底座开发**不需要阅读本域源码**。
- **冻结与单向棘轮**：禁止在本域新增功能特性；禁止任何 Active 切片代码新增对本域文件的 `import`（由 `tests/feature-map.test.mjs` 与 `docs/feature-map/quarantine-baseline.json` 机械拦截）。每消除一条存量耦合边，须同步从基线中删除以收紧棘轮。
- **仅做紧急止血**：移除前如涉及必须保留的共享行为，优先把公共小工具抽入 Active 域再解耦，不在本域扩建。

## 2. 资产范围与可整块删除清单

- **后端工厂模块**（44 个 `src/task-center/*.ts`）：Issue 收录与分类（`intake` / `classifier`）、产品与项目讨论（`product` / `discussion` / `project-plans`）、代码平台与门禁（`code-host` / `gitlab-*` / `repository-source` / `delivery*` / `ci-check` / `merge-gate` / `release-gate` / `workflow-triggers`）、容器与远端 Worker（`docker*` / `worker-*` / `remote-executor` / `machines` / `gateway` / `git-workspace` / `legacy-mirror`）、双代理与计量（`model-*` / `egress-proxy` / `usage-*` / `connection-diagnostics`）、总协调与审批规则（`coordination*` / `policies` / `progress` / `activity` / `work-item-{control,instruction,relations}` / `agents`）。
- **桌面工厂大厅与设置页**（25 个 `desktop/src/*.ts` 与 `desktop/src/ui/*.ts`）：以 `desktop/src/ui/app.ts` 为入口的大厅进度图、总管对话、任务详情、机器页、接入页、用量页。
- **镜像、验收与运维辅助**：`docker/worker/Dockerfile`、`docker/worker/agent-os-escalate`、`docker/worker/apparmor-codex`、`docker/worker/seccomp-codex.json`、`docker/worker/codex/`、`docker/worker/gemini/`、`scripts/ops/worker-image.ts`、`scripts/acceptance/`、`scripts/probes/pc07/`。
- **绝对不可误删的相邻 Active 资产**：
  1. `docker/worker/agent-os-relay`（归 `cockpit-sessions`）与 `docker/worker/local-snapshots.cjs`（归 `cockpit-projects-and-worktrees`）——移除 `docker/worker/` 前必须先迁出保留。
  2. `desktop/src/ui/usage-format.ts`（归 `cockpit-engines-and-accounts`）——多账号 5H/7D 额度展示复用，不可随 `desktop/src/ui/usage.ts` 删除。

## 3. 存量 Active → Deprecated 耦合接缝（拆卸前必解）

1. **4 处轻量纯工具抽取（优先解耦）**：
   - `src/task-center/{local-executor,delegation-runtime}.ts` → `docker-executor.ts`（仅用 `stageLogPath`）→ 迁出至 `session.ts` 或独立路径工具。
   - `src/task-center/delegation-coordinator.ts` → `work-item-control.ts`（仅用 `WorkItemControlError`）→ 迁出通用错误类至 `store.ts`。
   - `src/task-center/account-usage.ts` → `model-usage.ts`（仅用 `costMicros / microsToUsd / MICROS_PER_USD / NormalizedUsage`）→ 迁入 `account-usage.ts`。
   - `desktop/src/{ui/cockpit,api}.ts` → `desktop/src/timeline.ts`（`formatMobileActor` 与 `HistoryEvent`）、`desktop/src/api.ts` → `desktop/src/coordination.ts`、`desktop/src/live-board.ts` → `desktop/src/board.ts` → 独立或内联至驾驶舱。
2. **共享核心骨架装配点（正式删工厂时整体剥离）**：
   - 后端：`src/task-center/{main,http,api-contract,store,scheduler,executor,retention,setup}.ts` 对工厂服务、路由与存储的接线，以及 `scripts/ops/migrate.ts` 对 `legacy-mirror.ts` 的旧镜像迁移入口。
   - 前端：`desktop/src/main.ts` 对 `desktop/src/ui/app.ts` 的「工厂」入口切换与旧核心大厅回退。

## 4. 删除时同步清理清单

- **npm scripts**（`package.json`）：`worker`、`center:worker-image`、`acceptance:{preflight,fault,audit,interventions}`。
- **测试文件**：`tests/` 下工厂流水线、Docker/远端 Worker、门禁、代理、总协调、大厅桌面端相关测试（约 40+ 个，如 `docker-*`、`remote-worker`、`coordination*`、`policies`、`merge-gate`、`release-gate`、`ci-repair`、`delivery`、`escalation`、`model-proxy`、`gitlab-host`、`github-release`、`desktop-lobby` 等）。
- **文档与部署**：`docs/{remote-workers,personal-coordination,running-corrections,task-relations,approval-policies,blocked-task-controls,project-planning,model-pricing,agent-connections}.md` 与 `docs/acceptance/2026-10-*`、`2026-11-0*`。
- **历史踩坑备忘（仅在仍维护本域时参考）**：Docker 挂载先 `realpath`（macOS `/var → /private/var`）；Docker Desktop `inspect` 偶发误报须辅以 `image ls`；Codex 容器依赖自定义 seccomp / Linux AppArmor `agent-os-codex` / `execpolicy` 及 `-c otel.metrics_exporter="none"`；门禁失败须 `voidGate` 防微任务死循环；Linux docker0 代理隧道须从 `127.0.0.1` 出发避开 MASQUERADE。
