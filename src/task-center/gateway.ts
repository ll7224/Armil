/**
 * Worker 网关 (Gateway)
 *
 * Worker 容器只接入 --internal 内部网络，没有任何外网路由，也访问不到宿主机。
 * 网关容器同时接入内部网络与默认网络，只做两条 TCP 转发：
 * - 网关:7421 → 宿主机上的模型代理
 * - 网关:7422 → 宿主机上的依赖代理
 * 因此 Worker 的全部出站流量都必须经过核心的两个代理。
 */
import type { TaskCenterConfig } from './config.js';
import type { DockerCli } from './docker.js';

/** 网关容器内监听的固定端口；Worker 通过 <网关名>:<端口> 访问 */
export const GATEWAY_MODEL_PORT = 7421;
export const GATEWAY_EGRESS_PORT = 7422;

/** 网关容器里运行的转发脚本：每个入站连接原样转发到宿主机对应端口 */
function forwarderScript(modelPort: number, egressPort: number): string {
  return `
    const net = require('net');
    const forward = (listen, target) => net.createServer(client => {
      const upstream = net.connect(target, 'host.docker.internal');
      client.pipe(upstream).pipe(client);
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    }).listen(listen);
    forward(${GATEWAY_MODEL_PORT}, ${modelPort});
    forward(${GATEWAY_EGRESS_PORT}, ${egressPort});
    console.log('agent-os gateway ready');`;
}

/**
 * 确保内部网络与网关容器就绪；配置（目标端口、镜像、别名）变化时重建网关。
 * @param options.alias 网关在内部网络上的别名：同一台主机上已有同名网关（例如核心本机的网关）时，
 *   守护进程用另一个容器名、以别名 agent-os-gateway 接入自己的内部网络，Worker 照样按原名访问
 * @returns 不可用的原因；就绪时返回 undefined
 */
export async function ensureGateway(
  docker: DockerCli,
  config: Pick<TaskCenterConfig, 'worker' | 'modelProxy' | 'egressProxy'>,
  options: { alias?: string } = {},
): Promise<string | undefined> {
  const { internalNetwork, gatewayName, image } = config.worker;
  const network = await docker.exec(['network', 'inspect', internalNetwork, '--format', '{{.Internal}}']);
  if (network.code !== 0) {
    const created = await docker.exec(['network', 'create', '--internal', '--label', 'agent-os.managed=true', internalNetwork]);
    if (created.code !== 0) return `无法创建 Worker 内部网络 ${internalNetwork}：${created.stderr.trim()}`;
  } else if (network.stdout.trim() !== 'true') {
    return `网络 ${internalNetwork} 已存在但不是 --internal 网络，Worker 不能使用它；请改名或删除后重启核心`;
  }

  /** 网关的期望配置；与容器标签不一致时重建 */
  // 不带别名时与旧标签相同：已有网关升级后不会因此重建
  const desired = `${config.modelProxy.port}:${config.egressProxy.port}:${image}${options.alias ? `:${options.alias}` : ''}`;
  const joined = (state: { Aliases?: string[] } | undefined) => state && (!options.alias || state.Aliases?.includes(options.alias));
  const attach = async (id: string): Promise<string | undefined> => {
    const inspect = async () => {
      const result = await docker.exec(['inspect', id, '--format', '{{json .NetworkSettings.Networks}}']);
      if (result.code !== 0) throw new Error(result.stderr.trim());
      return JSON.parse(result.stdout)[internalNetwork] as { Aliases?: string[] } | undefined;
    };
    try {
      const attached = await inspect();
      if (joined(attached)) return;
      if (attached) {
        const detached = await docker.exec(['network', 'disconnect', internalNetwork, id]);
        if (detached.code !== 0) return `无法更新网关别名：${detached.stderr}`;
      }
      const connected = await docker.exec(['network', 'connect', ...(options.alias ? ['--alias', options.alias] : []), internalNetwork, id]);
      if (connected.code !== 0) return `无法把网关接入内部网络：${connected.stderr.trim()}`;
      if (!joined(await inspect())) return `网关尚未确认接入 ${internalNetwork}`;
    } catch (error) {
      return `无法核对网关网络：${(error as Error).message}`;
    }
  };
  const current = await docker.exec(['container', 'inspect', gatewayName, '--format', '{{json .}}']);
  if (current.code === 0) {
    let container;
    try { container = JSON.parse(current.stdout); }
    catch { return `无法识别现有网关 ${gatewayName}，请核对 Docker 状态`; }
    const labels = container?.Config?.Labels ?? {};
    if (labels['agent-os.managed'] !== 'true' || labels['agent-os.role'] !== 'gateway') return `容器名 ${gatewayName} 已被占用，请更改网关名称`;
    if (labels['agent-os.gateway-config'] === desired) {
      if (!container.State.Running) {
        const started = await docker.exec(['start', container.Id]);
        if (started.code !== 0) return `无法启动网关：${started.stderr}`;
      }
      return attach(container.Id);
    }
    await docker.remove(container.Id);
  }

  const run = await docker.exec([
    'run', '-d', '--name', gatewayName, '--restart', 'unless-stopped',
    '--label', 'agent-os.managed=true', '--label', 'agent-os.role=gateway', '--label', `agent-os.gateway-config=${desired}`,
    '--add-host', 'host.docker.internal:host-gateway',
    image, 'node', '-e', forwarderScript(config.modelProxy.port, config.egressProxy.port),
  ]);
  if (run.code !== 0) return `无法启动 Worker 网关：${run.stderr.trim()}`;
  return attach(run.stdout.trim());
}
