/** 基于指定 Git 树检查发布契约。工作流的名称、事件和输入都来自该版本的 YAML。 */
import { parseDocument } from 'yaml';
import type { CodeHost, RepoRef } from './code-host.js';
import type { ProjectConfig } from './config.js';

type Dict = Record<string, unknown>;
const mapping = (value: unknown): value is Dict => !!value && typeof value === 'object' && !Array.isArray(value);
function workflowYaml(text: string): Dict {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('无法解析工作流 YAML');
  const value: unknown = doc.toJS({ maxAliasCount: 100 });
  if (!mapping(value)) throw new Error('工作流必须是 YAML 对象');
  return value;
}
function triggersOf(doc: Dict): string[] {
  const on = doc.on;
  const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : mapping(on) ? Object.keys(on) : [];
  return events.every(key => typeof key === 'string' && /^[a-z][a-z0-9_]*$/.test(key)) ? events : [];
}
export function parseWorkflowTriggers(yaml: string): string[] {
  try { return triggersOf(workflowYaml(yaml)); } catch { return []; }
}

interface Workflow { path: string; name?: string; triggers: string[]; reviewed?: boolean; calledByAuto?: boolean }
const DEPLOY_LIKE = /deploy|release|publish|prod/i;
export function releaseGateViolation(release: Workflow, others: Workflow[]): string | undefined {
  if (!release.triggers.length) return `无法确认发布工作流 ${release.path} 的触发方式`;
  if (!release.triggers.includes('workflow_dispatch')) return `发布工作流 ${release.path} 不支持手动触发（workflow_dispatch），无法由审批控制`;
  const extra = release.triggers.filter(trigger => trigger !== 'workflow_dispatch');
  if (extra.length) return `发布工作流 ${release.path} 还会被 ${extra.join('、')} 自动触发，合并后会直接发布；请改为只用 workflow_dispatch 手动触发`;
  for (const other of others) {
    if (!other.triggers.length) return `无法确认工作流 ${other.path} 的触发方式`;
    const auto = other.triggers.filter(event => event !== 'workflow_dispatch' && (event !== 'workflow_call' || other.calledByAuto));
    if (!auto.length) continue;
    if (DEPLOY_LIKE.test(`${other.name} ${other.path}`)) return `工作流「${other.name}」（${other.path}）会在 ${auto.join('、')} 时自动运行，看起来是发布 / 部署流程；仓库合并后会直接发布，没有审批闸门`;
    if (!other.reviewed) return `自动运行的工作流 ${other.path} 尚未按当前文件版本确认为纯 CI，请在 release.reviewedCi 中登记已审阅的文件名和 Git blob SHA`;
  }
}

function approvedRef(value: unknown, bound: Set<string>, dispatchBound: Set<string>): boolean {
  if (typeof value !== 'string') return false;
  const ref = value.trim();
  if (/^\$\{\{\s*github\.sha\s*\}\}$/.test(ref)) return true;
  const input = /^\$\{\{\s*(github\.event\.)?inputs\.([\w-]+)\s*\}\}$/.exec(ref);
  return !!input && (input[1] ? dispatchBound : bound).has(input[2]);
}

/** 默认 checkout 由固定发布分支绑定。显式 checkout 和复用工作流的输入需要沿实际调用核对。 */
function checkReleaseCheckout(path: string, files: Map<string, { doc: Dict }>, inputs: Record<string, string>) {
  const dispatchBound = new Set(Object.keys(inputs).filter(key => inputs[key] === '{{mergedSha}}'));
  const checked = new Set<string>();
  function visit(path: string, bound: Set<string>) {
    const key = JSON.stringify([path, [...bound].sort()]);
    if (checked.has(key)) return;
    checked.add(key);
    const jobs = files.get(path)?.doc.jobs;
    if (!mapping(jobs) || !Object.keys(jobs).length) throw new Error(`发布工作流 ${path} 缺少可执行的 job`);
    for (const job of Object.values(jobs)) {
      if (!mapping(job)) continue;
      if (typeof job.uses === 'string' && job.uses.startsWith('./')) {
        const forwarded = Object.entries(mapping(job.with) ? job.with : {}).filter(([, value]) => approvedRef(value, bound, dispatchBound));
        visit(job.uses.slice(2), new Set(forwarded.map(([name]) => name)));
      }
      for (const step of Array.isArray(job.steps) ? job.steps : []) {
        if (!mapping(step) || !/^actions\/checkout@/i.test(String(step.uses)) || !mapping(step.with) || step.with.ref === undefined) continue;
        if (!approvedRef(step.with.ref, bound, dispatchBound)) throw new Error(`${path} 的 checkout.ref 必须检出 github.sha 或绑定 {{mergedSha}} 的输入`);
      }
    }
  }
  visit(path, dispatchBound);
}

