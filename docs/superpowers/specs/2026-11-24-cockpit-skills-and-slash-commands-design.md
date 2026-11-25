# 偃师驾驶舱：三引擎 Skill 管理与统一 `/` 命令体系设计方案

日期：2026-11-24

状态：需求与设计决策已通过 grill-me 讨论定稿（Q1～Q20 全部收敛）；本文件为正式设计规格，暂未修改业务代码。实施前须按第 9 节完成四项只读/隔离探针核实。

---

## 1. 背景与设计目标

偃师驾驶舱（`executor: local`）目前已通过 [local-executor.ts](../../../src/task-center/local-executor.ts) 与 [session-model.ts](../../../src/task-center/session-model.ts) 接入本机三个真实 CLI：**Claude Code**（`stream-json`）、**Codex**（`codex app-server` JSON-RPC）和 **Antigravity (`agy`)**（`ACP`）。日常高频使用中存在三个直接痛点：

1. **Skill 分散、缺乏统一视图**：三个 CLI 各自维护全局目录、插件目录、内置技能与仓库项目级目录，缺少跨三引擎的一屏盘点、内容预览、路径/冲突诊断与启停入口。
2. **调用语法与入口割裂**：Claude Code / agy 用 `/skill-name`，Codex 传统习惯用 `$skill-name`；在驾驶舱里切 Agent 派活时需要不断切换记忆负担，且缺少即打即选的 `/` 补全体验。
3. **无头协议与终端 TUI 命令边界不清**：三个 CLI 在终端 TUI 里都有大量交互命令，但在驾驶舱使用的无头控制协议下很多 TUI 命令不可用；同时高频的 `/model`、`/effort`、`/mode` 既希望保持键盘流的快捷输入，又必须和页面已有控件保持单一真相源，不能造成状态失步。

### 核心设计原则

1. **尊重本机原生目录为真相源**：不接管、不迁移、不重命名或搬动用户的原生 `SKILL.md` 与配置文件，确保终端直接使用三个 CLI 与在偃师驾驶舱使用完全兼容。
2. **如实呈现能力边界**：三引擎在单条 Skill 启停与原生命令支持上存在客观差异，系统按原生能力分层处理并在界面如实标注生效范围，不伪造能力。
3. **零空会话污染**：延续 [2026-11-23-cockpit-engine-status-and-effort.md](../../plans/2026-11-23-cockpit-engine-status-and-effort.md) 的探测约束，Skill 与命令发现不得为 agy 等引擎触发空 `session/new`。
4. **单一状态真相源**：`/` 中的 `/model`、`/effort`、`/mode` 通过浮层内二级子菜单下钻，直接复用驾驶舱已有切换逻辑，实现键盘流与底部胶囊的自然双向联动。

---

## 2. 已确认的设计决策（Q1～Q20）

| 编号 | 决策主题 | 最终结论 |
|---|---|---|
| Q1 | 适用范围 | 首期聚焦**驾驶舱本机三引擎（Claude Code / Codex / agy）**，不改动工厂（Docker / 远端 Worker）的容器挂载与 `AgentConfig.skills` 调度逻辑；数据模型预留 `scope` 与目标扩展字段供后续复用。 |
| Q2 | 首版管理深度 | 以各 CLI 原生目录为真相源，首版覆盖：**统一盘点 + 内容与附属文件只读预览 + 同名覆盖/加载错误诊断 + 按引擎能力分层启停**；新建/编辑 `SKILL.md`、外部安装、跨三引擎一键软链同步划入二期。 |
| Q3 | 项目级 Skill | 全局/内置 Skill 在管理页常驻展示，并支持按已接入项目筛选只读预览仓库内 Skill；新建会话（按所选项目）和进行中会话（按 worktree）的 `/` 菜单自动合并当前项目级 Skill，标明「项目 / 全局 / 插件 / 内置」来源与覆盖关系。 |
| Q4 | 统一 `/` 触发语法 | 三引擎统一使用 `/` 唤起候选浮层；选中 Codex 的 Skill 后，底层自动转为 Codex `app-server` 原生结构化输入 `UserInput { type: "skill", name, path }`（同时保留正文手写 `$skill` 的原生兼容）。 |
| Q5 | `/` 命令收纳边界 | 收纳「当前 Agent 可用 Skills + 当前 Agent 原生可用命令 + 键盘流高频配置子菜单（`/model`、`/effort`、`/mode`）」；不混入驾驶舱流程按钮（如 `/diff`、`/handoff`、`/accept`）。 |
| Q6 | 原生命令准入原则 | 坚持「经无头协议实测确认可用且有明确回执才暴露」，彻底过滤纯终端 TUI 命令（需使用 TUI 专属命令时通过「在别处打开 / 交出到终端」完成）。 |
| Q7 | 管理页入口与常驻栏 | 左侧 52px 图标导航栏上半区新增独立一级「技能」入口，点击后在右侧主工作区展开管理页，**且跳转到技能管理页后左侧 52px 图标栏保持常驻显示**；「本机引擎状态」Popover 同步展示各引擎 Skill 数量与「管理技能」快捷跳转。 |
| Q8 | 三引擎分层启停 | **Codex 单条 Skill**：调用原生 `skills/config/write` 写入 `~/.codex/config.toml`（全局 CLI 生效）；**Claude 单条 Skill**：存偃师本地禁用清单，启动/续接会话时传 `--disallowedTools "Skill(<name>)"` 并从 `/` 过滤（不污染 `~/.claude/settings.json`）；**agy 单条 Skill**：仅支持从 `/` 菜单隐藏并如实标注「agy 暂无单条原生禁用开关，模型仍可能自动发现」（插件级启停走原生能力）。绝不搬动或改名原生文件。 |
| Q9 | 发现与刷新机制 | 核心侧新增 `LocalSkillCatalog`（复用 `LocalModelCatalog` 模式）：Codex 走 `skills/list` + `skills/changed`；Claude 走 `initialize` + 磁盘只读扫描 + `system/init` 校准；agy 按官方优先级只读扫描磁盘（零 `session/new` 污染）+ 活跃会话消费 ACP `available_commands_update` 校准；统一监听目录/配置 `mtime` 防抖刷新 + 手动刷新。 |
| Q10 | `/` 触发位置与多 Skill | **新建会话输入框**：行首 `/` 展示「Skills + 配置子菜单（`/model`、`/effort`、`/mode`）」，正文空白后 `/` 展示 Skills（过滤需已有会话的 `/compact` 等命令）；**进行中会话输入框**：行首 `/` 展示「Skills + 配置子菜单 + 当前引擎无头实测命令」，正文空白后 `/` 仅展示 Skills，允许单条消息组合多个 `/skill-a`、`/skill-b`。 |
| Q11 | 选中后输入交互 | 保持原生 `<textarea>` 零富文本兼容风险：选中 Skill 或带参命令替换为 `/name ` 并在输入框上方（紧邻附件区）展示轻量「已引用 Skill」预览条（支持点击查看摘要或 `×` 移除）；无参协议命令（如 `/compact`）填入后再按 `Enter`/`⌘Enter` 确认发送，防误触。 |
| Q12 | 路径与未识别 `/xxx` | `/` 后输入非空白字符持续过滤，一旦出现第二个 `/`（如 `/Users/Apple/...`、`/api/v1/...`）自动收起补全；提交时仅对命中已知列表的条目做协议路由，未命中的 `/xxx` 原样当作普通文本发送，绝不误拦截。 |
| Q13 | 管理页视图与详情 | 顶部支持「全部聚合（跨三引擎状态对照矩阵）/ Claude / Codex / agy」切换 + 按项目筛选 + 搜索与状态筛选；单引擎视图按来源分组并在顶部醒目展示加载错误与覆盖诊断；右侧抽屉只读渲染 `SKILL.md` Markdown、实际磁盘路径/软链目标、生效边界提示、附属 `references/` 与 `scripts/` 文件预览及「在 Finder 中显示」。 |
| Q14 | 三引擎原生命令分层 | ① 三引擎通用 UI 联动子菜单命令：`/model`、`/effort`、`/mode`；② Codex 显式原生 RPC：`/compact`（`thread/compact/start`）、`/review`（`review/start`）；③ Claude Code & agy：动态读取协议上报命令并按无头探针实测白名单准入（如 `/compact`、`/clear`、`/context`、`/cost`、`/plan` 等以实测为准）。 |
| Q15 | 控制命令呈现与口径 | `/compact`、`/clear`、`/cost` 等会话维护/查询命令渲染为对话流中的紧凑**系统事件条**，免状态行校验（不误触发「等你处理」）、不计介入；`/skill-name` 与 `/review` 正常走按轮流转与介入规则；Agent 运行中不可插队的命令在 `/` 菜单置灰并提示「等待当前轮结束」。 |
| Q16 | 启停对运行中会话边界 | 切换 Skill 开关后所有输入框 `/` 菜单立即同步，**绝不自动重启运行中会话**；对 Claude 这类启动参数级禁用，在开关旁明确提示「新建或续接会话后对模型生效，`/` 菜单已立即更新」。 |
| Q17 | 回放与跨 Agent 转交 | 对话回放中保留原始 `/skill-name` 文本并将命中项渲染为轻量可点击行内徽标，不把 `SKILL.md` 正文展开污染历史；「交给…」跨 Agent 转交原样保留文本上下文，不自动触发目标 Agent 重跑该 Skill。 |
| Q18 | 排序、搜索与消歧 | 刚打 `/` 未输入关键词时按「最近常用（按引擎记住前 5）→ 命令/子菜单（行首）→ 项目级 Skill → 全局/插件/内置 Skill」排序；支持名称前缀 > 包含 > 中英文描述模糊搜索（尊重 IME `isComposing`）；命令与 Skill 同名时以类型徽标共存（命令在前），项目覆盖全局时 `/` 菜单仅展示生效项（带「项目覆盖」标记），管理页同时保留被覆盖项供诊断。 |
| Q19 | 产出形式 | 先输出本设计规格文档落盘到 `docs/superpowers/specs/`，确认无误后再按切片分步实施。 |
| Q20 | `/model` `/effort` `/mode` 联动形态 | **不拦截**，在 `/` 菜单中正常匹配并采用**浮层内二级子菜单下钻**（带 `>` 箭头）与页面控件直接联动：如 `/model`（不区分大小写）→ 下钻「最近使用的模型（含 1/2/3 快捷键与思考强度标识）+ 可用模型列表」→ 选择多档模型后无缝下钻「思考强度列表（轻度/中/高/极高/Max/Ultra，当前项带 `✓`）」；`/effort` 与 `/mode` 同样直接下钻并在选中后清空 `/` 文本、复用页面已有切换逻辑同步更新底部胶囊。 |

