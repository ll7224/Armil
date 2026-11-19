/**
 * 出站通知器 (Notifier)
 *
 * 订阅看板事件，把四类需要人知道的事转成通知并经通道推送：
 * - decision：进入「需要我决定」——门禁审批（方案 / 合并 / 发布）、越界请求、待澄清、待批准的改变方案、
 *   没能确认旧执行退出的运行中纠正，以及其他转为待人处理的阶段；
 * - failed：工作项执行失败（含被停止或拒绝）；
 * - budget：执行用量异常——单次执行尝试的用量超过提醒阈值（D21，只提醒、不中止；沿用原通知种类名以兼容已有配置与记录）；
 * - released：发布流水线运行成功、核验完成。
 * 每条通知按业务键只登记一次，并持久化「已处理到的事件序号」：核心重启后从断点继续，不重发也不漏发。
 * 判断是否仍待处理时以数据库当前状态为准，因此重启后补处理旧事件时，已被处理掉的事项不会再通知。
 * 发送失败按指数退避重试，达到上限后记为 failed。
 */
import { createHash } from 'node:crypto';
import { feishuDecisions, FeishuChannel, type Channel, type ChannelTarget, type ClarificationAction, type DecisionAction } from './channel.js';
import { corePublicUrl, type ProjectConfig, type TaskCenterConfig } from './config.js';
import { GATE_NAMES, gateSubjectText, type NotificationKind, type TaskEvent, type TaskStore, type WorkItem } from './store.js';

/** 桌面深链接 */
export function taskLink(workItemId: string): string {
  return `agent-os://task/${workItemId}`;
}

/** 由事件得到的一条通知（尚未登记） */
export interface PendingNotification {
  key: string;
  kind: NotificationKind;
  projectId: string;
  workItemId?: string;
  title: string;
  body: string;
  link?: string;
}

/** 正文里引用的长文本截断到这么多字符 */
const EXCERPT = 300;
const excerpt = (text: string) => (text.length > EXCERPT ? `${text.slice(0, EXCERPT)}…` : text);

/**
 * 把一条看板事件转成通知；不需要通知时返回 undefined。
 * 「是否仍待处理」按数据库当前状态判断，而不是事件发生时的快照。
 */
