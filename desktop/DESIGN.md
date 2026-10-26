---
name: 偃师
description: 进程单塔台——纸质进程单插在石墨色进程单架上，人只在放行时落红笔。
colors:
  rail: "#1e2124"
  bay: "#272a2e"
  groove: "#1f2225"
  pane: "#2d3135"
  line: "rgba(255, 255, 255, 0.08)"
  bay-ink: "#e8e9eb"
  bay-ink-2: "#aab0b6"
  bay-ink-3: "#8f959c"
  paper-buff: "#ede2be"
  paper-blue: "#d6e3ec"
  paper-sheet: "#f3efe5"
  ink: "#1c1e21"
  ink-2: "#464a50"
  ink-3: "#5a5e64"
  rule: "rgba(28, 30, 33, 0.18)"
  grease: "#c63a2e"
  grease-deep: "#a32c22"
  grease-on: "#fff4ef"
  ok-ink: "#2c6a43"
  live: "#74b585"
  warn: "#e2ad4a"
  focus: "#f0c24d"
typography:
  sheet-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "20px"
    fontWeight: 650
    lineHeight: 1.35
  bay-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "17px"
    fontWeight: 650
  plate-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "15px"
    fontWeight: 650
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  body-sm:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "13.5px"
    fontWeight: 400
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, sans-serif"
    fontSize: "11.5px"
    fontWeight: 400
  call-sign:
    fontFamily: "SF Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "14px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0.04em"
    fontFeature: "tnum"
  data:
    fontFamily: "SF Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 400
    fontFeature: "tnum"
rounded:
  paper: "3px"
  control: "4px"
  sheet: "4px"
  plate: "5px"
  lane: "6px"
  pill: "10px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "14px"
  lg: "18px"
  xl: "20px"
components:
  button-grease:
    backgroundColor: "{colors.grease}"
    textColor: "{colors.grease-on}"
    rounded: "{rounded.control}"
    padding: "8px 18px"
  button-grease-hover:
    backgroundColor: "{colors.grease-deep}"
  button-plate:
    textColor: "{colors.bay-ink}"
    rounded: "{rounded.control}"
    padding: "7px 14px"
  button-ink:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper-sheet}"
    rounded: "{rounded.control}"
    padding: "8px 18px"
  button-ink-on-bay:
    backgroundColor: "{colors.paper-buff}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "6px 12px"
  button-ghost:
    textColor: "{colors.bay-ink-2}"
    rounded: "{rounded.control}"
    padding: "6px 8px"
  strip-buff:
    backgroundColor: "{colors.paper-buff}"
    textColor: "{colors.ink}"
    rounded: "{rounded.paper}"
    height: "60px"
  strip-blue:
    backgroundColor: "{colors.paper-blue}"
    textColor: "{colors.ink}"
    rounded: "{rounded.paper}"
    height: "60px"
  decision-plate:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper-sheet}"
    rounded: "{rounded.plate}"
    padding: "16px 20px 18px"
  badge:
    backgroundColor: "{colors.grease}"
    textColor: "{colors.grease-on}"
    typography: "{typography.data}"
    rounded: "{rounded.pill}"
    height: "20px"
  nav-item:
    textColor: "{colors.bay-ink-2}"
    rounded: "5px"
    height: "34px"
    padding: "0 10px"
  input-paper:
    backgroundColor: "#fffdf7"
    textColor: "{colors.ink}"
    rounded: "{rounded.paper}"
    padding: "8px 10px"
---

# Design System: 偃师

## Overview

**Creative North Star: "进程单塔台"**

每个任务是一张纸质进程单，插在石墨色阳极铝的进程单架上，在槽位之间被推着走；人只在放行时落下红色油性笔。界面分三层金属：最深的左栏导航、中间的进程单架、最浅的详情底板，纸张放在金属之上，靠纸色与金属色的明度反差自成结构，不需要卡片描边。

密度是塔台式的：固定字段格、等宽呼号、一行一事的批注时间线，信息紧凑但每一格位置固定，扫一眼就知道该看哪。动效只表达「进程单被推动」：进程单平移、放行红笔描画、阶段刻度填充。拒绝开发者仪表盘的卡片网格、霓虹强调与米色杂志风。

