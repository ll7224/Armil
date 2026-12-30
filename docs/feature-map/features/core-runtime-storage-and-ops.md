---
id: core-runtime-storage-and-ops
title: 控制核心运行时、存储迁移、平滑重启与防漂移运维
status: active
group: platform
summary: 控制核心启动装配、SQLite 只追加迁移与单核心锁、配置覆盖、HTTP/SSE/OpenAPI 总线、运行时自省一键平滑重启、保留清理与部署运维
keywords: [core, runtime, sqlite, db, migration, lock, config, setup, http, sse, openapi, restart, health, retention, deploy, feature-map]
owns:
  - src/task-center/main.ts
  - src/task-center/db.ts
  - src/task-center/store.ts
  - src/task-center/agents.ts
  - src/task-center/scheduler.ts
  - src/task-center/executor.ts
  - src/task-center/templates.ts
  - src/task-center/config.ts
  - src/task-center/setup.ts
  - src/task-center/setup-overrides.ts
  - src/task-center/core-lock.ts
  - src/task-center/core-runtime.ts
  - src/task-center/process-identity.ts
  - src/task-center/stage-logs.ts
  - src/task-center/stage-control.ts
  - src/task-center/http.ts
  - src/task-center/api-contract.ts
  - src/task-center/retention.ts
  - src/task-center/token-cli.ts
  - src/task-center/system-proxy.ts
  - desktop/src/api.ts
  - desktop/src/sse.ts
  - desktop/src/live-board.ts
  - desktop/src/core-sync.ts
  - desktop/src/types.ts
  - scripts/ops/shared.ts
  - scripts/ops/backup.ts
  - scripts/ops/health.ts
  - scripts/ops/migrate.ts
  - scripts/ops/deploy-app.sh
  - scripts/ops/bundle-sidecar-core.mjs
  - scripts/ops/package-dmg.sh
  - scripts/ops/release.ts
  - scripts/ops/check-feature-map.ts
touches:
  - file: desktop/src-tauri/src/lib.rs
    anchors:
      - restart_local_launchd_core
tests:
  - tests/task-center.test.mjs
  - tests/core-runtime-restart.test.mjs
  - tests/core-startup-readiness.test.mjs
  - tests/desktop-core-sync-and-restart.test.mjs
  - tests/desktop-app-updater.test.mjs
  - tests/setup.test.mjs
  - tests/retention.test.mjs
  - tests/ops-backup.test.mjs
  - tests/sidecar-core-bootstrap.test.mjs
  - tests/system-proxy.test.mjs
  - tests/feature-map.test.mjs
probes:
  - docs/diagnostics/2026-12-30-installed-performance/boot.mjs
  - docs/diagnostics/2026-12-30-installed-performance/core.mjs
  - docs/diagnostics/2026-12-30-installed-performance/routing.mjs
  - docs/diagnostics/2026-12-30-installed-performance/run-browser.sh
specs:
  - docs/diagnostics/2026-12-30-installed-performance/README.md
  - docs/superpowers/specs/2026-12-09-core-version-sync-and-restart-design.md
  - docs/superpowers/specs/2026-12-15-feature-map-and-anti-drift-design.md
---

# 控制核心运行时、存储迁移、平滑重启与防漂移运维

## 1. 功能边界（What Exists & Non-goals）

