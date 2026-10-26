import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/cli/codex-adapter.ts';

// Uses the installed Codex transport without starting a model turn or creating
// a real schedule. Removing MCP environment forwarding must break this test.
for (const resume of [false, true]) {
  test(`schedule MCP receives runtime context (${resume ? 'resume' : 'new'})`, { timeout: 120000 }, async () => {
    const requests = [];
    const api = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push({ body: JSON.parse(body), token: req.headers['x-api-token'] });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ notice: 'probe accepted' }));
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const cwd = await mkdtemp(join(tmpdir(), 'schedule-mcp-env-'));
    let child;
    try {
      const adapter = new CodexAdapter();
      const args = resume
        ? adapter.buildResumeArgs('probe', 'unused-session', 'argv')
        : adapter.buildArgs('probe', 'argv');
      const config = args.slice(0, args.indexOf('exec'));
      // Disable unrelated user MCP integrations in this test process only.
      const servers = JSON.parse(execFileSync('codex', ['mcp', 'list', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      const disabled = servers.flatMap(({ name }) => ['-c', `mcp_servers.${name}={command=${JSON.stringify(process.execPath)},enabled=false}`]);
      child = spawn('codex', [...disabled, ...config, 'app-server'], {
        cwd,
        env: {
          ...process.env,
          AGENT_OS_CHAT_ID: resume ? 'oc_resume_probe' : 'oc_new_probe',
          AGENT_OS_OWNER_OPEN_ID: 'ou_owner_probe',
          SCHEDULE_API_PORT: String(api.address().port),
          SCHEDULE_API_TOKEN: 'probe-token',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      let nextId = 0;
      const pending = new Map();
      child.on('exit', code => {
        for (const waiter of pending.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`Codex exited ${code}: ${stderr.slice(-2000)}`));
        }
        pending.clear();
      });
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        const message = JSON.parse(line);
        const waiter = pending.get(message.id);
        if (!waiter) return;
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
        else waiter.resolve(message.result);
      });
      // 首次列出 MCP 状态要等 agent_os 服务经 tsx 冷启动，完整测试并发时可能超过 15 秒。
      const rpc = (method, params, timeoutMs = 15000) => new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${method}`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
      await rpc('initialize', { clientInfo: { name: 'schedule-env-test', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
      const { thread } = await rpc('thread/start', { cwd, ephemeral: true });
      await rpc('mcpServerStatus/list', { threadId: thread.id }, 60000);
      const result = await rpc('mcpServer/tool/call', {
        threadId: thread.id, server: 'agent_os', tool: 'schedule_manage', arguments: { action: 'list' },
      });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(requests, [{
        body: { request: { action: 'list' }, chatId: resume ? 'oc_resume_probe' : 'oc_new_probe', creatorOpenId: 'ou_owner_probe' },
        token: 'probe-token',
      }]);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      await new Promise(resolve => api.close(resolve));
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
