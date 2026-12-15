# Armil / 偃师：面向 Agent 的分层 Feature Map 与架构防漂移治理设计方案

日期：2026-12-15

状态：`FM-01`～`FM-04` 已全部落地并通过机械校验与单测验证（9 Active + 2 Deprecated 切片、268+ 受管源码 100% 归属、89 条存量隔离棘轮基线、`AGENTS.md` + `.agents/skills/feature-map/` + `CLAUDE.md` 瘦身并锁死 ≤ 8 KB）；`FM-05`（高频验证配方深化与 `desktop/PRODUCT.md` 收口）留作后续迭代。

---

## 1. 背景、量化诊断与核心目标

### 1.1 当前仓库的四个真实痛点（实测诊断）

经过多轮高密度 Agent 协同迭代，当前仓库已经演进为包含控制核心、macOS Tauri 桌面端、iOS 伴侣端协议、33+ 开放式多 Agent 驱动、Worktree 治理与自主协作编排的大型系统。现行文档与上下文组织方式已出现明显失效信号：

1. **巨型入口上下文过载且已开始失真**：
   - [CLAUDE.md](../../../CLAUDE.md) 体积已膨胀至 **132.7 KB**（260 行超长压缩段落），混杂了启动命令、逐文件模块清单与 50+ 条错题本。新启动的 Coding Agent 要么被海量无关细节稀释注意力，要么干脆跳过关键约束。
   - 更关键的是，**文档已经落后于代码**：近期落地的协作 v3（`collaboration-v3.ts` / `collaboration-delivery.ts`）、开放多 Agent 引擎驱动（`src/task-center/engines/`）、多账号池与额度遥测（`account-*.ts`）、移动端伴侣配对（`push-relay.ts` / `host-keep-awake.ts` / `tailscale-probe.ts`）均未完整反映在 `CLAUDE.md` 模块地图中。
   - 仓库缺少 `AGENTS.md`，Codex / `agy` 等非 Claude 引擎冷启动时无法零配置命中统一入口约束。
2. **文档按“文件路径”和“历史迭代切片”组织，而非按“当前活功能”组织**：
   - 现有 `docs/` 下有 77+ 篇 Markdown（含 20+ 篇 `docs/superpowers/specs/` 和十余篇 `docs/acceptance/`），大多按 `CK-01`、`WT-01`、`CD-01`、`CD2-01`、`MA-01`、`PC-01` 等历史开发批次追加。
   - 当 Agent 接手一个真实业务需求（如“修协作子会话审批卡片”或“改 Worktree 卸载后的 Diff 查看”）时，无法从**当前活着的业务功能**直接穿透到端到端链路，也缺少“如何到达界面并跑通真实运行验证”的确定路径。
3. **8 个巨型共享 Hub 文件导致“知道文件也找不到落点”**：
   - 当前全仓有 8 个高频跨功能汇聚文件合计 **55,398 行**：
     - `desktop/src/ui/cockpit.ts`（18,371 行）
     - `src/task-center/local-executor.ts`（10,923 行）
     - `desktop/src/cockpit.css`（6,999 行）
     - `src/task-center/store.ts`（6,140 行）
     - `src/task-center/http.ts`（4,876 行）
     - `desktop/src/cockpit.ts`（3,119 行）
     - `src/task-center/api-contract.ts`（3,031 行）
     - `src/task-center/db.ts`（1,939 行）
   - 如果地图只给到文件路径，冷启动 Agent 仍会在万行巨文件里盲搜或把新逻辑继续堆进巨文件，加速架构腐化。
4. **工厂模式与旧飞书链路已成为待移除的历史包袱**：
   - 仓库内仍有 **47 个** 工厂/总协调/飞书通道相关 `src/task-center/` 文件、**25 个** 工厂桌面端文件以及 `src/{index,im,core,cli,app,mcp}/` 整套旧飞书 Bot 链路。
   - 若不在架构地图与测试层面画清隔离墙，日常开发驾驶舱的 Agent 既容易被历史概念干扰，又可能无意引入新的反向依赖，抬高未来移除包袱的成本。

### 1.2 poteto（Lauren Tan / Grok Bot）思路在本项目的转化

借鉴 Grok Bot 负责人 poteto（`pstack`、`poteto/verification-skill-example`、园丁 `samwise`）的核心工程方法，并将其扩展为同时覆盖**代码架构防漂移**与**运行时验证导航**：

1. **Feature Map 是面向冷启动 Agent 的“物化记忆”**：按用户可见的活功能切成轻量 Markdown 切片，按需只读 1–2 篇，消除“每次开新会话都重新探索全仓”的 Token 浪费与路径幻觉。
2. **每个功能面回答确定性问题**：不仅讲清“代码在哪、架构红线是什么”，还按 poteto 原意讲清**用户/测试如何到达该功能、如何用探针/接口/界面驱动并拿到可证伪证据、以及哪里最容易骗人（Gotchas）**。
3. **遵循纠偏金字塔（结构与自动化测试 > Skill 规程 > 人工盯防）**：静态文档必然腐烂；必须把路径存在性、源码归属覆盖、巨型 Hub 符号锚点、依赖隔离棘轮与文档体积上限下沉到 `pnpm test` 机械校验中，并配以标准维护 Skill 形成闭环。

### 1.3 设计目标与非目标

**目标**：
1. 建立独立分层的 `docs/feature-map/` 体系，同时服务于**代码与架构导航（防漂移）**与**运行时到达与验证（poteto verification）**。
2. 按 **9 篇 Active 核心切片 + 2 篇 Deprecated 隔离切片** 重新划分全仓功能面，彻底摆脱按文件列表和历史迭代号堆砌的现状。
3. 落地接入 `pnpm test` 的机械防漂移检验脚本与 `active → deprecated` 单向依赖棘轮，既守住日常架构边界，又为后续移除工厂模式与旧飞书链路铺平拆卸清单。
4. 以“先立新、核对无漏、再瘦身”的渐进节奏，将 `CLAUDE.md` 从 132.7 KB 治理瘦身至 **≤ 6 KB** 并锁死体积上限。

