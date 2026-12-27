# Armil 轻量会话与局部重绘 · 实施票

2026-12-27 · [Spec](../superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [第二版交互稿](../superpowers/specs/assets/2026-12-27-armil-quiet-rendering/Armil-quiet.html)

**QR-01～10 已在本地执行。** [查看实窗截图、结果与复现命令](../acceptance/2026-12-27-armil-quiet-rendering.md)。执行顺序：QR-01 → 02 → 03 → 可见 WKWebView 滚动检查 → 04 → 05 → **07 → 06** → 08 → 09 → 10。先确保每条待办可见且不会误批，再精简常规任务显示。

| 编号 | 交付项 | 优先级 · 类型 | 直接依赖 | 演示与验收重点 |
|---|---|---|---|---|
| [QR-01](../../.scratch/armil-quiet-rendering/issues/01-replay-baseline.md) | 用同一段会话复现四组重绘基线 | P0 · AFK | 无 | 一条命令回放四种场景，同时检查工作量与显示内容，防止漏画被误判为提速。 |
| [QR-02](../../.scratch/armil-quiet-rendering/issues/02-frame-ownership.md) | 并发输出不漏审批，切换会话不显示旧内容 | P0 · AFK | QR-01 | 主、子会话同帧更新；窗口恢复后只显示最新状态，旧回调不覆盖当前会话。 |
| [QR-03](../../.scratch/armil-quiet-rendering/issues/03-main-tail.md) | 主会话追加时只修补当前轮 | P0 · AFK | QR-02 | 第 10 轮持续输出时，第 3 轮的选区和阅读位置不动，旧轮不再反复计算。 |
| [QR-04](../../.scratch/armil-quiet-rendering/issues/04-diff-reuse.md) | 复用未变化的 Diff 解析结果 | P0 · AFK | QR-01 | 主会话输出不打扰右侧 Diff；内容等长替换时仍能看到正确的新改动。 |
| [QR-05](../../.scratch/armil-quiet-rendering/issues/05-child-conversation.md) | 子会话透视保留历史、选区和独立滚动 | P0 · AFK | QR-03 | 右侧持续追加时能独立翻阅旧轮次；切去历史或依据页不会在后台拼整段对话。 |
| [QR-07](../../.scratch/armil-quiet-rendering/issues/07-approval-continuity.md) | 主区和透视对同一请求只做一次决定 | P0 · AFK | QR-05 | 在主区写拒绝理由，打开透视继续填写；任一端提交只发一次，失败后仍能重试。 |
| [QR-06](../../.scratch/armil-quiet-rendering/issues/06-quiet-activity.md) | 常规工具与子任务显示单行摘要，风险直接可见 | P1 · AFK | QR-07 | 平时读正文，点文件摘要或「透视」查细节；出错时不用逐个展开寻找原因。 |
| [QR-08](../../.scratch/armil-quiet-rendering/issues/08-integrated-navigation.md) | 用一体化侧栏找到会话和全部全局工具 | P1 · AFK | 无 | 去掉独立黑色竖栏后，用户仍能定位待办、切换主机、打开全局工具并返回原会话。 |
| [QR-09](../../.scratch/armil-quiet-rendering/issues/09-composer-focus.md) | 让输入区按需显示操作，输入法和快捷键不受干扰 | P1 · AFK | 无 | 空闲时只保留高频操作；开始输入或用键盘导航时可完成交接、复核、排队与立即引导。 |
| [QR-10](../../.scratch/armil-quiet-rendering/issues/10-webkit-acceptance.md) | 用可见 WKWebView 验收完整阅读与审批路径 | P0 · HITL | QR-04、QR-06、QR-08、QR-09 | 在同一台 Mac 对比基线与候选，交付可复核的体验结论，并决定是否值得另做局部自绘实验。 |

## 实施顺序

1. **主会话与 Diff（QR-01～04）。** QR-01 在真实驾驶舱验证帧和计数探针；QR-02 先隔离同号请求、处理子流失配，再合并待绘范围；QR-03 消除旧轮扫描并实测主会话滚动。QR-04 从 Diff 自身入口拦截重复解析，确保审批不重建正文；技术上只依赖 QR-01。
2. **子会话与审批（QR-05 → 07 → 06）。** QR-05 接入已实测的轮次视图；QR-07 按请求交接、同步草稿与授权说明。QR-06 只收起常规活动，待启动的委派可在主区直接批准或拒绝。
3. **桌面外壳与输入（QR-08～09）。** 两票分别负责固定全局入口与编辑区，互不依赖。新样式不改变审批身份、快捷键分支、项目顺序和用户偏好。
4. **可见窗口验收（QR-10）。** 直接依赖四个末端交付项，传递依赖包含其余全部实现票。对照同机六组场景的更新与输入反馈 p95，逐组不超过基线的 110%。交付体验验收和是否需要局部自绘的判断，不包含自绘实施。

标记说明：P0 为数据正确性、交互稳定性和性能验收，P1 为本期必交的视觉与操作体验。AFK 可按既定契约实施，HITL 需要真实 Mac 上的可见窗口实测。工单的 `implemented` 表示已落地，`measured` 表示已完成实窗采样。以验收记录为准，独立复核另由协作链记录。不同票若改到同一个驾驶舱接线区，应串行合入，避免覆盖彼此的更新。

## 改动边界与交接

| 范围 | 现有入口与责任 |
|---|---|
| 回放与流调度 | [补丁合入](../../desktop/src/cockpit.ts)、[同步门控](../../desktop/src/session-sync.ts)、[驾驶舱接线](../../desktop/src/ui/cockpit.ts)；QR-02 在 `session-render-plan` 统一管理待绘区域。沿用 `replaceSessionItem` 与 `updateDelegationTab`。 |
| 局部更新与滚动 | QR-03 在主会话抽取 `session-round-view`，QR-05 复用同一接口；[滚动控制](../../desktop/src/ui/session-log-scroll.ts) 仍按视图独立持有。QR-04 保持[工作台](../../desktop/src/workbench.ts)的文件、预览及未保存保护。 |
| 协作与决策 | [子任务视图](../../desktop/src/ui/delegation-ui.ts)、[透视](../../desktop/src/ui/collaboration-inspector.ts)、[问题卡](../../desktop/src/ui/question-card.ts)；QR-02 绑定请求身份，QR-07 负责双入口交接、草稿和提交，QR-06 负责摘要。 |
| 外壳与输入 | [驾驶舱样式](../../desktop/src/cockpit.css)、[编辑器](../../desktop/src/ui/composer-editor.ts)、[引导队列](../../desktop/src/ui/followup-dock.ts)。QR-08 管导航，QR-09 管输入；沿用[视觉规范](../../desktop/DESIGN.md)。 |

## 每张票的完成条件

- 先按 [Feature Map](../feature-map/README.md) 选取当前票相关的 1～2 篇切片。改变受管源码、Hub 锚点或测试入口时，同步登记实际归属；不要提前声明尚未存在的文件。基线会话切片仅余 112 字节，新增归属前先精简重复说明，保留关键约束与锚点。
- 按单票命令跑现有回归，并补覆盖本票验收条件的用例。实现票执行 `pnpm map:check` 与 `pnpm --filter agent-os-desktop build`。触及共享底座按仓库规则补全量测试。只记录真正执行过的结果。
- 改到界面即用浏览器或 WKWebView 检查亮暗与 600px 窄窗；涉及位置时记录锚点前后坐标。保留同一版本可复用的截图与数据，供 QR-10 汇总。模拟 DOM 不能代替这些证据。
- 若出现丢字、漏批、误批、串会话、丢草稿或可复现的阅读退化，回到对应票修复。渲染问题优先让受影响区域走原完整校准路径，不撤销已接纳数据。
- QR-10 把实测结果写入 [验收记录目录](../acceptance/)，确认现态和测试入口已同步至对应功能切片，在切片的 `specs` 中挂接总设计。具体功能未交付前不改写现态说明。
