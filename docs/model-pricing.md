# Claude 价格表

任务中心的 `pricing` 按模型 ID 查价。修改本机 `config/task-center.json` 后，重启 `pnpm start:center` 生效；新环境从 `config/task-center.example.json` 复制。

Agent 使用独立连接时，可在该连接的 `pricing` 中覆盖模型单价，以反映该中转的实际价格；未覆盖的模型继续使用全局价格表。连接配置与示例见 [Agent 连接配置](agent-connections.md)。

来源：2026-10-24 管理员提供的 Anthropic 价格截图。以下数字按项目的「美元 / 百万 token」计价口径录入。

| 模型 ID | 输入 | 输出 | 缓存读取 | 5 分钟写入 | 1 小时写入 | 条件 / 模式标记 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `claude-fable-5` | 10 | 50 | 1 | 12.5 | 20 | — |
| `claude-fable-5-1` | 10 | 50 | 0.25 | 12.5 | 20 | — |
| `claude-haiku-4-5` | 1 | 5 | 0.1 | 1.25 | 2 | — |
| `claude-haiku-4-5-20251001` | 1 | 5 | 0.1 | 1.25 | 2 | — |
| `claude-haiku-5-5` | 0.1 | 0.5 | 0.01 | 0.125 | 0.2 | `>100k` 档位；未加入可调用价格表 |
| `claude-opus-4-5-20251101` | 5 | 25 | 0.5 | 6.25 | 10 | — |
| `claude-opus-4-6` | 5 | 25 | 0.5 | 6.25 | 10 | — |
| `claude-opus-4-7` | 5 | 25 | 0.5 | 6.25 | 10 | — |
| `claude-opus-4-8` | 5 | 25 | 0.5 | 6.25 | 10 | `fast` |
| `claude-opus-5` | 5 | 25 | 0.5 | 6.25 | 10 | `fast` |
| `claude-opus-5-5` | 4 | 20 | 0.2 | 5 | 8 | `fast` |
| `claude-sonnet-4-5-20250929` | 3 | 15 | 0.3 | 3.75 | 6 | — |
| `claude-sonnet-4-6` | 3 | 15 | 0.3 | 3.75 | 6 | — |
| `claude-sonnet-5` | 2 | 10 | 0.2 | 2.5 | 4 | — |
| `claude-sonnet-5-5` | 2 | 10 | 0.1 | 2.5 | 4 | — |

## 缓存计费

- `cacheReadPerMTok`：缓存读取单价。
- `cacheWritePerMTok`：5 分钟缓存写入单价；上游只返回合计缓存写入量时，也沿用该单价。
- `cacheWrite1hPerMTok`：1 小时缓存写入单价。上游返回 `usage.cache_creation.ephemeral_1h_input_tokens` 时，按此单价计算这部分 token，其余缓存写入按 `cacheWritePerMTok` 计算。账本仍展示所有 TTL 的缓存写入合计，金额按 TTL 分别计算。
- 旧价格配置未填写 `cacheWrite1hPerMTok` 时，仍沿用原缓存写入单价。
- 上游没有返回合计 `cache_creation_input_tokens` 时，用 5 分钟与 1 小时明细相加推出，缺的那一档按 0 计；合计小于 1 小时明细（字段不一致）时，合计至少按 1 小时部分计。两种情况都不会少算缓存写入。

## 尚缺的档位信息

Haiku 5.5 的截图只有标记为 `>100k` 的一组价格，无法据此确定其他区间的单价；当前静态价格表不支持按上下文长度选价，因此先保留上表记录，不将它作为通用单价启用。补齐各区间报价及切换条件后再接入。

截图为部分 Opus 标记了 `fast`，但没有提供 fast 独立报价或倍率。这里保留标记，配置只录入截图显示的数字，不额外开启 fast 模式或推算其费用。