---

## 3. 整体架构与数据流

```mermaid
flowchart LR
    subgraph Native["本机原生真相源（只读扫描 + 原生协议）"]
        CL["Claude Code\n~/.claude/{skills,commands,plugins}\n.claude/{skills,commands}\ninitialize / system/init"]
        CX["Codex CLI\ncodex app-server\nskills/list · skills/config/write\nskills/changed"]
        AG["Antigravity (agy)\n.agents/skills · skills.json\n~/.gemini/config/skills · ~/.agents/skills\nACP available_commands_update"]
    end

    subgraph Core["任务中心核心 (src/task-center)"]
        SC["LocalSkillCatalog\n(session-skills.ts)\n扫描 · 缓存 · mtime 防抖 · 冲突诊断"]
        SP["cockpit-skill-prefs.json\nClaude 禁用单 · agy 隐藏单"]
        LE["LocalStageExecutor\n(local-executor.ts)\n--disallowedTools · UserInput.skill\n原生命令 RPC / 事件记录"]
        HTTP["HTTP API (http.ts)\n/api/v1/cockpit/skills*\n/api/v1/cockpit/slash-catalog\n/api/v1/stages/:id/command"]
        SC --- SP
        SC --> HTTP
        SC --> LE
        LE --> HTTP
    end

    subgraph Desktop["偃师桌面端 (desktop/src)"]
        Rail["常驻 52px 左侧图标栏\n会话 · 技能 · 工厂 · 引擎状态"]
        SM["技能管理页\n全部聚合 / 单引擎视角\n右侧 SKILL.md 详情抽屉"]
        Comp["新建 / 回复发送栏\n原生 textarea + 已引用 Skill 条\n统一 / 浮层 & 二级下钻子菜单"]
        Pills["底部胶囊控件\n模型 · 思考强度 · 权限模式"]
        Rail --> SM
        Comp <-->|"共享 selectModel/selectEffort/mode"| Pills
    end

    CL <--> SC
    CX <--> SC
    AG <--> SC
    HTTP <--> SM
    HTTP <--> Comp
```

### 工厂模式扩展预留

虽然首期仅覆盖 `executor: local` 驾驶舱，但核心模型中所有 Skill 条目均显式携带 `engine`、`scope`、`originPath`、`id`（稳定复合键），且不把 UI 逻辑绑死在单项目假设上。未来若要让工厂（Docker / 远端 Worker）的 `AgentConfig.skills` 复用同一套目录与预览能力，只需在容器启动层按 Skill 清单只读挂载对应路径即可，无需重构盘点与详情协议。

---

## 4. 核心数据模型与发现引擎（`LocalSkillCatalog`）

在核心新增模块 `src/task-center/session-skills.ts`，设计风格与 [session-model.ts](../../../src/task-center/session-model.ts) 的 `LocalModelCatalog` 保持一致（同步读缓存、异步单飞刷新、`mtime` 防抖监听、运行时回写校准）。

### 4.1 核心类型定义

