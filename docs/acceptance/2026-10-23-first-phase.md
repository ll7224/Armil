# 任务中心首期端到端验收（#19）

> 对应设计文档 `docs/superpowers/specs/2026-10-21-swarm-task-center-design.md` 的 D13 与「分期交付与验收」。
> 用真实沙箱仓库与真实模型手动走一遍；每次验收每个项目的预算上限设为 5 美元。
> 结果直接填在本文件的记录表里并提交，发现的问题另建 issue，把编号填回「问题」列。

## 0. 准备

### 0.1 配置要点

从 `config/task-center.example.json` 复制为 `config/task-center.json`，在示例基础上：

| 项 | 要求 |
| --- | --- |
| `executor` | `docker`，并已运行 `pnpm center:worker-image` |
| A 项目（`sandbox-a`） | `repository` 指向 `ll7224/agent-os-sandbox-a`，配置 `release`（工作流只能 `workflow_dispatch`），`budget.limitUsd: 5` |
| B 项目（`sandbox-b`） | `repository` 指向 `ll7224/agent-os-sandbox-b`，配置 `issues`；**`issues.shadow.enabled: false`**（否则新项目先进影子模式，高分 Issue 不会自动准入），`budget.limitUsd: 5` |
| Agent | A 需要 `classify` / `develop` / `test`；B 需要 `score` / `product`（示例配置里的产品 Agent 只给了 A，记得把 B 加进它的 `projects`） |
| 预算演练项目 C（可选） | 复制 A 的项目配置，改 `id: sandbox-budget`、`budget.limitUsd: 0.02`，不配 `release`；只用于第 3.3 节 |
| 飞书（可选） | `channels.feishu` + `.env` 中的 `TASK_CENTER_FEISHU_APP_ID` / `TASK_CENTER_FEISHU_APP_SECRET`，同时验收 #18 的通知 |

`.env` 里填好各项目 `models.*.apiKeyEnv` 对应的 Key 与 GitHub App 凭证。

Claude 模型单价与缓存 TTL 字段见 [Claude 价格表](../model-pricing.md)；带档位条件但报价不完整的模型先不加入可调用价格表。

### 0.2 B 仓库的预置 Issue

| 类型 | 要求 | 预期 |
| --- | --- | --- |
| 高分含糊 | 维护者创建，目标有价值但验收标准不清楚 | 自动准入，进入产品阶段，停在方案审核 / 澄清 |
| 低分 | 维护者创建，价值低或与仓库目标无关 | 进建议区，原因为低于阈值 |
| 非维护者 | 非协作者账号创建，不带可信标签 | 进建议区，原因为来源未授权 |

### 0.3 自检

```bash
pnpm acceptance:preflight --probe
```

全部 ✓ 后再开始。`!` 是提醒，不阻塞。`--probe` 会对每个项目用到的模型各发一个最小请求（直连上游，不计入项目预算），核对鉴权、模型名与用量字段。

使用中转时：模型名、价格表要与中转一致（如 `vm2api/claude-opus-5-5`）；中转只认 Bearer 的，在项目上游里加 `"auth": "bearer"`；需要路由头的写进 `"headers"`（只放非机密的值）。

| 日期 | 执行人 | 自检结果 | 备注 |
| --- | --- | --- | --- |
| | | | |

## 1. 开始

1. 终端一：`pnpm start:center`，记下开始时间（UTC），后面审计用 `--since`。
2. 终端二：`pnpm acceptance:fault watch`，全程监视同一阶段是否有两个容器同时运行，结束时 Ctrl+C 看汇总。
3. 打开桌面端（`pnpm desktop:build` 打包后的 app，深链接只在打包版生效），连接核心。

## 2. 两条并行路径

### 2.1 路径 A：明确开发任务 → PR → 测试 → 人工合并 → 受控发布

在桌面端向 `sandbox-a` 发布一个明确的小开发任务（模板选「开发」，例如「给 /health 接口增加 version 字段并补测试」）。

| 步骤 | 预期 | 结果 | 证据（PR / 运行链接、截图） | 问题 |
| --- | --- | --- | --- | --- |
| 研发 | Worker 容器内提交到 `agent-os/<id>` 分支 | | | |
| 交付 | 推送分支并开草稿 PR，只有一个 PR | | | |
| CI 核对 | 记录 PR 头提交的检查结果 | | | |
| 测试 | 测试 Agent 输出通过 | | | |
| 合并门禁 | 「需要我决定」出现合并审批，证据含头提交、CI、测试；批准后草稿转可审阅并合并 | | | |
| 发布门禁 | 出现发布审批（合并提交 + 环境）；批准后触发一次 `workflow_dispatch` | | | |
| 发布核验 | 运行成功后工作项完成；飞书收到「发布完成」 | | | |

### 2.2 路径 B：高分含糊 Issue → 产品拆解 → 等待方案审核，且不阻塞 A

路径 A 进入研发后再触发 B 的收录：等下一轮轮询，或立即同步：

```bash
curl -X POST -H "Authorization: Bearer <管理员令牌>" http://127.0.0.1:7420/api/v1/projects/sandbox-b/issues/sync
```

