# 模型价格表

> 价格表只用于把用量折算成参考费用，不限制调用（架构 D21）：只填厂商官方单价，不按中转价换算；表中没有的模型照常执行，费用记为未知。

任务中心的 `pricing` 按模型 ID 查价。修改本机 `config/task-center.json` 后，重启 `pnpm start:center` 生效；新环境从 `config/task-center.example.json` 复制。

连接不再有自己的单价；无论经官方 API 还是中转调用，费用都按这张官方表折算。连接配置与示例见 [Agent 连接配置](agent-connections.md)。

## Anthropic

来源：2026-10-24 管理员提供的 Anthropic 价格截图。以下数字按项目的「美元 / 百万 token」计价口径录入。

| 模型 ID | 输入 | 输出 | 缓存读取 | 5 分钟写入 | 1 小时写入 | 条件 / 模式标记 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `claude-fable-5` | 10 | 50 | 1 | 12.5 | 20 | — |
| `claude-fable-5-1` | 10 | 50 | 0.25 | 12.5 | 20 | — |
| `claude-haiku-4-5` | 1 | 5 | 0.1 | 1.25 | 2 | — |
| `claude-haiku-4-5-20251001` | 1 | 5 | 0.1 | 1.25 | 2 | — |
| `claude-haiku-5-5` | 0.1 | 0.5 | 0.01 | 0.125 | 0.2 | ≤100,000 提示长度；超过后见「长上下文档位」 |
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

## OpenAI

