/**
 * 远端机器注册表 (Worker Machines)
 *
 * D24：在偃师里添加机器时核心生成一次性加入码（10 分钟内有效、只能用一次），远端守护进程用它换取长期的机器凭证。
 * 加入码与凭证都只存 SHA-256 哈希（与管理员令牌相同，32 字节随机数无需加盐或慢哈希）；明文只在签发时返回一次。
 * 机器的名称、最大并发与可执行的项目存在数据库里，修改立即生效、不需要重启核心；吊销立即生效。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** 加入码前缀，便于在命令行里识别 */
const JOIN_CODE_PREFIX = 'aos_join_';
/** 机器凭证前缀；不带前缀的输入直接判为无效 */
const CREDENTIAL_PREFIX = 'aos_m_';
/** 加入码有效期 */
export const JOIN_CODE_TTL_MS = 10 * 60_000;

function hash(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** 守护进程最近一次自检：Docker 与 Worker 镜像是否可用；不可用的机器不参与指派 */
export interface MachineStatus {
  ready: boolean;
  /** 不可用的原因 */
  reason?: string;
  /** 守护进程版本与平台，便于排查 */
  version?: string;
  platform?: string;
  /** 守护进程支持的协议能力（如 stop-receipt-v1，PC-04）；旧版本没有 */
  capabilities?: string[];
}

export interface WorkerMachine {
  id: string;
  name: string;
  maxConcurrency: number;
  /** 可执行的项目；未设置表示全部项目 */
  projects?: string[];
  createdAt: string;
  revokedAt?: string;
  lastSeenAt?: string;
  status?: MachineStatus;
}

/** 机器可调整的设置 */
export interface MachineSettings {
  name: string;
  maxConcurrency: number;
  /** null / 未设置表示全部项目 */
  projects?: string[] | null;
}

/** 机器相关的业务错误，携带 HTTP 状态码 */
export class MachineError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface MachineRow {
  id: string;
  name: string;
  max_concurrency: number;
  projects: string | null;
  created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  status: string | null;
}

function toMachine(row: MachineRow): WorkerMachine {
  return {
    id: row.id, name: row.name, maxConcurrency: row.max_concurrency, createdAt: row.created_at,
    ...(row.projects ? { projects: JSON.parse(row.projects) as string[] } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.status ? { status: JSON.parse(row.status) as MachineStatus } : {}),
  };
}

const projectsColumn = (projects: string[] | null | undefined) => (projects?.length ? JSON.stringify(projects) : null);

export class MachineStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  /** 生成一次性加入码；明文只在这里返回一次 */
  createJoinCode(settings: MachineSettings): { code: string; expiresAt: string } {
    const code = JOIN_CODE_PREFIX + randomBytes(16).toString('base64url');
    const created = this.now();
    const expiresAt = new Date(created + JOIN_CODE_TTL_MS).toISOString();
    this.db.prepare(`INSERT INTO worker_join_codes (code_hash, name, max_concurrency, projects, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(hash(code), settings.name, settings.maxConcurrency, projectsColumn(settings.projects), new Date(created).toISOString(), expiresAt);
    return { code, expiresAt };
  }

  /**
   * 用加入码换取机器凭证：加入码在同一事务内标为已用，并发兑换只有一方成功。
   * @throws MachineError 加入码无效、已用或已过期
   */
  redeem(code: string): { machine: WorkerMachine; credential: string } {
    if (!code.startsWith(JOIN_CODE_PREFIX)) throw new MachineError(401, '加入码无效');
    const at = new Date(this.now()).toISOString();
    const credential = CREDENTIAL_PREFIX + randomBytes(32).toString('base64url');
    const id = randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT name, max_concurrency, projects, expires_at, used_at FROM worker_join_codes WHERE code_hash = ?')
        .get(hash(code)) as { name: string; max_concurrency: number; projects: string | null; expires_at: string; used_at: string | null } | undefined;
      if (!row || row.used_at) throw new MachineError(401, '加入码无效或已被使用');
      if (Date.parse(row.expires_at) <= this.now()) throw new MachineError(401, '加入码已过期，请在偃师重新生成');
      this.db.prepare('UPDATE worker_join_codes SET used_at = ?, machine_id = ? WHERE code_hash = ?').run(at, id, hash(code));
      this.db.prepare(`INSERT INTO worker_machines (id, name, credential_hash, max_concurrency, projects, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, row.name, hash(credential), row.max_concurrency, row.projects, at);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { machine: this.get(id)!, credential };
  }

  /** 按凭证找到未吊销的机器；每次都查库，吊销立即生效 */
  authenticate(credential: string | undefined): WorkerMachine | undefined {
    if (!credential?.startsWith(CREDENTIAL_PREFIX)) return undefined;
    const row = this.db.prepare('SELECT * FROM worker_machines WHERE credential_hash = ? AND revoked_at IS NULL').get(hash(credential)) as MachineRow | undefined;
    return row ? toMachine(row) : undefined;
  }

  get(id: string): WorkerMachine | undefined {
    const row = this.db.prepare('SELECT * FROM worker_machines WHERE id = ?').get(id) as MachineRow | undefined;
    return row ? toMachine(row) : undefined;
  }

  /** 全部机器（含已吊销的），按添加顺序 */
  list(): WorkerMachine[] {
    return (this.db.prepare('SELECT * FROM worker_machines ORDER BY rowid').all() as unknown as MachineRow[]).map(toMachine);
  }

  /** 修改机器设置；已吊销的机器不能修改 */
  update(id: string, settings: MachineSettings): WorkerMachine {
    const { changes } = this.db.prepare('UPDATE worker_machines SET name = ?, max_concurrency = ?, projects = ? WHERE id = ? AND revoked_at IS NULL')
      .run(settings.name, settings.maxConcurrency, projectsColumn(settings.projects), id);
    if (changes !== 1) throw new MachineError(404, `机器不存在或已吊销：${id}`);
    return this.get(id)!;
  }

  /** 吊销机器：凭证立即失效；返回是否本次吊销 */
  revoke(id: string): boolean {
    const { changes } = this.db.prepare('UPDATE worker_machines SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(new Date(this.now()).toISOString(), id);
    return changes === 1;
  }

  /** 记下守护进程的最近联络时间与自检结果 */
  touch(id: string, status?: MachineStatus): void {
    this.db.prepare('UPDATE worker_machines SET last_seen_at = ?, status = COALESCE(?, status) WHERE id = ?')
      .run(new Date(this.now()).toISOString(), status ? JSON.stringify(status) : null, id);
  }
}
