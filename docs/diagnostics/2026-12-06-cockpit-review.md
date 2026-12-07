# 驾驶舱代码审查：会话生命周期、内存与长历史

**基线：`081e8d2`，2026-12-06。建议先修 P1，再把驾驶舱作为长时间、多会话工作台使用。** 最先保护未保存的编辑和委派状态；性能上，先断开已结束会话的轮询与缓存引用，再拆开首页摘要和历史详情。只调低刷新频率不能解决这些问题。

检查从桌面入口、Tauri 桥接和工作台，经 HTTP/SSE、SQLite、调度器、本机执行器，跟到 Claude Code、Codex、agy 的日志与 relay；也检查了 Goal、委派、终端交接、项目与 worktree、附件、技能、账号和日志保留。下文行号均指基线。**夹具实测**指临时文件、数据库或模拟桌面得到的结果；其余列出可定位的代码路径和成立条件。没有使用真实账号或对生产进程做内存采样。

## P1：先保护编辑、共享工作区和委派回执

| 编号 | 触发与后果 | 依据与修复 |
|---|---|---|
| 01　切换会话丢未保存的文件编辑 | 手动保存模式下，编辑后点新建或切到另一会话，工作台直接重置。自动保存已开启但 800 ms 定时器尚未触发时也走这条路径。**DOM 实测：**1 个脏标签变成 0；无确认框、0 次写请求，模拟磁盘仍是旧内容。 | [选择会话](../../desktop/src/ui/cockpit.ts#L2166)直接调用 [resetWorkbench](../../desktop/src/ui/cockpit.ts#L6671)，清掉定时器、编辑器和标签状态；[关闭工作台](../../desktop/src/ui/cockpit.ts#L7082)才检查脏文件。把所有离开工作区的入口接到同一个保存／放弃／取消流程；“保存”失败不得导航。 |
| 02　停机失败也会释放可写子任务的互斥 | 停止子进程时，核心可能无法确认 PID 身份或确认退出。运行时吞掉异常，仍把子任务记为停止；上层接着标为 cancelled，允许下一项共享工作区操作。**故障注入：**可写子任务的 `ensureStopped` 抛错后，委派仍为 cancelled，活跃计数为 0。是否真的留下进程取决于停机失败原因。 | [停止桥接](../../src/task-center/delegation-runtime.ts#L154)、[取消并唤醒](../../src/task-center/delegation-coordinator.ts#L678)、[父操作放行条件](../../src/task-center/http.ts#L560)。停机未确认时保留占用，显式报告“停止未确认”；归档、删除、改派不得把它当作已退出。 |
| 03　核心重启可漏掉子任务回传 | 数据库先提交“已送达”，随后才向父会话送消息。如果在中间退出，重启只扫描活跃或未送达记录。**断点状态实测：**复用已提交的 SQLite 状态重建协调器，`deliveredToParent=true`，父回调 0 次。现有异常回滚覆盖不了进程退出。 | [提交送达位](../../src/task-center/store.ts#L5433)、[构造消息和唤醒](../../src/task-center/delegation-coordinator.ts#L648)、[启动对账](../../src/task-center/delegation-coordinator.ts#L1025)。将回传批次持久化为待投递任务，父 inbox 用同一批次键去重，拿到可恢复的接收回执后才置“已送达”。仅交换两个操作的顺序会把漏发变成重发。 |

### 交接入口：菜单被裁剪（P1，已修复）

在基线版本中，点击「Codex 在做 │ ⇄ 交接」后，原生 details 已展开；但外层容器的 `overflow: hidden` 把向上弹出的菜单裁掉。修复后[只有按钮里的长名称会截断](../../desktop/src/cockpit.css#L1003)，[菜单在打开和窗口缩放时按对话区的可用空间限高、限宽](../../desktop/src/ui/cockpit.ts#L6393)，放不下的选项可滚动选择。交接请求和发送流程未改。

用真实组件与模拟会话，在 Chromium 的 1100、600 px 窗宽和桌面最小尺寸 380 × 480 下，均可用鼠标选择 Claude，看到「交给 Claude 接着做」，并用 Esc 取消。另在 macOS 原生 WKWebView 核对了常规和最小窗口的菜单项命中与选择。[回归测试](../../tests/desktop-cockpit-switch-dom.test.mjs#L81)覆盖裁剪样式和菜单开着时缩放窗口。

## P1：长期开着会持续付出的成本

| 编号 | 触发与后果 | 依据与修复 |
|---|---|---|
| 04　已归档父会话继续轮询 File-Box | 每个开启协作的父阶段一个 40 ms 定时器，空目录也会同步扫描。归档、休眠、退出当前 attempt 的生产路径没有接到已有的 detach；更换同一阶段的 attempt 或关闭协调器才会停掉旧监听。**实测：**同一个归档父阶段仍在 attached 表中，410 ms 内又触发 10 次；每多留一个，名义上多约 25 次扫描/秒。`unref` 只允许进程自然退出。 | [挂载和卸载](../../src/task-center/delegation-coordinator.ts#L173)、[目录轮询](../../src/task-center/delegation-ipc.ts#L151)、[执行结束](../../src/task-center/local-executor.ts#L3542)、[归档](../../src/task-center/http.ts#L2027)。按 stage + attempt 管理监听所有权，结束/归档时撤销，重连时重新绑定，避免旧 attempt 的清理误停新监听。 |
| 05　清掉会话视图并不会释放回放正文 | `sessionCache` 最多 100 项，但另一个按 attempt 分组的 `attemptReplayCache` 持有解析器、轮次、完整工具输出和 inbox 条目，没有总量预算。验收、归档未释放它；删除会话才定向删除。**实测：**20 个合成会话各含 256 Ki 字符工具输出，经过归档停止路径后，视图缓存为 0，回放缓存仍有 20 项，轮次仍可达 **5,242,880 个输出字符**。这是保活内容量，不是 RSS。 | [写缓存](../../src/task-center/local-executor.ts#L1797)、[验收](../../src/task-center/local-executor.ts#L5751)、[归档](../../src/task-center/local-executor.ts#L7403)、[删除](../../src/task-center/local-executor.ts#L7584)。对历史回放同时设置条数和字节预算；保留磁盘历史按需重建。活动 Codex 解析器另被[后台进程检测](../../src/task-center/local-executor.ts#L1353)使用，不宜无差别清空。 |
| 06　桌面即使不翻页，也会积存旧轮正文 | 首页对每个返回会话合并历史；10 轮摘要向前移动时，被挤出的轮次进入独立的 `loadedOlderRounds`，只要会话/attempt 仍在列表就不淘汰。之后每轮刷新又将它们并回；用嵌套 `findIndex` 去重，合并最坏为 O(R²)。**实测：**对一个从未选中的会话连续输入覆盖第 1～100 轮的十轮滑窗，最后传入 10 轮、合并产出 100 轮、旧页 Map 留 90 轮。20 项会话 LRU 管不到这个 Map。 | [历史合并](../../desktop/src/ui/cockpit.ts#L1972)、[对每个会话应用和清理](../../desktop/src/ui/cockpit.ts#L2292)。未选中会话只留摘要；已选会话仅缓存显式加载、仍需要的页，按字节淘汰；按轮号线性合并，让服务端新版本覆盖旧值。 |
| 07　只看首页也会同步重读增长中的整份用量日志 | 配置了引擎账号和扫描器时，首页与账号页都会收集用量。每次枚举历史 attempt、读 local.json、检查 inbox；日志变化则全读、全解析，压缩日志还会同步解压。**实测：**一个 8,420,352 字节的 Claude 日志，未变时命中缓存、重读正文 0 字节；追加 63 字节后，同一调用重读 **8,420,415 字节**。旧日志因保留期而消失时，“累计”也会减少：模拟原始日志不再可用后，账号总数从 2 tokens 变 0。 | [首页入口](../../src/task-center/http.ts#L969)、[目录枚举](../../src/task-center/account-usage.ts#L706)、[缓存失效后重读](../../src/task-center/account-usage.ts#L795)、[日志到期删除](../../src/task-center/retention.ts#L340)、[界面显示“累计”](../../desktop/src/ui/engines-accounts.ts#L301)。按 attempt 的持久化读取位置增量结算，累计值独立于日志保留期，首页只读汇总。 |
| 08　首页“最近 10 轮”不限制会话总量或服务端构建量 | 首页取所有可见项目的全部未删除顶级会话，包含归档项。逐会话查阶段、构建完整会话视图，再切最后 10 轮、查介入记录；不止当前选中项。冷启动或视图失效时要回放历史，命中缓存仍有遍历、签名与查询。默认会话流正常时每 15 秒对账；未建立会话流时为 1.5 秒，另外还有事件触发。历史越多，新开空白页也越贵。 | [列表 SQL](../../src/task-center/store.ts#L1762)、[先构建再切片](../../src/task-center/http.ts#L991)、[介入查询](../../src/task-center/http.ts#L107)、[刷新周期](../../desktop/src/ui/cockpit.ts#L1948)。侧栏改用轻量摘要查询，归档列表单独分页；最近正文、工具详情、协作详情只为被打开的会话取。兼容已有历史分页接口。 |

## P2：仍应修的性能与功能遗漏

**会话与实时流**

- **慢订阅方没有背压。** [全局 SSE](../../src/task-center/http.ts#L397) 分批查库，但忽略 `res.write()` 的返回值并连续写完所有批次；[会话 SSE](../../src/task-center/http.ts#L1130) 也一样。客户端连接还在但消费速度持续落后时，积压在核心的响应缓冲区；50 ms 合并不是字节上限。全局流遇背压应等待 drain 后按游标继续；会话流可合并到最新状态，必要时断开后以快照重连。
- **增量帧仍携带全部协作历史。** [构建协作状态](../../src/task-center/delegation-coordinator.ts#L1059) 会读取父会话全部委派；[流指纹与帧](../../src/task-center/http.ts#L1143) 对整个 collaboration 序列化，并在普通文本 patch 中再次带上它；[桌面日志键](../../desktop/src/ui/cockpit.ts#L4642) 又遍历所有子结论。单链配额不限制一生有多少条链。[全局事件与兜底检查](../../src/task-center/http.ts#L1262)还会让无关会话触发检查。按父阶段订阅，对协作状态使用独立修订号，变化才发；旧委派正文按需取。
- **接回长日志会一次性分配整段；空闲跟随仍扫描 inbox。** [follow 从偏移 0 开始](../../src/task-center/local-executor.ts#L2734)，[按文件未读长度分配 Buffer 并同步读取](../../src/task-center/local-executor.ts#L2910)；重启接回时这段可能是整份日志。运行中即便没有新输入，也按 [50/100 ms 跟随周期](../../src/task-center/local-executor.ts#L3540)调用[遍历所有 inbox 文件名的计数](../../src/task-center/live-input.ts#L467)。以固定大小的块恢复并让出事件循环；输入变化用单调版本或增量通知，保留低频兜底。
- **请求指标重复解析，agy 流更新重复扫历史。** [指标文件变化时全读](../../src/task-center/local-executor.ts#L3809)，[每轮再过滤整份指标](../../src/task-center/local-executor.ts#L4069)；N 轮、R 条记录的一次重建最坏要做 O(NR) 筛选。另一路 [agy 的 nextUnstartedSeq](../../src/task-center/agy-live.ts#L1104) 每次重建序号数组并从头找未完成项，[普通更新也会调用](../../src/task-center/agy-live.ts#L1283)。分别维护 JSONL 偏移和轮次索引、待处理 prompt 游标。
- **快照账本和日志轮转缺少分段。** [relay 每轮快照](../../docker/worker/local-snapshots.cjs#L94)存当轮和累计文件列表，并[重写整个 JSON 账本](../../docker/worker/local-snapshots.cjs#L26)；核心重建视图时[再读这个账本](../../src/task-center/local-executor.ts#L3984)。同一大批改动跨多轮存在，累计列表会重复保存。另有[到期压缩](../../src/task-center/retention.ts#L340)在核心整份读入并同步 gzip，处理大日志时阻塞同进程 HTTP/SSE。分别按轮存增量、按需从 tree 取累计 diff；压缩改为流式写临时文件，成功后再替换。
- **第 101 次尝试会把更早的轮次静默排除。** [sessionChain](../../src/task-center/local-executor.ts#L4559) 同时有环检测和固定 100 项截断，返回值不标截断。**实测：**只有第一次尝试有一轮内容，尝试数 100 时能看到 1 轮，101 时变为 0，原日志仍在。为续接历史建立可分页索引；仍需安全截断时返回可继续的游标，不要把部分历史当全部。
- **同长度的正文替换可能不更新 DOM。** [日志签名](../../desktop/src/ui/cockpit.ts#L356)只看长度和首尾各 128 字符；没有其他状态变化时，[签名相等会跳过 DOM 更新](../../desktop/src/ui/cockpit.ts#L4655)。**实测：**仅把长输出中间一个字符从 x 改成 y，签名完全相同。用服务端修订号或变更步骤 ID 失效，不必每帧扫描全文。

**工作区与资源**

- **共享工作区快照不能证明“是这个只读子任务改的”。** [结束核验](../../src/task-center/delegation-coordinator.ts#L557)把两次 tree 之差全部归给该子任务。两个只读子任务重叠、或父会话/用户在期间编辑时会误归因；[取树或 diff 失败](../../src/task-center/local-executor.ts#L755)又会退成无树/空列表，被记作 0 个改动。明确区分“快照相同”“共享区在此期间发生变化”“无法核验”；不能归因时勿提示用户还原他人的修改。
- **项目／引擎的并发上限不约束子进程总数。** [调度器](../../src/task-center/scheduler.ts#L531)对委派子任务跳过项目、Agent 并发限制；[本机派发](../../src/task-center/scheduler.ts#L491)在共享 CLI 槽检查前返回。每个父会话的并发限制有效，但多父并行时没有相应的全机子任务预算。给子任务单设全机额度并排队，保留至少一个子任务可推进，避免直接复用父槽造成父等子死锁。
- **文件树的返回上限不是扫描上限。** [单层目录](../../src/task-center/session-files.ts#L171)先枚举、取大小、排序再取前 1,000 项；[递归树](../../src/task-center/session-files.ts#L719)也先整层读入排序再检查剩余额度。一个巨大平铺目录就能让小页请求同步阻塞核心。使用分批迭代和扫描预算，并明确返回截断状态。
- **技能发现全读正文；附件上传顺便扫描全部存量。** [技能发现](../../src/task-center/session-skills.ts#L605)在列目录时就同步读完整 SKILL.md，[命令发现](../../src/task-center/session-skills.ts#L644)同理；预览的大小限制不起作用。[附件保存](../../src/task-center/attachments.ts#L113)每次调用 [prune](../../src/task-center/attachments.ts#L202)，对保留区逐目录 stat。技能发现只读有上限的元数据，把附件过期清理移到有预算的周期任务。
- **图片跨会话保留，弹层还存在乱序覆盖。** [历史附件预览](../../desktop/src/ui/cockpit.ts#L10949)按 ID 保存 Promise 和 Blob URL，直到 [Cockpit.stop](../../desktop/src/ui/cockpit.ts#L1709) 才撤销，浏览过的图片字节会跨会话驻留。[弹层回调](../../desktop/src/ui/cockpit.ts#L10977)查找的又是“当前”图片元素；关闭 A、打开 B 后，A 的慢响应可能覆盖 B。按容量淘汰并撤销 URL；异步结果绑定原元素和预览请求。

**状态与控制**

- **Goal 的能力会跨引擎串用。** 切换不启动旧目标，但[会话视图按尝试继承最后一个 goal](../../src/task-center/local-executor.ts#L3953)。**合成切换记录实测：**Codex 有暂停目标，后续 Claude attempt 无目标，最新视图仍给出 `goal.engine=codex`、`canPauseResume=true`；[目标栏](../../desktop/src/ui/goal-bar.ts#L85)据此给出新引擎不支持的操作。另外，可恢复的中断阶段可以显示“暂停”，而[暂停接口](../../src/task-center/http.ts#L3098)只操作在线阶段。历史目标只进交接摘要，操作能力由当前 attempt 和可执行状态决定。
- **关闭协作的普通会话也创建协作链。** [用户输入路由](../../src/task-center/http.ts#L2863)没有检查协作是否启用，且在确认输入发送成功前就 [beginUserChain](../../src/task-center/delegation-coordinator.ts#L206)。普通追加消息也会插入链记录，并为每个顶级会话在内存 Map 保留一个当前链 ID；发送失败仍留下记录。只在协作有效、输入已受理时建链，结束时释放内存项；首次需要协作时可惰性创建。
- **账号登录与刷新可能显示过期状态。** [登录轮询](../../desktop/src/ui/engines-accounts-controller.ts#L706)每 800 ms 发一次，不等上一请求结束；同一 loginId 的迟到 waiting 响应可覆盖 succeeded，此时轮询已停。一次网络异常也会直接停止轮询。[引擎列表刷新](../../desktop/src/ui/engines-accounts-controller.ts#L86)同样缺少请求顺序保护。用单飞轮询、终态单向转换和刷新序号，暂时性错误提供可恢复状态。

两个小遗漏：单个会话的[长任务提醒选项约定 0 为关闭](../../src/task-center/delegation.ts#L72)，[巡检](../../src/task-center/delegation-coordinator.ts#L1009)却在 0 时回落到全局分钟数；[桌面深链接解析](../../desktop/src/deep-link.ts#L21)未捕获路径解码异常，一个错误编码的链接会阻断同批后续有效链接。

## 验证结果与修复验收

- **现有回归：149 个不同用例，147 个通过，2 个失败。** 覆盖回放与增量输出、账号用量、委派、Goal 解析、桌面 DOM 和工作台文件等。一个本机 HTTP 用例首次被沙箱禁止监听，获准在临时环境重跑后通过。核心和桌面 TypeScript 检查均通过。
- **两处失败不等于内存问题。** [刷新串行化测试](../../tests/desktop-cockpit-refresh.test.mjs#L8)绕过构造器，缺少刷新代码所依赖的 Map，未能验证新建后的快照；[账号页样式测试](../../tests/cockpit-account-usage-and-redesign.test.mjs#L566)从账号 CSS 注释一直扫描到文件末尾，实际命中无关的 [composer 弹层 6px](../../desktop/src/cockpit.css#L2741)。前者应恢复有效夹具，后者应限定选择器范围。
- **保留已经有效的设计。** 普通步骤文本已有 SSE 增量传输；桌面复用完成轮的 DOM；Markdown、inbox 项目等已有缓存预算。没有证据支持“每帧都重绘全部历史”或“所有工具输出都经网络全量重发”。应修的是上面确认的旧引用、全量查询和各自的失效条件。
- **优先验收四件事：**（1）有脏编辑时，侧栏、新建、快捷键都不能静默丢内容；（2）停止未确认不解除写互斥，回传在认领/投递两个边界重启均不漏不重；（3）归档一批带大输出的会话后，旧 watcher 停止、回放字节回到预算内，单独打开归档记录仍可回放；（4）追加少量输出后，账号汇总只读增量，未选会话的旧页不随轮数增长。真实 Tauri 窗口的长时 RSS、暂停/唤醒后的系统资源回落，本次未实测。
