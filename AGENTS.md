# Armil / 偃师 Agent 入口指南

本仓库是 **Armil / 偃师**（本机多 Agent 编程驾驶舱 + 控制核心 + macOS Tauri 桌面端 + iOS 伴侣端 `/api/v1/*` 后端）。工厂自动化流水线与旧飞书多 Bot 链路已进入 **Deprecated 隔离区**（待移除历史包袱）。

## 1. 强制查图协议（冷启动必做）

- **动手改任何功能前**，先读 [docs/feature-map/README.md](./docs/feature-map/README.md)，按业务功能路由表只加载与当前任务相关的 **1～2 篇 Active 切片**（`docs/feature-map/features/*.md`）。
- 日常驾驶舱与平台底座开发**不要读 `deprecated-*` 切片**，除非任务明确是解耦或移除历史包袱。
- 领域术语唯一真源：[CONTEXT.md](./CONTEXT.md)；桌面视觉铁律：[desktop/DESIGN.md](./desktop/DESIGN.md)；完整维护流程见 `.agents/skills/feature-map/SKILL.md`。

## 2. 高频命令

- 核心与运维：`pnpm start:center`、`pnpm center:health`、`pnpm center:backup`、`pnpm center:migrate`、`pnpm center:token rotate`
- 桌面与发版：`pnpm desktop:dev`、`pnpm desktop:build`、`pnpm --filter agent-os-desktop build`、`pnpm app:deploy`、`pnpm release <patch|minor|major|X.Y.Z> [--push]`（或 `/release` 技能，Tag 驱动零切分支）
- 编译与测试：`pnpm build`、`pnpm test`、`pnpm map:check`（也可 `node --test tests/feature-map.test.mjs`）

## 3. 全局架构红线

1. **ESM only / Node 22+ / pnpm**；凭证只放 `.env`、macOS 钥匙串或 0600 覆盖文件，绝不硬编码或回显。
2. **SQLite 单一事实来源**：`src/task-center/db.ts` 迁移严格只追加，状态变更与事件同事务写入。
3. **权限隔离**：`bypassPermissions` 仅限本机 `executor: local` 可信仓库；移动端令牌在 HTTP 层经 `isDeviceAllowedRoute` 机械拦截管理接口（`403 DESKTOP_ONLY`）。
4. **巨型 Hub 防膨胀**：`desktop/src/ui/cockpit.ts`、`src/task-center/{local-executor,store,http}.ts` 仅作薄编排与接线，新领域逻辑落独立模块。
5. **单向隔离棘轮**：严禁新增任何 `active → deprecated` 相对依赖；新增受管源码须归入对应切片 `owns`，改动后必过 `pnpm map:check` 与相关单测/探针。
6. **桌面合规**：严禁 `window.confirm` / `alert` / `prompt`；严禁对会话轮次启用 `content-visibility: auto`；UI 改动须严守 `desktop/DESIGN.md` 并在真实浏览器/WKWebView 验收。
