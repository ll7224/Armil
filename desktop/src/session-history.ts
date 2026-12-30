import { mergeSessionRoundsByNumber, type CockpitItem, type Session, type SessionHistoryPage, type SessionRound } from './cockpit.js';

const NEIGHBOR_BYTES = 4 * 1024 * 1024;

function estimateClientRoundBytes(round: SessionRound): number {
  let total = 256;
  if (round.conclusion) total += round.conclusion.length * 2;
  for (const input of round.inputs) total += 64 + (input.text?.length ?? 0) * 2;
  for (const step of round.steps) {
    total += 128;
    if (step.text) total += step.text.length * 2;
    if (step.output) total += step.output.length * 2;
  }
  return total;
}

/** 唯一的缺口在「正在读的历史窗口」和「实时末页」之间。 */
export function historyGap(rounds: readonly SessionRound[]) {
  for (let i = 1; i < rounds.length; i++) {
    const first = rounds[i - 1].number + 1;
    const last = rounds[i].number - 1;
    if (first <= last) return { first, last };
  }
  return undefined;
}

/** 新取回的一页是显示内容，不参与淘汰。往前翻保留右邻，往后翻保留左邻，均从最近一轮开始。 */
export function moveHistoryWindow(
  existing: readonly SessionRound[], page: SessionHistoryPage, before: number, limit: number, newer: boolean,
): SessionRound[] {
  const rounds = page.rounds;
  if (!rounds?.length || rounds.length > limit
    || rounds.some((r, i) => r.number !== before - rounds.length + i)
    || (newer && rounds.length !== limit)) {
    throw new Error('历史轮次已变化，请刷新后重试');
  }
  let budget = NEIGHBOR_BYTES;
  const adjacent: SessionRound[] = [];
  let next = newer ? rounds[0].number - 1 : before;
  for (let i = 0; i < existing.length; i++) {
    const round = existing[newer ? existing.length - i - 1 : i];
    if (round.number !== next || (budget -= estimateClientRoundBytes(round)) < 0) break;
    adjacent.push(round);
    next += newer ? -1 : 1;
  }
  return newer ? adjacent.reverse().concat(rounds) : rounds.concat(adjacent);
}

/** 实时末页向前推进时仅填充紧邻的轮次。后台刷新不能挤走用户正在读的那一页。 */
export function reconcileHistoryWindow(
  existing: SessionRound[], previous: readonly SessionRound[], firstLive: number,
): SessionRound[] {
  const last = existing.at(-1);
  if (!last) return existing;
  if (last.number >= firstLive) return existing.filter(r => r.number < firstLive);
  if (!previous.length || previous[0].number !== last.number + 1 || previous[0].number >= firstLive) return existing;
  let budget = NEIGHBOR_BYTES;
  for (const round of existing) if ((budget -= estimateClientRoundBytes(round)) < 0) return existing;
  const result = existing.slice();
  for (const round of previous) {
    if (round.number >= firstLive || round.number !== result.at(-1)!.number + 1
      || (budget -= estimateClientRoundBytes(round)) < 0) break;
    result.push(round);
  }
  return result;
}

/** 不能把上次合并的旧页当成实时末页重新拼回去；流更新后的最新轮仍以当前正文为准。 */
export function sessionWithHistory(
  session: Session, older: SessionRound[], live: SessionRound[], totalRounds: number,
): Session {
  const rounds = mergeSessionRoundsByNumber(older, live);
  const first = rounds[0]?.number ?? 1;
  return { ...session, rounds, history: {
    totalRounds: Math.max(totalRounds, rounds.at(-1)?.number ?? rounds.length),
    hasEarlier: first > 1,
    ...(first > 1 ? { nextBeforeRound: first } : {}),
  } };
}

/** 未选中会话和 LRU 只留末页；即使末页不满一页也不保留历史窗口。 */
export function livePageOnly(item: CockpitItem, lastOlder: number | undefined, limit: number): CockpitItem {
  const { session } = item;
  if (!session.history || (!lastOlder && session.rounds.length <= limit)) return item;
  const live = session.rounds.slice(-limit).filter(r => !lastOlder || r.number > lastOlder);
  return { ...item, session: sessionWithHistory(session, [], live, session.history.totalRounds) };
}

/** 历史页没有 asOf。遇到并发快照只补读一次，同一轮持续流式更新不推迟翻页。 */
export async function readHistoryPage(
  reader: AbortController, read: () => Promise<SessionHistoryPage>,
  active: () => boolean, generation: () => number,
): Promise<SessionHistoryPage | undefined> {
  const { signal } = reader;
  const timeout = setTimeout(() => reader.abort(), 8000);
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('加载历史超时，请重试'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    for (let step = 0; step < 2; step++) {
      if (!active() || signal.aborted) return;
      const start = generation();
      const page = await Promise.race([read(), cancelled]);
      if (generation() === start) return page;
    }
    throw new Error('历史轮次已变化，请重试');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}
