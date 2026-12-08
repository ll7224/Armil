# 阶段 1 方案定稿（开源国际化版）：Armil 品牌、四级心榫图标与 Focus Stack（B 方案重构）

> 根据你的反馈：**移动端后续会开源，避免过度中国化导致国际开发者看不懂**，基于原 B 方案重构为完全国际化的 **Focus Stack（专注叠层）**，全面围绕**「用手机远程指挥家里 Mac 干活」**的真实工程闭环（实时对话、查看与切换模型/思考强度/Agent 交接、权限与目标控制、审批/提问/验收分流、代码 Diff 与派发新任务），并严格对齐本仓库 Core 现有契约与阶段 2 前置改动边界。
>
> - 可交互原型展台（单机交互 + 实时 Mac API 镜像 + 四屏总览）：[index.html](../../prototypes/mobile-phase1/index.html)
> - 四级几何心榫矢量源图：`docs/prototypes/mobile-phase1/icons/`

---

## 一、面向开源的去中国化原则与设计取舍

1. **保留原 B 方案核心空间结构**：
   - **Focus Stack（一件事一卡的 Z 轴叠层）**：一次聚焦一件待处理事项，底部叠边动态反映剩余数量；覆盖待批准命令、待回答提问、待验收与已中断会话（「等你回复」可在阶段 2 按需接入）。
   - **Foldable Turn Creases（可折叠历史轮次）**：长会话历史轮折叠为单行，展开可读过程与工具摘要，最新轮与统一时间线消息/回执留在阅读区。
   - **Center-Origin Slide-to-Confirm Rail（归中双向确认滑轨）**：从中央滑到底才触发、半途松手回弹；滑块采用水平双向箭头图标，键盘无障碍按「滑轨类型 + 会话」隔离并需 2 秒内双按确认（超时自动解除）。
2. **彻底移除古风/中式与区域化隐喻**：
   - 去掉 `奏折`、`案头`、`朱批`、`授印`、`附片` 及红篆印，中英文均使用国际开发者通用术语（`Queue`、`Chat`、`Model & Agent`、`Effort`、`Diff`、`Approve / Deny`、`Accept / Follow up`、`Interrupt`）。
   - 推送通道抽象为国际通用的 **Push Relay（APNs / ntfy / Bark）**，账号线路使用 `Primary / API Key` 等通用表述。
3. **品牌名与图标**：
   - 英文名首推 **`Armil`**（`/ˈɑːr.mɪl/`，拉丁 *armilla* 精密浑仪枢环，GitHub / App Store / npm 三平台无同名，商标与域名未查）；备选 **`Pintle`**。
   - 四级几何心榫图标（Keystone Joint）在视觉上呈现建筑工程几何，Ⅲ 级拆分为 `back / key / front` 三层，适配 Apple Liquid Glass 与落榫微动效。

---

## 二、远程指挥家机干活：核心工作流与 Core 契约对齐

