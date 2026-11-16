# PC-07 接管前的 CLI 核实（#148）

PC-07 要让人从偃师进入执行会话、接手后再交还协调器。动手实现前，#148 要求逐一核验实际采用的 CLI 是否支持会话继续、运行中输入与受限交互，并选择公开且受支持的协议，不能因为 CLI 有 `resume` 命令就假定能在原进程里交互。本文记录 2026-11-11 的核实结果与它对 PC-07 设计的约束。

## 结论

| 能力 | Claude Code | Codex | Gemini CLI |
|---|---|---|---|
| 双向协议 | `-p --input-format stream-json --output-format stream-json`（Agent SDK 用的控制协议） | `codex app-server`（JSON-RPC，**标为 experimental**） | `gemini --acp`（Agent Client Protocol，公开标准） |
| 运行中追加输入 | ✅ 并入当前一轮：工具结束后的下一次模型请求带上「The user sent a new message while you were working」 | ✅ `turn/steer`（须带 `expectedTurnId`），并入当前一轮 | ⚠️ 只能打断：运行中再发 `session/prompt` 会取消当前一轮（工具记为中断），再按新消息开新一轮 |
| 只中断当前一轮、进程不退出 | ✅ 控制请求 `interrupt`，这一轮以 `error_during_execution` 结束，同一进程可继续 | ✅ `turn/interrupt`（协议中有，未单独实测） | ✅ `session/cancel` / 再发 prompt（这一轮 `cancelled`） |
| 工具审批交给客户端 | ✅ 须先发 `initialize` 并加 `--permission-prompt-tool stdio`，之后发 `can_use_tool`，等待允许 / 拒绝；只加 `--permission-prompts host` 时直接拒绝、不问 | ✅ `approvalPolicy: untrusted` 时发 `item/commandExecution/requestApproval`，回答 accept / decline 等 | ✅ 策略**没放行**的工具发 `session/request_permission`（allow_always / allow_once / reject_once）；策略放行的不问 |
| 跨容器恢复（会话目录保留） | ✅ `--resume <id>`，换工作目录也能恢复 | ✅ `thread/resume`，换工作目录也能恢复 | ⚠️ `session/load` 只能在**同一工作目录**恢复（会话按目录存放） |
| 会话目录不保留 | ❌ No conversation found | ❌ no rollout found | ❌ Invalid session identifier |
| 预先指定会话 ID | ✅ `--session-id <uuid>` | ❌ 由 `thread/start` 返回，需记录 | ✅ `--session-id <uuid>` |

三者都能做「结构化接管」：核心作为唯一的协议客户端，人经偃师发消息、批准或拒绝工具、中断当前一轮，不需要也不应该给人一个容器或宿主机终端。差别在于：Gemini CLI 不能把输入并进当前一轮，只能打断后重开；Codex 的协议还标为 experimental。

## 环境与方法

- Worker 镜像 `agent-os-worker:latest`。本机：Claude Code 2.1.314、Codex 0.166.0、Gemini CLI 0.66.0；服务器：Claude Code 2.1.318、Codex 0.167.0、Gemini CLI 0.66.0。Dockerfile 里 Claude Code 与 Codex 装的是 `latest`，所以两边版本不同。
- 每个实验一个新容器，断网（`--network none`）。容器内运行假模型（`scripts/probes/pc07/fake-model.js`），同时提供 Anthropic Messages、OpenAI Responses 与 Gemini streamGenerateContent，并把每个请求的正文写进日志。结论以 CLI **实际发出的模型请求**为准，不以 CLI 自己的输出为准。
- 假模型在用户消息含 `RUN-TOOL` 时要求执行 `sleep 6`，给「运行中」留出时间；追加的消息带 `STEER-2`，上一轮的暗号是 `CODEWORD-ALPHA`。
- Codex 容器加 Worker 用的 seccomp 规则，模型提供方沿用 Worker 命令的自定义提供方写法。
- 重跑：`scripts/probes/pc07/run.sh [镜像]`，约 2 分钟，最后输出 6 项核对。CLI 升级后先重跑，再对照本文。

