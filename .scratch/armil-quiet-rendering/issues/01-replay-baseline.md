# QR-01：用同一段会话复现四组重绘基线

[总设计](../../../docs/superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [实施票索引](../../../docs/plans/2026-12-27-armil-quiet-rendering-tickets.md) · 第 3 节 B1–B4、R8

**优先级：** P0　**类型：** AFK　**Status:** implemented

**前置依赖（Blocked by）：** 无，可直接开始

**覆盖故事：** US-01、US-02、US-03、US-07、US-14

## 交付结果

一条命令回放四种场景，同时检查工作量与显示内容，防止漏画被误判为提速。

让维护者在不接真实主机和模型的条件下，重复播放同一段桌面会话。挂载真实 `CockpitApp`，复用会话补丁合入与 DOM 测试入口；帧调度和可见性可控，观测放在测试侧，不给生产窗口加常驻埋点。

## 验收标准

- [ ] 使用模拟记录，固定 10 轮、每轮 6 步（读、读、文本、改、改、文本），前 9 轮已结束。最后一个文本步骤预热 1 次后清零计数，再逐字追加 20 次。每组独立重置。
- [ ] B1 逐条提交，B2 每 4 条一批，B3 保持同一份有文本差异的 Diff 打开，B4 把追加发给右侧子会话的「对话」页。输出每组批次数、旧轮键计算数、Diff 解析数、轮次 HTML 生成数和整区替换数。
- [ ] 每个探针先用相应完整路径测到非零，再清零测追加。另统计前 9 轮 `steps` 实际读取；不依赖某个私有函数名。帧释放前验证业务数据已合入、正文尚未刷新，释放后验证更新；另测隐藏再恢复，不能因 JSDOM 默认行为跳过。
- [ ] 检查最终文字、追加顺序、首轮和末轮的节点身份。用可区分的字符序列补测顺序；故意漏掉一条时校验必须失败，不能靠不渲染通过。
- [ ] 记录基线版本、环境和复现命令。对照 Spec 第 3 节，若计数不同，先解释入口和采样区间；历史浪费值只作对照，不能成为永久要求。给后续票留出按场景启用目标断言的入口。

## 验证与交付证据

[2026-12-27 实测、截图与边界](../../../docs/acceptance/2026-12-27-armil-quiet-rendering.md) · [确定性回放](../../../tests/desktop-quiet-rendering.test.mjs)

从干净的测试进程执行四组回放。交付可复跑命令和结果表，区分“调用计数”与“真机时间”；不把手动分批当成浏览器帧率。

现有回归入口（在仓库根目录运行，另加本票新增用例）：

```sh
pnpm exec tsx --test tests/cockpit-session-perf.test.mjs \
  tests/desktop-delegation-ui.test.mjs \
  tests/desktop-cockpit-session-stream-dom.test.mjs \
  tests/desktop-delegation-workbench.test.mjs \
  tests/desktop-cockpit-diff-dom.test.mjs
```
