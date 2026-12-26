---
id: cockpit-mcp
title: 全 Agent 原生 MCP 管理与安全写回
status: active
group: cockpit
summary: 全量 33 个内置 Agent 的原生 MCP 能力矩阵、只读/可管理分级盘点、无损局部 TOML/JSON/YAML 写回、全链脱敏与双宿主桌面工作区
keywords: [mcp, toml, yaml, jsonc, redaction, optimistic-lock, admin-only, capabilities, adapters, skills]
owns:
  - src/task-center/mcp-toml.ts
  - src/task-center/mcp-file-io.ts
  - src/task-center/mcp-adapters.ts
  - src/task-center/session-mcp.ts
  - src/task-center/cockpit-mcp-routes.ts
  - desktop/src/ui/mcps.ts
  - desktop/src/ui/mcps-controller.ts
touches:
  - file: src/task-center/http.ts
    anchors:
      - handleCockpitMcpRoutes
      - /api/v1/cockpit/mcps
  - file: src/task-center/main.ts
    anchors:
      - LocalMcpCatalog
  - file: desktop/src/ui/cockpit.ts
    anchors:
      - data-capabilities-shell
      - data-mcps-pane-host
      - ensureMcpsCtrl
tests:
  - tests/cockpit-mcp-toml-io.test.mjs
  - tests/cockpit-mcp-catalog.test.mjs
  - tests/cockpit-mcp-http.test.mjs
  - tests/desktop-cockpit-mcp-dom.test.mjs
---

# 全 Agent 原生 MCP 管理与安全写回

## 1. 功能边界

- 面向 Armil 全部已注册 Agent（33 个内置预设 + 自定义/Registry 引擎）的原生 MCP 盘点、已验证原生启停，以及已验证用户级配置的增/改/删，与 [技能与斜杠命令](./cockpit-workbench-and-inputs.md) 共用左侧栏「技能与 MCP」入口。
- 严格区分 **可管理（`managed`）**、**只读盘点（`readonly`）** 与 **不支持原生配置（`unsupported`）** 三层能力矩阵，不以空列表伪装不支持，不为无原生开关的引擎（如 Claude Code `~/.claude.json`）用删除暂存模拟启停。
- 项目级与插件级 MCP 首版默认只读；不接管明文 ACP 运行时注入、不新增跨 Agent 自动同步、不改变现有多账号目录隔离语义（盘点期绝不调用有副作用的 `prepareAccountEnvironment()`）。

## 2. 架构不变量与防漂移红线

1. **全路由 Fail-Closed `admin-only`**：`/api/v1/cockpit/mcps*`（含 `GET` 与 `refresh`）不在移动端/远端桌面白名单放行，`mobile_cockpit` 返回 `403 DESKTOP_ONLY`，`remote_desktop` 返回 `403 HOST_ADMIN_ONLY`，路由内部再做 `auth.kind === 'admin'` 纵深校验；桌面端非本机管理员零发包。
2. **全链脱敏与凭据改向防护**：`env`、`headers`、URL 用户信息/敏感查询参数、`args` 凭据标志与诊断消息一律脱敏（仅 `${ENV_VAR}` 引用原样展示）；编辑态使用显式 `keep | replace | remove` 三态，修改 `command`/`url`/`transport` 且保留旧凭据时强制 `confirmCredentialRetarget` 确认。
3. **无损局部编辑与并发乐观锁**：按真实物理文件（`realpath`）进程内串行加锁，提交前比对内容 SHA-256 指纹（冲突返回脱敏 `409 MCP_CONFIG_CONFLICT`，不泄露文件内容），使用同目录 `O_EXCL` 临时文件 + `fsync` + 写后语义校验 + 权限收紧（默认 `0600`）原子替换；TOML 解析失败、重复键、注释 JSONC 或顶层 dotted/inline 写法自动降级只读，绝不按空文件覆写。
4. **内部协作保留边界与登录态零误判**：硬拒绝创建/修改/删除 `armil-collab` 及写入 `YANSHI_COLLAB_*` 环境变量；`cli-scanner.ts` 仅凭实际 OAuth 字段而非单纯文件存在判定登录态，新增 MCP 配置文件不得导致未登录账号被误报为已登录。
5. **双独立子宿主隔离**：桌面端 `[data-skills-pane-host]` 与 `[data-mcps-pane-host]` 物理分离，`skillVersion` 后台刷新绝不清空 MCP 编辑草稿或打断 IME；删除采用界面内二次确认，严禁 `window.confirm`。