export async function inspectReleaseWorkflows(host: Pick<CodeHost, 'getWorkflowFile' | 'listWorkflows'>, repo: RepoRef, ref: string, release: NonNullable<ProjectConfig['release']>) {
  const path = `.github/workflows/${release.workflow}`;
  const workflows = await host.listWorkflows(repo, ref);
  /** calls：本仓库内按 ./ 引用的复用工作流；remote：按 owner/repo/路径@版本 引用的复用工作流（含按完整路径引用本仓库的） */
  const files = new Map<string, Workflow & { sha: string; doc: Dict; calls: string[]; remote: string[] }>();
  for (const entry of workflows) {
    const file = await host.getWorkflowFile(repo, entry.path, ref);
    if (!file?.sha) throw new Error(`无法读取 ${ref} 上的工作流 ${entry.path}`);
    const doc = workflowYaml(file.content);
    const calls: string[] = [], remote: string[] = [];
    for (const job of Object.values(mapping(doc.jobs) ? doc.jobs : {})) {
      if (!mapping(job) || typeof job.uses !== 'string') continue;
      if (job.uses.startsWith('./')) calls.push(job.uses.slice(2));
      else remote.push(job.uses.trim());
    }
    files.set(entry.path, { path: entry.path, name: String(doc.name ?? entry.name), triggers: triggersOf(doc), sha: file.sha, doc, calls, remote,
      reviewed: release.reviewedCi?.[entry.path.slice('.github/workflows/'.length)] === file.sha });
  }
  const selected = files.get(path);
  if (!selected) throw new Error(`发布工作流 ${path} 在 ${ref} 上不存在`);
  // workflow_call 本身不会因合并运行，只有自动入口能调到的本地复用工作流才需要登记为 CI。
  const reachable = (roots: string[]) => {
    const visited = new Set<string>();
    const pending = [...roots];
    while (pending.length) {
      const next = pending.pop()!;
      if (visited.has(next)) continue;
      const file = files.get(next);
      if (!file) throw new Error(`无法确认本地复用工作流 ${next}`);
      visited.add(next);
      pending.push(...file.calls);
    }
    return visited;
  };
  const all = [...files.values()];
  const automatic = reachable(all.filter(f => f.triggers.some(t => t !== 'workflow_call' && t !== 'workflow_dispatch')).map(f => f.path));
  const violation = releaseGateViolation(selected, all.filter(f => f !== selected).map(f => ({ ...f, calledByAuto: automatic.has(f.path) })));
  if (violation) throw new Error(violation);
  // reviewedCi 按 blob SHA 只锁住本仓库的文件；外部引用的被调用方会随对方分支或标签变化，只有完整提交 SHA 才不会变
  for (const path of automatic) {
    if (path === selected.path) continue;
    const loose = files.get(path)!.remote.find(uses => !/@[0-9a-f]{40}$/.test(uses));
    if (loose) throw new Error(`自动运行的工作流 ${path} 调用了外部复用工作流 ${loose}，没有固定到 40 位提交 SHA；登记的审阅只覆盖本仓库文件，被调用的工作流随时可能变成部署流程。请改为 @<完整提交 SHA> 引用并重新审阅`);
  }
  checkReleaseCheckout(path, files, release.inputs ?? {});
  return { path, sha: selected.sha, triggers: selected.triggers };
}
