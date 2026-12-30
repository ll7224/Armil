# QR-05：子会话透视保留历史、选区和独立滚动

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · B4、R1、R3

**优先级：** P0　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** [QR-03](03-main-tail.md)

**覆盖故事：** US-01、US-04、US-06、US-07

## 交付结果

右侧持续追加时能独立翻阅旧轮次；切去历史或依据页不会在后台拼整段对话。

让透视对话页复用 QR-03 已通过可见窗口检查的轮次视图。标题、大纲、正文、审批和追问保留独立挂载点。主、子视图各持节点索引、展开集合、对话草稿和滚动实例；同一审批的决定草稿由 QR-07 统一管理。

## 验收标准

- [ ] B4 历史轮 HTML 重建为 0，滚动区整体替换为 0；第 1 和第 10 轮外壳保持原节点。追加、换轮、结束和重开后，内容与完整校准一致。
- [ ] 旧版直接对话、新版历史／依据／对话均可用。非对话页不构造隐藏正文；回到对话能看到最新内容，短快照不截断同一次尝试的已加载历史。
- [ ] 主区贴底、子区上翻以及反向组合互不干扰。锚点定位能穿过子页包装层；图片迟到、工具展开、审批区改变高度后，同宽有效锚点偏移 ≤ 2 CSS px。
- [ ] 滚轮、按键、点击、图片与字体变化按容器处理，`.wb-dlg-scroll` 禁用浏览器自动锚定。贴底时点大纲先停止跟随，持续输出不把视图拉回底部。
- [ ] 保留追问、干预、改派、故障与只读回执。初绘和增量修补都遵守 `hideRoundDiff`。两个 agy 子任务使用相同步骤 ID 时，展开按子 stage 和 attempt 隔离；切页或重试不串草稿和滚动状态。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

执行 B4，运行透视工作台与滚动测试。在可见窗口让主、子会话同时追加，跨页后返回，分别检查两侧选区、锚点和键盘焦点。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/desktop-delegation-workbench.test.mjs \
  tests/desktop-delegation-ui.test.mjs \
  tests/desktop-session-log-scroll.test.mjs \
  tests/desktop-cockpit-session-sync-dom.test.mjs
```