**非目标（Out of Scope）**：
- 本方案**不删除**工厂模式或旧飞书链路的业务代码（只建立隔离区、登记存量耦合点并阻止新增耦合；真正删除作为后续独立任务按隔离图执行）。
- 本方案**不重构** `desktop/src/ui/cockpit.ts` 或 `local-executor.ts` 等巨型文件本身（通过符号级锚点与防膨胀红线先止血、引导后续增量拆分）。
- 不引入重型外部静态分析或文档站点框架，全部采用原生 Markdown + YAML frontmatter + 零额外依赖的 TypeScript 校验脚本。

---

## 2. 已确认的架构决策（FM-D1 ～ FM-D10）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| **FM-D1** | 存放位置与跨引擎可见性 | `docs/feature-map/` 作为项目级唯一事实来源（人、PR、单测、所有 Agent 均直观可读）；配套操作与巡检工作流放在 `.agents/skills/feature-map/`（并软链至 `.claude/skills/feature-map`）；根目录新增薄 `AGENTS.md` 与瘦身后的 `CLAUDE.md` 共享 L0 入口。 |
| **FM-D2** | 四层上下文架构 | 严格分层：`L0`（超轻入口 `CLAUDE.md` / `AGENTS.md`）→ `L1`（总索引 `docs/feature-map/README.md`）→ `L2`（11 篇按活功能切片 `docs/feature-map/features/*.md`）→ `L3`（Skill 工作流 + `check-feature-map` 机械测试）。各层职责互斥，杜绝重复搬运。 |
| **FM-D3** | 9 Active + 2 Deprecated 划分 | 驾驶舱主线 6 篇 + 平台底座 3 篇设为 `status: active`（全力写深导航、不变量与验证配方）；工厂/总协调与飞书/旧 Bot 收口为 2 篇 `status: deprecated` 隔离切片（日常开发跳过，专做冻结红线与未来拆卸地图）。 |
| **FM-D4** | 文件唯一归属 + 巨型 Hub 符号锚点 | 除共享 Hub 外，受管目录内每个源码文件必须被**恰好 1 篇**切片在 `owns` 中声明（100% 覆盖、零孤儿、零双主）；8 个共享巨型 Hub 设唯一主归属，其余触及该 Hub 的切片通过 `touches` 声明**稳定符号 / API 路由 / DOM `data-*` 锚点**（严禁使用易腐烂的行号）。 |
| **FM-D5** | 机械防漂移接入 `pnpm test` | 新增 `scripts/ops/check-feature-map.ts` 与 `tests/feature-map.test.mjs`，直接纳入 `pnpm test`（同时暴露 `pnpm map:check`）。纯文件读写与轻量正则校验，目标耗时 < 300ms，零网络、零子进程。 |
| **FM-D6** | `active → deprecated` 单向依赖棘轮 | 校验引擎扫描全部 Active 源码文件的相对 `import`，并与 `docs/feature-map/quarantine-baseline.json` 比对：**禁止新增任何 `active → deprecated` 依赖**；存量耦合点逐一登记，随着后续解耦只减不增（基线里已消除的陈旧条目同样报错提示收紧）。 |
| **FM-D7** | 体积预算硬上限 | 为防止文档再次膨胀失效，机械测试强制校验体积上限：`docs/feature-map/README.md` ≤ 8 KB、单篇 Active 切片 ≤ 10 KB、单篇 Deprecated 切片 ≤ 12 KB；`CLAUDE.md` 在 `FM-04` 瘦身完成后锁死 ≤ 8 KB（瘦身前以 `claudemdBudgetEnforced: false` 过渡）。 |
| **FM-D8** | 渐进瘦身、零断崖切换 | `FM-01`～`FM-03` 阶段保持 `CLAUDE.md` 原有正文不动，仅顶部加薄导航指针；经覆盖核对确认无有效知识丢失后，在 `FM-04` 正式迁出逐文件模块地图并按域分流错题本，再打开 `CLAUDE.md` 体积硬上限。 |
| **FM-D9** | 错题本分流与淘汰机制 | `CLAUDE.md` 现有 50+ 条错题本按三类处置：① 仍可能踩中的反直觉活坑 → 下沉至对应切片的「活坑记录」；② 仅属工厂/旧飞书的坑 → 归档进对应 `deprecated-*` 切片或直接清理；③ 已完全由自动化测试/类型守卫兜底的历史修复流水账 → 不再占用常驻上下文。 |
| **FM-D10** | 运行时验证分级务实落地 | 每篇 Active 切片的验证段按三档诚实标注可立即执行的手段：① 确定性单测 / JSDOM；② 隔离 CLI 探针（`scripts/probes/cockpit/*`）；③ 运行中本地核心 / 浏览器 / WKWebView / 真机打包验证路径及证据要求。缺自动端到端配方处诚实标明当前验证边界，不编造不存在的命令。 |

---

## 3. 四层上下文与文档架构设计