来源：2026-10-29 [OpenAI 官方定价页](https://developers.openai.com/api/docs/pricing)，Standard 档、短上下文（Short）。

| 模型 ID | 输入 | 输出 | 缓存读取 | 30 分钟写入 | 12 小时写入 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `gpt-6.1-sol` | 2 | 10 | 0.1 | 2.5 | 5 |
| `gpt-6.1-terra` | 1 | 5 | 0.05 | 1.25 | 2.5 |
| `gpt-6.2-sol` | 2 | 10 | 0.1 | 2.5 | 5 |
| `gpt-6.2-astra` | 8 | 40 | 0.4 | 10 | 20 |

- 只录入 Standard 档。Batch / Flex（约半价）、Fast（约 2 倍）、Ultrafast 是其他调用模式，Worker 经普通 Responses 接口调用，按 Standard 计。
- 上表为短上下文（≤272K 输入）价格；超过 272K 的长档见「长上下文档位」。
- 配置里 `cacheReadPerMTok` 对应「缓存读取」，`cacheWritePerMTok` 对应「30 分钟写入」，`cacheWrite1hPerMTok` 对应「12 小时写入」。
- 按 [OpenAI Prompt caching 文档](https://developers.openai.com/api/docs/guides/prompt-caching)计费：`input_tokens` 是全部输入，普通输入 = `input_tokens - cached_tokens - cache_write_tokens`；`cache_write_tokens_details` 的 `ttl_30m_tokens`、`ttl_12h_tokens` 分别按 30 分钟、12 小时写入单价计。只有 `cache_write_tokens`、没有明细时按 30 分钟写入计；没有写入字段的旧响应写入按 0 计。
- 同页的 `gpt-6-astra`、`gpt-6-luna` 未录入；需要时按同样方式补充。

## Google Gemini

来源：2026-10-30 读取 [Gemini API 官方定价页](https://ai.google.dev/gemini-api/docs/pricing)（页面标注 2026-10-28 更新），Standard 付费档、文本输入。

| 模型 ID | 输入 | 输出（含思考） | 缓存读取 | 条件 |
| --- | ---: | ---: | ---: | --- |
| `gemini-4-carbon` | 4 | 20 | 0.2 | 1M 统一价（2026-12-01 生效标准价） |
| `gemini-4-neon` | 3 | 15 | 0.15 | 1M 统一价 |
| `gemini-4-hydrogen` | 1.5 | 7.5 | 0.075 | 1M 统一价 |
| `gemini-3.1-pro-preview` | 2 | 12 | 0.2 | ≤200,000 提示长度；超过后见「长上下文档位」 |
| `gemini-2.5-pro` | 1.25 | 10 | 0.125 | ≤200,000 提示长度；超过后见「长上下文档位」 |
| `gemini-3-flash-preview` | 0.5 | 3 | 0.05 | — |
| `gemini-2.5-flash` | 0.3 | 2.5 | 0.03 | — |
| `gemini-3.5-flash-lite` | 0.3 | 2.5 | 0.03 | — |
| `gemini-3.1-flash-lite` | 0.25 | 1.5 | 0.025 | — |
| `gemini-2.5-flash-lite` | 0.1 | 0.4 | 0.01 | — |

- 按 usageMetadata 计费：`promptTokenCount` 含缓存命中，普通输入 = `promptTokenCount - cachedContentTokenCount` + 工具结果（`toolUsePromptTokenCount`）；输出 = `candidatesTokenCount` + 思考（`thoughtsTokenCount`）。
- Gemini 的缓存不按次收写入费，`cacheWritePerMTok` 不填。显式缓存另按存储时长收费（每百万 token 每小时），Worker 只用隐式缓存，不涉及。
- 同页音频输入单价更高；Worker 只发文本，按文本单价录入。
- `gemini-4-argon`、`gemini-3.8-flash`、`gemini-3.6-flash` 未录入：官方价格分别在 2026-11-30、2026-12-31 后上调，价格表不支持按日期变价。需要时按当时的官方价手动录入，调价后记得更新。
- `gemini-3.1-pro-preview-customtools` 与 `gemini-3.1-pro-preview` 同价，需要时照抄一行。

## 缓存计费

- `cacheReadPerMTok`：缓存读取单价。
- `cacheWritePerMTok`：Anthropic 为 5 分钟缓存写入单价，OpenAI 为 30 分钟写入单价（见上）；上游只返回合计缓存写入量时，也沿用该单价。
- `cacheWrite1hPerMTok`：长时缓存写入单价，Anthropic 为 1 小时写入，OpenAI 为 12 小时写入。上游返回 `usage.cache_creation.ephemeral_1h_input_tokens` 时，按此单价计算这部分 token，其余缓存写入按 `cacheWritePerMTok` 计算。账本仍展示所有 TTL 的缓存写入合计，金额按 TTL 分别计算。
- 旧价格配置未填写 `cacheWrite1hPerMTok` 时，仍沿用原缓存写入单价。
- 上游没有返回合计 `cache_creation_input_tokens` 时，用 5 分钟与 1 小时明细相加推出，缺的那一档按 0 计；合计小于 1 小时明细（字段不一致）时，合计至少按 1 小时部分计。两种情况都不会少算缓存写入。

## 费用未知的情况

以下调用不折算费用，记为未知（不是 $0），在用量统计中单独列出：模型不在本表中；成功响应缺少用量；连接在收到用量前中断。上游明确返回错误且没有用量时按 $0 计。调用前不预留，也不因费用暂停或封禁。

## 长上下文档位

价格条目可以带 `longContext`：一次请求的提示长度超过 `thresholdTokens` 时，**整次请求**（普通输入、缓存读写和输出）改用这组单价；恰好等于阈值仍按短档。提示长度按各家官方口径都计入全部输入，即普通输入 + 缓存读取 + 缓存写入。每次请求单独判断，之前的请求不受影响。没有 `longContext` 的模型在任何长度下都用同一组单价。

| 模型 ID | 阈值（提示长度超过） | 输入 | 输出 | 缓存读取 | 短时写入 | 长时写入 | 来源 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `claude-haiku-5-5` | 100,000 | 0.5 | 2.5 | 0.05 | 0.625（5 分钟） | 1（1 小时） | [Anthropic 定价页](https://platform.claude.com/docs/en/about-claude/pricing)，2026-10-30 |
| `gpt-6.1-sol` | 272,000 | 4 | 15 | 0.2 | 5（30 分钟） | 10（12 小时，推出） | [OpenAI 定价页](https://developers.openai.com/api/docs/pricing) Long 档，2026-10-30 |
| `gpt-6.1-terra` | 272,000 | 2 | 7.5 | 0.1 | 2.5（30 分钟） | 5（12 小时，推出） | 同上 |
| `gpt-6.2-sol` | 272,000 | 4 | 15 | 0.2 | 5（30 分钟） | 10（12 小时） | OpenAI 官方标准定价 Long 档，2026-11-17 |
| `gpt-6.2-astra` | 272,000 | 16 | 60 | 0.8 | 20（30 分钟） | 40（12 小时） | 同上 |
| `gemini-3.1-pro-preview` | 200,000 | 4 | 18 | 0.4 | — | — | [Gemini 定价页](https://ai.google.dev/gemini-api/docs/pricing)，2026-10-30 |
| `gemini-2.5-pro` | 200,000 | 2.5 | 15 | 0.25 | — | — | 同上 |

- Anthropic：Claude 4.6 及之后的模型（Haiku 5.5 除外）在完整 1M 上下文内同价，不需要档位。Haiku 5.5 超过 100,000 token 的请求整次按高价计，即使部分是缓存命中。
- OpenAI：定价页以「Short：≤272K / Long：>272K input tokens」区分，这里按 272,000 个输入 token 理解。Long 档表只列了 30 分钟写入；12 小时写入按同页「12 小时写入为输入价的 2.5 倍」的规则推出，与短档（输入 2 → 写入 5、输入 1 → 写入 2.5）一致。
- Gemini：定价页以「prompts <= 200k / > 200k tokens」区分，提示长度包含缓存命中与工具结果。Flash 系列没有档位。
- 需要为其他模型补充档位时，取官方原文数字录入并在上表注明来源；取不到的保持不分档。
