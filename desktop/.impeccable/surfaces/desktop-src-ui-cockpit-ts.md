---
version: 1
slug: "desktop-src-ui-cockpit-ts"
primary_target: "src/ui/cockpit.ts"
related_targets: ["src/cockpit.ts","src/cockpit.css","src/main.ts"]
---

# 驾驶舱

Scope: desktop/src/ui/cockpit.ts，以及会话模型、样式和入口路由。Mode: Operate，核心阅读区兼顾 Read。

使用者在偃师里派活、处理提问与审批、读完整结论后验收；日常同时关注 2～6 个会话。驾驶舱是默认首页，工厂入口保留原大厅和设置。

结构已在 docs/superpowers/specs/2026-11-20-cockpit-design.md 第 5 节确认：300px 会话收件箱 + 按轮阅读，运行中过程展开、结束自动收起，结论完整显示。继承现有图纸大厅视觉，不重新选方向。

新建与回复草稿不能被实时刷新冲掉；真实断线必须停用输入；红色只用于等人决定，工具审批不设一键快捷键。本机无沙箱的边界在首次新建表单说明。

2026-11-22 已核实打包 Tauri 的真实任务、审批、改动阅读、转交与验收，检查亮暗界面和 600px 窄窗；用户在本聊天确认使用，CK-01 已验收完成。证据见 docs/acceptance/2026-11-22-ck01-desktop.md。其他能力按原切片交付。
