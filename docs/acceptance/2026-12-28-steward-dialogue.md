# 管家 ST-02 / ST-03 · 本机对话与手动托管

**可用范围：本机管理员，本机整理和跟踪已验证。** 实际模型响应、费用和网络可用性待另行授权验证。没有向真实账号、外部模型或项目发送数据。ST-04 派发、ST-06 可信验收不在此次范围。

## 从一条话到原会话

1. 在管家右上角的[托管范围](2026-12-28-steward-dialogue/scope.png)勾选要读取的项目。若要跟踪现有会话，另勾选「允许托管」；旧版更新只保留读取权限。
2. 在管家里说「Relay 修好重复审批，答过的不再问。客户说：不能动数据库。Desk 只做设计拆分。我再说：都不要推送。」展开[按项目查看原话](2026-12-28-steward-dialogue/conversation.png)：Relay 是交付草稿，Desk 只做设计。两边都受「都不要推送」约束；客户的原话列在「未分配给项目」，不会当成你的指令。分类由本机推断，不创建执行会话。项目不明确时，可在输入框选定项目。
3. 打开 Relay 原会话 → 更多 →「交给管家 · 仅跟踪」。改名后菜单使用新名字。暂停不杀进程；恢复前重查阶段和终端。展开「跟踪约定」可修订。点「我来接手」结束绑定，不撤销已发消息。人工输入、排队、重试、目标、打断、切换或交出时先暂停，发送失败也不自动恢复。

## 隔离验证

- [Chromium 脚本](../../scripts/probes/cockpit/steward.mjs)：1280×820 亮色 1×、[600×820 暗色 2×](2026-12-28-steward-dialogue/narrow.png)。临时核心、临时 SQLite 和合成 Codex 回执。原输入选区、中文合成、管家独立草稿、十款动效、断线、长问题和阅读位置通过。浏览器写入仅有 3 次管家设置、1 条本机消息、1 次交接和 4 次控制；原阶段仍是第 1 次尝试，无管家派发动作。
- [控制测试](../../tests/steward-control.test.mjs)：同会话争抢只有一个有效绑定。一次请求在发送处挂起，再试恢复被拒；注入发送失败后仍为暂停。设备人工输入同样优先，核心回传不算改口。验收、批量归档、删除解除绑定，归档抛错一起回滚。复制隔离库重新打开，Armil 的延迟交出只暂停 Armil，Relay 仍跟踪，Desk 独立；目录变更撤权后历史不复活。旧动作由假消费者验证，未接真实动作通道。
- [对话测试](../../tests/steward-intent.test.mjs)和[纯文本探针](../../scripts/probes/cockpit/steward-text.mjs)：离线脚本和本机 HTTP 回环，模型标识 `claude-fixture` 是测试值。按 Anthropic Messages `2023-06-01` 构造请求，固定系统指令、单条用户文字、模型和输出上限。7 次回环：正常 JSON 和单个 JSON 代码块通过；HTTP 400、401、工具块及命令字段明确标为不可用，重定向不跟随。非官方地址、OAuth、自定义头或环境、账号停用/冷却和策略冲突均未请求。无工作区、文件、命令、工具、MCP 或执行器入口。
- 探针复跑：`node --import tsx scripts/probes/cockpit/steward-text.mjs`；安装 Playwright 和 Chromium 后以 `PLAYWRIGHT_MODULE` 指定现有模块入口，`STEWARD_SHOTS` 指向临时目录，运行 `node --import tsx scripts/probes/cockpit/steward.mjs`。

## 独立复核修正

- **你一改口，管家就让位。** 在子会话发话、退回或拒绝方案、补派、改派和修改协作策略，都会先暂停主会话托管。只点同意不暂停。挂起子会话发送时，旧建议作废，发送结束前不能恢复。恢复跟踪也不能越过人工队列。
- **归档、删除不用等停机才让位。** 归档在取调度锁前暂停，删除在停进程前暂停。停机失败仍保持暂停，停机中能直接收回；成功后随原事务解除绑定。
- **项目、限制、引用分开。** 「Relay 和 Desk 都修一下登录」两边都有完整要求。「不要推送：Relay 修好审批，Desk 调整间距。」把禁止项单列为共同约束，不只给 Relay。「我说：把 Relay 登录修好。」保留为本人要求。「同事说把 Relay 的登录删掉」和『』里的话不形成交付草稿。遇到「客户说：可以推送，我再说：都不要推送。」时，只把后半句列为共同约束，前半句保留在未分配原文里。
- **约定与对话分开限长。** [桌面回归](../../tests/desktop-steward-dom.test.mjs)覆盖一万字符的原始要求和修订框上限，控制接口另验 6001 字符修订。转交会话取用户写的转交要求，没有就用标题，不把系统交接说明当原话。管家消息仍限 6000 字符。
- 首轮修复前，控制与对话两组中的 6 个针对性用例失败。首轮修复后连同桌面、队列、协作、设备与归档路径共 **146/146** 通过；转发头另覆盖 `CF-Connecting-IP`、`X-Client-IP`、`True-Client-IP`。当时的测试范围（zsh / bash）：

