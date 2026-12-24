import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './credentials.js';
import type { TerminalAppId } from './native-open.js';

export interface TerminalSession {
  engine: 'claude-code' | 'codex' | 'agy';
  worktree: string;
  sessionId: string;
  cwdRelative?: string;
}

export type TerminalResult = { status: 'nativeResume' } | { status: 'copyOnly'; command: string; message: string };
export type TerminalRequest = TerminalSession & { terminalApp?: TerminalAppId };

export interface SessionTerminal {
  available: boolean;
  open(session: TerminalSession): Promise<void>;
  openWithResult?(session: TerminalRequest): Promise<TerminalResult>;
}

/** The native command constructs the resume command; the WebView cannot pass shell code. */
export function desktopSessionTerminal(): SessionTerminal {
  const openWithResult = async ({ engine, worktree, sessionId, cwdRelative, terminalApp }: TerminalRequest) => {
    if (!inTauri()) throw new Error('只有 Armil App 里才能在终端中续接会话');
    return invoke<TerminalResult>('open_session_terminal', {
      engine, worktree, sessionId,
      ...(cwdRelative !== undefined ? { cwdRelative } : {}),
      ...(terminalApp !== undefined ? { terminalApp } : {}),
    });
  };
  return {
    available: inTauri(),
    async open(session) { await openWithResult(session); },
    openWithResult,
  };
}

/**
 * 按当前连接是否为本机同机核心动态收口原生终端能力：
 * 远端 Mac 或未确认的端口转发连接上绝不把远端路径喂给本机 Terminal.app。
 */
export function scopedSessionTerminal(base: SessionTerminal, isLocal: () => boolean): SessionTerminal {
  return {
    get available(): boolean {
      return Boolean(base.available && isLocal());
    },
    async open(session: TerminalSession): Promise<void> {
      if (!isLocal()) {
        throw new Error('远端主机不支持直接打开本机终端');
      }
      return base.open(session);
    },
    openWithResult: base.openWithResult && (async session => {
      if (!isLocal()) throw new Error('远端主机不支持直接打开本机终端');
      if (!base.available) throw new Error('当前环境不支持选择续接终端');
      return base.openWithResult!(session);
    }),
  };
}
