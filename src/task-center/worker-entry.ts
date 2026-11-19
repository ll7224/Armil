/**
 * Worker 入口 (Worker Entry，D24)
 *
 * 核心为远端机器开的独立端口（非本机监听必须配 TLS），远端守护进程的全部流量都只走这里：
 * - POST /worker/v1/join：用一次性加入码换取机器凭证（唯一不需要机器凭证的接口）；
 * - POST /worker/v1/poll、/heartbeat：领取指派；心跳并上传日志，返回应停止的尝试；
 * - GET / PUT /worker/v1/attempts/<尝试>/bundle：拉取基准提交的增量 bundle / 上传结果 bundle；
 * - POST /worker/v1/attempts/<尝试>/result：上报退出码，核心校验并收下结果；
 * - POST /worker/v1/attempts/<尝试>/stopped：运行中纠正的停止回执（PC-04），确认容器已停止、未提交文件保留在哪里；
 * - GET /worker/v1/tunnel/model|egress（Upgrade）：远端网关的代理隧道，原样转到本机的模型代理 / 依赖代理。
 *   隧道在本机连向代理时登记来源机器，代理据此只认这台机器的尝试令牌。
 * 不提供任何管理接口；机器凭证拿不到管理员令牌能做的事。
 */
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, isIPv4, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { bearerToken } from './auth.js';
import { MachineError, type MachineStore, type WorkerMachine } from './machines.js';
import type { ModelAccessRegistry } from './model-proxy.js';
import { MAX_RESULT_BUNDLE_BYTES, REMOTE_POLL_MS, RemoteError, type RemoteStageExecutor } from './remote-executor.js';

/** JSON 请求体上限：心跳可能带较多日志 */
export const MAX_WORKER_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_WORKER_LOG_LINE_CHARS = 1_000_000;
/** 隧道升级时的 Upgrade 头取值 */
export const TUNNEL_PROTOCOL = 'agent-os-tunnel';

const StatusSchema = z.object({
  ready: z.boolean(),
  reason: z.string().max(2_000).optional(),
  version: z.string().max(100).optional(),
  platform: z.string().max(100).optional(),
  capabilities: z.array(z.string().max(100)).max(50).optional(),
});
const JoinSchema = z.object({ code: z.string().min(1).max(200) });
const PollSchema = z.object({ status: StatusSchema.optional() });
const HeartbeatSchema = z.object({
  status: StatusSchema.optional(),
  attempts: z.array(z.object({
    key: z.string().min(1).max(200),
    batch: z.number().int().positive().optional(),
    lines: z.array(z.object({ stream: z.enum(['stdout', 'stderr']), text: z.string().max(MAX_WORKER_LOG_LINE_CHARS) })).max(20_000).optional(),
  })).max(100),
});
/** modified：未提交改动的已跟踪文件（只检验的测试阶段据此核对），旧版守护进程不带 */
const ResultSchema = z.object({ exitCode: z.number().int(), dirty: z.boolean().optional(), modified: z.array(z.string().max(4_096)).max(1_000).optional(), error: z.string().max(10_000).optional(), lastBatch: z.number().int().nonnegative().optional() });
/** 停止回执（PC-04）：确认容器停止后才发；未提交的文件保留在守护进程这边 */
const StoppedSchema = z.object({
  controlVersion: z.number().int().positive(),
  dirty: z.boolean(),
  recoveryPath: z.string().max(4_096).optional(),
  head: z.string().regex(/^[0-9a-f]{40}$/).optional(),
});

export interface WorkerEntryDeps {
  machines: MachineStore;
  remote: RemoteStageExecutor;
  access: ModelAccessRegistry;
  /** 本机代理地址：隧道转发的目标 */
  modelProxy: { host: string; port: number };
  egressProxy: { host: string; port: number };
  leaseMs: number;
  onError?: (error: unknown) => void;
}

class EntryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_WORKER_JSON_BYTES) throw new EntryError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new EntryError(400, '请求体不是合法 JSON'); }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new EntryError(400, `请求格式错误：${parsed.error.issues[0]?.message ?? ''}`);
  return parsed.data;
}

/**
 * 隧道连向本机代理的地址。代理监听在通配地址时用回环地址连接。
 * 代理监听在非回环的 IPv4 地址（Linux 上是 docker0 的 172.17.0.1）时，从 127.0.0.1 出发：Docker 的
 * `-s 172.17.0.0/16 ! -o docker0 -j MASQUERADE` 会把核心连自己 172.17.0.1 的来源改成主机主地址，
 * 代理按「对端地址:端口」查不到隧道登记的来源，远端尝试的令牌就会被一律拒绝（401）。回环来源不经这条规则。
 */
export function proxyConnectOptions(host: string, port: number): { host: string; port: number; localAddress?: string } {
  if (host === '0.0.0.0') return { host: '127.0.0.1', port };
  if (host === '::') return { host: '::1', port };
  return isIPv4(host) && !host.startsWith('127.') ? { host, port, localAddress: '127.0.0.1' } : { host, port };
}

