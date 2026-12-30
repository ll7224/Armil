import { parentPort, workerData } from 'node:worker_threads';
import { scanUsage } from './account-usage.js';
import type { IndexRequest, IndexResult } from './interactive-index.js';
import type { LocalStageExecutor } from './local-executor.js';

let reader: LocalStageExecutor | undefined;
const dataDir: string = workerData;

async function read(job: IndexRequest): Promise<IndexResult> {
  if (job.type === 'usage') return { type: 'usage', result: scanUsage(job.query) };
  if (!reader) {
    const { LocalStageExecutor } = await import('./local-executor.js');
    reader = new LocalStageExecutor({ dataDir, worktreeDir: dataDir });
  }
  return { type: 'replay', bytes: reader.prepareSealedReplay(job.stage, job.attempt) };
}

parentPort?.on('message', async (job: IndexRequest) => {
  try { parentPort!.postMessage(await read(job)); }
  catch { parentPort!.postMessage(undefined); }
});
