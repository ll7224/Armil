# 2026-12-30 管家增强与长期经营（ST-13 ~ ST-17）验收记录

## 1. 交付范围

- **数据库只追加迁移（SQLite v88 ~ v92）**（`src/task-center/db.ts`）：
  - **v88（ST-13）**：`steward_learning_config`、`steward_learning_usage`、`steward_learning_cursors`、`steward_learning_sources`、`steward_learning_items`、`steward_learning_tombstones`（与协作 Dream Mode 独立控制，仅存哈希指纹防复活）。
  - **v89（ST-14）**：`steward_directives`、`steward_directive_targets`（项目级纠偏与逐目标生效/跳过/人工接手/需人工处理台账）。
  - **v90（ST-15）**：`steward_capacity_policy`、`steward_capacity_queue`（判断容量策略、先行样例、手工会话让行与未知额度保守限流队列）。
  - **v91（ST-16）**：`steward_charters`、`steward_charter_events`、`steward_charter_suggestions`（项目级显式长期托管职责、事件去重审计与复用/越界建议）。
  - **v92（ST-17）**：`steward_companion_grants`、`steward_companion_decisions`（按设备显式对象级跨端授权与 `(result_id, artifact_version)` 单次消费防重放唯一索引）。
- **核心领域模块与接线**（`src/task-center/steward/{learning,directives,capacity,charters,dispatch,acceptance,settings,contract,routes}.ts`、`src/task-center/{http,store,api-contract}.ts`）：
  - **ST-13**：增量游标扫描（支持断电/异常从上次游标续扫）、来源版本与冲突演进、召回返回 `canAuthorizeDispatch: false` 与来源引用、纠正/撤回/遗忘/撤权立清派生缓存并落墓碑防复活。
  - **ST-14**：项目级纠偏实时联动 ST-04 派发（`reserve`/`guard`/`cancelBlockedDispatch`）与 ST-08 自主验收（`directive_blocked`），单目标失联不阻其余、人先接手标 `skipped_human_owned`、同 `requestId` 幂等重放不重复发、旧版防倒退。
  - **ST-15**：同未确认风格组仅放行 1 项先行样例（`admitted_pilot`），其余 `deferred_sample` 且无关 `auto_verifiable` 并行；相似但范围不同绝不错误合并；手工会话优先；未知额度 `quotaAssumedUnlimited: false`；提供与无节制基线的对比模拟。
  - **ST-16**：仅显式开启（普通目标完成绝不自动升级）；静默心跳 `noop` 且 `modelCalls: 0`；授权内回归经 ST-04 `reserveFromCharter` 一层直派（项目负责人会话恒为 0）；重复建设给复用建议、越界机会只建议、永不接手用户手开会话；过期/撤权/超预算后重启不复燃。
  - **ST-17（后端契约与桌面联动）**：独立受限端点 `/api/v1/companion/results*`、`GET /open/companion/result/:id` 与脱敏 `companion.result.updated` SSE 正向投影；`/api/v1/steward/*` 管理面恒对设备返回 403；按设备对象级授权并脱敏所有本机路径与本地文件；任一端（手机 / 远端桌面 / 本机管理员）处理后其余端立即失效（409），过期版本不可重放，设备吊销即清授权。
  - **权限与隔离**：`/api/v1/steward/{learning,directives,capacity,charters,companion/grants}*` 严格限本机回环管理员，设备令牌统一 403，撤权/停用原子清理。
- **桌面端**（`desktop/src/ui/steward/{governance,controller,view,steward.css}`、`desktop/src/{api,types,ui/cockpit}.ts`）：
  - 主区折叠「增强与长期托管」五页签（历史学习 / 项目纠偏 / 容量调度 / 长期托管 / 跨端成果），遵循 `desktop/DESIGN.md` 中性基底与 4px 栅格，敏感动作采用两步内联确认（零 `window.confirm`）。
  - 侧栏项目菜单新增「长期托管…」直达对应项目职责页签；旧核心缺少对应能力位时自动隐藏且零请求新接口。

## 2. 实测与回归验证

| 验证项 | 命令 / 工具 | 结果 |
|---|---|---|
| 核心与桌面构建 | `pnpm build && pnpm --filter agent-os-desktop build` | 通过 |
| Feature Map 防漂移 | `pnpm map:check` | 通过 |
| ST-13 ~ ST-17 核心与跨端契约测试 | `pnpm exec tsx --test tests/steward-learning.test.mjs tests/steward-directives.test.mjs tests/steward-capacity.test.mjs tests/steward-charters.test.mjs tests/steward-companion.test.mjs` | **7/7 通过** |
| 全量管家 + 桌面 DOM + 订阅推理 + 移动端/多主机/值守队列/地图联测 | `pnpm exec tsx --test tests/steward-*.test.mjs tests/desktop-steward-*.test.mjs tests/toolless-subscription-routes.test.mjs tests/mobile-companion-core.test.mjs tests/multi-host-core.test.mjs tests/unattended-intake-queue.test.mjs tests/feature-map.test.mjs` | **全绿通过（零失败）** |
| Dream 独立性、跟进队列、桌面驾驶舱与多主机联测 | `tests/cockpit-collab-v5-brain-store-and-dream.test.mjs`、`tests/cockpit-followup-queue.test.mjs`、`tests/desktop-cockpit-dom.test.mjs`、`tests/desktop-multi-host.test.mjs` | **27/27 通过** |
| 真实 Playwright Chromium 验收 | `scripts/probes/cockpit/steward-phase2.mjs` | **PASS**（1280px 亮/暗、600px 窄窗暗色、项目菜单「长期托管…」直达、四页签交互、零控制台报错、零水平溢出） |

## 3. 截图证据

- [长期托管 1280px 亮色（项目菜单直达）](./2026-12-30-steward-phase2/charters-light.png)
- [历史学习召回 1280px 亮色](./2026-12-30-steward-phase2/learning-light.png)
- [判断容量调度 1280px 亮色](./2026-12-30-steward-phase2/capacity-light.png)
- [项目级一次纠偏 1280px 暗色](./2026-12-30-steward-phase2/directives-dark.png)
- [长期托管 600px 窄窗暗色](./2026-12-30-steward-phase2/charters-narrow-dark.png)
- [跨端成果授权 1280px 亮色（ST-17）](./2026-12-30-steward-phase2/companion-light.png)

## 4. 未验证边界（诚实标注）

- **ST-17 伴侣端真机联调**：本仓仅交付受限后端契约（`/api/v1/companion/results*`、SSE 正向投影、受限深链、对象级范围与跨端单次消费防重放）、桌面联动与自动化契约测试，故仅标注为**后端契约与桌面联动完成**；独立伴侣端仓库页面的实机联调待伴侣端接入后补齐。

- **真实脱敏项目样本人工评估（ST-13 第 3 项）**：跨会话召回是否显著减少用户重复交代背景需由用户在真实项目开启后主观评估，未用模型自评替代。
- **真实项目长期跨日样本（ST-16 第 3 项）**：跨日回放指标已通过合成确定性夹具验证（有效主动 5、无意义忙活 0、关键遗漏 0、额外重复派发 0、模型空转 0、项目负责人会话 0），实际用户日常项目样本待真实开启后持续收集。
- **macOS WKWebView 与实机打包**：浏览器验收基于本机 Playwright Chromium + 真实核心 HTTP/SSE，未在本轮执行 Tauri 安装包实机验图。
