/**
 * 通用标准 ACP（Agent Client Protocol）协议工具与现场握手探针（MA-01）。
 *
 * 从 agy-live.ts 提纯出协议中立的 JSON-RPC 2.0 构造、v2→v1 协商、MCP 注入格式与权限模式映射，
 * 供所有 25+ 内置 ACP Preset、Antigravity、ACP Registry 与自定义 ACP 命令共用。
 */
import { spawn } from 'node:child_process';
import type { InlineImage } from '../../live-input.js';
import type { UnifiedCockpitPermissionMode } from '../../permission.js';
import type { AgentLaunchQuirks, DriverHandshakeResult } from '../types.js';

export const ACP_PROTOCOL_VERSION_V2 = 2;
export const ACP_PROTOCOL_VERSION_V1 = 1;

export interface AcpMcpStdioServerSpec {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export function acpRequestLine(id: number, method: string, params: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

export function acpNotificationLine(method: string, params: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', method, params });
}

export function acpInitializeLine(
  id: number,
  options: { protocolVersion?: number; clientName?: string; clientVersion?: string } = {},
): string {
  return acpRequestLine(id, 'initialize', {
    protocolVersion: options.protocolVersion ?? ACP_PROTOCOL_VERSION_V1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: {
      name: options.clientName ?? 'armil',
      version: options.clientVersion ?? '1.0.0',
    },
  });
}

export function acpSessionNewLine(
  id: number,
  cwd: string,
  mcpServers: readonly AcpMcpStdioServerSpec[] = [],
): string {
  return acpRequestLine(id, 'session/new', {
    cwd,
    mcpServers: [...mcpServers],
  });
}

export function acpSessionLoadLine(
  id: number,
  sessionId: string,
  cwd: string,
  mcpServers: readonly AcpMcpStdioServerSpec[] = [],
): string {
  return acpRequestLine(id, 'session/load', {
    sessionId,
    cwd,
    mcpServers: [...mcpServers],
  });
}

export function acpPromptLine(
  id: number,
  sessionId: string,
  text: string,
  images: readonly InlineImage[] = [],
): string {
  return acpRequestLine(id, 'session/prompt', {
    sessionId,
    prompt: [
      { type: 'text', text },
      ...images.map(image => ({ type: 'image', mimeType: image.mediaType, data: image.data })),
    ],
  });
}

export function acpCancelLine(sessionId: string): string {
  return acpNotificationLine('session/cancel', { sessionId });
}

export function acpSetModeLine(id: number, sessionId: string, modeId: string): string {
  return acpRequestLine(id, 'session/set_mode', { sessionId, modeId });
}

export function acpSetConfigOptionLine(
  id: number,
  sessionId: string,
  configId: string,
  value: string,
): string {
  return acpRequestLine(id, 'session/set_config_option', { sessionId, configId, value });
}

export function acpSetModelLine(id: number, sessionId: string, modelId: string): string {
  return acpRequestLine(id, 'session/set_model', { sessionId, modelId });
}

/** 将 Armil 统一三档权限模式映射为目标 ACP Agent 方言模式名 */
export function mapPermissionToAcpMode(
  mode: UnifiedCockpitPermissionMode,
  quirks?: AgentLaunchQuirks,
): string {
  const override = quirks?.permissionModeMap?.[mode];
  if (override) return override;
  if (mode === 'bypassPermissions') return 'bypassPermissions';
  if (mode === 'default') return 'default';
  return 'auto';
}

/**
 * 对任意本地 ACP 命令执行轻量一次握手探针（仅发 initialize，不创建会话、不消耗 token），
 * 支持 ACP v2 探测并自动回退 v1（借鉴 T3 Code），用于自定义 ACP 与「测试连接」验活。
 */
export async function probeAcpHandshake(options: {
  command: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  preferredVersion?: 'auto' | 'v1' | 'v2';
}): Promise<DriverHandshakeResult> {
  const startedAt = Date.now();
  const [bin, ...args] = options.command;
  if (!bin) {
    return { ok: false, protocol: 'acp', latencyMs: 0, message: '命令不能为空' };
  }
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 4_000, 15_000));
  const tryVersion = (version: number): Promise<{ ok: boolean; errorCode?: number; result?: Record<string, unknown>; errorMessage?: string }> =>
    new Promise(resolve => {
      let settled = false;
      let buffer = '';
      let stderrTail = '';
      let child: ReturnType<typeof spawn> | undefined;
      const killProbeTree = () => {
        if (!child) return;
        const pid = child.pid;
        const useGroup = process.platform !== 'win32' && typeof pid === 'number' && pid > 0;
        try {
          if (useGroup) process.kill(-pid, 'SIGTERM');
          else child.kill('SIGTERM');
        } catch {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
        if (useGroup) {
          const killer = setTimeout(() => {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
          }, 500);
          killer.unref();
        }
      };
      const done = (payload: { ok: boolean; errorCode?: number; result?: Record<string, unknown>; errorMessage?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killProbeTree();
        resolve(payload);
      };
      const timer = setTimeout(() => done({ ok: false, errorMessage: `ACP 握手超时（${timeoutMs}ms）` }), timeoutMs);
      try {
        child = spawn(bin, args, {
          cwd: options.cwd ?? process.cwd(),
          env: options.env ?? process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (error) {
        done({ ok: false, errorMessage: `无法启动进程：${(error as Error).message}` });
        return;
      }
      child.on('error', err => done({ ok: false, errorMessage: `启动失败：${err.message}` }));
      child.on('exit', code => {
        if (!settled) {
          const detail = stderrTail.trim().slice(-200);
          done({ ok: false, errorMessage: detail ? `进程异常退出（code ${code ?? '?'}）：${detail}` : `进程提前退出（code ${code ?? '?'}）` });
        }
      });
      child.stderr?.on('data', chunk => {
        stderrTail = (stderrTail + String(chunk)).slice(-1024);
      });
      child.stdout?.on('data', chunk => {
        buffer += String(chunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('{')) continue;
          let msg: { id?: unknown; result?: Record<string, unknown>; error?: { code?: number; message?: unknown } };
          try { msg = JSON.parse(line) as typeof msg; } catch { continue; }
          if (msg.id !== 1) continue;
          if (msg.error) {
            done({
              ok: false,
              errorCode: typeof msg.error.code === 'number' ? msg.error.code : undefined,
              errorMessage: typeof msg.error.message === 'string' ? msg.error.message : 'ACP initialize 返回错误',
            });
            return;
          }
          if (msg.result && typeof msg.result === 'object') {
            done({ ok: true, result: msg.result });
            return;
          }
        }
      });
      try {
        child.stdin?.write(`${acpInitializeLine(1, { protocolVersion: version })}\n`);
      } catch (error) {
        done({ ok: false, errorMessage: `写入握手请求失败：${(error as Error).message}` });
      }
    });

  const versions = options.preferredVersion === 'v1'
    ? [ACP_PROTOCOL_VERSION_V1]
    : options.preferredVersion === 'v2'
      ? [ACP_PROTOCOL_VERSION_V2]
      : [ACP_PROTOCOL_VERSION_V2, ACP_PROTOCOL_VERSION_V1];

  let lastErr = 'ACP 握手失败';
  for (const ver of versions) {
    const attempt = await tryVersion(ver);
    if (attempt.ok && attempt.result) {
      const res = attempt.result;
      const agentInfo = (res.agentInfo && typeof res.agentInfo === 'object' ? res.agentInfo : {}) as Record<string, unknown>;
      const agentCaps = (res.agentCapabilities && typeof res.agentCapabilities === 'object' ? res.agentCapabilities : {}) as Record<string, unknown>;
      const promptCaps = (agentCaps.promptCapabilities && typeof agentCaps.promptCapabilities === 'object' ? agentCaps.promptCapabilities : {}) as Record<string, unknown>;
      const negotiatedVer = typeof res.protocolVersion === 'number' || typeof res.protocolVersion === 'string'
        ? `v${String(res.protocolVersion).replace(/^v/i, '')}`
        : `v${ver}`;
      const agentName = typeof agentInfo.name === 'string' ? agentInfo.name : undefined;
      const agentVersion = typeof agentInfo.version === 'string' ? agentInfo.version : undefined;
      const latencyMs = Date.now() - startedAt;
      return {
        ok: true,
        protocol: 'acp',
        protocolVersion: negotiatedVer,
        ...(agentName ? { agentName } : {}),
        ...(agentVersion ? { agentVersion } : {}),
        binaryPath: bin,
        supportsHostApproval: true,
        supportsMcp: agentCaps.mcpCapabilities !== undefined ? Boolean(agentCaps.mcpCapabilities) : true,
        supportsImages: promptCaps.image === true,
        latencyMs,
        message: `ACP ${negotiatedVer} 握手成功${agentName ? ` · ${agentName}${agentVersion ? ` ${agentVersion}` : ''}` : ''}（${latencyMs}ms）`,
      };
    }
    if (attempt.errorMessage) lastErr = attempt.errorMessage;
  }

  return {
    ok: false,
    protocol: 'acp',
    binaryPath: bin,
    latencyMs: Date.now() - startedAt,
    message: lastErr,
  };
}
