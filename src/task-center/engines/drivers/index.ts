/**
 * 协议驱动注册描述符（MA-01）。
 *
 * 将 Claude / Codex / Universal ACP / Pi RPC 四个协议内核统一建模，
 * 供执行器与探针按 protocol 路由分发，消除散落各处的硬编码三家判断。
 */
import type { EngineProtocol } from '../types.js';
import { probeAcpHandshake } from './acp-driver.js';

export interface ProtocolDriverMeta {
  protocol: EngineProtocol;
  displayName: string;
  supportsHandshakeProbe: boolean;
}

export const PROTOCOL_DRIVER_REGISTRY: Readonly<Record<EngineProtocol, ProtocolDriverMeta>> = {
  'claude-stream': {
    protocol: 'claude-stream',
    displayName: 'Claude Code Native Stream',
    supportsHandshakeProbe: false,
  },
  'codex-rpc': {
    protocol: 'codex-rpc',
    displayName: 'Codex App-Server RPC',
    supportsHandshakeProbe: false,
  },
  acp: {
    protocol: 'acp',
    displayName: 'Agent Client Protocol (ACP)',
    supportsHandshakeProbe: true,
  },
  'pi-rpc': {
    protocol: 'pi-rpc',
    displayName: 'Pi / OMP JSONL RPC',
    supportsHandshakeProbe: true,
  },
};

export function getProtocolDriverMeta(protocol: EngineProtocol): ProtocolDriverMeta {
  return PROTOCOL_DRIVER_REGISTRY[protocol];
}

export {
  ACP_PROTOCOL_VERSION_V1,
  ACP_PROTOCOL_VERSION_V2,
  acpCancelLine,
  acpInitializeLine,
  acpNotificationLine,
  acpPromptLine,
  acpRequestLine,
  acpSessionLoadLine,
  acpSessionNewLine,
  acpSetConfigOptionLine,
  acpSetModelLine,
  acpSetModeLine,
  mapPermissionToAcpMode,
  probeAcpHandshake,
  type AcpMcpStdioServerSpec,
} from './acp-driver.js';

export {
  PI_RPC_STATE_FILE,
  PI_THINKING_LEVELS,
  PiRpcDriver,
  createPiRpcReplayParser,
  parsePiCommandSeq,
  piAbortLine,
  piApprovalLine,
  piCommandId,
  piPermissionRequest,
  piPromptLine,
  piRequestLine,
  piSetModelLine,
  piSetThinkingLevelLine,
  piSwitchSessionLine,
  piTurnSignal,
  probePiRpcHandshake,
  readPiRpcState,
  splitPiModelSpec,
  type PiModelOption,
  type PiRpcState,
} from './pi-rpc-driver.js';
