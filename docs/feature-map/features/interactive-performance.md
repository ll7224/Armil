---
id: interactive-performance
title: 安装版首屏、历史回放与静默流恢复
status: active
group: cockpit
summary: 缩短本地可交互时间，避免把连接存活误判成会话进展
keywords: [performance, startup, sidebar, replay, latency, sse, cache]
owns:
  - src/task-center/interactive-performance.ts
  - src/task-center/interactive-index.ts
  - src/task-center/interactive-index-worker.ts
  - src/task-center/acp-preload.ts
  - src/task-center/session-segments.ts
  - src/task-center/sidebar-projects.ts
  - src/task-center/openapi-asset.ts
  - desktop/src/session-progress.ts
  - desktop/src/session-history.ts
touches:
  - file: src/task-center/http.ts
    anchors: [cockpitSessionSingleMatch, sessionFrames.progress, withStageInputLock, sidebarProjectViews]
  - file: src/task-center/local-executor.ts
    anchors: [replayAttempt, preloadSession, prepareSealedReplay, sessionProgressVersion, previewRoutingTree]
  - file: desktop/src/ui/cockpit.ts
    anchors: [loadSessionDetail, data-local-recheck, needsSnapshotStageId, pendingInputElement, canAppendLocalEcho, loadOlderRounds]
  - file: src/task-center/main.ts
    anchors: [InteractiveIndex, retention.stop]
tests:
  - tests/installed-performance.test.mjs
  - tests/desktop-session-performance.test.mjs
  - tests/desktop-cockpit-history-dom.test.mjs
  - tests/desktop-cockpit-session-sync-dom.test.mjs
  - tests/desktop-delegation-ui.test.mjs
  - tests/desktop-composer-ime-enter-dom.test.mjs
  - tests/cockpit-session-stream.test.mjs
  - tests/cockpit-session-replay-perf.test.mjs
  - tests/cockpit-account-usage-incremental.test.mjs
  - tests/cockpit-collaboration-v3.test.mjs
  - tests/cockpit-worktrees.test.mjs
  - tests/steward-directives.test.mjs
  - tests/desktop-steward-dom.test.mjs
probes:
  - docs/diagnostics/2026-12-30-installed-performance/core.mjs
  - docs/diagnostics/2026-12-30-installed-performance/boot.mjs
  - docs/diagnostics/2026-12-30-installed-performance/routing.mjs
  - docs/diagnostics/2026-12-30-installed-performance/run-browser.sh
  - docs/diagnostics/2026-12-30-installed-performance/history.mjs
  - docs/diagnostics/2026-12-30-installed-performance/history-fixture.mjs
  - docs/diagnostics/2026-12-30-installed-performance/archive.mjs
  - docs/diagnostics/2026-12-30-installed-performance/archive-page.mjs
  - docs/diagnostics/2026-12-30-installed-performance/journey.mjs
  - docs/diagnostics/2026-12-30-installed-performance/journey-timeline.mjs
  - docs/diagnostics/2026-12-30-installed-performance/compare.sh
  - docs/diagnostics/2026-12-30-installed-performance/report.mjs
specs:
  - docs/diagnostics/2026-12-30-installed-performance/README.md
  - docs/diagnostics/2026-12-30-installed-performance/RESULTS.md
---

# 安装版交互性能

## 1. 功能边界

优化「连接核心 → 打开会话 → 发送 → 看到进展」。时间线以用户看到的有效输出为准，模型等待单列。会话业务语义见 [cockpit-sessions](./cockpit-sessions.md)，核心身份与升级见 [core-runtime-storage-and-ops](./core-runtime-storage-and-ops.md)。

## 2. 架构不变量与防漂移红线

- SQLite 和原始日志、输入、回执仍是事实来源。派生段含会话内容，目录 0700、文件 0600，全局 128 MiB / 512 件；损坏、不可读或版本变化重新回放。引擎解析语义变更递增 `FORMAT`。
- 新建链不能复用入箱前预览。输入锁、权限上限、幂等索引、交付复核和工作树清理保持独立核验。侧栏的 Git 与用量不可作为执行依据。
- 详情读取不能发消息、打断或重试模型。心跳、202、管道回执都不是运行证据。先核对身份/代次、尝试、实际进展和版本，再隔离旧流并等待新快照，不能在旧基线上接新补丁。
- 历史窗口保留本次请求的一页（最多 10 轮）和至多约 4 MiB 邻接内容，与实时末页分开。中间未展示的轮次要有范围和补读按钮。切走取消在途请求，LRU 只留末页。

