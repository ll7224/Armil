# QR-09：让输入区按需显示操作，输入法和快捷键不受干扰

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · R5、R7

**优先级：** P1　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** 无，可直接开始

**覆盖故事：** US-02、US-09、US-12、US-13

## 交付结果

空闲时只保留高频操作；开始输入或用键盘导航时可完成交接、复核、排队与立即引导。

沿用真实编辑器、附件、命令菜单、队列和权限控件，调整输入区层级与显现时机。输入区只决定控件的位置与可见性，审批请求的身份与提交留给 QR-07。

## 验收标准

- [ ] 输入、当前 Agent、协作、权限、当前可用的发送或停止始终可辨。悬停、聚焦或正在操作时出现交接、交付复核与快捷键，显隐不挤动正文或停止按钮。
- [ ] 仅键盘可完成操作；无悬停环境有明确入口。菜单展开时不会因指针移出而提前隐藏，关闭后焦点回到触发控件。窄窗无重叠、截断或无法返回的浮层。
- [ ] 流式输出期间中文合成、光标、选区、附件与技能标记保持。排队、立即引导、换行和斜杠菜单打开时的按键分支仍符合现有能力与约束。
- [ ] 切换到等待回答、断线、重连、Goal 或模型变化时，提示与可操作性正确。等待回答强调回复框，不给正文变色；真实审批和停止入口不藏在悬停后。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

运行输入队列、附件、会话交接、Goal 和提问相关测试。在可见窗口实际输入中文并开关菜单，重复模拟审批到达、失败和恢复。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/desktop-composer-ime-enter-dom.test.mjs \
  tests/desktop-composer-add-menu-dom.test.mjs \
  tests/desktop-cockpit-attachments-dom.test.mjs \
  tests/desktop-cockpit-followup-dock-dom.test.mjs \
  tests/desktop-cockpit-handoff-dom.test.mjs \
  tests/desktop-cockpit-goal-bar-dom.test.mjs \
  tests/desktop-cockpit-question-card-dom.test.mjs
```
