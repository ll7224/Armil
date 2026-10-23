/**
 * 指挥台界面 (Main)
 *
 * 两个画面：
 * 1. 连接：输入核心地址与管理员令牌，校验后令牌存入钥匙串；之后打开应用自动连接；
 * 2. 看板：左侧「发布任务」表单；右侧上方「需要我决定」（回答澄清、审核方案与合并 / 发布、处理越界请求），
 *    下方跨项目看板（按状态分列，卡片显示阶段、负责人、阻塞原因、下一步），
 *    通过 SSE 实时更新；断线自动重连，顶部指示灯显示连接状态。
 * 关闭窗口只是退出桌面端，核心是独立进程，不受影响。
 * 从通知里的 agent-os://task/<id> 打开时，看板定位到该任务并高亮；还没连上核心时，连上后再定位。
 */
import { CoreClient, type PendingDecisions } from './api.js';
import { COLUMNS, groupCards, type Board, type BoardCard } from './board.js';
import { ACTION_LABELS, CANDIDATE_ACTION_LABELS, CANDIDATE_ACTIONS, toDecisions, type Decision } from './decisions.js';
import { listenTaskLinks } from './deep-link.js';
import { deleteToken, inTauri, loadToken, rememberCoreUrl, saveToken, savedCoreUrl } from './credentials.js';
import { LiveBoard, type ConnectionState } from './live-board.js';
import { AuthError } from './sse.js';
import type { GateAction, ProjectSummary } from './types.js';

const app = document.querySelector<HTMLDivElement>('#app')!;

/** 深链接要打开的工作项：看板还没就绪（连接画面、首帧未到）时先记下，就绪后再定位 */
let pendingTask: string | undefined;
/** 看板画面就绪后由 renderBoard 设置：定位到某个工作项；不在看板画面时为空 */
let focusTask: ((workItemId: string) => void) | undefined;

/** 转义后再插入 HTML，卡片内容来自任务标题等用户输入 */
function escape(text: string): string {
  return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** 连接画面 */
function renderConnect(message?: string): void {
  focusTask = undefined;
  app.innerHTML = `
    <form class="connect" id="connect">
      <h1>连接任务中心</h1>
      <p class="muted">首次连接时输入核心启动时打印的管理员令牌，令牌会保存在${inTauri() ? ' macOS 钥匙串' : '内存（浏览器调试模式，不会保存）'}里。</p>
      <label>核心地址<input name="url" required value="${escape(savedCoreUrl())}" /></label>
      <label>管理员令牌<input name="token" required type="password" placeholder="aos_..." autocomplete="off" /></label>
      ${message ? `<p class="error">${escape(message)}</p>` : ''}
      <button class="primary" type="submit">连接</button>
    </form>`;
  const form = document.querySelector<HTMLFormElement>('#connect')!;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const data = new FormData(form);
    const url = normalizeUrl(String(data.get('url')));
    const token = String(data.get('token')).trim();
    const button = form.querySelector('button')!;
    button.disabled = true;
    const client = new CoreClient(url, token);
    try {
      if (!(await client.health())) throw new Error(`连不上 ${url}，请确认核心已启动（pnpm start:center）`);
      await client.projects();
      await saveToken(url, token);
      rememberCoreUrl(url);
      void renderBoard(client);
    } catch (error) {
      renderConnect(error instanceof AuthError ? '令牌不正确或已被吊销' : (error as Error).message);
    }
  });
}

