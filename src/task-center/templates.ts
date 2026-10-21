/** 内置阶段模板：工作项创建时按模板生成有序的阶段任务 */

/** 模板中的一个阶段 */
export interface StageDefinition {
  /** 阶段标识，例如 test */
  key: string;
  /** 执行该阶段所需的能力，用于匹配 Agent */
  capability: string;
}

export interface StageTemplate {
  id: string;
  /** 展示名称 */
  name: string;
  /** 按执行顺序排列的阶段 */
  stages: readonly StageDefinition[];
}

/** 首版模板注册表。「开发」「产品分析」模板依赖门禁审批，随对应切片加入 */
export const STAGE_TEMPLATES = {
  'standalone-test': {
    id: 'standalone-test',
    name: '独立测试',
    stages: [
      { key: 'classify', capability: 'classify' },
      { key: 'test', capability: 'test' },
      { key: 'report', capability: 'report' },
    ],
  },
} as const satisfies Record<string, StageTemplate>;

/** 合法的模板 id 联合类型 */
export type StageTemplateId = keyof typeof STAGE_TEMPLATES;

/** 模板 id 列表（非空元组），供 Zod enum 校验使用 */
export const STAGE_TEMPLATE_IDS = Object.keys(STAGE_TEMPLATES) as [StageTemplateId, ...StageTemplateId[]];
