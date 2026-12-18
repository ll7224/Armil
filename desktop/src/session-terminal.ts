import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './credentials.js';

export interface TerminalSession {
  engine: 'claude-code' | 'codex' | 'agy';
  worktree: string;
  sessionId: string;
}

export interface SessionTerminal {
  available: boolean;
  open(session: TerminalSession): Promise<void>;
}

/** The native command constructs the resume command; the WebView cannot pass shell code. */
export function desktopSessionTerminal(): SessionTerminal {
  return { available: inTauri(), open: ({ engine, worktree, sessionId }) => invoke<void>('open_session_terminal', { engine, worktree, sessionId }) };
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
  };
}
