/**
 * GitLab 令牌到期提醒（D23：人工轮换 + 提前提醒）
 *
 * 每个 GitLab 项目的令牌按到期日分三档提醒：到期前 30 天内、7 天内、已过期，每档只发一次；
 * 换了令牌（到期日变化）后重新计算。到期日优先从 GitLab 读取（/personal_access_tokens/self），
 * 读不到时用接入页填写的 tokenExpiresAt。GitLab 令牌在到期日当天 UTC 零点失效。
 * 提醒作为「需要我决定」通知登记，由通知器经飞书发出；没有配置通道时只登记不发送。
 */
import type { CodeHost, RepoRef } from './code-host.js';
import { repoRefOf } from './code-host.js';
import type { ProjectConfig } from './config.js';
import type { GitLabCodeHost } from './gitlab-host.js';
import type { TaskStore } from './store.js';

const DAY = 86_400_000;
/** 检查周期 */
const CHECK_INTERVAL_MS = 12 * 3_600_000;

/** 到期日距现在的整天数（到期日当天 UTC 零点失效，已过为 0 或负数） */
export function daysUntil(expiresAt: string, now: number): number {
  return Math.ceil((Date.parse(`${expiresAt}T00:00:00Z`) - now) / DAY);
}

/** 应发的提醒档位；还早时为 undefined */
export function reminderStage(days: number): 'expired' | '7' | '30' | undefined {
  return days <= 0 ? 'expired' : days <= 7 ? '7' : days <= 30 ? '30' : undefined;
}

export interface GitLabTokenAlertsOptions {
  store: TaskStore;
  projects: readonly ProjectConfig[];
  /** 按仓库取 GitLab 适配器（与业务共用）；不可用时为原因字符串 */
  hostFor: (repo: RepoRef) => CodeHost | string;
  now?: () => number;
  onError?: (projectId: string, error: unknown) => void;
}

export class GitLabTokenAlerts {
  private timer?: NodeJS.Timeout;
  private readonly now: () => number;

  constructor(private readonly options: GitLabTokenAlertsOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** 检查一遍所有 GitLab 项目，到档的登记提醒；返回各项目读到的到期日（测试与日志用） */
  async check(): Promise<Record<string, string | undefined>> {
    const result: Record<string, string | undefined> = {};
    for (const project of this.options.projects) {
      if (project.repository?.platform !== 'gitlab') continue;
      try {
        const host = this.options.hostFor(repoRefOf(project.repository));
        const read = typeof host === 'string' ? undefined : await (host as GitLabCodeHost).tokenExpiry?.().catch(() => undefined);
        const expiresAt = read ?? project.repository.tokenExpiresAt;
        result[project.id] = expiresAt;
        if (expiresAt) this.remind(project, expiresAt);
      } catch (error) {
        this.options.onError?.(project.id, error);
      }
    }
    return result;
  }

  private remind(project: ProjectConfig, expiresAt: string): void {
    const days = daysUntil(expiresAt, this.now());
    const stage = reminderStage(days);
    if (!stage) return;
    const repo = `${project.repository!.host ?? 'gitlab.com'}/${project.repository!.owner}/${project.repository!.repo}`;
    this.options.store.enqueueNotification({
      key: `gitlab-token:${project.id}:${expiresAt}:${stage}`,
      kind: 'decision',
      projectId: project.id,
      title: stage === 'expired' ? 'GitLab 令牌已过期' : `GitLab 令牌将在 ${days} 天后到期`,
      body: [
        `项目 ${project.name} 的 GitLab 项目访问令牌${stage === 'expired' ? `已于 ${expiresAt} 过期，交付、CI 核对与门禁会停在待人处理` : `将于 ${expiresAt} 到期`}。`,
        `请在 GitLab（${repo} → 设置 → 访问令牌）生成新的项目访问令牌（Maintainer，权限范围 api 与 write_repository），填进偃师「接入 → 项目」后重启核心。`,
      ].join('\n'),
    });
  }
}
