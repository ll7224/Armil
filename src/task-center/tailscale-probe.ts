/**
 * 只读探测本机 Tailscale Serve HTTPS 地址（M-CORE-02）
 *
 * 用于桌面端生成配对二维码时自动填入 `https://<host>.ts.net`。
 * 仅执行只读 CLI 命令且全流程共享 2s 总超时预算；精确匹配目标 Core 监听端口与挂载路径，
 * 避免误把代理到其他本机端口（如 :3000）的规则当作 Armil Core。
 */
import { execFileSync } from 'node:child_process';

const TOTAL_TIMEOUT_BUDGET_MS = 2000;

export interface TailscaleProbeResult {
  installed: boolean;
  serveUrl?: string;
  dnsName?: string;
  warning?: string;
}

export type TailscaleCommandRunner = (args: readonly string[], timeoutMs?: number) => string | null;

function defaultRunner(args: readonly string[], timeoutMs = TOTAL_TIMEOUT_BUDGET_MS): string | null {
  if (timeoutMs <= 0) return null;
  try {
    return execFileSync('tailscale', [...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function isLocalCoreProxyTarget(proxyRaw: string, localPort: number): boolean {
  const trimmed = proxyRaw.trim();
  if (!trimmed) return false;
  const candidate = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return false;
  }
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : (parsed.protocol === 'https:' ? 443 : 80);
  if (parsed.pathname && parsed.pathname !== '/') return false;
  return effectivePort === localPort;
}

function normalizeMountPath(mountKey: string): string {
  const trimmed = mountKey.trim();
  if (!trimmed || trimmed === '/') return '';
  const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLead.replace(/\/+$/, '');
}

export function probeTailscaleServe(
  localPort: number,
  run: TailscaleCommandRunner = defaultRunner,
): TailscaleProbeResult {
  const deadline = Date.now() + TOTAL_TIMEOUT_BUDGET_MS;
  const remaining = () => Math.max(0, deadline - Date.now());

  // 优先读取 serve status：命中匹配端口的代理规则时一次调用即可返回，无需再跑第二条命令
  const serveRaw = run(['serve', 'status', '--json'], remaining());
  if (serveRaw) {
    try {
      const serve = JSON.parse(serveRaw) as {
        Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
      };
      const webEntries = Object.entries(serve.Web ?? {});
      for (const [hostPort, cfg] of webEntries) {
        const handlerEntries = Object.entries(cfg.Handlers ?? {});
        for (const [mountKey, handler] of handlerEntries) {
          if (!isLocalCoreProxyTarget(handler.Proxy ?? '', localPort)) continue;
          const cleanHost = hostPort.replace(/:443$/, '');
          const dnsName = hostPort.replace(/:\d+$/, '').replace(/\.$/, '');
          const mountPath = normalizeMountPath(mountKey);
          return {
            installed: true,
            ...(dnsName ? { dnsName } : {}),
            serveUrl: `https://${cleanHost}${mountPath}`,
          };
        }
      }
    } catch {
      // 忽略解析异常，继续读取 status 判断是否已安装/登录
    }
  }

  const budgetLeft = remaining();
  const statusRaw = budgetLeft > 0 ? run(['status', '--json'], budgetLeft) : null;
  if (!statusRaw && !serveRaw) {
    return {
      installed: false,
      warning: '未检测到 Tailscale，请先安装并登录 Tailscale 后运行 tailscale serve',
    };
  }

  let dnsName: string | undefined;
  if (statusRaw) {
    try {
      const parsed = JSON.parse(statusRaw) as { Self?: { DNSName?: string } };
      const rawDns = parsed.Self?.DNSName?.trim().replace(/\.$/, '');
      if (rawDns) dnsName = rawDns;
    } catch {
      return {
        installed: true,
        warning: '无法解析 Tailscale 状态，请确认 Tailscale 已登录',
      };
    }
  }

  return {
    installed: true,
    ...(dnsName ? { dnsName } : {}),
    warning: `尚未开启 Tailscale Serve 代理，请在终端运行：tailscale serve --bg http://127.0.0.1:${localPort}`,
  };
}
