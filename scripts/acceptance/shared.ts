/**
 * 验收脚本公用：读取任务中心配置，以只读方式打开核心数据库。
 * 核心运行中也可以打开（数据库为 WAL 模式，只读连接不阻塞核心写入）。
 */
import 'dotenv/config';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadTaskCenterConfig, type TaskCenterConfig } from '../../src/task-center/config.js';

/** 配置文件路径，与核心一致：可用环境变量 TASK_CENTER_CONFIG 覆盖 */
export const configPath = process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json';

export async function loadConfig(): Promise<TaskCenterConfig> {
  return loadTaskCenterConfig(configPath);
}

/** 只读打开核心数据库；数据库还不存在（核心从未启动）时报错退出 */
export function openReadOnly(config: TaskCenterConfig): DatabaseSync {
  const file = join(config.dataDir, 'task-center.db');
  if (!existsSync(file)) throw new Error(`数据库 ${file} 不存在，请先启动一次核心（pnpm start:center）`);
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

/** 解析 --name value 形式的命令行参数 */
export function parseFlags(argv: string[]): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags.set(arg.slice(2), 'true');
    else {
      flags.set(arg.slice(2), next);
      i++;
    }
  }
  return { positional, flags };
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
