/**
 * 指挥台界面 (Main)
 *
 * 两个画面：
 * 1. 连接：输入核心地址与管理员令牌，校验后令牌存入钥匙串；之后打开应用自动连接；
 * 2. 看板：左侧「发布任务」表单，右侧跨项目看板（按状态分列，卡片显示阶段、负责人、阻塞原因、下一步），
 *    通过 SSE 实时更新；断线自动重连，顶部指示灯显示连接状态。
 * 关闭窗口只是退出桌面端，核心是独立进程，不受影响。
 */
import { CoreClient } from './api.js';
import { COLUMNS, groupCards, type Board, type BoardCard } from './board.js';
import { deleteToken, inTauri, loadToken, rememberCoreUrl, saveToken, savedCoreUrl } from './credentials.js';
import { LiveBoard, type ConnectionState } from './live-board.js';
import { AuthError } from './sse.js';
import type { ProjectSummary } from './types.js';

const app = document.querySelector<HTMLDivElement>('#app')!;

/** 转义后再插入 HTML，卡片内容来自任务标题等用户输入 */
function escape(text: string): string {
  return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** 连接画面 */
function renderConnect(message?: string): void {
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

  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <h1>Agent OS 指挥台</h1>
        <span class="status"><span class="dot" id="dot"></span><span id="state">连接中…</span></span>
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
        <section class="board" id="board"></section>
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
        ${cards.length ? cards.map(card => renderCard(card, projects)).join('') : '<div class="empty">暂无</div>'}</div>`;
    }).join('');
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

  const live = new LiveBoard(client, {
    onBoard: next => { board = next; draw(); },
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

function renderCard(card: BoardCard, projects: ProjectSummary[]): string {
  const project = projects.find(p => p.id === card.projectId)?.name ?? card.projectId;
  const cls = card.status === 'needs_attention' ? 'attention' : card.status === 'failed' ? 'failed' : '';
  return `<article class="card ${cls}">
    <div class="title">${escape(card.title)}</div>
    <div class="meta"><span class="tag">${escape(project)}</span>${card.stage ? `<span class="tag">${escape(card.stage)}</span>` : ''}${card.owner ? `<span class="tag">负责人：${escape(card.owner)}</span>` : ''}</div>
    ${card.blocker ? `<div class="blocker">${escape(card.blocker)}</div>` : ''}
    <div class="next">下一步：${escape(card.next)}</div>
    ${card.prUrl ? `<a href="${escape(card.prUrl)}" target="_blank" rel="noreferrer">查看 PR</a>` : ''}
  </article>`;
}

/** 启动：有保存的令牌就直接连接，否则显示连接画面 */
async function boot(): Promise<void> {
  const url = savedCoreUrl();
  const token = await loadToken(url).catch(() => undefined);
  if (token) void renderBoard(new CoreClient(url, token));
  else renderConnect();
}

void boot();
