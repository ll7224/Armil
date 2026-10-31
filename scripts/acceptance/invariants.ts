/**
 * 验收不变量：从核心数据库读出的记录里找「双重认领、重复外部操作、重复通知」的迹象。
 * 纯函数，便于用构造的数据测试；读取数据库与 GitHub 在 audit.ts 里完成。
 */

/** 一条检查结论：error 为违反不变量，warn 为需要人工核对 */
export interface Finding {
  level: 'error' | 'warn';
  message: string;
}

/** 看板事件里与认领相关的阶段快照 */
export interface ClaimEvent {
  seq: number;
  createdAt: string;
  stage: { id: string; status: string; owner?: string; attempts: number; leaseExpiresAt?: number };
}

/**
 * 认领检查：按事件顺序回放每个阶段的认领。
 * - 尝试次数倒退：error；
 * - 上一次认领还没有释放 / 结束，就以新的尝试被再次认领：如果按事件里最后已知的租约看还没过期，一定是双重认领（error）；
 *   否则是租约过期后的接管（续租不产生事件，看不出真实到期时间），给 warn 由人核对日志。
 * 同一尝试换持有者（核心重启后接回容器）是正常接续，不报。
 */
export function checkClaims(events: ClaimEvent[]): Finding[] {
  const findings: Finding[] = [];
  const last = new Map<string, ClaimEvent['stage']>();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const { stage } = event;
    const previous = last.get(stage.id);
    last.set(stage.id, stage);
    if (!previous) continue;
    if (stage.attempts < previous.attempts) {
      findings.push({ level: 'error', message: `阶段 ${stage.id} 的尝试次数从 ${previous.attempts} 倒退到 ${stage.attempts}（事件 ${event.seq}）` });
      continue;
    }
    if (stage.status !== 'claimed' || previous.status !== 'claimed' || stage.attempts === previous.attempts) continue;
    const at = Date.parse(event.createdAt);
    if (previous.leaseExpiresAt !== undefined && previous.leaseExpiresAt > at) {
      findings.push({ level: 'error', message: `阶段 ${stage.id} 第 ${previous.attempts} 次认领（${previous.owner}）租约未过期时被第 ${stage.attempts} 次认领（${stage.owner}）抢走（事件 ${event.seq}）` });
    } else {
      findings.push({ level: 'warn', message: `阶段 ${stage.id} 第 ${previous.attempts} 次认领未释放，租约过期后被第 ${stage.attempts} 次认领接管（事件 ${event.seq}）；请核对旧尝试确实已停止` });
    }
  }
  return findings;
}

/** 远端机器事件（D24）：执行尝试派给机器、收下结果或作废 */
export interface PlacementEvent {
  seq: number;
  type: string;
  payload: { workItemId: string; stageId: string; attempt: number; machineId: string; machineName?: string; action: 'assigned' | 'result' | 'voided' };
}

/**
 * 远端执行检查：按事件顺序回放每次尝试在远端机器上的经过。
 * - 同一尝试先后派给两台机器：error（双重指派）；
 * - 收下的结果不是来自被指派的机器：error；
 * - 作废后又收下结果：error（作废的尝试必须拒收上传）；
 * - 同一尝试收下多次结果：error（双重完成）。
 */
