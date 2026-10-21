import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AdminTokenStore } from './auth.js';
import { loadTaskCenterConfig } from './config.js';
import { openDatabase } from './db.js';
import { printTokenOnce } from './token-cli.js';
import { createMockExecutor } from './executor.js';
import { createTaskCenterServer } from './http.js';
import { TaskScheduler } from './scheduler.js';
import { TaskStore } from './store.js';

const configPath = process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json';
const config = await loadTaskCenterConfig(configPath);

const { db, backupPath } = openDatabase(join(config.dataDir, 'task-center.db'));
if (backupPath) console.log(`[task-center] 迁移前已备份数据库: ${backupPath}`);

const store = new TaskStore(db);
const tokens = new AdminTokenStore(db);
if (!tokens.hasActiveToken()) printTokenOnce(tokens.issue(), '首次启动，已生成管理员令牌');

const pruneEvents = () => store.pruneEvents(config.eventRetention);
pruneEvents();
const pruneTimer = setInterval(pruneEvents, 60 * 60 * 1000);
const scheduler = new TaskScheduler(store, createMockExecutor(), config.projects, {
  owner: `core-${randomUUID()}`,
  leaseMs: config.leaseMs,
  pollIntervalMs: config.pollIntervalMs,
  onError: error => console.error('[task-center] 调度失败', error),
});
const server = createTaskCenterServer({ store, tokens, projects: config.projects }, config.listen.tls);

server.listen(config.listen.port, config.listen.host, () => {
  const scheme = config.listen.tls ? 'https' : 'http';
  console.log(`[task-center] 已启动 ${scheme}://${config.listen.host}:${config.listen.port}（项目 ${config.projects.length} 个，执行器 ${config.executor}）`);
});
scheduler.start();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[task-center] 收到 ${signal}，正在停止`);
  clearInterval(pruneTimer);
  server.close();
  server.closeAllConnections();
  await scheduler.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
