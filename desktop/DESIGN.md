---
name: Armil
description: 苹果官网式极简桌面工作台——90% 黑白灰留白与 10% 单一强调色，以排版对齐与空间节律建立秩序。
colors:
  canvas: "#ffffff"
  surface: "#f5f5f7"
  surface-hover: "#ececef"
  border: "#e5e5e7"
  text-primary: "#181818"
  text-secondary: "#6a6a6a"
  text-inverse: "#ffffff"
  accent: "#1f5fae"
  accent-soft: "rgba(31, 95, 174, 0.08)"
  on-accent: "#ffffff"
  scrim: "rgba(24, 24, 24, 0.24)"
  canvas-dark: "#111112"
  surface-dark: "#1c1c1e"
  surface-hover-dark: "#262629"
  border-dark: "#2c2c2e"
  text-primary-dark: "#f5f5f7"
  text-secondary-dark: "#a1a1a6"
  accent-dark: "#6eb2ff"
  accent-soft-dark: "rgba(110, 178, 255, 0.12)"
  on-accent-dark: "#111112"
typography:
  title:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, sans-serif"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.35
  title-strong:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, sans-serif"
    fontSize: "18px"
    fontWeight: 700
    lineHeight: 1.35
  body-lg:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.6
  body-lg-medium:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, sans-serif"
    fontSize: "16px"
    fontWeight: 500
    lineHeight: 1.6
  body:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.6
  body-medium:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, sans-serif"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: 1.5
  code:
    fontFamily: "Geist Mono, SF Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  2xl: "32px"
  max: "40px"
spacing:
  unit: "4px"
  xs: "8px"
  sm: "12px"
  md: "16px"
  lg: "24px"
  xl: "36px"
  2xl: "48px"
  3xl: "72px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.sm}"
    padding: "12px 24px"
  button-neutral:
    backgroundColor: "{colors.text-primary}"
    textColor: "{colors.text-inverse}"
    rounded: "{rounded.sm}"
    padding: "12px 24px"
  button-subtle:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.sm}"
    padding: "12px 20px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.sm}"
    padding: "8px 12px"
  button-ghost-hover:
    backgroundColor: "{colors.surface-hover}"
    textColor: "{colors.text-primary}"
  input:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.md}"
    padding: "12px 16px"
  icon-box:
    backgroundColor: "transparent"
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.sm}"
    size: "24px"
  menu:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.lg}"
    padding: "8px"
  dialog:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.xl}"
    padding: "36px"
---

# Design System: Armil（前端界面设计规范）

> 本文件为 Armil 桌面端与所有前端界面的**强制设计规范**。以后所有新页面、新组件与界面改版必须严格按照本规范执行。

## Overview

**Creative North Star: "苹果官网式极简秩序"**

整体视觉参考苹果官网极简风格：界面绝大部分留给纯白、浅灰与深炭构成的中性空间，只用单一强调色标出核心操作或关键数据。信息层级完全由排版对齐、字重明度对比与充裕的 1.5 倍留白建立，彻底去除大框套小框、嵌套卡片、多余分割线，以及一切标语、副标题、次级标签和解释性描述文字。

**Key Characteristics:**
- 90% 黑白灰中性色 + 10% 单一强调色；禁止渐变色、高饱和色、霓虹色与复杂阴影卡片。
- 全局使用 Geist 字体；标题 18px 加粗加深（`#181818`），正文 16px / 14px 变细变浅（`#181818` / `#6A6A6A`）。
- 严格 4px 整数倍间距栅格，无任何例外；内边距与外边距放大至常规页面的 1.5 倍，宁可留空也不塞满。
- 圆角按组件尺寸与层级在 8px ～ 40px 之间取值（小按钮用小圆角，大弹窗用大圆角）。
- 图标统一使用 Reicon 图标库（`https://reicon.dev/docs`），本体 18px、线宽 1.5px，置入 24px × 24px 透明外框内。
- 控件按意图渐进显现，桌面端多级菜单必须具备开启延时、关闭延时与安全三角区。
- 一切以浏览器真实视觉渲染结果为准，写完代码必须目检真实画面中的对齐、换行、留白与遮挡。

