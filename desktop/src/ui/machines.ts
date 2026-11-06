/**
 * 「机器」页（D24）：远端机器的列表、添加（一次性加入码）、修改与吊销。
 * 纯函数渲染，状态由 app.ts 读取核心后传入；机器设置存在核心数据库里，保存立即生效、不需要重启核心。
 */
import type { JoinCode, Machine, Machines, ProjectSummary } from '../types.js';
import { esc } from './dom.js';

/** 机器的状态说明：吊销 / 在线 / 自检未通过 / 离线 */
export function machineState(machine: Machine, now = Date.now()): { label: string; tone: 'ok' | 'warn' | 'off' } {
  if (machine.revokedAt) return { label: '已吊销', tone: 'off' };
  if (machine.online) return { label: machine.running.length ? `在线 · 执行中 ${machine.running.length}/${machine.maxConcurrency}` : '在线 · 空闲', tone: 'ok' };
  if (!machine.lastSeenAt) return { label: '等待守护进程首次连接', tone: 'warn' };
  if (machine.status && !machine.status.ready) return { label: `自检未通过：${machine.status.reason ?? '原因未知'}`, tone: 'warn' };
  return { label: `离线 · 最后联络 ${ago(Date.parse(machine.lastSeenAt), now)}`, tone: 'off' };
}

