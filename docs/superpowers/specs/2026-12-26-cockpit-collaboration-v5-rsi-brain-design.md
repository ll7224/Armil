# 驾驶舱自主协作 v5：自适应路由与本机可进化协作大脑（RSI）设计方案

> 日期：2026-12-26  
> 状态：设计待评审（基于 v3/v4 架构与 SQLite v75 增量演进，严格向后兼容 `/api/v1/*`）  
> 前置基线：[v2 设计稿](./2026-12-08-cockpit-collaboration-v2-design.md)、[v3 设计稿](./2026-12-13-cockpit-collaboration-v3-design.md)、[v4 全流程闭环设计稿](./2026-12-21-cockpit-collaboration-v4-design.md)

---

## 1. 背景与根因诊断

在 v1～v4 阶段，Armil 已经跑通了跨多协议引擎（Claude Code / Codex / Antigravity / 通用 ACP / Pi-RPC）的零网络 File-Box + stdio MCP 自主协作、交付复核、故障接力、四大安全红线与三段式全流程闭环。但在真实长期高频使用中，**协作的“度”与边界控制**暴露出四类结构性问题（典型案例：发送 `提交推送pr, 合并pr, 重新部署` 后，主 Agent 被迫连续拉起两个异构引擎做「只读方案质疑」，空耗 4 分钟+ 且未执行任何操作）：

1. **把“操作风险”和“认知复杂度”混为一谈**：
   - `git push` / 合并 PR / 重新部署属于**外部副作用高、但认知不确定性极低**的明确指令。它需要的是**人机边界确认（或按既定授权直接执行）**，而不是拉另一个异构 Agent 做“红队方案质疑”。
   - 真正值得多 Agent 协作的，是**认知复杂度高、隐蔽回归概率大**的研发/架构/排查任务。
2. **v4 机械门禁缺乏按轮分流（Fast-Path）**：
   - `validatePlanChallengeEvidence`（`src/task-center/collaboration-v4.ts`）对开启 `full_cycle` 的会话一刀切要求异构引擎只读质疑；`beginUserChain` 在旧链未 `delivered` 或队列会话持续开启 `full_cycle` 时会沿用重流程，导致研发结束后的收尾运维命令也被锁死在三段式里。
3. **上下文惯性与无条件工具暴露**：
   - 即使在 `standard` 模式下，`collab-mcp-server.ts` 与 `yanshi-collab.cjs` 依然全量暴露 `plan / plan-step / deliver` 工具描述，叠加历史轮次残留的 `full_cycle` 提示词，会诱导高推理强度模型主动走重流程。
   - 类似上游文本返回 `Verification Required` 的账号验证拦截被判为 `needs_clarification` 而非结构化故障，无法触发路由冷却与自动绕行。
4. **静态开环（Open-Loop）零自进化**：
   - SQLite 已完整持久化了 `findings` 采纳/拒绝、用户取消/放弃/改派、耗时与 token、故障与方案审批决策，但这些历史事实完全没有回流到下一次的触发阈值、选人路由和派单模板中。

---