export function notificationFor(event: TaskEvent, store: TaskStore): PendingNotification | undefined {
  const forItem = (item: WorkItem, kind: NotificationKind, key: string, title: string, body: string): PendingNotification => ({
    key, kind, projectId: item.projectId, workItemId: item.id, title: `${title}：${item.title}`, body, link: taskLink(item.id),
  });
  switch (event.type) {
    case 'gate.updated': {
      const gate = store.getGate(event.payload.gate.id);
      if (gate?.status !== 'pending') return undefined;
      const item = store.getWorkItem(gate.workItemId)!;
      const subject = gateSubjectText(gate);
      return forItem(item, 'decision', `gate:${gate.id}`, `待${GATE_NAMES[gate.gate]}`, `${subject}等你决定。`);
    }
    case 'escalation.updated': {
      const escalation = store.getEscalation(event.payload.escalation.id);
      if (escalation?.status !== 'pending') return undefined;
      const item = store.getWorkItem(escalation.workItemId)!;
      return forItem(item, 'decision', `escalation:${escalation.id}`, '越界请求待处理',
        `**${escalation.subject}**${escalation.detail ? `\n${excerpt(escalation.detail)}` : ''}\n执行已暂停，等你批准或拒绝。`);
    }
    case 'artifact.updated': {
      const artifact = store.getArtifact(event.payload.artifact.id);
      if (artifact?.kind !== 'clarification' || artifact.status !== 'pending') return undefined;
      const item = store.getWorkItem(artifact.workItemId)!;
      return forItem(item, 'decision', `clarification:${artifact.id}`, '待澄清',
        `产品阶段有 ${artifact.questions!.length} 个问题等你回答：\n${artifact.questions!.map((question, index) => {
          const options = artifact.questionOptions?.[index];
          return `- ${question}${options ? `（推荐：${options.choices[options.recommended]}）` : ''}`;
        }).join('\n')}`);
    }
    case 'project_plan.updated': {
      const plan = store.getProjectPlan(event.payload.plan.id);
      if (plan?.status !== 'pending') return undefined;
      return {
        key: `project_plan:${plan.id}`, kind: 'decision', projectId: plan.projectId, title: `待审核项目方案：第 ${plan.version} 版`,
        body: `产品经理在项目对话里提交了第 ${plan.version} 版方案，拆成 ${plan.tasks.length} 个任务：\n${plan.tasks.map(task => `- ${task.title}`).join('\n')}`,
      };
    }
    case 'stage_task.updated': {
      const stage = store.getStageTask(event.payload.stageTask.id);
      if (!stage) return undefined;
      const item = store.getWorkItem(stage.workItemId)!;
      if (stage.status === 'needs_attention') {
        // 已由门禁、越界请求或澄清的通知覆盖时不重复通知
        const covered = store.listGates({ stageId: stage.id, status: 'pending' }).length > 0
          || store.listEscalations({ stageId: stage.id, status: 'pending' }).some(escalation => escalation.attempt === stage.attempts)
          || store.listArtifacts({ stageId: stage.id, kind: 'clarification', status: 'pending' }).length > 0;
        if (covered) return undefined;
        return forItem(item, 'decision', `attention:${stage.id}:${stage.attempts}`, '需要处理', `阶段 ${stage.stageKey}：${excerpt(stage.attentionReason ?? '待人处理')}`);
      }
      if (stage.stageKey === 'release' && stage.status === 'completed'
        && store.listOperations(item.id, 'release').some(op => op.status === 'done' && op.result?.conclusion === 'success'
          && typeof op.result.deploymentId === 'number' && typeof op.result.verifiedAt === 'string')) {
        return forItem(item, 'released', `released:${item.id}`, '发布完成', excerpt(stage.result ?? '发布流水线运行成功，已核验'));
      }
      return undefined;
    }
    case 'work_item.instruction': {
      const instruction = store.getInstruction(event.payload.instruction.id);
      if (!instruction) return undefined;
      const item = store.getWorkItem(instruction.workItemId)!;
      if (instruction.status === 'awaiting_approval')
        return forItem(item, 'decision', `instruction:${instruction.id}`, '改变方案待批准',
          `**${excerpt(instruction.body)}**\n${instruction.targetWorkItemId === item.id ? '旧执行已停止，任务暂停中' : '原任务已合并，修正任务暂停中'}，等你在偃师批准或拒绝。`);
      // 没能确认旧执行退出：任务一直暂停，每条要求只提醒一次（之后自动再试）
      if (instruction.status === 'pausing' && instruction.exitError)
        return forItem(item, 'decision', `instruction-exit:${instruction.id}`, '追加要求未能生效',
          `没能确认旧执行已退出：${excerpt(instruction.exitError)}\n任务保持暂停，核心会自动再试；恢复执行环境后即可继续。`);
      return undefined;
    }
    case 'work_item.relation': {
      const relation = store.getRelation(event.payload.relation.id);
      if (!relation) return undefined;
      const target = store.getWorkItem(relation.targetWorkItemId)!;
      const source = store.getWorkItem(relation.sourceWorkItemId)!;
      const what = relation.kind === 'depends_on' ? `前置依赖：先完成「${source.title}」（项目 ${source.projectId}）` : `资料关联：来自「${source.title}」（项目 ${source.projectId}）`;
      if (relation.status === 'awaiting_decision')
        return forItem(target, 'decision', `relation:${relation.id}`, '关系安排待批准', `${what}\n原因：${excerpt(relation.reason)}${relation.evidence ? `\n依据：${excerpt(relation.evidence)}` : ''}\n会改变目标、优先级或交付承诺，批准前不生效。`);
      // 已送达后来源又有了新结论：不替换已载入的版本，由人决定是否给目标追加要求
      if (relation.status === 'active' && relation.delivered && relation.sourceChangedAt)
        return forItem(target, 'decision', `relation-changed:${relation.id}`, '交给它的资料已有新版本',
          `${what}\n目标已载入旧版本（第 ${relation.delivered.attempt} 次尝试），新版本没有替换进去。需要时给目标追加要求。`);
      return undefined;
    }
    case 'attempt.usage_alert': {
      const alert = event.payload;
      const item = alert.workItemId ? store.getWorkItem(alert.workItemId) : undefined;
      const stage = store.getStageTask(alert.stageId);
      if (!item) return undefined;
      return forItem(item, 'budget', `usage:${alert.stageId}:${alert.attempt}`, '执行用量异常',
        `阶段 ${stage?.stageKey ?? alert.stageId} 第 ${alert.attempt} 次执行：${alert.reason}。执行未中止，可能卡在循环里，请在桌面端查看日志。`);
    }
    case 'work_item.updated': {
      const item = store.getWorkItem(event.payload.workItem.id);
      if (item?.status !== 'failed') return undefined;
      const failedStage = store.listStageTasks(item.id).find(stage => stage.status === 'failed');
      const reason = item.stopReason ?? failedStage?.error ?? '执行失败';
      return forItem(item, 'failed', `failed:${item.id}:${item.endedAt ?? item.updatedAt}`, item.stopReason ? '任务已停止' : '执行失败',
        `${failedStage ? `阶段 ${failedStage.stageKey}：` : ''}${excerpt(reason)}`);
    }
    default:
      return undefined;
  }
}

