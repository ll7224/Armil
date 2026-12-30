import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const json = (f, o) => writeFileSync(f, JSON.stringify(o), { mode: 0o600 });
const event = update => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'test', update } }) + '\n';
const filler = event({ sessionUpdate: 'session_info_update', title: 'x'.repeat(16300) });

/** 21 attempts, 58 rounds. Control files and logs shared by the core-only and browser probes. */
export function seedHistory(dataDir, worktreeDir, stage, agyPromptLine) {
  const at = '2026-12-12T12:00:00Z';
  const logs = [];
  let bytes = 0;
  function seed(attempt) {
    const dir = join(dataDir, 'control', stage.id + '-a' + attempt);
    const log = join(dataDir, 'logs', stage.id, 'attempt-' + attempt + '.log.gz');
    for (const sub of ['inbox', 'receipts']) mkdirSync(join(dir, sub), { recursive: true });
    json(join(dir, 'local.json'), { engine: 'agy', worktree: worktreeDir, controlDir: dir, isGitRepo: false,
      sessionId: 'test', accountId: 'fixture', permissionMode: 'default', startedAt: at,
      ...(attempt > 1 ? { resumedFrom: attempt - 1 } : {}) });
    json(join(dir, 'agy.json'), { ready: true, sessionId: 'test' });
    const count = attempt <= 16 ? 3 : 2;
    const offsets = {};
    const base = filler.repeat(attempt < 21 ? 704 : 3870);
    let length = Buffer.byteLength(base);
    const rows = [base];
    for (let seq = 1; seq <= count; seq++) {
      const text = '对比第 ' + attempt + ' 次执行的 ' + seq + ' 号结果';
      offsets[seq] = length;
      json(join(dir, 'inbox', seq + '.json'), { kind: 'prompt', method: 'session/prompt', text, seq, at,
        clientMessageId: 'input-' + attempt + '-' + seq, line: agyPromptLine(seq, 'test', text) });
      const steps = attempt >= 20 ? 260 : 46;
      for (let k = 0; k < steps; k++) {
        const line = event({ sessionUpdate: 'tool_call', toolCallId: 'step-' + seq + '-' + k, kind: 'execute',
          title: 'Check', status: 'completed', rawInput: { command: 'test' }, rawOutput: 'value '.repeat(800) });
        rows.push(line);
        length += Buffer.byteLength(line);
      }
      const last = event({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成 ' + attempt + '-' + seq + '\n状态：完成' } })
        + JSON.stringify({ jsonrpc: '2.0', id: seq, result: { stopReason: 'end_turn' } }) + '\n';
      rows.push(last);
      length += Buffer.byteLength(last);
    }
    json(join(dir, 'receipts', 'ack.json'), { seq: count, offsets });
    bytes += length;
    writeFileSync(log, gzipSync(rows.join(''), { level: 1 }), { mode: 0o600 });
    logs.push({ attempt, mtime: statSync(log).mtimeMs });
  }
  mkdirSync(worktreeDir);
  mkdirSync(join(dataDir, 'logs', stage.id), { recursive: true });
  for (let a = 1; a <= 21; a++) seed(a);
  return { logs, bytes };
}