/** 看板画面 */
async function renderBoard(client: CoreClient): Promise<void> {
  let projects: ProjectSummary[] = [];
  try {
    projects = (await client.projects()).projects;
  } catch (error) {
    if (error instanceof AuthError) {
      await deleteToken(client.baseUrl);
      return renderConnect('令牌已失效，请重新输入');
    }
  }
  /** 看板只看某个项目时的项目 id；空表示全部项目 */
  let filter = '';
  let board: Board | undefined;
  /** 深链接定位后高亮的工作项，几秒后自动取消 */
  let focused: string | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;

  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <h1>Agent OS 指挥台</h1>
        <span class="status"><span class="dot" id="dot"></span><span id="state">连接中…</span></span>
        <span class="notice" id="notice"></span>
        <span class="spacer"></span>
        <select id="filter"></select>
        <button id="logout" title="从钥匙串删除令牌并断开">断开</button>
      </header>
      <div class="main">
        <form class="publish" id="publish">
          <h2>发布任务</h2>
          <label>项目<select name="projectId" id="project" required></select></label>
          <label>标题<input name="title" required maxlength="200" /></label>
          <label>目标<textarea name="goal" required></textarea></label>
          <label>背景（可选）<textarea name="background"></textarea></label>
          <label>类型<select name="template">
            <option value="">自动判断（由分类 Agent 决定）</option>
            <option value="development">开发</option>
            <option value="product-analysis">产品分析</option>
            <option value="standalone-test">独立测试</option>
          </select></label>
          <p class="error" id="publish-error"></p>
          <button class="primary" type="submit">发布</button>
        </form>
        <div class="right">
          <section class="decisions" id="decisions" hidden></section>
          <section class="board" id="board"></section>
        </div>
      </div>
    </div>`;

  const boardEl = document.querySelector<HTMLElement>('#board')!;
  /** 填充「项目筛选」与「发布到哪个项目」两个下拉框 */
  const fillProjects = () => {
    const options = projects.map(p => `<option value="${escape(p.id)}">${escape(p.name)}</option>`).join('');
    document.querySelector('#filter')!.innerHTML = `<option value="">全部项目</option>${options}`;
    document.querySelector('#project')!.innerHTML = options;
  };
  fillProjects();
  const draw = () => {
    if (!board) return;
    const groups = groupCards(board, filter || undefined);
    boardEl.innerHTML = COLUMNS.map(column => {
      const cards = groups.get(column.status) ?? [];
      return `<div class="column"><h2><span>${column.title}</span><span>${cards.length}</span></h2>
        ${cards.length ? cards.map(card => renderCard(card, projects, card.id === focused)).join('') : '<div class="empty">暂无</div>'}</div>`;
    }).join('');
  };

  /** 「需要我决定」：事项集合变化时才重画，避免刷新时冲掉正在填写的回答 */
  const decisionsEl = document.querySelector<HTMLElement>('#decisions')!;
  let pending: PendingDecisions | undefined;
  let drawnKey = '';
  const drawDecisions = () => {
    if (!pending || !board) return;
    const current = board;
    const projectName = (id: string) => projects.find(project => project.id === id)?.name ?? id;
    const decisions = toDecisions(pending, current, projectName)
      .filter(decision => !filter || ('projectId' in decision ? decision.projectId : current.items.get(decision.workItemId)?.projectId) === filter);
    // 影子模式的进度与校准变化也要重画（此时没有人在填写）
    const key = `${filter}|${decisions.map(decision => (decision.kind === 'intake' ? `${decision.id}:${decision.body}:${decision.complete}` : decision.id)).join(',')}`;
    if (key === drawnKey) return;
    drawnKey = key;
    decisionsEl.hidden = decisions.length === 0;
    decisionsEl.innerHTML = `<h2>需要我决定 · 建议区 <span class="muted">${decisions.length}</span></h2>${decisions.map(renderDecision).join('')}`;
    markFocusedDecisions();
  };
  /** 高亮属于被定位工作项的待决定事项（事项列表异步拉取，重画后也要补上） */
  const markFocusedDecisions = () => {
    decisionsEl.querySelectorAll<HTMLElement>('[data-work-item]').forEach(element => {
      element.classList.toggle('focused', element.dataset.workItem === focused);
    });
  };
  /** 拉取待处理事项；连续的事件只触发一次请求 */
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshDecisions = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      client.pendingDecisions(projects.filter(project => project.issues).map(project => project.id))
        .then(result => { pending = result; drawDecisions(); }, () => undefined);
    }, 200);
  };
  decisionsEl.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const article = form.closest<HTMLElement>('[data-id]')!;
    const answers = [...form.querySelectorAll('textarea')].map(input => input.value.trim());
    await act(article, () => client.answerClarification(article.dataset.id!, answers));
  });
  decisionsEl.addEventListener('click', async event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    const article = button.closest<HTMLElement>('[data-id]')!;
    const note = article.querySelector<HTMLTextAreaElement>('textarea[name=note]')?.value.trim() || undefined;
    const action = button.dataset.action!;
    if (action === 'request-changes' && !note) {
      article.querySelector('.error')!.textContent = '要求修改时请写明修改意见';
      return;
    }
    const id = article.dataset.id!;
    if (article.dataset.kind === 'intake') {
      const threshold = Number(article.querySelector<HTMLInputElement>('input[name=threshold]')!.value);
      await act(article, () => (action === 'skip' ? client.skipShadow(id) : client.confirmThreshold(id, threshold)));
      return;
    }
    await act(article, () => (article.dataset.kind === 'escalation' ? client.decideEscalation(id, action as 'approve' | 'reject', note)
      : article.dataset.kind === 'candidate' ? client.decideCandidate(id, action as 'approve' | 'reject' | 'rescore', note)
      : client.decideGate(id, action as GateAction, note)));
  });
  /** 提交一个决定：期间禁用按钮，失败时在条目内显示原因，成功后刷新列表 */
  const act = async (article: HTMLElement, send: () => Promise<unknown>) => {
    const buttons = [...article.querySelectorAll('button')];
    buttons.forEach(button => { button.disabled = true; });
    article.querySelector('.error')!.textContent = '';
    try {
      await send();
      drawnKey = '';
      refreshDecisions();
    } catch (error) {
      article.querySelector('.error')!.textContent = (error as Error).message;
      buttons.forEach(button => { button.disabled = false; });
    }
  };

  const showState = (state: ConnectionState) => {
    const dot = document.querySelector('#dot')!;
    const text = document.querySelector('#state')!;
    dot.className = `dot ${state.kind === 'live' ? 'live' : state.kind === 'unauthorized' ? 'bad' : ''}`;
    text.textContent = state.kind === 'live' ? '实时'
      : state.kind === 'connecting' ? '连接中…'
      : state.kind === 'reconnecting' ? `已断开，${Math.round(state.retryInMs / 1000)} 秒后重连（${state.reason}）`
      : `需要重新连接：${state.reason}`;
  };

  const notice = (text: string) => {
    const element = document.querySelector('#notice')!;
    element.textContent = text;
    setTimeout(() => { if (element.textContent === text) element.textContent = ''; }, 6000);
  };
  /**
   * 定位到深链接指向的工作项：看板只看别的项目时切回全部项目，滚动到它的待决定事项（没有则滚动到卡片）并高亮几秒。
   * 看板首帧还没到时先记下；看板上没有这个工作项时给出提示。
   */
  const locate = (id: string) => {
    if (!board) {
      pendingTask = id;
      return;
    }
    const item = board.items.get(id);
    if (!item) {
      notice('通知里的任务不在看板上：可能已被清理，或属于另一个核心');
      return;
    }
    if (filter && item.projectId !== filter) {
      filter = '';
      document.querySelector<HTMLSelectElement>('#filter')!.value = '';
      drawDecisions();
    }
    focused = id;
    draw();
    markFocusedDecisions();
    const target = decisionsEl.querySelector(`[data-work-item="${CSS.escape(id)}"]`) ?? boardEl.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      focused = undefined;
      draw();
      markFocusedDecisions();
    }, 4000);
  };
  focusTask = locate;

  const live = new LiveBoard(client, {
    onBoard: next => {
      board = next;
      draw();
      refreshDecisions();
      if (pendingTask) {
        const id = pendingTask;
        pendingTask = undefined;
        locate(id);
      }
    },
    onState: state => {
      showState(state);
      // 打开应用时核心没启动，项目列表是空的：连上后补拉一次，否则发布表单无项目可选
      if (state.kind === 'live' && projects.length === 0) {
        void client.projects().then(result => {
          projects = result.projects;
          fillProjects();
          draw();
        }, () => undefined);
      }
      if (state.kind === 'unauthorized') void deleteToken(client.baseUrl).then(() => renderConnect('令牌已失效，请重新输入'));
    },
  });
  void live.start();

  document.querySelector('#filter')!.addEventListener('change', event => {
    filter = (event.target as HTMLSelectElement).value;
    draw();
    drawDecisions();
  });
  document.querySelector('#logout')!.addEventListener('click', async () => {
    live.stop();
    await deleteToken(client.baseUrl);
    renderConnect();
  });
  const form = document.querySelector<HTMLFormElement>('#publish')!;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const data = new FormData(form);
    const errorEl = document.querySelector('#publish-error')!;
    errorEl.textContent = '';
    const button = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    button.disabled = true;
    try {
      const template = String(data.get('template'));
      const background = String(data.get('background')).trim();
      await client.publish({
        projectId: String(data.get('projectId')),
        title: String(data.get('title')).trim(),
        goal: String(data.get('goal')).trim(),
        ...(background ? { background } : {}),
        ...(template ? { template: template as 'development' } : {}),
      });
      // 新任务会通过 SSE 出现在看板上，这里只清空表单
      form.reset();
    } catch (error) {
      errorEl.textContent = (error as Error).message;
    } finally {
      button.disabled = false;
    }
  });
}

/** 渲染一条待处理事项；按钮与表单的处理在 renderBoard 里用事件委托完成 */
function renderDecision(decision: Decision): string {
  if (decision.kind === 'intake') {
    const table = decision.rows.length && decision.rows.some(row => row.wouldAdmit + row.misses > 0)
      ? `<table class="calibration"><thead><tr><th>阈值</th><th>会自动准入</th><th>误放</th><th>漏放</th></tr></thead><tbody>${decision.rows.map(row => `
          <tr class="${row.threshold === decision.suggested ? 'recommended' : ''}"><td>${row.threshold}</td><td>${row.wouldAdmit}</td><td>${row.falseAdmits}</td><td>${row.misses}</td></tr>`).join('')}</tbody></table>`
      : '<p class="muted">还没有足够的批准 / 拒绝记录。</p>';
    return `<article class="decision" data-kind="intake" data-id="${escape(decision.id)}">
      <div class="title">${escape(decision.title)}</div>
      <pre class="doc">${escape(decision.body)}</pre>
      ${table}
      <label>自动准入阈值（0–100）<input name="threshold" type="number" min="0" max="100" value="${decision.suggested}" /></label>
      <p class="error"></p>
      <div class="actions">
        <button data-action="confirm" class="primary" ${decision.complete ? '' : 'disabled title="影子模式尚未结束"'}>确认阈值并开启自动准入</button>
        <button data-action="skip">跳过影子模式（使用 ${decision.configThreshold} 分）</button>
      </div>
    </article>`;
  }
  if (decision.kind === 'candidate') {
    return `<article class="decision suggestion" data-kind="candidate" data-id="${escape(decision.id)}">
      <div class="title">${escape(decision.title)}</div>
      <pre class="doc">${escape(decision.body)}</pre>
      <a href="${escape(decision.url)}" target="_blank" rel="noreferrer">查看 Issue</a>
      <textarea name="note" placeholder="说明（可选）"></textarea>
      <p class="error"></p>
      <div class="actions">${CANDIDATE_ACTIONS.map(action => `<button data-action="${action}" class="${action === 'approve' ? 'primary' : ''}">${CANDIDATE_ACTION_LABELS[action]}</button>`).join('')}</div>
    </article>`;
  }
  const head = `<div class="title">${escape(decision.title)}</div><div class="muted">工作项：${escape(decision.workItemTitle)}</div>`;
  if (decision.kind === 'clarification') {
    return `<article class="decision" data-kind="clarification" data-id="${escape(decision.id)}" data-work-item="${escape(decision.workItemId)}">${head}
      <form>${decision.questions.map(question => `<label>${escape(question)}<textarea required></textarea></label>`).join('')}
        <p class="error"></p><div class="actions"><button class="primary" type="submit">提交回答</button></div></form></article>`;
  }
  const actions = decision.kind === 'gate' ? decision.actions : ['approve', 'reject'] as const;
  return `<article class="decision" data-kind="${decision.kind}" data-id="${escape(decision.id)}" data-work-item="${escape(decision.workItemId)}">${head}
    ${decision.body ? `<pre class="doc">${escape(decision.body)}</pre>` : ''}
    <textarea name="note" placeholder="说明（可选；要求修改时必填，会交给 Agent）"></textarea>
    <p class="error"></p>
    <div class="actions">${actions.map(action => `<button data-action="${action}" class="${action === 'approve' ? 'primary' : ''}">${ACTION_LABELS[action]}</button>`).join('')}</div>
  </article>`;
}

/** @param focused 是否为深链接定位的卡片（高亮） */
function renderCard(card: BoardCard, projects: ProjectSummary[], focused = false): string {
  const project = projects.find(p => p.id === card.projectId)?.name ?? card.projectId;
  const cls = `${card.status === 'needs_attention' ? 'attention' : card.status === 'failed' ? 'failed' : ''}${focused ? ' focused' : ''}`;
  return `<article class="card ${cls}" data-id="${escape(card.id)}">
    <div class="title">${escape(card.title)}</div>
    <div class="meta"><span class="tag">${escape(project)}</span>${card.stage ? `<span class="tag">${escape(card.stage)}</span>` : ''}${card.owner ? `<span class="tag">负责人：${escape(card.owner)}</span>` : ''}</div>
    ${card.sourceUpdated ? '<div class="blocker">来源已更新：Issue 在开工后有改动，当前仍按开工时的内容执行</div>' : ''}
    ${card.blocker ? `<div class="blocker">${escape(card.blocker)}</div>` : ''}
    <div class="next">下一步：${escape(card.next)}</div>
    ${card.sourceUrl ? `<a href="${escape(card.sourceUrl)}" target="_blank" rel="noreferrer">来源 Issue</a>` : ''}
    ${card.prUrl ? `<a href="${escape(card.prUrl)}" target="_blank" rel="noreferrer">查看 PR</a>` : ''}
  </article>`;
}

/** 启动：有保存的令牌就直接连接，否则显示连接画面 */
async function boot(): Promise<void> {
  // 先订阅深链接，冷启动带来的链接会记到 pendingTask，看板就绪后定位
  void listenTaskLinks(id => {
    if (focusTask) focusTask(id);
    else pendingTask = id;
  }).catch(() => undefined);
  const url = savedCoreUrl();
  const token = await loadToken(url).catch(() => undefined);
  if (token) void renderBoard(new CoreClient(url, token));
  else renderConnect();
}

void boot();
