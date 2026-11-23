# 驾驶舱接入核实

日期：2026-11-20（Asia/Singapore）。对应设计 `2026-11-20-cockpit-design.md` 第 4 节。

## P3：Claude Code 真实环境下的审批路由（#194）

本机 Claude Code **2.1.311**，真实用户配置目录与现有 hooks，不经过 Pebrel 启动。审批探针的模型上游改为临时本地假服务；所有写入都在新建的临时目录，不修改用户配置。MCP 在探针中关闭，以免启动与核实无关的服务。

### 结论

1. **auto 下需要宿主回答的请求能走 stdio。** `--permission-mode auto --permission-prompt-tool stdio`，临时 `permissions.ask: [Bash]` 规则稳定触发 `can_use_tool`。拒绝后标记文件不存在，拒绝说明出现在 CLI 下一次实际模型请求的工具结果里；允许后文件存在，工具结果成功。这里核实的是显式 ask 路由，不将它当成 auto 风险分类器的判断测试。
2. **本机现有 hooks 没有抢走这组审批。** 保留用户配置中的 Pebrel（包括 `PermissionRequest`）、RTK `PreToolUse` 与 gstack `Stop`。4 次应交宿主的调用全部收到且只收到一次 `can_use_tool`，没有在宿主回答前执行。当前无需屏蔽 Pebrel hooks；其他机器与 hook 升级后重跑。
3. **运行中切换生效。** 同一进程依次 `auto → default → dontAsk → auto`，控制响应回报新模式；default 下显式 ask 仍交宿主，dontAsk 下直接拒绝、不发宿主审批，切回 auto 后再次交宿主。2.1.311 的 help 将手动模式列为 `manual`，但控制协议仍接受 `default`；不能仅凭 help 改掉 PC-07 已用的协议值。
4. **真实模型的 4 轮状态行核对通过。** 用用户当前模型配置、不提供工具，依次给出“计算”“先问变量用途”“提供用途后命名”“再先问用途”四条输入，最后一行分别为 `状态：完成`、`状态：等你回答`、`状态：完成`、`状态：等你回答`。这足以采用状态行约定；缺行和错行仍按设计保留“等你”回退与手动更正。

### auto 的两类拒绝需要分开

显式 ask 规则触发的审批，和 auto 风险分类器拦下的操作不是同一条路径。Claude 官方说明 auto 的分类器会主动放行或阻断操作，在 SDK/print 里不能把每次分类器阻断都当成一次待人审批。实现只根据收到的 `can_use_tool` 生成审批卡片；直接拒绝留在工具结果中，权限模式仍可切换，不把拒绝伪装成等待宿主回答。

