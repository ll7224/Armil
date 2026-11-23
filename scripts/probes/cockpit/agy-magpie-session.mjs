#!/usr/bin/env node
// P1 / CK-07: real Magpie + agy, isolated settings/history and a localhost-only fake gateway.
// No user settings, login, gateway, model or conversation is used by this probe.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

if (process.platform !== 'darwin') throw new Error('本探针需要 macOS sandbox-exec；不会在没有网络限制时启动 CLI');
const magpie = process.env.MAGPIE_BIN ?? '/Applications/magpie.app/Contents/MacOS/magpie';
const agy = process.env.AGY_BIN ?? join(process.env.HOME, '.local', 'bin', 'agy');
if (!existsSync(magpie) || !existsSync(agy)) throw new Error('未找到 Magpie / agy 可执行文件；可指定 MAGPIE_BIN / AGY_BIN');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-agy-magpie-')));
const home = join(root, 'home'); const worktree = join(root, 'worktree');
const data = join(home, '.gemini', 'antigravity-cli');
for (const dir of [home, worktree, data]) mkdirSync(dir, { recursive: true });
const selection = suffix => `magpie/ck07/${suffix}`;
const modelName = suffix => `ck07/${suffix}`;
const customModels = Object.fromEntries(['first', 'second'].map(suffix => [selection(suffix), { apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelName: modelName(suffix) }]));
// Plain agy has an explicit fake-provider fixture, not the user's account. The
// current model is present in both files because Magpie's `run` command uses
// the ordinary settings model to decide whether the shell is still on a
// Magpie-owned model, while the override file supplies the one-session
// custom-model catalog.
writeFileSync(join(data, 'settings.json'), JSON.stringify({ modelProvider: 'gemini', model: selection('first'), customModelsConfig: { customModels } }));
const settingsFile = join(data, 'magpie-settings.json');
function selectModel(suffix) {
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ modelProvider: 'gemini', model: selection(suffix), customModelsConfig: { customModels } }));
  writeFileSync(settingsFile, JSON.stringify({ modelProvider: 'gemini', model: selection(suffix), customModelsConfig: { customModels } }));
}

