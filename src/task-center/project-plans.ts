/** 项目方案：模型只提交草案，管理员批准指定版本后才创建工作项。 */
import { z } from 'zod/v4';

const task = z.object({
  key: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  title: z.string().trim().min(1).max(200), goal: z.string().trim().min(1).max(8000),
  acceptance: z.string().trim().min(1).max(4000),
  template: z.enum(['development','product-analysis','standalone-test']).default('development'),
  dependsOn: z.array(z.string()).max(20).default([]),
}).strict();
export const ProjectPlanInputSchema = z.object({ content: z.string().trim().min(1).max(50000), tasks: z.array(task).min(1).max(20) }).strict().superRefine((plan, ctx) => {
  for (const section of ['问题','范围','方案','验收条件']) if (!new RegExp(`^##\\s*${section}\\s*$`,'m').test(plan.content)) ctx.addIssue({code:'custom',path:['content'],message:`方案缺少「${section}」章节`});
  const keys = new Set(plan.tasks.map(task=>task.key));
  if (keys.size !== plan.tasks.length) ctx.addIssue({code:'custom',path:['tasks'],message:'任务标识重复'});
  const map = new Map(plan.tasks.map(task=>[task.key,task]));
  const visited = new Set<string>(), visiting = new Set<string>();
  function walk(key: string): void {
    if (visited.has(key)) return;
    if (visiting.has(key)) { ctx.addIssue({code:'custom',path:['tasks'],message:'任务依赖存在循环'}); return; }
    visiting.add(key);
    for (const dependency of map.get(key)?.dependsOn ?? []) {
      if (!keys.has(dependency)) ctx.addIssue({code:'custom',path:['tasks'],message:`依赖 ${dependency} 不存在于此方案`});
      else walk(dependency);
    }
    visiting.delete(key); visited.add(key);
  }
  for (const key of keys) walk(key);
});
export type ProjectPlanInput = z.infer<typeof ProjectPlanInputSchema>;
export interface ProjectPlan extends ProjectPlanInput {
  id: string; projectId: string; messageId: string; version: number;
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested' | 'superseded';
  workItems: Record<string,string>; createdAt: string; decidedAt?: string; decisionNote?: string; decidedBy?: string;
}
