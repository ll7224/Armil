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
- **中断**（E6）：`interrupt` 控制请求让正在跑的工具被拒绝、这一轮以 `error_during_execution` 结束；同一进程里再发消息，会话继续。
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

## 没有核实的

- 真实模型：全部用假模型，没有验证模型对「运行中追加的消息」实际怎么理解。
- 长会话与上下文压缩后的恢复；子代理、并行工具调用时的追加输入。
- 远端机器：守护进程转发协议消息、断线后接回。
- 核心重启时正在运行的协议会话能否接回（取决于第 2 条的通道设计）。
- 多个客户端同时连同一个 app-server 时的行为（PC-07 只允许一个控制方，核心应是唯一客户端）。
- Codex `turn/interrupt` 没有单独实测（`turn/steer` 与审批已实测）。

## 下一步要定的

- 容器输入通道的做法，以及核心重启、远端机器下的接回方式（先做一个原型验证）。
- 会话目录的保存位置、权限与保留期。
- Gemini CLI 是否在第一版接管里支持，还是先只支持 Claude Code 与 Codex。
- Codex 采用 experimental 的 app-server，还是退一步只用 `exec resume`（不支持运行中输入）。
