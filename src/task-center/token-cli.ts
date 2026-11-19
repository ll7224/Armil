/**
 * 管理员令牌命令行 (`pnpm center:token rotate`)
 *
 * 用于令牌丢失时找回：直接打开数据库签发新令牌并吊销旧令牌。
 * 核心运行中也可执行，WAL 模式下核心下一次校验即读到新状态。
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AdminTokenStore } from './auth.js';
import { loadTaskCenterConfig } from './config.js';
import { openDatabase } from './db.js';

/** 醒目地打印令牌，并提示只显示这一次 */
export function printTokenOnce(token: string, headline: string): void {
  console.log([
    '',
    `[task-center] ${headline}（只显示这一次，请立即粘贴到桌面端；丢失后用 pnpm center:token rotate 重新生成）:`,
    '',
    `    ${token}`,
    '',
  ].join('\n'));
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'rotate') {
    console.error('用法: pnpm center:token rotate    吊销全部现有令牌并生成新令牌（核心运行中也立即生效）');
    process.exit(1);
  }
  const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
  const { db } = openDatabase(join(config.dataDir, 'task-center.db'), { currentOnly: true });
  try {
    printTokenOnce(new AdminTokenStore(db).issue(), '已吊销旧令牌并生成新令牌');
  } finally {
    db.close();
  }
}

// 仅在作为脚本直接运行时执行；被 main.ts 导入 printTokenOnce 时不执行
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
