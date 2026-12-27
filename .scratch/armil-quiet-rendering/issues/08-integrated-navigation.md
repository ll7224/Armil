# QR-08：用一体化侧栏找到会话和全部全局工具

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · R5、R7

**优先级：** P1　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** 无，可直接开始

**覆盖故事：** US-04、US-06、US-11、US-13

## 交付结果

去掉独立黑色竖栏后，用户仍能定位待办、切换主机、打开全局工具并返回原会话。

按第二版把品牌、新建与搜索放到侧栏上部，把主机、引擎、技能与 MCP、外观放到底部。全局工具与会话列表分开挂载。保留现有偏好、入口、徽标反馈和状态含义。

## 验收标准

- [ ] 无历史偏好时侧栏以 268px 为起点，已有宽度、折叠偏好与项目排序优先。保留添加项目、项目菜单、Worktree 归属、拖动及键盘排序、新建、搜索、归档和子会话定位。
- [ ] 切换主机、引擎接入、技能与 MCP、主题、核心连接、更新与离线提示均可用。刷新列表不销毁打开的全局入口；收起侧栏仍能通过顶栏找回入口，⌘N、⌘K 可用。
- [ ] 侧栏展开、收起时都能只用键盘从技能、引擎和新建页返回原会话，焦点可继续操作。更新 `getShellRefs` 后，移除旧竖栏不会中断徽标、通知与更新提示。
- [ ] 运行状态采用静止标记，待批准与待验收有文字区分，不能只靠颜色。状态更新不改变用户项目顺序，真实故障和重连状态仍醒目。
- [ ] 600px 可覆盖并返回，1024px 临时折叠、关闭时只恢复自动折叠，1280px 起不自动收起。检查 820px 边界和拖宽后无空白列、裁切或焦点丢失。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

运行项目、切核心、多主机、接入中心和弹层定位测试。用真实亮暗窗口完整走一遍新建、折叠、透视、返回、切机、搜索与归档。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/desktop-cockpit-local-projects-dom.test.mjs \
  tests/desktop-cockpit-multi-project-dom.test.mjs \
  tests/desktop-cockpit-engines-accounts-dom.test.mjs \
  tests/desktop-cockpit-mcp-dom.test.mjs \
  tests/desktop-core-switch-dom.test.mjs \
  tests/desktop-multi-host.test.mjs \
  tests/desktop-popover-positioning-dom.test.mjs \
  tests/desktop-cockpit-workbench-dom.test.mjs
```