### 3.1 总体流转架构

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  L0：冷启动入口（每次会话必读，目标 ≤ 6 KB）                                   │
│  • CLAUDE.md（Claude Code）   • AGENTS.md（Codex / agy / 通用 ACP）           │
│  内容：项目定位 + 高频命令 + ≤10 条全局硬红线 + 强制查图指令 + 术语/视觉指针     │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼ 动手改任何功能前先读总索引
┌──────────────────────────────────────────────────────────────────────────────┐
│  L1：功能总索引与架构拓扑（docs/feature-map/README.md，≤ 8 KB）                │
│  • 四条主线与单一事实来源（Active 9 域 vs Deprecated 2 隔离域）                │
│  • 「任务意图 / 症状 → 命中哪篇切片」路由表                                    │
│  • 公共运行时前置条件（本地核心 / Vite / Tauri / 隔离探针）+ 回归扫查顺序       │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼ 按任务精准加载 1～2 篇切片
┌──────────────────────────────────────────────────────────────────────────────┐
│  L2：按当前活功能切片（docs/feature-map/features/*.md，每篇 ≤ 10 KB）          │
│  • 9 篇 Active 核心切片：定位边界 + 架构不变量 + 端到端代码/锚点 + 到达 + 验证 + 坑 │
│  • 2 篇 Deprecated 隔离切片：冻结红线 + 资产清单 + 存量耦合接缝 + 拆卸测试清单   │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼ 改动与验收形成闭环
┌──────────────────────────────────────────────────────────────────────────────┐
│  L3：防漂移闭环（机械校验 + Agent Skill）                                     │
│  • tests/feature-map.test.mjs（接入 pnpm test）：                              │
│    死链检查 + 符号锚点校验 + 全仓归属覆盖 + Active→Deprecated 棘轮 + 体积上限   │
│  • .agents/skills/feature-map/SKILL.md（软链至 .claude/skills/feature-map）：  │
│    Navigate（开发前查图）→ Verify（按图实测）→ Sync（修图）→ Garden（定期巡检） │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 各文档的唯一职责边界（消除多处重复维护）

| 文件 / 目录 | 唯一事实来源（只写什么） | 明确禁止写什么 |
|---|---|---|
| `CLAUDE.md` / `AGENTS.md` | 极简冷启动路由、全局不可违背红线、常用命令速查 | 逐文件清单、历史迭代编号流水账、单功能实现细节、局部错题本 |
| `CONTEXT.md` | 领域术语表（单一词汇标准，消除命名歧义） | 代码路径清单、操作步骤 |
| `desktop/DESIGN.md` | 视觉设计系统与交互铁律（色阶、字号、栅格、Reicon、延时菜单） | 后端架构、模块路径 |
| `desktop/PRODUCT.md` | 产品定位、用户画像、顶层产品原则（在 `FM-05` 逐步剥离历史切片流水账） | 逐版本工程验收流水账 |
| `docs/feature-map/features/*.md` | **当前活着的系统事实**：功能边界、架构不变量、代码落点与符号锚点、运行时到达与验证路径、活坑 | 历史开发过程叙事（如“CK-03 第一版做了什么、后来改成什么”） |
| `docs/superpowers/specs/*.md` | 设计决策的历史档案与方案评审记录（只读参考，由切片 frontmatter `specs` 反向引用） | 作为 Agent 日常开发的直接操作地图 |

---

## 4. Feature Map 切片 Schema 与统一模板

### 4.1 YAML Frontmatter 机械契约

每篇 `docs/feature-map/features/<id>.md` 顶部必须包含标准 YAML frontmatter（使用仓库已有依赖 `yaml` 解析，并经 `zod/v4` 严格校验）：

```ts
export type FeatureStatus = 'active' | 'deprecated';

export interface HubTouchSpec {
  /** 共享巨型 Hub 或跨模块入口文件路径（相对仓库根） */
  file: string;
  /** 该功能在 Hub 文件中的稳定锚点：导出符号、方法名、HTTP 路由片段或 DOM/CSS 标记 */
  anchors: string[];
}

export interface FeatureMapFrontmatter {
  /** 与文件名一致的 kebab-case 标识，如 cockpit-goal-mode */
  id: string;
  /** 中文功能域标题 */
  title: string;
  /** active = 日常核心；deprecated = 待剥离隔离区 */
  status: FeatureStatus;
  /** 所属大类：cockpit | platform | deprecated */
  group: 'cockpit' | 'platform' | 'deprecated';
  /** 一句话说明该功能域负责什么（供索引生成与快速路由） */
  summary: string;
  /** 触发检索的业务关键词/症状词（便于 Agent 与索引快速匹配） */
  keywords: string[];
  /**
   * 本切片唯一归属的源码路径或目录 glob（相对仓库根）。
   * 规则：所有受管源码文件必须恰好落入一个切片的 owns，禁止重叠、禁止遗漏。
   */
  owns: string[];
  /** 本切片跨越的共享 Hub 文件及稳定锚点（不争抢 owns 所有权） */
  touches?: HubTouchSpec[];
  /** 核心自动化测试文件列表（支持精准路径或单层 glob） */
  tests: string[];
  /** 隔离探针或验收脚本（可选） */
  probes?: string[];
  /** 历史背景设计文档链接（可选，仅作溯源参考） */
  specs?: string[];
}
```

### 4.2 Active 切片统一 6 段模板

```markdown
---
id: <feature-id>
title: <功能域名称>
status: active
group: cockpit | platform
summary: <一句话核心职责>
keywords: [...]
owns: [...]
touches:
  - file: src/task-center/http.ts
    anchors: ["/api/v1/...", "..."]
tests: [...]
probes: [...]
specs: [...]
---

# <功能域名称>

## 1. 功能边界（What Exists & Non-goals）
- **当前提供**：3～6 条用户可见/系统可见的现行能力。
- **明确不管（Non-goals）**：指出相邻功能归谁管（附链接到对应切片），防职责越界。

## 2. 架构不变量与防漂移红线（Architecture Invariants）
- 列出 4～8 条**不可违背的设计铁律**（单一事实来源、状态机约束、权限/安全边界、跨端/旧核心兼容红线、巨型 Hub 防膨胀约束）。

