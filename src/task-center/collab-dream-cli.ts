/** 隔离的单轮文本调用。仅通过本机 CLI 使用其原生登录，绝不把提示词、凭证放进 argv 或错误日志。 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { managedAccountDir } from './account-isolation.js';
import { claudeLoginIdentity, codexLoginIdentity } from './account-auth.js';
import { createDefaultAgyAuthAdapter, withAgyIsolatedEnv } from './agy-auth.js';
import type { LocalAccountRecord } from './engine-account-registry.js';
import { buildRuntimeEnvForBinary } from './probe-env.js';
import type { ReflectorInvokeResult } from './collab-dream-runner.js';
import type { Route } from './collaboration-v3.js';

interface ProcessResult { stdout: string; stderr: string; success: boolean }
interface CommandContext { bin: string; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal }

function runCli(ctx: CommandContext, args: string[], input = ''): Promise<ProcessResult> {
  const { bin, cwd, env, signal } = ctx;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const detached = process.platform !== 'win32';
    const child = spawn(bin, args, { cwd, env, detached, stdio: 'pipe', windowsHide: true });
    let stdout = '', stderr = '';
    let fault: string | undefined;
    const stop = (reason: string) => {
      if (fault) return;
      fault = reason;
      if (detached && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
      } else child.kill('SIGKILL');
    };
    const abort = () => stop('反思已停止');
    const timer = setTimeout(() => stop('订阅 CLI 响应超时'), input ? 120_000 : 10_000);
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 2_000_000) stop('反思输出过长');
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.on('error', () => stop('无法启动订阅 CLI'));
    child.on('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (fault) reject(new Error(fault));
      else resolve({ stdout, stderr, success: code === 0 });
    });
    child.stdin.on('error', () => { /* CLI 提前关闭时以 close 的退出状态为准 */ });
    child.stdin.end(input);
  });
}

function tokens(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** 三种官方 CLI 的最终消息及用量口径不同；不能把诊断、工具结果或中间思考当成反思计划。 */
function readResult(engine: string, result: ProcessResult): ReflectorInvokeResult {
  let text = '', inputTokens: number | undefined, outputTokens: number | undefined;
  let complete = false;
  try {
    if (engine === 'claude-code') {
      const out = JSON.parse(result.stdout);
      if (out.type === 'result' && !out.is_error) {
        text = out.result;
        complete = true;
      }
      const usage = out.usage;
      inputTokens = tokens(usage?.input_tokens);
      if (inputTokens !== undefined) inputTokens += (tokens(usage.cache_read_input_tokens) ?? 0) + (tokens(usage.cache_creation_input_tokens) ?? 0);
      outputTokens = tokens(usage?.output_tokens);
    } else {
      for (const line of result.stdout.split('\n')) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (engine === 'codex') {
          if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text;
          if (event.type !== 'turn.completed') continue;
          complete = true;
          inputTokens = tokens(event.usage?.input_tokens);
          outputTokens = tokens(event.usage?.output_tokens);
        } else if (event.event === 'result') {
          complete = event.result?.status === 'SUCCESS';
          text = event.result?.response;
          inputTokens = tokens(event.result?.usage?.input_tokens);
          outputTokens = tokens(event.result?.usage?.output_tokens);
        }
      }
    }
  } catch { complete = false; }
  const error = !result.success || !complete || typeof text !== 'string' || !text.trim()
    ? '订阅 CLI 未返回有效结果，请在 Agent 接入中心检查登录、额度和 CLI 版本' : undefined;
  return { text: error ? '' : text, inputTokens, outputTokens, error };
}

// 只接受原生启动形式，不将会话级附加参数（含自定义 provider、中转或放权开关）带入 Dream。
const nativeCommands = new Map([['codex', 'app-server'], ['claude-code', ''], ['agy', 'acp']]);
export function dreamBinary(engine: string, command?: readonly string[]): string | undefined {
  if (!command?.[0] || !nativeCommands.has(engine)) return undefined;
  if (command.length === 1 || (command.length === 2 && command[1] === nativeCommands.get(engine))) return command[0];
  return undefined;
}

const claudeIsolation = ['--safe-mode', '--setting-sources', ''];
const agySettings = JSON.stringify({
  toolPermission: 'strict',
  permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] },
});