## 2. 已确认设计决策（D1～D10）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| **D1** | 不可变宪法内核 | `delegation-safety.ts` 四大安全红线、嵌套深度 = 1、子权限 ≤ 父权限、绝不自动 `git push` 属于硬编码底线，**永不进入自进化可变空间**。 |
| **D2** | 认知与副作用二维解耦 | **认知复杂度/不确定性**决定是否多 Agent 协作（L0～L3）；**外部/不可逆副作用**决定是否触发人机确认，两者彻底解耦。 |
| **D3** | `full_cycle` 纳入自适应动态路由 + 保留显式开关 | 开启「自主协作」后默认进入**每轮自适应路由（L0～L3）**，按当轮意图与改动特征自动在直通、轻协、复核、全流程闭环间切换；同时保留显式开关（手动拨片）供用户直接开启 `全流程闭环` 或 `交付复核`（仅本轮 / 持续）。 |
| **D4** | 重流程 L0 直通豁免 | 即使会话处于手动 `full_cycle`（含异步队列会话），当本轮被识别为确定性运维/Git/PR/部署/纯问答等 L0 指令时，允许走 L0 Fast-Path 跳过跨引擎方案质疑。 |
| **D5** | 按轮裁剪工具与声明式边界章 | 非 L3 轮次不向主会话 MCP / 提示词暴露 `plan / plan-step / deliver`；每轮附带简短「当前生效协作档位」声明，打破前轮上下文惯性。 |
| **D6** | RSI 进化档位（档位 B：自动快/中循环 + 门控慢循环） | 快循环（0-Token 统计画像与故障冷却）与中循环（经验规则蒸馏与动态召回）自动生效并带置信度衰减与异常回滚；慢循环（核心分流准则、派单模板、分工预设变异）必须先通过**离线轨迹回放门禁**，再灰测/晋升并支持自动回滚。 |
| **D7** | 反馈交互（纯 3-A + 3-C，主区零新增按钮） | 严守 `desktop/DESIGN.md` 极简心流：**主对话区不增加赞/踩等任何反馈按钮**；完全依赖隐式结构化信号（采纳/拒绝/取消/放弃/手动补派/返工/耗时）+ 对话自然语言纠偏 + 右侧「协作认知」抽屉的异步审阅（锁定 / 删除 / 回滚）。 |
| **D8** | 反思 / 做梦模式（Dream Mode）由用户显式开启 | 类似 Claude Dream 模式：中/慢循环的后台 LLM 反思由用户通过显式开关决定是否开启（默认关闭，不静默消耗 Token）；关闭时 Layer 0 出厂先验与快循环 0-Token 统计仍可独立工作。 |
| **D9** | 反思算力与预算控制 | 开启 Dream Mode 后，默认自动选择**用户已接入且综合成本最低的可用轻量引擎/模型**；同时在设置页支持手动指定反思专用模型，以及每日最大反思次数、单次/每日 Token 预算上限与空闲触发门槛。 |
| **D10** | 开源 Local-First 个人协作大脑 | 每个开源用户都在本机 SQLite 拥有完全私有、跨引擎共享的个人协作大脑；采用「出厂先验基因 → 个人全局大脑 → 项目级基因」三层架构，零默认云端上传，支持玻璃盒证据审计、脱敏导入/导出（含项目级 `.armil/collab-playbook.json`）与一键重置。 |

---

## 3. 总体架构

```mermaid
flowchart TB
    subgraph Kernel["不可变宪法内核（硬编码，永不进化）"]
        K1["四大安全红线 (delegation-safety.ts)"]
        K2["深度=1 / 权限封顶 / 禁自动 git push / 设备路由隔离"]
    end

    subgraph Online["每轮在线执行路径（0-Token 路由 + 精准注入）"]
        U["用户输入 + 工作区特征 + 会话态"] --> R["Per-Turn 自适应路由器\n(collab-router.ts)"]
        B0["Layer 0 出厂先验"] --> R
        B1["Layer 1 个人全局大脑\n(规则 + 模型画像)"] --> R
        B2["Layer 2 项目级基因\n(高危路径 + 仓内规则)"] --> R
        R --> D["本轮档位 L0 / L1 / L2 / L3\n+ 工具集裁剪 + Top-K 规则注入"]
        D --> E["主 Agent 执行与协作编排\n(DelegationCoordinator)"]
    end

    subgraph Telemetry["隐式与对话信号采集（主区零按钮）"]
        E --> T1["结构化轨迹落库 (collab_episodes)\nfindings 采纳/拒绝 · 取消/放弃 · 补派 · 耗时/Token · 软故障"]
        T1 --> FL["快循环 (0-Token 实时)\nEWMA 路由画像 · 故障/验证冷却"]
        FL --> B1
    end

    subgraph Dream["后台反思与 RSI 进化（Dream Mode，用户显式开启）"]
        T1 --> GATE["空闲 & 预算闸门\n(每日次数 / Token 上限 / 最低成本模型)"]
        GATE --> ML["中循环：反思蒸馏器\n提炼原子规则 + 置信度衰减淘汰"]
        ML --> B1
        ML --> B2
        GATE --> SL["慢循环：策略/模板变异器\n生成候选版本 (collab_policy_mutations)"]
        SL --> RP["离线轨迹回放门禁 (collab-replay.ts)\n校验 TP 不降 & FP 显著下降"]
        RP -->|"通过 → 灰测/晋升"| B1
        RP -->|"不通过 / 线上反弹 → 回滚"| AUDIT["玻璃盒审计抽屉 (3-C)\n查看证据 · 锁定 · 删除 · 回滚 · 导出/重置"]
    end

    Kernel -.硬约束拦截.-> E
    Kernel -.变更边界校验.-> SL
```

