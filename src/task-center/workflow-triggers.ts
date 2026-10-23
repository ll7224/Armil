/**
 * 工作流触发方式检查 (Workflow Triggers)
 *
 * 只解析 GitHub Actions 工作流文件顶层的 `on:`（触发事件），不引入完整 YAML 解析器。支持三种写法：
 *   on: push                     on: [push, workflow_dispatch]
 *   on:
 *     push: { branches: [main] }
 *     workflow_dispatch:
 * 用于判定「生产发布是否只能手动触发」：发布工作流只允许 workflow_dispatch，
 * 仓库里也不能有推送时就自动发布的工作流。
 */

/** 解析出的顶层触发事件名；解析不出时返回空数组（调用方应按「无法确认」处理） */
export function parseWorkflowTriggers(yaml: string): string[] {
  const lines = yaml.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    // 顶层 on 键（YAML 1.1 中 on 可能被写成 "on" / 'on' / true）
    const match = /^(?:on|"on"|'on'|true)\s*:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const inline = match[1].replace(/\s+#.*$/, '').trim();
    if (inline.startsWith('[')) return inline.replace(/[[\]]/g, '').split(',').map(item => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    if (inline && !inline.startsWith('{')) return [inline.replace(/^['"]|['"]$/g, '')];
    if (inline.startsWith('{')) {
      return [...inline.matchAll(/([\w-]+)\s*:/g)].map(m => m[1]).filter((key, index, all) => all.indexOf(key) === index && !['branches', 'paths', 'types', 'inputs', 'tags'].includes(key));
    }
    // 块写法：取下一层缩进的键
    const triggers: string[] = [];
    let indent: number | undefined;
    for (const line of lines.slice(i + 1)) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const depth = line.length - line.trimStart().length;
      if (depth === 0) break;
      indent ??= depth;
      if (depth !== indent) continue;
      const key = /^\s*([\w-]+)\s*:/.exec(line)?.[1] ?? /^\s*-\s*([\w-]+)/.exec(line)?.[1];
      if (key) triggers.push(key);
    }
    return triggers;
  }
  return [];
}

/** 推送类触发：代码进入分支时就会运行 */
const PUSH_LIKE = new Set(['push', 'pull_request_target', 'release', 'deployment', 'workflow_run']);
/** 名称或路径带这些字样的工作流视为发布 / 部署类 */
const DEPLOY_LIKE = /deploy|release|publish|prod/i;

/**
 * 检查仓库的发布闸门。
 * @param release 配置的发布工作流（路径与触发事件）
 * @param others 仓库里其他工作流（路径、名称、触发事件）
 * @returns 拒绝原因；满足「只能手动发布」时返回 undefined
 */
export function releaseGateViolation(
  release: { path: string; triggers: string[] },
  others: Array<{ path: string; name: string; triggers: string[] }>,
): string | undefined {
  if (release.triggers.length === 0) return `无法确认发布工作流 ${release.path} 的触发方式，拒绝启用自动发布`;
  const extra = release.triggers.filter(trigger => trigger !== 'workflow_dispatch');
  if (!release.triggers.includes('workflow_dispatch')) return `发布工作流 ${release.path} 不支持手动触发（workflow_dispatch），无法由审批控制`;
  if (extra.length > 0) return `发布工作流 ${release.path} 还会被 ${extra.join('、')} 自动触发，合并后会直接发布；请改为只用 workflow_dispatch 手动触发`;
  for (const workflow of others) {
    const auto = workflow.triggers.filter(trigger => PUSH_LIKE.has(trigger));
    if (auto.length > 0 && DEPLOY_LIKE.test(`${workflow.name} ${workflow.path}`)) {
      return `工作流「${workflow.name}」（${workflow.path}）会在 ${auto.join('、')} 时自动运行，看起来是发布 / 部署流程；仓库合并后会直接发布，没有审批闸门，拒绝启用自动发布`;
    }
  }
  return undefined;
}