const requests = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (!/:streamGenerateContent$|:generateContent$/.test(path)) { res.writeHead(404); res.end(); return; }
    const parsed = JSON.parse(body);
    const request = { model: decodeURIComponent(path.replace(/^.*\/models\//, '').replace(/:.*$/, '')), body: parsed };
    requests.push(request);
    const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: `ACK-${requests.length}` }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    const stream = path.endsWith(':streamGenerateContent');
    res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
    res.end(stream ? `data: ${JSON.stringify(chunk)}\r\n\r\n` : JSON.stringify(chunk));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const gateway = `http://127.0.0.1:${port}`;
const profile = `(version 1) (deny default) (allow process*) (allow sysctl-read) (allow mach-lookup) (allow ipc-posix-shm) (allow file-read*) (allow file-write* (subpath ${JSON.stringify(root)})) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:${port}"))`;
const env = { PATH: [dirname(resolve(agy)), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  HOME: home, CFFIXED_USER_HOME: home, TMPDIR: root, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
  MAGPIE_ADDR: `127.0.0.1:${port}`, GEMINI_API_KEY: 'isolated-probe-fake-key', GOOGLE_GEMINI_BASE_URL: gateway,
  // Match the cockpit's model=default environment; Magpie's --model must still win.
  AGENT_OS_GEMINI_MODEL: 'default', AGENT_OS_GEMINI_SMALL_MODEL: 'default' };
const children = new Set();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  const kill = signal => { try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
  kill('SIGTERM');
  if (await Promise.race([exited.then(() => false), delay(1000).then(() => true)])) kill('SIGKILL');
  await exited;
}
function launch(command, args, viaMagpie = false) {
  // A deliberately unusable inherited endpoint proves Magpie replaces it via MAGPIE_ADDR.
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, command, ...args], { cwd: worktree, detached: true,
    env: viaMagpie ? { ...env, GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:1' } : env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child); child.once('exit', () => children.delete(child));
  child.stderr.resume(); return child;
}
function version(command) {
  const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, command, '--version'], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, 'CLI version command must succeed');
  return result.stdout.trim();
}
function hasMarker(request, marker) { return JSON.stringify(request.body).includes(marker); }
function requestFor(marker, after = 0) {
  const found = requests.slice(after).find(request => hasMarker(request, marker));
  assert.ok(found, `${marker} must reach this probe's fake gateway`); return found;
}
function summarizeConfigOptions(response) {
  const options = Array.isArray(response?.configOptions) ? response.configOptions : [];
  return {
    responseKeys: response && typeof response === 'object' ? Object.keys(response).sort() : [],
    count: options.length,
    options: options.map(option => ({
      id: typeof option?.id === 'string' ? option.id : undefined,
      category: typeof option?.category === 'string' ? option.category : undefined,
      type: typeof option?.type === 'string' ? option.type : undefined,
      currentValue: typeof option?.currentValue === 'string' ? option.currentValue : undefined,
      options: Array.isArray(option?.options) ? option.options.map(value => ({
        value: typeof value?.value === 'string' ? value.value : undefined,
        name: typeof value?.name === 'string' ? value.name : undefined,
      })) : [],
    })),
  };
}

class Acp {
  id = 0; pending = new Map(); buffer = ''; updates = [];
  constructor(viaMagpie, explicitModel) {
    const args = viaMagpie
      ? ['agy', 'run', ...(explicitModel ? ['--model', selection(explicitModel)] : []), 'acp']
      : [...(explicitModel ? ['--settings', settingsFile, '--model', selection(explicitModel)] : []), 'acp'];
    this.child = launch(viaMagpie ? magpie : agy, args, viaMagpie);
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      this.buffer += chunk;
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.method && message.id !== undefined) {
          this.send({ id: message.id, error: { code: -32601, message: 'No tools are provided by this probe' } }); continue;
        }
        if (message.method === 'session/update') this.updates.push(message.params?.update);
        const pending = this.pending.get(message.id);
        if (!pending || message.method) continue;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method} RPC error ${message.error.code}`));
        else pending.resolve(message.result);
      }
    });
    this.child.on('error', () => this.rejectAll('无法启动隔离 ACP'));
    this.child.on('exit', (code, signal) => this.rejectAll(`隔离 ACP 退出：${code ?? signal}`));
  }
  send(message) { this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
  rpc(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时`)); }, 20_000);
      this.pending.set(id, { method, timer, resolve, reject }); this.send({ id, method, params });
    });
  }
  rejectAll(message) { for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(message)); } this.pending.clear(); }
  async initialize() {
    await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
    await this.rpc('authenticate', { methodId: 'gemini-api-key' });
  }
  async prompt(sessionId, marker) {
    const result = await this.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: marker }] });
    assert.equal(result.stopReason, 'end_turn'); return result;
  }
  async stop() { await stop(this.child); }
}

async function cliResume(sessionId, marker) {
  const child = launch(magpie, ['agy', 'run', '--conversation', sessionId, '-p', marker, '--output-format', 'stream-json'], true);
  let output = ''; child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
  let timeout;
  const exit = await Promise.race([
    new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); }),
    new Promise(resolve => { timeout = setTimeout(() => resolve(undefined), 25_000); }),
  ]);
  clearTimeout(timeout);
  assert.ok(exit, 'Magpie CLI resume must finish before the timeout'); assert.equal(exit.code, 0);
  const records = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  assert.equal(records.find(record => record.event === 'result')?.result?.status, 'SUCCESS');
}

