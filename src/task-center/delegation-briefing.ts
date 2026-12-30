/**
 * 协作子任务下发任务单与精简结果回传构造器（CD-02 / Q10）。
 *
 * 纯函数设计：
 * - 父 → 子默认下发干净任务单（不灌入父会话全量对话，避免确认偏误），显式 `--include-context` 时附带分层摘要；
 * - `--continue` 复检仅附上次结束后至今的增量改动；
 * - 子 → 父汇总本批所有已终态子任务结论（上限 8,000 字/条，超长截断并附完整日志路径指针）、write 改动 stat 与 readonly 越权告警。
 */
import type { BriefingFile } from './handoff-briefing.js';
import { delegationVerificationDir } from './delegation-permissions.js';
import { buildFullCycleParentHint } from './collaboration-v4.js';
import type { DelegationMode, DelegationRecord, SessionCollaborationPolicy } from './delegation.js';

export const DELEGATION_CALLBACK_CONCLUSION_MAX_CHARS = 8_000;
const CHANGE_FILES_PREVIEW_LIMIT = 40;
const childDecisions = '主会话全量放开时，授权范围内的执行细节请自行决定，不向用户询问方向。提问被跳过不代表获批，不要重复提问；确实受阻时说明证据、建议和缺少的决定，以「状态：等你回答」交回主会话。';

function verificationHint(id: string): string[] {
  const dir = delegationVerificationDir(id);
  return dir ? [`- 主会话全量放开时，验证脚本和夹具请放在本任务专用目录 \`${dir}\` 的子目录（如 \`check/\`），按需创建、跨轮复用。只清理自己创建的子目录和文件，保留专用目录本身，不要清空公共临时目录。`] : [];
}

function formatFilesList(files: readonly BriefingFile[] | undefined): string {
  if (!files || files.length === 0) return '（当前工作区相对起点无文件改动）';
  const shown = files.slice(0, CHANGE_FILES_PREVIEW_LIMIT).map(f =>
    `- \`${f.path}\` (${f.status}, +${f.additions} / -${f.deletions}${f.binary ? ', binary' : ''})`,
  );
  if (files.length > CHANGE_FILES_PREVIEW_LIMIT) {
    shown.push(`- … 另有 ${files.length - CHANGE_FILES_PREVIEW_LIMIT} 个改动文件`);
  }
  return shown.join('\n');
}

function clipText(text: string, limit: number): { value: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return { value: trimmed, truncated: false };
  return { value: `${trimmed.slice(0, limit)}\n…（结论较长，已截断）`, truncated: true };
}

export interface ChildDelegationPromptInput {
  delegationId: string;
  parentAgentLabel: string;
  mode: DelegationMode;
  title: string;
  instruction: string;
  worktree: string;
  baseRef?: string;
  changedFiles?: readonly BriefingFile[];
  focusFiles?: readonly string[];
  parentContextBriefing?: string;
}

