/**
 * 核心管理 API 客户端：所有请求都带管理员令牌（Bearer）。
 */
import { AuthError } from './sse.js';
import type { BoardItem, NewWorkItem, ProjectSummary, Snapshot } from './types.js';

export class CoreClient {
  /**
   * @param baseUrl 核心地址，例如 http://127.0.0.1:7420（末尾不带斜杠）
   * @param token 管理员令牌（从钥匙串读取）
   */
  constructor(readonly baseUrl: string, readonly token: string) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', ...init.headers },
    });
    if (res.status === 401) throw new AuthError('令牌无效或已被吊销');
    const body = await res.json().catch(() => ({})) as T & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    return body;
  }

  /** 健康检查不需要令牌，用于判断地址是否正确 */
  async health(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/health`);
      return res.ok;
    } catch {
      return false;
    }
  }

  projects(): Promise<{ projects: ProjectSummary[] }> {
    return this.request('/api/v1/projects');
  }

  snapshot(): Promise<Snapshot> {
    return this.request('/api/v1/snapshot');
  }

  publish(input: NewWorkItem): Promise<BoardItem> {
    return this.request('/api/v1/work-items', { method: 'POST', body: JSON.stringify(input) });
  }
}
