/**
 * 令牌与主机身份管理命令行 (`pnpm center:token ...`)
 *
 * - `rotate`：仅轮换桌面管理员令牌，绝不连带吊销已配对设备（手机与远端 Mac）。
 * - `rotate --all`：轮换管理员令牌并同步吊销全部已配对设备（紧急处置）。
 * - `devices`：列出已配对设备（含 scope、platform 与状态）。
 * - `revoke-device <deviceId|--all>`：无桌面端时的 CLI 应急吊销入口。
 * - `reset-host-identity [--revoke-devices]`：整库克隆到新 Mac 时重置 128-bit `hostId`（须先停机，可选一并吊销继承设备）。
 * `rotate / devices / revoke-device` 支持核心运行中执行（WAL 模式下核心下一次校验即读到新状态）；`reset-host-identity` 要求先停止运行中的核心以防内存身份缓存分叉。
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AdminTokenStore } from './auth.js';
import { loadTaskCenterConfig } from './config.js';
import { CoreLock } from './core-lock.js';
import { openDatabase } from './db.js';
import { HostIdentityService } from './host-identity.js';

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
    '  pnpm center:token rotate                              仅轮换管理员令牌（保留已配对手机与远端 Mac）',
    '  pnpm center:token rotate --all                        轮换管理员令牌并吊销全部已配对设备',
    '  pnpm center:token devices                             列出已配对设备（含 scope 与平台）',
    '  pnpm center:token revoke-device <id|--all>            吊销指定或全部已配对设备令牌',
    '  pnpm center:token reset-host-identity [--revoke-devices]  重置本机持久化 hostId（用于备份克隆到新机）',
  ].join('\n'));
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const arg = process.argv[3];
  if (!command || !['rotate', 'devices', 'revoke-device', 'reset-host-identity'].includes(command)) {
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
          ? '已吊销旧管理员令牌及全部已配对设备并生成新管理员令牌'
          : '已吊销旧管理员令牌并生成新令牌（已配对手机与远端 Mac 保持有效）',
      );
    } else if (command === 'devices') {
      const list = store.listDevices();
      if (list.length === 0) {
        console.log('[task-center] 暂无已配对设备');
      } else {
        for (const d of list) {
          const state = d.revokedAt ? `revoked:${d.revokedAt}` : 'active';
          console.log(`${d.deviceId}\t${d.deviceName}\t${d.platform}\t${d.scope}\t${state}\tlastSeen=${d.lastSeenAt ?? '-'}`);
        }
      }
    } else if (command === 'revoke-device') {
      if (!arg) {
        printUsage();
        process.exit(1);
      }
      if (arg === '--all') {
        const count = store.revokeAllDevices();
        console.log(`[task-center] 已吊销 ${count} 台设备令牌`);
      } else {
        const res = store.revokeDevice(arg);
        if (!res.found) {
          console.error(`[task-center] 未找到设备: ${arg}`);
          process.exit(1);
        }
        console.log(res.alreadyRevoked ? `[task-center] 设备 ${arg} 早已吊销` : `[task-center] 已吊销设备 ${arg}`);
      }
    } else if (command === 'reset-host-identity') {
      if (process.argv.length > 4 || (arg !== undefined && arg !== '--revoke-devices')) {
        console.error(`[task-center] 无效参数：${process.argv.slice(3).join(' ')}（仅支持可选 --revoke-devices）`);
        printUsage();
        process.exit(1);
      }
      new CoreLock(db, 'token-cli', Infinity).assertAvailable();
      const revokeDevices = arg === '--revoke-devices';
      const identity = new HostIdentityService({ db });
      const res = identity.resetIdentity({ revokeDevices });
      console.log(
        `[task-center] 已重置主机身份：${res.previousHostId ?? '(none)'} -> ${res.hostId}（${res.hostName}）`
        + (revokeDevices ? `，并吊销 ${res.revokedDevices} 台继承设备` : ''),
      );
    }
  } finally {
    db.close();
  }
}

// 仅在作为脚本直接运行时执行；被 main.ts 导入 printTokenOnce 时不执行
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