/** 「x 分钟前」 */
function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86_400)} 天前`;
}

/** 项目范围的说明 */
function scope(machine: Machine, projects: ProjectSummary[]): string {
  if (!machine.projects) return '全部项目';
  return machine.projects.map(id => projects.find(project => project.id === id)?.name ?? id).join('、');
}

/**
 * 新建任务时的「执行机器」（PC-04）：只列未吊销且允许该项目的机器，附当前状态；离线的也能选，任务会等它上线。
 * 核心没有开 Worker 入口或没有可选机器时返回空串，表单不显示这一项。
 */
export function machineChoiceHtml(data: Machines | undefined, projectId: string, chosen = '', now = Date.now()): string {
  const eligible = (data?.enabled ? data.machines : []).filter(machine => !machine.revokedAt && (!machine.projects || machine.projects.includes(projectId)));
  if (!eligible.length) return '';
  return `<label class="input"><span>执行机器（可选）</span><select name="machineId">
    <option value="">不指定：优先空闲的远端机器，其次本机</option>
    ${eligible.map(machine => `<option value="${esc(machine.id)}"${machine.id === chosen ? ' selected' : ''}>${esc(`只在「${machine.name}」上执行 · ${machineState(machine, now).label}`)}</option>`).join('')}
  </select></label>
  <p class="setup-note">指定后研发等执行阶段只派给这台机器；它离线时任务等待，不会改到本机或别的机器。</p>`;
}

/** 详情里的「执行机器」：显示名称与当前状态；机器已从列表里消失时显示 id */
export function boundMachineLabel(data: Machines | undefined, machineId: string, now = Date.now()): string {
  const machine = data?.machines.find(item => item.id === machineId);
  return machine ? `${machine.name}（${machineState(machine, now).label}）` : machineId;
}

/** 中栏：机器列表 */
export function machineList(data: Machines | undefined, projects: ProjectSummary[], error?: string, now = Date.now()): string {
  if (!data) return `<div class="empty"><p class="empty-title">${error ? '无法读取机器' : '正在读取机器…'}</p>${error ? `<p class="empty-text">${esc(error)}</p><button type="button" class="btn-ink" data-machines-refresh>重试</button>` : ''}</div>`;
  const intro = data.enabled
    ? '<p class="setup-note">远端机器执行研发等 CLI 阶段：只向核心的 Worker 入口发 HTTPS，代码经 git bundle 往返，模型 Key 与代码平台凭证不离开核心。有空位时优先派给远端。</p>'
    : '<p class="setup-note">核心还没有配置 Worker 入口（<code>workerEntry</code>，非本机地址需配 TLS）或没有使用 Docker 执行器，暂时不能添加远端机器。配置后重启核心。</p>';
  const active = data.machines.filter(machine => !machine.revokedAt);
  const revoked = data.machines.filter(machine => machine.revokedAt);
  const row = (machine: Machine) => {
    const state = machineState(machine, now);
    return `<button type="button" class="setup-row" data-machine-open="${esc(machine.id)}"><span class="setup-row-name">${esc(machine.name)}</span><span class="setup-row-detail"><span class="machine-state is-${state.tone}">${esc(state.label)}</span> · 并发 ${machine.maxConcurrency} · ${esc(scope(machine, projects))}</span></button>`;
  };
  return `${intro}<section class="slot"><h2 class="slot-title">机器${data.enabled ? '<button type="button" class="btn-ghost setup-add" data-machine-open="" title="添加机器"><span>添加</span></button>' : ''}</h2>${active.map(row).join('') || '<p class="setup-empty">还没有远端机器</p>'}</section>${revoked.length ? `<section class="slot"><h2 class="slot-title">已吊销</h2>${revoked.map(row).join('')}</section>` : ''}`;
}

/** 名称、最大并发与项目范围的表单字段 */
function settingsFields(machine: Machine | undefined, projects: ProjectSummary[]): string {
  const all = !machine?.projects;
  const options = projects.map(project => `<label class="setup-check"><input type="checkbox" name="machineProject" value="${esc(project.id)}"${machine?.projects?.includes(project.id) ? ' checked' : ''}> ${esc(project.name)}</label>`).join('');
  return `<label class="input"><span>名称</span><input name="name" value="${esc(machine?.name ?? '')}" required maxlength="100" placeholder="例如：书房 Mac mini"></label>
    <label class="input"><span>最大并发</span><input name="maxConcurrency" type="number" min="1" max="32" value="${machine?.maxConcurrency ?? 1}" required><small class="setup-hint">这台机器同时执行的阶段数；每个阶段一个 Worker 容器。</small></label>
    <fieldset class="setup-scope"><legend>可执行的项目</legend><label class="setup-check"><input type="checkbox" name="allProjects"${all ? ' checked' : ''}> 全部项目</label><div class="setup-project-options">${options}</div><small class="setup-hint">远端机器会拿到所执行项目的源码与提交历史。</small></fieldset>`;
}

/**
 * 右栏：添加机器（生成加入码）或查看 / 修改一台机器。
 * @param joinCode 刚生成的加入码：只在本次显示，离开后不能再看到
 * @param creating 是否为添加机器；查看的机器还没读到时为 false
 */
export function machineSheet(machine: Machine | undefined, projects: ProjectSummary[], back: string, joinCode?: JoinCode, feedback?: { message: string; error?: boolean }, creating = !machine): string {
  const status = feedback ? `<p class="setup-feedback${feedback.error ? ' is-error' : ''}" role="status">${esc(feedback.message)}</p>` : '<p class="setup-feedback" role="status" hidden></p>';
  if (joinCode) {
    return `<div class="sheet compose setup-sheet"><header class="sheet-head paper-buff">${back}<h1 class="sheet-title">在远端机器上运行</h1></header><div class="compose-body setup-body">
      <p class="setup-note">加入码只显示这一次，${esc(new Date(joinCode.expiresAt).toLocaleTimeString())} 前有效、只能用一次。在远端机器的仓库目录里运行：</p>
      <pre class="machine-command" data-machine-command>${esc(joinCode.command)}</pre>
      <div class="compose-actions"><button type="button" class="btn-ink" data-machine-copy>复制命令</button></div>
      <p class="setup-note">加入后运行 <code>pnpm worker run</code>。远端需要 Docker 与 Worker 镜像（<code>pnpm center:worker-image</code>），不需要模型 Key 或代码平台凭证。核心证书由内部 CA 签发时，加入命令后加 <code>--ca &lt;CA 文件&gt;</code>。</p>
    </div></div>`;
  }
  if (!machine && creating === false) {
    return `<div class="sheet"><header class="sheet-head paper-buff">${back}<h1 class="sheet-title">正在读取机器…</h1></header></div>`;
  }
  if (!machine) {
    return `<form class="sheet compose setup-sheet" data-machine-form="create"><header class="sheet-head paper-buff">${back}<h1 class="sheet-title">添加机器</h1></header><div class="compose-body setup-body">
      ${settingsFields(undefined, projects)}${status}
      <div class="compose-actions"><button type="submit" class="btn-ink">生成加入码</button></div></div></form>`;
  }
  const state = machineState(machine);
  const facts = [
    `状态：${state.label}`,
    ...(machine.status?.version ? [`守护进程：${machine.status.version}${machine.status.platform ? `（${machine.status.platform}）` : ''}`] : []),
    `添加于 ${new Date(machine.createdAt).toLocaleString()}`,
    ...(machine.revokedAt ? [`吊销于 ${new Date(machine.revokedAt).toLocaleString()}`] : []),
  ];
  const running = machine.running.length
    ? `<ul class="setup-notes">${machine.running.map(item => `<li><button type="button" class="link" data-task="${esc(item.workItemId)}">任务 ${esc(item.workItemId.slice(0, 8))}</button> · 第 ${item.attempt} 次尝试</li>`).join('')}</ul>` : '';
  if (machine.revokedAt) {
    return `<div class="sheet compose setup-sheet"><header class="sheet-head paper-buff">${back}<h1 class="sheet-title">${esc(machine.name)}</h1></header><div class="compose-body setup-body"><ul class="setup-notes">${facts.map(fact => `<li>${esc(fact)}</li>`).join('')}</ul><p class="setup-note">已吊销的机器不能恢复；需要时重新添加。</p></div></div>`;
  }
  return `<form class="sheet compose setup-sheet" data-machine-form="edit" data-machine-id="${esc(machine.id)}"><header class="sheet-head paper-buff">${back}<h1 class="sheet-title">${esc(machine.name)}</h1></header><div class="compose-body setup-body">
    <ul class="setup-notes">${facts.map(fact => `<li>${esc(fact)}</li>`).join('')}</ul>${running}
    ${settingsFields(machine, projects)}${status}
    <div class="compose-actions"><button type="submit" class="btn-ink">保存</button><button type="button" class="btn-ghost" data-machine-revoke="${esc(machine.id)}">吊销机器</button></div>
    <p class="setup-note">保存立即生效。吊销后凭证立即失效，正在执行的尝试作废并重新指派。</p></div></form>`;
}

/** 读出表单里的机器设置 */
export function readMachineForm(form: HTMLFormElement): { name: string; maxConcurrency: number; projects: string[] | null } {
  const data = new FormData(form);
  const projects = data.getAll('machineProject').map(String);
  return {
    name: String(data.get('name') ?? '').trim(),
    maxConcurrency: Number(data.get('maxConcurrency') ?? 1),
    projects: data.get('allProjects') || projects.length === 0 ? null : projects,
  };
}
