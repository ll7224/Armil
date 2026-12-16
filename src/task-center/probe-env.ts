/**
 * 本机 CLI 发现、版本探测与受控安装共享的 PATH / 执行环境唯一真源。
 *
 * 解决此前 CliScanner（搜路径补 ~/.bun/bin 但执行 --version 仍用原始 launchd PATH）
 * 与 CliInstallManager 各自拼装 PATH 导致 `#!/usr/bin/env bun` 等脚本报 exit 127 的分裂问题。
 */
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

export interface HostSearchDirOptions {
  platform?: NodeJS.Platform;
  /** 是否追加当前 Node 可执行文件所在目录（默认在未传自定义 env 时开启） */
  includeExecDir?: boolean;
  /** 是否在末尾追加 /usr/bin 与 /bin（用于子进程执行环境与安装器查找） */
  includeSystemFallback?: boolean;
  /** 是否将 ~/.local/bin 置于 PATH 之前（CLI 候选发现优先独立安装版；执行环境与安装器优先尊重显式 PATH） */
  preferLocalBin?: boolean;
}

/**
 * 构建本机 CLI 工具链统一搜索目录列表（按优先级去重）。
 */
export function buildHostSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  options: HostSearchDirOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const home = env.HOME || env.USERPROFILE || homedir();
  const pathVal = env.PATH ?? (platform === 'win32' ? (env.Path ?? env.path) : undefined) ?? '';
  const rawPath = pathVal.split(delimiter).map(dir => dir.trim()).filter(Boolean);
  const execDir = options.includeExecDir && process.execPath ? dirname(process.execPath) : '';

  if (platform === 'win32') {
    const out = [...rawPath];
    if (execDir) out.push(execDir);
    return [...new Set(out.filter(Boolean))];
  }

  const localBin = join(home, '.local', 'bin');
  const dirs = [
    ...(options.preferLocalBin ? [localBin] : []),
    ...rawPath,
    ...(execDir ? [execDir] : []),
    ...(options.preferLocalBin ? [] : [localBin]),
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    ...(options.includeSystemFallback ? ['/usr/bin', '/bin'] : []),
  ];
  return [...new Set(dirs.filter(Boolean))];
}

/**
 * 构建 CLI 探测子进程（`--version` / 握手测试等）的统一执行环境：
 * 保持原始环境变量不变，将 PATH 扩充为与二进制发现一致的搜索目录（并兜底 /usr/bin:/bin），
 * 使 launchd 精简 PATH 下 `#!/usr/bin/env bun` / `node` / `python3` 等包装脚本也能正常执行。
 */
export function buildProbeEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<HostSearchDirOptions, 'includeSystemFallback'> = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const searchDirs = buildHostSearchDirs(env, {
    platform,
    includeExecDir: options.includeExecDir,
    includeSystemFallback: true,
  });
  return {
    ...env,
    PATH: searchDirs.join(delimiter),
  };
}