**Key Characteristics:**
- 石墨三层架 + 两种纸色（手动发布米黄、来自 Issue 浅蓝），展开的单子用更白的纸。
- 红色油性笔只属于人的决定与需要人处理的事。
- 全界面唯一的反白（墨底纸字）是放行板。
- 等宽字体只用于数据：呼号、时刻、编号、金额、Agent 名。
- 没有卡片边框：纸边、槽位、纸内的细分隔线就是结构。

## Colors

石墨金属打底、纸色承载内容、一支红笔表达人的意志；其余颜色都是低饱和的状态信号。

### Primary
- **红色油性笔** (grease)：人的决定与需要人的地方——批准按钮、待处理呼号的手绘红圈、阶段刻度的待处理/失败格、失败勘误条、数量徽标、待处理阶段的轨道顶线。深一档 (grease-deep) 用于纸面上的红字与按钮悬停；grease-on 是红底上的字色。

### Neutral
- **左栏石墨** (rail)：导航栏与整个窗口底色，最深。
- **进程单架** (bay)：中栏，进程单插在这里；连接画面的背景。
- **金属凹槽** (groove)：流转视图的阶段列、分段控件底、键帽。
- **详情底板** (pane)：右栏，展开的进程单铺在上面。
- **金属发丝线** (line)：栏与栏之间、栏头下沿的 1px 分隔。
- **金属上的字** (bay-ink / bay-ink-2 / bay-ink-3)：主文字、次要文字、标签与计数。
- **米黄纸** (paper-buff)：手动发布的任务；连接画面的呼号栏。
- **浅蓝纸** (paper-blue)：来自 GitHub Issue 的任务与建议区候选。
- **白纸** (paper-sheet)：展开的进程单正文、阶段轨道、批注时间线、表单正文、跳转面板。
- **墨** (ink / ink-2 / ink-3)：纸面上的主字、次字、标签；ink 同时是放行板底色与已完成刻度。
- **纸面细线** (rule)：纸内呼号栏与正文的分隔、字段与轨道格线、时间线的点线。

### 状态信号
- **已放行绿** (ok-ink)：纸面上的「已放行」盖章与完成状态字。
- **运行绿** (live)：连接正常的指示点、运行中计数。
- **离线琥珀** (warn)：连接中断的指示点与中栏头部下沿的 2px 内阴影。
- **焦点黄** (focus)：全局 `:focus-visible` 描边（2px，偏移 2px）。

### Named Rules
**The Red Pen Rule.** 红色只属于人的决定和需要人处理的事。Agent 的进度、普通状态、装饰一律不用红。
**The One Reversal Rule.** 一屏只有一处反白：放行板（墨底白纸字）。其他任何面板都不得用墨底。
**The Two Papers Rule.** 纸色表示来源，不表示状态：米黄是手动发布，浅蓝是来自 Issue；状态靠刻度、红圈、勘误条、盖章表达。

## Typography

**界面字体:** 系统 UI 栈（-apple-system / PingFang SC / Hiragino Sans GB / Noto Sans CJK SC / Microsoft YaHei）
**数据字体:** SF Mono 栈（ui-monospace / Menlo / Consolas），统一开启等宽数字（tabular-nums）

**Character:** 中文正文交给系统黑体，干净不抢戏；等宽字体像打在进程单上的电报码，只出现在数据上。

### Hierarchy
- **Sheet title**（650，20px，1.35）：展开进程单的任务标题、空闲页标题，`text-wrap: balance`。
- **Bay title**（650，17px）：中栏头部的视图名。
- **Plate title**（650，15px）：放行板标题；空状态标题（600，15px）。
- **Body**（400，14px，1.5）：根字号；进程单标题（600，14px）、导航项。
- **Body small**（13–13.5px）：字段值、时间线正文、按钮（600，13px）；进程单第二行（12.5px）。
- **Label**（11.5–12.5px）：字段名、项目名、Agent 与时长、导航分组名。
- **Call sign**（等宽 700，14px，字距 0.04em）：进程单呼号；小进程单里为 12px。
- **Data**（等宽 11–12.5px）：时刻、计数、徽标数字、花费、阶段负责人、校准表。

