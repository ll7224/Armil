# QR-03：主会话追加时只修补当前轮

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · B1、B2、R2、R3

**优先级：** P0　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** [QR-02](02-frame-ownership.md)

**覆盖故事：** US-01、US-02、US-04、US-08、US-12

## 交付结果

第 10 轮持续输出时，第 3 轮的选区和阅读位置不动，旧轮不再反复计算。

在主视图中提取可复用的轮次挂载与更新逻辑。仅对已确认的同轮末尾追加走快速路径；保留完整校准作为对照与回退。主会话独有的发言人、交接、队列和系统事件继续由原编排处理。

## 验收标准

- [ ] 启用 B1、B2 目标断言：历史轮键计算和前 9 轮 `steps` 读取均为 0，不计算全日志键；第 1 轮和运行轮外壳保持原节点，末轮文字与完整渲染完全一致。
- [ ] 预览端口按变化轮更新；新增端口及时出现，纠偏删除后不残留。翻页与切换时索引正确，追加期间不重扫旧步骤。
- [ ] 步骤同 ID、元数据相同但仍有追加时文字继续增长。字段省略、清空、空数组重发、活动时间与用量变化不误判；回写旧文本、步骤增删或重排、新轮和快照正确校准。
- [ ] 覆盖 A → B → A、合法缩短、失败后恢复、同一轮新输入和发言人交接。全日志键失效标记非空，切走时仍缓存日志 DOM；补丁失配不猜测内容。
- [ ] Markdown 未闭合代码块、跨包表格、图片加载及工具展开保持正确。上翻不被拉回底部，贴底时继续跟随；同宽且锚点存续、未触边时偏移 ≤ 2 CSS px。
- [ ] 流式追加不重建编辑器或稳定段落，不丢中文合成、草稿、选区和附件；停止或完成无迟到文字。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

B1/B2 分别比对快速与完整路径，运行会话历史、Markdown、流同步和滚动测试。完成本票前在可见 WKWebView 从 10 轮翻到 50 轮，选中旧文字再继续追加，记录锚点偏移、贴底与上翻结果。通过后 QR-05 才能复用。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/cockpit-session-perf.test.mjs \
  tests/desktop-cockpit-history-dom.test.mjs \
  tests/desktop-cockpit-session-stream-dom.test.mjs \
  tests/desktop-cockpit-markdown-c.test.mjs \
  tests/desktop-session-log-scroll.test.mjs \
  tests/desktop-composer-ime-enter-dom.test.mjs
```
