/**
 * PC-02（#143）运行中纠正：管理员给任务追加执行要求。
 * 先建立阻挡（控制版本 +1、暂停认领与旧结果），确认旧执行退出后才载入新的输入版本，再从合适的阶段重新开始。
 * 与受阻任务的重试 / 停止（work-item-control.ts）是两条路径，互不复用。
 */

/** constraint：补充约束，确认退出后直接载入；replan：改变方案，确认退出后等管理员批准再载入 */
export type InstructionMode = 'constraint' | 'replan';

/**
 * 指令的进展，每一步都有数据库记录支撑：
 * - pausing：已收到并建立阻挡，正在中止并确认旧执行退出（exitError 为最近一次没能确认的原因）
 * - awaiting_approval：旧执行已退出，改变方案的指令等管理员批准
 * - applied：已分配输入版本，等新尝试认领
 * - loaded：新尝试已带着这一版要求开始执行（不是已完成）
 * - verified：载入后的测试阶段通过，或任务完成
 * - rejected：改变方案被管理员拒绝；superseded：任务被停止，指令不再生效
 */
export type InstructionStatus = 'pausing' | 'awaiting_approval' | 'applied' | 'loaded' | 'verified' | 'rejected' | 'superseded';

export interface WorkItemInstruction {
  id: string;
  workItemId: string;
  clientKey: string;
  /** 管理员的原始要求 */
  body: string;
  mode: InstructionMode;
  actor: string;
  /** 本指令建立的控制版本 */
  controlVersion: number;
  /** 载入的输入版本；应用前没有 */
  inputRevision?: number;
  status: InstructionStatus;
  /** 被中止的尝试 */
  stoppedStageId?: string;
  stoppedAttempt?: number;
  /** 最近一次没能确认旧执行退出的原因；确认后清除 */
  exitError?: string;
  exitConfirmedAt?: string;
  /** 旧执行实际停在哪里（PC-04）：远端尝试的未提交文件保留在那台机器上的位置，不是核心副本 */
  exitLocation?: string;
  /** 载入本指令的工作项：通常是原任务，已合并 / 已完成的任务改为新建的修正任务 */
  targetWorkItemId: string;
  loadedStageId?: string;
  loadedAttempt?: number;
  /** 核验依据：哪个阶段的哪次尝试通过，或任务完成 */
  verifiedNote?: string;
  decidedBy?: string;
  decisionNote?: string;
  createdAt: string;
  updatedAt: string;
}

/** 追加要求的请求 */
export interface NewInstruction {
  /** 调用方的幂等键：网络重试沿用原键 */
  clientKey: string;
  /** 调用方看到的控制版本；与当前不符说明任务已被其他操作更新，返回冲突 */
  expectedControlVersion: number;
  body: string;
  mode: InstructionMode;
}

/** 仍在阻挡旧方向的指令：任务保持暂停 */
export const isOpenInstruction = (status: InstructionStatus) => status === 'pausing' || status === 'awaiting_approval';

/** 已生效、要写进后续尝试提示词的指令 */
export const isEffectiveInstruction = (status: InstructionStatus) => status === 'applied' || status === 'loaded' || status === 'verified';