```ts
export type SkillEngine = 'claude-code' | 'codex' | 'agy';

export type SkillScope = 'project' | 'user' | 'plugin' | 'builtin';

export type SkillToggleCapability =
  | 'native_global'    // Codex skills/config/write（写入 ~/.codex/config.toml，CLI 全局生效）
  | 'cockpit_session'  // Claude 单条 Skill（写入偃师禁用清单，新/续会话传 --disallowedTools）
  | 'menu_hide_only'   // agy 单条 Skill（仅控制偃师 / 菜单显隐）
  | 'native_plugin'    // Claude / agy 插件级原生启停（按需在详情/插件条目提供）
  | 'readonly';        // 仓库项目级 Skill 或受限只读项

export interface SkillExtraFile {
  relativePath: string;         // 相对 skill 目录，如 references/cli.md、scripts/check.sh
  kind: 'reference' | 'script' | 'example' | 'resource' | 'other';
  size: number;
}

export interface DiscoveredSkill {
  /** 稳定标识：`${engine}:${scope}:${pluginId ?? ''}:${name}:${originHash}` */
  id: string;
  engine: SkillEngine;
  /** 用于 / 调用的名称（插件命名空间如 plugin:skill 保持原生调用名） */
  name: string;
  displayName?: string;
  description: string;
  shortDescription?: string;
  scope: SkillScope;
  /** 发现时的路径（可能为软链）与 realpath 解析后的真实目录 */
  originPath: string;
  resolvedPath: string;
  isSymlink: boolean;
  /** 是否来自当前会话/项目的仓库目录 */
  projectId?: string;
  pluginId?: string;
  /** 底层引擎是否启用（对 agy 单条恒为 true；对 Claude 反映偃师会话禁用状态） */
  enabled: boolean;
  /** 是否在偃师 / 菜单中隐藏（对 agy 单条生效，Claude/Codex 禁用时联动隐藏） */
  hiddenInMenu: boolean;
  toggleCapability: SkillToggleCapability;
  /** 同引擎内是否被更高优先级条目覆盖（如项目级覆盖全局级） */
  shadowedBy?: { id: string; scope: SkillScope; originPath: string };
  /** 覆盖了哪些低优先级同名条目（供 / 菜单标「项目覆盖」及管理页诊断） */
  shadows?: Array<{ id: string; scope: SkillScope; originPath: string }>;
  /** 发现或解析 frontmatter 时的诊断告警（不阻断整体列表返回） */
  loadError?: string;
  /** 附属文件摘要（按需扫描，不预读正文） */
  extraFiles?: SkillExtraFile[];
  /** Codex SkillInterface 或 frontmatter 声明的 argument-hint */
  argumentHint?: string;
}

export interface SkillDiagnosticError {
  engine: SkillEngine;
  path: string;
  message: string;
}

export type SlashCommandCategory = 'ui_submenu' | 'engine_native';

export interface SlashCommandDescriptor {
  /** 不含前导 /，如 model、effort、mode、compact、review */
  name: string;
  /** 中文/友好标题，如「模型」「思考强度」「权限模式」「压缩上下文」 */
  label: string;
  description: string;
  category: SlashCommandCategory;
  /** 仅当 category === 'ui_submenu' 时设置 */
  submenuKind?: 'model' | 'effort' | 'mode';
  /** 是否仅在已建立的进行中会话内可用（新建会话过滤掉） */
  requiresActiveSession: boolean;
  /** Agent 正在执行当前轮次时是否不可插队（需置灰提示「等待当前轮结束」） */
  blockedWhileRunning: boolean;
  /** 带参数提示（如 [评审说明]）；无参数且属于原生命令时采用填入后二次回车确认 */
  argumentHint?: string;
  /** 是否为系统维护类命令（渲染系统事件条、免状态行判定、不计介入） */
  isMaintenanceCommand: boolean;
  /** 探针核实标记（仅 true 项进入生产菜单） */
  probeVerified: boolean;
}
```

### 4.2 三引擎发现与校准策略