---

## 4. 支柱 A：每轮自适应协作路由（L0～L3）

### 4.1 二维决策矩阵与四级档位

| 档位 | 名称 | 典型触发特征 | 协作策略 | 暴露工具集 |
|---|---|---|---|---|
| **L0** | **直通快车道** | 纯问答/状态确认；单文件文案/样式/注释微调；**明确执行型运维/Git/PR/构建/部署命令**（如 `提交推送pr, 合并pr, 重新部署`） | 零自动委派；外部不可逆写操作仅按权限与人机确认处理，**绝不拉异构 Agent 质疑** | 仅保留 `agents / status`（若用户显式点名某个 Agent 则自动升档） |
| **L1** | **按需轻协** | 局部功能修复、单模块小改动、常规排查 | 主 Agent 独立完成为主；遇明确卡点、边界拿不准或用户提及第二意见时再自主轻委派 | `agents / status / delegate / continue / receipt` |
| **L2** | **交付复核** | 跨模块改动、状态机/并发/鉴权/数据迁移修改、命中项目级高危路径规则、历史同类改动检出率高 | 主 Agent 实现并自测后，按画像优选异构引擎/强模型做 1 路（或 2 路）只读复核闭环 | `agents / status / delegate / continue / receipt` |
| **L3** | **全流程闭环** | 大型需求/跨子系统重构/模糊探索需求、无人值守异步队列入队任务、或用户手动开启「全流程闭环」 | 完整三段式：`分析+方案质疑 → plan 风险门控 → plan-step 落地 → 测试实证 + deliver` | 全量工具（含 `plan / plan_step / deliver`） |

### 4.2 显式覆盖与 L0 逃生规则

1. **显式覆盖优先**：
   - 用户在输入框手动点选 `交付复核（仅本轮/持续）` → 档位下限抬升至 `L2`；
   - 用户手动开启 `全流程闭环（仅本轮/持续）` → 档位下限抬升至 `L3`；
   - 用户在当轮文本中显式点名某 Agent（复用既有 `directive.requested` 识别）→ 至少升至 `L1` 并尊重锁定的目标。
2. **重流程 L0 Fast-Path 豁免**：
   - 当会话因 `session` 持续态或 `intake-queue` 处于 `L3 (full_cycle)` 时，如果新一轮输入经 `collab-router.ts` 判定为 **确定性 L0 运维/发布指令**（无新需求拆解意图、无未交付的编码子任务阻塞），路由器自动将该轮标记为 `effectiveTier: 'L0'` 并允许新建独立轻链：
     - 不注入三段式硬约束提示词；
     - `validatePlanChallengeEvidence` 不再拦截；
     - 涉及 `git push` / 合并 PR / 重启部署等动作直接由主 Agent 按会话权限向用户请求人机确认或执行。
3. **本轮声明式边界章（Turn Policy Stamp）**：
   - 在每轮发往父会话的轻量指令头中明确声明本轮档位（例如 `【本轮协作档位：L0 直通】本轮为明确执行指令，不要委派其他 Agent 或提交审批方案，直接按权限边界执行或在需要时直接向用户确认。`），覆盖前序历史轮次留下的 `full_cycle` 提示词惯性。

### 4.3 软故障识别增强（解决 `Verification Required` 撞墙）

在 `delegation-outcome.ts` / `collab-telemetry.ts` 中新增非协议级软拦截识别规则：
- 当子任务无有效推理输出、耗时极短且正文命中 `Verification Required`、`Sign in required`、`CAPTCHA`、`Verify you are human`、`account suspended` 等模式时，将其归类为结构化故障 `faultKind: 'auth'`（子标签 `auth_verification_required`），而非普通 `needs_clarification`；
- 立即写入快循环路由冷却表（例如对该 `(engine, accountId)` 冷却 30 分钟，直至用户重新登录/刷新账号后自动解除），下一次选路直接跳过该失效账号，不再每次先白撞一遍。

---

## 5. 支柱 B：本机协作大脑与类 RSI 进化引擎

### 5.1 开源三层基因架构（Local-First）