## 3. 端到端代码导航（Code Map）
按调用链分四层精简列明关键模块与共享 Hub 符号锚点（不写行号）：
- **桌面 UI / Tauri 壳**：...
- **API 契约与 HTTP/SSE 路由**：...
- **核心编排与驱动**：...
- **持久化 / 文件系统 / 运行时目录**：...

## 4. 运行时如何到达（How to Reach It）
- **前置条件**：需要哪种启动形态（本机核心 / 桌面 Vite / 打包 Tauri / 特定 CLI 或配置）。
- **用户视角入口**：具体页面位置、按钮文案、快捷键、斜杠命令、深链接或 CLI 命令。
- **关键状态与 DOM/API 观察点**：怎么确认自己已经到达正确页面或状态。

## 5. 如何驱动与验证（How to Drive & Verify）
- **快速单测**：精确可复制的 `npx tsx --test ...` 命令。
- **隔离探针 / 真 CLI 验证**：精确探针命令与前置参数（是否需要 `pnpm build`、是否调用真实模型）。
- **运行中界面 / 真机验证配方**：从启动到观察结果的最小闭环步骤及必须保留的证据（HTTP 响应、DOM/布局、WKWebView、日志回执）。

## 6. 活坑记录（Gotchas）
- 仅保留该域当前仍可能踩中的反直觉雷区，统一格式：`症状 → 根因 → 正确做法（关联守卫测试）`。
```

### 4.3 Deprecated 隔离切片统一 4 段模板

```markdown
---
id: deprecated-<area>
title: "[Deprecated] <待剥离区域>"
status: deprecated
group: deprecated
summary: <一句话说明为何冻结及日常开发应跳过>
keywords: [...]
owns: [...]
tests: [...]
probes: [...]
---

# [Deprecated] <待剥离区域>

## 1. 隔离与冻结红线（Quarantine Rules）
- 明确声明：日常驾驶舱开发**不要读取或修改**此域；禁止任何 Active 模块新增对此域的 `import`（由 `tests/feature-map.test.mjs` 棘轮机械拦截）。

## 2. 资产范围与可整块删除清单
- 按目录/子系统列出归属文件与运行时产物（明确标出**绝对不能误删的相邻 Active 文件**）。

## 3. 存量 Active → Deprecated 耦合接缝（拆卸前必解）
- 逐条列出目前仍被 Active 代码引用的具体文件与符号、解耦改造方案（提取纯工具 / 拆掉接线 / 迁移设置页）。

