# Armil 轻量会话 · WKWebView 验收记录

2026-12-27 · [设计](../superpowers/specs/2026-12-27-armil-quiet-rendering-design.md) · [工单](../plans/2026-12-27-armil-quiet-rendering-tickets.md) · [逐帧原始样本](2026-12-27-armil-quiet-rendering/samples.json) · [交互记录](2026-12-27-armil-quiet-rendering/checks.json)

**保留 DOM。** 50 轮子会话的更新 p95 从 38 ms 降到 2 ms，输入到下一次可显示布局的 p95 从 44 ms 降到 17 ms。主要区别是停止重写整个子会话。静态 Diff 下的 50 轮更新 p95 持平。没有证据表明独立绘制是剩余瓶颈，不建议启动自绘。

## 实际界面

来自生产组件的可见窗口，内容为隔离回放，未连接用户的核心或发出真实授权。

[浅色工作态 · 1440](2026-12-27-armil-quiet-rendering/work-1440.png) · [窄窗待批准 · 600](2026-12-27-armil-quiet-rendering/ask-600.png) · [深色透视接管审批 · 1440](2026-12-27-armil-quiet-rendering/ask-inspect-dark-1440.png) · [完成 · 1280](2026-12-27-armil-quiet-rendering/complete-dark-1280.png) · [只读越权 · 1024](2026-12-27-armil-quiet-rendering/issue-1024.png) · [中文输入与主审批并存](2026-12-27-armil-quiet-rendering/compose-native-dark-1440.png)

- **继续阅读。** 读第 3 轮，第 10 轮追加，子审批到达；在主区写拒绝理由，透视继承，取消拒绝，模拟批准失败，再显式重试。双击只发一次，显式重试再发一次，请求均为子 stage `s-child`、attempt 1、id `0`。600 / 820px 打开透视时覆盖正文，1024 / 1280 / 1440px 分屏时原段仍可见。五种宽度下，进入前、请求到达时、关页后原段顶边均为 90.78 CSS px；关页后原节点可见，偏移 0px。
- **透视先收到审批。** 先在透视拒绝、关页，再由父流发来同一请求时，原先关页会被误判为撤销，主区可以再发一次决定。修复后保留原请求的草稿与提交状态，只根据当前入口的有效请求授权。[600px 浅色](2026-12-27-armil-quiet-rendering/journey-ahead-600.png)、[1440px 深色](2026-12-27-armil-quiet-rendering/journey-ahead-dark-1440.png)实测：主区保留拒绝说明「只检查文件，不运行命令」，显示「已提交，等待确认」，按钮不可重复提交。两次回放各只发出一次拒绝，阅读偏移均为 0px。另以 DOM 测试验证未提交的草稿、跨页提问选择与改派、撤回后的清理。
- **长记录。** 从最近 10 轮向前加载至 50 轮；跟随时离底 0。上翻后主区 32.78 → 32.78、子区 24.78 → 24.78 CSS px，选区和正文保留。大纲跳转同时继续输出，随后上方图片增高 48px、审批到达，子区顶边均为 −0.44px，另一侧仍贴底。1440 → 1024 主动缩窗后第 3 轮在 80.78px。Diff 滚到中段批准，CodeMirror 滚动容器未换，`scrollTop` 保持 2157。
- **输入。** 600px 亮、1440px 暗通过 AppKit 的 `NSTextInputClient` 输入标记文本 `huanxing`，审批和 8 次追加后仍原样，提交为「唤醒」。WebKit 发出受信任的合成开始/结束事件，镜像草稿一致。另在合成事件回放中检查中文选区「补充唤」、编辑节点、停止键位置及三种菜单关闭后焦点。未操作系统输入法候选面板。
- **导航。** 600 / 820 覆盖；1024 临时收起，1280 / 1440 保留列表。宽窗实测 268 → 284px 调宽。侧栏展开和收起均测试了新建、跳转、主题和核心菜单。技能和接入页聚焦返回键后，由探针进程自己的 AppKit 事件队列发送 Return，28 次均收到受信任的 Enter 事件，焦点回到原会话日志；⌘K、⌘N、Escape 则使用 DOM 按键回放。600px 亮、1440px 暗从右键菜单归档相邻会话，原会话保持选中；通过切换核心入口挂载第二台模拟主机，同号会话不复用旧日志，保留外观偏好。主机选择器和归档接口使用隔离夹具。可见窗口测了 1440×900、1280×800、1024×800、600×800 的亮暗两套外观。
- **视觉与后台。** 选中行待批文字、普通会话标题、正文、命令的亮色对比度分别为 5.10、5.47、17.76、16.31，暗色为 5.92、7.70、17.33、15.63。在探针副本启用减弱动态效果分支，运行标记与停止键无动画。原生窗口隐藏 750ms 时送入 20 次追加，后台没有写出末段；重新显示后首个动画帧即为完整正文（本次 10ms）。