export function buildChildDelegationPrompt(input: ChildDelegationPromptInput): string {
  const modeLabel = input.mode === 'readonly' ? '只读校验 / 审查（readonly）' : '可写执行（write）';
  const lines: string[] = [
    `你正在执行来自主会话（${input.parentAgentLabel}）的协作子任务（编号：${input.delegationId}，模式：${modeLabel}）。`,
    '',
    `## 任务主题`,
    input.title,
    '',
    `## 任务要求`,
    input.instruction,
    '',
    `## 执行边界`,
    `- 工作区目录：\`${input.worktree}\`（与主会话共享，可直接查看最新未提交改动${/\s/.test(input.worktree) ? '；路径含空格，Shell 命令优先用相对路径或双引号包裹路径' : ''}）。`,
    input.mode === 'readonly'
      ? '- **只读硬约束**：严禁修改、新建、删除或格式化任何仓库文件，严禁执行 git commit/checkout/reset 等写操作；仅进行代码审查、问题定位、只读命令检查（如 diff、单测校验、类型检查），输出清晰可执行的问题清单与修复建议。'
      : '- **可写模式**：允许直接在当前工作区修改文件，请保持改动收敛并说明修改了哪些文件与验证结果。',
    ...verificationHint(input.delegationId),
    '- **绝对安全红线（未经用户明确批准严禁触发）**：禁止执行 `git reset --hard`、`git clean`、`git checkout --` 等破坏性操作。除自建临时验证产物外，禁止删除文件或修改工作区外的路径。禁止提权、访问宿主核心数据和敏感配置、读取或外传 `.env`、私钥、凭据及敏感环境变量。全量放开时可只读查看用户目录下其他项目的非隐藏、非敏感文件。',
    `- ${childDecisions}`,
    '- 本子会话不允许再委派其他 Agent；完成任务后直接给出完整结论即可，底座会自动把结论回传给主会话。',
  ];

  if (input.focusFiles && input.focusFiles.length > 0) {
    lines.push('', '## 建议重点查看的文件', ...input.focusFiles.map(f => `- \`${f}\``));
  }

  lines.push(
    '',
    `## 当前工作区改动概览${input.baseRef ? `（相对起点 ${input.baseRef.slice(0, 8)}）` : ''}`,
    formatFilesList(input.changedFiles),
  );
  if (input.baseRef) {
    lines.push(`按需查看具体改动可执行：\`git diff ${input.baseRef.slice(0, 12)} -- <文件路径>\``);
  }

  if (input.parentContextBriefing?.trim()) {
    lines.push('', '## 主会话背景摘要（按需附带）', input.parentContextBriefing.trim());
  }

  return lines.join('\n');
}

export interface ChildContinuePromptInput {
  delegationId: string;
  runNumber: number;
  instruction: string;
  mode: DelegationMode;
  focusFiles?: readonly string[];
  incrementalFiles?: readonly BriefingFile[];
  prevTree?: string;
}

export function buildChildContinuePrompt(input: ChildContinuePromptInput): string {
  const lines: string[] = [
    `[协作复检 #${input.runNumber} · 子任务 ${input.delegationId}] 主会话已根据你上一轮的反馈推进处理，现续接本子会话请你继续核查：`,
    '',
    '## 本轮复检要求',
    input.instruction,
    ...verificationHint(input.delegationId),
    childDecisions,
  ];
  if (input.mode === 'readonly') {
    lines.push('', '（仍处于只读模式：严禁修改任何仓库文件，只输出复检结论。）');
  }
  if (input.focusFiles && input.focusFiles.length > 0) {
    lines.push('', '## 重点复检文件', ...input.focusFiles.map(f => `- \`${f}\``));
  }
  if (input.incrementalFiles && input.incrementalFiles.length > 0) {
    lines.push('', '## 自你上一轮结束后的增量文件改动', formatFilesList(input.incrementalFiles));
    if (input.prevTree) {
      lines.push(`可按需执行：\`git diff ${input.prevTree.slice(0, 12)} -- <文件路径>\``);
    }
  }
  return lines.join('\n');
}

export interface CallbackDelegationItem {
  delegation: DelegationRecord;
  targetLabel: string;
  changedFiles?: readonly BriefingFile[];
  logPath?: string;
}

