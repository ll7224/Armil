# 驾驶舱 Agent 扫描接入、多账号管理与自动轮换验收记录（AP-01 ～ AP-06）

- **日期**：2026-12-02
- **关联设计**：[2026-12-02-cockpit-agent-discovery-and-account-pool-design.md](../superpowers/specs/2026-12-02-cockpit-agent-discovery-and-account-pool-design.md)
- **实施切片**：[2026-12-02-cockpit-agent-discovery-and-account-pool-slices.md](../plans/2026-12-02-cockpit-agent-discovery-and-account-pool-slices.md)

---

## 1. 自动化验证结论

| 切片 | 核心验证内容 | 自动化测试位置 | 状态 |
|---|---|---|---|
| **AP-01** | SQLite `v58`（`local_engines` / `local_accounts` / `local_project_account_policies` / `work_items.account_id` / `account_pinned`）、`0600` 原子受限密钥文件 `cockpit-account-secrets.json`、热更新 `EngineAccountRegistry`、`agents: []` 零配置冷启动与动态 `AgentRegistry`、SSE 事件广播 | `tests/cockpit-engine-account-registry.test.mjs` | 通过（5/5） |
| **AP-02** | 三家 Preflight `CliScanner`（Claude Code / Codex 复用 `codex-bin.ts` / agy 含 `magpie.app` 识别、禁用引擎零探测、宿主认证与安装提示）+ 三家隔离目录构造器（`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`HOME`+文件令牌，软链共享本地会话/技能，严格隔离凭据与 `lstatSync` 安全清理） | `tests/cockpit-cli-scanner.test.mjs`<br>`tests/cockpit-account-isolation.test.mjs` | 通过（2/2） |
| **AP-03** | 统一 `AccountAuthManager`（未修改原生 CLI `claude auth login` / `codex login` / `agy acp --login`、OAuth URL 捕获、PTY 输入输出兜底、取消清理与中转连通性检测）+ 全套 `/api/v1/cockpit/engines*` / `/accounts*` / `/login/:loginId*` / `/sessions/:stageId/switch-account` HTTP 路由与 OpenAPI 契约 | `tests/cockpit-account-auth.test.mjs`<br>`tests/cockpit-engine-accounts-http.test.mjs` | 通过（2/2） |
| **AP-04** | `AccountPoolSelector`（顺位粘性 / 剩余额度优先 / 预切阈值 / 项目 `pin`/`allowlist`/`blockRelays` / Claude 被动 429 冷却与到期自动恢复）、`LocalModelCatalog` 双维度 `(engine, accountId)` 探测与备用号串行节流（`concurrency=1` + 5 分钟缓存）、`LocalExecutor` 三家统一同对话原地切号（`reconcileAccountChange` + 副作用分级确认） | `tests/cockpit-account-pool.test.mjs`<br>`tests/cockpit-engine-accounts-http.test.mjs` | 通过（3/3） |
| **AP-05** | 桌面端左侧引擎浮层（卡片内快切下拉、池摘要、「管理账号 →」与「扫描 / 管理」）、独立「引擎与账号管理」全页视图（扫描、路径覆盖、ToS 门控自动轮换、账号排序/激活/解除冷却/删除、OAuth+PTY 与 API Key/中转双 Tab 弹窗）、会话头原地切号下拉与副作用轮换确认条 | `tests/desktop-cockpit-engines-accounts-dom.test.mjs` | 通过（2/2） |
| **AP-06** | 项目设置「账号策略（可选）」回填与脏检查热保存（未修改时不发冗余字段，保持既有兼容）、0 引擎冷启动新建页与浮层引导空态、零配置 `config/task-center.local.example.json` 与 `SETUP.md` BYOS / 合规边界文档 | `tests/desktop-cockpit-engines-accounts-dom.test.mjs`<br>`tests/desktop-cockpit-local-projects-dom.test.mjs` | 通过（AFK 全绿；真机 HITL 见第 2 节） |

### 构建与回归基线

- `pnpm build`（核心 TypeScript 编译）：**通过（0 errors）**。
- `pnpm --filter agent-os-desktop build`（桌面端 `tsc --noEmit && vite build`）：**通过（0 errors）**。
- Review 整改与回归覆盖（含 `local-codex` 首轮审查整改 + 交接后二次深度审计修复）：
  - **项目白名单防放宽**：删除被项目策略引用的账号改为返回 `409` 拒绝（绝不回退 `inherit`），并清理未锁定会话上残留的已删除账号引用；桌面端项目设置按 `dirtyEngines` 仅提交改动引擎且支持 `allowlist` 多选。
  - **轮换语义与同对话原地续接**：关闭自动轮换时严格使用显式指定账号不静默换号；开启自动轮换撞限额时，无副作用自动重建原消息重试一次，有编辑/命令副作用时停下经 `POST /api/v1/cockpit/sessions/:stageId/confirm-rotation` 核对后继续；三家跨号原生加载被拒时自动在原 stage/worktree 降级开新线程并保留排队输入；仅切换「锁定账号」勾选框时原地更新 `local.json.accountPinned` 而不中断运行中进程。
  - **凭据安全与校验收口**：SQLite `v59` 增加 `credential_slot` 与隔离暂存登录目录（核实身份后原子发布、`node-pty` 真实终端交互）；公开 `customEnv`/`config.headers` 拒绝凭据字段并自动迁移历史敏感项至 `0600` 密钥文件；`POST /engines/:engine/test` 与 `dryRun` 中转检测统一接入 `validateCommandArray` / `validateEnvRecord` / `validateSafeBaseUrl` / `validateHeaders`；删除账号阻断登录中/运行中/刷新中状态；完整补齐 OpenAPI 契约（`cockpit-account-contract.ts`）与 Magpie 候选命令填充。
- 自动化测试结论：
  - AP-01 ～ AP-06 专项测试（7 个新测试文件 + `tests/cockpit-idle-park.test.mjs` 16 条端到端含三家跨号降级、限额重试、副作用确认与同账号锁定保活）：**38 pass / 0 fail**。
  - 全仓 `pnpm test` 回归：**1161+ pass / 0 新增回归**（`tests/cockpit-restart-recovery.test.mjs` 存在既有本机 relay PID 回收竞态，前后两次单跑均分别通过）。

---

## 2. 真机 macOS Tauri + 真实三家 CLI HITL 核验清单（待本机人工确认）

以下涉及真实浏览器 OAuth 回调、真实本机 CLI 限额与系统钥匙串的场景需在真机打包应用中人工核验：

1. **零配置冷启动与扫描**
   - [ ] 使用 `config/task-center.local.example.json`（`projects: []`、`agents: []`）启动核心，确认无配置文件报错。
   - [ ] 打开驾驶舱左侧引擎浮层或新建页空态，点击「扫描 / 添加本机 CLI」，确认正确识别本机已安装的 Claude Code / Codex / agy 及版本。
   - [ ] 对未安装引擎验证安装指引显示，并测试手动填写自定义命令路径 + 连通测试。
2. **三家官方 OAuth 隔离登录与中转接入**
   - [ ] 分别对 Claude Code、Codex、agy 添加第 2 个官方 OAuth 账号：点击拉起系统浏览器完成授权；核实授权完成后账号入池且本机默认账号的 `~/.claude`、`~/.codex` 与 macOS Keychain 未被覆盖。
   - [ ] 若遇 SSO / 设备码，展开「终端输出与交互兜底」输入验证码确认可完成登录。
   - [ ] 添加一个 API Key / 自定义中转通道：先点「测试连通」成功再保存，确认 `<dataDir>/cockpit-account-secrets.json` 权限为 `0600` 且网络响应无明文密钥。
3. **同对话原地切号与限额自动轮换**
   - [ ] 在 Claude Code / Codex / agy 任一进行中或待验收对话的顶部下拉框切换账号，确认**不新开会话**，原 Worktree 与历史上下文保留并继续对话。
   - [ ] 首次开启「限额后自动轮换」确认弹出 ToS 风险确认框；确认开启后触发限额，核实无副作用自动切换续跑、已有编辑/命令副作用时停下等确认。
4. **项目级账号策略与多号节流**
   - [ ] 在某项目「⋯ → 项目设置…」展开「账号策略（可选）」，为某引擎勾选「固定账号」与「禁用中转」并保存，确认不重启核心即刻生效。
   - [ ] 配置 3 个以上账号时确认后台不会同时并发拉起多个备用号探测进程，手动刷新按串行队列依次探测。

---

## 3. 问题记录

（真机 HITL 时填写：现象 → 原因 → 处理。）
