# 2026-12-30 管家 ST-10（普通会话记得背景，但不归管家指挥）验收记录

## 1. 交付范围

- **数据库迁移 v85**（`src/task-center/db.ts`）：为 `work_items` 幂等追加 `session_origin` 列；新增 `steward_memories`、`steward_memory_tombstones`（仅存 SHA-256 哈希指纹，绝不保留明文）及 `steward_memories_access_lost` / `steward_memories_mandate_released` 触发器；同步确保 v81～v85 具备重放幂等性。
- **核心服务与执行钩子**（`src/task-center/steward/memory.ts`、`src/task-center/local-executor.ts`、`src/task-center/http.ts`、`src/task-center/store.ts`、`src/task-center/steward/settings.ts`、`src/task-center/steward/routes.ts`、`src/task-center/api-contract.ts`）：
  - 强主机 `host_id`、项目 `read` 授权代次与规范目录匹配；未授权项目零注入（含 `personal` 偏好）。
  - 仅在 `sessionOrigin === 'local_admin'` 的本机全新普通会话首轮（`stage.attempts === 1 && !switching && !restartWakeupPrompt && !goalMode`）注入随机 nonce `<steward-background-data nonce="...">` 只读背景围栏，位于 `SESSION_STATUS_PROMPT` 之前，绝不写入 `work_items.background`/`goal`、Codex `developerInstructions`、Claude `--append-system-prompt` 或 `entry.text`。
  - 提示注入净化剥离 `\p{Cf}` / 控制字符 / 围栏逃逸（含未闭合前缀）与协议状态尾行变体；严格限制上限 `≤ 8 条 / ≤ 2400 字 / ≤ 8192 字节` 且单条截断如实标记 `truncated: true`。
  - 硬删明文并按原+新双指纹写入哈希墓碑防重复导入复活；停用管家清除项目/事项记忆并将 `personal` 暂停共享；普通会话钩子纯只读且异常零阻断；权限、审批、人工介入与 `collab-brain-store`/Dream 完全不受影响。
  - `/api/v1/steward/memories*` 与 `capabilities.stewardMemory` 严格限本机回环管理员，设备/远端返回 403。
- **桌面端**（`desktop/src/ui/steward/memory.ts`、`controller.ts`、`view.ts`、`steward.css`、`desktop/src/api.ts`、`cockpit.ts`）：单层中性灰共享背景列表、显式确认讨论条目、暂停/恢复共享、遗忘、新增表单（保留草稿防刷新丢失）与本机注入预览；旧核心无 `stewardMemory` 能力位自动隐藏。

## 2. 实测与独立红队复核

| 验证项 | 命令 / 工具 | 结果 |
|---|---|---|
| 核心与桌面构建 | `pnpm build && pnpm --filter agent-os-desktop build` | 通过 |
| Feature Map 防漂移 | `pnpm map:check` | 通过（14 Active / 229 受管源码 / 283 锚点） |
| ST-10 核心 + 真实双引擎执行链路 | `pnpm exec tsx --test tests/steward-memory.test.mjs` | **3/3 通过**（含 fake Claude & fake Codex 真实执行、设备会话/goalMode/异常容错、停用防复活与截断净化） |
| 桌面 DOM + 设置迁移 + 跨模块联测 | `pnpm exec tsx --test tests/desktop-steward-dom.test.mjs tests/steward-settings.test.mjs tests/cockpit-collab-v5-router-telemetry-replay.test.mjs tests/multi-host-core.test.mjs tests/desktop-multi-host.test.mjs tests/mobile-companion-core.test.mjs` | **全绿通过** |
| 真实 Playwright Chromium 验收 | `scripts/probes/cockpit/steward-memory.mjs` | **PASS**（亮/暗 1280px、暗色 600px 窄窗、预览与新增表单，人工逐张查验截图） |
| 独立只读红队审计 | `ST-10 Red-Team Auditor` (`dd8a643d`) | 首轮发现 0 P0 / 3 P1 / 5 P2，全部修复并补齐回归后送复检 |

## 3. 截图证据

- [亮色预览与围栏](./2026-12-30-steward-memory/memory-preview-light.png)
- [亮色显式确认与新增表单](./2026-12-30-steward-memory/memory-add-light.png)
- [暗色 1280px](./2026-12-30-steward-memory/memory-dark.png)
- [暗色 600px 窄窗](./2026-12-30-steward-memory/memory-narrow-dark.png)
