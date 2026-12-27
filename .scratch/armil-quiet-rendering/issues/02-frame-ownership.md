# QR-02：并发输出不漏审批，切换会话不显示旧内容

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · R1、R2、R6、R8

**优先级：** P0　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** [QR-01](01-replay-baseline.md)

**覆盖故事：** US-02、US-04、US-05、US-09

## 交付结果

主、子会话同帧更新；窗口恢复后只显示最新状态，旧回调不覆盖当前会话。

先把请求身份、改派、详情拉取与子流切换从重绘时机中分离，再将主、子流待绘区域合并到同一帧。保留主会话同步门控、逐条接纳、乐观输入对账和权限判定。QR-07 复用本票的身份处理双入口交接。

## 验收标准

- [ ] 主会话、两个 Codex 子任务和新旧尝试均有编号 `0` 时，按实例、种类、stage、attempt、请求 ID 隔离草稿、题目及提交目标。按钮带渲染时身份，点击前复核。双入口单选组不互斥；换会话后旧按钮不能批准新请求。
- [ ] 同批“文本 → 审批 → 文本”显示两段文本和仍待处理的请求；加一条有效撤销后不再出现旧按钮。通知按相关状态变化触发，不等待动画帧或定期对账；运行中无待批时也能通知越权与挂起。
- [ ] 主、子会话同时更新时，同一可见区域每批至多提交一次。结构变化不被后来的文本降级；本批提交中产生的新更新留到下一批。B2 的 20 次追加按 5 批完整呈现。
- [ ] 主会话尾段等待绘制时插入子页即时更新、关页或工作台重置，主区仍完成本帧；反向也成立。同步路径只清已绘区域，全部区域清空才取消帧。
- [ ] 旧快照、旧 attempt、旧主机回调不能回写；无重绘时改派仍切到正确子流。子详情 100 字晚于两次追加至 150 字返回，轮步数相等时也不覆盖正文，随后沿用仍为 150 字。无 `asOf` 的详情只初始化空正文或补匹配元数据。
- [ ] 主流保留失配重同步；同一子流连续失配只发起一次重连，以新快照恢复，不并发用详情覆盖正文。旧订阅回调失效，保留同次尝试已加载的早期历史。
- [ ] 窗口隐藏时不补排逐帧工作；恢复时只校准一次最新状态，无积压播放。视图卸载取消待绘回调，重开不会写入旧节点。无动画帧的现有测试路径仍可工作。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

用可控帧交错注入主会话和子会话的补丁、审批及切换事件。运行流式同步、切核心、通知和多主机用例；实际隐藏窗口再恢复，检查既有通知及可操作状态。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/cockpit-session-perf.test.mjs \
  tests/desktop-delegation-ui.test.mjs \
  tests/desktop-cockpit-approval-draft-dom.test.mjs \
  tests/desktop-cockpit-question-card-dom.test.mjs \
  tests/desktop-cockpit-session-sync-dom.test.mjs \
  tests/desktop-cockpit-session-stream-dom.test.mjs \
  tests/desktop-core-switch-dom.test.mjs \
  tests/desktop-multi-host.test.mjs \
  tests/desktop-delegation-workbench.test.mjs
```
