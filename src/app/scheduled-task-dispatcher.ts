/**
 * 定时任务分发入口模块 (Scheduled Task Dispatcher)
 *
 * 功能：
 * 将到期的定时任务解耦分发至具体执行器（runScheduledTaskDirectly）。
 */
import type { AppRuntime } from './runtime.js';
import type { ScheduledTask } from '../core/schedule.js';
import { runScheduledTaskDirectly } from './scheduled-task-runner.js';

export async function dispatchScheduledTask(options: {
  runtime: AppRuntime;
  task: ScheduledTask;
  scheduledFor: string;
  defaultProductDeliveryMode: 'local' | 'lark-doc';
}): Promise<{ sessionId?: string }> {
  return runScheduledTaskDirectly(options);
}
