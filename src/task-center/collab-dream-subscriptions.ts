/** Dream 只消费接入中心的本机订阅；不新建账号、不切换主号、不触发扫描。 */
import type { AccountPoolSelector } from './account-pool.js';
import type { EngineAccountRegistry, LocalAccountRecord } from './engine-account-registry.js';
import type { LocalModelCatalog } from './session-model.js';
import type { Route } from './collaboration-v3.js';
import { dreamBinary, runSubscriptionCli } from './collab-dream-cli.js';
import type { ReflectorInvokeResult } from './collab-dream-runner.js';

export interface SubscriptionRoute extends Route {
  manualOnly?: boolean;
  rem5h?: number;
  rem7d?: number;
}

export class DreamSubscriptions {
  constructor(private readonly deps: {
    registry: EngineAccountRegistry;
    pool: AccountPoolSelector;
    catalog?: LocalModelCatalog;
    dataDir: string;
    hostEnv?: NodeJS.ProcessEnv;
  }) {}

  private eligible(account: LocalAccountRecord): boolean {
    if (!account.enabled || (account.kind !== 'oauth' && account.kind !== 'host_default') || (account.kind === 'oauth' && !account.accountKey)
      || account.routeKind !== 'official' || account.baseUrl || account.secretRef || account.config?.modelProvider) return false;
    const entry = this.deps.catalog?.accountCatalog(account.engine, account.id);
    return entry?.routeKind !== 'relay' && entry?.routeKind !== 'api-key' && entry?.quotaState !== 'relay';
  }

  /** 路由目录已经过项目 Agent 和账号策略过滤。固定账号模式允许用户另行指定，但不自动换号。 */
  routes(routes: Route[], projectId?: string): SubscriptionRoute[] {
    const { registry, pool } = this.deps;
    const accounts = new Map(registry.listAccounts().map(a => [a.id, a]));
    const engines = new Map(registry.listEngines().map(e => [e.engine, e]));
    const fixed = new Map<string, string | undefined>();
    const supported = new Set<string>();
    for (const engine of new Set(routes.map(r => r.engine))) {
      const record = engines.get(engine);
      if (!record?.enabled || !dreamBinary(engine, registry.effectiveCommand(engine))) continue;
      supported.add(engine);
      if (!record.rotationEnabled) {
        const picked = pool.pickAccount({ engine, projectId });
        fixed.set(engine, picked.kind === 'picked' ? picked.account.id : undefined);
      }
    }
    const candidates: SubscriptionRoute[] = [];
    for (const route of routes) {
      const { engine, accountId, model } = route;
      const account = accountId && accounts.get(accountId);
      if (!account || account.engine !== engine || !supported.has(engine) || !this.eligible(account)) continue;
      const quota = pool.remainingQuota(engine, account.id, model);
      const threshold = engines.get(engine)?.rotationPreemptPercent;
      const low = !fixed.has(engine) && threshold !== undefined && quota.hasQuota
        && Math.min(quota.rem5h, quota.rem7d) <= 100 - threshold;
      candidates.push({
        ...route,
        unavailable: route.unavailable ?? (account.status !== 'ready' ? '账号未就绪' : quota.exhausted ? '额度已用尽' : undefined),
        manualOnly: low || (fixed.has(engine) && fixed.get(engine) !== account.id),
        rem5h: quota.rem5h, rem7d: quota.rem7d,
      });
    }
    return candidates;
  }

  /** 探测期间允许停用、重登或更改项目策略；发出提示前再次锁定原账号，绝不借用当前主号。 */
  async invoke(prompt: string, route: Route, projectId: string, signal: AbortSignal, onSend: () => boolean): Promise<ReflectorInvokeResult | undefined> {
    const { registry, pool, dataDir, hostEnv = process.env } = this.deps;
    const { engine, accountId } = route;
    if (!accountId) return;
    const bin = dreamBinary(engine, registry.effectiveCommand(engine));
    const account = registry.getAccount(accountId);
    if (!bin || !account || account.engine !== engine || !this.eligible(account)) return;
    let sent = false;
    try {
      return await runSubscriptionCli({
        account, bin, dataDir, hostEnv, route, prompt, signal,
        beforeSend: () => {
          const pick = pool.pickAccount({ engine, projectId, sessionAccountId: accountId, sessionAccountPinned: true, modelHint: route.model });
          if (pick.kind !== 'picked' || !this.eligible(pick.account) || pick.account.credentialSlot !== account.credentialSlot
            || pick.account.accountKey !== account.accountKey || registry.effectiveCommand(engine)?.[0] !== bin) return false;
          sent = onSend();
          return sent;
        },
      });
    } catch (error) {
      if (signal.aborted) throw new Error('反思已停止');
      if (!sent) return undefined;
      throw new Error(error instanceof Error && error.message === '订阅 CLI 响应超时' ? error.message : '订阅 CLI 调用失败');
    }
  }
}
