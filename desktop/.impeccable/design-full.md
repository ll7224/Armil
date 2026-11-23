---
name: 偃师
description: 图纸大厅——任务按阶段画在一张图纸上，人只在红色的地方出手。
colors:
  paper: "#fafbf9"
  panel: "#f2f4f1"
  sunk: "#e8ece8"
  grid: "#dfe5e1"
  grid-strong: "#c3ccc6"
  field: "#ffffff"
  ink: "#1d2226"
  ink-2: "#454e56"
  ink-3: "#58616a"
  run: "#1f5fae"
  on-run: "#ffffff"
  run-soft: "rgba(31, 95, 174, 0.10)"
  stop: "#cf2f24"
  stop-soft: "rgba(207, 47, 36, 0.09)"
  on-stop: "#fff7f5"
  done: "#8a9399"
  select: "rgba(31, 95, 174, 0.18)"
  scrim: "rgba(6, 10, 12, 0.32)"
  paper-night: "#111214"
  panel-night: "#18191c"
  sunk-night: "#222428"
  grid-night: "#24262b"
  grid-strong-night: "#32353d"
  ink-night: "#f0f1f3"
  ink-2-night: "#b4b8c0"
  ink-3-night: "#888d97"
  run-night: "#6eb2ff"
  on-run-night: "#0b1623"
  stop-night: "#ff7866"
  on-stop-night: "#240905"
  done-night: "#7a808a"
typography:
  brand:
    fontFamily: "Noto Serif SC, Songti SC, STSong, serif"
    fontSize: "22px"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.06em"
  section:
    fontFamily: "Noto Serif SC, Songti SC, STSong, serif"
    fontSize: "17px"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "0.02em"
  stage:
    fontFamily: "Noto Serif SC, Songti SC, STSong, serif"
    fontSize: "13.5px"
    fontWeight: 600
    letterSpacing: "0.04em"
  task-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "22px"
    fontWeight: 650
    lineHeight: 1.35
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "13.5px"
    fontWeight: 400
    lineHeight: 1.5
  note:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
  figure:
    fontFamily: "Barlow Semi Condensed, DIN Alternate, Arial Narrow, sans-serif"
    fontSize: "17px"
    fontWeight: 600
    letterSpacing: "0.01em"
    fontFeature: "tnum"
  callsign:
    fontFamily: "Barlow Semi Condensed, DIN Alternate, Arial Narrow, sans-serif"
    fontSize: "13.5px"
    fontWeight: 600
    fontFeature: "tnum"
  code:
    fontFamily: "SF Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 400
rounded:
  hairline: "3px"
  control: "4px"
  segment: "5px"
  dialog: "6px"
spacing:
  gutter: "16px"
  desk-right: "22px"
  section-gap: "22px"
  row: "11px"
  drawer-pad: "18px"
  side-width: "360px"
  drawer: "560px"
  drawer-wide: "760px"
components:
  button-decision:
    backgroundColor: "{colors.stop}"
    textColor: "{colors.on-stop}"
    rounded: "{rounded.control}"
    padding: "6px 14px"
  button-ink:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.control}"
    padding: "6px 13.5px"
  button-line:
    backgroundColor: "transparent"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.control}"
    padding: "5px 11px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.control}"
    padding: "5px 9px"
  button-ghost-hover:
    backgroundColor: "{colors.sunk}"
    textColor: "{colors.ink}"
  input:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "7px 10px"
  scope-chip:
    backgroundColor: "transparent"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.hairline}"
    padding: "1px 9px"
  scope-chip-selected:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
  drawer:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    width: "{spacing.drawer}"
  side-panel:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    width: "{spacing.side-width}"
---

# Design System: 偃师

## Overview

**Creative North Star: "图纸大厅"**

偃师是一张摊开的图纸：竖轴是阶段（方案 → 研发 → 交付 · CI → 测试 → 审批 → 完成），横轴是时间，每个任务是图上的一条线——竖线是很快通过的阶段，横线是停在某个阶段，返工时线往上走回研发。画法借铁路运行图，说法一律用研发的话（「已等 3 天 18 时」「coder · 研发 已 1 时」），不用「列车」「放行」这类铁路词。

