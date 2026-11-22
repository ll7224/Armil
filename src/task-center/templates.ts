/**
 * 内置阶段模板 (Stage Templates)
 *
 * 工作项的阶段分两段生成：
 * 1. 发布时未指定模板 → 只生成一个「分类」阶段（模板记为 triage）；
 * 2. 分类完成后，由核心按分类结果确定模板，再把模板的后续阶段追加到分类阶段之后。
 * 发布时已指定模板则跳过分类，直接生成模板阶段。
 */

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
  /** 按执行顺序排列的阶段（不含分类阶段） */
  stages: readonly StageDefinition[];
}

/** 分类阶段：所有未指定模板的手动任务的第一个阶段，由直连 API 的分类 Agent 执行 */
export const CLASSIFY_STAGE: StageDefinition = { key: 'classify', capability: 'classify' };

/** 产品拆解阶段：需求含糊的开发任务会在研发前插入这一阶段 */
export const PRODUCT_STAGE: StageDefinition = { key: 'product', capability: 'product' };

/**
 * 首版模板注册表。方案审核不是单独的阶段：产品阶段提交方案后停在「待方案审核」，
 * 批准后产品阶段才完成（见 product.ts），因此「产品分析」只有一个产品阶段。
 */
export const STAGE_TEMPLATES = {
  session: {
    id: 'session',
    name: '会话',
    stages: [{ key: 'session', capability: 'develop' }],
  },
  development: {
    id: 'development',
    name: '开发',
    stages: [
      { key: 'develop', capability: 'develop' },
      // 核心内置：检查改动后推送分支并创建 / 更新草稿 PR
      { key: 'deliver', capability: 'deliver' },
      // 核心内置：轮询 PR 头提交的 CI 与预览；失败则退回研发
      { key: 'ci', capability: 'ci' },
      // 测试 Agent 检验固定的提交（与预览）；失败则退回研发
      { key: 'test', capability: 'test' },
      // 核心内置：合并门禁，人工批准绑定头提交与证据后由 App 合并
      { key: 'merge', capability: 'merge' },
      // 核心内置：发布门禁，人工批准绑定合并提交、环境与流水线配置后触发发布并核验结果
      { key: 'release', capability: 'release' },
    ],
  },
  'product-analysis': {
    id: 'product-analysis',
    name: '产品分析',
    stages: [PRODUCT_STAGE],
  },
  'standalone-test': {
    id: 'standalone-test',
    name: '独立测试',
    stages: [
      { key: 'test', capability: 'test' },
      { key: 'report', capability: 'report' },
    ],
  },
} as const satisfies Record<string, StageTemplate>;

/** 可选的模板 id 联合类型 */
export type StageTemplateId = keyof typeof STAGE_TEMPLATES;

/** 模板 id 列表（非空元组），供 Zod enum 校验使用 */
export const STAGE_TEMPLATE_IDS = Object.keys(STAGE_TEMPLATES) as [StageTemplateId, ...StageTemplateId[]];

/** 尚未分类的工作项的模板标记 */
export const TRIAGE_TEMPLATE = 'triage';

/** 工作项上记录的模板：已确定的模板，或尚未分类的 triage */
export type WorkItemTemplate = StageTemplateId | typeof TRIAGE_TEMPLATE;

/** 工作项模板的全部取值，供 Zod enum 校验使用 */
export const WORK_ITEM_TEMPLATES = [TRIAGE_TEMPLATE, ...STAGE_TEMPLATE_IDS] as [WorkItemTemplate, ...WorkItemTemplate[]];

/**
 * 生成某模板的阶段列表。
 * @param needsProduct 仅对「开发」模板有效：需求含糊时在研发前插入产品拆解
 */
export function templateStages(template: StageTemplateId, options: { needsProduct?: boolean } = {}): StageDefinition[] {
  const stages: StageDefinition[] = [...STAGE_TEMPLATES[template].stages];
  if (template === 'development' && options.needsProduct) stages.unshift(PRODUCT_STAGE);
  return stages;
}