## 3. 端到端代码导航

- **声明式能力矩阵与配置编解码**：
  - `src/task-center/mcp-adapters.ts`：33 个内置预设（18 `managed` + 15 `readonly`）与自定义引擎降级声明（含格式、传输、原生开关、重启生效时机、账号共享策略、项目/插件只读路径）。
  - `src/task-center/mcp-toml.ts`：零依赖 TOML 1.0 扫描器与局部块编辑器，支持带引号/含点服务名、非连续子表、注释保留与写后语义不变式校验。
  - `src/task-center/mcp-file-io.ts`：`withConfigFileLock`、内容指纹快照、`McpFileConflictError` 与 `atomicWriteConfigFile`。
- **核心编排与 HTTP 路由**：
  - `src/task-center/session-mcp.ts`：`LocalMcpCatalog`（快照聚合、YAML/JSON/TOML 读写、三态凭据合并与改向守卫、路径白名单）。
  - `src/task-center/cockpit-mcp-routes.ts`：5 个 HTTP 路由（`GET /api/v1/cockpit/mcps`、`POST /refresh|/toggle|/upsert|/delete`）及无副作用引擎清单组装；`src/task-center/api-contract.ts` 定义全部 Zod 契约与 `health.capabilities.mcpManagement`。
- **桌面 UI**：
  - `desktop/src/ui/mcps.ts`（纯 HTML 视图渲染）与 `desktop/src/ui/mcps-controller.ts`（独立控制器）；`desktop/src/ui/cockpit.ts` 仅薄挂接 `[data-capabilities-shell]` 与懒加载 `ensureMcpsCtrl()`。

## 4. 运行时如何到达

- 启动核心（`pnpm start:center`）与桌面端（`pnpm desktop:dev`），点击左侧深墨锚轨「技能与 MCP」图标，在顶部 `[技能 | MCP]` 分段切换进入 MCP 管理。
- 默认「已启用」视图聚合展示已启用的 Agent 及其 MCP 服务，可切换「全部已检测」查看只读或不支持原生配置的引擎；点击「添加 MCP」或条目「编辑」进入右侧表单，删除走「删除 → 确认删除」两步内联确认。

## 5. 如何驱动与验证

- **TOML 无损编辑、乐观锁与目录单测**：
  ```bash
  ./node_modules/.bin/tsx --test tests/cockpit-mcp-toml-io.test.mjs tests/cockpit-mcp-catalog.test.mjs tests/cockpit-cli-scanner.test.mjs
  ```
- **HTTP 权限隔离与契约单测**：
  ```bash
  ./node_modules/.bin/tsx --test tests/cockpit-mcp-http.test.mjs
  ```
- **桌面双宿主 DOM 与草稿隔离单测**：
  ```bash
  ./node_modules/.bin/tsx --test tests/desktop-cockpit-mcp-dom.test.mjs
  ```
- **真实渲染验证点**：按 `desktop/DESIGN.md` 在 Chrome/WKWebView 验证亮/暗模式、1280px 宽窗与 600px 窄窗堆叠、多 Agent 徽标换行及 409 冲突条与三态凭据行对齐。

## 6. 活坑记录

- **响应式 `@media` 放在基础样式之前被层叠覆盖** → 600px 窄窗 `.mcp-split` 无法自动切换为上下堆叠且 `.mcp-row-info` 的 `flex-basis: 220px` 在纵排时被拉伸为 220px 高度 → MCP 媒体查询必须置于全部 `.mcp-*` 基础规则之后，并在窄窗重置 `.mcp-row-info { flex: 0 0 auto; }`。
- **JSDOM 环境下 `instanceof HTMLInputElement` 抛出 ReferenceError** → Node 单测全局未暴露 `HTMLInputElement` 构造器 → `mcps-controller.ts` 与 `cockpit.ts` 判断复选框统一使用 `el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'checkbox'`（`tests/desktop-cockpit-mcp-dom.test.mjs`）。
