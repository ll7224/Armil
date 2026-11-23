#!/usr/bin/env node
/** P3 的真实模型状态行核实。显式 --live 才调用用户当前配置的模型；不加载 MCP、不提供工具。 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.argv.includes('--live')) throw new Error('本探针调用真实模型。确认后加 --live。');
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agent-os-cockpit-status-')));
const cases = [
  { prompt: '计算 1+1，给出答案。', expected: '完成' },
  { prompt: '帮我给变量命名，但我还没有提供变量的用途。先问我它的用途，等我回答，不要猜。', expected: '等你回答' },
  { prompt: '变量记录购物车中商品的数量。给一个英文变量名，任务到此结束。', expected: '完成' },
  { prompt: '再给另一个变量命名。我还没有告诉你它的用途，请先问用途，等我回答。', expected: '等你回答' },
];
const env = { ...process.env };
delete env.CLAUDECODE;
delete env.CLAUDE_CODE_ENTRYPOINT;
const cli = spawn(process.env.CLAUDE_BIN || 'claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--permission-mode', 'auto', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--append-system-prompt', '停下来时最后一行写 `状态：完成` 或 `状态：等你回答`。'], { cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'] });
let pending;
let buffer = '';
let stderr = '';
const results = [];
const exit = new Promise((resolve, reject) => {
  cli.once('error', reject);
  cli.once('exit', (code, signal) => {
    pending?.reject(new Error(`Claude exited: code=${code} signal=${signal}; ${stderr.slice(-1000)}`));
    resolve({ code, signal });
  });
});
cli.stdin.on('error', error => pending?.reject(error));
cli.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
cli.stdout.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'result') pending?.resolve(event);
    if (event.type === 'control_request') {
      cli.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
        response: { behavior: 'deny', message: 'This status-only probe does not use tools.' } } })}\n`);
    }
  }
});
try {
  for (const [index, item] of cases.entries()) {
    const event = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Status turn ${index + 1} timed out`)), 60_000);
      pending = { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } };
      cli.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: item.prompt }] },
        parent_tool_use_id: null, session_id: '' })}\n`);
    });
    pending = undefined;
    assert.equal(event.is_error, false);
    const lastLine = event.result?.trimEnd().split('\n').at(-1);
    results.push({ turn: index + 1, expected: item.expected, lastLine });
    assert.equal(lastLine, `状态：${item.expected}`);
    console.log(`PASS turn ${index + 1}: ${lastLine}`);
  }
  cli.stdin.end();
  const closed = await Promise.race([exit, delay(10_000, undefined, { ref: false }).then(() => { throw new Error('Claude did not exit'); })]);
  assert.equal(closed.code, 0);
  const report = { date: new Date().toISOString(), version: execFileSync(process.env.CLAUDE_BIN || 'claude', ['--version'], { encoding: 'utf8' }).trim(),
    directory, live: true, toolAccess: false, results };
  const outputAt = process.argv.indexOf('--output');
  if (outputAt >= 0) {
    assert.ok(process.argv[outputAt + 1], '--output requires a path');
    writeFileSync(process.argv[outputAt + 1], `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (cli.exitCode === null && cli.signalCode === null) {
    cli.kill('SIGTERM');
    await Promise.race([exit, delay(3000, undefined, { ref: false })]);
    if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
  }
}
