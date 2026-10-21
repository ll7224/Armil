export interface StageDefinition {
  key: string;
  capability: string;
}

export interface StageTemplate {
  id: string;
  name: string;
  stages: readonly StageDefinition[];
}

// The other built-in templates (development, product analysis) need gate approvals and land with those slices.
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

export type StageTemplateId = keyof typeof STAGE_TEMPLATES;

export const STAGE_TEMPLATE_IDS = Object.keys(STAGE_TEMPLATES) as [StageTemplateId, ...StageTemplateId[]];