- **当前提供**：
  - **控制核心常驻进程**（`pnpm start:center`）：加载配置与桌面覆盖、执行 SQLite 只追加迁移与备份、获取基于进程启动身份的单核心锁、启动调度器与 HTTP/SSE/OpenAPI 3.1 总线。
  - **运行时自省与一键平滑重启**：`GET /api/v1/health` 透出 `coreVersion / schemaVersion / buildCommit / pid / managedBy / codeUpdatePending / configRestartRequired`；`POST /api/v1/core/restart` 优雅退出由托管宿主（`launchd / systemd / docker / sidecar`）拉起新版本，桌面 `core-sync.ts` 驱动版本横幅、行内确认与旧核心降级重发。
  - **桌面端通讯客户端**：`desktop/src/api.ts`（`CoreClient` Bearer 请求）、`sse.ts`（fetch 读 SSE + `Last-Event-ID` 补发）、`live-board.ts`（断线退避重连）、`types.ts`（公共前端协议类型）。
  - **标准部署、自动发版、保留清理与防漂移校验**：`pnpm app:deploy` 本地签名部署、`pnpm release <patch|minor|major|X.Y.Z> [--push]` + `.github/workflows/release.yml` 自动构建发布 GitHub Release（`Armil-<ver>-arm64.dmg` + `Armil-darwin-arm64.zip` + `latest.json` + `SHA256SUMS`）、`center:{health,backup,migrate}`、`RetentionService` 分级清理与 `pnpm map:check` 架构防漂移检查。
- **明确不管（Non-goals）**：
  - 不再维护已移除的历史工厂容器流水线、GitHub/GitLab PR 门禁、双代理模型计费与旧飞书多 Bot 链路；`db.ts` 仅保留历史表迁移以兼容存量 SQLite 数据库无损升级。

## 2. 架构不变量与防漂移红线（Architecture Invariants）

1. **SQLite 唯一事实来源与只追加迁移**：禁止修改已发布历史 migration；打开高版本库必须拒绝（防降级损坏），升级迁移前必须检查旧核心锁并 `VACUUM INTO` 备份；状态变更与事件同事务写入。
2. **单核心锁按进程身份防误抢**：`core-lock.ts` 记录启动身份（Linux 开机 id + 启动时刻，macOS `ps` 启动时间），仅确认旧进程退出后接管，绝不因心跳过期误抢活进程。
3. **凭证与监听安全红线**：非本机监听必须配 TLS；`desktop-setup.json`（0600 原子写入）托管的 Key 绝不回显、绝不注入进程环境、`/api/v1/setup` 异常日志绝不打印请求体。
4. **重启控制面安全边界**：`POST /api/v1/core/restart` 限桌面管理员（移动端 `403 DESKTOP_ONLY`、`manual` 模式 `409 CORE_MANUAL_MANAGED`、有运行中会话未带 `force` 返回 `409 ACTIVE_SESSIONS_RUNNING`），优雅退出释放锁并保留 detached `relay.cjs`。
5. **共享 Hub 保持薄接线**：`http.ts` / `store.ts` / `api-contract.ts` / `main.ts` 仅作协议注册、事务存储与依赖装配，不得再向这四个文件塞入新的复杂业务编排。
6. **防漂移门禁常驻测试**：`tests/feature-map.test.mjs` 随 `pnpm test` 执行，守护零死链、受管源码 100% 归属、Hub 锚点、隔离棘轮与上下文体积上限。

## 3. 端到端代码导航（Code Map）

- **后端核心骨架（`src/task-center/`）**：
  - `main.ts`（进程生命周期装配）、`db.ts`（`LATEST_SCHEMA_VERSION` 与只追加迁移）、`store.ts`（`TaskStore` 事务与事件）、`core-lock.ts`、`scheduler.ts`、`executor.ts`、`templates.ts`。
  - `config.ts`、`setup.ts`、`setup-overrides.ts`、`system-proxy.ts`、`core-runtime.ts`、`token-cli.ts`、`retention.ts`。
  - `http.ts`（`/api/v1/health`、`/api/v1/core/restart`、`/api/v1/events`、`/api/v1/openapi.json` 及全局鉴权路由）、`api-contract.ts`（Zod/OpenAPI 3.1 契约）。
- **桌面通讯与版本同步（`desktop/src/`）**：
  - `api.ts`（`CoreClient`、`healthInfo`、`restartCore`、`cockpitSession`）、`sse.ts`、`live-board.ts`、`core-sync.ts`、`types.ts`；首次升级兜底调用 Tauri `restart_local_launchd_core`。
- **运维、发版与防漂移脚本（`scripts/ops/`）**：
  - `deploy-app.sh`、`package-dmg.sh`、`release.ts`、`bundle-sidecar-core.mjs`、`health.ts`、`backup.ts`、`migrate.ts`、`check-feature-map.ts`。