所有状态持久化于本机 SQLite（绝不默认上报任何中心服务），读取时按 `Layer 2 > Layer 1 > Layer 0` 合并（用户 `pinned` 规则优先级最高）：

1. **Layer 0 · 出厂先验基因（Builtin Seed Priors）**
   - 随 Armil 开源代码内置的只读基线规则与初始权重，让每一位新安装用户在第 1 天即拥有合理边界：
     - 确定性 Git / PR / 发布 / 构建 / 问答指令 → L0 直通；
     - 单文件文案/注释/样式微调 → L0/L1 克制，不主动拉双核；
     - 命中 DB 迁移（如 `db.ts` / `migrations/`）、鉴权/安全/并发锁改动 → 倾向 L2 只读复核；
     - 认证拦截/高频 429 路由 → 自动短期降权。
2. **Layer 1 · 用户本机全局大脑（Private Global Brain）**
   - 存在用户各自机器的 `task-center.db`；
   - 学习**个人习惯**（偏快推进还是偏严谨复核）以及**本机已装引擎/模型/账号的真实表现**（无论用户装的是 Claude + Codex，还是 DSH + CodeBuddy + Pi + Gemini，都按各自实跑成绩自适应）；
   - **跨主控引擎共享**：今天用 Codex 主控学到的规律，明天切 Claude 或 Antigravity 做主控时同样生效。
3. **Layer 2 · 项目级协作基因（Project Brain）**
   - 绑定 `projectId`（按仓库指纹锚定），沉淀单个代码库的高危路径、易回归模块与有效验收方式；
   - **开源团队协作扩展**：支持一键脱敏导出项目级规则为 `.armil/collab-playbook.json`（自动剥离账号 ID、本机路径、私密片段与个人全局偏好），协作者克隆仓库后可选择性导入为该项目初始规则。

### 5.2 纯隐式 + 对话纠偏信号与双边奖励函数（防 Reward Hacking）

严格执行 **纯 3-A + 3-C**（主对话流零按钮）：

| 信号类别 | 自动采集来源（基于现有 SQLite 表 + 轻量归因） | 权重方向 |
|---|---|---|
| **TP（真高价值协作）** | `findings` 中至少 1 条 `adopted` 且含 `verification`；或 `plan` 经方案质疑后实质修订并避免后续返工 | 强正向（+） |
| **TN（高风险安心兜底）** | 高复杂度/高危改动（L2/L3）的只读复核返回 `PASS` 且未被取消/吐槽 | 弱正向/中性（防误杀高风险复核） |
| **FP（过度协作 / 噪音）** | L0/低复杂度改动触发委派且 0 有效发现；委派耗时/token 显著高于主任务且零采纳；运行中用户 `cancel`；失败后用户 `waive / dismiss` | 强负向（−） |
| **FN（漏协 / 偷懒惩罚）** | 路由器判 L0/L1 未协作，但随后用户手动点「补派校验」、同轮连续测试失败返工 ≥ 2 次、或用户切引擎救场 | 强负向（−，防止模型学会“永不协作”） |
| **自然语言纠偏（高权重）** | 下一轮用户消息命中纠偏语义（如*“这种简单命令别找其他 agent”*、*“以后改数据库记得叫 Codex 查一下”*、*“太慢了直接做”*），由 Dream 反思器结合前后两轮上下文提取为显式因果样本 | 最高权重（Direct Signal） |

### 5.3 三速进化闭环

#### 快循环（Fast Loop · 0-Token 实时统计）
- 每次委派或每轮对话结算时，纯 TypeScript 同步更新 `collab_route_stats` 与 `collab_episodes`：
  - 按指数加权移动平均（EWMA，半衰期约 14 天或最近 30 次调用）计算各路由的：
    - `effectiveHitRate`（真实采纳率 / 缺陷检出率）
    - `reliabilityScore`（成功率，剔除用户主动取消）
    - `latencyP50Ms` / `costEfficiency`
    - `cooldownUntil`（连续软认证失败或 429 时的自动退避截止时刻）
  - 实时影响 `choices()` 选路微调（在用户显式授权范围内优先健康且在该任务类型表现更好的候选）和软抑制提示。