## Colors

界面色彩严格遵守 **90 / 10 中性克制原则**，亮暗模式均保持同一秩序。

### Primary（10% 单一强调色）
- **单一强调色**（`accent` / 暗色 `accent-dark`）：全界面只允许使用这一种强调色，总视觉面积控制在约 10% 以内，仅用于核心主操作或关键数据高亮；强调色上的文字使用 `on-accent` / `on-accent-dark`。
- **强调浅底**（`accent-soft` / 暗色 `accent-soft-dark`）：仅用于极轻微的选中或聚焦反馈，不可大面积铺陈。

### Neutral（90% 黑、白、灰中性色）
- **画布底**（`canvas` / 暗色 `canvas-dark`）：页面主背景与大面积留白区域。
- **中性表面**（`surface` / 暗色 `surface-dark`）：用于极少量必要的区域区分或次级按钮底色，不嵌套叠加。
- **悬停态表面**（`surface-hover` / 暗色 `surface-hover-dark`）：交互元素的悬停反馈底色。
- **极细边界**（`border` / 暗色 `border-dark`）：仅在对齐与留白无法明确界定交互控件（如输入框、浮层外缘）时使用，禁止滥作列表分割线。
- **主文字**（`text-primary` `#181818` / 暗色 `#f5f5f7`）：标题、核心内容与高优先级文本。
- **次要文字**（`text-secondary` `#6A6A6A` / 暗色 `#a1a1a6`）：正文辅助信息、时间、元数据与静默状态图标。

### Named Rules
**The 90/10 Neutral Rule.** 90% 面积使用黑、白、灰中性色，10% 面积使用单一强调色标出核心操作或关键数据；严禁引入多套高饱和彩色与装饰色。
**The No-Gradient & No-Neon Rule.** 禁止渐变色、高饱和色、霓虹色和复杂阴影卡片；任何状态反馈都必须在低饱和、平实克制的体系内完成。

## Typography

**Global Font:** `Geist`（中文回退系统无衬线字体；由于桌面端 CSP 仅允许 `self`，需本地打包 Geist 字体文件，禁止引用外部字体源）。
**Code Font:** `Geist Mono`（系统等宽字体回退）。

### Hierarchy
- **标题（Title）**：固定 `18px`，字重 `600`（Semibold）或 `700`（Bold），使用主文字色 `#181818`（暗色 `#f5f5f7`），行高 `1.35`。
- **正文（Body）**：仅使用 `16px` 或 `14px`，字重取常规 `400`（Regular）或中等 `500`（Medium），通过更细的字重与更浅的明度（必要时使用 `#6A6A6A`）与标题形成清晰对比，行高 `1.5`～`1.6`。

### Named Rules
**The Geist & Weight-Luminance Contrast Rule.** 全局统一使用 Geist 字体；标题固定 18px 并加粗加深（600/700，`#181818`），正文固定 16px 或 14px 并变细变浅（400/500，`#181818` 或 `#6A6A6A`）。
**The No-Explanatory-Copy Rule.** 禁止标语、副标题、次级标签和解释性描述文字；靠排版对齐、字重明度与间距直接建立信息层级，不靠额外说明文字解释界面。

## Layout

### 间距栅格与 1.5 倍留白
- **4px 硬栅格**：所有外边距、内边距、元素间距、行距增量与区块留白一律取 `4px` 的整数倍（`4 / 8 / 12 / 16 / 20 / 24 / 32 / 36 / 48 / 72px`），**不留任何例外**。
- **1.5 倍留白**：组件内边距与外边距设为常规页面的 `1.5` 倍（例如常规 `16px` 放大至 `24px`，常规 `24px` 放大至 `36px`，常规 `32px` 放大至 `48px`）；宁可留空，绝不塞满屏幕。
- **扁平单层结构**：用一致的对齐基准线和充裕的间距直接划分区域；禁止在容器里再套边框容器，禁止卡片嵌套卡片，禁止为了分区画多余的横线与竖线。