### Named Rules
**The Mono-Is-Data Rule.** 等宽字体只给呼号、时刻、编号、金额、Agent 名这类数据；标题、说明、按钮、标签一律系统 UI 字体。
**The No-Uppercase Rule.** 不做全大写小标签；分组名就是普通的 12px 中文标签。

## Layout

三栏固定骨架：左栏 212px 导航与项目；中栏是进程单架（列表视图 `minmax(340px, 420px)`）；右栏是展开的进程单（剩余宽度）。切到流转视图时中栏变宽（`minmax(520px, 1.35fr)`，右栏 `minmax(380px, 1fr)`），中栏按阶段横向分列，每列 150–180px，右缘 40px 渐隐提示可横向滚动。

中栏按类别分槽（待人处理 / 已失败 / 已完成…），槽与槽间距 18px，槽内进程单间距 6px。进程单本身是三格固定字段：呼号格 92px | 标题与说明 | 刻度与负责人。展开的进程单最宽 880px 居中，字段用 `auto-fill, minmax(132px, 1fr)` 网格。批注时间线每行三列：84px 时刻 | 84px 执行者 | 正文。

间距节奏以 6 / 10 / 14 / 18 / 20px 为主：栏头高 56px，栏内边距 14–22px。

**紧凑模式（≤760px）：** 单栏；左栏变成顶部一行（隐藏项目与花费），详情与列表二选一显示，放行板只读并提示「拉宽窗口后在这里处理」；呼号格缩到 76px，隐藏负责人；流转视图改为纵向堆叠。

## Elevation & Depth

纸放在金属上：进程单用贴地的短阴影加一层向下的柔影，像插在槽里的纸片；需要人处理的单子被斜插凸出（右移 14px，阴影向左下拉长）。金属凹槽用内阴影表现下陷。浮层（跳转面板、连接画面）用更远更深的投影。没有发光、没有彩色阴影。

### Shadow Vocabulary
- **插槽纸片** (`box-shadow: 0 1px 1px rgba(0,0,0,0.35), 0 6px 14px -8px rgba(0,0,0,0.6)`)：进程单默认。
- **斜插凸出** (`box-shadow: 0 1px 1px rgba(0,0,0,0.35), -10px 10px 18px -10px rgba(0,0,0,0.75)`)：待人处理的进程单，配合 `translateX(14px)`。
- **凹槽** (`box-shadow: inset 0 2px 6px rgba(0,0,0,0.45)`)：流转视图的阶段列。
- **浮起的纸** (`box-shadow: 0 1px 1px rgba(0,0,0,0.35), 0 24px 48px -24px rgba(0,0,0,0.8)`)：连接画面的进程单；跳转面板为 `0 30px 60px -20px rgba(0,0,0,0.8)`。

### Named Rules
**The Cocked Strip Rule.** 待人处理不靠颜色块突出，而是让纸物理地凸出槽位，再由红笔圈出呼号。

## Shapes

几乎是直角的纸：进程单与输入框 3px，按钮与展开单子 4px，放行板 5px，凹槽 6px；只有数量徽标与计数是全圆角胶囊（10px / 9px）。没有卡片描边：纸内只用 rule 色细线分隔呼号格、字段与轨道，时间线用点线。手绘元素（红圈、放行勾）是 SVG 描边，线端圆头、`vector-effect: non-scaling-stroke`。勘误条与「已放行」盖章轻微旋转（+2.5° / −7°），像后贴上去、后盖上去的。图标为 16px 线性 SVG，描边 1.5，圆头圆角。

## Components

### Buttons
- **Shape:** 小圆角（4px），600 字重 13px，过渡 150ms。
- **红笔按钮** (button-grease)：批准、提交回答、确认等人的决定；悬停加深到 grease-deep。一个放行板里只有一个。
- **放行板描边按钮** (button-plate)：放行板上的次要决定（拒绝、要求修改、跳过），透明底 + 1px 深灰描边，悬停描边变亮。
- **墨色按钮** (button-ink)：纸面上的主操作（发布、连接）为墨底白纸字；在金属栏头上反过来用米黄纸底墨字（「新建」）。
- **幽灵按钮** (button-ghost)：工具栏图标与次要操作，悬停只加浅底。
- **禁用：** 透明度 0.45。

