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