参考：[Claude Code 权限模式](https://code.claude.com/docs/en/permission-modes)、[Agent SDK 权限](https://code.claude.com/docs/en/agent-sdk/permissions)。探针没有替换或模拟用户真实的 auto 风险分类器，也没有核实长任务、压缩或子代理后的状态行遵循度。

### 重跑

```sh
# 本机真实 hooks + 假模型：5 轮、10 次本地模型请求，默认不触及真实模型
node scripts/probes/cockpit/claude-permissions.mjs --output /tmp/cockpit-p3.json

# 明确调用用户当前配置的真实模型：4 个短轮次，不提供工具
node scripts/probes/cockpit/claude-status.mjs --live --output /tmp/cockpit-status.json
```

探针只输出版本、hook 来源种类、模式与文件结果、状态行。完整提示词和鉴权信息不写入报告。CLI 升级后先重跑。

## CK-05：Claude 原生轮次快照边界

2026-11-21，本机 Claude Code 2.1.311 已用 `scripts/probes/cockpit/claude-snapshot-boundary.mjs` 核实：relay 通过原生 initialize 注册 UserPromptSubmit 回调，处理完成行并保存 tree 后才允许下一轮开始。探针使用临时 HOME、临时 worktree、localhost-only macOS sandbox 和本地假模型；第一轮 Stop 期间提前送入第二条输入并等到 ack，然后暂停自己创建的 relay 两秒。第二次模型请求仍等待回调；恢复 relay 后两次完成对应 FIRST / SECOND 两棵不同 tree。没有访问真实模型或其他用户会话。

`scripts/probes/cockpit/claude-session.ts` 另保留真实用户 hooks，核实首轮两个输入仍属同一轮、补充进入实际假模型请求，以及提问、回答、验收。此次为 7 次本地请求。该探针只验证输入与快照传输，固定 default + 临时 Bash allowlist，并检查命令实际执行及返回标记；此前 auto 分类器被假模型拒收时出现的快速结束不能用来判断追加语义。生产默认模式与上文 P3 的 auto 路由结论不变。

```sh
pnpm build && node scripts/probes/cockpit/claude-snapshot-boundary.mjs
pnpm exec tsx scripts/probes/cockpit/claude-session.ts
```

核心停机期间，relay 的原生回调仍独立工作。单元 / 集成回归另覆盖 Claude 完成行与下一次 callback 同 chunk、ACP 队列与 cancel、ledger 保存失败时停止自己的 CLI；两种路径均未据假 CLI 推定真实桌面窗口已验收。

## P1 / P2

### P1：agy ACP 假模型烟测（部分）

本机 `agy 1.5.12` 的 `acp` 在 macOS sandbox 内完成 `initialize → authenticate(gemini-api-key) → session/new → session/set_mode(accept-edits) → session/prompt`。`GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:9001` 生效，假模型实际收到两次 `streamGenerateContent` 请求（一次标题、一次提示）；sandbox 只允许本机 fake-model，未调用真实模型或公网。完整请求结果为 `end_turn`，ACP 回报模式为 `default / accept-edits / plan`，`session/set_mode` 返回成功并产生 `current_mode_update`；该烟测没有触发工具审批。

重跑：

```sh
node scripts/probes/cockpit/agy-fake-smoke.mjs
```

控制探针 `node scripts/probes/cockpit/agy-acp-controls.mjs` 在同一 sandbox 与 fake model 下补充了部分结论：两个并发 `session/prompt` 都返回 `end_turn`，请求日志显示为连续的独立模型请求（按排队处理，不并入同一请求）；`session/cancel` 使当前 prompt 返回 `stopReason: cancelled`，ACP 进程仍存活，随后 prompt 能返回 `end_turn`；`session/request_permission` 收到两次，分别按 `allow_once` 与 `reject_once` 回答。为 sandbox profile 补上 `pseudo-tty`、`/dev/ptmx` 和 `com.apple.sandbox.pty` 规则后，允许的 `run_command` 实际创建了 `permission-result.txt`，拒绝的调用没有创建文件；网络仍只允许 localhost fake-model。

运行中模式切换也已通过假模型核实：第一条无工具 prompt 仍在执行时，`session/set_mode(accept-edits)` 返回，并产生 `current_mode_update`；下一条 `write_file` 在 worktree 内成功创建文件，没有触发 `session/request_permission`。切回 `default` 也收到模式更新。此项证明 1.5.12 的运行中模式变更作用于后续文件写入；未测试 `accept-edits` 对命令的批准策略（命令在 default 下按既有探针需要审批）。

### P1：会话恢复与 CLI 共用记录

`node scripts/probes/cockpit/agy-acp-session-load.mjs` 在本机 `agy 1.5.12` 上通过 macOS sandbox 运行。探针为每次运行创建临时 HOME、worktree 和 `settings.json`（`modelProvider: gemini`），将 ACP 与顶层 CLI 的请求都限制到 localhost fake-model，完成后删除临时目录。Gemini API key 的 provider 设置与 stream-json 输入格式按 [Antigravity CLI 官方文档](https://antigravity.google/docs/cli/headless/) 配置。

- **ACP 恢复同一工作目录：通过。** 第一个 ACP 进程创建会话并发出 `P1-LOAD-FIRST-CODEWORD` 后退出；新 ACP 进程对同一 session 执行 `session/load`，随后模型请求同时含 `P1-LOAD-SECOND-CODEWORD` 和首轮标记。RPC 返回 `end_turn`。
- **其他 cwd：历史可加载，工具目录固定在会话创建目录。** 隔离探针让 ACP 进程从原 `worktree` 启动但以 `other-worktree` 调用 `session/load`，随后再反向让进程从 `other-worktree` 启动、以原 `worktree` 调用 `session/load`。两次 RPC 都成功，首轮历史都被带回；假模型分别要求 `run_command` 执行 `pwd -P > cwd-probe.txt`，两个组合都只在会话最初创建的原 `worktree` 产生文件，且内容与该目录一致。当前版本的工具执行目录因此由已保存的会话创建目录决定，不由本次 `session/load.cwd` 或 ACP 进程 cwd 改写。该结论限本机 `agy 1.5.12` 与临时 ACP 会话；生产接回仍应传原 worktree 并检查路径。
- **`agy --conversation <id>`：同一隔离存储下恢复历史。** 顶层 CLI 只设置 `GEMINI_API_KEY` 时会进入 OAuth；按官方设置在临时 `~/.gemini/antigravity-cli/settings.json` 写入 `modelProvider: gemini` 后，CLI 退出码为 0，5 条 stream-json 记录中最终状态为 `SUCCESS`。fake-model 实际收到 CLI 请求，正文含 ACP 的首轮与第二轮标记。该结论适用于本机 1.5.12、直接 CLI 与 ACP、同一临时 HOME / 默认存储；没有验证 magpie 启动或 Antigravity 桌面端。

补充（2026-11-21）：同一隔离 HOME 下可观察到 `.gemini/antigravity-cli/conversations/<sessionId>.db`，以及 `brain/<sessionId>/.system_generated/logs/transcript_full.jsonl`。JSONL 以 `USER_INPUT` / `PLANNER_RESPONSE` / `GENERIC` / `SYSTEM_MESSAGE` 记录轮次，`created_at` 为秒精度 UTC 时间，`step_index` 在恢复后的记录中继续递增。工具调用项为 `{ name, args }`，已观测的单工具结果在后续 `GENERIC.content` 中，没有 call id。驾驶舱现已接入补读；交出 / 接回用 step index 截取边界，同秒输入不会被时间比较漏掉，无法关联的多工具结果独立保留。

`pnpm build && node scripts/probes/cockpit/agy-acp-session-load.mjs --check-parser` 使用生产解析器检查本次隔离探针的原生 transcript：5 轮均读出（首轮写文件、恢复后的两轮 cwd 对照命令和 CLI 续接），工具输入与完整结果保留，最终回复不重复进入过程。探针先用 `lsof` 确认 9001 的监听 PID 属于本次 fake-model，再启动 ACP；默认报告仍只输出字段、类型、大小与状态元数据，不输出完整 transcript；9001 已占用或无法确认空闲时拒绝启动。

活跃写入方另做了隔离观察：ACP 新建和完成一轮但进程仍存活时没有 `presence/<sessionId>.lock`；顶层 CLI 运行时能观察到该文件，但本次 `lsof` 采样没有得到持有者。因此 presence 文件存在性不能用于判断全部 ACP / CLI 写入方互斥；argv 也不能识别不含 session id 的 ACP。当前 macOS 接回保护改为检查 conversation SQLite DB 的 `lsof` 持有者，覆盖这类外部 ACP 进程；Antigravity 桌面端共享仍未核实。

2026-11-21 补强接回保护：macOS 上 `LocalStageExecutor` 按 session id 检查 `.gemini/antigravity-cli/conversations/<id>.db`、`-wal` 与 `-shm` 的 `lsof` 持有者。隔离回归用一个不含 session id 的外部进程打开 DB，接回被拒绝；进程退出后检查恢复为可用。该机制只在能明确识别外部 PID 时阻止接回；`lsof` 无法检查或 PID 启动身份无法核实时同样保守拒绝。它不宣称 Antigravity 桌面端共享已完成核实。

### P1：stream-json 对比

`node scripts/probes/cockpit/agy-stream-json.mjs` 在同一 localhost-only fake-model 约束下，通过临时 HOME 的 `modelProvider: gemini` 启动顶层 CLI，并在第一条模型请求仍延迟时写入第二条 NDJSON `user` 事件。`agy 1.5.12` 将两行分别处理为成功轮次，第二个模型请求保留首轮上下文。扩展探针再让假模型返回写入临时文件的 `run_command`：`--mode default` 输出 `step_update` 工具错误 `permission check failed ... user denied permission`，没有可供驾驶舱回答的审批请求，也没有创建文件。它不能提供已核实的宿主审批往返。

同一探针在 fake-model 延迟期间向 CLI 发送 `SIGINT`：agy 输出 `result.status: ERROR`、`error: interrupted`、`finished_reason: interrupted`，随后进程以退出码 1 结束；同一进程不接受后续提示。对照 ACP，`session/cancel` 返回 `stopReason: cancelled` 后进程仍活着，下一条 prompt 成功。`SIGINT` 是本探针验证的 stream-json 中断方式；未据此推断未公开控制消息。

### P1：Magpie 与 ACP 的模型选择、历史共用

`node scripts/probes/cockpit/agy-magpie-session.mjs` 使用本机 Magpie 0.1.4629、agy 1.5.12、临时 HOME 与 localhost-only fake gateway。Magpie 的隔离环境命令报告临时配置中选择了 `magpie/ck07/first`，且 ACP 创建了标准 conversation 数据库和 transcript；同一 session 的新 ACP `session/load` 与 `magpie agy run --conversation ... -p` 都读回前序 ACP 历史。

模型选择没有沿 ACP 路径传递：ACP `session/new` 只公布内置 Gemini 模型，当前值为 `gemini-3.1-pro`；`session/set_config_option` 传入 Magpie 自定义模型返回 `-32602`。直接 `agy --model <custom> acp` 与 `magpie agy run --model <custom> acp` 的实际 fake-gateway 请求仍使用内置模型名；对照之下，Magpie 顶层 `-p` 请求使用 `ck07/first`。本探针验证的是 CLI 发给本机 gateway 的请求模型名，没有调用真实模型或验证 Magpie 上游最终路由。

**P1 协议判断：CK-07 保留 ACP。** 它能把工具权限请求交给宿主、只取消当前轮并保留进程、运行中切换模式；stream-json 在已测路径中没有宿主审批回调，`SIGINT` 会结束整个 CLI。这个选择解决控制与审批路径，不代表 Magpie 当前选定模型已经可用于 ACP。CK-07 的 Magpie 模型选择验收仍未满足；Antigravity 桌面端是否共享会话，以及 Magpie / ACP 的其他活跃写入方互斥仍待核实。真实账号或模型探针如有必要，需先取得用户同意。

驾驶舱实现不推断模型来源：`agy-live.ts` 只把 ACP `session/new` / `session/load` 的模型 `configOptions` 与 `config_option_update` 记录为运行时模型，`SessionSchema` 以 `source: acp` 返回；ACP 没有报告时桌面显示「ACP 未报告模型」。因此上述 Magpie 选模未通过的结论不会被 Agent 配置或顶层 CLI 的选项掩盖。

重跑：

```sh
node scripts/probes/cockpit/agy-stream-json.mjs
node scripts/probes/cockpit/agy-magpie-session.mjs
```

探针输出只保留退出码、状态、轮数与历史标记判断，不输出认证 URL、完整 CLI 工具清单或模型配置。没有使用真实账号、真实模型或公网请求。


### P2：Codex 桌面端可见性

2026-11-21 已完成机器可核实的隔离部分。本机版本为 `codex-cli 0.171.0`；`node scripts/probes/cockpit/codex-session.mjs` 用临时 HOME / CODEX_HOME、本地 fake-model 与 macOS sandbox，只允许访问 localhost:9001，未使用真实模型或用户会话。脚本核对 `thread/start` 的有效 provider / model 为假服务配置，所有临时进程与文件由脚本清理。

- **审批策略按下一轮生效。** 同一线程依次 `on-request → never → on-request`：第一轮要求越过 workspace-write 写入临时 worktree 外的文件，收到宿主审批、允许一次后文件确实存在；never 轮没有审批回调、目标文件不存在；切回 on-request 后再次询问，拒绝一次后文件仍不存在。
- **app-server 与 CLI 共享隔离历史。** 第一个 app-server 停止后，`codex exec resume <id>` 的实际 fake-model 请求包含最初的标记；CLI 正常完成并退出后，新的 app-server `thread/resume` 继续同一 id，实际模型请求包含 CLI 新增标记。交互式 `codex resume` 与 ChatGPT 桌面端仍待确认。
- **活跃写入方互斥。** 第一个 app-server 空闲但仍持有线程时，第二个 app-server 的 `thread/resume` 返回 `-32600`，原因为 `already has an active writer`；没有对第二个进程发 prompt。退出第一个写入方后 CLI 和新 app-server 均能恢复。此结论限本机 0.171.0。
- **终端补读的字段落点。** 临时 CODEX_HOME 生成一份 rollout JSONL，外层时间戳均可解析。记录同时含 `response_item` 和 `event_msg:item_completed`；后者使用 `UserMessage`、`AgentMessage`、`CommandExecution` 等 PascalCase item。function_call 的 arguments 是字符串，function_call_output 以 call_id 关联；不要同时导入两套表示而重复显示工具或文字。

`pnpm build && node scripts/probes/cockpit/codex-session.mjs --check-parser` 进一步核实生产解析器：7 个实时轮次、9 个 rollout 轮次，运行中 steer 的两条输入仍属同一轮，interrupt 后进程存活并能继续；已返回的工具输入输出完整保留。被策略直接拒绝、未广播 item 通知的调用从同一 rollout 按已知 turn id 补齐；重复表示只留一个工具。只有文本结果而没有执行状态时不猜成功。

追加 / 打断使用延迟假模型响应作为运行中的控制点。外层 macOS sandbox 会拒绝再次应用 Codex 的内层 sandbox（`sandbox_apply: Operation not permitted`），因此普通工作区命令的双层沙箱执行没有作为本探针的通过条件；工具执行证据来自前述经审批的临时文件写入。真实桌面窗口内的执行仍待验收。

首次受限探针曾在没有到达 fake-model 的情况下停在 `waiting for network`。当前脚本仅对子进程设置 localhost 的 NO_PROXY，关闭系统代理发现 / 回退及无界重试，仍保留外层 localhost-only 网络限制；这组设置下完整探针通过，没有修改用户全局配置。

尚待 HITL：app-server 创建的会话能否在 ChatGPT 桌面端历史里看到、在那里继续后能否接回。临时 CODEX_HOME 的机器核实不能替代这两项。P2 保留为部分完成；CK-06 已接入本机执行器并通过自动通路核实，当前提供终端 resume 命令，ChatGPT 桌面入口按共享核实结果再定。

## CK-11：长会话数据获取与 UI 负载

2026-11-21，核心与桌面端补齐了长会话的数据层分页：驾驶舱轮询 `/api/v1/cockpit?history=summary&limit=10` 时每个会话只返回最近一页，并附 `totalRounds` / `nextBeforeRound`；桌面端滚到历史顶部后调用 `/api/v1/stages/:id/session-history?attempt=…&beforeRound=…&limit=10`，将旧页合并进当前会话。对未支持查询参数的旧核心，客户端仍按完整 `rounds` 做本地分页。

`LocalStageExecutor.session()` 以阶段状态、日志、inbox、审批、快照、进程回执和终端 transcript 的文件版本组成缓存签名。未变化的轮询复用同一个解析结果；日志或控制文件变化时才重新解析。核心回归覆盖摘要只取最近页、旧页游标和缓存命中 / 失效；桌面 DOM 回归覆盖旧页加载后摘要轮询仍保留已加载历史，以及新轮次推进摘要页时仍保留被挤出的旧摘要轮次。本轮发现并修复刷新与分页缓存分别使用 stage id / work item id 的键不一致。合成 30 轮 × 200 工具调用与 30,000 行输出仍只在首屏挂最近 10 轮、折叠输出懒加载。

真实 Tauri/WebKit 窗口的滚动与性能仍需 HITL；以上服务端与 DOM 证据不替代真实窗口检查。

## 三引擎会话级模型选择与运行中切换核实

2026-11-23 通过 `node scripts/probes/cockpit/session-models.mjs` 在隔离临时 HOME / CODEX_HOME、localhost-only 假模型服务与 macOS sandbox 下实测本机三个 CLI 二进制，未访问外部网络或真实计费模型：

- **Claude Code**：`--verbose -p --input-format stream-json --output-format stream-json --model sonnet` 启动后，`control_request initialize` 返回 5 个可选模型；首轮实际请求 `body.model` 为 `claude-sonnet-5-5`。随后发送 `control_request set_model`（`model: "haiku"`），收到 `subtype: "success"`（`model: "claude-haiku-5-5"`），次轮 `/v1/messages` 请求即时切换为 `claude-haiku-5-5`。
- **Codex (`app-server`)**：`model/list` 返回 11 项模型；`thread/start` 传入 `model: "probe-model-one"`，首轮 `/responses` 请求发出 `probe-model-one`；次轮 `turn/start` 传入 `model: "probe-model-two"`，次轮 `/responses` 请求切换为 `probe-model-two`。
- **agy (`acp`)**：`session/new` 返回 8 个模型 `configOptions`（`currentValue: "gemini-3.1-pro"`）；调用 `session/set_config_option` 切换为 `gemini-4-neon`，返回更新后的 `configOptions` 并收到 `config_option_update` 通知；传入未知模型 `'nonexistent-model-probe'` 返回 JSON-RPC `-32602` 且会话进程维持可用（未崩溃，后续 `session/prompt` 仍正常返回 `end_turn`）。

桌面端 UI 控件在真实打包应用窗口里的交互手感仍待 HITL 确认。

## 驾驶舱会话附件与三引擎原生图片送达核实

2026-11-23 通过 `node scripts/probes/cockpit/attachments.mjs` 在隔离临时 HOME / CODEX_HOME、localhost-only 假模型服务与 macOS sandbox（Codex / agy）下实测本机三个 CLI 二进制，未访问外部网络或真实计费模型：

- **Claude Code**：`stream-json` 用户消息所附 base64 `image` 块实际进入 `/v1/messages` 请求；启动传入 `--add-dir <attachmentsDir>` 后，`Read` 读取工作区外附件目录中的文件直接返回文件内容（`ATTACH_PROBE_DOC_MARKER_42`），未触发 `can_use_tool` 审批请求（`permissionRequests: []`）。
- **Codex (`app-server`)**：在 `sandbox: "workspace-write"` 下，`turn/start` 传入工作区外附件目录的图片 `localImage` 路径，实际 `/responses` 请求体包含 `input_image` 与 base64 PNG 数据。
- **agy (`acp`)**：`initialize` 响应 `agentCapabilities.promptCapabilities.image` 为 `true`；`session/prompt` 传入 `{ type: "image", mimeType: "image/png", data }` 后返回 `end_turn`，实际 `:streamGenerateContent` 请求体包含内联 base64 PNG 数据。

桌面端真实打包窗口内的 Finder 拖放、`⌘V` 截图粘贴、图片查看与文件下载交互仍待 HITL 确认。