## 逐项记录

### Claude Code

- **运行中输入**（E1）：第 1 条消息让模型执行 `sleep 6`，2.5 秒后在 stdin 写第 2 条。工具结束后的第 2 个模型请求里，第 2 条作为 system 消息出现（「The user sent a new message while you were working: …」），整个过程只出一个 `result`。
- **恢复**（E2）：第 1 个容器用 `--session-id` 跑一轮；第 2 个容器挂同一个家目录、在**另一个工作目录**里 `--resume`，请求里带着上一轮的问答。家目录换成全新的，报「No conversation found」。会话文件在 `~/.claude/projects/<工作目录编码>/<id>.jsonl`。
- **审批**（E3）：
  - 只加 `--permission-prompts host` 时，需要批准的命令直接以「needs approval」拒绝，不会问宿主。
  - 按 Agent SDK 的做法，先发 `{"type":"control_request","request":{"subtype":"initialize"}}`，并加 `--permission-prompt-tool stdio`，CLI 就会发 `can_use_tool`（带命令与建议的规则），一直等宿主回答。拒绝时，拒绝说明作为工具结果交给模型；允许时，命令照常执行。
  - `sleep` / `echo` 这类只读命令在 default 模式下自动放行，不会问。
  - 2026-11-14 补充核实（Claude Code 2.1.314，假模型、断网，`--allowedTools Read`、`--permission-prompt-tool stdio`）：`dontAsk` 下白名单外的 Bash 直接拒绝，**不会**发 `can_use_tool`；`default` 下白名单内的直接执行，白名单外的发 `can_use_tool`（带 `request_id`、`tool_name`、`input`、`permission_suggestions`），回答 `allow` + 原样 `updatedInput` 执行、`deny` + `message` 把说明作为工具结果交给模型。不发 `initialize` 也一样。运行中发 `control_request` / `set_permission_mode` 立即生效（回应 `{"mode": …}`），切回 `dontAsk` 后又直接拒绝。第三片据此只在接管期间切到 `default`，无人值守时行为不变；`scripts/probes/pc07/takeover-e2e.ts` 用真实执行器与转发进程把接管、审批、打断、交还整体跑了一遍。
- **中断**（E6）：`interrupt` 控制请求让正在跑的工具被拒绝、这一轮以 `error_during_execution` 结束；同一进程里再发消息，会话继续。
  - 2026-11-14 补充核实（Claude Code 2.1.314，同样用假模型、断网）：不发 `initialize`、或到打断前才发，`interrupt` 一样生效。日志里先出现带同一 `request_id` 的 `control_response`，紧接着是 `is_error: true`、`subtype: error_during_execution` 的 `result`。被打断后不再发消息、直接关闭 stdin，CLI 以退出码 1 结束；再发一条消息并完成一轮后关闭，退出码为 0。第二片据此用 `request_id` 认出被打断的一轮，交还时如果最后一轮是被打断的，转待人处理而不是失败。
- 不采用：`--bg` / `claude attach`（终端界面，只能在同一环境里接上）、`--remote-control`（连厂商的服务，绕过核心代理）。

### Codex

