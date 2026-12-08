/**
 * macOS 系统代理自动发现与子进程环境变量补齐。
 *
 * 背景：
 * 后台常驻 Core（如 launchd / LaunchAgent）不会加载用户的 ~/.zshrc，进程环境变量里通常没有
 * HTTP_PROXY / HTTPS_PROXY / ALL_PROXY。未开启 TUN 模式时，Go / Node / Rust 等本机 CLI 子进程
 * （如 `agy acp`、`agy -p /usage`、`claude`、`codex` 与 OAuth 登录流）如果不显式携带代理环境变量，
 * 就会走直连出口，可能导致地区敏感账号被上游判定为直连地区。
 *
 * 原则：
 * - 若调用方或父环境已显式声明任何代理变量（包含刻意设为空串 `""` 关闭代理的场景），严格尊重调用方、绝不覆盖；
 * - 仅在 macOS 且未设置 `AGENT_OS_DISABLE_SYSTEM_PROXY=1` 时，通过 `/usr/sbin/scutil --proxy` 轻量读取系统代理并缓存 5 秒；
 * - 始终补全本机回环 `NO_PROXY`（localhost / 127.0.0.1 / ::1 / .local）并合并系统 ExceptionsList，避免本地 Core / 回调流量被代理劫持。
 */
import { execFileSync } from 'node:child_process';

const SCUTIL_PATH = '/usr/sbin/scutil';
const SCUTIL_TIMEOUT_MS = 1_500;
const SYSTEM_PROXY_CACHE_TTL_MS = 5_000;
const SAFE_PROXY_HOST_RE = /^[A-Za-z0-9._:[\]-]+$/;
const SAFE_NO_PROXY_ENTRY_RE = /^[A-Za-z0-9._:/[\]-]+$/;
const DEFAULT_NO_PROXY_ENTRIES = ['localhost', '127.0.0.1', '::1', '.local'] as const;
const EXPLICIT_PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
] as const;

export interface SystemProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy: string;
}

function formatProxyHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || !SAFE_PROXY_HOST_RE.test(trimmed)) return '';
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
}

function normalizeNoProxyEntry(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '<local>') return undefined;
  const normalized = trimmed.startsWith('*.') ? trimmed.slice(1) : trimmed;
  if (!normalized || !SAFE_NO_PROXY_ENTRY_RE.test(normalized)) return undefined;
  return normalized;
}

function mergeNoProxy(existing: string | undefined, extras: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (entry: string | undefined) => {
    if (!entry) return;
    const norm = normalizeNoProxyEntry(entry);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };
  for (const item of DEFAULT_NO_PROXY_ENTRIES) push(item);
  if (existing) {
    for (const part of existing.split(',')) push(part);
  }
  for (const item of extras) push(item);
  return out.join(',');
}

/** 纯函数解析 macOS `scutil --proxy` 输出，提取已启用的 HTTP / HTTPS / SOCKS 代理与 ExceptionsList */
export function parseMacScutilProxy(output: string): SystemProxyConfig | undefined {
  if (!output?.trim()) return undefined;
  const scalars = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line);
      if (itemMatch) {
        const entry = normalizeNoProxyEntry(itemMatch[1]);
        if (entry) exceptions.push(entry);
      }
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kvMatch) {
      scalars.set(kvMatch[1], kvMatch[2].trim());
    }
  }

  let httpProxy: string | undefined;
  if (scalars.get('HTTPEnable') === '1') {
    const host = formatProxyHost(scalars.get('HTTPProxy') ?? '');
    const port = parsePort(scalars.get('HTTPPort'));
    if (host && port) httpProxy = `http://${host}:${port}`;
  }

  let httpsProxy: string | undefined;
  if (scalars.get('HTTPSEnable') === '1') {
    const host = formatProxyHost(scalars.get('HTTPSProxy') ?? '');
    const port = parsePort(scalars.get('HTTPSPort'));
    if (host && port) httpsProxy = `http://${host}:${port}`;
  }

  let allProxy: string | undefined;
  if (scalars.get('SOCKSEnable') === '1') {
    const host = formatProxyHost(scalars.get('SOCKSProxy') ?? '');
    const port = parsePort(scalars.get('SOCKSPort'));
    if (host && port) allProxy = `socks5://${host}:${port}`;
  }

  // 与常规 macOS 代理习惯保持一致：只开启了 HTTP 或 HTTPS 其中之一时互为回退，防止另一协议裸连
  if (!httpsProxy && httpProxy) httpsProxy = httpProxy;
  if (!httpProxy && httpsProxy) httpProxy = httpsProxy;

  if (!httpProxy && !httpsProxy && !allProxy) return undefined;

  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(allProxy ? { allProxy } : {}),
    noProxy: mergeNoProxy(undefined, exceptions),
  };
}