export async function runSubscriptionCli(input: {
  account: LocalAccountRecord; bin: string; dataDir: string; hostEnv: NodeJS.ProcessEnv;
  route: Route; prompt: string; signal: AbortSignal; beforeSend: () => boolean;
}): Promise<ReflectorInvokeResult | undefined> {
  const { account, bin, dataDir, hostEnv, route, prompt, signal, beforeSend } = input;
  const { engine, model, effort } = route;
  const root = mkdtempSync(join(tmpdir(), 'armil-dream-'));
  const cwd = join(root, 'empty');
  try {
    mkdirSync(cwd, { mode: 0o700 });
    const accountDir = account.kind === 'oauth' ? managedAccountDir(dataDir, account) : undefined;
    // 白名单而非从核心进程继承：不加载引擎自定义环境、账号 extraEnv、API Key 或代理商 URL。
    const env: NodeJS.ProcessEnv = {
      PATH: buildRuntimeEnvForBinary(bin, hostEnv).PATH,
      HOME: hostEnv.HOME || homedir(), TMPDIR: root, LANG: hostEnv.LANG || 'en_US.UTF-8',
    };
    const ctx = { bin, cwd, env, signal };
    const opts = [
      ...(model === 'default' ? [] : ['--model', model]),
      ...(effort ? ['--effort', effort] : []),
    ];
    const send = async (args: string[], data: string, runEnv = env) => {
      if (signal.aborted || !beforeSend()) return undefined;
      return readResult(engine, await runCli({ ...ctx, env: runEnv }, args, data));
    };
    if (engine === 'codex') {
      env.CODEX_HOME = accountDir ?? hostEnv.CODEX_HOME ?? join(env.HOME!, '.codex');
      const auth = await runCli(ctx, ['login', 'status']);
      if (!auth.success || !/^Logged in using ChatGPT\b/im.test(auth.stdout + '\n' + auth.stderr)) return;
      if (account.accountKey && codexLoginIdentity(env.CODEX_HOME).accountKey !== account.accountKey) return;
      return await send([
        'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
        '--sandbox', 'read-only', '--web-search', 'disabled', '--no-subagents', '--no-read-memories',
        ...['shell_tool', 'shell_snapshot', 'unified_exec', 'apps', 'plugins', 'hooks', 'goals', 'view_image',
          'image_generation', 'code_mode'].flatMap(feature => ['--disable', feature]),
        '-c', 'project_doc_max_bytes=0', '-c', 'forced_login_method="chatgpt"', ...opts, '-',
      ], prompt);
    }
    if (engine === 'claude-code') {
      if (accountDir || hostEnv.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = accountDir ?? hostEnv.CLAUDE_CONFIG_DIR;
      const auth = await runCli(ctx, [...claudeIsolation, 'auth', 'status', '--json']);
      if (!auth.success) return;
      const status = JSON.parse(auth.stdout);
      if (!status.loggedIn || !/^claude[.]?ai$/i.test(status.authMethod) || !status.subscriptionType || status.apiKeySource) return;
      if (account.accountKey && claudeLoginIdentity(status).accountKey !== account.accountKey) return;
      return await send([
        '--print', '--output-format', 'json', ...claudeIsolation, '--no-session-persistence', '--tools', '',
        '--strict-mcp-config', '--disable-slash-commands', '--permission-mode', 'dontAsk', ...opts,
      ], prompt);
    }
    if (engine === 'agy') {
      if (accountDir) {
        env.HOME = accountDir;
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
      }
      return await withAgyIsolatedEnv({
        baseDir: dataDir, command: [bin], env, enabled: true, credentialsOnly: true,
        adapter: createDefaultAgyAuthAdapter(),
        run: async (isolated, auth) => {
          if (!auth.rawTokenJson || (auth.source !== 'file' && auth.source !== 'keychain')) return;
          if (account.accountKey && auth.accountKey !== account.accountKey) return;
          return send([
            '--no-server', '--input-format', 'stream-json', '--output-format', 'stream-json',
            '--disable-slash-commands', '--settings', agySettings, ...opts,
          ], JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n', isolated);
        },
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
