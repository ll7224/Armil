# QR-04：复用未变化的 Diff 解析结果

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · B3、R4、R8

**优先级：** P0　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** [QR-01](01-replay-baseline.md)

**覆盖故事：** US-03、US-14

## 交付结果

主会话输出不打扰右侧 Diff；内容等长替换时仍能看到正确的新改动。

隔离解析输入与界面状态。即使工作台被其他入口要求刷新，先判定有效补丁是否真的改变。活动视图只保留一份解析结果，不另建跨标签或跨会话缓存。

## 验收标准

- [ ] B3 预热后追加 20 次，重复解析为 0。视图不重新挂载，选中文件、分栏、滚动位置和搜索结果不被主会话输出重置。
- [ ] 同一文件、同一长度、相同行号但字符不同的补丁，在 `tree` 相同或均缺失时仍显示新内容。切换轮次或累计范围、文件、工作树、二进制文件、截断与展开时结果准确。
- [ ] 滚至 Diff 中部后批准请求，从提交到返回，正文节点与 `scrollTop` 均保持。先比较有效输入，再取解析结果、判断展示变化；`busy`、`online` 只修改按钮可用性。
- [ ] 仅切分栏或文件栏、仅统计和在线状态变化时，展示同步更新；有效输入相同不重新解析。关闭或换会话释放关联结果。
- [ ] 完成态仍会按原规则刷新打开的文件和目录；未保存修改、外部更新提示、冲突保护、预览和编辑器生命周期无回归。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

先断言 B3，再用同长度不同内容的两个补丁做反例。运行 Diff、工作台与未保存导航测试，在浏览器检查左右分栏和编辑器焦点。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/desktop-cockpit-diff-dom.test.mjs \
  tests/desktop-cockpit-workbench-dom.test.mjs \
  tests/desktop-cockpit-workbench-unsaved-nav.test.mjs \
  tests/desktop-preview-host-dom.test.mjs
```
