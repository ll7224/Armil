# CEO 任务流转排查（2026-09-16）

## 实测证据

使用项目 `codexAppToolArgs()`、工作目录 `workspace-template` 和 Codex CLI 0.154.0，保持 read-only 沙箱；不启动飞书宿主。

1. stdio 中继记录到 Codex 的 `initialize`、`notifications/initialized`、`tools/list`。服务返回三个应用工具，证明 MCP 已被 CLI 加载。
2. 初次要求直接调用且禁止其他工具时，模型回复工具不存在。允许使用工具发现后，默认配置下出现 `mcp_tool_call`，server=`agent_os`、tool=`dispatch_task`，且参数完整。启用 code_mode 的对照也出现调用，故不能认定 code_mode 是必要条件，未更改该开关。
3. 只读 CLI 的调用完成事件为 failed，原因 `MCP tool call requires approval, but approval policy is never`。这是本次探针的审批限制，不能据此认定使用 --yolo 的现有业务进程也被同一限制阻断。解除保护的探针被自动审批拒绝，未执行。
4. 修复前实际 tools/list 中，request_clarification 和 request_spec_approval 的 inputSchema 均为 `{type:"object",properties:{}}`；dispatch_task 的参数结构正常。MCP SDK 的根对象转换未处理前两者的 ZodEffects / discriminatedUnion。

## 已修复（src / src111 同步）

- MCP 注册使用对象根结构，回调再次使用原始业务 schema 校验，保留问题 ID 唯一性、推荐项、方案交付方式及严格字段约束。
- 团队提示加入延迟工具发现指引、不可用/失败时报告阻塞，避免仅因初始列表没有工具就口头派发。
- 富文本解析兼容 content、zh_cn.content、en_us.content，防止语言包装造成任务编号丢失。未捕获真实失败消息，故这项是已复现的格式兼容缺陷，尚不能证明是现场事件的实际格式。
- Codex 适配器将 MCP result.isError 识别为失败，防止业务校验拒绝仍被宿主当作合法调用。
- 清理上一轮新增但未使用的 isLeader 变量。

## 验证

`node --import tsx --test tests/collaboration-protocol.test.mjs`：6/6 通过。通过真实本地 MCP 协议验证工具列表和合法/非法调用；不发飞书消息。

src 和 src111 分别通过 TypeScript 无输出检查。

## 尚未证明 / 后续观察点

- 未在飞书发送真实任务，不能宣称完整 CEO → product → 确认 → developer 已通过。
- 派发服务目前依赖飞书回传 bot @ bot 的 post 事件，成功发送不代表目标开始执行。需观察目标 onMessage 接收、任务编号、mention 身份匹配和会话启动。
- index 在派发前就绘制成功卡并发送“任务已完成”；没有全局业务完成状态校验。普通最终文本并不证明派发成功。本次未重构任务状态机。
- 原始截图没有完整 CLI 事件和飞书入站事件，无法从截图单独认定唯一根因。

临时 CLI 事件和协议中继记录位于 `/tmp/cheese-mcp-diagnosis/`，重启或系统清理后可能丢失。