### Named Rules
**The 4px Grid Rule.** 所有间距必须严格取 4px 的整数倍，不留例外。
**The 1.5x Breathing Room Rule.** 组件内边距与外边距按常规页面的 1.5 倍放大；宁可留空也不塞满。
**The No-Nested-Boxes Rule.** 禁止大框套小框，禁止嵌套卡片与多余分割线；用排版对齐和间距区分内容层级。

## Elevation & Depth

界面保持苹果官网式的纯粹平面感：
- 页面内容区不使用投影，不堆叠多层级卡片阴影。
- 禁止复杂阴影卡片与多层发光效果。
- 仅在真正脱离文档流的浮层（菜单、模态弹窗、抽屉）使用极轻的单层边界线与柔和遮罩区分层次，保持干净利落。

## Shapes

圆角按组件尺寸与视觉层级，在 **`8px` 到 `40px`** 之间取值（全部保持 4px 整数倍）：
- **小尺寸控件**（小按钮、图标按钮、紧凑标签）：`8px`（`sm`）。
- **常规控件**（输入框、下拉框、菜单行项）：`12px`（`md`）。
- **中尺寸浮层**（弹出菜单、轻量面板）：`16px`（`lg`）。
- **大尺寸容器**（抽屉、常规弹窗）：`24px`（`xl`）。
- **超大弹窗与高阶容器**：`32px`（`2xl`）至 `40px`（`max`）。

### Named Rules
**The Scaled Radius Rule.** 圆角严格按组件尺寸与层级在 8px ～ 40px 之间取值：小按钮用小圆角，大弹窗用大圆角。

## Components

### Icons（Reicon）
- 统一采用 **Reicon** 图标库（`https://reicon.dev/docs`），按需内联 SVG 或本地打包，遵循桌面端 CSP（仅 `self`）。
- 图标本体尺寸固定 **`18px × 18px`**，线条粗细固定 **`1.5px`**（`stroke-width="1.5"`）。
- 每个图标必须居中放置在 **`24px × 24px` 的透明外框**内，保证视觉对齐与点击热区规整。

### Buttons & Intent-Driven Controls
- **主操作按钮**：使用单一强调色（`accent`）或深炭中性色（`text-primary`），圆角 `8px`～`12px`，内边距放大至 `12px 24px`。
- **次要操作按钮（按意图显示）**：默认隐藏，不常驻污染画面；仅当用户**鼠标悬停、光标聚焦、滚动靠近或开始操作该区域**时显现（同时保证键盘 Tab 聚焦可达，不牺牲可访问性）。

### Multi-Level Menus（桌面端多级菜单）
桌面端所有带子菜单的多级菜单，必须同时实现以下三项机制：
1. **开启延时（Open Delay）**：指针掠过菜单项时不瞬时抖动弹出，短暂停留后再展开子菜单（建议 `80ms`～`150ms`）。
2. **关闭延时（Close Delay）**：指针短暂移出菜单边缘时不立即销毁子菜单，留出缓冲时间（建议 `150ms`～`300ms`）。
3. **安全三角区（Safe Triangle）**：当鼠标从父菜单项 A 移向已展开的子菜单 B 时，实时以**当前鼠标坐标**与**子菜单 B 的上边缘端点、下边缘端点**连接构成三角形区域；只要鼠标移动轨迹位于该三角形内部，必须**保持子菜单 B 打开**，暂缓切换到途经的其他父菜单项。

