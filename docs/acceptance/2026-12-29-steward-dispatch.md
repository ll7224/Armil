# ST-04 验收：把明确的工作直接送到正确的项目

2026-12-29 · 本机隔离核心、SQLite、桌面 CockpitApp、真实 Chromium。三项目夹具用 Armil 代表甲、Relay 代表乙、Desk 代表丙。验收到真实会话和阶段记录、调度选人及回跳；未调用付费模型，不把新建会话计作交付完成。

## 一句话，分别开工

> Relay 用 Codex 修复重复审批。已答不再问，未答不能丢。Desk 调整窄窗列表，别改其他页面。共同约束：不要推送。

1. 留在甲的原会话写草稿，打开管家。在[四列范围](./2026-12-29-steward-dispatch/scope.png)只给乙、丙依次允许读取、托管、派发，选 Codex。Webhook 默认不选。
2. 暂停值守队列，勾选输入框旁「直接派发」开关再发送（发送后开关自动复位）：[两个项目排队中](./2026-12-29-steward-dispatch/queued.png)，仍只有甲的会话。恢复后[乙、丙各新增一个顶层会话](./2026-12-29-steward-dispatch/dispatched.png)，管家、侧栏和 SQLite 指向同一记录。甲的草稿不变；各自目标含本项目原话、共同约束及验收要求，不夹带另一项目的要求。
3. 点击乙「到原会话」[核对选中的项目与回到管家入口](./2026-12-29-steward-dispatch/source.png)。回到管家以「派发：」前缀再次交代相同工作，仍为三个会话，两个派发均复用。核对 [600px 暗色消息](./2026-12-29-steward-dispatch/narrow-dark.png)与[暗色授权](./2026-12-29-steward-dispatch/scope-dark.png)，无横向溢出。Relay 先前获准的 Claude 标为「当前不可用」，仍勾选且可撤回；提交后从核心读回，两项授权均在。
4. 默认不勾开关直接发送自由文字「Relay 修复登录。客户说：不能动数据库。」不入队，展示一键「派发」按钮。点「派发」才附带原限制入队。DOM 测试另验「直接派发」开关自动复位、旧核心隐藏开关且不提交新字段、完成后「再派一次」。

## 方案 A：默认安全按钮 + 显式直派守门

- 经三轮红队对抗验证并由用户确认采用**方案 A**：普通自由文字默认永不自动开工（首轮 137 条 + 二轮 120 条 + 留出集 82 条 + 变异 599 条均为 **0 自动派发、0 会话泄漏**）；94 句正常委托（含「实现撤销功能」「增加拒绝审批按钮」「更新参考文档」「修复图片加载很慢的问题」等功能词）**100% 保留一键「派发」按钮（0 死路）**。
- 仅显式勾选「直接派发」开关或以「派发：/直接派发：」开头（且不在引号/转述内）才允许自动开工；即使显式触发，遇到直接否定/暂缓/状态/引号夹带/未分配内容/不确定归属的多项目尾部时仍自动降级为一键手动按钮并给出提示。
- 硬拦截（无按钮、手动接口返 409）只保留给三类结构性边界（纯引用/转述、项目归属不清/跨项目缺宾语、引擎冲突或未解析的独立引擎指令）与非草稿（讨论/设计）。
- Claude 与 Codex 同时可选时，9 句明确指定 Codex 或排除 Claude 的指令均选 Codex；未解析的已知引擎要求不派发；正文以功能/报错对象提及引擎（如「修复 Claude 登录报错」）转手动确认不误切引擎。TypeScript、React、npm 和 API 不改变选人。标题第 160 字为空格时截断再去空格，35 组截断检查无误拦。

## 恢复与权限

| 注入时点 | 关闭再打开数据库后的结果 |
| --- | --- |
| 消息已提交，还未入队 | 有效的三代授权下补一项，重放消息不新增 |
| 入队与队列号已写，尚未回填状态 | 认回原队列项，仅出队一次；键丢失则阻塞，不补入队 |
| 暂停时退出 | 保持排队；恢复后只建一个会话 |
| 实际出队前撤权 | 队列与账本均取消，重启无会话 |

- 上游 v77 结构带协作决定数据升级到 v81，升级前备份可读。预记第二个项目失败时整条消息回滚；会话绑定失败时，工作项、托管、约定、动作均回滚，未发通知。同步建会话后丢回执、从普通队列取消后重启，均不会另建会话。
- 无守卫时跳过有保留键或队列号绑定的管家项，未出队项不占防休眠，普通队列照常运行。幂等键置空或改写均被拦截，管理员与手机都不可伪造、改派或重试。篡改项目、目标、工作区、Agent 被拒绝。隐藏、撤权、停用与直接取消均不复活待派发项。
- 非 Git 项目不降级到本地；授权列表收窄不换代，等待项按当前列表核对。指定引擎不可用不替换。断流重排保留原 Agent；`allowedAgentIds` 仅约束子会话委派（含空数组与显式重试），普通与管家主会话的唤醒、重试、交接与断线重连不再被阻塞。权限最高 `auto`，既有 `default` 保留。继承项目或队列生命周期，较严的 `always_ask` 强制会话级全流程与方案质疑，交付保持 `ready_for_review`。
- Webhook 用注入的本机替身记录请求。缺账、未授权、地址变更，以及重试前撤权均不发送后续请求。主、子会话完整预览均去掉正文；普通队列仍按原订阅投递。

## 验证结果与复现

核心和桌面构建通过；Feature Map 通过（14 个 Active 切片、221 个受管源码、236 个 Hub 锚点）。下列指定回归 186 项全部通过，无跳过；Chromium 探针和 `git diff --check` 通过。另核对 v77 迁移 SQL 与 `0ac97d2` 逐字一致。

在仓库根目录、已安装本项目依赖与 Playwright Chromium 的环境运行。探针支持 `PLAYWRIGHT_MODULE` 指向本机 Playwright ESM 入口，`STEWARD_SHOTS` 可另指定输出目录。临时目录位于工作树内时设置 `GIT_CEILING_DIRECTORIES="$TMPDIR"`，避免非 Git 夹具继承外层仓库。

```sh
pnpm build && pnpm --filter agent-os-desktop build && pnpm map:check
pnpm exec tsx --test tests/steward-*.test.mjs tests/desktop-steward-dom.test.mjs tests/unattended-intake-queue.test.mjs tests/outbound-webhooks.test.mjs tests/mobile-companion-core.test.mjs tests/task-center.test.mjs tests/cockpit-collaboration-v4.test.mjs tests/cockpit-delegation-coordinator.test.mjs
node --import tsx scripts/probes/cockpit/steward-dispatch.mjs
git diff --check
```

另复跑红队原脚本 `intent.mjs`、`e2e.mjs`、`final.mjs`、`more.mjs`、`more2.mjs`、`retry.mjs`、`dom.mjs`。其中 `retry.mjs` 按脚本位置而非工作目录解析相对导入，因此用 `node --import tsx /tmp/st04rt/retry.mjs "$PWD"` 指向本工作树。其余脚本直接用 `node --import tsx` 执行。
