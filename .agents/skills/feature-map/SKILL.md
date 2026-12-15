---
name: feature-map
description: 使用、验证并维护 Armil/偃师的 docs/feature-map/ 活功能地图与架构防漂移护栏。任何功能开发、缺陷排查、回归验收、新增/移动源码文件或定期架构巡检时使用。
---

# Feature Map 工作法（Navigate → Verify → Sync → Garden）

本项目的架构真相与运行时验证入口沉淀在 `docs/feature-map/`，并由 `pnpm map:check`（已接入 `pnpm test`）机械守卫。按以下四个闭环使用它：

## 1. Navigate（开发前精准入场）

1. 先读 `docs/feature-map/README.md`，用路由表锁定与当前任务相关的 **1～2 篇 `status: active` 切片**。
2. **禁止在日常驾驶舱任务中加载 `deprecated-*` 切片**（除非用户明确要求解耦或删除工厂/旧飞书代码）。
3. 动手写代码前，先读目标切片的：
   - **第 2 节（架构不变量与防漂移红线）**：确认不可触碰的约束与单向边界；
   - **第 3 节（端到端代码导航）** 与 frontmatter `touches[].anchors`：遇到 `local-executor.ts` / `desktop/src/ui/cockpit.ts` / `http.ts` / `store.ts` 等巨型 Hub 时，直接按稳定符号/路由/DOM 锚点跳转，禁止全仓盲扫；
   - 新增领域逻辑优先落独立域模块或 controller，不往巨型 Hub 继续堆砌业务状态机。

## 2. Verify（改动后按图实证，证据优先于口头自信）

1. 按目标切片 **第 4 节（运行时如何到达）** 与 **第 5 节（如何驱动与验证）** 执行验证：
   - 必跑该切片列出的确定性单测；若改动涉及调度器、执行器接口或 `store.ts` / `http.ts` 共享骨架，补跑完整 `pnpm test`。
   - 涉及三引擎 CLI 协议或外部 CLI 升级时，跑对应 `scripts/probes/cockpit/*` 隔离探针。
   - 涉及桌面端排版、弹窗、滚动或视觉样式改动，必须按 `desktop/DESIGN.md` 在真实浏览器或 macOS WKWebView（亮/暗模式 + 600px 窄窗）下验证渲染，不可仅靠 JSDOM 结案。
2. 必跑 `pnpm map:check`（或 `node --test tests/feature-map.test.mjs`），确认 C1～C6 全部通过。

## 3. Sync（随改动同步修图，零滞后）

若本次改动触及以下任一项，必须在同一提交内同步更新对应切片：
- 新增、重命名或删除受管源码文件 → 更新切片 `owns` 与第 3 节导航；
- 修改共享 Hub 中的关键导出符号、HTTP 路由或 DOM `data-*` 锚点 → 更新 `touches[].anchors`；
- 新增用户入口、前置条件、核心测试或探针 → 更新第 4 / 5 节；
- 踩到新的反直觉坑（且无法仅靠单测彻底杜绝） → 按 `症状 → 根因 → 正确做法（关联测试）` 追加 1 条到对应切片第 6 节（不要往 `CLAUDE.md` 堆错题本）；
- 拆掉了一条 `active → deprecated` 旧耦合 → 同步从 `docs/feature-map/quarantine-baseline.json` 删除该边以收紧棘轮。

### 文档落位铁律（活文档按模块，过程文档按时间）

- **小需求 / 修 Bug**：不新建过程文档，直接原地更新对应 `docs/feature-map/features/<domain>.md`。
- **中大型功能**：评审与拆票期按时间落 `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`、`docs/plans/`、`docs/acceptance/`（合入后作只读档案）；**收尾必须把最终现态反哺进对应功能切片**（并在 frontmatter `specs` 挂接设计稿路径；若为新独立域或原切片逼近 10 KB 上限则新建切片并更新 `README.md` 路由）。
- **禁止漂移落位**：不再往 `docs/` 根目录新增零散功能说明 `.md`，也不往 `CLAUDE.md` 或 `desktop/PRODUCT.md` 追加历史迭代流水账。

## 4. Garden（定期园丁巡检，防文档腐烂）

定期或在大型特性合并后执行一次全仓对账：
1. 运行 `pnpm map:check` 核查零死链、100% 源码归属、Hub 锚点、隔离棘轮与体积预算（README ≤ 8 KB、Active 切片 ≤ 10 KB、`CLAUDE.md` ≤ 8 KB）。
2. 对照近期 `docs/superpowers/specs/` 与最近提交，检查是否有新能力未反映在 Active 切片中。
3. 清理切片中已被重构淘汰的陈旧 Gotchas 与冗余历史叙事，只保留**当前活着的系统事实**。
4. 审视 `docs/feature-map/quarantine-baseline.json` 中标注为「轻量迁出 / 轻量抽取」的耦合边，评估是否顺手解耦收紧。
