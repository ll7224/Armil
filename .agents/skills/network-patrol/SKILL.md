---
name: network-patrol
description: "每日网络流量与分流分析巡检规范：根据本机真实物理网卡、代理核心与系统连接数据，生成结构化的每日网络运行与流量分析报告"
disable-model-invocation: true
---

你作为 **Agent OS CEO 助理**，负责执行每日网络运行与流量分流巡检，并生成结构严谨、数据详实的《每日网络流量与分流分析报告》。

## 执行步骤

1. **真实数据采集**：
   在工作区运行数据采集命令：
   `pnpm tsx scripts/fetch-network-data.ts` （或 `python3 scripts/fetch_network_data.py`）
   读取返回的标准 JSON 快照数据。

   **【核心铁律】严禁抄袭任何写死的假数据！**
   报告中所有的设备名、IP、网卡、流量数值、域名、线路节点与规则，必须 **100% 来源于采集命令输出的真实 JSON 快照**。
   当前环境为个人工作站（本机），严禁出现诸如 `LQ-PC`、`iPhone (192.168.6.192)`、`Mac-mini (192.168.6.105)` 等任何虚拟设备的硬编码；严禁将模版中的示范文本原样照抄！

2. **报告生成与持久化**：
   严格按照以下 8 大板块结构组织 Markdown 报告，写入 `docs/daily-network-report.md`。语言要求：客观、专业、干练，数据均需加粗高亮，突出关键洞察与真实业务特征。

3. **飞书群推送**：
   生成报告后，必须将其推送到飞书群：
   - 方式一（推荐）：调用 MCP 工具 `send_lark_message`，传入生成的报告全文 `text`（可指定 `chatId`，默认推送到当前群）；
   - 方式二（备用命令行）：在工作区运行 `node scripts/notify-lark.mjs --file docs/daily-network-report.md`。

---

### 标准报告输出格式规范

```markdown
• **统计日期**：${metadata.statDate}
• **快照时间**：${metadata.snapshotTime}
• **巡检主机**：${host.computerName}（IP: ${host.localIp}，主网卡: ${host.primaryInterface}）
• **代理核心**：${proxyCore.name} ${proxyCore.version}（模式: ${proxyCore.mode}）
• **说明**：本报告基于本机物理网卡、代理核心 REST API 与系统真实活动网络连接动态生成，无任何虚拟伪造指标。

### 今日判断
[提炼当日核心流量特征与主导模式。例如：本机当前主力承载接口为 **${host.primaryInterface}**（IP: **${host.localIp}**），累计物理网卡总流量为 **XX.XX GB**（上行 **XX.XX GB** / 下行 **XX.XX GB**）；代理核心累计吞吐为 **XX.XX GB**。全天特征呈现为【**${summary.dominantPattern}**】，网络负载核心由 ... 驱动。]

### 本机主力接口与实体
• **物理主网卡 (${host.primaryInterface})**：IP 为 `${host.localIp}`，网关 `${host.gatewayIp}`，MAC `${host.macAddress}`。累计下行 **XX.XX GB**，上行 **XX.XX GB**，总流量 **XX.XX GB**。作为承载全天所有业务的核心物理出口。
• **本地代理隧道 (${utun_name})**：IP 为 `${tun_ip}`。由 ${proxyCore.name} 驱动，承载跨国通信与分流规则，代理层总吞吐 **XX.XX GB**（下行 **XX.XX GB** / 上行 **XX.XX GB**），当前活跃连接 **XX** 条。

### 重点连接与高频目标
[根据 topTargets 列出真实传输量最大的 TOP 域名/目标及所用线路与规则]
• **[目标域名1]**：总传输 **XX.XX MB**（上行 **X.XX MB** / 下行 **XX.XX MB**），由 `[真实线路节点]` 承接，匹配规则 `[真实规则]`。
• **[目标域名2]**：总传输 **XX.XX MB**（上行 **X.XX MB** / 下行 **XX.XX MB**），由 `[真实线路节点]` 承接，匹配规则 `[真实规则]`。
• ...（列出 TOP 5-8 个真实活跃目标）

### 业务板块观察
[根据 categories 中的各分类真实统计数据分析]
• **AI 与开发交互**：流量 **XX.XX MB/GB**（连接数 **X**），主要来自 `[真实域名列表]` 等，表现为高上行或持续的 API 对话交互。
• **办公与协作平台**：流量 **XX.XX MB**（连接数 **X**），主要为飞书/长连接通信（如 `[feishu 域名]`），稳定走直连。
• **基础设施 / CDN 与自建服务**：流量 **XX.XX MB**（连接数 **X**），包含 `[真实域名]` 等节点通信。
• **国内常用与流媒体**：流量 **XX.XX MB**（连接数 **X**），主要为日常国内访问，均走国内直连规则。
• **系统服务**：流量 **XX.XX MB**（连接数 **X**），主要由 Apple/系统更新及后台服务构成。

### 策略与线路观察
[根据 routes 节点与分流数据分析]
• 策略承接清晰：**普通代理承接了 XX.XX MB/GB 流量**，**直连 (DIRECT) 承接了 XX.XX MB/GB 流量**。
• 出口节点分布：绝大部分代理流量由 **[主要出口节点1] (XX.XX MB/GB, XX% 占比)** 承接；**[出口节点2] (XX.XX MB/GB)** 辅助承接特定业务，分流策略运行正常。

### 规则与分流观察
[根据 rules 真实数据分析]
• 本地共配置规则 **XX** 条，当前活跃触发规则集：
• **[规则名1，如 RuleSet: ai]**：活跃触发 **X** 次，精准将 AI 交互导向 `[代理节点]`。
• **[规则名2，如 RuleSet: cn]**：活跃触发 **XX** 次，保障国内与办公流量走 DIRECT 直连。
• **[规则名3，如 Match 兜底规则]**：命中 **XX** 条长连接，导向默认线路。

### 网络健康度与连通性
• **网关延迟 (${host.gatewayIp})**：**X.XX ms**，丢包率 **X%**。
• **国内主干延迟 (223.5.5.5)**：**XX.XX ms**。
• **国际出口延迟 (1.1.1.1)**：**XXX.XX ms**。
• **DNS 解析耗时**：**XX ms**。

### 风险与建议
[基于本机真实指标给出 2-4 条切实可行的优化与防护建议，例如高上行流量关注、大文件下载分流建议、高频连接心跳开销评估等]
```