#### 中循环（Medium Loop · Dream Mode 反思蒸馏）
- **仅在用户开启 Dream Mode 且通过空闲/预算闸门时触发**；
- 触发条件（满足其一且通过冷却与预算检查）：
  - 距离上次 Dream 已累计 ≥ `minEpisodesPerDream`（默认 8 条新 episode）；
  - 或出现 ≥ 1 条高权重信号（用户中途取消协作、手动补派校验、或检测到明显自然语言纠偏）；
  - 且驾驶舱当前无活跃运行轮次，已空闲 ≥ `idleMinutes`（默认 10 分钟）。
- 反思器以只读 JSON 结构化输入读取本批次 `collab_episodes` + 当前活跃规则，输出严格 Schema 校验的增删改操作：
  - `upsert_rule`：新增或合并原子规则（必须附带具体 `evidenceEpisodeIds[]`，单条规则正文 ≤ 160 字）；
  - `reinforce_rule` / `weaken_rule`：依据新证据升降置信度（`0.0 ~ 1.0`）；
  - `deprecate_rule`：淘汰连续 30 天未命中或被新证据反证的过时规则（**绝不修改 `status = 'pinned'` 的用户锁定规则**）。
- **每轮精准召回注入**：在线路由时按 `scope + taskKind + touchedPaths` 计算匹配分，仅注入 Top-K（最多 5 条、总字符 ≤ 1,200 字）高置信度（`>= 0.55`）规则，绝不让系统提示词无限膨胀。

#### 慢循环（Slow Loop · 策略/模板自演化 + 离线回放门禁）
- 当 Dream Mode 累计足够样本（如 ≥ 30 条含明确 TP/FP/FN 标签的 `collab_episodes`，或距离上次慢循环 ≥ 7 天且发现某类失败模式反复出现），反思器可提出结构化**候选变异（`collab_policy_mutations`）**，仅限以下 4 类安全靶点：
  1. `router_weights`：L0～L3 特征权重与高危路径匹配表；
  2. `turn_directive_template`：各档位注入主 Agent 的协作边界话术模板；
  3. `child_brief_template`：子任务审查单的核查重点结构；
  4. `preset_suggestion`：高频高收益组合自动生成推荐分工预设。
- **离线轨迹回放门禁（`collab-replay.ts`）**：
  - 候选变异必须先在本地历史轨迹集（划分为历史真检出集合 `S_TP` 与历史过度协作集合 `S_FP`）上离线回放评分；
  - **晋升门槛**：`S_TP` 召回率不得低于基线（允许误差 ≤ 2%），且 `S_FP` 误触发率相对基线下降 ≥ 15%，且总综合效用分提升；
  - 门禁通过后，按用户配置进入 `canary`（自动灰测接下来 10 个同类 episode，若取消率/手动补派率反弹 > 阈值则自动回滚至 `parent_version`）或 `pending_review`（在右侧认知抽屉等待用户一键启用）。

### 5.4 Dream Mode 算力选择与预算护栏

- **开关默认态**：`dreamEnabled = false`（显式 Opt-in，类似 Claude Dream 模式；设置页与认知抽屉清晰说明作用与预算上限）。
- **自动最低成本选路（`reflectorRouteMode = 'auto_cheapest'`，默认）**：
  1. 枚举当前已就绪且未处于冷却期的本机路由（来自既有 `routesForProject` / 全局路由目录）；
  2. 若 `config.ts` 价格表存在单价，按 `inputPerMTok + 3 * outputPerMTok` 升序排列；
  3. 无显式单价时按轻量模型启发式分桶排序：`flash-lite / haiku / mini / nano / flash / fast / sonnet`（优先 `low` effort）> 通用默认模型 > 旗舰重推理模型（`opus / max / xhigh / ultra` 排末位，绝不默认拿最贵档位跑后台反思）；
  4. 支持用户随时切换为 `reflectorRouteMode = 'pinned'`，手动锁定任意已接入 Agent + 模型 + 强度。
- **硬预算闸门**：
  - `dailyMaxRuns`（默认 `3` 次/天，范围 `1~20`）
  - `dailyTokenBudget`（默认 `60_000` tokens/天，按已知上报估算累计，超额自动推迟至次日）
  - `idleMinutes`（默认 `10` 分钟，驾驶舱活跃期间不抢占本机资源与账号并发额度）
  - 反思子任务运行在严格**无工作区写权限、无工具调用（pure text/JSON）**的隔离轻量调用中，杜绝任何副作用。

---

## 6. SQLite 持久化设计（迁移 v76，严格只追加）

