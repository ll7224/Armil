import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AdminTokenStore } from './auth.js';
import { BudgetLedger } from './budget.js';
import { loadTaskCenterConfig } from './config.js';
import { CoreLock } from './core-lock.js';
import { openDatabase } from './db.js';
import { printTokenOnce } from './token-cli.js';
import { createMockExecutor } from './executor.js';
import { createTaskCenterServer } from './http.js';
import { createModelProxyServer, ModelAccessRegistry } from './model-proxy.js';
import { TaskScheduler } from './scheduler.js';
import { TaskStore } from './store.js';

const configPath = process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json';
const config = await loadTaskCenterConfig(configPath);

const { db, backupPath } = openDatabase(join(config.dataDir, 'task-center.db'));
if (backupPath) console.log(`[task-center] 迁移前已备份数据库: ${backupPath}`);

const owner = `core-${randomUUID()}`;
const lock = new CoreLock(db, owner, config.leaseMs);
const { previousOwner } = lock.acquire();
if (previousOwner) console.log(`[task-center] 接管上一个核心实例 ${previousOwner} 留下的数据库锁，将核对其未完成的阶段`);

const store = new TaskStore(db);
const tokens = new AdminTokenStore(db);
if (!tokens.hasActiveToken()) printTokenOnce(tokens.issue(), '首次启动，已生成管理员令牌');

const pruneEvents = () => store.pruneEvents(config.eventRetention);
pruneEvents();
const pruneTimer = setInterval(pruneEvents, 60 * 60 * 1000);

/** 模型代理：CLI 只拿到本核心签发的临时令牌，真实 Key 从 .env 读取并由代理注入 */
const ledger = new BudgetLedger(db, config);
const modelAccess = new ModelAccessRegistry();
const proxyOrigin = `http://${config.modelProxy.host}:${config.modelProxy.port}`;
const scheduler = new TaskScheduler(store, createMockExecutor(), config.projects, {
  owner,
  leaseMs: config.leaseMs,
  pollIntervalMs: config.pollIntervalMs,
  globalConcurrency: config.concurrency.global,
  maxStageAttempts: config.maxStageAttempts,
  modelAccess: {
    registry: modelAccess,
    anthropicBaseUrl: `${proxyOrigin}/anthropic`,
    openaiBaseUrl: `${proxyOrigin}/openai/v1`,
  },
  onError: error => console.error('[task-center] 调度失败', error),
});
const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger }, config.listen.tls);
const proxy = createModelProxyServer({
  config,
  ledger,
  access: modelAccess,
  onPause: (context, reason) => {
    console.warn(`[model-proxy] 暂停 ${context.label ?? context.stageId ?? context.projectId}：${reason}`);
    if (context.stageId) scheduler.pauseStage(context.stageId, reason);
  },
});
proxy.listen(config.modelProxy.port, config.modelProxy.host, () => {
  console.log(`[task-center] 模型代理已启动 ${proxyOrigin}（价格表 ${config.pricing.length} 项）`);
});

server.listen(config.listen.port, config.listen.host, () => {
  const scheme = config.listen.tls ? 'https' : 'http';
  console.log(`[task-center] 已启动 ${scheme}://${config.listen.host}:${config.listen.port}（项目 ${config.projects.length} 个，全局并发 ${config.concurrency.global}，执行器 ${config.executor}）`);
});
scheduler.start();
const lockHeartbeat = setInterval(() => {
  if (lock.heartbeat()) return;
  console.error('[task-center] 数据库锁已被其他核心接管，停止调度');
  void shutdown('LOCK_LOST');
}, Math.max(Math.floor(config.leaseMs / 3), 1_000));

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[task-center] 收到 ${signal}，正在停止`);
  clearInterval(pruneTimer);
  clearInterval(lockHeartbeat);
  server.close();
  server.closeAllConnections();
  proxy.close();
  proxy.closeAllConnections();
  await scheduler.stop();
  lock.release();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