const report = { result: 'inconclusive', network: 'isolated-localhost-only', versions: {}, evidence: {} };
try {
  report.versions = { magpie: version(magpie), agy: version(agy) };
  selectModel('first');
  const startEnv = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, magpie, 'agy', 'env'], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(startEnv.status, 0, 'Magpie agy env must succeed in the isolated HOME');
  report.evidence.magpieEnvModelMatchesSelection = startEnv.stdout.split('\n').includes(`model=${selection('first')}`);
  report.evidence.magpieEnvSettingsIsIsolated = startEnv.stdout.includes(settingsFile);

  const first = new Acp(true); await first.initialize();
  const session = await first.rpc('session/new', { cwd: worktree, mcpServers: [] });
  report.evidence.magpieSessionConfig = summarizeConfigOptions(session);
  const modelConfig = session.configOptions?.find(option => option.category === 'model');
  if (modelConfig?.id) {
    try {
      const changed = await first.rpc('session/set_config_option', {
        sessionId: session.sessionId, configId: modelConfig.id, value: selection('first'),
      });
      report.evidence.magpieAcpModelConfigChange = { supported: true, response: summarizeConfigOptions(changed) };
    } catch (error) {
      report.evidence.magpieAcpModelConfigChange = { supported: false, error: error.message };
    }
  } else report.evidence.magpieAcpModelConfigChange = { supported: false, error: 'ACP session/new did not return a model config option' };
  await first.prompt(session.sessionId, 'P1-MAGPIE-FIRST');
  const magpieFirstModel = requestFor('P1-MAGPIE-FIRST').model;
  report.evidence.magpieSelectedModelReachedGateway = magpieFirstModel === modelName('first');
  report.evidence.magpieRequestedModel = magpieFirstModel;
  const conversation = join(data, 'conversations', `${session.sessionId}.db`);
  const transcript = join(data, 'brain', session.sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  assert.ok(existsSync(conversation)); assert.ok(existsSync(transcript));
  await first.stop();
  report.evidence.standardConversationAndTranscript = true;

  const direct = new Acp(false); await direct.initialize();
  await direct.rpc('session/load', { sessionId: session.sessionId, cwd: worktree, mcpServers: [] });
  const beforeDirect = requests.length;
  await direct.prompt(session.sessionId, 'P1-DIRECT-RESUME');
  assert.ok(hasMarker(requestFor('P1-DIRECT-RESUME', beforeDirect), 'P1-MAGPIE-FIRST'));
  await direct.stop(); report.evidence.plainAcpRestoresMagpieHistory = true;

  const beforeCli = requests.length;
  await cliResume(session.sessionId, 'P1-MAGPIE-CLI');
  const cliRequest = requestFor('P1-MAGPIE-CLI', beforeCli);
  assert.ok(hasMarker(cliRequest, 'P1-MAGPIE-FIRST')); assert.ok(hasMarker(cliRequest, 'P1-DIRECT-RESUME'));
  report.evidence.magpieCliRestoresBothHistories = true;

  selectModel('second');
  const changed = new Acp(true); await changed.initialize();
  const next = await changed.rpc('session/new', { cwd: worktree, mcpServers: [] });
  report.evidence.changedMagpieSessionConfig = summarizeConfigOptions(next);
  const changedModelConfig = next.configOptions?.find(option => option.category === 'model');
  if (changedModelConfig?.id) {
    try {
      const changedResult = await changed.rpc('session/set_config_option', {
        sessionId: next.sessionId, configId: changedModelConfig.id, value: selection('second'),
      });
      report.evidence.changedMagpieAcpModelConfigChange = { supported: true, response: summarizeConfigOptions(changedResult) };
    } catch (error) {
      report.evidence.changedMagpieAcpModelConfigChange = { supported: false, error: error.message };
    }
  } else report.evidence.changedMagpieAcpModelConfigChange = { supported: false, error: 'ACP session/new did not return a model config option' };
  const beforeChanged = requests.length;
  await changed.prompt(next.sessionId, 'P1-MAGPIE-CHANGED');
  const changedModel = requestFor('P1-MAGPIE-CHANGED', beforeChanged).model;
  report.evidence.changedSelectionReachedGateway = changedModel === modelName('second');
  report.evidence.changedSelectionRequestedModel = changedModel;
  await changed.stop();

  let explicitMagpie;
  try {
    explicitMagpie = new Acp(true, 'second');
    await explicitMagpie.initialize();
    const explicitSession = await explicitMagpie.rpc('session/new', { cwd: worktree, mcpServers: [] });
    const beforeExplicitMagpie = requests.length;
    await explicitMagpie.prompt(explicitSession.sessionId, 'P1-MAGPIE-EXPLICIT-ACP-MODEL');
    const requestedModel = requestFor('P1-MAGPIE-EXPLICIT-ACP-MODEL', beforeExplicitMagpie).model;
    report.evidence.explicitMagpieAcpModelReachedGateway = requestedModel === modelName('second');
    report.evidence.explicitMagpieAcpRequestedModel = requestedModel;
  } catch (error) {
    report.evidence.explicitMagpieAcpModelReachedGateway = false;
    report.evidence.explicitMagpieAcpModelError = error.message;
  } finally {
    await explicitMagpie?.stop();
  }

  selectModel('first');
  const explicitDirect = new Acp(false, 'first'); await explicitDirect.initialize();
  const directSession = await explicitDirect.rpc('session/new', { cwd: worktree, mcpServers: [] });
  const beforeExplicit = requests.length;
  await explicitDirect.prompt(directSession.sessionId, 'P1-AGY-EXPLICIT-MODEL');
  const explicitModel = requestFor('P1-AGY-EXPLICIT-MODEL', beforeExplicit).model;
  report.evidence.explicitAgyModelReachedGateway = explicitModel === modelName('first');
  report.evidence.explicitAgyRequestedModel = explicitModel;
  await explicitDirect.stop();

  const records = readFileSync(transcript, 'utf8');
  assert.ok(records.includes('P1-MAGPIE-FIRST') && records.includes('P1-DIRECT-RESUME') && records.includes('P1-MAGPIE-CLI'));
  if (process.argv.includes('--check-parser')) {
    const { parseAgyTranscriptRounds } = await import('../../../dist/task-center/agy-live.js');
    const rounds = parseAgyTranscriptRounds(records);
    assert.deepEqual(rounds.map(round => round.inputs[0].text), ['P1-MAGPIE-FIRST', 'P1-DIRECT-RESUME', 'P1-MAGPIE-CLI']);
    report.evidence.productionParserRounds = rounds.length;
  }
  const modelSelectionVerified = report.evidence.magpieEnvModelMatchesSelection
    && report.evidence.magpieEnvSettingsIsIsolated
    && report.evidence.magpieSelectedModelReachedGateway
    && report.evidence.changedSelectionReachedGateway;
  report.result = modelSelectionVerified ? 'magpie-session-probe-complete' : 'magpie-session-probe-inconclusive';
  if (!modelSelectionVerified) process.exitCode = 1;
} catch (error) {
  report.error = error.message; process.exitCode = 1;
} finally {
  await Promise.all([...children].map(stop));
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  report.requestCount = requests.length;
  report.requestedModels = [...new Set(requests.map(request => request.model))];
  const markers = ['P1-MAGPIE-FIRST', 'P1-DIRECT-RESUME', 'P1-MAGPIE-CLI', 'P1-MAGPIE-CHANGED',
    'P1-MAGPIE-EXPLICIT-ACP-MODEL', 'P1-AGY-EXPLICIT-MODEL'];
  report.requestTrace = requests.map((request, index) => ({
    index,
    model: request.model,
    markers: markers.filter(marker => hasMarker(request, marker)),
  }));
  const serialized = JSON.stringify(report, null, 2);
  const outputIndex = process.argv.indexOf('--output');
  if (outputIndex >= 0 && process.argv[outputIndex + 1]) writeFileSync(resolve(process.argv[outputIndex + 1]), `${serialized}\n`);
  console.log(serialized);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
