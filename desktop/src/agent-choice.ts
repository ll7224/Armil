/**
 * 新建任务时按阶段能力指定执行 Agent（#90）的纯函数。
 * 指定只对该能力阶段的第一次认领有效；之后的重试与返工恢复自动选择。
 */
import type { PublishAgentOptions } from './types.js';
import { esc } from './ui/dom.js';

/** 各任务类型会经过的、可由 Agent 执行的阶段能力；自动判断时分类后可能走开发或产品分析 */
export const TEMPLATE_CAPABILITIES: Record<string, string[]> = {
  '': ['classify', 'product', 'develop', 'test'],
  development: ['product', 'develop', 'test'],
  'product-analysis': ['product'],
  'standalone-test': ['test', 'report'],
};

/** 能力在界面上的叫法 */
export const CAPABILITY_LABELS: Record<string, string> = {
  classify: '分类', product: '产品', develop: '研发', test: '测试', report: '报告',
};

/**
 * 渲染「执行 Agent」选择：只列出所选任务类型会经过、且项目里有合格 Agent 的能力。
 * @param chosen 已选的能力 → Agent id，切换项目或类型后保留仍可用的选择
 */
export function agentChoiceHtml(options: PublishAgentOptions['options'], template: string, chosen: Record<string, string> = {}): string {
  const wanted = TEMPLATE_CAPABILITIES[template] ?? TEMPLATE_CAPABILITIES[''];
  const rows = wanted.flatMap(capability => {
    const agents = options.find(item => item.capability === capability)?.agents ?? [];
    return agents.length ? [row(capability, agents, chosen[capability])] : [];
  });
  if (!rows.length) return '';
  return `<fieldset class="input agent-choice"><legend>执行 Agent（可选）</legend>${rows.join('')}
    <p class="setup-note">只对该阶段第一次执行有效；之后的重试、返工按自动规则选择。指定的 Agent 忙时会等待，不会改派。</p></fieldset>`;
}

function row(capability: string, agents: PublishAgentOptions['options'][number]['agents'], selected?: string): string {
  const label = CAPABILITY_LABELS[capability] ?? capability;
  return `<label class="input"><span>${esc(label)}阶段</span><select name="agent:${esc(capability)}"><option value="">自动选择</option>${agents.map(agent =>
    `<option value="${esc(agent.id)}"${agent.id === selected ? ' selected' : ''}${agent.reason && agent.id !== selected ? ' disabled' : ''}>${esc(agent.role)}（${esc(agent.id)}）· ${esc(agent.engine)} · ${esc(agent.model)}${agent.reason ? ` · 不可用：${esc(agent.reason)}` : ''}</option>`).join('')}</select></label>`;
}

/** 从表单读出指定：只保留当前类型会经过的能力，空值表示自动选择 */
export function readAgentChoice(data: FormData, template: string): Record<string, string> {
  const wanted = TEMPLATE_CAPABILITIES[template] ?? TEMPLATE_CAPABILITIES[''];
  const result: Record<string, string> = {};
  for (const capability of wanted) {
    const value = String(data.get(`agent:${capability}`) ?? '').trim();
    if (value) result[capability] = value;
  }
  return result;
}