| 引擎 | 静态/后台探测发现 | 运行时被动校准 | 监听文件（`mtime` 防抖） | 空会话污染防护 |
|---|---|---|---|---|
| **Codex** | 在 `LocalModelCatalog` 同一次或复用 `codex app-server` 握手中调用 `skills/list({ cwds: [projectDir], forceReload })`；收集 `skills[]` 与 `errors[]` | 消费会话日志中的 `skills/changed` 通知触发异步重拉 | `~/.codex/config.toml`、`~/.codex/skills`、`~/.agents/skills`、`<project>/.agents/skills` | `skills/list` 不创建任何 thread，零污染 |
| **Claude Code** | ① 复用 `probeClaudeInitialize()` 返回的 `commands` 字段（零额外进程）；② 只读扫描 `~/.claude/skills/*/SKILL.md`、`~/.claude/commands/**/*.md`、已启用插件 `skills/` 与当前项目 `.claude/{skills,commands}` 补齐磁盘路径、软链与 frontmatter | 消费活跃会话首轮 `system/init` 事件的 `slash_commands` 与 `skills` 数组校准实际加载项 | `~/.claude/settings.json`、`~/.claude/skills`、`~/.claude/commands`、`~/.claude/plugins`、`<project>/.claude/{skills,commands}` | `initialize` 不发送任何用户消息，不创建会话文件 |
| **agy** | **纯只读磁盘扫描**，严格按官方文档优先级解析：① `<worktree/project>/.agents/skills/*/SKILL.md` 及 `.agents/skills.json`（含 `entries`/`inherits`/`include_only`/`exclude`）；② 全局 `~/.gemini/config/skills` 与 `skills.json`、`~/.agents/skills`；③ 已启用插件 `plugins/*/skills`（核对 `config.json` `plugins.<dir>.enabled`）；④ 内置目录 `~/.gemini/antigravity-cli/builtin/skills` | 在 `AgyDriver.onUpdate` 中消费 `available_commands_update` 通知（不再在 [agy-live.ts:748](../../../src/task-center/agy-live.ts#L748) 直接丢弃），将协议上报的可用命令列表写入会话态与缓存 | `~/.gemini/config/skills`、`~/.gemini/config/skills.json`、`~/.gemini/antigravity-cli/config.json`、`~/.agents/skills`、`<project>/.agents/{skills,skills.json}` | **绝不在探测期调用 `session/new`**，保证零空会话污染 |

### 4.3 冲突与覆盖诊断规则

1. **同引擎同名覆盖**：按各引擎原生优先级（项目级 > 插件/用户声明 > 全局 > 内置）排序。优先级最高者为**生效项**（`shadowedBy` 为空，记录 `shadows` 列表），其余同名项标记 `shadowedBy`；`/` 菜单只出现生效项并带「项目覆盖」标签，管理页完整展示生效项与被覆盖项用于排查。
2. **跨引擎软链识别**：通过 `lstatSync` + `realpathSync` 判断 `isSymlink` 与 `resolvedPath`。全部聚合视图中，若三个引擎指向同一个 `resolvedPath`（例如共同软链自 `~/.agents/skills/<name>`），在详情抽屉明确标注「三引擎共享同一源文件」，帮助用户理解编辑影响面。
3. **畸形 Skill 容错**：缺少 `SKILL.md`、YAML frontmatter 语法错误或缺少 `name`/`description`、悬空软链等情况，不抛出 500，统一归入 `diagnostics[]` 并在管理页单引擎视图顶部以警告条展示路径与原因。

### 4.4 本地持久化文件

全部存放在核心 `<dataDir>`（权限 `0600`，原子临时文件 + `renameSync`）：

1. `<dataDir>/local-skill-catalog.json`：三引擎探测缓存（Skill 列表、agy 最近上报的 `available_commands`、探测时间与错误），核心重启立即可读。
2. `<dataDir>/cockpit-skill-prefs.json`：
   ```json
   {
     "version": 1,
     "claudeDisabledSkills": ["some-skill"],
     "agyHiddenSkills": ["noisy-skill"],
     "updatedAt": "2026-11-24T15:00:00.000Z"
   }
   ```

---

## 5. 三引擎启停能力分层与生效边界

| 引擎与粒度 | 开关行为与写入目标 | 生效范围 | 对运行中会话的影响 | 界面状态文案 |
|---|---|---|---|---|
| **Codex · 单条 Skill** | 调 `codex app-server` 的 `skills/config/write({ path, enabled })`（优先用 `path` 精确定位，回落 `name`） | **全局 CLI 生效**（同步写入 `~/.codex/config.toml`，驾驶舱与终端一致） | Codex 新轮次热感知；`/` 菜单即时更新 | `全局 CLI 生效` |
| **Claude Code · 单条 Skill** | 写入 `<dataDir>/cockpit-skill-prefs.json` 的 `claudeDisabledSkills`；不修改 `~/.claude/settings.json` | **仅偃师会话生效**（新建或续接 Claude 会话时附加 `--disallowedTools "Skill(<name>)"`，且从 `/` 过滤） | **不重启正在运行的会话**；`/` 菜单立即隐藏，底层模型在新建或续接会话后生效 | `仅偃师会话生效`（操作后提示：已运行会话需续接或新开生效） |
| **agy · 单条 Skill** | 写入 `<dataDir>/cockpit-skill-prefs.json` 的 `agyHiddenSkills` | **仅 `/` 菜单隐藏**（不改 `~/.gemini` 与磁盘文件） | `/` 菜单立即隐藏；模型仍可能在自然语言任务中自动发现该 Skill | `仅在 / 菜单隐藏（agy 暂无单条原生禁用开关）` |
| **Claude / agy · 插件级（可选入口）** | 详情抽屉若识别 Skill 归属插件，提供指向所属插件的原生启停动作（`claude plugin enable/disable`、`agy plugin enable/disable`），变更前二次确认会影响同插件下全部技能/规则 | **全局 CLI 生效**（按所属插件整体开关） | 新建/续接会话生效，`/` 菜单刷新 | `归属插件 <pluginId>` |
| **仓库项目级 Skill** | 管理页默认只读，禁止通过修改或删除仓库内文件来实现禁用（Codex 原生支持按 `path` 写 `config.toml` 时允许原生禁用；Claude 可走偃师禁用单；agy 走菜单隐藏） | 同对应引擎层级 | 不触碰 git 工作区文件 | `项目仓库只读` |

> **安全红线**：任何情况下绝不执行 `mv` / `rm` / 重命名 `SKILL.md` 等破坏性文件操作。

---

## 6. 统一 `/` 菜单与三引擎命令执行协议

### 6.1 第一层：键盘流 UI 联动子菜单命令（三引擎通用）

参照截图确认的交互模式，`/model`、`/effort`、`/mode` 在「新建会话」和「进行中会话」的行首 `/` 菜单中**全部正常匹配**（大小写不敏感，如 `/MODEL` 同样命中），带右箭头 `>` 提示支持二级下钻，且**100% 复用 `CockpitApp` 已有状态与切换方法**（零重复控制逻辑、零命令行状态失步）：

```mermaid
stateDiagram-v2
    [*] --> MainMenu: 输入 "/" (行首或正文空白后)
    MainMenu --> ModelSubmenu: 选中 "模型 >" (/model) 或输入 "/model ..."
    MainMenu --> EffortSubmenu: 选中 "思考强度 >" (/effort) 或输入 "/effort ..."
    MainMenu --> ModeSubmenu: 选中 "权限模式 >" (/mode) 或输入 "/mode ..."

    ModelSubmenu --> EffortSubmenu: 选中含多档思考强度的基础模型
    ModelSubmenu --> [*]: 选中「最近使用的模型」预设或单档模型\n(调用 selectModel/selectEffort，清空 / 文本)
    EffortSubmenu --> [*]: 选中某档思考强度\n(调用 selectEffort，清空 / 文本)
    ModeSubmenu --> [*]: 选中权限模式\n(调用权限切换，清空 / 文本)

    ModelSubmenu --> MainMenu: Esc / ← / 退格到 "/"
    EffortSubmenu --> MainMenu: Esc / ←
    ModeSubmenu --> MainMenu: Esc / ←
```

#### 各子菜单细节

1. **`/model` → 模型二级子菜单**
   - **顶部区块「最近使用的模型」**：按引擎在 `localStorage` 记忆最近选过的 3～5 组 `(model, effort)` 组合，渲染带圆形数字徽标 `1`、`2`、`3` 的快捷行（例如 `1  Claude Opus 5.5 · high` / `2  GPT-5.4 · max`），支持直接按数字键 `1`～`5`（仅在未输入筛选关键词时）或 `↑/↓ + Enter` 一步切换模型 + 思考强度。
   - **主体区块「全部可用模型」**：直接读取 `effectiveAgentModels(agent, selected)`（新建）或 `sessionModelOptions(item.session.model, agent)`（会话中），当前生效项显示右侧 `✓`；支持在 `/model ` 后继续输入关键词实时过滤模型列表；底部保留「自定义模型…」（`allowCustomModel === true` 时触发聚焦已有自定义输入框）。
   - **连贯下钻**：选中一个支持多档思考强度的基础模型后，与现有底部胶囊逻辑一致（参考 [desktop/src/ui/cockpit.ts:1505](../../../desktop/src/ui/cockpit.ts#L1505)），直接调用 `selectModel(scope, value)` 并在同一 `/` 浮层内无缝切入「思考强度二级子菜单」供顺手微调（按 `Esc` 可保留默认档直接退出）。
   - **不可用保护**：若当前会话模型不可切换（如 agy ACP 未报告 `modelConfigId`），主菜单里 `模型 >` 置灰并显示与底部胶囊一致的不可用原因。

2. **`/effort` → 思考强度二级子菜单**
   - 读取 `resolveModelEffortMeta(...)` 得到当前模型支持的 `supportedEfforts`，映射为直观标签（`low → 轻度`、`medium → 中`、`high → 高`、`xhigh → 极高`、`max → Max`、`ultra → Ultra`，并附大脑图标与当前项右侧 `✓`）。
   - 选中后调用 `selectEffort(scope, level)`，同步更新底部滑杆与胶囊显示，自动清除输入框中的 `/effort...` 并保持焦点。
   - 若当前模型不支持多档思考强度（`supported.length <= 1`），菜单中自动隐藏或置灰提示「当前模型不支持调节思考强度」。

3. **`/mode` → 权限模式二级子菜单**
   - 展示驾驶舱统一三档（与 [permission.ts](../../../src/task-center/permission.ts) 保持严格一致）：
     - `逐项询问`（`default`）
     - `自动判断`（`auto`）
     - `全量放开`（`bypassPermissions`）
   - 当前生效档带右侧 `✓`；选中后直接调用新建态 `newPermissionMode` 更新或会话态 `setSessionPermissionMode()`，同步更新底部权限胶囊（Codex 保留「下一轮生效」轻提示），清空 `/mode...`。

---

### 6.2 第二层：各引擎原生协议命令（仅进行中会话行首可用）

严格遵循 Q6「无头探针实测可用才暴露」，过滤所有纯终端 TUI 命令（如 `/vim`、`/theme`、`/login`、`/logout`、`/statusline`、`/terminal-setup`、`/help`、`/exit`、`/quit`）：

| 引擎 | 命令 | 底层协议映射 | 参数形态 | 归类与展现 | 运行中是否可插队 |
|---|---|---|---|---|---|
| **Codex** | `/compact` | `thread/compact/start({ threadId })` | 无参 | 维护命令 → **系统事件条**（消费 `ContextCompactedNotification`） | 否（置灰提示「等待当前轮结束」） |
| **Codex** | `/review` | `review/start({ threadId, target, delivery: 'inline' })` | 可选参数：无参默认 `{ type: 'uncommittedChanges' }`；`@branch:<name>` 或 `base:<name>` 映射 `baseBranch`；`commit:<sha>` 映射 `commit`；其余自然语言映射 `{ type: 'custom', instructions }` | 业务轮次 → 正常按轮流转 | 否（置灰提示「等待当前轮结束」） |
| **Claude Code** | 动态取自 `initialize.commands` / `system/init.slash_commands` 与**实测白名单**交集（候选：`/compact`、`/clear`、`/context`、`/cost`、`/review`） | 按探针结果走 `claudeUserLine('/compact ...')` 或对应控制请求；维护类命令在 `inbox` 标记 `kind: 'command'` | 按 `argumentHint` 区分无参 / 带参 | `/compact`、`/clear`、`/context`、`/cost` → **系统事件条**；`/review` → 业务轮次 | 按探针实测确定（维护类默认不可插队） |
| **agy** | 动态取自 `available_commands_update` 与**实测白名单**交集（候选：`/compact`、`/plan` 等，排除已被第一层接管的命令与纯 TUI 命令） | 走 ACP `session/prompt` 透传原样 `/command ...`（维护类在 `inbox` 标记 `kind: 'command'`） | 按 ACP 命令元数据 `input.hint` 区分 | 维护类 → **系统事件条**；业务类 → 正常轮次 | 维护类默认不可插队 |

> **关键约定**：Claude Code 与 agy 的最终准入清单以实施前本机探针 **P-S1 / P-S3** 实测输出为准；探针未通过或会造成进程异常退出的命令一律不进白名单。

---

### 6.3 第三层：统一 Skill 调用协议

用户在新建会话或进行中会话输入框选中（或手动输入）已知 `/skill-name` 时，前端把命中的 Skill 元数据 `skills: Array<{ name: string; path: string }>` 随消息一并提交到核心（并在 `inbox` 条目里记录 `skills` 公开摘要供回放徽标渲染）：

1. **Claude Code**：原样保留用户正文里的 `/skill-name ...`（含插件命名空间 `/plugin:skill-name`）经 `claudeUserLine` 送达，由 Claude Code 原生展开；启动/续接会话时若 `claudeDisabledSkills` 非空，在 [local-executor.ts:611](../../../src/task-center/local-executor.ts#L611) 附加 `--disallowedTools "Skill(a),Skill(b)"`（或重复 flag，以探针 P-S1 核实为准）。
2. **Codex**：
   - `codexSendText`（及首轮 `saveCodexPrompt`）扩展支持 `skills?: Array<{ name: string; path: string }>`。
   - 在 `turn/start` / `turn/steer` 的 `input` 数组中，除 `{ type: "text", text }` 和 `localImage` 项外，为每个命中的 Skill 追加 Codex 原生协议项：`{ type: "skill", name, path }`（对应 `/tmp/codex-schema/v2/UserInput.json` 的 `SkillUserInput` 契约）。
   - 用户正文里原有的 `/skill-name` 文本可同步保留或规范化为自然可读描述（经探针 P-S2 核实 Codex 对文本+`skill` input 共存的解析表现），且不破坏用户手写 `$skill-name` 的既有用法。
3. **agy**：原样保留用户正文里的 `/skill-name ...` 经 `agyPromptLine` 送达 ACP（agy 原生默认开启 slash expansion，除非显式传 `--disable-slash-commands`）。
4. **多 Skill 组合**：一条消息内多次触发空白后 `/` 插入多个 Skill（如 `/grill-me /impeccable 帮我梳理设置页`）时，前端去重收集全部命中的 `skills[]`，Codex 侧附加多条 `{ type: "skill", name, path }`，Claude / agy 侧自然保留全部 `/skill` token。
5. **路径与未知 `/xxx` 兜底**：
   - 补全器仅识别「位于字符串开头，或紧跟空白字符之后的 `/`」，且后续匹配字符限定为命令/技能合法字符（`[A-Za-z0-9_.:-]`）；只要遇到第二个 `/`（例如 `/Users/Apple/code/...` 或 `/api/v1/cockpit`），补全浮层立即关闭。
   - 提交时只解析精确命中当前上下文有效 Skill 列表的 token；任何未命中的 `/xxx` 原样当作普通文本发送，绝不拦截或报错。

---

### 6.4 控制命令在按轮会话流里的呈现与口径（防状态误判）

目前 [session.ts:35-41](../../../src/task-center/session.ts#L35-L41) 依赖最后一行的 `状态：完成` / `状态：等你回答` 判定轮次结束状态；无状态行则落入 `waiting`（触发「等你处理」并可能计入介入）。

为避免 `/compact`、`/cost`、`/context`、`/clear` 等维护命令破坏驾驶舱的核心状态机：

1. **独立的命令执行记录**：`LocalStageExecutor.runCommand(stage, command, args, actor)` 在控制目录写入 `inbox` 条目时标记 `kind: 'command'`（带 `commandName`），**不追加** `SESSION_STATUS_PROMPT`。
2. **解析器产出系统事件条**：在 `SessionRound` 之外（或以轻量 `SessionSystemEvent` 挂载到会话流时间轴，例如 `{ id, seq, at, command: 'compact', status: 'running' | 'ok' | 'failed', summary: '已压缩上下文', detail?: string }`），在对话流对应位置渲染为一条低视觉噪点的紧凑系统条（可点击展开简短回执，如 `/cost` 或 `/context` 的统计文本）。
3. **状态机与介入隔离**：
   - `SessionSystemEvent` **不参与** `last.state` 的 `question / review / waiting` 判定，因此执行 `/compact` 后会话仍维持之前的逻辑状态，不会误报「等你处理」，也不会弹出系统通知。
   - 不写入 `cockpit_interventions` 介入表（与切模型/切思考强度/切权限口径一致）。
   - `/review` 与 `/skill-name` 仍作为正常用户输入产生标准 `SessionRound`，完整享受按轮 diff、状态行判定与验收流程。
4. **回放与「交给…」转交**：
   - `SessionInput` 新增可选字段 `skills?: Array<{ name: string; displayName?: string; scope?: SkillScope }>`。
   - 回放渲染用户气泡时，将命中的 `/skill-name` 渲染为可点击的行内微徽标（点击弹出轻量只读摘要或跳管理页查看详情），绝不展开整篇 `SKILL.md`。
   - `formatHandoffConversation`（[local-executor.ts:173](../../../src/task-center/local-executor.ts#L173)）原样输出用户消息文本，不携带可执行的 `skills[]` 结构化触发项，确保接棒 Agent 仅获得历史语义上下文而不会自动重跑原 Skill。

---

## 7. HTTP API 契约与安全约束

沿用 [http.ts](../../../src/task-center/http.ts) 的 `/api/v1/cockpit/*` 与 `/api/v1/stages/:id/*` 路由风格与 Bearer Token 鉴权体系：

### 7.1 快照扩展

- **`GET /api/v1/cockpit`**：
  - `engines[]` 中每个 `CockpitEngineStatus` 新增可选统计字段：
    ```ts
    skillCount?: number;
    skillErrorCount?: number;
    skillVersion?: string; // 技能目录内容版本（12 位摘要）
    ```
  - 保持主轮询快照轻量（不把几十上百个 Skill 的详细元信息塞进每 1.5s 一次的 `/api/v1/cockpit` 轮询响应中）。
  - `skillVersion` 只按技能页与 `/` 浮层展示的内容计算（技能增删、描述、启用 / 隐藏、遮蔽、诊断），不含探测时间，例行探测不会改变它；随扫描结果缓存，轮询直接取用。桌面端据此按需刷新：版本变化时 `/` 浮层目录只标记过期（旧目录继续用，避免输入框里已插入的技能标记被降级），下次预取时重拉；技能页开着就静默重拉，没开着等下次打开再拉；版本不变时不发请求。旧核心不返回该字段时，桌面端保持「首次打开拉一次、之后点刷新」的原有行为。只改已有技能里的 `SKILL.md`（不增删目录）不会改变目录 `mtime`，仍需手动刷新。

### 7.2 技能管理接口

1. **`GET /api/v1/cockpit/skills`**
   - 查询参数：`projectId?: string`（默认当前驾驶舱项目）、`worktree?: string`（可选，查看特定活跃会话的 worktree 视角）。
   - 返回：
     ```ts
     {
       projects: Array<{ id: string; name: string }>;
       selectedProjectId?: string;
       engines: Record<SkillEngine, {
         probedAt?: string;
         refreshing?: boolean;
         error?: string;
         skillVersion?: string; // 与 /api/v1/cockpit 同口径（默认驾驶舱项目时可直接比较）
         counts: { total: number; enabled: number; disabled: number; errors: number; shadowed: number };
       }>;
       skills: DiscoveredSkill[];
       diagnostics: SkillDiagnosticError[];
     }
     ```
2. **`POST /api/v1/cockpit/skills/refresh`**
   - 请求体：`{ engine?: SkillEngine; projectId?: string }`（空体刷新全部已配置引擎）。
   - 行为：触发 `LocalSkillCatalog.refresh(...)` 单飞强制重扫，返回最新 `GET /api/v1/cockpit/skills` 同构快照。
3. **`GET /api/v1/cockpit/skills/content`**
   - 查询参数：`skillId: string`、`file?: string`（省略时默认读 `SKILL.md`；否则读该 Skill 目录下的相对路径文件如 `references/cli.md`）。
   - 返回：`{ skillId, file, content, size, truncated?: boolean, resolvedPath }`。
   - **强制安全校验**：
     - `skillId` 必须在 `LocalSkillCatalog` 当前已发现列表中精确命中；
     - 目标文件路径经 `realpathSync` 解析后，必须严格位于该 Skill 自身的 `resolvedPath` 目录内（拒绝 `..`、越界符号链接、绝对路径）；
     - 拒绝读取二进制文件，单文件返回上限 `256 KB`（超长截断并标 `truncated: true`）；
     - 响应中严禁泄露任何环境凭证或非 Skill 目录内容。
4. **`POST /api/v1/cockpit/skills/toggle`**
   - 请求体：`{ engine: SkillEngine; skillId: string; enabled: boolean; scope?: 'skill' | 'plugin' }`。
   - 行为：按第 5 节分层规则写入对应引擎原生配置或 `cockpit-skill-prefs.json`；返回：
     ```ts
     {
       skill: DiscoveredSkill;
       effectScope: 'native_global' | 'cockpit_session' | 'menu_hide_only' | 'native_plugin';
       notice?: string; // 例如「已更新；运行中的 Claude 会话需续接或新开后对模型生效，/ 菜单已立即更新」
     }
     ```

### 7.3 `/` 浮层与命令执行接口

5. **`GET /api/v1/cockpit/slash-catalog`**
   - 查询参数：`agentId: string`、`scope: 'new' | 'session'`、`stageId?: string`（进行中会话传入，用于读取该会话 worktree 的项目级 Skill 与 agy 运行时 `available_commands`）。
   - 返回：
     ```ts
     {
       engine: SkillEngine;
       skills: Array<Pick<DiscoveredSkill, 'id' | 'name' | 'displayName' | 'description' | 'shortDescription' | 'scope' | 'originPath' | 'resolvedPath' | 'pluginId' | 'argumentHint'> & { overridesGlobal?: boolean }>;
       commands: SlashCommandDescriptor[];
       catalogVersion: string;
     }
     ```
   - 仅返回当前可用且未隐藏/未禁用的有效 Skill（已剔除 `shadowedBy` 被覆盖项）与通过探针准入的命令。
6. **扩展 `POST /api/v1/work-items` 与 `POST /api/v1/stages/:id/input`**
   - 请求体新增可选字段：`skills?: Array<{ name: string; path: string }>`。
   - 后端校验 `path` 属于已发现的合法 Skill 路径后再下发给 `LocalStageExecutor`（避免客户端伪造任意磁盘路径塞进 Codex `UserInput.skill`）。
7. **`POST /api/v1/stages/:id/command?attempt=<n>`**
   - 请求体：`{ name: string; args?: string }`。
   - 行为：校验命令在当前引擎白名单内、校验运行中互斥（如当前轮在跑且 `blockedWhileRunning === true` 返回 `409` 并说明「请等待当前轮结束」），调度原生协议执行并返回 `{ accepted: true, seq, isMaintenanceCommand, event?: SessionSystemEvent }`。

---

## 8. 驾驶舱桌面端界面与交互设计

严格沿用 [desktop/DESIGN.md](../../../desktop/DESIGN.md) 图纸视觉语言与现有 [desktop/src/ui/cockpit.ts](../../../desktop/src/ui/cockpit.ts) 的组件约定，新增独立前端模块拆分复杂度：
- `desktop/src/slash.ts`（纯函数：`/` 触发词解析、多层路径判定、模糊排序、二级子菜单状态机、最近使用持久化）
- `desktop/src/ui/skills.ts`（技能管理页主视图与右侧只读详情抽屉）
- `desktop/src/ui/slash-popover.ts`（`/` 浮层渲染与键盘交互，复用于新建会话与回复发送栏）

### 8.1 常驻左侧 52px 图标栏（Q7）

- 维持 `.cockpit-rail` 始终挂载在 `.cockpit` 最左侧，**切到「技能管理页」时左侧图标栏保持常驻可见**（不跳转离场、不隐藏图标栏），仅替换 `.cockpit-body` 主工作区内容：
  - 上半区三个同级入口：**驾驶舱会话**（可折叠会话列表）、**技能管理**（新增一级入口，带告警小点提示加载错误）、**工厂大厅**。
  - 下半区「本机引擎状态」Popover 中，每张引擎卡新增 `N 技能` 计数与「管理技能 →」快捷跳转按钮。
- 窄屏（≤ 600px）沿用现有顶部紧凑图标条回退规则，同样保留「技能」图标切换。

### 8.2 技能管理页布局（Q13）

```
+------+-----------------------------------------------------------------------+
| 52px |  技能管理                        [项目: cheese-agent-os ▾]  [↻ 刷新]  |
| Rail |  [全部聚合 (48)] [Claude (31)] [Codex (26)] [agy (34)]   [搜索…] [筛选]|
|      +---------------------------------------+-------------------------------+
| [偃] |  ⚠ 1 条加载告警（点击展开）            |  grill-me             [在Finder]|
|      |  ─────────────────────────────────    |  全局 · 三引擎共享源文件        |
| [会] |  名称         Claude  Codex   agy     |  路径: ~/.agents/skills/grill- |
| [技]*|  ─────────────────────────────────    |  生效边界:                     |
| [工] |  grill-me     [开]    [开]    [显]    |   • Codex: 全局 CLI 生效       |
|      |  项目覆盖 · 需求访谈                   |   • Claude: 仅偃师会话生效     |
|      |  impeccable   [开]    [未装]  [显]    |   • agy: 仅 / 菜单显隐         |
|  ──  |  全局 · 前端设计审查                   |  ───────────────────────────   |
| [引] |  lark-doc     [开]    [开]    [隐]    |  [SKILL.md] [references/…]    |
| [明] |  全局 · 飞书云文档操作                 |  # Grilling                    |
| [核] |  ...                                  |  Interview the user ...        |
+------+---------------------------------------+-------------------------------+
```

- **全部聚合视图**：以 Skill 名称为行主键，横向并排三列（Claude / Codex / agy）直接展示每个引擎的加载状态（已启用 / 已禁用 / 已隐藏 / 未安装 / 被覆盖）与独立轻开关；悬停或切换开关时明确显示该引擎对应的生效边界说明。
- **单引擎视图**：按 `项目级 → 全局 → 插件 → 内置` 分组折叠；顶部集中展示该引擎的 `diagnostics`（加载报错、悬空软链、同名覆盖说明）。
- **右侧只读详情抽屉**：
  - 复用 `sessionMarkdown` 安全渲染 `SKILL.md`；
  - 展示 `originPath` 与 `resolvedPath`（若为软链清晰标出指向），提供 Tauri 原生「在 Finder 中显示」按钮（浏览器模式下改为「复制路径」）；
  - 顶部标签页切换阅读该 Skill 目录下的 `references/`、`scripts/`、`examples/` 只读文本。

### 8.3 `/` 统一浮层与二级子菜单交互（Q10～Q12、Q18、Q20）

#### 触发与关闭规则
- 监听两个 `<textarea>`（`#cockpit-new-goal` 与 `#session-input`）的 `input`、`selectionchange`、`keydown`、`compositionstart/end` 事件。
- 从光标位置向前查找最近的触发 token：仅当 `/` 位于文本起点或空白字符之后，且 `/` 到光标间只含 `[A-Za-z0-9_.:-]`（不含空白和第二个 `/`）时激活浮层；若紧接子菜单指令（如 `/model opus`）则在模型子菜单状态下以 `opus` 作为实时过滤词。
- 遇到第二个 `/`（如 `/Users/...`）或 `Esc` 或失焦立即关闭浮层。
- 中文输入法组合态（`event.isComposing`）期间绝不抢占 `Enter`、`Tab` 或方向键。

#### 键盘操作契约
- `↑` / `↓`：移动高亮项（自动 `scrollIntoView({ block: 'nearest' })`）。
- `Enter` / `Tab`（子菜单入口亦支持 `→`）：
  - 若当前项为 `ui_submenu`（`模型 >`、`思考强度 >`、`权限模式 >`）→ 进入二级子菜单；
  - 若处于二级子菜单 → 执行对应联动回调（`selectModel` / `selectEffort` / 权限切换），除「选中多档基础模型后顺延进入思考强度子菜单」外，其余选中立即清除输入框中的 `/xxx` 文本并关闭浮层；
  - 若当前项为 Skill 或带参命令 → 将光标处 `/query` 替换为 `/name `，保持 `<textarea>` 焦点，更新上方「已引用 Skill」条；
  - 若当前项为无参原生命令（如 `/compact`）→ 替换为 `/compact` 并关闭浮层，等待用户再按一次 `Enter` / `⌘Enter` 确认执行。
- `Esc`（子菜单内亦支持 `←`）：二级子菜单返回主菜单，主菜单直接关闭浮层并保留原输入文本。
- 二级「模型」子菜单未输入筛选词时，按数字键 `1`～`5` 可一键选中对应的「最近使用的模型」预设。

#### 排序与视觉细节
- 浮层固定贴合输入框上方（`position: fixed` 动态锚定，参考 `positionPermissionPopover`，避免被滚动容器裁剪，最大高度 `320px` 内部滚动）。
- 主菜单无关键词时分组展示：**最近常用（按引擎记住前 5）** → **命令（仅行首，含 `模型 >` / `思考强度 >` / `权限模式 >` 及引擎实测命令）** → **项目级 Skill** → **全局 / 插件 / 内置 Skill**。
- 每一行包含：左侧图标 + 名称 + 右侧类型/来源微徽标（`项目`、`项目覆盖`、`全局`、`插件`、`内置`、`命令`）或下钻箭头 `>` + 第二行单行截断描述；运行中不可插队的命令灰显并附「等待当前轮结束」。
- 输入框上方紧邻 `.composer-attachments-slot` 新增 `.composer-skills-slot`：展示当前文本已命中的 Skill 徽标列表（如 `[技能 /grill-me ×]`），点徽标可弹小卡片速览描述，点 `×` 直接从 `<textarea>` 移除对应 `/skill-name` token。

---

## 9. 动手前只读/隔离探针核实清单

按本仓库先核实再编码的纪律，进入代码实现前在 `scripts/probes/cockpit-skills/` 跑完以下 4 项探针并记录结论：

1. **P-S1（Claude Code 无头命令与禁用核验）**
   - 核实 `claude -p --input-format stream-json --output-format stream-json --verbose` 下 `initialize` 返回的 `commands` 精确字段结构与 `system/init` 的 `slash_commands` / `skills` 差异；
   - 逐个实测 `/compact`、`/clear`、`/context`、`/cost`、`/review` 在 `stream-json` 下是否返回有效结果、事件格式是什么、是否会意外退出进程；
   - 核实启动参数 `--disallowedTools "Skill(<name>)"` 在多条 Skill 禁用时的准确语法（逗号分隔 vs 多次传参）以及模型是否确实被阻止调用。
2. **P-S2（Codex `app-server` Skill 与命令 RPC 核验）**
   - 实测 `skills/list({ cwds })` 返回结构（特别是 `scope`、`path`、`enabled`、`errors`）及对仓库 `.agents/skills` 与 `~/.agents/skills` 的扫描结果；
   - 实测 `skills/config/write({ path, enabled: false/true })` 写入 `~/.codex/config.toml` 后在隔离 `CODEX_HOME` 下是否即时生效并触发 `skills/changed`；
   - 实测 `turn/start` 携带 `[{ type: "text", text }, { type: "skill", name, path }]` 的真实消费行为；
   - 实测 `thread/compact/start` 与 `review/start` 的通知事件流（`ContextCompactedNotification`、`turn/started` / `turn/completed`）以准确映射系统事件条和业务轮次。
3. **P-S3（agy `ACP` 命令与磁盘优先级核验）**
   - 实测 `agy acp` 建立会话后推送的 `available_commands_update` 完整 JSON 结构，核对哪些命令可在 ACP `session/prompt` 下执行、哪些属于纯 TUI 命令；
   - 实测 `agy` 在当前仓库下按 `.agents/skills`、`skills.json`、`~/.gemini/config/skills`、`~/.agents/skills`、插件与内置目录的发现清单，与我们的磁盘扫描器输出逐条比对，确保 100% 对齐且零 `session/new` 污染。
4. **P-S4（桌面端与 Tauri 原生集成核验）**
   - 核实 Tauri 侧「在 Finder 中显示」命令对 Skill 路径的受控白名单校验（复用/扩展 [native-open.ts](../../../desktop/src/native-open.ts)）；
   - 核实 600px 窄窗与亮/暗双主题下，常驻左侧栏 + 技能管理页 + `/` 二级下钻浮层的键盘焦点与滚动定位。

---

## 10. 分阶段实施切片

沿用小 PR 垂直切片策略，每一片可独立测试、合入与验收：

| 切片 | 目标与核心改动 | 验收标准 |
|---|---|---|
| **Slice 1：探针 + 核心发现引擎与只读 API** | 完成 P-S1～P-S3 探针记录；新增 `src/task-center/session-skills.ts`（`LocalSkillCatalog`：三引擎发现、冲突/错误诊断、缓存、`mtime` 防抖）；`AgyDriver` 捕获 `available_commands_update`；`http.ts` 新增 `GET /api/v1/cockpit/skills`、`POST /api/v1/cockpit/skills/refresh`、`GET /api/v1/cockpit/skills/content`（含路径安全校验）与 `/api/v1/cockpit` 计数摘要。 | 单元测试覆盖三引擎解析、覆盖优先级、软链识别、畸形文件诊断、路径穿越拒绝、agy 零空会话探测。 |
| **Slice 2：三引擎分层启停 + 技能管理页 UI** | 后端实现 `POST /api/v1/cockpit/skills/toggle` 与 `cockpit-skill-prefs.json`（Codex 调 `skills/config/write`、Claude 注入 `--disallowedTools`、agy 记隐藏清单）；前端在左侧 52px 图标栏新增一级「技能」入口（切页常驻图标栏）与 `desktop/src/ui/skills.ts`（全部聚合矩阵 + 单引擎诊断 + 右侧 `SKILL.md` / 附属文件抽屉 + Finder 打开）+ 引擎状态 Popover 计数跳转。 | 桌面端 DOM 测试 + 真实三引擎开关生效边界验收；切换开关不中断活跃会话。 |
| **Slice 3：统一 `/` 浮层、UI 二级下钻联动与 Skill 调用** | 后端实现 `GET /api/v1/cockpit/slash-catalog`、扩展 `work-items` / `input` 支持 `skills[]` 校验及 Codex `UserInput.skill` 组装；前端新增 `desktop/src/slash.ts` 与 `desktop/src/ui/slash-popover.ts`，打通新建与回复双输入框的 `/` 补全、最近常用、中英文模糊搜索（兼容 IME）、多层 `/` 自动收起、`/model` `/effort` `/mode` 二级子菜单下钻联动、上方已引用 Skill 预览条、回放行内徽标与转交纯文本保真。 | 键盘流全路径自动化测试；三个引擎真实调用 `/grill-me` 等 Skill 端到端通过；`/model` `/effort` `/mode` 与底部胶囊状态 100% 同步。 |
| **Slice 4：三引擎原生控制命令与系统事件条** | 后端实现 `POST /api/v1/stages/:id/command`（Codex `/compact` `/review` + Claude/agy 经探针准入命令）、运行中互斥校验、`SessionSystemEvent` 解析与介入豁免；前端渲染紧凑系统事件条与运行中置灰提示；全量测试 + 打包 macOS Tauri 应用 HITL 验收。 | `/compact` 后不误报「等你处理」、不增加介入计数；`/review` 正常走轮次与改动阅读；全套单测与构建绿灯。 |

---

## 11. 二期演进预留（不在本期范围）

1. **Skill 编创与跨引擎同步**：以 `~/.agents/skills/` 为共享源，在管理页提供新建/编辑 `SKILL.md`、一键软链同步到其他缺失引擎、冲突合并向导。
2. **外部安装与更新**：对接团队仓库 / GitHub / 插件市场安装与版本检查。
3. **工厂模式复用**：在 `AgentConfig.skills` 与 Docker Worker 挂载层复用 `LocalSkillCatalog` 的目录解析与安全校验逻辑。
