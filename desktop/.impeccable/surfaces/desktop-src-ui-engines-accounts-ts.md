---
version: 1
slug: "desktop-src-ui-engines-accounts-ts"
primary_target: "src/ui/engines-accounts.ts"
related_targets: ["src/ui/engines-accounts-controller.ts","src/cockpit.ts","src/cockpit.css","../src/task-center/cockpit-engines-routes.ts","../src/task-center/account-usage.ts"]
---

# 引擎与账号管理

Scope: desktop/src/ui/engines-accounts.ts 及其控制器、样式与核心账号用量聚合接口。Mode: Operate。

管理员在此扫描本机 CLI（Claude Code / Codex / agy）、查看各引擎多账号池健康度、5h/7d 限额与重置倒计时、本机真实 Token 消耗与等价 API 美元折算，并管理自动轮换接力顺序、隔离 OAuth 登录与 API Key/中转兜底。

## Direction contract

THESIS: 以仪器级紧凑多列「账号小方块」矩阵与图标化引擎分段卡取代旧版左偏宽条与嵌套大框，一屏同时回答「哪个引擎可用、撞限额谁接棒、每个账号剩多少额度、薅了多少等价 API 金额与 Token」。
OWN-WORLD: 严格继承 desktop/DESIGN.md 苹果官网式极简秩序——90% 黑白灰中性画布与单层表面（#111112/#1c1c1e 暗，#ffffff/#f5f5f7 亮）、10% 单一强调色（#6eb2ff/#1f5fae），16px 圆角小方块无外框嵌套，等宽数字严格列对齐，仅用 18px 引擎品牌图标作身份锚点。
STORY: 工程师打开页面即从顶部 5 卡图标栏识别三家引擎状态与 7D 总折算金额；切到任一引擎即在单行扁平工具条看到 CLI 路径与自动轮换接力链路；扫视 3 列小方块即可对比左栏限额/倒计时与右栏 5H/7D/累计美元及 Token，悬停按意图执行切号或菜单操作。
FIRST VIEWPORT: 顶栏左置返回与 18px 标题、右置全局 7D 折算摘要与「重新扫描 CLI」「+ 添加账号 / 中转」主操作；其下为 5 张带品牌图标的分段卡（全部池总览 / Claude Code / Codex / agy / 自定义 ACP）；再下为单行引擎与接力链路条，紧接自适应多列 3:2 账号小方块网格与末尾虚线添加槽位。
FORM: 图标化分段头 + 单行接力控制条 + 双栏遥测小方块网格, seed: none (pinned) "1. agent分类重新设计要包含图标 2、账号方块要参考这种小方块，除了进度条要有金额，使用的token推算"
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
