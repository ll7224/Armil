# 管家 ST-11（安静不等于失联）验收记录

- **日期**：2026-12-30
- **范围**：`src/task-center/steward/{attention-key,attention}.ts`、`src/task-center/{db,push-relay,main,http,store,api-contract}.ts`、`src/task-center/steward/{dispatch,messages,mandates,decisions,overview,routes,contract}.ts`、`desktop/src/{api,types,notifications}.ts`、`desktop/src/ui/cockpit.ts`、`desktop/src/ui/steward/{marks,controller,desk,decisions,view,steward.css}`、`desktop/vite.config.ts`。
- **SQLite 迁移**：v87（`steward_attention_cursor`、`steward_attention_seen` 复合主键 `(host_id, dedup_key, channel)`）。

## 实测项与结果

1. **虚拟时钟临界点与严格受理应答**（`tests/steward-attention.test.mjs`）：
   - `Greeting` 拆分 `lastGreetingAt`（600s）与 `lastAckAt`（4s），`t=0` 入场问候后 `t=1000` 首次受理应答正常播放；`3999ms` 抑制、`4000ms` 放行；`599999ms` 抑制、`600000ms` 放行；离线、隐藏、减少动态、时钟倒退与超时自洁均通过。
   - 全部管家受理接口显式返回 `acknowledged`：重复重放、`unknown`/`unavailable`/`revoked`、`blocked`/`reused` 及原生审批（`approval`/`child_approval`/`delegation_start`/`plan`）返回 `false`，绝不误播应答动画。
2. **统一对象键、优先级与分通道隔离**（`tests/steward-attention.test.mjs`）：
   - 桌面 `notifications.ts`、移动 `push-relay.ts` 与管家 `attention.ts` 复用无 Node 依赖的 `attention-key.ts`；非 `running` 状态待审工具权限与多待办中工具审批/只读越界均优先于普通提问。
   - `steward_attention_seen` 按 `(host_id, dedup_key, channel)` 隔离：写入 `steward` 不压制 `push_relay`/手机/旧客户端；活跃托管（覆盖 ST-03 与 ST-04）静音可等待弹窗并防同端双催；暂停/释放与普通会话 100% 沿用原通知策略；专注静默暂缓且不落 `seen`，结束或发送前实查 `isStillActionable`。
3. **游标分批追平、缺口/回滚自愈、零自激与诚实降级**（`tests/steward-recovery.test.mjs`）：
   - 1,150 条事件脉冲单轮循环分批排空追平；`pruneEvents` 缺口与备份回滚超前均自动执行权威快照全量对账；无领域变化及仅 `steward.*` 事件时 `modelCalls = 0`、零新增 `steward.changed` 自激。
   - 休眠时钟跳变（`sleep_recovered`）、模型外发失败（`model_failed`）、额度耗尽（`quota_exhausted`）与核心离线（`core_unreachable`）均诚实展示上次核对时间与接手路径；专注窗口强制 `hostId` 与乐观锁 `version`（409），设备令牌访问 `/api/v1/steward/attention*` 返回 403。
4. **真实 Playwright Chromium 视觉与中文输入验收**（`scripts/probes/cockpit/steward-attention.mjs`）：
   - 甲会话聚焦输入中文并开启 `compositionstart`、光标位于第 6 字期间，乙连续产生 18 次 `steward.changed`（`attention`/`mandates`/`rework`），甲编辑区 DOM 节点未重建、文字与光标偏移 `6` 保持不变、`contenteditable="true"` 未中断。
   - 1280×800 亮色专注静默、离线断线页与 600×760 暗色模型降级均无横向溢出，页面未捕获异常为 0。

## 视觉截图

- [甲中文输入零中断](./2026-12-30-steward-attention/typing-uninterrupted.png)
- [1280×800 亮色专注静默](./2026-12-30-steward-attention/steward-focus-light.png)
- [离线核心不可达与接手路径](./2026-12-30-steward-attention/steward-offline-degraded.png)
- [600×760 暗色模型异常降级](./2026-12-30-steward-attention/steward-degraded-narrow-dark.png)

## 复现命令

```sh
pnpm build && pnpm --filter agent-os-desktop build && pnpm map:check
pnpm exec tsx --test tests/steward-attention.test.mjs tests/steward-recovery.test.mjs tests/mobile-companion-core.test.mjs tests/multi-host-core.test.mjs tests/desktop-steward-dom.test.mjs
PLAYWRIGHT_MODULE=/Users/Apple/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs node --import tsx scripts/probes/cockpit/steward-attention.mjs
```

## 未验证边界

- macOS 原生 `WKWebView` 与真机系统输入法（拼音/五笔）未在实机打包安装版中复测；已配对 iOS 伴侣端真机推送未实测（由本地假中继接收器验证）。