## 3. 端到端代码导航

- 构建：`scripts/ops/build-openapi.mjs` 和 `bundle-sidecar-core.mjs` → `openapi-asset.ts`。预制压缩合约失效时在启动阶段生成。
- 首屏：`sidebar-projects.ts` 异步 Git 盘点；首次超时用 `projectInfoPending` 区分未知与非 Git，刷新时用 `projectInfoAsOf` 标明旧值时间。`interactive-index.ts` 串行调度 `interactive-index-worker.ts` 只读扫描，主线程核账本代次后发布；只在内存有新账本时走主线程。引用维护在 `retention.ts` 枚举，提交时重读生命周期和旧对象 ID。
- 历史：`session-segments.ts` 验证封存版本，`LocalStageExecutor.replayAttempt` 共享前后台解析器。选中项对账、流首帧与详情共读，缺段的封存链逐次让出事件循环。大 ACP 日志用 `acp-preload.ts` 分片，普通文件保留半行，封存 gzip 解码成功才提交末行。出帧前重验文件和回执并重建当前投影。
- 提交：空闲会话首条纯文本追问可用 `canAppendLocalEcho` 原位加气泡，下一帧合并刷新。`SlashController.resolveCatalog` 只为真候选等目录，原生命令保留动作锁；`prepareRouting` 单阶段复用，`onParentPromptQueued` 独立采集入箱后基线。仅当 Git 重新确认无改动、无属性转换且 HEAD 树一致时用当前 HEAD，否则重建独立索引。
- 恢复：`SessionReads` 合并同代正文；`SessionProgressWatch` 核对前台会话，`SessionFrameIndex` 比较帧与来源，`SessionSyncTracker.canAdoptProgress` 门控接管。

## 4. 运行时如何到达

在安装版打开长会话，发普通消息或含技能的消息。首次无正文且加载超时可点「重试」，提交中可「重新核对」。支持的核心声明 `sessionProgress` 并提供鉴权的 `GET /api/v1/cockpit/sessions/:stageId?view=progress`。旧核心按退避读详情。编译版启用后台线程，开发态保留同步入口。

## 5. 如何驱动与验证

`pnpm build`、`pnpm desktop:build`、`pnpm test`、`pnpm map:check`。在仓库根目录按[候选包验收](../../diagnostics/2026-12-30-installed-performance/RESULTS.md)运行 `compare.sh`、`boot.mjs --pair`、`history.mjs`、`routing.mjs --long --candidate` 和 `sh run-browser.sh candidate`。更换宿主、切换亮暗及 600px 窄窗复查可见内容、草稿和输入去重。

## 6. 活坑记录

- **管家与人工输入交错** → 纠偏可能排在路由预览后；取锁和入箱前均复核控制权及纠偏版本。证据回跳用同一历史读取器直接取目标页，不能循环加载中间页或拼回已淘汰的正文。
- **流未断但只显示终态** → 不把心跳计为输出。即使帧序号不变，回执或日志也可独立变更，按来源版本读一次正文（`desktop-session-performance.test.mjs`）。
- **历史卡在同一页** → 不能先淘汰新请求的旧页再合并原窗口。`session-history.ts` 只淘汰远邻；旧核心的无版本历史与新快照重叠时最多补读一次，末轮补丁不挡翻页。用 `archive.mjs --read-all --scroll` 检查前后双向可达。
- **慢请求反复被取消或永远不给重试** → 同项、同尝试、同代核心的摘要轮询不重置读取。采信完整正文则取消并行详情，隔离迟到错误。约 2 秒显示重试但继续接收响应；6.5 秒仍无结果才结束本次本机读取。手动重试不复用已放弃的请求，见 `run-browser.sh delayed`。
- **旧核心不支持流** → 202 后的全量刷新若还没有正文，不能顺手取消输入核对；用 `run-browser.sh switch` 验证切走再切回。已完成会话直接读详情，不能扣除没用过的首帧等待预算（`sealed`）。
- **长会话每次发送都重解析** → 早于首条投递偏移的欢迎语不能污染后来输入；迟到 ID 或更正偏移仍须重判（`installed-performance.test.mjs`）。
- **需要局部回退** → 核心启动环境 `ARMIL_PERF_DISABLE` 以逗号分隔 `replay,collaboration,progress,sidebar,startup`，分别停用派生段、异步协作预览、激活流主动接管、异步侧栏和预制合约。已有活动会话按正常停机流程交接，不清用户历史、不重发输入。