export function checkPlacements(events: PlacementEvent[]): Finding[] {
  const findings: Finding[] = [];
  const attempts = new Map<string, { assigned?: string; voided: boolean; results: number }>();
  for (const event of [...events].filter(e => e.type === 'attempt.machine').sort((a, b) => a.seq - b.seq)) {
    const { stageId, attempt, machineId, action } = event.payload;
    const key = `${stageId}#${attempt}`;
    const state = attempts.get(key) ?? { voided: false, results: 0 };
    attempts.set(key, state);
    const label = `阶段 ${stageId} 第 ${attempt} 次尝试`;
    if (action === 'assigned') {
      if (state.assigned && state.assigned !== machineId) findings.push({ level: 'error', message: `${label}先后派给 ${state.assigned} 与 ${machineId}（事件 ${event.seq}）` });
      state.assigned ??= machineId;
    } else if (action === 'voided') {
      state.voided = true;
    } else {
      state.results++;
      if (state.assigned !== machineId) findings.push({ level: 'error', message: `${label}派给 ${state.assigned ?? '（无）'}，却收下了 ${machineId} 的结果（事件 ${event.seq}）` });
      else if (state.voided) findings.push({ level: 'error', message: `${label}作废后又收下了结果（事件 ${event.seq}）` });
      else if (state.results > 1) findings.push({ level: 'error', message: `${label}收下了 ${state.results} 次结果（事件 ${event.seq}）` });
    }
  }
  return findings;
}

/** 外部操作记录 */
export interface OperationRow {
  key: string;
  workItemId: string;
  kind: 'push' | 'pull_request' | 'merge' | 'release';
  status: 'pending' | 'done';
  result?: Record<string, unknown>;
}

/**
 * 外部操作检查：
 * - 同一工作项出现多个不同 PR 编号：error（重复开 PR）；
 * - 同一工作项合并成功多次：error；
 * - 同一工作项对应多个不同的发布运行：error（重复发布）；
 * - 仍是 pending 的操作：warn（结果未确认，核心在跑时可能正常）。
 * 被后续尝试取代的记录（result.supersededBy）是中断后留下的旧记录，不算一次独立的操作。
 */
export function checkOperations(operations: OperationRow[]): Finding[] {
  const findings: Finding[] = [];
  const byItem = new Map<string, OperationRow[]>();
  for (const operation of operations) byItem.set(operation.workItemId, [...(byItem.get(operation.workItemId) ?? []), operation]);
  for (const [item, rows] of byItem) {
    const distinct = (kind: OperationRow['kind'], field: string) =>
      new Set(rows.filter(row => row.kind === kind && row.result?.[field] !== undefined).map(row => String(row.result![field])));
    const prs = distinct('pull_request', 'number');
    if (prs.size > 1) findings.push({ level: 'error', message: `工作项 ${item} 开了多个 PR：#${[...prs].join('、#')}` });
    const merges = rows.filter(row => row.kind === 'merge' && row.status === 'done' && row.result?.supersededBy === undefined);
    const mergedShas = new Set(merges.map(row => String(row.result?.mergedSha ?? row.key)));
    if (mergedShas.size > 1) findings.push({ level: 'error', message: `工作项 ${item} 合并成功 ${mergedShas.size} 次` });
    const runs = distinct('release', 'runId');
    if (runs.size > 1) findings.push({ level: 'error', message: `工作项 ${item} 对应多个发布运行：${[...runs].join('、')}` });
    for (const row of rows.filter(row => row.status === 'pending')) {
      findings.push({ level: 'warn', message: `外部操作 ${row.key}（${row.kind}）仍未确认结果` });
    }
  }
  return findings;
}

/** 通知记录 */
export interface NotificationRow {
  key: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  lastError?: string;
}

/**
 * 通知检查：业务键唯一，数据库里不会有重复登记；但发送是「至少一次」——
 * 消息已送达而核心在记录成功前崩溃，或请求超时其实已送达，重试会多发一条。
 * 因此对重试过才成功的给 warn，请在飞书群里核对；发送失败的给 warn。
 */
export function checkNotifications(rows: NotificationRow[]): Finding[] {
  const findings: Finding[] = [];
  for (const row of rows) {
    if (row.status === 'failed') findings.push({ level: 'warn', message: `通知 ${row.key} 发送失败 ${row.attempts} 次：${row.lastError ?? ''}` });
    else if (row.status === 'sent' && row.attempts > 1) findings.push({ level: 'warn', message: `通知 ${row.key} 重试 ${row.attempts - 1} 次后才成功，请在飞书里核对是否收到重复消息` });
  }
  return findings;
}