export function buildParentCallbackMessage(items: readonly CallbackDelegationItem[]): string {
  const header = items.length === 1
    ? '[协作回传] 你委派的 1 个子任务已结束，请基于以下结果继续你的工作：'
    : `[协作回传] 你本轮委派的 ${items.length} 个子任务已全部结束，请汇总以下结果继续你的工作：`;
  const blocks: string[] = [header];

  for (const item of items) {
    const d = item.delegation;
    const statusText =
      d.status === 'completed' ? '已完成'
        : d.status === 'needs_clarification' && d.effectivePermissionMode === 'bypassPermissions'
          ? `提出澄清问题（由你根据目标和证据决定执行方向，必要时用 \`yanshi-collab delegate --continue ${d.id}\` 续接。不要转发普通选择题；仅超出授权或确实缺少用户决定时再询问。）`
        : d.status === 'needs_clarification' ? '提出澄清问题（如你能直接解答，可用 `yanshi-collab delegate --continue ' + d.id + '` 续接该子会话；若需用户拍板，请向用户提问）'
          : d.status === 'failed' ? `执行失败（${d.error || '未知错误'}）`
            : '已取消';
    const runTag = d.continuedFromRun > 0 ? ` · 复检 #${d.continuedFromRun}` : '';
    const call = d.execution;
    const request = call ? `请求 ${call.requestedModel === 'default' ? '引擎默认' : call.requestedModel ?? '未记录'}${call.requestedEffort ? ` · ${call.requestedEffort}` : ''}`
      : d.targetModel ? `拟用 ${d.targetModel}` : '请求未记录';
    const actual = call?.reportedModel ? `引擎报告 ${call.reportedModel}${call.reportedEffort ? ` · ${call.reportedEffort}` : ''}` : '实际未确认';
    const lines: string[] = [
      '',
      `### 子任务 \`${d.id}\` · ${item.targetLabel} · ${d.mode}${runTag}`,
      `- 任务：${d.title}`,
      `- 模型：${request} · ${actual}`,
      `- 状态：${statusText}`,
    ];
    if (d.task) {
      const t = d.task;
      lines.push(`- 第 ${t.runNo} 轮 · 第 ${t.attemptNo} 次尝试，已自动恢复 ${t.recoveries} 次。${t.lastAction ?? ''}`);
      for (const s of t.supplements ?? []) lines.push(`- 用户在子会话补充：${s.text}`);
      if (d.status === 'completed') lines.push(`- 处理后请记录依据：yanshi-collab receipt --id ${d.id} --revision ${t.revision} --run ${t.runNo} --attempt ${t.attemptNo} --decision adopted|rejected|pending --evidence "证据位置" --reason "处理决定或未决事项及负责人" --verification "验证结果"。复核未处理或未验证不可交付；改写已记录的条目时 evidence 必须与原记录逐字相同，否则会新增一条、旧条目仍卡住交付。`);
      else if (d.status === 'failed') {
        const stopHint = d.consecutiveFailures >= 2 || d.faultKind === 'quota'
          ? '该目标已连续失败或额度受限并停止自动接力，请勿重复派发同一目标，直接独立继续并在最终答复中说明未完成该项校验。'
          : '该项未完成，请说明尚缺的验证，不能计为通过。';
        lines.push(`- ${stopHint}`);
      }
    }
    if (d.readonlyBreachFiles && d.readonlyBreachFiles.length > 0) {
      const caveat = d.readonlyVerification === 'shared_dirty'
        ? '（注：共享工作区同期存在主会话或其他并发子任务活动，上述改动未必全部来自该只读子任务，请逐项核查或还原）'
        : '，请立即核查或还原！';
      lines.push(`- ⚠️ **只读越权告警**：该只读子任务期间工作区文件发生变化：${d.readonlyBreachFiles.map(f => `\`${f}\``).join('、')}${caveat}`);
    } else if (d.mode === 'readonly' && d.readonlyVerification === 'unverifiable') {
      lines.push('- ⚠️ **只读核验未完成**：缺少前后快照或 Git 对比失败，无法确认共享工作区是否被该只读子任务改动，请自行核查。');
    }
    if (d.mode === 'write' && d.changedFilesCount > 0) {
      lines.push(`- 工作区改动：共 ${d.changedFilesCount} 个文件`);
      if (item.changedFiles && item.changedFiles.length > 0) {
        lines.push(formatFilesList(item.changedFiles));
      }
    }
    if (d.conclusion?.trim()) {
      const clipped = clipText(d.conclusion, DELEGATION_CALLBACK_CONCLUSION_MAX_CHARS);
      lines.push('- 结论正文：', '', clipped.value);
      if (clipped.truncated && item.logPath) {
        lines.push('', `（完整子会话日志路径：\`${item.logPath}\`）`);
      }
    } else if (d.error) {
      lines.push(`- 失败详情：${d.error}`);
    }
    blocks.push(lines.join('\n'));
  }

  blocks.push(
    '',
    '请根据上述回传结果决定下一步：如需修复后复检，可修改代码并执行 `yanshi-collab delegate --continue <delegationId> --task "..."`；若校验全部通过且任务已完成，请向用户给出最终总结。',
  );
  return blocks.join('\n');
}

