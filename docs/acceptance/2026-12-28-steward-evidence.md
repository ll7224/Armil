# 管家 ST-06 · 可信检查回执与验收依据

**可用范围：本机管理员，本机隔离验证通过。** 本片严格只判定、不代验（ST-08）、不自动派发（ST-04）、不自动返工（ST-07），绝不执行 AI 自述报告里的测试命令，也不调用真实收费外部模型。

## 1. 界面与三项目实测路径

1. **实测失败时精准定位缺口**：在隔离项目 Relay 中固定黑盒重启复现检查（必需用例「已答不再问」「未答仍可操作」+ 纳入 `.gitignore` 忽略产物 `dist/app.bundle.js`）。在旧实现仅修好第一项、漏掉第二项时运行受信检查，[实测失败视图](2026-12-28-steward-evidence/evidence-fail.png)主区仅露一句结论且保持正在编辑的约定 `<details>` 展开与草稿不变；右侧「验收依据」抽屉顶部明确列出未满足缺口，逐条要求精确区分第一项「实测通过」与第二项「失败（`Expected values to be strictly equal: 0 !== 1`）」。
2. **修复后黑盒实测通过与受控出处**：修复 `app.mjs` 后重新运行受信检查，[实测通过视图](2026-12-28-steward-evidence/evidence-verified.png)标为「实测通过 · 待你验收」（不显示「管家已验收」），点击受控 `refId` 按钮可只读预览原始 JSON 回执（含 `adapter: "node_test"`、`isolationLevel: "isolated_blackbox"`、`driverDone: true` 与 SHA-256 校验），历史区同时保留先前失败记录的当时结论与「已过期」现态。
3. **改写被忽略产物立即过期**：直接改写 `.gitignore` 忽略的 `dist/app.bundle.js` 并点击「重新核对」，[产物变更过期视图](2026-12-28-steward-evidence/evidence-stale.png)主区结论与右侧抽屉同步切为「旧核验证据已过期」，同时保留原版本标识（`31fdd4b8`）与当时结论（`verified`）。
4. **窄窗暗色与回跳原轮次**：[600×820 2× 暗色覆盖抽屉](2026-12-28-steward-evidence/evidence-narrow-dark.png)零横向溢出，按 `Esc` 逐级收起抽屉并将焦点还原至对应「验收依据」按钮；点击「到原会话 · 第 N 轮」跨页拉取 `sessionHistory` 并仅在 `[data-session-log]` 内定位目标轮次，存在未保存工作台改动且取消确认时丢弃跳转。

## 2. 防伪与边界核验矩阵

| 风险 / 反例 | 实际验证结果 |
|---|---|
| 测试进程加载时 `process.exit(0)` / 向 `stdout` 伪造 runner 帧 / 空回执 | 均被核心自带 `steward-node-test.cjs`（`stdin` 传参 + fd 3 带 `nonce` 管道 + `driver:done` 终结帧）拦截，不得为 `verified` |
| 同进程被测代码篡改共享 `node:assert` / 多行 `import` / 反射加载 / 字符串代码生成 / `SIGUSR1` 调试器注入 | 静态分析 + 驱动内 `module.registerHooks` 与 `process.getBuiltinModule` 运行期守卫双层兜底，加 `--disable-sigusr1` 与 `--disallow-code-generation-from-strings`；加载未锁定模块自动降级为 `in_process`（`cannot_auto_accept`） |
| 漏测必需用例 / 空串 `skip('')` / `todo('')` / 跳过套件 / `expectFailure` / `after` 钩子抛错 / 注册用例后的顶层抛错（ESM & CJS） / 用例后异步异常 / `exitCode=1` / AI 自述 / 免测理由 | 驱动严格按 `!== undefined` 判跳过/待办、计入跳过套件、捕获钩子/异步诊断异常、运行后复验入口模块捕获顶层抛错并保留非零 `exitCode`；所涉检查整份回执须本身 `verified` 才允许总体通过；`workspace_changed` 回执永久作废 |
| 两文件或单文件运行中途篡改测试/锁定辅助文件 / 只改检查名称 PATCH / 非 Git `working_tree` 未确认 | 黑盒检查保持真实工作区路径（不破坏 `import.meta.url` 语义），由驱动内 `registerHooks.load` 直接从内存提供已固定基线内容（对 `import`/`require` 加载生效、不写盘 `$TMPDIR`）并逐文件启动前复查工作区锁定文件；仅改名称/启停不重算基线；非 Git `working_tree` 未传 `confirmWorkingTreeDiff=true` 返回 409 |
| 替换 `.gitignore` 忽略目录或文件 `dist` / 缺失声明产物 / 嵌套 Git 仓库 / 兄弟包修改 | 仓库根树快照 + 文件/目录递归 `artifactPaths` 哈希联合折叠，缺失产物判 `incomplete`，嵌套 Git/子模块列为缺口且 `cannot_auto_accept`，多检查各自独立计算版本互不误过期 |
| 检查定义引用 `.env` / `prod.env` / `.envrc` / 软链接 / 命名管道 FIFO / `.ts` 测试文件 | 逐段路径拒绝符号链接与敏感凭据路径、`lstat` + `O_NONBLOCK` 立即拦截 FIFO（400 不挂起）；首版仅支持 JS 测试（`.ts` 返回 400） |
| 停用再启用 / 先取消勾选再隐藏重加 / 原文件被覆盖且快照 ref 被删 / 在途撤权与「重新核对」合并 | 触发器随 `steward_access` 删除清理定义；旧引用返回 404 不复活；`GET /evidence` 合并前后双验权且「重新核对」带 `?fresh=1` 跳过旧在途请求；内容变更或已清理返回 `{ available: false }` |
| 检查运行中并发发起 / 同 `requestId` 并发 / `detached` 孙进程继承 stdio 超时 / 活跃子会话 / 核心重启 | 全局并发 1（同 `requestId` 幂等、不同 409，失败不留孤立 ref）；`exit` + 短宽限期强杀进程组并销毁管道快速释放名额；活跃子会话即时中止；重启遗留 `running` 标 `interrupted` |
| 主区缓存与抽屉一致性 / 切换托管项 | 列表按全部启用检查取最差结果且未实时核对前不输出 `verified`；切项立即清旧报告并中止旧引用；多检查抽屉各自提供 `data-check-id` 运行按钮 |
| 移动设备或远端转发访问新增检查/证据/引用接口 | 全部返回 403 且 SSE 不泄漏 |
| 响应式断点 `820` / `821` / `1279` / `1280` 与左右栏占用分离 | `820px` 覆盖不折叠、`821/1279px` 分栏自动折叠、`1280px` 不折叠；后台工作台占用左栏时关闭管家抽屉不错误展开 |