/** 通道及其按项目解析出的接收方 */
export interface ChannelRoute {
  channel: Channel;
  /** 推送哪些种类 */
  kinds: readonly NotificationKind[];
  /** 某项目的接收方 */
  targetFor(projectId: string): ChannelTarget;
  /** 是否开放了飞书入站（D22）：开放时待澄清通知附带作答表单 */
  inbound?: boolean;
}

export interface NotifierOptions {
  store: TaskStore;
  route: ChannelRoute;
  projects: ProjectConfig[];
  /** 最多发送几次，默认 5 */
  maxAttempts?: number;
  /** 第一次重试的等待（毫秒），之后每次翻倍；默认 30 秒 */
  retryBaseMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export class Notifier {
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  /** 正在处理时又有新事件：处理完再来一轮 */
  private running?: Promise<void>;
  private again = false;
  private readonly now: () => number;

  constructor(private readonly options: NotifierOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * 开始订阅。首次启用时从当前最新事件开始（不补发启用前的历史）；之后按持久化的序号继续。
   */
  start(): void {
    const { store } = this.options;
    if (store.notifierCursor() === undefined) store.setNotifierCursor(store.latestEventSeq());
    this.unsubscribe = store.onEvents(() => void this.kick());
    // 定时重试发送失败的通知
    this.timer = setInterval(() => void this.kick(), Math.min(this.options.retryBaseMs ?? 30_000, 30_000));
    void this.kick();
  }

  stop(): void {
    this.unsubscribe?.();
    clearInterval(this.timer);
  }

  /** 开放入站时，待澄清通知附带作答表单，待决定的门禁、越界请求与项目方案附带决定按钮 */
  private actionFor(key: string): { clarification: ClarificationAction } | { decision: DecisionAction } | Record<string, never> {
    if (!this.options.route.inbound) return {};
    return key.startsWith('clarification:') ? clarificationAction(this.options.store, key) : decisionAction(this.options.store, key);
  }

  /** 处理新事件并发送到期的通知；并发调用会合并为一轮 */
  kick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          this.collect();
          await this.deliver();
        } catch (error) {
          this.options.onError?.(error);
        }
      } while (this.again);
    })().finally(() => { this.running = undefined; });
    return this.running;
  }

  /** 把游标之后的事件转成通知并登记，然后推进游标 */
  private collect(): void {
    const { store } = this.options;
    let cursor = store.notifierCursor() ?? 0;
    for (let batch = store.listEventsAfter(cursor); batch.length > 0; batch = store.listEventsAfter(cursor)) {
      for (const event of batch) {
        const notification = notificationFor(event, store);
        if (notification && this.options.route.kinds.includes(notification.kind)) store.enqueueNotification(notification);
      }
      cursor = batch.at(-1)!.seq;
      store.setNotifierCursor(cursor);
    }
  }

  /** 发送到期的通知 */
  private async deliver(): Promise<void> {
    const { store, route, projects } = this.options;
    const maxAttempts = this.options.maxAttempts ?? 5;
    const base = this.options.retryBaseMs ?? 30_000;
    for (const notification of store.listNotifications({ dueOnly: true })) {
      const projectName = projects.find(project => project.id === notification.projectId)?.name ?? notification.projectId;
      try {
        const messageId = await route.channel.notify(
          { deliveryId: createHash('sha256').update(notification.key).digest('hex').slice(0, 48), kind: notification.kind, title: notification.title, body: notification.body, link: notification.link, workItemId: notification.workItemId, projectName,
            ...this.actionFor(notification.key) },
          route.targetFor(notification.projectId),
        );
        store.recordNotificationAttempt(notification.key, { ok: true, ...(messageId ? { messageId } : {}) });
      } catch (error) {
        const attempts = notification.attempts + 1;
        const retryAt = attempts < maxAttempts ? new Date(this.now() + base * 2 ** (attempts - 1)).toISOString() : undefined;
        store.recordNotificationAttempt(notification.key, { ok: false, error: error instanceof Error ? error.message : String(error), retryAt });
      }
    }
  }
}

