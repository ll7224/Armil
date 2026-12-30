/** 启动时读取的局部回退开关。只控制派生视图/调度，不改变鉴权、审批、幂等或 SQLite。 */
export function performanceEnabled(part: 'replay' | 'collaboration' | 'sidebar' | 'startup' | 'progress'): boolean {
  const disabled = process.env.ARMIL_PERF_DISABLE?.split(',').map(key => key.trim());
  return !disabled?.includes('all') && !disabled?.includes(part);
}
