/**
 * Codex 外部接管感知与非交出态 rollout 补读辅助模块：
 * - 检测 `<CODEX_HOME>/thread-writer-locks/<threadId>.lock` 的本机活跃写入进程（兼容 Codex 桌面端 `codex app-server`，
 *   命令行不带 `resume <threadId>`）；
 * - 复用 `lsof -nP -F pa`（仅拦截非 `r` 写入/读写句柄），无锁文件时零子进程开销；
 * - 计算休眠/停止态尝试与下一次接管之间的外部 rollout 时间窗口，使本地 Codex 新增轮次自动同步回驾驶舱。
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { processAlive } from './process-identity.js';

export const CODEX_EXTERNAL_LOCK_REASON = 'Codex 会话仍在外部 Codex 或终端中运行，退出后再接回来';
const CODEX_LOCK_INSPECT_ERROR = '无法检查 Codex 会话锁的外部写入方；为避免双写，请确认外部 Codex 已退出';

function lsofBinary(): string {
  return process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
}

/** Codex 0.17x/0.18x 线程独占写入锁路径。 */
export function codexThreadLockPath(codexHome: string, threadId: string): string {
  return join(codexHome, 'thread-writer-locks', `${threadId}.lock`);
}

/** 读取锁文件最后修改时间（ISO 字符串），用于被动接管态的 `handoff.at`。 */
export function codexLockMtimeIso(lockPath: string): string | undefined {
  try {
    return statSync(lockPath).mtime.toISOString();
  } catch {
    return undefined;
  }
}

/**
 * 解析 `lsof -nP -F pa` 输出，仅收集非只读（`mode !== 'r'`）打开句柄的进程号。
 * 真实 Codex `app-server` / CLI 持锁时以读写方式（`u`）打开 `<threadId>.lock`。
 */
export function parseLsofLockHolderPids(output: string): Set<number> {
  const pids = new Set<number>();
  let pid: number | undefined;
  let mode: string | undefined;
  const flush = () => {
    if (pid !== undefined && mode !== undefined && mode !== 'r') pids.add(pid);
    mode = undefined;
  };
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      flush();
      const value = Number(line.slice(1));
      pid = Number.isInteger(value) && value > 0 ? value : undefined;
    } else if (line.startsWith('f')) {
      flush();
      mode = '';
    } else if (line.startsWith('a')) {
      mode = line.slice(1).trim();
    }
  }
  flush();
  return pids;
}

/** 同步读取当前持有 `<threadId>.lock` 写入句柄的进程号；锁文件不存在时零子进程直接返回空集。 */
export function readCodexLockHolderPidsSync(lockPath: string): Set<number> {
  if (!existsSync(lockPath)) return new Set();
  let output = '';
  try {
    output = execFileSync(lsofBinary(), ['-nP', '-F', 'pa', '--', lockPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const err = error as { code?: string | number; status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    if (err.code === 'ENOENT') return new Set();
    if (err.status !== 1) {
      throw new Error(CODEX_LOCK_INSPECT_ERROR);
    }
    output = typeof err.stdout === 'string' ? err.stdout : Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : '';
    const stderr = (typeof err.stderr === 'string' ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : '').trim();
    if (!output.trim() && stderr && !/No such file or directory/i.test(stderr)) {
      throw new Error(CODEX_LOCK_INSPECT_ERROR);
    }
  }
  return parseLsofLockHolderPids(output);
}

/** 异步读取当前持有 `<threadId>.lock` 写入句柄的进程号；用于视图缓存与 SSE 轮询，不阻塞事件循环。 */
export function readCodexLockHolderPidsAsync(lockPath: string): Promise<Set<number>> {
  if (!existsSync(lockPath)) return Promise.resolve(new Set());
  return new Promise((resolve, reject) => {
    execFile(lsofBinary(), ['-nP', '-F', 'pa', '--', lockPath], { encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) {
        resolve(parseLsofLockHolderPids(stdout));
        return;
      }
      const code = (error as { code?: number | string }).code;
      if (code === 'ENOENT') {
        resolve(new Set());
        return;
      }
      if (code === 1) {
        const out = stdout ?? '';
        const errText = (stderr ?? '').trim();
        if (!out.trim() && errText && !/No such file or directory/i.test(errText)) {
          reject(new Error(CODEX_LOCK_INSPECT_ERROR));
          return;
        }
        resolve(parseLsofLockHolderPids(out));
        return;
      }
      reject(new Error(CODEX_LOCK_INSPECT_ERROR));
    });
  });
}

/** 过滤掉本核心、本会话 relay/CLI 及其子进程，以及已退出进程，返回真正占用线程锁的外部 PID。 */
export function findExternalCodexLockHolderPids(
  pids: Iterable<number>,
  own: { relayPid?: number; cliPid?: number; isOwned?: (pid: number) => boolean; isAlive?: (pid: number) => boolean },
): number[] {
  const alive = own.isAlive ?? processAlive;
  const external: number[] = [];
  for (const pid of pids) {
    if (pid === process.pid || pid === own.relayPid || pid === own.cliPid) continue;
    if (own.isOwned?.(pid)) continue;
    if (!alive(pid)) continue;
    external.push(pid);
  }
  return external;
}

export interface CodexExternalRolloutWindowInput {
  /** 本次尝试是否已显式交出（POST /escape） */
  handedOffAt?: string;
  /** 本次尝试是否已退出（旧尝试 / 休眠 / 失败 / 已验收） */
  attemptEnded: boolean;
  /** 本次尝试是否实际持有过该线程（codex.json.threadId === threadId） */
  ownedThread: boolean;
  startedAt?: string;
  acquiredAt?: string;
  lastTurnEndedAt?: string;
  parkedAt?: string;
  exitedAt?: string;
  acceptedAt?: string;
  /** 阶段已完成时刻（无 `acceptedAt` 时同样闭合被动补读窗，避免已完结会话反复重读共享 rollout） */
  stageCompletedAt?: string;
  /** 后续尝试中首次接管该线程（或换引擎）的边界时刻 */
  nextBoundaryAt?: string;
}

export interface CodexExternalRolloutWindow {
  after?: string;
  before?: string;
  explicitEscape: boolean;
}

/**
 * 计算某次 Codex 尝试之后允许从共享 `rollout-*.jsonl` 补读外部轮次的时间窗：
 * - 显式交出（`handedOffAt`）：沿用 `[handedOffAt, nextBoundaryAt)` 原契约；
 * - 未显式交出但尝试已结束且曾持有该线程：开放 `[lastTurnEndedAt ?? exitedAt ?? parkedAt ?? acquiredAt ?? startedAt, nextBoundaryAt ?? acceptedAt)`
 *   被动同步窗，结合 `excludeTurnIds` 精确过滤掉 Armil 自身轮次，零重复同步本地 Codex 桌面端 / CLI 的后续对话。
 */
export function resolveCodexExternalRolloutWindow(input: CodexExternalRolloutWindowInput): CodexExternalRolloutWindow | undefined {
  if (input.handedOffAt) {
    return {
      after: input.handedOffAt,
      before: input.nextBoundaryAt,
      explicitEscape: true,
    };
  }
  if (!input.attemptEnded || !input.ownedThread) return undefined;
  const after = input.lastTurnEndedAt ?? input.exitedAt ?? input.parkedAt ?? input.acquiredAt ?? input.startedAt;
  if (!after) return undefined;
  const before = input.nextBoundaryAt ?? input.acceptedAt ?? input.stageCompletedAt;
  return {
    after,
    before,
    explicitEscape: false,
  };
}