一屏回答「谁在做、卡在哪、等了多久、哪些事等你、今天花了多少」：顶栏计数，左边是进度图和「等你处理」，右边常驻总管——唯一的对话对象。点任何任务都从右侧滑出抽屉，不跳页，Esc 回到大厅。白天是浅灰绿的图纸，夜间是晒图的深蓝；「偃师」的文化意味只落在品牌字和阶段名的衬线上，点到为止。

要避开的：普通 SaaS 后台的卡片网格、花哨装饰与渐变、太沉闷、装饰抢了信息。

**Key Characteristics:**
- 四种语义色：进行中信号蓝、等你处理红、经过的阶段墨色、已结束淡灰；其余全是图纸与墨。
- 红色只给需要人决定的事：红色停留段、等待时长、决定按钮。
- 数字、编号、时刻用 Barlow Semi Condensed 等宽数字；品牌、章节与阶段名用 Noto Serif SC；正文系统字体。
- 没有卡片：网格线、粗细分隔线与底色深浅就是结构。
- 详情全在右侧抽屉；设置是同一张图纸上的另一页。

## 驾驶舱的布局扩展（2026-11-20）

驾驶舱沿用本文件的颜色、字体、四档字号与平面规则；具体结构以 `../docs/superpowers/specs/2026-11-20-cockpit-design.md` 第 5 节为准。原大厅的进度图、总管与设置保留在「工厂」。

- 顶栏下方是 300px 会话导航与右侧会话阅读区。导航分等我、运行中、已结束；等我按已等时长排序，用红色，运行中用信号蓝。
- 没选会话时，阅读区直接显示新建表单；选中后显示标题、Agent、权限模式、分支、按轮会话与底部输入。
- 过程完成后折成「用时 …」，运行时默认展开；结论用完整 Markdown。阅读正文最大 76ch，工具输入输出可单独展开，连续只读操作合组。
- 品牌仍用已有的衬线字；驾驶舱的分组名与会话标题用系统字。审批保持红色决定卡，提问结论用红色竖边，失败用墨色加粗。
- 900px 以下导航收为 240px；620px 以下导航排到阅读区上方并独立滚动。所有变化限定在 `cockpit.css`，不重写工厂样式。

## Colors

图纸大厅与驾驶舱共用以下颜色。

一种图纸底、一种墨，加上只表达状态的四种语义色；暗色是同一套语义在晒图深蓝上的重写，不是简单反相。