## 耗时对照

Apple M1 Pro / arm64，macOS 27.2 (26B123)，系统 WebKit 22625，Node 24.14，pnpm 10.32.1。基线从 `git archive 51327cc` 读取，候选是同一基线上的 QR-01～10 工作区。相同 esbuild、夹具、1440×900 可见窗口、相同输入节奏；每组每版预热 20 帧、采集 120 帧，共 1,440 个有效样本。

单位 ms。每格为「p50 / p95」，箭头左侧为基线。分位数取升序第 ⌈p × n⌉ 项。逐组检查更新和输入两项 p95，不超过基线的 110%；最高比例为主会话 10 轮的 19 / 18 = 105.6%。

| 场景 | 更新 | 帧间隔 | 输入到可显示布局 |
|---|---:|---:|---:|
| 主会话 10 轮 | 2/4 → 1/2 | 17/18 → 17/18 | 17/18 → 17/19 |
| 主会话 50 轮 | 3/3 → 2/2 | 17/18 → 17/18 | 17/18 → 17/18 |
| 静态 Diff 10 轮 | 2/3 → 1/2 | 17/18 → 17/17 | 17/18 → 16/17 |
| 静态 Diff 50 轮 | 3/3 → 2/3 | 17/18 → 17/18 | 17/18 → 17/18 |
| 子会话 10 轮 | 7/9 → 2/2 | 17/19 → 17/18 | 17/19 → 17/18 |
| 子会话 50 轮 | 28/38 → 2/2 | 32/42 → 17/17 | 32/44 → 17/17 |

每个动画帧合入一个不同汉字并触发一次编辑器输入。逐帧确认完整累积文本、可见末轮与输入焦点。计时精度 1ms；不据单个 0ms 分项断言没有开销。

- `apply` 从合入补丁至提交绘制请求；`inputJS` 单独记录编辑器输入；`frameJS` 从预先排入同帧的标记到绘制回调后的探针；`layoutRead` 包含末轮定位与强制布局读取，脚本内部也可能触发布局。`update` 为 apply + frameJS + layoutRead。
- `frameGap` 取相邻真实 rAF 时间戳差；`inputToLayout` 从写编辑器到下一帧确认文字与几何位置，含等待帧的时间。它是输入可见反馈的前端代理量。未分离 GPU 合成、物理显示延迟，也没有据此估算电量或显示器帧率。
- 调试中发现 600px 覆盖透视开关导致 8px 偏移，已将分屏内边距限定到宽于 820px，再测为 0。预跑 50 轮 Diff 曾遇窗口超时、一次第 129 次更新即时检查失败；补充进程、可见性和逐帧诊断后，诊断回放和最终整组均逐帧通过。没有确定该次瞬时异常的原因；失败运行不混入成功样本。若重现，先看 `pending`、`visibility`、`observed` 与 `nextFrame`，定位 QR-02 调度或 QR-03 末轮修补。

## 独立只读复核与修正