let cachedProxy: { checkedAt: number; value: SystemProxyConfig | undefined } | undefined;

export function clearSystemProxyCache(): void {
  cachedProxy = undefined;
}

function readMacScutilProxySync(): string | undefined {
  try {
    return execFileSync(SCUTIL_PATH, ['--proxy'], {
      encoding: 'utf8',
      timeout: SCUTIL_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

export function detectSystemProxySync(options?: {
  platform?: NodeJS.Platform;
  readScutil?: () => string | undefined;
  now?: () => number;
  bypassCache?: boolean;
}): SystemProxyConfig | undefined {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') return undefined;
  const customReader = options?.readScutil;
  if (customReader || options?.bypassCache) {
    const raw = (customReader ?? readMacScutilProxySync)();
    return raw ? parseMacScutilProxy(raw) : undefined;
  }
  const nowMs = (options?.now ?? Date.now)();
  if (cachedProxy && nowMs - cachedProxy.checkedAt < SYSTEM_PROXY_CACHE_TTL_MS) {
    return cachedProxy.value;
  }
  const raw = readMacScutilProxySync();
  const value = raw ? parseMacScutilProxy(raw) : undefined;
  cachedProxy = { checkedAt: nowMs, value };
  return value;
}

function hasExplicitProxyConfig(env: NodeJS.ProcessEnv): boolean {
  return EXPLICIT_PROXY_ENV_KEYS.some(key => Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined);
}

/**
 * 为本机 CLI 子进程补齐 macOS 系统代理环境变量（HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY）。
 * - 若 env 已显式提供（或刻意置空）任意代理变量，直接返回原 env 副本，绝不覆盖；
 * - 若 env.AGENT_OS_DISABLE_SYSTEM_PROXY === '1'，直接跳过自动注入。
 */
export function withSystemProxyEnv(
  env: NodeJS.ProcessEnv,
  options?: {
    platform?: NodeJS.Platform;
    readScutil?: () => string | undefined;
    now?: () => number;
    bypassCache?: boolean;
  },
): NodeJS.ProcessEnv {
  if (env.AGENT_OS_DISABLE_SYSTEM_PROXY === '1' || env.AGENT_OS_DISABLE_SYSTEM_PROXY === 'true') {
    return { ...env };
  }
  if (hasExplicitProxyConfig(env)) {
    return { ...env };
  }
  const detected = detectSystemProxySync(options);
  if (!detected) return { ...env };
  const mergedNoProxy = mergeNoProxy(env.NO_PROXY ?? env.no_proxy, detected.noProxy.split(','));
  return {
    ...env,
    ...(detected.httpProxy ? { HTTP_PROXY: detected.httpProxy, http_proxy: detected.httpProxy } : {}),
    ...(detected.httpsProxy ? { HTTPS_PROXY: detected.httpsProxy, https_proxy: detected.httpsProxy } : {}),
    ...(detected.allProxy ? { ALL_PROXY: detected.allProxy, all_proxy: detected.allProxy } : {}),
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
  };
}
