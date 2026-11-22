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

<!-- impeccable:design-map -->
Name: 偃师
Colors: primary: run #1f5fae; secondary: stop #cf2f24; neutral: paper #fafbf9; primary: on-run #ffffff; primary: run-soft rgba(31, 95, 174, 0.10); primary: run-night #6eb2ff (+25 more in the sidecar)
Fonts: Noto Serif SC (brand, section, stage); -apple-system (task-title, body, note); Barlow Semi Condensed (figure, callsign); SF Mono (code)
Spacing: gutter 16px, desk-right 22px, section-gap 22px, row 11px, drawer-pad 18px, side-width 360px, drawer 560px, drawer-wide 760px
Radius: hairline 3px, control 4px, segment 5px, dialog 6px
North Star: "图纸大厅"
Rules:
- The Red Is A Decision Rule. 红色只给需要人决定的事和对应按钮；失败、错误、警告都用墨色加粗，不用红。
- The Four Meanings Rule. 线与点只有四种颜色：蓝在执行、红在等你、墨经过、灰已结束。不加第五种状态色。
- The Night Rewrite Rule. 暗色不是反相：换成石墨炭夜中性深色（#111214 / #18191c），信号色提亮（蓝 #6eb2ff、红 #ff7866），其上的字改为深色；正文与说明对比度 ≥ 4.5:1。
- The Four Sizes Rule. 字号只用 12 / 13.5 / 17 / 22。
- The Bundled Serif Rule. 衬线字只打包用到的字（`lobby.ts` 的 `SERIF_TEXT`）；新增衬线文字后运行 `pnpm desktop:fonts` 重新生成子集。CSP 不允许外部字体源。
- The Flat Desk Rule. 大厅里的东西都贴在图纸上；只有抽屉、跳转面板和决定区浮起来。
Don't:
- Don't 用卡片网格、渐变、玻璃拟态或装饰插图——这不是 SaaS 后台。
- Don't 用铁路说法（「列车」「放行」「车次」）。
- Don't 加第五种状态色，也不要把失败或警告画成红色。
- Don't 引用外部字体或脚本源（CSP 只允许 self）；新的衬线字要重新生成子集。
- Don't 用 `window.confirm` / `alert` / `prompt`（WKWebView 不弹系统对话框）；需要确认时用界面内的两步按钮。
Do:
- Do 红色只用于等你决定的事与决定按钮（stop #cf2f24 / 夜 #ff7866）。
- Do 数字、编号、时刻用 Barlow Semi Condensed 等宽数字（`.n`）。
- Do 详情、表单、对话都在右侧抽屉里打开，Esc 关闭。
- Do 文案用研发的说法：「已等 3 天 18 时」「coder · 研发 已 1 时」「核心 · 合并中」。
- (+1 more)
Full: .impeccable/design-full.md (read a section when you need its detail)