- **审批交接。** 本地复核发现，子流先撤回请求时，父流旧卡仍可能发出一次决定。先用取消和移除两条用例复现，再按请求身份记录子流已解决的状态，在绘制前就拦截旧操作。两条回归均通过；同号新请求不继承旧草稿。六次 `journey` 实窗回放均先由子流确认批准，再让父流跟进，期间没有旧卡复现（`noStaleParent`）。
- **实窗证据。** 另一项本地复核从原始样本独立核算了六组 p95，并指出坐标未变不能证明正文可见，聚焦后点击也不能证明回车可用。重测时增加计算样式和屏幕命中检查，区分打开期间的 `splitVisible` 与关页后的 `afterCloseVisible`，并改用窗口内的 Return 事件。交互记录共 40 组，本次更新其中 20 组；无审批的纯文本计时沿用原始样本。
- **协作记录。** 两次 Claude 复核因服务返回 503 中断，另一次 AGY 复核因本机缺少所需终端沙箱而未启动。这三次没有产生结论，不计为复核通过。上述本地复核结果与协作系统的交付状态分别记录。

## 构建与回归

12 月 28 日收尾：核心和桌面前端编译、功能地图检查通过。[61 个回归文件](2026-12-27-armil-quiet-rendering/suite.txt)共 413 项通过，0 失败、0 跳过。桌面构建保留 Vite 大文件提示。回归中发现主会话刷新可能更新提问的 `at`，因此仅子请求交接比对创建时间；原有提问卡测试验证选择和口令草稿仍保留。下列命令在回归前组装本地内嵌核心，使测试覆盖无系统 Node 环境的冷启动和终端。

```sh
pnpm build
pnpm --filter agent-os-desktop build
pnpm map:check
pnpm desktop:bundle-core --skip-tsc
pnpm exec tsx --test --test-concurrency=4 $(cat docs/acceptance/2026-12-27-armil-quiet-rendering/suite.txt)
```

## 工作量与复现

`pnpm exec tsx --test tests/desktop-quiet-rendering.test.mjs` 使用真实 CockpitApp、可控帧和可见性、V8 函数计数、历史步骤读取及滚动区赋值探针；先跑完整路径确认计数非零。每轮六步，预热后追加 20 个可区分字符。工作量独立于上表的实窗耗时。

| 场景 | 基线 → 候选 |
|---|---|
| B1 主流 20 批 | 旧轮键 180 → 0，旧步骤读取 540 → 0 |
| B2 每批四条 | 仍为 5 批，旧轮键 45 → 0，旧步骤读取 135 → 0 |
| B3 静态 Diff | 重复解析 20 → 0，等长内容替换会重新解析 |
| B4 子流 20 批 | 轮次 HTML 生成 200 → 0，滚动区整体替换 20 → 0；首轮与末轮节点保留 |

在装好依赖的 Mac 仓库根目录执行。保持窗口可见；探针只在输出目录打包，使用非持久化 WKWebView。前两条命令可单独复现主路径与原生输入。

```sh
out=$(mktemp -d)
probe=scripts/probes/cockpit/quiet-webkit.sh
sh "$probe" "$out" journey 600 800
sh "$probe" "$out" compose-native-dark 1440 900
sh "$probe" "$out" journey-dark 820 800
sh "$probe" "$out" journey-dark 1024 800
sh "$probe" "$out" journey-ahead 600 800
sh "$probe" "$out" journey-ahead-dark 1440 900
sh "$probe" "$out" nav-transfer 600 800
sh "$probe" "$out" nav-transfer-dark 1440 900
for scene in main-10 main-50 diff-10 diff-50 child-10 child-50; do
  for ref in 51327cc candidate; do
    sh "$probe" "$out" "bench-$scene" 1440 900 "$ref" || exit 1
  done
done
for scene in work ask ask-inspect-dark issue complete-dark nav compose scroll-child layout-child read-diff resize wake ask-reduce; do
  sh "$probe" "$out" "$scene" 1440 900 || exit 1
done
```

脚本：[macOS 窗口](../../scripts/probes/cockpit/quiet-webkit.swift) · [场景与断言](../../tests/helpers/quiet-webkit.mjs) · [会话夹具](../../tests/helpers/quiet-session.mjs)。回退时按[工单依赖](../plans/2026-12-27-armil-quiet-rendering-tickets.md)逆序撤回对应表现层；不涉及服务端、数据库迁移或权限策略。
