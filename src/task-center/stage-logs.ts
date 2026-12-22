/**
 * 阶段执行日志路径与读取工具（含已压缩的 .log.gz）
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { StageTask } from './store.js';

/** 某阶段某次尝试的日志文件路径 */
export function stageLogPath(dataDir: string, stageId: string, attempt: number): string {
  return join(dataDir, 'logs', stageId, `attempt-${attempt}.log`);
}

/** 读取阶段日志（含已压缩的 .log.gz）；未指定尝试时取最近一次有日志的尝试 */
export async function readStageLog(
  dataDir: string,
  stage: Pick<StageTask, 'id' | 'attempts'>,
  attempt?: number,
): Promise<{ attempt: number; text: string } | undefined> {
  const candidates = attempt ? [attempt] : Array.from({ length: stage.attempts }, (_, i) => stage.attempts - i);
  for (const n of candidates) {
    const path = stageLogPath(dataDir, stage.id, n);
    if (existsSync(path)) return { attempt: n, text: await readFile(path, 'utf8') };
    if (existsSync(`${path}.gz`)) return { attempt: n, text: gunzipSync(await readFile(`${path}.gz`)).toString('utf8') };
  }
  return undefined;
}