在 `src/task-center/db.ts` 追加 `version: 76` 迁移（不修改任何已有迁移），新增 6 张独立表：

```sql
-- 1. 协作大脑与 Dream Mode 全局配置（单行表）
CREATE TABLE IF NOT EXISTS collab_brain_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  adaptive_routing_enabled INTEGER NOT NULL DEFAULT 1,
  fast_loop_enabled INTEGER NOT NULL DEFAULT 1,
  dream_enabled INTEGER NOT NULL DEFAULT 0,
  slow_loop_auto_canary INTEGER NOT NULL DEFAULT 1,
  reflector_route_mode TEXT NOT NULL DEFAULT 'auto_cheapest'
    CHECK (reflector_route_mode IN ('auto_cheapest', 'pinned')),
  reflector_agent_id TEXT,
  reflector_model TEXT,
  reflector_effort TEXT,
  daily_max_runs INTEGER NOT NULL DEFAULT 3,
  daily_token_budget INTEGER NOT NULL DEFAULT 60000,
  idle_minutes INTEGER NOT NULL DEFAULT 10,
  min_episodes_per_dream INTEGER NOT NULL DEFAULT 8,
  updated_at TEXT NOT NULL
);

-- 2. 每轮协作决策与结果归因样本（供快循环统计、Dream 反思与慢循环离线回放）
CREATE TABLE IF NOT EXISTS collab_episodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  chain_id TEXT,
  round_number INTEGER NOT NULL,
  primary_engine TEXT NOT NULL,
  task_kind TEXT NOT NULL,              -- ops_git_deploy | qa | micro_edit | feature | refactor | debug | unknown
  features_json TEXT NOT NULL,          -- 改动文件数、命中路径类别、字数、显式覆盖等脱敏特征
  routed_tier TEXT NOT NULL CHECK (routed_tier IN ('L0', 'L1', 'L2', 'L3')),
  manual_override INTEGER NOT NULL DEFAULT 0,
  applied_rule_ids_json TEXT,
  delegations_count INTEGER NOT NULL DEFAULT 0,
  adopted_findings_count INTEGER NOT NULL DEFAULT 0,
  rejected_findings_count INTEGER NOT NULL DEFAULT 0,
  cancelled_or_waived_count INTEGER NOT NULL DEFAULT 0,
  manual_dispatch_count INTEGER NOT NULL DEFAULT 0,
  rework_rounds INTEGER NOT NULL DEFAULT 0,
  total_delegation_ms INTEGER NOT NULL DEFAULT 0,
  total_delegation_tokens INTEGER NOT NULL DEFAULT 0,
  correction_excerpt TEXT,              -- 若后续轮次检测到自然语言纠偏，仅留精简脱敏摘录
  outcome_label TEXT CHECK (outcome_label IS NULL OR outcome_label IN ('tp', 'tn', 'fp', 'fn', 'mixed', 'neutral')),
  reward_score REAL,
  dream_processed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collab_episodes_pending
  ON collab_episodes(dream_processed_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_collab_episodes_project
  ON collab_episodes(project_id, task_kind, created_at DESC);

-- 3. 快循环路由/模型/账号滑动窗口画像
CREATE TABLE IF NOT EXISTS collab_route_stats (
  stat_key TEXT PRIMARY KEY,            -- scope|projectId|taskKind|engine|model|accountId
  scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
  project_id TEXT NOT NULL DEFAULT '',
  task_kind TEXT NOT NULL DEFAULT '*',
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  sample_count INTEGER NOT NULL DEFAULT 0,
  ewma_hit_rate REAL NOT NULL DEFAULT 0.5,
  ewma_reliability REAL NOT NULL DEFAULT 1.0,
  ewma_latency_ms REAL NOT NULL DEFAULT 0,
  auth_block_streak INTEGER NOT NULL DEFAULT 0,
  cooldown_until TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collab_route_stats_lookup
  ON collab_route_stats(scope, project_id, engine, model);

-- 4. 中循环经验规则库（三层基因中的 Layer 1 全局 + Layer 2 项目）
CREATE TABLE IF NOT EXISTS collab_brain_rules (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
  project_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('seed', 'dream', 'user', 'imported')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pinned', 'deprecated', 'deleted')),
  task_kinds_json TEXT NOT NULL,        -- 匹配的任务类别数组
  path_patterns_json TEXT,              -- 可选路径 glob/前缀匹配
  action_kind TEXT NOT NULL CHECK (action_kind IN ('tier_floor', 'tier_cap', 'prefer_route', 'avoid_route', 'prompt_hint')),
  action_payload_json TEXT NOT NULL,
  summary TEXT NOT NULL,                -- 人类可读且直接可注入的精简规则（<= 160 字）
  confidence REAL NOT NULL DEFAULT 0.6,
  evidence_episode_ids_json TEXT NOT NULL DEFAULT '[]',
  hit_count INTEGER NOT NULL DEFAULT 0,
  positive_hits INTEGER NOT NULL DEFAULT 0,
  negative_hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collab_brain_rules_active
  ON collab_brain_rules(scope, project_id, status, confidence DESC);

-- 5. 慢循环策略/模板候选变异与版本表
CREATE TABLE IF NOT EXISTS collab_policy_mutations (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  parent_version INTEGER,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('router_weights', 'turn_directive_template', 'child_brief_template', 'preset_suggestion')),
  scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
  project_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('candidate', 'pending_review', 'canary', 'active', 'rolled_back', 'rejected')),
  rationale TEXT NOT NULL,
  patch_json TEXT NOT NULL,
  replay_report_json TEXT,              -- 离线回放 TP/FP/总分对比报告
  canary_budget INTEGER NOT NULL DEFAULT 10,
  canary_samples INTEGER NOT NULL DEFAULT 0,
  canary_metrics_json TEXT,
  dream_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collab_policy_mutations_status
  ON collab_policy_mutations(target_kind, scope, project_id, status);

-- 6. Dream Mode 运行审计账本
CREATE TABLE IF NOT EXISTS collab_dream_runs (
  id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL CHECK (trigger IN ('idle_batch', 'high_signal', 'manual')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'skipped', 'failed')),
  engine TEXT,
  model TEXT,
  effort TEXT,
  episodes_analyzed INTEGER NOT NULL DEFAULT 0,
  rules_added INTEGER NOT NULL DEFAULT 0,
  rules_updated INTEGER NOT NULL DEFAULT 0,
  rules_deprecated INTEGER NOT NULL DEFAULT 0,
  mutations_proposed INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER,
  output_tokens INTEGER,
  duration_ms INTEGER,
  summary TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
```