### Primary
- **信号蓝** (run, #1f5fae；夜间 #8cc8ff，其上的字 #06192b)：正在执行的任务线与标签、焦点描边、「现在」虚线、总管面板里你自己的消息、提议卡已执行的竖边、「直接和它对话」的横幅（run-soft #1f5fae 10%）。

### Secondary
- **等你处理红** (stop, #cf2f24；夜间 #ff7d5e，其上的字 #2a0b04)：进度图上等你处理的停留段（加粗 3.4）、等待时长、顶栏「等你处理」计数、决定按钮（「合并这 N 个」「批准」）。stop-soft（9%）只用作等你处理条目的底。

### Neutral
- **图纸** (paper #fafbf9 / 夜 #0c2236)：整个窗口与抽屉的底。
- **面板** (panel #f2f4f1 / 夜 #112b42)：总管面板、进度图隔行的阶段带、决定区底、用量卡。
- **凹槽** (sunk #e8ece8 / 夜 #081a2a)：分段控件底、悬停底、断轴的压窄带、键帽。
- **网格线** (grid #dfe5e1 / 夜 #19374f)：细分隔、时间线点线、阶段格线。
- **粗网格** (grid-strong #c3ccc6 / 夜 #27506e)：栏与栏、行与行、输入框与次级按钮的描边、本机每天 0 点的竖线。
- **墨** (ink #1d2226 / 夜 #e8eff5)：正文、编号、经过的阶段线、主按钮底、选中的范围按钮；ink-2（#454e56 / 夜 #b8c8d6）次要文字与普通线；ink-3（#58616a / 夜 #9db2c4）说明与标签。
- **已结束灰** (done #8a9399 / 夜 #7e97ab)：已完成、失败、已停止的任务线，任务关系虚线，作废的提议卡竖边。
- **输入底** (field #ffffff / 夜 #081a2a)：输入框、下拉、文本域。

### Named Rules
**The Red Is A Decision Rule.** 红色只给需要人决定的事和对应按钮；失败、错误、警告都用墨色加粗，不用红。
**The Four Meanings Rule.** 线与点只有四种颜色：蓝在执行、红在等你、墨经过、灰已结束。不加第五种状态色。
**The Night Rewrite Rule.** 暗色不是反相：图纸换成晒图深蓝，信号色提亮（蓝 #8cc8ff、红 #ff7d5e），其上的字改为深色；正文与说明对比度 ≥ 4.5:1。

## Typography

**Brand / Section Font:** Noto Serif SC 子集（Songti SC 兜底）
**Body Font:** 系统字体（-apple-system、PingFang SC）
**Figure Font:** Barlow Semi Condensed（DIN Alternate 兜底），等宽数字
**Code Font:** SF Mono

**Character:** 衬线只落在少数几个名字上，像图纸的标题栏；数字用窄体等宽字，像图上的刻度；其余一律是安静的系统字。

### Hierarchy
- **Brand / Task title**（品牌：衬线 700，22px，字距 0.06em；任务标题：系统 650，22px，1.35，`text-wrap: balance`）：顶栏的「偃师」、抽屉与连接画面的标题。
- **Section**（衬线 700，17px，字距 0.02em）：「进度」「等你处理」「总管」「设置」，以及设置里的分组标题（13.5px）。
- **Stage**（衬线 600，13.5px，字距 0.04em）：进度图与阶段表的阶段名。
- **Figure**（Barlow 600，17px，等宽数字）：顶栏计数、最久已等；时刻 22px；编号 13.5px。
- **Body**（系统 400，13.5px，1.5）：正文、按钮、对话。
- **Note**（系统 400，12px）：说明、标签、图例、时间线的时刻与执行者。
- **Code**（SF Mono 12px）：命令、路径、代码读取步骤。

### Named Rules
**The Four Sizes Rule.** 字号只用 12 / 13.5 / 17 / 22。
**The Bundled Serif Rule.** 衬线字只打包用到的字（`lobby.ts` 的 `SERIF_TEXT`）；新增衬线文字后运行 `pnpm desktop:fonts` 重新生成子集。CSP 不允许外部字体源。

## Layout

一屏大厅：顶栏（11px 上下、16px 左右，换行时计数单独一行）下面是两栏——左边桌面（进度 + 等你处理，栏间距 22px，右边距 22px），右边总管固定 360px。窄于 1000px 时上下排列，总管在下；≤ 700px 时「等你处理」的每行改为单列；≤ 620px 时阶段名换到每行上方，进度图横向滚动、默认停在「现在」。页面两侧至少 16px，任何宽度都没有横向滚动条。

抽屉从右侧滑出，宽 560px，项目对话、历史对话与「直接和它对话」加宽到 760px，窄屏占满。抽屉内容自上而下：编号与标题 → 字段 → 阶段表 → 追加要求 / 关系 → 对话入口 → 时间线；决定区贴在抽屉底部。

进度图用 1000 宽的 viewBox：左 92 是阶段名，右 320 是当前任务的标签区；每条道 20 高，一个阶段里时间重叠的任务各占一条道。

## Elevation & Depth

整体是平的：层次靠底色深浅（图纸 → 面板 → 凹槽）和线的粗细。只有浮在大厅之上的东西有影子：抽屉（`-12px 0 32px rgba(0,0,0,0.16)`，加遮罩 scrim）、跳转面板（`0 30px 60px -20px rgba(0,0,0,0.5)`）、贴底的决定区上沿（`0 -8px 20px -12px rgba(0,0,0,0.25)`）；分段控件的选中项有一道 `0 1px 2px` 的细影。

### Named Rules
**The Flat Desk Rule.** 大厅里的东西都贴在图纸上；只有抽屉、跳转面板和决定区浮起来。

## Shapes

小圆角、直线条：描边与输入 4px，范围按钮与提示块 3px，分段控件 5px，跳转面板 6px。分组靠线而不是框：「等你处理」与设置分组上方是一条 2px 墨线，行之间 1px 粗网格线。提示类块（处理建议依据、提议卡、「总管准备代办」）用 3px 的左竖边标明语义（墨 / 蓝 / 淡灰）。

## Components

### Buttons
- **决定按钮**（stop 底、on-stop 字、650、字距 0.04em、6px 14px）：只用于人的决定——「合并这 N 个」「批准」。悬停变暗 7%。
- **主按钮**（ink 底、paper 字、600）：新建、发送、建吧、派发。
- **线框按钮**（透明底、粗网格描边、ink-2 字）：逐个看、收起、先不、撤销、直接和它对话、交给总管。
- **幽灵按钮**（无描边，悬停 sunk 底）：工具栏、关闭、知道了。
- **文字链接**（run 色、下划线）：抽屉与面板里的跳转。

### Scope chips
范围按钮（项目筛选、总管的范围）：1px 粗网格描边、3px 圆角、12px；选中时墨底图纸字。

### Inputs / Fields
field 底、粗网格描边、4px 圆角、7px 10px；聚焦时描边变信号蓝，不加光晕；光标也是信号蓝。

### Navigation
工厂没有侧栏导航：顶栏右侧依次是连接状态、跳转（⌘K）、新建（⌘N）、审批规则、设置 / 大厅、明暗三段（跟随系统 / 白天 / 夜间）、断开；从驾驶舱进入时有「驾驶舱」返回入口。设置页用下划线分页（当前页墨色 2px 下划线）。驾驶舱的会话导航见上面的布局扩展。

### 进度图（Signature）
SVG：阶段带隔行着 panel 色，「现在」是信号蓝虚线；任务线 1.8 宽的墨线，执行中的段叠 2.4 宽的信号蓝，等你处理的段叠 3.4 宽的红；结束的线淡灰、停止的线尾画叉；关系是淡灰点虚线；超过 6 小时没有变化的时段压成凹槽色的窄带并画断轴记号。悬停或聚焦一条线时其余淡到 22%。

### 等你处理（Signature）
时刻表式的行：红点、要做什么（下一行是总管的建议或固定说明）、涉及的编号、最久已等（红色大号数字）、主操作与「逐个看」。低优先级的组折叠在最后，灯是淡灰。上方的「总管准备代办」是信号蓝竖边的提示块。

### 总管面板
panel 底的右栏：标题、你离开期间（上沿 2px 墨线）、协调状态、范围按钮、对话、底部输入框。你的消息是信号蓝字；系统消息 12px；提议卡是图纸底、3px 竖边的块（待确认墨色、已执行信号蓝、作废与失败淡灰）。

## Do's and Don'ts

### Do:
- **Do** 红色只用于等你决定的事与决定按钮（stop #cf2f24 / 夜 #ff7d5e）。
- **Do** 数字、编号、时刻用 Barlow Semi Condensed 等宽数字（`.n`）。
- **Do** 详情、表单、对话都在右侧抽屉里打开，Esc 关闭。
- **Do** 文案用研发的说法：「已等 3 天 18 时」「coder · 研发 已 1 时」「核心 · 合并中」。
- **Do** 亮暗两套都核对对比度（正文与说明 ≥ 4.5:1），并遵守 `prefers-reduced-motion`。

### Don't:
- **Don't** 用卡片网格、渐变、玻璃拟态或装饰插图——这不是 SaaS 后台。
- **Don't** 用铁路说法（「列车」「放行」「车次」）。
- **Don't** 加第五种状态色，也不要把失败或警告画成红色。
- **Don't** 引用外部字体或脚本源（CSP 只允许 self）；新的衬线字要重新生成子集。
- **Don't** 用 `window.confirm` / `alert` / `prompt`（WKWebView 不弹系统对话框）；需要确认时用界面内的两步按钮。
