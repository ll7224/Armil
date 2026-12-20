# Armil / 偃师 (`agent-os`)

> **定位**：面向本机多 Agent 协同开发的驾驶舱与控制核心（`src/task-center/` 常驻进程 + `desktop/` macOS Tauri 2 指挥台 + `/api/v1/*` 移动端伴侣协议）。原工厂容器流水线与旧飞书多 Bot 链路已划入 **Deprecated 隔离区**（计划逐步移除）。

## 1. 强制查图协议（开始任何任务前）

1. 先读 **[docs/feature-map/README.md](./docs/feature-map/README.md)**，从功能路由表按需只读 **1～2 篇 Active 切片**（`docs/feature-map/features/*.md`），获取该功能域的**架构不变量、端到端代码导航（含巨型 Hub 符号锚点）、运行时到达路径、验证命令与活坑记录**。
2. 日常驾驶舱开发**跳过 `deprecated-*` 切片**；仅在执行解耦或删除历史包袱时阅读对应隔离图与 [quarantine-baseline.json](./docs/feature-map/quarantine-baseline.json)。
3. 改动涉及新增/删除文件、改写共享 Hub 锚点、变更验证路径或新增活坑时，遵循 `.agents/skills/feature-map/SKILL.md` 同步更新切片，并确保 `pnpm map:check` 全绿。
4. 相关唯一真源：
   - 领域术语表：[CONTEXT.md](./CONTEXT.md)（有歧义先改这里）
   - 桌面视觉与交互规范：[desktop/DESIGN.md](./desktop/DESIGN.md)（所有界面改动强制遵守）
   - 产品顶层原则：[desktop/PRODUCT.md](./desktop/PRODUCT.md)

## 2. 高频命令

- **控制核心与运维**：
  - `pnpm start:center`（启动核心，读 `config/task-center.json` 或 `TASK_CENTER_CONFIG`；本机模板 `config/task-center.local.example.json`）
  - `pnpm center:health` / `pnpm center:backup` / `pnpm center:migrate` / `pnpm center:token rotate`（默认不踢已配对手机，`--all` 全量吊销）
- **桌面端与发版**：
  - `pnpm desktop:dev` / `pnpm --filter agent-os-desktop build` / `pnpm desktop:build`
  - `pnpm app:deploy`（`scripts/ops/deploy-app.sh`：可选 `--pull`、签名构建、原子 `ditto` 部署、`codesign --verify`、平滑重启核心并验活 `/api/v1/health`）
  - `pnpm release <patch|minor|major|X.Y.Z> [--push]`（见 `.agents/skills/release/SKILL.md`，Tag 驱动触发 GitHub Release 自动发版与应用内自更新，零切分支）
  - `pnpm desktop:fonts`（下载本地 `Geist` / `Geist Mono` 字体满足 CSP `self`） / `pnpm desktop:icon`（从 `icon.svg` 重新生成应用图标）
- **构建、测试与防漂移**：
  - `pnpm build`（TypeScript 编译）
  - `pnpm test`（全量测试，含 `tests/feature-map.test.mjs` 机械防漂移校验）
  - `pnpm map:check`（快速校验零死链、100% 源码归属、Hub 锚点、隔离棘轮与体积预算）

## 3. 全局架构红线（不可违背）

1. **技术栈与凭证安全**：ESM only，Node 22+，pnpm；凭证只放 `.env`、macOS 钥匙串或 0600 覆盖文件，绝不硬编码、不提交、不回显。
2. **SQLite 唯一事实来源**：`src/task-center/db.ts` 迁移严格只追加、升级前备份；核心状态变更与事件同事务写入；单核心锁按进程启动身份防误抢。
3. **权限与多端隔离**：`bypassPermissions` 仅限本机 `executor: local` 可信仓库（绝不进入无人值守容器）；移动端令牌（`aos_dev_*`）在 `http.ts` 经 `isDeviceAllowedRoute` 机械拦截管理接口（`403 DESKTOP_ONLY`）；`/api/v1/*` 仅做向后兼容增量扩展。
4. **巨型 Hub 防膨胀**：`desktop/src/ui/cockpit.ts`、`src/task-center/{local-executor,store,http}.ts` 仅保留薄装配与接线，新领域状态机或大段 UI 必须落独立模块。
5. **单向依赖隔离棘轮**：严禁 Active 源码新增对 `deprecated-*` 域的相对 `import`；`docker/worker/agent-os-relay`、`docker/worker/local-snapshots.cjs` 与 `desktop/src/ui/usage-format.ts` 属 Active 运行时，移除历史包袱时不可误删。
6. **桌面端硬规范**：严格遵循 [desktop/DESIGN.md](./desktop/DESIGN.md)（苹果极简、90/10 中性色、Geist、4px 栅格、Reicon、真实浏览器/WKWebView 渲染验收）；严禁 `window.confirm` / `alert` / `prompt`；严禁对会话轮次加 `content-visibility: auto`。
7. **文档体积预算**：本文件由 `tests/feature-map.test.mjs` 锁死上限 **≤ 8 KB**——单功能细节、验证探针与领域踩坑一律下沉至对应 `docs/feature-map/features/*.md`，不再堆积在本文件。