function formatReviewerFlagHints(
  reviewer: { agentId: string; model?: string; effort?: string; focus?: string },
  availableAgents: ReadonlyArray<{ id: string; name: string; engine: string; model?: string }>,
): { label: string; cmdFlags: string } {
  const matched = availableAgents.find(a => a.id === reviewer.agentId);
  const name = matched?.name ?? reviewer.agentId;
  const modelText = reviewer.model ?? matched?.model;
  const parts = [name];
  if (modelText) parts.push(modelText);
  if (reviewer.effort) parts.push(reviewer.effort);
  const flagParts = [`--to ${reviewer.agentId}`];
  if (reviewer.model) flagParts.push(`--model ${reviewer.model}`);
  if (reviewer.effort) flagParts.push(`--effort ${reviewer.effort}`);
  return {
    label: parts.join(' / '),
    cmdFlags: flagParts.join(' '),
  };
}

/** 父会话协作提示（2.0：支持「按需自主」契机协议、单轮一次性与持续每轮差异化指令、自动透出用户底盘专家配置） */
export function buildParentCollaborationHint(
  policy: SessionCollaborationPolicy,
  availableAgents: ReadonlyArray<{ id: string; name: string; engine: string; model?: string }>,
): string {
  const agentList = availableAgents.length > 0
    ? availableAgents.map(a => `${a.id}(${a.engine}${a.model ? `/${a.model}` : ''})`).join(', ')
    : '请运行 yanshi-collab agents 查看';
  const configuredReviewers = (policy.reviewers ?? [])
    .map((spec, idx) => {
      const info = formatReviewerFlagHints(spec, availableAgents);
      const roleTag = spec.focus ? `「${spec.focus}」` : idx === 0 ? '首选校验专家' : `复核位 #${idx + 1}`;
      return `${roleTag}：${info.label}（\`${info.cmdFlags}\`）`;
    });
  const lines: string[] = [
    '【协作编排能力已开启】本会话可使用 `yanshi-collab` 命令自主委派其他本地 Agent 协作（默认只读校验、结果自动回传唤醒本会话）：',
    `- 可用目标：${agentList}（单链上限 ${policy.maxDelegationsPerChain} 次，只读同轮最多并发 ${policy.maxParallelReadonly} 个，可写严格串行）。`,
  ];
  if (policy.version === 3) {
    lines.push(policy.processEnabled ? '- 过程自主：按需委派，主 Agent 负责最终验证。' : '- 过程委派已关闭，只允许指定的只读交付复核。');
    lines.push('- 说明目标、范围、结束条件与选择依据。可传 --intent、--expected。重复复检必须有新版本或 --evidence；收到结果后用 receipt 记录处理依据。');
  }
  if (configuredReviewers.length > 0 && policy.strategy === 'auto') {
    lines.push(`- 用户预设专家偏好：${configuredReviewers.join('；')}（未显式传 \`--model\`/\`--effort\` 时底座也会自动继承对应专家配置）。`);
  }

  const isTurnScoped = policy.strategyScope === 'turn';
  if (policy.strategy === 'verify') {
    const primary = policy.reviewers?.[0];
    const targetInfo = primary
      ? formatReviewerFlagHints(primary, availableAgents)
      : undefined;
    const scopeHeading = isTurnScoped ? '本轮显式指定：单引擎兜底校验（本轮完成后自动恢复默认）' : '持续锁定：单引擎兜底校验';
    const execRule = isTurnScoped
      ? `本轮由用户明确指定兜底校验。完成代码改动或方案落地并自测后，**必须**调用 \`yanshi-collab delegate ${targetInfo ? targetInfo.cmdFlags : '--to <异构目标>'} --mode readonly --title "<一句话主题>" --task "<列出核心改动、边界风险与核查重点>"\` 发起兜底校验；收到 \`[协作回传]\` 后修复阻塞缺陷并用 \`--continue <delegationId>\` 复检闭环。`
      : `完成实质代码改动、重构或重要方案落地并自测后，**必须**调用 \`yanshi-collab delegate ${targetInfo ? targetInfo.cmdFlags : '--to <异构目标>'} --mode readonly --title "<一句话主题>" --task "<列出核心改动、边界风险与核查重点>"\` 发起兜底校验并闭环；若本轮仅是极小范围的文案/注释微调、单行显而易见小修或纯问答，可直接自行完成并简述理由，无需强拉校验。`;
    lines.push(
      `- **当前协作工序：${scopeHeading}**${targetInfo ? `（指定校验专家：${targetInfo.label}）` : '（优先选择异构引擎或强模型）'}。`,
      `- **执行要求**：${execRule}`,
    );
  } else if (policy.strategy === 'dual_review') {
    const r1 = policy.reviewers?.[0];
    const r2 = policy.reviewers?.[1];
    const t1 = r1 ? formatReviewerFlagHints(r1, availableAgents) : undefined;
    const t2 = r2 ? formatReviewerFlagHints(r2, availableAgents) : undefined;
    const focus1 = r1?.focus || '边界正确性与回归风险';
    const focus2 = r2?.focus || '架构设计与可维护性';
    const scopeHeading = isTurnScoped ? '本轮显式指定：双引擎并行复核（本轮完成后自动恢复默认）' : '持续锁定：双引擎并行复核';
    lines.push(
      `- **当前协作工序：${scopeHeading}**（1 号位「${focus1}」：${t1 ? t1.label : '异构引擎 A'}；2 号位「${focus2}」：${t2 ? t2.label : '异构引擎 B'}）。`,
      `- **执行要求**：${isTurnScoped ? '本轮由用户明确指定双引擎复核。完成实现与自测后，**必须**' : '完成实质实现或重要方案并自测后，**必须**'}在同轮并发派发 2 个只读子任务：`,
      `  1) \`yanshi-collab delegate ${t1 ? t1.cmdFlags : '--to <目标A>'} --mode readonly --title "${focus1}审查" --task "重点检查${focus1}"\``,
      `  2) \`yanshi-collab delegate ${t2 ? t2.cmdFlags : '--to <目标B>'} --mode readonly --title "${focus2}审查" --task "重点检查${focus2}"\``,
      `- 两条派发命令均返回成功后再结束本轮，等待底座汇总两路结果回传唤醒你；合并修复关键问题并按需 \`--continue\` 复检${isTurnScoped ? '。' : '（若本轮仅是极小微调或纯问答，可直接闭环跳过）。'}`,
    );
  } else {
    lines.push(
      '- **当前协作模式：目标驱动的自主闭环**（完全由主模型依据事实自主决策是否拆解、是否委派、选哪个本地 Agent 及是否需要独立验证，不做机械套流程）：',
      '  - **先研判、有依据地决策**：面对非琐碎任务，先评估难易程度、改动风险与本地可用 Agent 能力（需要精确模型与历史可靠性/命中率数据时调用 `yanshi-collab agents` / `collab_agents`），并用 `yanshi-collab decide` / `collab_decide` 记录你的关键判断（`stage`: `assess`/`plan`/`delegate`/`verify`/`deliver`/`skip`、`complexity`、`decision`、`rationale`、`agentChoices`、`evidence`），让用户可在右侧实时查看你的自主决策链路。',
      '  - **按需动态分工与验证**：简单问答、文案/样式微调或明确运维指令直接独立完成（可记一条 `stage=skip` 说明依据）；涉及核心逻辑、跨模块重构、数据库/鉴权/并发高风险改动、或遇到卡点时，按各本地 Agent 所长自主委派只读审查、独立验证或分工执行。',
      '  - **透明与安全边界**：自主委派时请附带 `--reason "<选人及委派依据>"`；默认优先使用 `--mode readonly`，确需分工改代码时用 `--mode write`。轻量模式下主会话全量放开时，授权内写任务直接启动。显式预确认和安全红线始终生效。',
      '- 决策记录示例：`yanshi-collab decide --stage assess --complexity moderate --decision "独立实现后端并委派 Codex 做只读边界核验" --rationale "改动涉及状态机与 SQLite 迁移，Codex 历史复核命中率高" --evidence "src/task-center/db.ts,src/task-center/store.ts"`。',
      '- 派发示例：`yanshi-collab delegate --to <agent|codex|claude|agy> --title "一句话主题" --reason "选人及委派依据" --task "具体校验要求" [--mode readonly|write] [--model <模型>] [--effort <强度>] [--continue <delegationId>]`。',
    );
  }

  if (policy.lifecycleMode === 'full_cycle') {
    lines.push('', buildFullCycleParentHint(policy, availableAgents));
  }

  lines.push(
    '- 协作子会话跟随主会话权限。全量放开时自行决定普通执行方向，子任务受阻由你处理，不转问用户，不代替用户批准越界操作。',
    '- 调用 `yanshi-collab delegate` 成功后，若本轮不再并发派发其他子任务，请直接简要说明并结束本轮，等待底座自动把子任务结果回传给你。',
  );
  return lines.join('\n');
}