### Dialogs & Popovers
- 弹窗圆角 `24px`～`40px`，内边距 `36px` 起步（1.5 倍留白）；禁止使用 `window.confirm` / `alert` / `prompt`（WKWebView 不弹系统对话框），确认动作均用界面内可控交互完成。

### Reply Markdown（会话回复正文，方案 C「对话」）
2026-12-08 用户在三个方案中选定，是 Codex / ChatGPT 式的标准排版。以下几条是相对正文规则的明确例外，后续改版不要改回：
- 正文 14px、行高 1.6、最宽 74ch；h1 18px/700、h2 18px/600；h3/h4 按小标题处理，16px/600，标题折行用 `text-wrap: balance`；正文里的粗体 600。
- `---` 不画线，只留空白；引用用 1px `border` 中性线加次要文字色（这不是侧边色条）。
- 行内代码：`surface-hover` 浅底、8px 圆角、左右 4px。代码块：`surface` 底、12px 圆角，顶部写语言名；复制按钮平时隐藏，悬停或键盘聚焦时出现。
- 表格：1px `border` 细线网格、12px 圆角外框、表头 `surface` 底；单元格只在一个词放不下时才断开，窄窗时横向滚动。
- 回答不随状态变色：「等你回答」（问你 / 等你）只体现在回复输入框上，用强调色描边加 4px `accent-soft` 外圈；聚焦时外圈加深到约 24% 的强调色（暗色下只换阴影看不出来）。禁止给结论加红色或强调色的侧边条。

### Named Rules
**The Reicon 18/1.5/24 Rule.** 图标统一使用 Reicon（`https://reicon.dev/docs`）：本体 18px、线宽 1.5px、置入 24px × 24px 透明外框。
**The Intent-Reveal Rule.** 平时隐藏次要操作按钮；仅在鼠标悬停、光标聚焦、滚动靠近或开始操作该区域时显示。
**The Safe-Triangle Menu Rule.** 桌面端多级菜单必须同时实现开启延时、关闭延时与安全三角区（当前鼠标点与子菜单上下边缘端点连成的三角形内保持子菜单打开，暂缓切换途经菜单项）。

## Do's and Don'ts

### Do:
- **Do** 整体保持苹果官网极简气质：90% 黑白灰中性色 + 10% 单一强调色，放大留白至常规页面的 1.5 倍。
- **Do** 全局使用 Geist 字体；标题 18px（600/700，`#181818`），正文 16px 或 14px（400/500，`#181818` / `#6A6A6A`）。
- **Do** 所有间距严格取 4px 的整数倍；圆角按组件尺寸与层级在 8px ～ 40px 之间取值。
- **Do** 使用 Reicon 图标（18px 本体、1.5px 线宽、24px × 24px 透明外框）。
- **Do** 对次要操作按钮按意图显示；对桌面端多级菜单同时实现开启延时、关闭延时与安全三角区。
- **Do** 写完前端代码后必须在真实浏览器/WebView 画面中进行视觉验收：检查真实渲染结果中的对齐、换行、留白与遮挡，绝不以代码计算属性值替代目检。
- **Do** 亮暗模式均核对文字对比度（≥ 4.5:1），遵守 `prefers-reduced-motion`，且不引入外部 CDN 字体或脚本源（CSP 仅 `self`）。

### Don't:
- **Don't** 大框套小框、嵌套卡片或添加多余的分割线。
- **Don't** 添加标语、副标题、次级标签或解释性描述文字来解释界面。
- **Don't** 使用渐变色、高饱和色、霓虹色或复杂阴影卡片。
- **Don't** 使用非 4px 整数倍的间距，或低于 8px / 高于 40px 的圆角。
- **Don't** 把次要操作按钮全量常驻平铺在界面上，或在桌面端多级菜单里省掉延时与安全三角区。
- **Don't** 只看代码或计算样式就宣告完成——必须以浏览器真实视觉渲染结果为准。
- **Don't** 使用 `window.confirm` / `alert` / `prompt`（WKWebView 不可用）。
