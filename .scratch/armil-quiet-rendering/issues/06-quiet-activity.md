# QR-06：常规工具与子任务显示单行摘要，风险直接可见

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · R1、R5、R6

**优先级：** P1　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** [QR-07](07-approval-continuity.md)

**覆盖故事：** US-06、US-08、US-10、US-13

## 交付结果

平时读正文，点文件摘要或「透视」查细节；出错时不用逐个展开寻找原因。

沿用 QR-02 的分区更新与 QR-07 的请求身份，只将常规工具和子任务收成一行。用户看到的是当前动作、完成摘要或需要介入的具体原因。保留现有证据和管理操作。

## 验收标准

- [ ] 运行中一行说明动作；完成后按现有分组展示文件数或结果；展开能看到实际文件与输出，服务器已裁剪时保留提示。用户主动展开的内容不会被下一条输出强制收起。
- [ ] 普通子任务一行包含 Agent、任务、状态与透视入口。并行任务不混淆，点击打开对应子任务，键盘可操作；收起后焦点回到原入口。
- [ ] 待确认启动的任务不折叠。即使关掉透视，主区协作卡仍直接显示同意、拒绝及安全理由；改派后只允许操作当前版本。
- [ ] 仅预览文本或计时变化且摘要显示值相同时，不替换摘要节点、不重排项目、不重算主日志。正常批准不在顶栏、正文和输入区重复制造危险色提醒。
- [ ] 失败、限流、停止未确认和只读越权有直接可见的原因与可用操作。越权在主区、透视及已有父回传中保持明确告警，安全命中理由不折叠。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

用三个并行任务演示运行、完成、受阻及改派。运行协作卡片和工作台测试，在亮暗和窄窗检查长标题、键盘展开和异常信息完整性。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/desktop-delegation-ui.test.mjs \
  tests/desktop-delegation-workbench.test.mjs \
  tests/desktop-cockpit-dom.test.mjs \
  tests/desktop-cockpit-markdown-c.test.mjs
```