```sh
pnpm exec tsx --test --test-concurrency=4 tests/steward-*.test.mjs tests/desktop-steward-dom.test.mjs tests/cockpit-{collaboration-v3,collaboration-v4,delegation-http,session-archive-delete,followup-queue}.test.mjs tests/{mobile-companion-core,unattended-intake-queue}.test.mjs
```

增量复检确认了人工优先、停机前暂停和长约定。剩下的转述与禁止项问题用 4 条原句和无冒号转述复现，5 组先失败后通过。随后继续排查并修复了 4 处边界：同句自引反引号/引号内本项目名（如 `Relay 把 \`relay\` 目录的缓存清掉`）不再误判未归属而跨项目引用仍隔离；多项目意图分类改用屏蔽引号后的指令文本避免文案误判；补充「再说：」「总的来说：」等自述开头（转述态中仅显式「我…」切回本人，且不误伤「客户说的……」）；卸载工作区在停机前冻结托管；外发路线失配改为显式勾选「重新确认当前路线」（未确认时新增外发项目直接阻断保存）且实时校验模型输入。最终相关回归（管家、桌面 DOM、队列、协作、归档删除、移动与值守）**153/153** 通过，纯文本探针、Chromium 真实浏览器探针及 1× 亮色 / 2× 600px 暗色确认框渲染均通过；独立定向复检 #3 明确通过（无剩余阻塞）。

```sh
pnpm exec tsx --test --test-concurrency=4 tests/steward-*.test.mjs tests/desktop-steward-dom.test.mjs tests/cockpit-collaboration-v3.test.mjs tests/cockpit-collaboration-v4.test.mjs tests/cockpit-delegation-http.test.mjs tests/cockpit-session-archive-delete.test.mjs tests/cockpit-followup-queue.test.mjs tests/mobile-companion-core.test.mjs tests/unattended-intake-queue.test.mjs
```

## 授权、失联与恢复

- 外发默认关闭。真实验证需要另行确认正式直连 API Key 账号、项目、模型与费用范围；通过账号管理配置，不在对话中提供密钥。须明确授予项目外发权限，在发送前指定该项目并勾选当次模型建议。多项目文字不外发。UTC 每日按请求次数限额，输入最多 6000 字符、输出最多 1200 tokens，次数上限不等于金额上限。
- 请求预留次数并按消息 ID 去重。超时或重启时结果未知，保留预留，不自动重试。撤权、凭证变化或控制代次改变时中止并丢弃迟到结果；不能追回已传内容和费用。断线或切机不沿用旧主机正文；原会话仍使用原有输入、审批和队列。
- 停用管家会解除所有绑定和外发授权，保留只读勾选。重新启用不会恢复托管。v78 仅在临时库升级过；如需退回旧版本，先停对应核心并保留当前库、WAL 和控制目录，使用匹配的迁移前备份配套旧核心恢复，不手改版本号，不让旧核心直接打开新库。

## 构建与回归 · 12 月 28 日

- `pnpm build` 和 `pnpm --filter agent-os-desktop build` 通过；Vite 提示已有较大的入口包。`pnpm map:check` 通过（14 个有效切片、214 个受管源码、209 个 Hub 锚点）。
- 首次独立复核前的全量基线 `pnpm exec tsx --test --test-concurrency=4 tests/*.test.mjs`：1108 项，1107 通过、0 失败。唯一跳过项为 CR-05 的内嵌核心冷启动，需要预先打包的 `desktop/src-tauri/resources/core`。本轮未打包或部署原生应用。
- 纯文字探针另用临时账号库接真实选号器：两个项目策略互斥时拒绝授权，发送途中变更项目策略会中止并丢弃结果。请求端替身只在内存中运行。