### 分段控件
凹槽底（groove）内 2px 留白，选中项浅白底 + 主字色；用于列表 / 流转视图切换。

### 进程单 (Strip)
- **纸色：** 米黄或浅蓝，墨字，3px 角，最小高度 60px，无描边。
- **三格：** 呼号格（等宽呼号 + 项目名，右侧 rule 细线）| 标题与第二行 | 阶段刻度与负责人·时长。
- **悬停：** 右移 3px；**选中：** 2px 浅色描边、偏移 2px。
- **待人处理：** 斜插凸出 + 呼号被手绘红圈圈出。
- **失败：** 右上角斜贴红色「已失败」勘误条。
- **完成：** 整张降到 0.66 透明度，盖绿色「已放行」章，隐藏负责人。
- **小进程单：** 流转视图里的两行版本，同样的纸色、红圈与斜插。

### 阶段刻度
每个阶段一个 9×11px 的小格：完成为实心墨，当前为底部 40% 墨填充（运行中缓慢涨满），待处理实心红，失败红框淡红底，未到为浅框。

### 展开的进程单
纸头（与列表同色的纸）放标题与固定字段格；其下是白纸上的阶段轨道（每阶段一格，顶部 3px 色线：完成/当前墨、待处理/失败红）和批注时间线（等宽时刻 + 执行者 + 正文，人的批注红字加粗，成功绿字）。长文本放在浅墨底的 prose 块里，最宽 74ch。

### 放行板 (Decision Plate)
全界面唯一反白：墨底、白纸字、5px 角，作为展开单子的最后一截贴在底部（sticky）。包含标题、「等了多久」（等宽）、可选说明输入、决定按钮组；输入框为深灰底深灰描边，聚焦只提亮描边。放行后变为确认态：显示结果文字，红笔从左到右描出一道横笔（420ms）。

### Inputs / Fields
- **纸面输入** (input-paper)：近白纸底、28% 墨色细框、3px 角；标签 12.5px 600 在上。
- **聚焦：** 描边变墨色 + 3px 浅墨光环。
- **错误：** 纸面上用 grease-deep 红字。

### Navigation
左栏石墨底，导航项 34px 高、项目 30px 高，5px 角，默认次要字色；悬停 5% 白底，选中 8% 白底 + 主字色。待决定数用红色徽标，项目的待处理/运行数用红/绿小胶囊。底部是连接状态点、累计花费（等宽）与断开。

### 跳转面板
白纸对话框，最宽 560px，距顶 16vh，背后 55% 暗幕；行悬停与首行为浅墨底，右侧等宽提示。

### 动效
统一缓动 `cubic-bezier(0.2, 0.8, 0.2, 1)`：按钮与导航 150ms，进程单平移 180ms，进程单换槽用 FLIP 位移 240ms，新出现的单子从左滑入 28px。`prefers-reduced-motion` 下关闭全部动画，放行红笔直接显示完整。

## Do's and Don'ts

### Do:
- **Do** 把红色 (grease) 只用在人的决定和需要人处理的事上：批准按钮、红圈、待处理刻度、勘误条、徽标。
- **Do** 让放行板保持全界面唯一的墨底反白，并作为展开单子的最后一截贴底。
- **Do** 用纸色区分来源（米黄 = 手动发布，浅蓝 = 来自 Issue），用刻度、红圈、勘误条、盖章表达状态。
- **Do** 呼号、时刻、编号、金额、Agent 名用等宽数据字体并开启等宽数字。
- **Do** 用纸边、槽位与纸内 rule 细线做结构；需要突出的单子用物理位移（斜插凸出）而不是加框。
- **Do** 在 ≤760px 时切换到单栏紧凑模式，放行板只读。

### Don't:
- **Don't** 给进程单或面板加卡片描边，也不要做均匀卡片网格。
- **Don't** 用红色表示 Agent 的进度、普通高亮或装饰。
- **Don't** 在放行板之外再出现墨底反白面板。
- **Don't** 使用霓虹色、发光阴影或渐变强调色。
- **Don't** 用等宽字体排标题、说明或按钮文字。
- **Don't** 做全大写小标签或在标题上方加引导小字。
