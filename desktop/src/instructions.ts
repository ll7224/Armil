/**
 * 运行中追加的要求（PC-02）：状态的说法、详情里的摘要与追加表单的草稿。
 * 「已收到」「正在暂停」「已载入」「已核验」都按核心记录的状态显示，不由界面推断。
 * 纯函数，不依赖界面，便于测试。
 */
import type { WorkItem, WorkItemInstruction } from './types.js';

/** 状态的短标签 */
export const INSTRUCTION_STATUS_LABELS: Record<WorkItemInstruction['status'], string> = {
  pausing: '正在暂停旧执行',
  awaiting_approval: '等你批准',
  applied: '等新尝试开始',
  loaded: '已载入',
  verified: '已核验',
  rejected: '已拒绝',
  superseded: '不再生效',
};

export const INSTRUCTION_MODE_LABELS: Record<WorkItemInstruction['mode'], string> = {
  constraint: '补充约束',
  replan: '改变方案',
};

/** 状态在界面上的色调：需要人处理的用 attention，已生效的用 success */
export function instructionTone(instruction: WorkItemInstruction): 'attention' | 'success' | 'quiet' | 'failure' {
  if (instruction.status === 'awaiting_approval' || (instruction.status === 'pausing' && instruction.exitError)) return 'attention';
  if (instruction.status === 'loaded' || instruction.status === 'verified') return 'success';
  if (instruction.status === 'rejected' || instruction.status === 'superseded') return 'failure';
  return 'quiet';
}

/**
 * 一条要求当前的进展说明：只陈述记录了什么，「已载入」不等于已完成。
 * @param workItemId 正在查看的任务；要求转给修正任务时据此说明去向
 */
export function instructionProgress(instruction: WorkItemInstruction, workItemId: string): string {
  const progress = statusProgress(instruction, workItemId);
  // 远端尝试的停止回执：未提交的文件在那台机器上，不是核心副本
  return instruction.exitLocation && instruction.status !== 'pausing' ? `${progress}\n${instruction.exitLocation}。` : progress;
}

function statusProgress(instruction: WorkItemInstruction, workItemId: string): string {
  switch (instruction.status) {
    case 'pausing':
      return instruction.exitError
        ? `没能确认旧执行已退出：${instruction.exitError}。任务保持暂停，核心会自动再试。`
        : '已挡住旧方向，正在中止旧执行并确认它已退出；确认前不会开始新的尝试。';
    case 'awaiting_approval':
      return instruction.targetWorkItemId === workItemId
        ? '旧执行已停止。改变方案需要你批准后才会载入；拒绝则按原要求继续。'
        : '原任务已合并或完成，修正任务暂停中，批准后才会执行；拒绝则不执行修正任务。';
    case 'applied':
      return instruction.targetWorkItemId === workItemId
        ? `已分配第 ${instruction.inputRevision} 版输入，等新的尝试开始。`
        : '原任务已合并或完成，不倒退；要求转为新的修正任务。';
    case 'loaded':
      return `第 ${instruction.loadedAttempt ?? '?'} 次尝试已带着这一版要求开始执行，尚未完成。`;
    case 'verified':
      return `按新要求执行后通过：${instruction.verifiedNote ?? ''}`;
    case 'rejected':
      return `你拒绝了改变方案${instruction.decisionNote ? `：${instruction.decisionNote}` : ''}，任务按原要求继续。`;
    case 'superseded':
      return '任务在要求生效前被停止，这条要求不再生效。';
  }
}

/** 任务暂停中的一句话提示（详情页头与任务卡共用） */
export function pausedNote(item: Pick<WorkItem, 'pausedByInstruction'>, instructions: WorkItemInstruction[] = []): string | undefined {
  if (!item.pausedByInstruction) return undefined;
  if (instructions.some(i => i.status === 'awaiting_approval')) return '暂停中：改变方案等你批准';
  if (instructions.some(i => i.status === 'pausing' && i.exitError)) return '暂停中：旧执行尚未确认退出';
  return '暂停中：正在应用追加的要求';
}

/** 追加要求的草稿：幂等键随草稿保存，网络重试沿用同一个键，发送成功后才换新 */
export interface InstructionDraft {
  body: string;
  mode: WorkItemInstruction['mode'];
  clientKey: string;
}

export function newInstructionDraft(randomId: () => string = () => crypto.randomUUID()): InstructionDraft {
  return { body: '', mode: 'constraint', clientKey: randomId() };
}

/** 能否追加要求：已停止的任务不能；修正任务等待来源要求审批期间也不能（核心会拒绝） */
export function canInstruct(item: Pick<WorkItem, 'stoppedAt' | 'pausedByInstruction'>, instructions: WorkItemInstruction[] = []): boolean {
  if (item.stoppedAt) return false;
  if (item.pausedByInstruction && !instructions.some(i => i.id === item.pausedByInstruction)) return false;
  return true;
}
