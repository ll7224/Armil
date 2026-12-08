/**
 * 令牌管理命令行 (`pnpm center:token ...`)
 *
 * - `rotate`：仅轮换桌面管理员令牌，绝不连带吊销已配对手机（M-CORE-01）。
 * - `rotate --all`：轮换管理员令牌并同步吊销全部已配对移动设备（紧急处置）。
 * - `devices`：列出已配对移动设备及状态。
 * - `revoke-device <deviceId|--all>`：无桌面端时的 CLI 应急吊销入口。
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

function printUsage(): void {
  console.error([
    '用法:',
    '  pnpm center:token rotate                  仅轮换管理员令牌（保留已配对移动设备）',
    '  pnpm center:token rotate --all            轮换管理员令牌并吊销全部移动设备',
    '  pnpm center:token devices                 列出已配对移动设备',
    '  pnpm center:token revoke-device <id|--all> 吊销指定或全部移动设备令牌',
  ].join('\n'));
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const arg = process.argv[3];
  if (!command || !['rotate', 'devices', 'revoke-device'].includes(command)) {
    printUsage();
    process.exit(1);
  }
  const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
  const { db } = openDatabase(join(config.dataDir, 'task-center.db'), { currentOnly: true });
  try {
    const store = new AdminTokenStore(db);
    if (command === 'rotate') {
      const revokeDevices = arg === '--all';
      const token = store.issue({ revokeDevices });
      printTokenOnce(
        token,
        revokeDevices
          ? '已吊销旧管理员令牌及全部移动设备并生成新管理员令牌'
          : '已吊销旧管理员令牌并生成新令牌（已配对移动设备保持有效）',
      );
    } else if (command === 'devices') {
      const list = store.listDevices();
      if (list.length === 0) {
        console.log('[task-center] 暂无已配对的移动设备');
      } else {
        for (const d of list) {
          const state = d.revokedAt ? `revoked:${d.revokedAt}` : 'active';
          console.log(`${d.deviceId}\t${d.deviceName}\t${d.platform}\t${state}\tlastSeen=${d.lastSeenAt ?? '-'}`);
        }
      }
    } else if (command === 'revoke-device') {
      if (!arg) {
        printUsage();
        process.exit(1);
      }
      if (arg === '--all') {
        const count = store.revokeAllDevices();
        console.log(`[task-center] 已吊销 ${count} 台移动设备令牌`);
      } else {
        const res = store.revokeDevice(arg);
        if (!res.found) {
          console.error(`[task-center] 未找到设备: ${arg}`);
          process.exit(1);
        }
        console.log(res.alreadyRevoked ? `[task-center] 设备 ${arg} 早已吊销` : `[task-center] 已吊销移动设备 ${arg}`);
      }
    }
  } finally {
    db.close();
  }
}

// 仅在作为脚本直接运行时执行；被 main.ts 导入 printTokenOnce 时不执行
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
