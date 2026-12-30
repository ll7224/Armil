# 2026-12-30 管家 ST-09（让用户直接评价成果，只看这次改动）验收记录

## 1. 交付范围

- **数据库迁移 v86**（`src/task-center/db.ts`）：不可变版本化成果表 `steward_results`（按 `mandate_id + result_seq` 事务内唯一自增）、反馈与保留账本 `steward_result_feedback`、续办占位表幂等追加 `owner_kind` 列（彻底隔离 `rework` 与 `result_feedback` 槽位对账，绝不互相误杀），以及撤权/托管状态变更触发器。
- **核心成果审阅服务**（`src/task-center/steward/results.ts`、`contract.ts`、`routes.ts`、`http.ts`、`intake-queue.ts`、`rework.ts`、`acceptance.ts`、`settings.ts`）：
  - 服务端自行通过 `captureStewardTreeAsync` 采集实时成果树与预览引用 SHA-256 形成不可伪造的 `artifact_version`，强校验唯一 `anchorId` 与同作用域 `baseResultId`，确定性重算相对上一版与最近保留版（`last_kept`）的局部差异及范围外意外回归（涵盖标题/副文案/状态标签与全部属性字段，绝不因锚点级豁免吞掉保留属性回归）。
  - `POST /api/v1/steward/results/:id/feedback` 全程在 `withStageInputLock` 内串行，重采实时工作区树拦截旧版或未登记磁盘漂移（409 保草稿）；`action:'keep'` 仅锁定本版方向，绝不扩权、绝不解开主观项拦截、绝不写 `interventions`；`action:'revise'` 全量复检控制围栏与 `assertBeforeWrite`、仅回发目标单项目、不消耗自动返工额度且被 `acceptance.ts` 同步感知拦截。
  - 受控预览引用 `GET /api/v1/steward/results/:id/preview-refs/:refId` 走逐段 `lstatSync` 拦软链 + `O_NOFOLLOW` 单次读 + SHA-256 核验 + 核心/1420 端口拦截 + 脱敏，缺图或磁盘变更如实返回 `available: false`，绝不暴露本机绝对路径或以新文件冒充旧版。
  - 主输入框唯一活跃样例直投（`POST /api/v1/steward/results/direct-feedback`）要求前端锁定版本且经无上限唯一样例查询 + `intent.ts` 反引用/反跨项目/反疑问条件守门；设备令牌 403 且 `/health` 不暴露 `stewardResults`。
- **桌面端**（`desktop/src/ui/steward/results.ts`、`controller.ts`、`desk.ts`、`view.ts`、`steward.css`、`desktop/src/api.ts`）：
  - 20 条可滚动结构化样例列表（零原始 HTML 注入驾驶舱 DOM、`overflow-anchor: none` + 同步锚点补偿），正文同位置切「上一版 / 当前版」实测第 10 条偏移 `0.34px / 0.00px`（≤ 2 CSS px）。
  - 独立 `StewardPreviewAdapter` 复用 `PreviewBridge` 零耦合普通会话附件；「提修改意见」明示项目/位置/版本、取消或发送后恢复原草稿及选区、编辑中途来新版不覆写聚焦输入框且不静默改投、中文 IME 组字态免重建；查乙验收依据再关抽屉自动恢复丙工作台上下文；改管家显示名不丢草稿；撤回托管授权立即清空旧成果卡片；旧核心无 `stewardResults` 自动隐藏。

## 2. 实测与独立红队复核

| 验证项 | 命令 / 工具 | 结果 |
|---|---|---|
| 核心与桌面构建 | `pnpm build && pnpm --filter agent-os-desktop build` | 通过 |
| Feature Map 防漂移 | `pnpm map:check` | 通过（14 Active / 231 受管源码 / 289 锚点，`cockpit-steward.md` 8,916 B） |
| ST-09 核心 + DOM + 预览宿主 + 返工/代验联测 | `pnpm exec tsx --test tests/steward-results.test.mjs tests/desktop-steward-results-dom.test.mjs tests/desktop-preview-host-dom.test.mjs tests/steward-rework.test.mjs tests/steward-acceptance.test.mjs` | **43/43 通过** |
| 真实 Playwright Chromium 探针 | `scripts/probes/cockpit/steward-results.mjs` | **PASS**（第 10 条切版偏移 0.34px / 0.00px，亮暗 1280px & 600px 窄窗） |
| 独立只读红队审计 | `ST-09 Red-Team Auditor` (`e66576b4`) | 首轮发现 0 P0 / 5 P1 / 5 P2，全部修复并补齐回归后送复检 |

## 3. 截图证据

- [亮色 1280px 回归告警、工作台与局部意见](./2026-12-30-steward-results/results-regression-feedback-light.png)
- [暗色 1280px](./2026-12-30-steward-results/results-dark.png)
- [暗色 600px 窄窗](./2026-12-30-steward-results/results-narrow-dark.png)
- [亮色 600px 窄窗](./2026-12-30-steward-results/results-narrow-light.png)