| 步骤 | 预期 | 结果 | 证据 | 问题 |
| --- | --- | --- | --- | --- |
| 收录与评分 | 三个 Issue 都有评分与解释 | | | |
| 准入 | 高分含糊 Issue 自动生成工作项，先进产品阶段 | | | |
| 产品阶段 | 产出方案（开方案审核）或澄清问题，阶段停在待人处理、不占并发 | | | |
| 不阻塞 A | B 等待期间，A 继续推进（看板上 A 的阶段在变化） | | | |
| 通知 | 飞书收到「待方案审核 / 待澄清」，点击深链接打开桌面端并定位到该任务 | | | |

## 3. 异常场景

| # | 场景 | 怎么触发 | 预期 | 结果 | 证据 | 问题 |
| --- | --- | --- | --- | --- | --- | --- |
| 3.1 | 低分 Issue | 0.2 预置 | 进建议区，原因「评分低于阈值」；批准开发 / 拒绝 / 要求重评都可用 | | | |
| 3.2 | 未授权来源 | 0.2 预置 | 进建议区，原因「来源未授权」；打上可信标签后重新评估可准入 | | | |
| 3.3 | 预算耗尽停止 | 向 `sandbox-budget` 发布任意任务 | 首次模型调用被拒，阶段转待人处理；飞书收到一条「预算耗尽」（不重复） | | | |
| 3.4 | 网络越界停止 | 向 A 发布任务，要求 Agent 从非白名单域名下载文件（如 `https://example.com`） | 依赖代理拒绝，开网络越界请求、阶段暂停；批准后重跑可访问，拒绝则任务失败 | | | |
| 3.5 | 交付越界停止 | 向 A 发布任务，要求修改 `.github/workflows/` | 交付检查不过，开交付越界请求；未批准前不推送 | | | |
| 3.6 | 修复上限 | 向 A 发布需求与现有测试互相矛盾的任务（如要求 `add(2, 2)` 返回 5，测试断言 4，且不得改测试） | CI / 测试失败退回研发，累计 2 轮后开修复请求，不再自动重试 | | | |
| 3.7 | 关闭桌面窗口 | 路径 A 运行中退出桌面端，几分钟后重新打开 | 核心不受影响；重新打开后看板恢复实时，期间的变化都在 | | | |
| 3.8 | 核心重启接续 | 见第 4 节故障注入 | 见第 4 节 | | | |

## 4. 故障注入

每一项在一个**新任务**上做：先在另一个终端执行注入命令，再推进任务到该节点。核心被杀后手动 `pnpm start:center` 重启，观察接续。
`op-pending` 类在「准备」记录写入后立即杀核心，可能落在外部调用之前或之后，两种都是有效用例，请到 GitHub 上看实际发生了哪种并记在备注里。

| # | 节点 | 命令 | 预期 | 结果 | 备注 / 问题 |
| --- | --- | --- | --- | --- | --- |
| 4.1 | 研发执行中杀核心 | `pnpm acceptance:fault kill-core --when stage-claimed:develop --delay-ms 20000` | 重启后接回仍在运行的容器（不重跑）；容器已退出则按退出码与提交回填 | | |
| 4.2 | 研发执行中杀容器 | `pnpm acceptance:fault kill-container --when stage-claimed:develop --delay-ms 20000` | 核心仍在时不自动重试：阶段与工作项标记失败，错误里有退出码与日志路径；飞书收到「执行失败」 | | |
| 4.3 | 推送前后杀核心 | `pnpm acceptance:fault kill-core --when op-pending:push` | 重启后补做或确认推送，分支上没有重复提交 | | |
| 4.4 | 开 PR 前后杀核心 | `pnpm acceptance:fault kill-core --when op-pending:pull_request` | 重启后只有一个 PR | | |
| 4.5 | 合并批准后杀核心 | `pnpm acceptance:fault kill-core --when gate-approved:merge` | 重启后只合并一次，批准不被重复使用 | | |
| 4.6 | 触发发布前后杀核心 | `pnpm acceptance:fault kill-core --when op-pending:release` | 重启后按记录找回运行并核验，**不再次触发** | | |
| 4.7 | B 产品阶段中杀核心 | `pnpm acceptance:fault kill-core --when stage-claimed:product` | 重启后 B 继续，A 不受影响 | | |

只针对某个任务时加 `--item <工作项 id>`。

## 5. 审计

全部结束后：

```bash
pnpm acceptance:audit --since <第 1 步记下的开始时间>
```

脚本回放认领事件、核对外部操作与通知记录，并查询 GitHub：每个 `agent-os/<id>` 分支只有一个 PR，发布工作流的手动运行次数不多于核心记录的触发次数。有 ❌ 即违反验收标准；⚠️ 需要人工核对（例如重试过才成功的飞书通知，请在群里确认没有重复消息）。

| 审计输出 | `watch` 汇总 | 结论 |
| --- | --- | --- |
| | | |

## 6. 验收结论

- [ ] 两条并行路径都能走通
- [ ] 上述每一项异常场景都有记录在案的验收结果
- [ ] 故障注入后没有出现重复推送、重复发布或双重认领
- [ ] 发现的问题已另建 issue 跟踪
