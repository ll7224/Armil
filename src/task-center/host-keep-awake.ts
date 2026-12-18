/**
 * 家机防休眠控制（M-CORE-04：`caffeinate -i -s -w <corePid>`）
 *
 * - 仅在 macOS (`darwin`) 上可用；非 macOS 返回 `supported: false`。
 * - 使用 `-w <pid>` 绑定 Core 主进程 PID：即使 Core 异常崩溃，`caffeinate` 也会随宿主自动退出，杜绝孤儿进程。
 * - 通过 `pmset -g batt` 只读探测 AC 供电/电池状态，供桌面端与移动端如实呈现。
 * - 开关持久化在 `mobile_host_settings('keep_awake')`，Core 重启后自动恢复。
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';

const SETTINGS_KEY = 'keep_awake';
const POWER_CACHE_TTL_MS = 30_000;

export interface KeepAwakeChild {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'exit' | 'error', listener: (...args: unknown[]) => void): this;
}

export interface HostKeepAwakeStatus {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  pid?: number;
  acPower: boolean | null;
}

export interface HostKeepAwakeOptions {
  db: DatabaseSync;
  platform?: NodeJS.Platform;
  parentPid?: number;
  spawnKeepAwake?: (parentPid: number) => KeepAwakeChild;
  readBatteryText?: () => string | null;
}

interface StoredKeepAwake {
  enabled: boolean;
}

function defaultSpawnKeepAwake(parentPid: number): KeepAwakeChild {
  const child: ChildProcess = spawn('caffeinate', ['-i', '-s', '-w', String(parentPid)], {
    stdio: 'ignore',
  });
  child.unref();
  return child;
}

function defaultReadBatteryText(): string | null {
  try {
    return execFileSync('pmset', ['-g', 'batt'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

export function parseAcPowerFromPmset(output: string | null): boolean | null {
  if (!output) return null;
  if (/AC Power/i.test(output)) return true;
  if (/Battery Power/i.test(output)) return false;
  return null;
}

export class HostKeepAwakeService {
  private readonly db: DatabaseSync;
  private readonly platform: NodeJS.Platform;
  private readonly parentPid: number;
  private readonly spawnKeepAwake: (parentPid: number) => KeepAwakeChild;
  private readonly readBatteryText: () => string | null;
  private readonly hasCustomBatteryReader: boolean;
  private child: KeepAwakeChild | undefined;
  private enabled = false;
  private cachedAcPower: boolean | null = null;
  private cachedAcPowerAtMs = 0;
  private powerRefreshInFlight = false;

  constructor(options: HostKeepAwakeOptions) {
    this.db = options.db;
    this.platform = options.platform ?? process.platform;
    this.parentPid = options.parentPid ?? process.pid;
    this.spawnKeepAwake = options.spawnKeepAwake ?? defaultSpawnKeepAwake;
    this.hasCustomBatteryReader = Boolean(options.readBatteryText);
    this.readBatteryText = options.readBatteryText ?? defaultReadBatteryText;
    this.enabled = this.readPersistedEnabled();
  }

  get supported(): boolean {
    return this.platform === 'darwin';
  }

  /** 启动时恢复持久化开关 */
  restore(): HostKeepAwakeStatus {
    if (this.supported && this.enabled) {
      this.ensureChildStarted();
    }
    return this.status();
  }

  status(): HostKeepAwakeStatus {
    const supported = this.supported;
    const acPower = supported ? parseAcPowerFromPmset(this.readBatteryText()) : null;
    if (supported) {
      this.cachedAcPower = acPower;
      this.cachedAcPowerAtMs = Date.now();
    }
    const active = Boolean(this.child);
    return {
      supported,
      enabled: supported ? this.enabled : false,
      active,
      ...(active && this.child?.pid ? { pid: this.child.pid } : {}),
      acPower,
    };
  }

  /**
   * 面向 `/api/v1/host/summary` 的非阻塞保活与电源摘要（30s 异步缓存，绝不阻塞主请求路径执行同步 `pmset`）。
   */
  cachedSummaryStatus(nowMs = Date.now()): { active: boolean; acPower: boolean | null } {
    const active = Boolean(this.child);
    if (!this.supported) {
      return { active: false, acPower: null };
    }
    if (nowMs - this.cachedAcPowerAtMs >= POWER_CACHE_TTL_MS) {
      if (this.hasCustomBatteryReader) {
        this.cachedAcPower = parseAcPowerFromPmset(this.readBatteryText());
        this.cachedAcPowerAtMs = nowMs;
      } else if (!this.powerRefreshInFlight) {
        this.powerRefreshInFlight = true;
        execFile('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 1500 }, (err, stdout) => {
          this.powerRefreshInFlight = false;
          this.cachedAcPower = err ? null : parseAcPowerFromPmset(stdout);
          this.cachedAcPowerAtMs = Date.now();
        });
      }
    }
    return { active, acPower: this.cachedAcPower };
  }

  setEnabled(nextEnabled: boolean): HostKeepAwakeStatus {
    if (!this.supported) {
      this.enabled = false;
      this.persistEnabled(false);
      return this.status();
    }
    this.enabled = nextEnabled;
    this.persistEnabled(nextEnabled);
    if (nextEnabled) {
      this.ensureChildStarted();
    } else {
      this.killChild();
    }
    return this.status();
  }

  /** Core 停机时清理防休眠子进程（不改动持久化开关） */
  stop(): void {
    this.killChild();
  }

  private ensureChildStarted(): void {
    if (this.child) return;
    try {
      const spawned = this.spawnKeepAwake(this.parentPid);
      this.child = spawned;
      spawned.once('exit', () => {
        if (this.child === spawned) this.child = undefined;
      });
      spawned.once('error', () => {
        if (this.child === spawned) this.child = undefined;
      });
    } catch {
      this.child = undefined;
    }
  }

  private killChild(): void {
    const current = this.child;
    this.child = undefined;
    if (!current) return;
    try {
      current.kill('SIGTERM');
    } catch {
      // 进程可能已退出
    }
  }

  private readPersistedEnabled(): boolean {
    try {
      const row = this.db.prepare('SELECT value_json FROM mobile_host_settings WHERE key = ?')
        .get(SETTINGS_KEY) as { value_json: string } | undefined;
      if (!row) return false;
      const parsed = JSON.parse(row.value_json) as Partial<StoredKeepAwake>;
      return Boolean(parsed.enabled);
    } catch {
      return false;
    }
  }

  private persistEnabled(enabled: boolean): void {
    const now = new Date().toISOString();
    const payload = JSON.stringify({ enabled } satisfies StoredKeepAwake);
    this.db.prepare(
      `INSERT INTO mobile_host_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(SETTINGS_KEY, payload, now);
  }
}