/** 卡片上展示的方案正文摘要上限（字符），完整内容在偃师中查看 */
const DETAIL_EXCERPT = 1_500;
const detailExcerpt = (text: string) => (text.length > DETAIL_EXCERPT ? `${text.slice(0, DETAIL_EXCERPT)}…\n\n（内容较长，完整版本请在偃师中查看）` : text);

/**
 * 业务键 gate:<id>、escalation:<id>、project_plan:<id> 的通知在开放入站时附带可在飞书做的决定（D22）；
 * 发送时对象已不再待决定则不带。允许的决定由 feishuDecisions 给出，入站提交时还会再核对一次。
 */
function decisionAction(store: TaskStore, key: string): { decision: DecisionAction } | Record<string, never> {
  const [, prefix, id] = /^(gate|escalation|project_plan):(.+)$/.exec(key) ?? [];
  if (prefix === 'gate') {
    const gate = store.getGate(id);
    if (gate?.status !== 'pending') return {};
    const content = gate.gate === 'plan' ? String(gate.subject.content ?? '') : '';
    const pr = gate.gate !== 'plan' && gate.subject.prUrl ? `[PR #${String(gate.subject.prNumber)}](${String(gate.subject.prUrl)})` : '';
    return { decision: { object: 'gate', id, version: gate.objectVersion, ...feishuDecisions('gate', gate.gate), notificationKey: key,
      ...(content ? { detail: `**方案摘要**\n${detailExcerpt(content)}` } : pr ? { detail: pr } : {}) } };
  }
  if (prefix === 'escalation') {
    const escalation = store.getEscalation(id);
    if (escalation?.status !== 'pending') return {};
    return { decision: { object: 'escalation', id, ...feishuDecisions('escalation'), notificationKey: key } };
  }
  if (prefix === 'project_plan') {
    const plan = store.getProjectPlan(id);
    if (plan?.status !== 'pending') return {};
    const tasks = plan.tasks.map(task => `- **${task.title}**${task.dependsOn.length ? `（前置：${task.dependsOn.join('、')}）` : ''}`).join('\n');
    return { decision: { object: 'project_plan', id, version: String(plan.version), ...feishuDecisions('project_plan'), notificationKey: key,
      detail: `**任务拆分**\n${tasks}\n\n**方案摘要**\n${detailExcerpt(plan.content)}` } };
  }
  return {};
}

/** 业务键 clarification:<id> 的通知在开放入站时附带作答表单；发送时澄清已不再待作答则不带表单 */
function clarificationAction(store: TaskStore, key: string): { clarification: ClarificationAction } | Record<string, never> {
  const id = /^clarification:(.+)$/.exec(key)?.[1];
  const artifact = id ? store.getArtifact(id) : undefined;
  if (artifact?.kind !== 'clarification' || artifact.status !== 'pending' || !artifact.questions) return {};
  return { clarification: { artifactId: artifact.id, version: artifact.version, questions: artifact.questions, notificationKey: key,
    ...(artifact.questionOptions ? { options: artifact.questionOptions } : {}) } };
}

/**
 * 按配置组装通道路由：未配置通道或凭证环境变量缺失时返回不可用原因，核心照常运行、不发通知。
 * @param env 读取凭证的环境变量，默认 process.env
 */
export function channelRouteFromConfig(
  config: Pick<TaskCenterConfig, 'channels' | 'projects' | 'listen'>,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): { route: ChannelRoute } | { unavailable: string } {
  const feishu = config.channels.feishu;
  if (!feishu) return { unavailable: '未配置通信通道，不发送通知' };
  const appId = env[feishu.appIdEnv];
  const appSecret = env[feishu.appSecretEnv];
  if (!appId || !appSecret) return { unavailable: `环境变量 ${feishu.appIdEnv} / ${feishu.appSecretEnv} 未设置，飞书通知已停用` };
  return {
    route: {
      channel: new FeishuChannel({ appId, appSecret, baseUrl: feishu.baseUrl, openBaseUrl: corePublicUrl(config.listen), ...(fetchImpl ? { fetchImpl } : {}) }),
      kinds: feishu.events,
      inbound: feishu.inbound.enabled && feishu.inbound.operators.length > 0,
      targetFor: projectId => ({
        idType: feishu.receiveIdType,
        // 项目专属接收方优先，否则用全局接收方
        id: config.projects.find(project => project.id === projectId)?.notifications?.feishuReceiveId ?? feishu.receiveId,
      }),
    },
  };
}