| 核心模块 | 移动端交互与安全约束 | Core 接口现状与阶段 2 前置项 |
| --- | --- | --- |
| **⓪ 首屏冷启动与首次配对** | **iOS 像素级无缝衔接**：静态 `UILaunchScreen` 将心榫图标锁定在屏幕几何正中（`centerX / centerY`，不因顶部横幅或安全区偏移）→ SwiftUI 原位像素对齐接管并播放 420ms **落榫锁合动效**（尊重 `Reduce Motion` 置 0ms），同时执行两步冷启动握手：① `GET /api/v1/health` 测网络连通与延迟；② 携钥匙串令牌请求 `GET /api/v1/cockpit?history=summary`（或阶段 2 `/api/v1/auth/whoami`）核验令牌有效性；`200` 自动进入 Focus Stack 队列，`401` 清除钥匙串并直转重新配对，离线则留守启动页提供「重试连接 / 查看离线缓存」。未配对直入单屏「首次配对」（零标语、零营销轮播：Tailscale / Mac Core / Keychain 3 行就绪提示 +「扫描 Mac 二维码」与「手动输入地址与配对码」回退；手动路径严格校验纯 `https://` 或本机 `origin` 并使用 2 分钟一次性配对码换取独立设备令牌，绝不粘贴主机管理员令牌，配对码密码遮蔽且不写 DOM/日志） | 复用 `GET /api/v1/health`（无鉴权，仅判连通）+ `GET /api/v1/cockpit?history=summary`（鉴权核验令牌）；扫码与手动配对均统一走阶段 2 新增的 `POST /api/v1/auth/pair`（2 分钟一次性配对码换取可单独吊销的独立设备令牌） |
| **① 实时对话与多行输入** | 历史轮单行折叠，最新轮 + 统一时间线（用户消息 / Agent 回复 / 系统回执按序混排、自动滚底、长串安全折行）；底部多行输入框与「发送」按钮永远独立，**绝不与「打断」共用键位**；仅运行中暴露独立「打断」按钮且二次确认；已验收会话关闭输入为只读 | 复用现有 `POST /api/v1/stages/:id/input?attempt=N`、`/command?attempt=N`、`/interrupt?attempt=N`、`/api/v1/attachments` |
| **② 模型 / 思考强度 / Agent 交接** | 对话顶部胶囊直达底部抽屉（`role="dialog"`、`Esc` 关闭、背景 `inert`）：按模型动态展示支持的思考强度（切模时按 `adaptEffortForModel` 自动就近适配），支持 **Agent 交接**（`local-claude / local-codex / local-agy`）——严格遵循 `local-executor.ts` 门禁（待审批、活跃目标、已验收时拒绝交接；运行中排队至本轮结束并支持取消；沿用原权限模式） | 复用现有 `POST /stages/:id/model?attempt=N`、`/effort?attempt=N`、`/switch?attempt=N`（及 `DELETE /switch`） |
| **③ 会话控制（权限 / 账号 / Goal / 复核）** | 权限模式严格对齐 `permission.ts:7` 三档：**`default` / `auto`（默认） / `bypassPermissions`**（手机端开启 `bypassPermissions` 强制二次确认）；目标模式按会话独立计时、开启必填 `objective`、`agy` 运行中清除需二次确认 | 复用现有 `POST /permission-mode?attempt=N`、`/switch-account`、`POST/DELETE /goal?attempt=N`、`PATCH /collaboration` |
| **④ 待办叠层与结构化提问** | 队列覆盖待批准命令、结构化提问、待验收与已中断会话；**工具审批**用双向滑轨（左滑可附拒绝原因，拒绝后保持运行）；**结构化提问**采用中性卡片（非红警告色），在队列与对话内均可作答，支持多题步进、单选、自定义回答优先与跳过；发送普通聊天消息不会清除待答提问 | 复用现有 `POST /stages/:id/approvals/:requestId?attempt=N`（支持 `message` 与 `answers`）；**产品规则说明**：移动端仅放行本机 CLI **工具审批与提问**，工厂门禁审批（`desktop/PRODUCT.md:97`）仍保留桌面端，待后续如放开再同步更新 `PRODUCT.md` |
| **⑤ 纵向 Diff 与 Worktree 验收** | 严格遵循 `local-executor.ts:4551` 的 `canAccept` 规则：存在待审批、待答提问、运行中、已中断或活跃目标时禁止验收；`Local` 会话不显示 `HEAD..worktree` 或「应用回本地」；`Worktree` 会话「应用回本地」仅在非运行态可用、需二次确认且单次生效 | 复用现有 `GET /stages/:id/diffs?attempt=N`、`POST /accept?attempt=N`、`POST /worktree/apply` |
| **⑥ 新建任务与异常态** | 按本地项目 + Agent（默认 `Local` 工作区、`auto` 权限，列出该 Agent 全部模型）派发；如实呈现 **Mac 离线/休眠重连** 与 **409 冲突（已在桌面端处理）** 横幅与恢复入口 | 复用现有 `POST /api/v1/work-items` |
| **⑦ 家机状态、配对与推送** | **Mac 出码、手机扫码**（2 分钟一次性配对码入 iOS Keychain）；展示 AC 供电与 `caffeinate -i -s` 状态、Push Relay（APNs / ntfy / Bark）隐私脱敏开关（开启全文预览需二次确认）及免费自签 7 天到期条 | **阶段 2 Core 新增前置项**：① 将 `auth.ts` 单管理员令牌升级为**多设备独立签发与吊销**（避免手机配对踢掉桌面端）；② 扩展 `http.ts` 审计来源以记录 `mobile:<device>`；③ 新增家机保活与通用推送中继接口 |

---

## 三、视觉规范说明（对齐 `desktop/DESIGN.md` + 移动端扩展）

- **继承自 `desktop/DESIGN.md`**：18 / 16 / 14px 三级 `Geist` / `Geist Mono` 字阶、4px 栅格、8–40px 圆角、零渐变、零内容投影、单层表面（去嵌套边框与列表分割线）、次要字色 `#6A6A6A / #A1A1A6`、暗色强调浅底 `0.12`、遮罩 `0.24 / 0.52`、主按钮 `12px 24px`、Reicon `18/1.5/24`。
- **移动端复用与扩展**：复用桌面端已有打断红 `--stop`（`#C9362C / #FF7866`，用于打断与命令审批警告，所有文本对比度 ≥ 4.7:1）；Diff 行采用强调青/中性灰极简双态（阶段 2 可按用户偏好决定是否与桌面绿/红对齐）；全量触控热区 ≥ `44×44pt`，底部统一预留 `36px` Home Indicator 安全区。

---

## 四、已确认并切分落盘的三端执行 Spec

阶段 1 方案已确认，现已按仓库与职责切分为 3 份独立执行 Spec：
1. **Core 后端与协议契约（本仓库）**：[2026-12-08-mobile-companion-core-api-design.md](./2026-12-08-mobile-companion-core-api-design.md)（`M-CORE-01` ~ `M-CORE-05`）
2. **桌面端配对、家机控制与品牌统一（本仓库）**：[2026-12-08-desktop-mobile-pairing-design.md](./2026-12-08-desktop-mobile-pairing-design.md)（`M-DESK-01` ~ `M-DESK-05`，含更名为纯 `Armil` 与替换为心榫图标）
3. **Armil 独立开源 iOS 仓库（`/Users/Apple/code/armil`）**：`docs/SPEC.md`（`M-IOS-01` ~ `M-IOS-07`）、`DESIGN.md`、`docs/PROTOCOL.md`、`assets/icons/`