- **协议**：`codex app-server`（stdio / unix / ws），`generate-json-schema` 导出的客户端方法共 106 个，接管相关的有 `thread/start`、`thread/resume`、`thread/fork`、`turn/start`、`turn/steer`、`turn/interrupt`；服务端向客户端请求的有 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval` 等。子命令说明标着 `[experimental]`。
- **运行中输入**（E4）：命令执行期间发 `turn/steer`，立即返回同一个 `turnId`；命令结束后出现第 2 条 userMessage，下一个模型请求在命令结果之后带上 `STEER-2`，这一轮只结束一次。
- **审批**：`approvalPolicy: "untrusted"` 时，写文件的命令先发 `requestApproval`；回答 `decline` 后命令记为 declined、文件没有写出，回答 `accept` 后照常执行。
- **恢复**：会话记录在 `~/.codex/sessions/<日期>/rollout-…-<线程 id>.jsonl`。新容器挂同一家目录，`thread/resume` 后的请求带着上一轮的输入与命令结果，换工作目录也可以；全新家目录报「no rollout found」。
- 握手时发现：用默认提供方时它先尝试 Responses WebSocket（核心模型代理只支持 HTTP / SSE）；改用 Worker 的自定义提供方后只走 HTTP。
- 另有 `codex exec resume`（非交互的会话继续）与 `codex queue`（给已有会话排一条消息，需要本机 app-server 守护进程）；TUI 的 `codex resume --remote` 能接到 app-server。这些都不需要采用。

### Gemini CLI

- **协议**：`gemini --acp`。离线握手返回 `agentCapabilities.loadSession: true`，鉴权方式含 `gemini-api-key` 与 `gateway`。
- **运行中输入**（E5）：工具执行期间再发 `session/prompt`，原来那一轮以 `cancelled` 结束，正在跑的命令在下一次请求里记为「[interrupted before it completed]」，然后按新消息开一轮。ACP 没有把输入并进当前一轮的方法。
- **审批**：镜像的系统级策略放行的工具（读写、`run_shell_command`）不问；没放行的 `web_fetch` 发 `session/request_permission`，回答 `reject_once` 后工具调用失败。注意这和现在的无人值守模式不同：`-p` 下没放行的工具直接拒绝，ACP 下变成「可以问」。
- **恢复**：新容器挂同一家目录、**同一工作目录**，`session/load` 会回放上一轮的历史，之后的请求带上一轮内容；换工作目录报「Invalid session identifier」，它在 `~/.gemini/tmp/<目录名>/chats` 里找（`~/.gemini/projects.json` 记录目录到名字的映射）；全新家目录同样报错。

## 对 PC-07 设计的约束

1. **Worker 命令要换成双向协议。** 现在是单向的：Claude Code `-p <提示词>`、Codex `exec`、Gemini CLI `-p`，都没有运行中输入。可以接管的尝试要改用上表的协议，由核心作为唯一的协议客户端；协调器在接管期间只观察。
2. **容器要有输入通道。** 现在 Worker 容器用 `docker run -d`（没有 `-i`），核心只经 `docker logs --follow` 读输出，没有向 CLI 写 stdin 的路。另外，核心重启后要能接回运行中的会话，所以不能只靠核心进程手里的管道；远端机器还要经守护进程转发。具体做法（例如容器内的转发进程 + 挂载的控制套接字）要单独设计与验证。
3. **会话目录要按工作项保存。** 三者的会话都在容器的家目录里，随容器删除。要能接管已结束的尝试或交还后继续，需要把各 CLI 的会话目录（`~/.claude/projects`、`~/.codex/sessions`、`~/.gemini/tmp` 等）挂到数据目录。会话记录含工具输出，可能带出仓库里的敏感内容，要按 0700 保存并纳入清理与保留规则。
4. **会话标识与工作目录。** Claude Code 与 Gemini CLI 可以由核心预先指定会话 UUID；Codex 的线程 id 由 `thread/start` 返回，要记下。Gemini CLI 只在同一工作目录下能恢复，而现在每次尝试的 worktree 路径不同，需要固定容器内的工作目录或沿用同一路径。
5. **审批由核心把关。** Gemini CLI 在 ACP 模式下会把策略没放行的工具交给客户端问，Claude Code 与 Codex 也会把需要批准的操作交给客户端。没有人接管时，核心必须按现有白名单代答（默认拒绝），不能因为换了协议就放宽；有人接管时，人的批准也只在容器与核心代理的边界之内生效，不扩大网络或凭证权限。
6. **中断不等于失败。** Claude Code 被中断的那一轮报 `error_during_execution`，Gemini CLI 报 `cancelled`；接管模式下解析器不能把它们当成执行失败。
7. **固定版本，升级先重跑探针。** Claude Code 与 Codex 现在装 `latest`，本机与服务器版本已经不同。Codex app-server 标着 experimental，Claude Code 的控制协议是 Agent SDK 所用、非独立文档化的协议。实现前应在 Dockerfile 里固定两者的版本，升级时先跑 `scripts/probes/pc07/run.sh`。
8. **能力按引擎声明。** Gemini CLI 的「追加输入」只能是「打断后重开」，界面与协调器要按引擎的实际能力显示，不能都写成「追加到当前一轮」。

## 真实模型验收（2026-11-14）

`scripts/acceptance/takeover.ts --live`：隔离核心，真实 Claude Code Worker（镜像里的 2.1.314）+ Sonnet，在 sandbox-a 上做「新增 GET /echo」，人的每一步都经 HTTP 接口。第三次运行 14 项核对全部通过（15 次模型调用，按官方价约 $0.13）：执行中补充的「加 echo: 前缀」被采纳（断网容器里 `/echo?text=hi` 返回 `echo: hi`）；接管后一轮结束输入不关闭，总管的追加要求被拒，空等 75 秒（静默超时 60 秒）没有被判卡死；白名单外的 `touch` 一条拒绝（Agent 收到拒绝说明，说明没有执行、也没有换做法）、一条允许（输出 PC07-ALLOWED）；前台长命令执行中打断，这一轮被打断、命令没有跑完；交还后研发阶段正常完成，权限模式依次 default → dontAsk。

前两次没有通过，暴露的问题都已处理：

- **result 行的字段顺序**：真实的 2.1.x 输出的 result 以 `duration_api_ms` 开头，不以 `type` 开头。核心一直按字段判断，不受影响；验收脚本原先按文本前缀数轮次，改为解析 JSON。
- **Claude Code 会拦下前台的 `sleep N && …`**：报 `Blocked: sleep 45 followed by …`，模型随后改到后台运行，这一轮立即结束，打断落在了空闲时。验收改用白名单内、要求前台运行的 `node -e "setTimeout(…, 45000)"`，并确认命令已发出、还没有结果才打断。
- **空闲时打断会让下一轮的真实错误被误认成被打断**（核心的问题）：原先收到打断回应后一直记着，直到下一轮结束。CLI 每一轮开始都先输出 `system/init`，一轮之中打断时回应在 init 之后；现在一轮开始时清掉记号。
- 接管期间（default 模式）模型会尝试白名单外的写法，例如用 `python3` heredoc 改文件；被拒绝后改用 Edit 工具完成，没有卡住。

## 会话保存与续接（第五片，2026-11-15）

在 Worker 镜像里核实（Claude Code 2.1.314，假模型、断网）：家目录为 `/home/node`，原本没有 `.claude`；第 1 个容器 `--session-id <id>` 加 stream-json 输入跑一轮，第 2 个容器挂同一个 `~/.claude`、换一个工作目录用 `--resume <id>` 接上，会话 id 不变，模型请求里带着上一轮的内容；会话文件留在第一次运行时的工作目录编码下（`projects/-work-attempt-1/<id>.jsonl`），续接后仍写回这个文件，所以可以一直接下去。

实现：会话目录按工作项存在数据目录 `sessions/<工作项>/claude`（0700），与 worktree 同期清理；续接时不发任务提示词（上下文都在会话里），一开始就接管并切到 default，等人说第一句话。`scripts/probes/pc07/takeover-e2e.ts` 增加了续接：新容器、新 worktree 里接上第 1 次的会话，请求里带着上一次的对话与命令，交还后正常结束。

## Codex 接管的实现核实（2026-11-15，Codex 0.166.0）

实现 Codex 接管前，在 Worker 镜像里用假模型、断网补测了以下几点，实现据此取舍：

- **`turn/interrupt`**（上面没有单独实测的一项）：回复为空对象，这一轮以 `status: "interrupted"` 结束，进程不退出，之后还能 `turn/start`。Codex 直接标出被打断，不需要像 Claude Code 那样认打断的回应。
- **审批策略按轮生效**：`turn/start` 的 `approvalPolicy` 作用于这一轮和之后的轮，没有像 Claude Code `set_permission_mode` 那样立即切换的方法。`on-request` 下模型要求越过沙箱（`sandbox_permissions: require_escalated`）时，发 `item/commandExecution/requestApproval`（id 是从 0 起的整数），回答 `accept` 后执行；`never` 下同样的请求不来问、也不执行。实现：无人值守的轮 never，接管的人开的轮 on-request，接管那一刻正在跑的一轮照旧。
- **空闲时 `turn/steer`** 报错 `no active turn to steer`；**一轮正在开始时 `turn/start`** 不报错，回复里是正在进行的那一轮的 id，消息并进这一轮。实现：有一轮在跑时 steer、接管期间空闲时 start，被拒绝时换另一种重发一次。
- **一轮进行中关闭 stdin，Codex 立即退出（退出码 0），这一轮丢失**；这一点与 Claude Code 不同，Claude Code 会做完这一轮再退出。实现：只在空闲时关闭输入。交还时如果还有一轮在跑，就等它结束再关；核心重启后重放日志时，只有最新的一轮结束才可能关闭输入。
- 用记录代理把 `HTTPS_PROXY` 指过去，`app-server` 握手加一轮执行没有任何外联（命令里带着 `-c otel.metrics_exporter="none"`）。

端到端：`npx tsx scripts/probes/pc07/takeover-codex-e2e.ts`。它用真实的 `DockerStageExecutor`，加上临时挂进去的转发进程和镜像里的 Codex，核对全部通过。接着会话（2026-11-15 第二步）：续接的尝试在新容器、新 worktree 里以 `thread/resume` 接上被续接那次的线程，线程 id 不变，回复照样给出线程 id，所以可以一直接下去；端到端里续接后的模型请求带着上一次的对话与命令结果，共 14 项核对全部通过。

## Codex 提交不了：沙箱把 .git 设成只读（2026-11-15）

Codex 接管的第一次真实验收（gpt-6.1-terra）里，代码按要求写好、测试也通过了，但没能提交。Codex 自己报告：「工作树对应的 Git 元数据目录是只读的，无法创建 `index.lock`」。在 Worker 镜像里用假模型核实（Codex 0.166.0）：

- `workspace-write` 沙箱总把 `.git` 设成只读。普通仓库（`.git` 就在工作目录里）和 worktree（git 目录在裸镜像里）都一样。启动参数 `-c sandbox_workspace_write.writable_roots=[<裸镜像>]` 不管用，每轮的 `sandboxPolicy.writableRoots` 也不管用。所以无人值守（审批策略 `never`）的 Codex 从来就没法提交，之前没发现是因为 Agent 全是 Claude Code。
- Codex 的执行策略（`prefix_rule(pattern = ["git", "commit"], decision = "allow")`）放在 `~/.codex/rules/` 或系统级 `/etc/codex/rules/` 都生效。命中的命令越过 Codex 沙箱执行，`app-server` 与 `exec` 下都能提交。不在规则里的命令（往工作区外写文件）仍被沙箱挡住。
- 一条命令里每一段都命中才越过沙箱：`git add -A && git commit -m x` 可以，`git add -A && git commit -m x && echo done` 不行（整条留在沙箱里）。夹带命令替换的写法 `git commit -m "$(touch …)"` 也不放行。

做法：镜像里放系统级规则 `docker/worker/codex/rules/agent-os.rules`，只放行 `git add / commit / rm / mv`，以及常和它们写在一起的只读查询 `status / diff / log / show / rev-parse`。放行的命令仍在容器里执行，与 Claude Code 白名单里的 `Bash(git:*)` 是同一条边界；不改用 `externalSandbox`。

第二次真实验收里，Codex 把 `npm test && git diff --check && git status --short && git add src test && git commit …` 写成了一整条命令，打头的 `npm test` 不在规则里，整条留在沙箱里，于是用 `agent-os-escalate` 申请提交。规则没有为此放宽到 `npm test`（它会执行仓库里的任意脚本）；改为在要提交的阶段，给 Codex 的提示词另加一条约定（`worker-command.ts` 的 `CODEX_COMMIT_NOTE`）：提交时单独写一条只含 git 的命令。

第三次真实验收（`scripts/acceptance/takeover-codex.ts --live --project sandbox-a`，gpt-6.1-terra，Codex 0.166.0）16 项全部通过。Codex 在第一轮无人值守时就自己提交了。补充要求并入当前一轮并落实到代码里（`/echo?text=hi` 返回 `echo: hi`）。接管后，越过沙箱的两条命令一拒一允，都生效。打断后直接交还，阶段转为待人处理。经接口接着会话，在新容器、新 worktree 里接上同一个线程，没有重发任务提示词，收尾后交还完成。断网容器里 `npm test` 通过，缺 `text` 时返回 400。这一次 13 次模型调用，按官方价折算约 $0.03。

## 没有核实的

- 真实模型：上面的验收只覆盖了一个小任务与 Sonnet；长任务、其他模型对运行中追加消息的理解没有核实。
- 长会话与上下文压缩后的恢复；子代理、并行工具调用时的追加输入。
- 远端机器：守护进程转发协议消息、断线后接回。
- 核心重启时正在运行的协议会话能否接回（取决于第 2 条的通道设计）。
- 多个客户端同时连同一个 app-server 时的行为（PC-07 只允许一个控制方，核心应是唯一客户端）。

## 原型：容器输入通道与会话保存

针对上面第 2、3 条约束做了原型（`scripts/probes/pc07/relay/`），三个引擎都走通。

### 输入通道：容器内转发进程 + 控制目录里的文件

先试了 Docker 自带的做法：容器带 `-i` 启动，核心用 `docker attach` 写 stdin。attach 进程被强杀后容器 stdin 不关、下一次 attach 还能写，但 attach 在自己的 stdin 关闭后不退出、普通终止信号也停不下，而且核心无法知道一条输入是否已送到 CLI，重启时只能猜（可能丢，也可能重复）。不采用。

采用的做法：

- **容器内**：`agent-os-relay.cjs <控制目录> -- <CLI 命令>` 作为入口启动 CLI。CLI 的 stdout / stderr 原样透传，`docker logs` 与现有解析器不变；stdin 由它写。
- **控制目录**（挂进容器的 `/agent-os/control`）：
  - 核心把每条输入写成 `inbox/<序号>.json`（先写临时文件再改名，原子出现）。
  - 转发进程按序号逐条写进 CLI 的 stdin，写入完成后把已送达的最大序号写进 `ack.json`。
  - `inbox/close` 表示送完已有输入后关闭 stdin。
  - `state.json` 记录 CLI 进程与退出码。
  - 只用轮询（100ms），不用文件事件：Docker Desktop 的挂载目录上文件事件不可靠，远端机器也一样。
- **核心一侧**（`inbox.cjs`）：状态都在文件里，核心重启后新建实例即可从文件恢复序号与送达情况。一个控制目录同时只能有一个写入方，这正好对应 PC-07「唯一控制权」。JSON-RPC 的请求 id 直接用输入序号，重启前后不会撞号。
- **核心重启后恢复状态**：原生会话标识（Codex 线程 id、Gemini 会话 id）与正在进行的一轮 id 从 `docker logs` 里的协议输出读出，不需要核心事先记在内存里。

### 会话保存：按工作项挂各 CLI 的目录

只挂各自的目录，不挂整个家目录：

- Claude Code：`~/.claude`（不需要家目录根下的 `~/.claude.json`）；
- Codex：`~/.codex`；
- Gemini CLI：`~/.gemini`。

镜像的家目录里原本没有这些目录，挂载不会盖掉任何配置。Gemini CLI 会在 `~/.gemini` 写一份用户级 `settings.json`；系统级设置（`/etc/gemini-cli`）优先级更高，不受影响。

Gemini CLI 换工作目录恢复：只改 `projects.json` 的映射不行，它会核对 `tmp/<名字>/.project_root` 里记的原目录，对不上就另建项目。原型的做法是启动新容器前，按它的结构给新目录建好项目（映射 + `.project_root` + `chats/`），把这个会话的记录复制过去。这依赖 Gemini CLI 的内部目录结构，升级后可能失效；另一种做法是让 Gemini 的尝试固定容器内的工作目录。

### 验证结果

`node scripts/probes/pc07/relay/proto.cjs <claude|codex|gemini>`：像核心一样 `docker run -d`（不带 `-i`）启动，全部断网、用假模型。流程如下：

1. 「核心 1」（独立进程）写第一条输入，看到 CLI 开始执行工具后直接退出，模拟崩溃；
2. 「核心 2」（新进程）只凭控制目录与 `docker logs` 接手，趁工具还在跑追加输入，等这一轮结束后正常关闭；
3. 新容器（新的控制目录、不同的工作目录）挂同一个会话目录恢复会话，再问一轮。

| 核对项 | 本机（Docker Desktop） | 服务器（Linux，uid 992，目录 0700） |
|---|---|---|
| 核心 1 退出后 CLI 仍在运行 | 三者 ✅ | Claude Code、Gemini CLI ✅ |
| 核心 2 从文件接着发：送达序号连续、没有重复 | 三者 ✅ | Claude Code、Gemini CLI ✅ |
| 关闭输入后 CLI 正常退出（退出码 0） | 三者 ✅ | Claude Code、Gemini CLI ✅ |
| 核心 2 从日志读出原生会话标识 | 三者 ✅ | Claude Code、Gemini CLI ✅ |
| 追加输入只出现一次（Claude Code、Codex 并入当前一轮；Gemini CLI 打断后重开） | 三者 ✅ | Claude Code、Gemini CLI ✅ |
| 新容器、不同工作目录恢复会话，请求带上一轮内容 | 三者 ✅ | Claude Code、Gemini CLI ✅ |

输入从写入到送达 26～54ms（本机，最后一条输入）。

### 发现的另一个问题：服务器上 Codex 的沙箱起不来

服务器上 Codex 的原型在第一步就停住：Codex 收到了全部输入，但没有执行命令。单独运行 `codex sandbox`（带 Worker 的 seccomp 规则）报 `bwrap: Failed to make / slave: Permission denied`。

服务器是 Ubuntu 26.04，`kernel.apparmor_restrict_unprivileged_userns = 1`。推测是 Docker 默认的 AppArmor 规则挡住了 bwrap 的挂载操作；本机的 Docker Desktop 没有 AppArmor，所以没暴露。这意味着 **Codex Worker 在这台服务器上执行不了任何命令**。PC-06 用的 Agent 全是 Claude Code，所以没有发现。

用 `apparmor=unconfined` 诊断的命令被权限检查拒绝，没有执行。根因与修法要单独处理：不能用 `seccomp=unconfined`、`--sandbox danger-full-access` 这类放宽边界的做法（见 CLAUDE.md 约定）。可能的方向是为 Codex 容器写一个只放行 bwrap 所需挂载的 AppArmor 规则。它和 PC-07 无关，但会影响在 Linux 服务器上使用 Codex Agent。

### 原型没有覆盖的

- 远端机器：核心经心跳把输入交给守护进程，守护进程写进它本地的控制目录、在心跳里带回送达序号。文件协议可以直接对应过去，但没有实现。
- 真实核心：原型是独立脚本，没有接进 `DockerStageExecutor`、调度器与租约；没有处理一次尝试中途被作废时的控制目录清理。
- 会话目录的保留期、清理与磁盘占用；会话记录里敏感内容的处理。
- 真实模型下的行为。

## 下一步要定的

- 输入通道已按原型选定（转发进程 + 控制目录文件），远端机器的接回方式待实现时设计。
- 会话目录的保存位置、保留期与清理；Gemini CLI 换目录恢复用「复制会话记录」还是「固定工作目录」。
- 服务器上 Codex 沙箱起不来的问题，是否单独开 Issue 处理。
- Gemini CLI 是否在第一版接管里支持，还是先只支持 Claude Code 与 Codex。
- Codex 采用 experimental 的 app-server，还是退一步只用 `exec resume`（不支持运行中输入）。