/** 轻量单轮协作策略指令（用于 verify / dual_review / full_cycle 本轮提醒，区分「仅本轮显式指定」与「持续每轮锁定」，不污染用户可见正文） */
export function buildTurnCollaborationDirective(
  policy: SessionCollaborationPolicy,
  availableAgents: ReadonlyArray<{ id: string; name: string; engine: string; model?: string }>,
): string | undefined {
  if (!policy.enabled) return undefined;
  const parts: string[] = [];
  if (policy.lifecycleMode === 'full_cycle') {
    parts.push(buildFullCycleParentHint(policy, availableAgents));
  }
  const isTurnScoped = policy.strategyScope === 'turn';
  if (policy.strategy === 'verify') {
    const primary = policy.reviewers?.[0];
    const targetInfo = primary ? formatReviewerFlagHints(primary, availableAgents) : undefined;
    if (isTurnScoped) {
      parts.push(`【本轮显式指定：兜底校验（仅本轮）】用户为本轮指定了兜底校验，完成实现或方案并自测后，请务必调用 \`yanshi-collab delegate ${targetInfo ? targetInfo.cmdFlags : '--to <异构目标>'} --mode readonly --title "..." --task "..."\` 发起只读兜底校验并等待回传闭环（本轮结束后将自动恢复默认协作状态）。`);
    } else {
      parts.push(`【持续协作工序：兜底校验】本轮如涉及实质代码修改、重要方案或核心诊断结论，完成后请调用 \`yanshi-collab delegate ${targetInfo ? targetInfo.cmdFlags : '--to <异构目标>'} --mode readonly --title "..." --task "..."\` 做只读兜底校验并等待回传（小范围显而易见微调与纯问答可直接闭环跳过）。`);
    }
  } else if (policy.strategy === 'dual_review') {
    const r1 = policy.reviewers?.[0];
    const r2 = policy.reviewers?.[1];
    const t1 = r1 ? formatReviewerFlagHints(r1, availableAgents) : undefined;
    const t2 = r2 ? formatReviewerFlagHints(r2, availableAgents) : undefined;
    const f1 = r1?.focus || '边界正确性与回归风险';
    const f2 = r2?.focus || '架构设计与可维护性';
    if (isTurnScoped) {
      parts.push(`【本轮显式指定：双引擎并行复核（仅本轮）】用户为本轮指定了双引擎并行复核，完成后请同轮并发派发 2 个只读复核：1) \`${t1 ? t1.cmdFlags : '--to <目标A>'}\`（${f1}）；2) \`${t2 ? t2.cmdFlags : '--to <目标B>'}\`（${f2}），派发完毕即停轮等汇总回传（本轮结束后将自动恢复默认协作状态）。`);
    } else {
      parts.push(`【持续协作工序：双引擎并行复核】本轮如涉及实质代码修改或重要方案，完成后请同轮并发派发 2 个只读复核：1) \`${t1 ? t1.cmdFlags : '--to <目标A>'}\`（${f1}）；2) \`${t2 ? t2.cmdFlags : '--to <目标B>'}\`（${f2}），派发完毕即停轮等汇总回传（小范围微调与纯问答可直接闭环跳过）。`);
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}
