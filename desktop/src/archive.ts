/**
 * 归档（纯函数）：已结束（完成 / 失败）的任务可以从看板收起，随时恢复；归档不改变状态与清理计时。
 * 任务列表、流转视图默认不显示已归档的任务，「已归档」区可以展开查看与恢复。
 */
import type { BoardItem } from './types.js';

/** 已结束的任务才能归档 */
export function isEnded(item: Pick<BoardItem, 'status'>): boolean {
  return item.status === 'completed' || item.status === 'failed';
}

/** 按归档拆分：active 为看板上显示的任务，archived 为收起的任务（按归档时间从新到旧） */
export function splitArchived<T extends Pick<BoardItem, 'archivedAt'>>(items: T[]): { active: T[]; archived: T[] } {
  const active: T[] = [];
  const archived: T[] = [];
  for (const item of items) (item.archivedAt ? archived : active).push(item);
  archived.sort((a, b) => b.archivedAt!.localeCompare(a.archivedAt!));
  return { active, archived };
}

/** 「全部归档」要处理的任务：某个已结束状态下、还没归档的 */
export function archivableIn<T extends Pick<BoardItem, 'status' | 'archivedAt'>>(items: T[], status: BoardItem['status']): T[] {
  return items.filter(item => item.status === status && isEnded(item) && !item.archivedAt);
}