export function createWorkerEntryHandler(deps: WorkerEntryDeps) {
  const { machines, remote } = deps;
  /** 机器 id → 该机器打开的隧道，吊销时全部断开 */
  const tunnels = new Map<string, Set<Duplex>>();

  const machineOf = (req: IncomingMessage): WorkerMachine => {
    const machine = machines.authenticate(bearerToken(req.headers.authorization));
    if (!machine) throw new EntryError(401, '机器凭证无效或机器已被吊销');
    return machine;
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    const method = req.method ?? 'GET';

    if (path === '/worker/v1/join' && method === 'POST') {
      const { code } = parse(JoinSchema, await readJson(req));
      const { machine, credential } = machines.redeem(code);
      return send(res, 200, { machineId: machine.id, name: machine.name, credential });
    }

    const machine = machineOf(req);
    if (path === '/worker/v1/poll' && method === 'POST') {
      const { status } = parse(PollSchema, await readJson(req));
      return send(res, 200, { assignments: remote.poll(machine, status), stops: remote.stopsFor(machine), pollMs: REMOTE_POLL_MS, heartbeatMs: Math.max(1_000, Math.floor(deps.leaseMs / 3)) });
    }
    if (path === '/worker/v1/heartbeat' && method === 'POST') {
      const { status, attempts } = parse(HeartbeatSchema, await readJson(req));
      return send(res, 200, { ...remote.heartbeat(machine, attempts, status), stops: remote.stopsFor(machine) });
    }
    const attempt = /^\/worker\/v1\/attempts\/([A-Za-z0-9-]+)\/(bundle|result|stopped)$/.exec(path);
    if (attempt) {
      const [, key, part] = attempt;
      if (part === 'bundle' && method === 'GET') {
        const haves = (url.searchParams.get('have') ?? '').split(',').filter(Boolean);
        const bundle = await remote.bundleFor(machine, key, haves);
        if (!bundle) return void res.writeHead(204).end();
        const { size } = await stat(bundle);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size });
        await pipeline(createReadStream(bundle), res);
        await rm(bundle, { force: true });
        return;
      }
      if (part === 'bundle' && method === 'PUT') {
        const target = remote.resultBundlePath(machine, key);
        const declared = Number(req.headers['content-length'] ?? 0);
        if (declared > MAX_RESULT_BUNDLE_BYTES) throw new EntryError(413, '结果 bundle 过大');
        let size = 0;
        const out = createWriteStream(target, { mode: 0o600 });
        try {
          await pipeline(req, async function* (source) {
            for await (const chunk of source) {
              size += (chunk as Buffer).length;
              if (size > MAX_RESULT_BUNDLE_BYTES) throw new EntryError(413, '结果 bundle 过大');
              yield chunk;
            }
          }, out);
        } catch (error) {
          await rm(target, { force: true });
          throw error;
        }
        remote.bundleUploaded(machine, key, target);
        return send(res, 200, { received: size });
      }
      if (part === 'stopped' && method === 'POST') {
        return send(res, 200, remote.confirmStopped(machine, key, parse(StoppedSchema, await readJson(req))));
      }
      if (part === 'result' && method === 'POST') {
        await remote.submitResult(machine, key, parse(ResultSchema, await readJson(req)));
        return send(res, 200, { accepted: true });
      }
    }
    throw new EntryError(404, '接口不存在');
  }

  /** 隧道：校验机器凭证后回 101，把连接原样接到本机代理，并登记来源机器 */
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const reject = (status: number, message: string) => {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${message}\n`);
    };
    const path = URL.parse(req.url ?? '/', 'http://localhost')?.pathname;
    if (!path) return reject(400, '请求地址无效');
    const target = /^\/worker\/v1\/tunnel\/(model|egress)$/.exec(path);
    if (!target || req.headers.upgrade?.toLowerCase() !== TUNNEL_PROTOCOL) return reject(404, '隧道不存在');
    const machine = machines.authenticate(bearerToken(req.headers.authorization));
    if (!machine) return reject(401, '机器凭证无效或机器已被吊销');
    const proxy = target[1] === 'model' ? deps.modelProxy : deps.egressProxy;
    const upstream: Socket = connect(proxyConnectOptions(proxy.host, proxy.port));
    let local: { address?: string; port?: number } | undefined;
    const set = tunnels.get(machine.id) ?? new Set<Duplex>();
    tunnels.set(machine.id, set);
    set.add(socket);
    const close = () => {
      set.delete(socket);
      if (local) deps.access.unbindOrigin(local.address, local.port);
      local = undefined;
      upstream.destroy();
      socket.destroy();
    };
    upstream.once('connect', () => {
      // 连接建立后、转发任何数据之前登记来源，代理据此只认这台机器的尝试令牌
      local = { address: upstream.localAddress, port: upstream.localPort };
      deps.access.bindOrigin(local.address, local.port, machine.id);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: ${TUNNEL_PROTOCOL}\r\nconnection: Upgrade\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', close);
    upstream.on('close', close);
    socket.on('error', close);
    socket.on('close', close);
  }

  /** 吊销机器后断开它的全部隧道 */
  function dropMachine(machineId: string): void {
    for (const socket of tunnels.get(machineId) ?? []) socket.destroy();
    tunnels.delete(machineId);
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    route(req, res).catch(error => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof EntryError || error instanceof MachineError || error instanceof RemoteError) return send(res, error.status, { error: error.message });
      deps.onError?.(error);
      send(res, 500, { error: '内部错误' });
    });
  };
  return { handler, upgrade, dropMachine };
}

/** 创建 Worker 入口服务器；配置了 TLS 时使用 HTTPS */
export function createWorkerEntryServer(deps: WorkerEntryDeps, tls?: { certPath: string; keyPath: string }): Server & { dropMachine: (machineId: string) => void } {
  const { handler, upgrade, dropMachine } = createWorkerEntryHandler(deps);
  const server = tls ? createHttpsServer({ cert: readFileSync(tls.certPath), key: readFileSync(tls.keyPath) }, handler) : createServer(handler);
  server.on('upgrade', upgrade);
  return Object.assign(server, { dropMachine });
}
