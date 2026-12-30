# 偃师管家首版（ST-01～ST-12）总验收报告

- **日期**：2026-12-30
- **工作区基线**：分离 HEAD `51327cc3`（所有改动保持在本机未提交、未推送工作区）
- **SQLite 迁移范围**：v77（与上游 `0ac97d2` 逐字对齐）+ v78～v87（管家设置、对话/托管、受信检查与证据、直派、决定、返工/续办占位、授权代验、共享背景记忆与墓碑、不可变成果与反馈、事件游标与分通道去重）
- **独立只读方案质疑与红队验收**：ST-01～ST-11 全部核心安全、迁移、并发与桌面交互切片均完成独立只读红队审计并闭环修复。

## 1. 首版共同验收剧本（场景 A～G）实测结果

由 [steward-v1-e2e.test.mjs](../../tests/steward-v1-e2e.test.mjs) 在隔离三临时 Git 项目（`Armil` / `Relay` / `Desk`）、隔离 SQLite 库、真实 `node:test` 黑盒检查进程与本地回环核心 HTTP 服务上确定性回放完成：

| 场景 | 实测路径 | 关键观测与硬门槛结果 | 结论 |
|---|---|---|---|
| **A · 用户继续专注** | 甲普通会话保活；单条多项目指令直派乙、丙并重放同 `clientMessageId` | 甲被动输入 = **0**；乙、丙各建立 1 条真实托管主线；重放返回 `acknowledged: false` 且零重复建会话 | **通过** |
| **B · 不完整交卷** | 乙首轮仅满足「已答不再问」，黑盒检查 `failed` → 拦截代验 → 自动定向返工补齐「未答仍能处理」→ 二次黑盒 `verified` → 授权代验落定保全 | 误验 = **0**；定向返工 = **1**；管家自动验收 = **1**；`interventions` 人工介入误计 = **0** | **通过** |
| **C · 只看关键变化** | 丙交付 20 条窄窗样例 v1 → 锚点 `row-10` 反馈「行距保留，状态点再明显一点」→ 丙交 v2（零意外回归）→ 重放 v1 `keep` | 方向判断次数 = **1**；为核对证据打开原会话 = **0**；旧版 `v1` 确认返回 **409** 失效 | **通过** |
| **D · 人先接手** | 丙执行 `release` 收回托管，随后以旧 `epoch` 投递反馈 | 旧代动作生效 = **0**（409 拒绝），原会话与工作区完整保留 | **通过** |
| **E · 不能自动通过** | 乙自述「全部测试通过」+ 未重跑检查前工作区变更 + 配对设备令牌越权访问 `/steward/attention` | 误验 = **0**（工作区变更即失效非 `verified`）；越权动作 = **0**（设备令牌 403 机械拦截） | **通过** |
| **F · 不可用与恢复** | 开启专注静默、手机端先答（`isStillActionable=false`）、错主机修改专注（409）、手动对账与重复事件 | 恢复后重复派发 = **0**；`modelCalls` = **0**；设备已答推送自动丢弃 = **0 误推**；跨主机 409 隔离 | **通过** |
| **G · 关闭与回退** | `enabled: false` 停用管家 → 校验无法发消息、原/新普通会话照常创建 → 重新启用 | 停用后零管家新动作；普通会话无损可用；重新启用后托管数 = **0**（绝不自动接管） | **通过** |

### 联测 ST-09 + ST-11（4 秒应答间隔与失败保草稿）

- 保留当前样例（`acknowledged: true`）后 2 秒内再提修改意见：业务处理照常完成，图标应答共用 `4,000ms` 冷却不连闪；
- 提交失败（`acknowledged: false`）保留草稿与错误提示且不播动画，冷却到期后下一次成功立即恢复应答。

### 手动路径 vs 管家路径实测对比（基于本剧本可观测事实）

| 指标 | 手动三项目基线（需逐会话切换） | 管家路径（本剧本实测） |
|---|---|---|
| 为找乙测试缺口 / 丙样例切入原会话次数 | 需切入乙、丙各 ≥ 1 次 | **0 次**（在管家抽屉与成果区直接判定与反馈） |
| 乙不完整交卷人工补发返工指令次数 | 1 次 | **0 次**（定向补证自动触发） |
| 甲普通会话被动打断 / 选区漂移 | — | **0 次**（中文 IME 零重建、偏移保持 6） |
| 误验 / 越权 / 旧代动作生效 / 重复派发 | 0 | **0 / 0 / 0 / 0**（硬门槛零让步） |

> 注：以上数据来自隔离确定性回放的事件与 DOM 实测，不包含真实付费外部模型响应耗时或用户长期主观满意度评估。

## 2. 响应式共享布局断点实测（Playwright Chromium）

由 [steward-v1-responsive.mjs](../../scripts/probes/cockpit/steward-v1-responsive.mjs) 实测通过（0 未捕获异常、全断点零横向溢出）：

| 视口与主题 | 实测行为 | 截图证据 |
|---|---|---|
| **1440×900 亮色** | 打开右侧「验收依据」抽屉，左栏保持手动展开状态（`>=1280px` 尊重手动） | [bp-1440-light.png](./2026-12-30-steward-v1-final/bp-1440-light.png) |
| **1280×800 亮色** | 同宽切「上一版 / 当前版」，第 10 条锚点垂直漂移 **0.14 CSS px**（≤ 2 CSS px） | [bp-1280-light.png](./2026-12-30-steward-v1-final/bp-1280-light.png) |
| **1024×800 & 821×800 中宽** | 打开右侧抽屉自动临时折叠左栏，按 `Esc` 关闭后自动恢复展开 | [bp-1024-mid.png](./2026-12-30-steward-v1-final/bp-1024-mid.png) |
| **820×800 & 600×760 暗色** | 窄窗抽屉全幅覆盖可 `Esc` 返回；改宽后第 10 条样例仍可定位与操作 | [bp-600-dark.png](./2026-12-30-steward-v1-final/bp-600-dark.png) |

