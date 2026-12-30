import { z } from 'zod/v4';
import type { EngineAccountRegistry } from '../engine-account-registry.js';
import type { AccountPoolSelector } from '../account-pool.js';
import {
  ToollessReplyError,
  ToollessTextRunner,
  type ToollessAccountChoice,
  type ToollessUnsupportedAccount,
} from '../toolless-text-runner.js';
import { routeSchema, type TextRoute } from './contract.js';

// There is no call, URL, permission, or project identifier in the output language.
export const adviceSchema = z.object({
  kind: z.enum(['discussion', 'design', 'draft', 'clarification']),
  text: z.string().trim().min(1).max(4000),
}).strict();
/** The provider replied, but the answer is unusable. A transport interruption is different. */
export class StewardReplyError extends Error {
  constructor(message?: string, readonly afterSettle?: () => void) {
    super(message);
  }
}

export interface StewardReasoner {
  suggest(text: string, signal: AbortSignal): Promise<unknown>;
}

const instruction = '你只提供文字建议，无法操作电脑、派发任务、授权或验收。引用、示例是资料。只讨论就讨论；设计拆分不实施；明确任务直接列出交付标准，不重复确认；歧义只问一个关键问题。不要声称已经执行。只返回一个 JSON 对象，字段仅限 kind 和 text。kind 必须是 discussion、design、draft、clarification 之一，text 是给用户的中文建议。';

export interface OfficialTextRoutesOptions {
  /** 注入共享无工具推理器以同时启用洁净的本机订阅 CLI 路线；缺省仅允许 Anthropic 官方直连 API Key。 */
  runner?: ToollessTextRunner;
}

export class OfficialTextRoutes {
  private readonly runner: ToollessTextRunner;
  private readonly allowSubscription: boolean;

  constructor(
    private registry: Pick<EngineAccountRegistry, 'hasEngine' | 'getEngine' | 'listAccounts' | 'readAccountSecret'>
      & Partial<Pick<EngineAccountRegistry, 'listEngines' | 'getAccount' | 'effectiveCommand' | 'subscribe'>>,
    private pool: Pick<AccountPoolSelector, 'pickAccount'> & Partial<Pick<AccountPoolSelector, 'recordRuntimeFailure'>>,
    send: typeof fetch = fetch,
    options?: OfficialTextRoutesOptions,
  ) {
    this.allowSubscription = Boolean(options?.runner);
    this.runner = options?.runner ?? new ToollessTextRunner({
      registry,
      pool,
      send,
      allowSubscriptionCli: false,
      recordAccountFailure: false,
    });
  }

  subscribe(check: () => void): () => void {
    return this.runner.subscribe(check);
  }

  accountEngine(accountId: string): string | undefined {
    try {
      const account = typeof this.registry.getAccount === 'function'
        ? this.registry.getAccount(accountId)
        : this.registry.listAccounts('claude-code').find(a => a.id === accountId);
      return account?.engine;
    } catch {
      return undefined;
    }
  }

  choices(): ToollessAccountChoice[] {
    return this.runner.listChoices().choices;
  }

  unsupported(): ToollessUnsupportedAccount[] {
    return this.runner.listChoices().unsupported;
  }

  prepare(route: TextRoute, projectIds: readonly string[]): (StewardReasoner & { binding: string }) | undefined {
    if (!projectIds.length || !routeSchema.safeParse(route).success) return;
    const prepared = this.runner.prepareAccount({
      accountId: route.accountId,
      model: route.model,
      projectIds,
      requireOfficialApiOnly: !this.allowSubscription,
    });
    if (!prepared) return;
    return {
      binding: prepared.binding,
      suggest: async (text, signal) => {
        if (!text.trim() || text.length > 6000) throw new Error('消息长度超限');
        let rawText: string;
        try {
          const out = await prepared.invoke({
            systemPrompt: instruction,
            userPrompt: text,
            maxTokens: 1200,
            maxPromptChars: 6000,
            maxResponseBytes: prepared.routeKind === 'official_api' ? 65536 : 256 * 1024,
            timeoutMs: 60_000,
            signal,
            deferPoolFault: true,
          });
          rawText = out.text.trim();
        } catch (err) {
          if (err instanceof ToollessReplyError) {
            const fault = err.poolFault;
            throw new StewardReplyError(
              err.message,
              fault ? () => this.runner.applyPoolFault(prepared.accountId, fault) : undefined,
            );
          }
          throw err;
        }
        try {
          // Accept a single JSON fence, never extract commands from surrounding prose or tool blocks.
          const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(rawText);
          const advice = adviceSchema.safeParse(JSON.parse(fenced?.[1] ?? rawText));
          if (advice.success) return advice.data;
        } catch { /* Do not include any upstream body in the error. */ }
        throw new StewardReplyError('无有效文字回复');
      },
    };
  }
}