## 4. 删除时同步清理清单
- 对应的 `package.json` 脚本、测试文件、验收脚本、配置字段与部署模板。
```

---

## 5. 9 Active + 2 Deprecated 功能域划分与实测耦合全景

### 5.1 9 篇 Active 核心切片清单

| # | 切片 ID | 核心覆盖范围与主要归属模块 | 关键不变量预览 | 核心验证手段预览 |
|---|---|---|---|---|
| 1 | `cockpit-sessions` | 本机会话全生命周期、增量 SSE 流、权限三档、模型/effort 切换、本地命令、原生终端交出/接回 (`local-executor.ts`, `session.ts`, `session-stream.ts`, `session-model.ts`, `codex-session.ts`, `codex-live.ts`, `agy-live.ts`, `live-input.ts`, `permission.ts`, `docker/worker/agent-os-relay`, `desktop/src/cockpit.ts`, `desktop/src/ui/cockpit.ts`, `session-terminal.ts`, `ui/question-card.ts`) | 控制目录 `inbox/receipts` 原子协议；`bypassPermissions` 仅限本机 `executor: local`；会话流回调一律 `guard`；新域逻辑不继续堆入万行 `cockpit.ts`/`local-executor.ts` | `cockpit.test.mjs`、`cockpit-recovery.test.mjs`、`cockpit-session-stream.test.mjs` + `scripts/probes/cockpit/{claude,codex,agy}-*` |
| 2 | `cockpit-engines-and-accounts` | 开放式多 Agent 4 协议驱动（33+ 预设 / ACP Registry / 自定义）、两级 CLI 扫描安装、多账号隔离池/额度遥测/自动轮换、进程治理与空闲休眠 (`src/task-center/engines/**`, `account-*.ts`, `agy-auth.ts`, `codex-bin.ts`, `cli-scanner.ts`, `cli-installer.ts`, `cockpit-account-contract.ts`, `cockpit-engines-routes.ts`, `engine-account-registry.ts`, `local-processes.ts`, `desktop/src/ui/engines-accounts*.ts`, `ui/brand-icons.ts`, `ui/processes-settings.ts`, `ui/usage-format.ts`) | 废除三引擎硬编码枚举，开放 `EngineId` + `EngineCapabilities`；按 `accountPool` 能力分层绝不硬塞空额度条；配置变更触发热驻留进程退场与独立 PGID 后代清理 | `cockpit-multi-agent-drivers.test.mjs`、`cockpit-account-*.test.mjs`、`cockpit-process-governance.test.mjs`、`session-models.mjs` |
| 3 | `cockpit-projects-and-worktrees` | 本地优先多项目热管理、Local/Worktree 双模式、按轮树快照与 Diff、卸载冻结/无损复水/零破坏应用回本地/建分支、生命周期钩子与盘点清理 (`local-worktrees.ts`, `project-registry.ts`, `project-inspection.ts`, `fs-snapshot.ts`, `docker/worker/local-snapshots.cjs`, `desktop/src/ui/worktrees-settings.ts`, `ui/project-inspection.ts`) | 非 Git 目录锁定 `local` 绝不删用户目录；Detached HEAD 启动零 `agent-os/*` 分支污染；绝不按天数自动删除未合入 `refs/agent-os/archived/*`；冲突预检零破坏 | `cockpit-diffs.test.mjs`、`cockpit-local-projects-*.test.mjs`、`cockpit-worktrees.test.mjs`、`claude-snapshot-boundary.mjs` |
| 4 | `cockpit-workbench-and-inputs` | 右侧分屏工作台（文件树 + CodeMirror 6 编辑器/合并对比）、文件链接与白名单外部打开、附件上传/预览/原生送达、本机/内置技能扫描与 `/` 菜单 (`session-files.ts`, `attachments.ts`, `session-skills.ts`, `desktop/src/workbench.ts`, `attachments.ts`, `links.ts`, `native-open.ts`, `slash.ts`, `ui/file-editor-*.ts`, `ui/composer-*.ts`, `ui/skills*.ts`, `ui/slash*.ts`, `ui/popover-position.ts`) | 工作台路径严防符号链接逃逸与 `.git` 写操作；编辑写回必须 `expectedEtag` 乐观锁 + `O_EXCL` 原子落盘；附件按文件头验真、`/files/raw` 附 `sandbox` CSP；`/` 菜单过期标脏不清空防降级胶囊 | `cockpit-attachments.test.mjs`、`session-skills.test.mjs`、`cockpit-skills-version-dom.test.mjs`、workbench 相关单测 + `probes/cockpit/attachments.mjs` |
| 5 | `cockpit-goal-mode` | 三引擎原生目标模式（Codex `thread/goal/*`、Claude `/goal` + Stop hook、agy `/goal` + 标记协议）、Goal Dock Bar、预算恢复与超长时提醒 (`desktop/src/ui/goal-bar.ts` + `touches` 锚定 `local-executor.ts` / `codex-live.ts` / `agy-live.ts` / `http.ts` / `ui/cockpit.ts`) | 底层仅走公开稳定协议；未设目标零 UI 占位；目标活跃豁免空闲休眠、撞 429 自动跨号轮换；交接不自动延续目标 | `cockpit-goal-{http,lifecycle,parsers,slash-and-notify}.test.mjs` + `probes/cockpit/{codex,claude,agy}-goal-mode.mjs` |
| 6 | `cockpit-handoff-and-collaboration` | 跨会话快照转交、本会话原地交接、能力落差预检、File-Box IPC + 本机 stdio MCP 协作服务、主从子会话编排、协作 v2 弹性范围与四大安全红线、协作 v3 分发与透视 (`handoff-briefing.ts`, `handoff-preflight.ts`, `delegation*.ts`, `collaboration-*.ts`, `collab-mcp-server.ts`, `native-subagents.ts`, `scripts/cockpit/yanshi-collab*.cjs`, `desktop/src/session-switch.ts`, `ui/delegation-ui.ts`, `ui/collaboration-*.ts`) | 机械强制嵌套深度 = 1；子权限 ≤ 父权限封顶；L2 四大安全红线穿透 `bypassPermissions` 冒泡阻断；`auto_delegation` 独立记账不污染人工介入北极星；零网络本机 IPC/MCP | `cockpit-handoff.test.mjs`、`cockpit-inplace-switch.test.mjs`、`cockpit-delegation-*.test.mjs`、`cockpit-collaboration-v2-*.test.mjs`、`cockpit-collaboration-v3.test.mjs` + `probes/cockpit/*-delegation.mjs` |
| 7 | `mobile-companion-and-pairing` | 双主体令牌模型（`aos_*` / `aos_dev_*`）、`DESKTOP_ONLY` 权限墙、二维码/Tailscale 配对、防休眠 `caffeinate`、Push Relay 与桌面活跃静默 (`auth.ts`, `host-keep-awake.ts`, `tailscale-probe.ts`, `push-relay.ts`, `desktop/src/qr.ts`, `desktop/src/desktop-activity.ts`, `ui/mobile-settings.ts`) | 移动端在 HTTP 层机械拦截工厂门禁、核心重启与引擎/密钥写入（`403 DESKTOP_ONLY`）；默认 `center:token rotate` 不踢手机；Push 默认脱敏、关闭脱敏强制行内确认；`/api/v1/*` 对 iOS 增量兼容 | `mobile-companion-core.test.mjs`、`desktop-mobile-pairing.test.mjs` |
| 8 | `desktop-shell-and-ux` | Tauri 2 Rust 外壳（钥匙串/深链接/macOS 原生通知/外部应用与终端拉起/本机 CLI 探测）、桌面入口与连接管理、通知去重、会话滚动锚定、`DESIGN.md` 视觉与渲染规范 (`desktop/src-tauri/src/*.rs`, `desktop/src/main.ts`, `credentials.ts`, `deep-link.ts`, `notifications.ts`, `cockpit.css`, `styles.css`, `env.d.ts`, `ui/connect.ts`, `ui/dom.ts`, `ui/icons.ts`, `ui/session-log-scroll.ts`) | 令牌仅存钥匙串；严禁 `window.confirm/alert/prompt`（WKWebView 静默取消）；严禁对会话轮次加 `content-visibility: auto`；严格遵守 `desktop/DESIGN.md`（90/10 中性色、Geist、4px 栅格、Reicon） | `desktop-native-dialogs.test.mjs`、`desktop-session-log-scroll.test.mjs`、Tauri Rust `cargo test`、`pnpm --filter agent-os-desktop build` + 真实 WKWebView/浏览器渲染检查 |
| 9 | `core-runtime-storage-and-ops` | 控制核心进程入口、SQLite 只追加编号迁移、单核心锁、配置与桌面覆盖、HTTP/SSE/OpenAPI 总线、运行时自省与一键平滑重启、保留清理、部署与运维脚本 (`main.ts`, `db.ts`, `store.ts`, `scheduler.ts`, `executor.ts`, `templates.ts`, `config.ts`, `setup.ts`, `setup-overrides.ts`, `core-lock.ts`, `core-runtime.ts`, `http.ts`, `api-contract.ts`, `retention.ts`, `token-cli.ts`, `system-proxy.ts`, `desktop/src/api.ts`, `sse.ts`, `live-board.ts`, `core-sync.ts`, `types.ts`, `scripts/ops/{backup,health,migrate,deploy-app.sh}`) | SQLite 是唯一事实来源，迁移严格只追加且升级前备份；核心重启不杀 detached `relay.cjs`；桌面托管密钥不进进程 env；未定价或脱机变更安全降级 | `core-runtime-restart.test.mjs`、`desktop-core-sync-and-restart.test.mjs`、`store` / `db` / `http` / `retention` 相关测试 + `pnpm center:health` |

> **巨型 Hub 防膨胀红线（写入相关切片不变量）**：
> 凡 `desktop/src/ui/cockpit.ts`（18k 行）、`src/task-center/local-executor.ts`（11k 行）、`store.ts`（6k 行）、`http.ts`（4.8k 行）四座巨型 Hub，后续新增功能逻辑**必须**落在对应独立域模块（如 `engines/drivers/*`、`delegation-*.ts`、`ui/*-controller.ts`），Hub 内只允许保留薄接线调用，严禁把新业务状态机或完整渲染模板直接塞入 Hub。

### 5.2 2 篇 Deprecated 隔离切片与实测耦合接缝清单

| # | 切片 ID | 隔离资产范围（当前实测统计） |
|---|---|---|
| 10 | `deprecated-factory-and-coordination` | 44 个 `src/task-center/` 工厂/门禁/容器/远端 Worker/代理/总协调文件 + 25 个 `desktop/src/` 工厂大厅与设置文件 + `docker/worker/{Dockerfile,agent-os-escalate,apparmor-codex,seccomp-codex.json,codex/,gemini/}` + `scripts/ops/worker-image.ts` + `scripts/acceptance/` + `scripts/probes/pc07/` |
| 11 | `deprecated-feishu-and-legacy-bot` | `src/task-center/{channel.ts,feishu-inbound.ts,notifier.ts}` + 整套旧飞书进程 `src/{index.ts,deploy-cli.ts,probe-cli.ts,probe-app-tool.ts,im/**,core/**,cli/**,app/**,mcp/**}` |

> **关键防误删预警（已在本次源码审计中实测确认）**：
> 1. `docker/worker/agent-os-relay` 与 `docker/worker/local-snapshots.cjs` 虽然物理路径位于 `docker/worker/` 下，但它们是 **Active 驾驶舱核心运行时**（`LocalStageExecutor` 启动所有本机引擎会话与轮次树快照均强依赖它们），因此明确归属 `cockpit-sessions` / `cockpit-projects-and-worktrees`，未来删除 Docker Worker 时**必须先迁出保留**！
> 2. `desktop/src/ui/usage-format.ts` 已被 Active 的 `ui/engines-accounts.ts`（多账号 5H/7D 额度展示）使用，因此归属 Active `cockpit-engines-and-accounts`，不可随工厂 `ui/usage.ts` 删除。

**本次实测扫描出的全仓存量 `active → deprecated` 耦合清单（共 22 个 Active 文件、89 条边，含 `scripts/ops/{backup,health,migrate}.ts`；其余 100+ 个 Active 文件已 100% 零耦合）**：

1. **零散小工具抽取点（极易解耦，合计仅 6 处轻量符号引用）**：
   - `src/task-center/{core-lock,local-executor,session-model,session-skills}.ts` → `src/core/process-identity.ts`（仅进程存活与启动身份纯工具；移除旧飞书前直接内移入 `src/task-center/` 即可）。
   - `src/task-center/{local-executor,delegation-runtime}.ts` → `src/task-center/docker-executor.ts`（仅引用 1 个纯函数 `stageLogPath`）。
   - `src/task-center/delegation-coordinator.ts` → `src/task-center/work-item-control.ts`（仅引用 `WorkItemControlError` 错误类）。
   - `src/task-center/account-usage.ts` → `src/task-center/model-usage.ts`（仅引用 `costMicros / microsToUsd / MICROS_PER_USD / NormalizedUsage`）。
   - `desktop/src/{ui/cockpit,api}.ts` → `desktop/src/timeline.ts`（仅引用 `formatMobileActor` 与类型 `HistoryEvent`）。
   - `desktop/src/live-board.ts` → `desktop/src/board.ts`（实时 SSE 看板连接态封装）。
2. **组装与共享骨架接线点（删除工厂模式时集中剥离）**：
   - 后端：`src/task-center/{main,http,api-contract,store,scheduler,executor,retention,setup}.ts`（核心启动装配、HTTP 路由注册、Schema 聚合、存储与清理接线）。
   - 前端：`desktop/src/main.ts` → `desktop/src/ui/app.ts`（顶栏「工厂」入口切换与旧核心大厅回退）。

以上全部存量耦合边将固化为 `docs/feature-map/quarantine-baseline.json`，进入 `tests/feature-map.test.mjs` 的单向棘轮守卫。

---

## 6. L3 机械防漂移校验引擎设计

新增脚本 `scripts/ops/check-feature-map.ts`（同时导出纯函数 `verifyFeatureMap(rootDir)` 供 `tests/feature-map.test.mjs` 直接调用，并配置 `package.json` 脚本 `"map:check": "tsx scripts/ops/check-feature-map.ts"`）。

### 6.1 六项确定性机械检查规则

| 编号 | 检查项 | 具体判定规则 | 失败后的明确修复引导 |
|---|---|---|---|
| **C1** | **Schema 与结构完整性** | 解析 `docs/feature-map/features/*.md` 的 YAML frontmatter 并通过 Zod 校验；检查文件名与 `id` 一致、无重复 `id`；校验 `docs/feature-map/README.md` 索引表列出了全部 11 篇切片且无死引用；Active 切片必须包含 6 个标准二级标题，Deprecated 切片必须包含 4 个标准二级标题。 | 指出缺失字段或标题名，给出模板参考。 |
| **C2** | **全路径零死链** | 扫描 frontmatter 中的 `owns`、`touches[].file`、`tests`、`probes`、`specs` 以及正文里的相对仓库路径引用（`` `src/...` ``、`` `desktop/...` ``、`` `scripts/...` ``、`` `docker/...` ``、`` `tests/...` ``、`` `docs/...` ``），确认每个路径/glob 至少匹配 1 个真实存在的文件。 | 列出死链所在切片与具体路径，提示同步更新或删除。 |
| **C3** | **巨型 Hub 符号/路由锚点校验** | 对每条 `touches: [{ file, anchors }]`，读取目标文件正文，校验每个 `anchor`（方法名、函数名、导出常量、HTTP 路由字面量、DOM `data-*` 属性）确实在目标文件中出现。 | 指出重构后失效的符号或路由锚点，要求刷新对应切片。 |
| **C4** | **核心源码 100% 归属覆盖（防孤儿与冲突）** | 枚举受管目录全部源码文件：`src/**/*.ts`、`desktop/src/**/*.ts`、`desktop/src-tauri/src/**/*.rs`、`docker/worker/agent-os-relay`、`docker/worker/local-snapshots.cjs`、`scripts/cockpit/*.cjs`、`scripts/ops/*.{ts,sh}`。要求**每个文件恰好命中 1 篇切片的 `owns`**（0 命中报孤儿文件，≥2 命中报归属冲突；排除测试/fixture/生成的 `dist` 与 `target`）。 | 明确报出新增的未归属文件路径，指引将其加入对应切片 `owns` 并补充代码导航。 |
| **C5** | **`active → deprecated` 依赖单向棘轮** | 静态提取全部 Active 切片 `owns` 下的 `.ts/.js/.mjs/.cjs` 相对 `import/export from`（含 `import(...)` 与 `require(...)`），解析为仓库相对路径。若目标文件属于任一 `status: deprecated` 切片，必须在 `docs/feature-map/quarantine-baseline.json` 中有登记：**出现基线外新边即失败**；基线中已不再存在的陈旧边也报错提示从基线移除（保证棘轮只紧不松）。 | 明确列出违规的 `source -> target` 边，提示禁止新依赖或收紧基线。 |
| **C6** | **上下文体积预算守卫** | 检查 UTF-8 字节数：`docs/feature-map/README.md` ≤ 8 KB；单篇 `active` 切片 ≤ 10 KB；单篇 `deprecated` 切片 ≤ 12 KB；`AGENTS.md` ≤ 4 KB；当配置 `enforceClaudeMdBudget: true`（`FM-04` 开启）时，`CLAUDE.md` ≤ 8 KB。 | 报出超标文件当前字节数与上限，提示拆分或压缩冗余历史叙事。 |

### 6.2 静态导入扫描的准确度与误报控制

- `C5` 采用纯文本剥离注释后匹配 `import ... from '...'`、`export ... from '...'`、`import('...')` 与 `require('...')`（仅检查以 `.` 开头的相对路径，将 `.js/.mjs` 映射回同目录 `.ts`），不依赖 TypeScript 编译器启动，全仓扫描耗时 **< 100ms**。
- `C2` 对正文反引号路径仅校验符合受管顶层目录前缀且不含占位符（`<id>`、`*`、`:id`）的字面路径，避免把示例 URL 或伪代码误判为死链。
- `C4` 若出现全新探索性原型文件，必须在提交前明确归入某一功能切片（或在明确理由下登记于受管清单），杜绝“随手建个 `helper.ts` 没人知道归哪”的缓慢腐化。

---

## 7. L3 Agent 闭环工作流 Skill（`.agents/skills/feature-map/SKILL.md`）

在 `.agents/skills/feature-map/SKILL.md` 落地跨引擎标准 Skill（并建立 `.claude/skills/feature-map -> ../../.agents/skills/feature-map` 符号链接），封装 poteto 风格的四步工作法：

1. **Navigate（开发前精准入场）**：
   - 读 `docs/feature-map/README.md`，按路由表锁定 1～2 篇相关 Active 切片（非拆卸任务绝不读 `deprecated-*`）。
   - 先读切片的「架构不变量」与「代码导航 / Hub 符号锚点」，再直达目标源码与符号，禁止全仓盲扫或绕过既有接缝。
2. **Verify（改动后按图实证）**：
   - 改完代码后，严格按切片第 5 节执行对应单测、隔离探针与运行时验证路径；涉及前端 UI 改动必须结合 `desktop/DESIGN.md` 做真实渲染验收；不得仅凭类型通过或局部单测宣称完成。
3. **Sync（随改动同步修图）**：
   - 若本次变更涉及新增/删除源码文件、变更共享 Hub 符号或 HTTP 路由、新增运行时入口或发现新的反直觉坑，必须在同一提交内更新对应切片并运行 `pnpm map:check`（或 `pnpm test`）全绿通过。
4. **Garden（定期园丁巡检）**：
   - 对标 poteto 的 `/maintain-verification-skill`：按需触发全仓对账——检查近期新增的 Spec / Commit 是否已反映到 Active 切片、核查 `quarantine-baseline.json` 是否有可进一步剥离的轻量耦合、清理已失效或已被测试完全覆盖的陈旧 Gotchas，并压缩超预算段落。

---

## 8. 渐进瘦身与分阶段实施切片（FM-01 ～ FM-05）

为确保“先立新、再瘦身、零断崖”，拆分为 5 个可独立验收的垂直切片：

| 切片 | 交付内容 | 退出与验收标准 |
|---|---|---|
| **FM-01：校验底座与索引骨架** | 新建 `docs/feature-map/README.md`、`docs/feature-map/quarantine-baseline.json`、`scripts/ops/check-feature-map.ts`、`tests/feature-map.test.mjs`，在 `package.json` 增加 `map:check`。此时 `enforceClaudeMdBudget: false`。 | 校验脚本具备 C1～C6 全部能力及自身单元测试（覆盖死链、孤儿文件、重叠归属、失效锚点、新增 `active→deprecated` 违规、超体积预算等负例）。 |
| **FM-02：9 篇 Active 核心切片建图** | 逐一核对源码、路由、探针与测试，编写全部 9 篇 `docs/feature-map/features/<active>.md`（补齐协作 v3、开放多 Agent、多账号池、移动端配对等当前 `CLAUDE.md` 盲区，落实 8 个巨型 Hub 的符号级锚点与真实可执行验证配方）。 | 9 篇全部通过 C1/C2/C3/C6 校验，无死链、无失效锚点、单篇 ≤ 10 KB。 |
| **FM-03：2 篇 Deprecated 隔离区 + Skill + L0 薄入口** | 编写 `deprecated-factory-and-coordination.md` 与 `deprecated-feishu-and-legacy-bot.md`；锁定 `quarantine-baseline.json`；新建 `.agents/skills/feature-map/SKILL.md` 及 `.claude/skills/feature-map` 软链；新建薄 `AGENTS.md` 并在 `CLAUDE.md` 顶部增加 15 行导航入口（暂不删 `CLAUDE.md` 旧正文）。 | `pnpm map:check` 与完整 `pnpm test` 全绿，全仓源码 100% 归属覆盖（0 孤儿、0 重叠）、隔离棘轮生效。 |
| **FM-04：`CLAUDE.md` 实质瘦身与错题本分流** | 逐条核对 `CLAUDE.md` 原有 132 KB 内容确认均已被 11 篇切片吸收或归档：移除逐文件模块地图、按域分流有效活坑、清理已测试固化的历史条目；将 `CLAUDE.md` 瘦身至 **≤ 6 KB** 并在 `check-feature-map.ts` 开启 `enforceClaudeMdBudget: true`（上限 8 KB）。 | `CLAUDE.md` ≤ 6 KB；全量 `pnpm test` 与 `pnpm build` 通过；随机抽样 3 个典型任务验证冷启动 Agent 仅凭 L0→L1→1 篇 L2 即可直达符号落点与验证命令。 |
| **FM-05：高频验证配方深化与 `PRODUCT.md` 收口** | 针对驾驶舱最高频的 3～4 个域补强可复用的运行态验证配方（含本地核心启动与 UI/API 证据检查清单）；瘦身 [desktop/PRODUCT.md](../../../desktop/PRODUCT.md)，剥离重复的历史迭代流水账，让其回归纯粹的产品原则定位。 | `PRODUCT.md` 与 `feature-map` 无重复冲突；高频驾驶舱域均具备端到端运行验证步骤。 |

---

## 9. 风险与防过度工程化约束

1. **风险：C4（全仓归属检查）让日常新建临时脚本频繁受阻**
   - **对策**：受管范围只圈定生产与核心运行时代码（`src/**`、`desktop/src/**`、`desktop/src-tauri/src/**`、`scripts/cockpit/**`、`scripts/ops/**`、`docker/worker/{agent-os-relay,local-snapshots.cjs}`），**不强管**临时探针、fixture、原型目录和 `docs/`；且允许在切片 `owns` 中使用合理目录 glob（如 `src/task-center/engines/**`、`src/im/**`），新增同目录内文件无需每次改文档。
2. **风险：C3（符号锚点检查）在重构内部私有函数时制造噪音**
   - **对策**：`touches[].anchors` 只登记**稳定契约级锚点**（导出类/方法名、HTTP 路由路径如 `/api/v1/delegations`、稳定 DOM 属性如 `data-wb-collab-timeline`），不登记脆弱的局部临时变量名；当真正改名公开契约时，测试报错恰恰是在履行防漂移职责。
3. **风险：`feature-map` 自身重新变成第二个 130 KB 巨型文档**
   - **对策**：通过 C6 机械锁死每篇切片 ≤ 10 KB 与总索引 ≤ 8 KB；模板明确禁止写入历史迭代叙事，只记录**当前活着的事实**。
4. **风险：未来移除工厂模式与旧飞书链路时误伤驾驶舱**
   - **对策**：在 `deprecated-*` 切片中显式标记相邻 Active 资产（特别是 `docker/worker/agent-os-relay`、`docker/worker/local-snapshots.cjs`、`desktop/src/ui/usage-format.ts`）以及完整的 6 处轻量符号抽取清单，删除前先按清单迁出小工具，再整块清除。

---

## 10. Review 确认项

请重点审阅以下 4 点，确认无误或提出修改意见后，即可按 `FM-01`～`FM-03`（Phase 1）开始实施：

1. **9 Active + 2 Deprecated 功能域边界**及两处易误删资产归属（`agent-os-relay` / `local-snapshots.cjs` / `usage-format.ts` 归 Active）是否符合你的架构预期？
2. **六项机械校验规则（C1～C6）的松紧度**：特别是 C4（生产源码 100% 归属，支持目录 glob）与 C5（`active → deprecated` 依赖棘轮基线）的粒度是否合适？
3. **体积预算上限**（`CLAUDE.md` 最终 ≤ 8 KB、总索引 ≤ 8 KB、单篇 Active 切片 ≤ 10 KB）是否合理？
4. 审阅通过后，是先连贯落地 **`FM-01`～`FM-03`**（立新 + 机械防漂移 + 保留旧 `CLAUDE.md` 供你核对），确认后再单独做 **`FM-04`**（瘦身 `CLAUDE.md`）；还是希望一次把 `FM-01`～`FM-04` 全部做完？
