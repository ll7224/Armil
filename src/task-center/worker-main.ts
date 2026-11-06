/**
 * 远端 Worker 命令行 (`pnpm worker join` / `pnpm worker run`，D24)
 *
 * - join：用偃师「机器」里生成的一次性加入码换取机器凭证，保存到数据目录的 machine.json（0600）；
 * - run：读取 machine.json，启动守护进程（领取指派、心跳、隧道），Ctrl+C 停止。
 *
 * 这台机器需要 Docker 与 Worker 镜像（pnpm center:worker-image），不需要模型 Key 或代码平台凭证。
 */
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { rootCertificates } from 'node:tls';
import { parseArgs } from 'node:util';
import { DockerContainerRunner, WorkerDaemon } from './worker-daemon.js';

/** 守护进程版本：随仓库版本 */
const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** 保存在数据目录的机器身份 */
interface MachineFile {
  coreUrl: string;
  machineId: string;
  name: string;
  credential: string;
  caFile?: string;
}

const USAGE = `用法:
  pnpm worker join --core <Worker 入口地址> --code <加入码> [--ca <CA 文件>] [--data-dir <目录>]
  pnpm worker run [--data-dir <目录>] [--listen-host 127.0.0.1] [--model-port 7421] [--egress-port 7422]
                  [--image agent-os-worker:latest] [--network agent-os-internal] [--gateway-name agent-os-gateway]

  数据目录缺省 ~/.agent-os-worker。Linux 上网关容器经 host-gateway 访问本机，--listen-host 需改为 docker0 的地址（通常 172.17.0.1）。
  与核心在同一台主机时，--network、--gateway-name 与两个端口都换成核心没用的值，网关以别名 agent-os-gateway 接入，不会改动核心的网关。`;

/** 用加入码换取机器凭证；只把凭证写进 0600 的文件，不打印 */
async function join_(options: { core: string; code: string; ca?: string; dataDir: string }): Promise<void> {
  const url = new URL('/worker/v1/join', `${options.core.replace(/\/+$/, '')}/`);
  const body = JSON.stringify({ code: options.code });
  const ca = options.ca ? [...rootCertificates, readFileSync(options.ca, 'utf8')] : undefined;
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const reply = await new Promise<{ status: number; text: string }>((resolveReply, reject) => {
    const req = send(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }, ...(ca ? { ca } : {}), timeout: 30_000 }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolveReply({ status: res.statusCode ?? 0, text });
    });
    req.on('timeout', () => req.destroy(new Error('连接核心超时')));
    req.on('error', reject);
    req.end(body);
  });
  const parsed = JSON.parse(reply.text || '{}') as { machineId?: string; name?: string; credential?: string; error?: string };
  if (reply.status !== 200 || !parsed.credential || !parsed.machineId) throw new Error(parsed.error ?? `核心返回 ${reply.status}`);
  await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
  const file: MachineFile = { coreUrl: options.core, machineId: parsed.machineId, name: parsed.name ?? parsed.machineId, credential: parsed.credential, ...(options.ca ? { caFile: resolve(options.ca) } : {}) };
  const path = join(options.dataDir, 'machine.json');
  await writeFile(path, JSON.stringify(file, null, 2), { mode: 0o600 });
  await chmod(path, 0o600);
  console.log(`已加入核心，机器名「${file.name}」。凭证保存在 ${path}（仅当前用户可读）；运行 pnpm worker run 开始接任务。`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      core: { type: 'string' }, code: { type: 'string' }, ca: { type: 'string' },
      'data-dir': { type: 'string' }, 'listen-host': { type: 'string' },
      'model-port': { type: 'string' }, 'egress-port': { type: 'string' },
      image: { type: 'string' }, network: { type: 'string' }, 'gateway-name': { type: 'string' },
    },
  });
  const dataDir = resolve(values['data-dir'] ?? join(homedir(), '.agent-os-worker'));
  if (command === 'join') {
    if (!values.core || !values.code) throw new Error(USAGE);
    return join_({ core: values.core, code: values.code, ca: values.ca, dataDir });
  }
  if (command !== 'run') throw new Error(USAGE);
  const machine = JSON.parse(await readFile(join(dataDir, 'machine.json'), 'utf8').catch(() => {
    throw new Error(`没有找到 ${join(dataDir, 'machine.json')}，请先运行 pnpm worker join`);
  })) as MachineFile;
  const modelPort = Number(values['model-port'] ?? 7421);
  const egressPort = Number(values['egress-port'] ?? 7422);
  const daemon = new WorkerDaemon({
    coreUrl: machine.coreUrl, credential: machine.credential, ...(machine.caFile ? { caFile: machine.caFile } : {}),
    dataDir, listenHost: values['listen-host'] ?? '127.0.0.1', modelPort, egressPort, version: VERSION,
    runner: new DockerContainerRunner({ image: values.image ?? 'agent-os-worker:latest', internalNetwork: values.network ?? 'agent-os-internal', modelPort, egressPort,
      ...(values['gateway-name'] ? { gatewayName: values['gateway-name'] } : {}) }),
  });
  await daemon.start();
  console.log(`[worker] 机器「${machine.name}」已连接 ${machine.coreUrl}，等待指派（Ctrl+C 停止）`);
  const shutdown = () => { void daemon.stop().then(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(error => {
  console.error((error as Error).message);
  process.exit(1);
});
