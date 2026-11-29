/** 桌面接入的配置覆盖与密钥文件。内容不进入管理 API 响应。 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

export interface SetupOverlay {
  revision: string;
  connections: Array<Record<string, unknown>>;
  agents: Array<Record<string, unknown>>;
  projects: Array<Record<string, unknown>>;
  /** 仅保存由桌面创建的连接密钥，值不返回给客户端 */
  secrets: Record<string, string>;
  /** 暂停 Issue 收录时保留原有规则，以便恢复。 */
  disabledIssues?: Record<string, Record<string, unknown>>;
  /** 创建请求的重放记录；密钥仍只存于 secrets。 */
  connectionCreations?: Record<string, { id: string; request: string; usedApiKey: boolean }>;
}

const empty = (): SetupOverlay => ({ revision: 'initial', connections: [], agents: [], projects: [], secrets: {} });
export const setupOverlayPath = (dataDir: string) => join(dataDir, 'desktop-setup.json');
/** 桌面直接填写 Key 时，该连接使用的托管变量名；保存与读取两侧共用。 */
export const managedKeyEnv = (connectionId: string) => `AGENT_OS_CONNECTION_${connectionId.replace(/-/g, '_').toUpperCase()}_KEY`;
/** 桌面直接填写 GitLab 项目令牌时，该项目使用的托管变量名（D23）；保存与读取两侧共用。 */
export const managedGitlabTokenEnv = (projectId: string) => `AGENT_OS_GITLAB_${projectId.replace(/-/g, '_').toUpperCase()}_TOKEN`;

export function readSetupOverlay(dataDir: string): SetupOverlay {
  try {
    const value = JSON.parse(readFileSync(setupOverlayPath(dataDir), 'utf8')) as SetupOverlay;
    if (typeof value.revision !== 'string' || !Array.isArray(value.connections) || !Array.isArray(value.agents)
      || !Array.isArray(value.projects) || !value.secrets || typeof value.secrets !== 'object' || Array.isArray(value.secrets)
      || Object.values(value.secrets).some(secret => typeof secret !== 'string')) throw new Error('invalid');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty();
    throw new Error('桌面接入配置无法读取，请检查核心数据目录中的 desktop-setup.json');
  }
}

/** 覆盖只替换同 ID 的对象，不触碰原配置中未被接入界面编辑的其他字段。 */
export function mergeSetupOverlay(base: Record<string, unknown>, overlay: SetupOverlay): Record<string, unknown> {
  const merged = { ...base };
  for (const key of ['connections', 'agents', 'projects'] as const) {
    const entries = (Array.isArray(base[key]) ? base[key] as Array<Record<string, unknown>> : []).map(entry => ({ ...entry }));
    for (const override of overlay[key]) {
      const index = entries.findIndex(entry => entry.id === override.id);
      if (index < 0) entries.push({ ...override });
      else entries[index] = { ...entries[index], ...override };
      const target = entries[index < 0 ? entries.length - 1 : index];
      // null 是桌面覆盖层的显式清除标记；旧 JSON 项目配置本身的语义不变。
      if (key === 'agents') for (const field of ['projects', 'connectionId', 'smallModel']) if (target[field] === null) delete target[field];
      if (key === 'connections') for (const field of ['baseUrl', 'auth']) if (target[field] === null) delete target[field];
      if (key === 'projects') for (const field of ['issues', 'repository', 'workspaceDir', 'worktree']) if (target[field] === null) delete target[field];
    }
    merged[key] = entries;
  }
  return merged;
}

/** 对配置文件或覆盖文件的并发修改做乐观检查；只比较文件元数据及覆盖版本。 */
export function setupRevision(configPath: string, overlay: SetupOverlay): string {
  const stat = statSync(resolve(configPath), { bigint: true });
  return `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${overlay.revision}`;
}

/** 单文件原子写入，避免凭证与连接配置只保存一半。 */
export function writeSetupOverlay(dataDir: string, overlay: SetupOverlay): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = setupOverlayPath(dataDir);
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(overlay, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 临时文件可能从未创建 */ }
    throw error;
  }
}
