/**
 * 驾驶舱托管账号受限密钥存储（AP-01）。
 *
 * 沿用 setup-overrides.ts 的原子写入规范：
 * - 密钥保存在 <dataDir>/cockpit-account-secrets.json（0600），绝不进入 SQLite、日志或 HTTP/SSE 响应；
 * - 仅保存用户手填的 API Key / 中转 Key 及敏感请求头，OAuth 令牌由各 CLI 原生存于各自隔离目录；
 * - 写入采用同目录 wx 临时文件 + renameSync，避免半写损坏。
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AccountSecretEntry {
  apiKey?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

interface AccountSecretsFile {
  version: 1;
  secrets: Record<string, AccountSecretEntry>;
}

export const ACCOUNT_SECRETS_FILENAME = 'cockpit-account-secrets.json';

export function accountSecretsPath(dataDir: string): string {
  return join(dataDir, ACCOUNT_SECRETS_FILENAME);
}

export function accountSecretRefFor(accountId: string): string {
  return `acct:${accountId}`;
}

function normalizeEntry(raw: unknown): AccountSecretEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const apiKey = typeof obj.apiKey === 'string' && obj.apiKey.length > 0 ? obj.apiKey : undefined;
  const dictionary = (value: unknown): Record<string,string> | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const entries = Object.entries(value).filter((pair): pair is [string,string] => typeof pair[1] === 'string' && Boolean(pair[0].trim()));
    return entries.length ? Object.fromEntries(entries) : undefined;
  };
  const headers = dictionary(obj.headers), env = dictionary(obj.env);
  if (!apiKey && !headers && !env) return undefined;
  return { ...(apiKey ? {apiKey} : {}), ...(headers ? {headers} : {}), ...(env ? {env} : {}) };
}

export function readAccountSecrets(dataDir: string): Record<string, AccountSecretEntry> {
  const file = accountSecretsPath(dataDir);
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<AccountSecretsFile>;
    if (!parsed || typeof parsed !== 'object' || !parsed.secrets || typeof parsed.secrets !== 'object' || Array.isArray(parsed.secrets)) {
      throw new Error('invalid');
    }
    const result: Record<string, AccountSecretEntry> = {};
    for (const [key, value] of Object.entries(parsed.secrets)) {
      const normalized = normalizeEntry(value);
      if (normalized) result[key] = normalized;
    }
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('驾驶舱账号密钥文件无法读取，请检查数据目录中的 cockpit-account-secrets.json');
  }
}

export function writeAccountSecrets(dataDir: string, secrets: Record<string, AccountSecretEntry>): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = accountSecretsPath(dataDir);
  const tmp = `${file}.${randomUUID()}.tmp`;
  const payload: AccountSecretsFile = { version: 1, secrets };
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try { chmodSync(tmp, 0o600); } catch { /* ignore platforms without chmod */ }
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore missing tmp */ }
    throw error;
  }
}

export function getAccountSecret(dataDir: string, secretRef?: string | null): AccountSecretEntry | undefined {
  if (!secretRef) return undefined;
  return readAccountSecrets(dataDir)[secretRef];
}

export function setAccountSecret(dataDir: string, secretRef: string, entry: AccountSecretEntry): void {
  const normalized = normalizeEntry(entry);
  const current = readAccountSecrets(dataDir);
  if (!normalized) {
    if (secretRef in current) {
      delete current[secretRef];
      writeAccountSecrets(dataDir, current);
    }
    return;
  }
  current[secretRef] = normalized;
  writeAccountSecrets(dataDir, current);
}

export function deleteAccountSecret(dataDir: string, secretRef?: string | null): void {
  if (!secretRef) return;
  const current = readAccountSecrets(dataDir);
  if (!(secretRef in current)) return;
  delete current[secretRef];
  writeAccountSecrets(dataDir, current);
}

export function hasAccountSecret(dataDir: string, secretRef?: string | null): boolean {
  const entry = getAccountSecret(dataDir, secretRef);
  return Boolean(entry);
}

/** 校验密钥值不含控制字符或换行 */
export function validateSecretValue(value: string, fieldName = 'API Key'): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 8192 || /[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${fieldName} 格式无效`);
  }
  return trimmed;
}

/** 脱敏可能包含已知密钥的文本 */
export function redactAccountSecrets(text: string, dataDir: string): string {
  let out = text;
  try {
    const secrets = readAccountSecrets(dataDir);
    for (const entry of Object.values(secrets)) {
      if (entry.apiKey && entry.apiKey.length >= 6) {
        out = out.split(entry.apiKey).join('***');
      }
      for (const values of [entry.headers, entry.env]) {
        for (const val of Object.values(values ?? {})) {
          if (val.length >= 6) out = out.split(val).join('***');
        }
      }
    }
  } catch { /* best-effort redaction */ }
  return out;
}
