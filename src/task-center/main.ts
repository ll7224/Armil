import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadTaskCenterConfig } from './config.js';
import { openDatabase } from './db.js';
import { createMockExecutor } from './executor.js';
import { createTaskCenterServer } from './http.js';
import { TaskScheduler } from './scheduler.js';
import { TaskStore } from './store.js';

const configPath = process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json';
const config = await loadTaskCenterConfig(configPath);

const { db, backupPath } = openDatabase(join(config.dataDir, 'task-center.db'));
if (backupPath) console.log(`[task-center] 迁移前已备份数据库: ${backupPath}`);

const store = new TaskStore(db);
const scheduler = new TaskScheduler(store, createMockExecutor(), config.projects, {
  owner: `core-${randomUUID()}`,
  leaseMs: config.leaseMs,
  pollIntervalMs: config.pollIntervalMs,
  onError: error => console.error('[task-center] 调度失败', error),
});
const server = createTaskCenterServer(store, config.projects);

server.listen(config.listen.port, config.listen.host, () => {
  console.log(`[task-center] 已启动 http://${config.listen.host}:${config.listen.port}（项目 ${config.projects.length} 个，执行器 ${config.executor}）`);
});
scheduler.start();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[task-center] 收到 ${signal}，正在停止`);
  server.close();
  await scheduler.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
