/**
 * 协作子任务下发任务单与精简结果回传构造器（CD-02 / Q10）。
 *
 * 纯函数设计：
 * - 父 → 子默认下发干净任务单（不灌入父会话全量对话，避免确认偏误），显式 `--include-context` 时附带分层摘要；
 * - `--continue` 复检仅附上次结束后至今的增量改动；
 * - 子 → 父汇总本批所有已终态子任务结论（上限 8,000 字/条，超长截断并附完整日志路径指针）、write 改动 stat 与 readonly 越权告警。
 */
import type { BriefingFile } from './handoff-briefing.js';
import type { DelegationMode, DelegationRecord, SessionCollaborationPolicy } from './delegation.js';

export const DELEGATION_CALLBACK_CONCLUSION_MAX_CHARS = 8_000;
const CHANGE_FILES_PREVIEW_LIMIT = 40;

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
    `- 工作区目录：\`${input.worktree}\`（与主会话共享，可直接查看最新未提交改动）。`,
    input.mode === 'readonly'
      ? '- **只读硬约束**：严禁修改、新建、删除或格式化任何仓库文件，严禁执行 git commit/checkout/reset 等写操作；仅进行代码审查、问题定位、只读命令检查（如 diff、单测校验、类型检查），输出清晰可执行的问题清单与修复建议。'
      : '- **可写模式**：允许直接在当前工作区修改文件，请保持改动收敛并说明修改了哪些文件与验证结果。',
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
        : d.status === 'needs_clarification' ? '提出澄清问题（如你能直接解答，可用 `yanshi-collab delegate --continue ' + d.id + '` 续接该子会话；若需用户拍板，请向用户提问）'
          : d.status === 'failed' ? `执行失败（${d.error || '未知错误'}）`
            : '已取消';
    const runTag = d.continuedFromRun > 0 ? ` · 复检 #${d.continuedFromRun}` : '';
    const modelTag = d.targetModel ? ` / ${d.targetModel}` : '';
    const lines: string[] = [
      '',
      `### 子任务 \`${d.id}\` · ${item.targetLabel}${modelTag} · ${d.mode}${runTag}`,
      `- 任务：${d.title}`,
      `- 状态：${statusText}`,
    ];
    if (d.readonlyBreachFiles && d.readonlyBreachFiles.length > 0) {
      lines.push(`- ⚠️ **只读越权告警**：该只读子任务意外改动了工作区文件：${d.readonlyBreachFiles.map(f => `\`${f}\``).join('、')}，请立即核查或还原！`);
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

/** 极简父会话协作提示（仅在开启 ⇄ 协作时注入，保持低侵入） */
export function buildParentCollaborationHint(
  policy: SessionCollaborationPolicy,
  availableAgents: ReadonlyArray<{ id: string; name: string; engine: string; model?: string }>,
): string {
  const agentList = availableAgents.length > 0
    ? availableAgents.map(a => `${a.id}(${a.engine}${a.model ? `/${a.model}` : ''})`).join(', ')
    : '请运行 yanshi-collab agents 查看';
  return [
    '【协作编排能力已开启】本会话可使用 `yanshi-collab` 命令自主委派其他本地 Agent 协作（默认只读校验、结果自动回传唤醒本会话）：',
    `- 可用目标：${agentList}（单链上限 ${policy.maxDelegationsPerChain} 次，只读同轮最多并发 ${policy.maxParallelReadonly} 个，可写严格串行）。`,
    '- 派发示例：`yanshi-collab delegate --to <agent|codex|claude|agy> --title "一句话主题" --task "具体校验要求" [--mode readonly|write] [--continue <delegationId>]`。',
    '- 调用 `yanshi-collab delegate` 成功后，若本轮不再并发派发其他子任务，请直接简要说明并结束本轮，等待底座自动把子任务结果回传给你。',
  ].join('\n');
}