## 4. 运行时如何到达（How to Reach It）

- **启动核心**：`pnpm start:center`（默认监听 `127.0.0.1:7420`，读 `config/task-center.json` 或 `TASK_CENTER_CONFIG`；首次启动打印管理员令牌）。
- **版本感知与重启入口**：桌面顶栏核心版本落后或磁盘代码更新时自动弹出非阻断横幅；也可在顶栏核心菜单或设置页点击「重启核心」；发版直接运行 `pnpm app:deploy`。
- **关键观察点**：`curl http://127.0.0.1:7420/api/v1/health`（无需令牌）返回 `runtime.{coreVersion,schemaVersion,pid,managedBy,codeUpdatePending}`；`pnpm center:health` 报告核心健康与待处理摘要；`pnpm map:check` 输出全仓防漂移校验统计。

## 5. 如何驱动与验证（How to Drive & Verify）

- **性能**：[隔离复现](../../diagnostics/2026-12-30-installed-performance/RESULTS.md#复现) 覆盖启动、长会话、发送与静默流。
- **核心底座与重启单测**：
  ```bash
  npx tsx --test tests/task-center.test.mjs tests/core-runtime-restart.test.mjs tests/desktop-core-sync-and-restart.test.mjs tests/setup.test.mjs tests/retention.test.mjs tests/ops-backup.test.mjs tests/system-proxy.test.mjs
  ```
- **防漂移校验与类型编译**：
  ```bash
  pnpm map:check
  npx tsx --test tests/feature-map.test.mjs
  pnpm build
  ```
- **全量回归**：改动调度器、执行器接口或 `store.ts` / `http.ts` 共享底座后，必须跑完整 `pnpm test` 防止假执行器或跨模块连带失败。

## 6. 活坑记录（Gotchas）

- **核心在线仍加载慢** → 分测 ready、身份核验、侧栏与正文，用 `core.mjs --overlap` 查阻塞；见[交互性能](./interactive-performance.md)。
- **握手和 `/health` 随项目数变慢** → `setup.view()` 逐仓库同步调用 Git → 运行时自省只用 `setup.isRestartRequired()` 校验配置版本；设置页才构造展示数据（`tests/sidecar-core-bootstrap.test.mjs`）。
- **内置核心「就绪超时」且每次启动重演** → 就绪握手前做了随历史增长的工作，满 40 秒被宿主杀掉 → 一律放进 `startBackgroundWork`（whoami 200 后 0.5 秒开始，首轮巡检另延 30 秒）（`tests/core-startup-readiness.test.mjs`）。
- **增量编译残留** → `tsc` 不会删除已移除模块的 JS。Sidecar 只打包当前 `src` 产物；`pnpm desktop:bundle-core` 后跑 `tests/sidecar-core-bootstrap.test.mjs`。

- **调度器未 `start()` 却自动跑完阶段，或接口新增方法击穿测试假执行器** → 立即补位只在 `start()` 后（`timer` 已设）触发；新增执行器方法须同步补齐测试假执行器并跑完整 `tests/*.test.mjs`。
- **几个待验收会话就挡住新会话（一直「等待核心准备会话」）** → 执行器经 `onIdleChange` 上报空闲，调度器 `activeRuns` 不计入；来消息立即计回、可短暂超限。判定看 `isSessionIdle`，与能否休眠无关（`tests/cockpit-idle-park.test.mjs`）。
- **Node 测试运行器偶发整个文件卡死不输出** → 删临时目录跑在停进程/关服务前会报 `ENOTEMPTY`，跳过后续收尾 → 收尾集中在一个 `t.after` 内：先停进程、再关服务、最后带重试删目录，单项失败继续（查 `process.getActiveResourcesInfo()`）。
- **测试里 `listWorkItems` 同一毫秒创建的记录顺序抖动** → 时间戳相同时按随机 UUID 排序 → 测试按标题或 id 取对象，需稳定插入序时按 `rowid` 排序。