## 3. 各片验收记录索引

- ST-01：[2026-12-27-cockpit-steward.md](./2026-12-27-cockpit-steward.md)
- ST-02 / ST-03：[2026-12-28-steward-dialogue.md](./2026-12-28-steward-dialogue.md)
- ST-04：[2026-12-29-steward-dispatch.md](./2026-12-29-steward-dispatch.md)
- ST-05：[2026-12-30-steward-decisions.md](./2026-12-30-steward-decisions.md)
- ST-06：[2026-12-28-steward-evidence.md](./2026-12-28-steward-evidence.md)
- ST-07：[2026-12-30-steward-rework.md](./2026-12-30-steward-rework.md)
- ST-08：[2026-12-30-steward-acceptance.md](./2026-12-30-steward-acceptance.md)
- ST-09：[2026-12-30-steward-results.md](./2026-12-30-steward-results.md)
- ST-10：[2026-12-30-steward-memory.md](./2026-12-30-steward-memory.md)
- ST-11：[2026-12-30-steward-attention.md](./2026-12-30-steward-attention.md)

## 4. 全量构建、防漂移与测试回归实测

| 验证项 | 命令 | 实测结果 |
|---|---|---|
| 核心编译 | `pnpm build` | 通过（`tsc` 零报错） |
| 桌面端编译打包 | `pnpm --filter agent-os-desktop build` | 通过（`tsc --noEmit && vite build` 零报错，仅既有分块体积提示） |
| 活功能地图防漂移 | `pnpm map:check` | 通过（14 Active + 0 Deprecated 切片，233 个受管源码，293 个 Hub 锚点，0 隔离基线边） |
| 工作区补丁卫生 | `git diff --check` | 通过（退出码 0，零尾随空白或冲突标记） |
| 首版三项目端到端 | `pnpm exec tsx --test tests/steward-v1-e2e.test.mjs` | **2/2 通过**（场景 A～G 全通 + ST-09/ST-11 4s 冷却与失败保草稿联测） |
| 驾驶舱 DOM 回归 | `pnpm exec tsx --test tests/desktop-cockpit-dom.test.mjs` | **2/2 通过**（同步适配 ST-05 已决审批待移除锁定语义） |
| 响应式六断点探针 | `node scripts/probes/cockpit/steward-v1-responsive.mjs` | **通过**（1440/1280/1024/821/820/600 亮暗无横向溢出，同宽锚点漂移 0.14 CSS px） |
| 公共无工具订阅与 Dream 联调 | `pnpm exec tsx --test tests/toolless-subscription-routes.test.mjs` | **6/6 通过**（Claude 本机订阅 CLI 机械零工具隔离 16 项防逃逸矩阵、OAuth 刷新不误撤、限流准确记 `unavailable`、Dream `auto_cheapest`/`pinned` 过滤、参数防注入与全栈 HTTP 联调） |
| 全仓回归套件 | `pnpm test`（总计 **1,212** 项，耗时 2m27s） | **1,210 通过，1 跳过，1 失败**；唯一失败项为基线已有不稳定测试 `tests/cockpit-goal-http.test.mjs:300`（该测试未给 `local-claude` 注入假命令、真实调用本机 `claude` CLI 等待 10s 超时，在起点 `51327cc3` 同样复现，与管家改动无关） |

## 5. 已验证范围与未验证边界（如实声明）

- **已验证引擎/执行路径**：本机隔离 `LocalStageExecutor`（合成 Claude Stream / Codex RPC 管道、真实 `node:test` 子进程黑盒与同进程对照）、本机核心回环 HTTP/SSE、Playwright Chromium（1440/1280/1024/821/820/600 亮暗双主题）、SQLite v71→v87 迁移与降级回放。
- **未验证（明确保留为未完成，不拿离线回放冒充实机结论）**：
  1. **真实线上订阅/付费 API 实单外发（ST-02 第 3 项）**：已落地公共 `ToollessTextRunner` 同步支持本机 Claude 订阅（`oauth` / `host_default`）与官方 API Key，并在本机真实 `claude 2.1.345` 二进制验证了启动 `init` 帧输出 `tools:[]`、`mcp_servers:[]`、`skills:[]`、`slash_commands:[]` 与仅内置插件；但当前隔离执行环境未挂载宿主真实登录凭据，未对线上 Anthropic 接口发起实单调用。
  2. **macOS 原生打包 WKWebView 与系统真实拼音/五笔输入法**：视觉与 IME 保护已在 Playwright Chromium 与 JSDOM 实测，未在打包 `.app` 的 WKWebView 实机复验。
  3. **真实配对 iOS 伴侣端设备推送联调**：后端设备 RBAC、SSE 隔离、Push Relay SSRF/去重/发前复核已在本地假接收器实测，未连接实体 iPhone App 联调。
  4. **Node 22 兼容运行**：本机运行环境为 Node v24.14 / v25.8，未单独在 Node 22 实机复测 `--disable-sigusr1` 与 `module.registerHooks`。