## 3. 性能基线前后对照（隔离样本）

| 指标 | ST-06 前基线 | ST-06 后实测 | 说明 |
|---|---:|---:|---|
| 60 文件 Git 目录树快照 | 44.82 ms（同步） | **40.99 ms**（异步） | `captureStewardTreeAsync` 不阻塞事件循环 |
| 60 文件非 Git 目录快照 | 6.23 ms | **2.80 ms** | 独立 `_steward-fs-snaps` 目录，不挤占协作 200 份上限 |
| `GET /api/v1/steward/mandates` | — | **1.46 ms** | 列表只读 SQLite 缓存摘要，零 Git/FS 采集 |
| 3 路并发 `GET /mandates/:id/evidence` | — | **68.30 ms**（快照采集 **1** 次） | 同会话在途请求合并，单次树透传 `assessDeliveryWithSnapshot` |
| 150 会话 `GET /steward/overview` 热读 | 3.60 ms（0 回放） | **3.35 ms**（**0** 回放） | `retain: false` 保持零回放缓存污染 |

## 4. 明确边界与未覆盖项

- **执行信任边界**：受信检查运行在当前本机系统用户身份下，按钮旁已显式告知「将以你的本机账号运行此工作区代码」。`receipt_sha256` 用于防损坏与一致性核验，不能防同系统用户下的恶意代码直接篡改本机数据目录；内存固定内容仅对 `import`/`require` 模块加载生效，若被测程序在运行中途修改工作区文件（包括检查通过 `fs.readFileSync` 直接读取的数据文件）并于结束前原样恢复，前后快照一致，无法仅靠起止快照察觉。
- **首版语言与入口范围**：因安装版 sidecar 不带开发依赖 `tsx`，首版仅支持原生 Node JS 测试文件（`.mjs` / `.cjs` / `.js`）；TS 测试须先编译为 JS 或标记为人工确认。固定检查定义与编辑逐条要求当前通过核心 HTTP 接口完成，桌面端抽屉仅展示、核对与触发运行，尚无图形化编排表单。
- **快照写对象说明**：`GET /mandates/:id/evidence` 不创建 Git ref、不污染回放缓存与协作快照池，但调用 `git write-tree` 仍会向仓库 `.git/objects` 写入未引用的松散树对象（可由常规 `git gc` 回收）。
- **未测环境**：真机 macOS WKWebView 与 Node 22 差异未在本轮实测（本轮在 Node v25.8.1 与隔离 Playwright Chromium 下验证）。
- **验证命令**：
  - `pnpm map:check && pnpm build && pnpm --filter agent-os-desktop build`
  - `node --import tsx scripts/probes/cockpit/steward-text.mjs`
  - `PLAYWRIGHT_MODULE=... STEWARD_EVIDENCE_SHOTS=docs/acceptance/2026-12-28-steward-evidence node --import tsx scripts/probes/cockpit/steward-evidence.mjs`
  - `PLAYWRIGHT_MODULE=... node --import tsx scripts/probes/cockpit/steward.mjs`