---

## 7. 模块拆分与防 Hub 膨胀边界

严格遵守「巨型 Hub 仅作薄接线，新领域逻辑落独立模块」原则：

| 模块路径 | 职责边界 | 纯函数 / 副作用 |
|---|---|---|
| `src/task-center/collab-router.ts` | Per-Turn 意图/特征提取、L0～L3 决策、重流程 L0 Fast-Path 豁免、Top-K 规则召回、工具集裁剪与 Turn Policy Stamp 构造 | 纯函数 |
| `src/task-center/collab-telemetry.ts` | 软认证拦截识别、TP/TN/FP/FN 归因与双边奖励计算、自然语言纠偏启发式捕捉、快循环 EWMA 画像与冷却计算 | 纯函数 |
| `src/task-center/collab-brain-store.ts` | SQLite v76 读写、出厂先验基因合并、脱敏导出/导入（含项目 `.armil/collab-playbook.json`）与一键重置 | 持久化层 |
| `src/task-center/collab-replay.ts` | 慢循环候选变异的离线历史轨迹回放评估引擎、TP/FP 门禁判定与 Canary 自动回滚判定 | 纯函数 |
| `src/task-center/collab-dream-runner.ts` | Dream Mode 空闲检测、每日次数/Token 预算闸门、自动最低成本模型选路、异步反思与变异编排 | 调度与执行桥 |
| `desktop/src/ui/collaboration-brain.ts` | 右侧工作台「协作认知」抽屉（3-C：规则证据/锁定/删除、模型画像、进化版本 Diff/回滚、导出/重置）与 Dream Mode 设置子页 | 纯字符串渲染 |

