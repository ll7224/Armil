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
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AdminTokenStore } from './auth.js';
import { loadTaskCenterConfig } from './config.js';
import { CoreLock } from './core-lock.js';
import { openDatabase } from './db.js';
import { HostIdentityService } from './host-identity.js';

/** 校验交接文件路径合法性（必须为绝对路径、不含 NUL，且目标不能是目录、符号链接或已存在普通文件） */
export function validateTokenOutputPath(filePath: string, options: { allowExisting?: boolean } = {}): string {
  const target = filePath.trim();
  if (!target || !isAbsolute(target) || target.includes('\0')) {
    throw new Error('令牌交接文件路径必须为有效绝对路径');
  }
  try {
    const st = lstatSync(target);
    if (st.isDirectory() || st.isSymbolicLink()) {
      throw new Error('令牌交接文件目标不能是目录或符号链接');
    }
    if (!options.allowExisting) {
      throw new Error('令牌交接文件目标已存在，拒绝覆盖已有文件');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return target;
}

/** 完整写入缓冲区至文件描述符（循环处理短写并对零进度报错，防止半写提交事务，P1-08） */
export function writeAllToFd(
  fd: number,
  buf: Uint8Array,
  writeFn: (fd: number, buffer: Uint8Array, offset: number, length: number) => number = (f, b, o, l) => writeSync(f, b, o, l),
): void {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeFn(fd, buf, offset, buf.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`写入交接文件未完整落盘（已写 ${offset}/${buf.length} 字节）`);
    }
    offset += written;
  }
}

/**
 * 原子将一次性敏感内容写入 0600 交接文件（独占创建 + 完整写入校验 + fsync + 异常清理）。
 * 默认（allowExisting=false）采用排他硬链接 `linkSync(tmp, target)` 发布（目标在预检后若被并发创建则原子报 EEXIST 绝不覆盖，P1-08），
 * 完成后于 finally 中清理临时目录项。
 */
export function writeSecretFileAtomic(
  filePath: string,
  content: string,
  options: {
    allowExisting?: boolean;
    onAfterFsync?: () => void;
    linkFn?: (existingPath: string, newPath: string) => void;
  } = {},
): void {
  const target = validateTokenOutputPath(filePath, options);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.armil-secret-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  const payload = Buffer.from(content, 'utf8');
  const publishLink = options.linkFn ?? linkSync;
  let fd: number | undefined;
  let renamedOut = false;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    chmodSync(tmp, 0o600);
    writeAllToFd(fd, payload);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    options.onAfterFsync?.();
    if (options.allowExisting) {
      renameSync(tmp, target);
      renamedOut = true;
    } else {
      try {
        publishLink(tmp, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('令牌交接文件目标已存在（并发冲突），拒绝覆盖已有文件');
        }
        throw error;
      }
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (!renamedOut) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

/** 原子将一次性令牌写入 0600 交接文件（供内置 Sidecar 宿主读取后立即删除，绝不打印到日志） */
export function writeTokenFileAtomic(filePath: string, token: string): void {
  writeSecretFileAtomic(filePath, `${token}\n`);
}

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
    '  pnpm center:token rotate [--all] [--output-file <path>] 轮换管理员令牌（默认保留已配对手机与远端 Mac）',
    '  pnpm center:token devices                               列出已配对设备（含 scope 与平台）',
    '  pnpm center:token revoke-device <id|--all>              吊销指定或全部已配对设备令牌',
    '  pnpm center:token reset-host-identity [--revoke-devices]  重置本机持久化 hostId（用于备份克隆到新机）',
  ].join('\n'));
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const rest = process.argv.slice(3);
  const arg = rest[0];
  if (!command || !['rotate', 'devices', 'revoke-device', 'reset-host-identity'].includes(command)) {
    printUsage();
    process.exit(1);
  }
  const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
  const { db } = openDatabase(join(config.dataDir, 'task-center.db'), { currentOnly: true });
  try {
    const store = new AdminTokenStore(db);
    if (command === 'rotate') {
      let revokeDevices = false;
      let outputFile: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const flag = rest[i];
        if (flag === '--all') {
          revokeDevices = true;
        } else if (flag === '--output-file') {
          const next = rest[i + 1];
          if (!next) {
            console.error('[task-center] --output-file 缺少文件路径参数');
            process.exit(1);
          }
          outputFile = next;
          i++;
        } else {
          console.error(`[task-center] 无效参数：${flag}`);
          printUsage();
          process.exit(1);
        }
      }
      if (outputFile !== undefined) {
        const validatedPath = validateTokenOutputPath(outputFile);
        store.issue({
          revokeDevices,
          onBeforeCommit: issued => {
            writeTokenFileAtomic(validatedPath, issued);
          },
        });
        console.log(
          revokeDevices
            ? '[task-center] 已轮换管理员令牌并吊销全部已配对设备（已写入 0600 交接文件）'
            : '[task-center] 已轮换管理员令牌（已写入 0600 交接文件，已配对手机与远端 Mac 保持有效）',
        );
      } else {
        const token = store.issue({ revokeDevices });
        printTokenOnce(
          token,
          revokeDevices
            ? '已吊销旧管理员令牌及全部已配对设备并生成新管理员令牌'
            : '已吊销旧管理员令牌并生成新令牌（已配对手机与远端 Mac 保持有效）',
        );
      }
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