现有文件仅做极薄接线：
- `delegation-coordinator.ts`：在 `beginUserChain` / `handlePlanIpc` / `onChildRoundSettled` / `control` 节点派发事件给 `collab-router` 与 `collab-telemetry`；
- `delegation-runtime.ts` / `collab-mcp-server.ts`：按本轮路由档位传入裁剪后的工具开关与 Turn Policy Stamp；
- `http.ts` & `device-route-policy.ts`：挂载 `/api/v1/collaboration/brain*` 路由（只读 `GET /api/v1/collaboration/brain` 对移动端与远端桌面开放；修改设置、触发做梦、导出/导入、重置限定本机管理员，移动端一律 `403 DESKTOP_ONLY`）。

---

## 8. 桌面端 UI 规划（严守 `desktop/DESIGN.md`）

1. **主对话区零变动**：不加任何 👍/👎 按钮或弹窗噪音；协作气泡与底栏保持简洁。
2. **协作设置 Popover 增量**：
   - 顶层默认显示「自适应协作（自动分档 L0～L3）」，下方保留显式覆写入口：「全流程闭环」「交付复核」；
   - 新增「后台反思（Dream）」设置子页：总开关（默认关）+ 模型选择（`自动选最省` / `手动指定`）+ 每日次数与 Token 预算 + 空闲触发分钟数 + 「立即整理一次」按钮。
3. **右侧工作台「协作认知」抽屉（3-C，无第 4 栏）**：
   - 复用现有协作链路抽屉，新增顶部分段 Tab：`当前链路 | 协作认知`；
   - 「协作认知」内设三个平实分区（90% 中性灰 + 10% 单一强调色，无大框套小框）：
     - **已学经验规则**：按全局 / 当前项目分组，每条标明置信度、命中次数与来源（出厂 / 反思 / 用户），点开直达关联历史会话证据，行内提供 `锁定` / `删除`；
     - **引擎与模型画像**：展示各模型/账号在当前项目的真实检出率、平均耗时与当前冷却态；
     - **进化日志与维护**：展示每次 Dream 运行摘要（消耗 Token、新增/淘汰规则、候选变异离线回放得分 + `回滚`），底部提供 `导出大脑 / 导入项目规范 / 重置`（行内二次确认，绝不用 `window.confirm`）。

---

## 9. 分阶段垂直实施切片建议

| 切片 | 目标与可验收产出 | 独立验证方式 |
|---|---|---|
| **V5-01 · 止血与自适应路由** | `collab-router.ts`（L0～L3 路由 + `full_cycle` L0 运维直通豁免 + 非 L3 隐藏 `plan/deliver` + Turn Policy Stamp）+ `Verification Required` 软故障识别 | 单测覆盖「推 PR/合并/部署」在 `standard` 与 `full_cycle` 下均零方案质疑、且非 L3 工具列表不含 `collab_plan` |
| **V5-02 · 协作大脑底座与快循环** | SQLite v76 迁移 + `collab-brain-store.ts`（含 Layer 0 出厂先验）+ `collab-telemetry.ts`（TP/TN/FP/FN 归因 + 0-Token EWMA 画像与软认证冷却） | 单测覆盖迁移幂等、故障冷却自动绕行、双边奖励防偷懒边界 |
| **V5-03 · Dream Mode 中循环** | `collab-dream-runner.ts`（显式开关、空闲检测、最低成本自动选路、每日次数/Token 预算闸门、反思蒸馏与 Top-K 动态注入）+ HTTP 路由与权限隔离 | 单测覆盖默认关闭零调用、预算超限拦截、规则合并与 `pinned` 不可覆盖、移动端 `403 DESKTOP_ONLY` |
| **V5-04 · 玻璃盒 UI（3-C）与导入导出** | `collaboration-brain.ts`（设置页 Dream 配置 + 右侧「协作认知」抽屉）+ 脱敏导出/导入 `.armil/collab-playbook.json` 与一键重置 | DOM 单测 + 亮暗/窄窗真实渲染验收 + 脱敏导出零凭据校验 |
| **V5-05 · 慢循环 RSI 与离线回放门禁** | `collab-replay.ts` + 候选变异生成 + 离线 TP/FP 回放门禁 + Canary 灰测与指标反弹自动回滚 | 回放单测覆盖：降低 FP 但损伤 TP 的候选必被拒；线上取消率反弹自动回滚上一版 |
| **V5-06 · 实机联调与活地图收敛** | 三引擎真实会话回归验收 + 更新 `docs/feature-map/`（挂接本设计稿与新模块 `owns`）+ `pnpm test` / `pnpm map:check` / `pnpm build` | 全量门禁通过 |
