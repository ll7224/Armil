import { mountReplay, offlineFetch, replayData } from './quiet-session.mjs';

const scene = location.hash.slice(1);
const report = data => window.webkit.messageHandlers.report.postMessage(JSON.stringify(data));
const paint = () => new Promise(resolve => requestAnimationFrame(resolve));
const settle = async () => { await paint(); await paint(); };
const check = (value, message) => { if (!value) throw Error(message); };

async function run() {
  const rounds = scene.includes('50') || scene.includes('scroll') ? 50 : 10;
  const data = replayData(rounds);
  if (/^(work|ask|complete|issue|nav)/.test(scene)) {
    const { main, snapshot, delegation: d } = data;
    const ask = scene.startsWith('ask');
    const complete = scene.startsWith('complete');
    const issue = scene.startsWith('issue');
    const round = main.session.rounds.at(-1);
    round.inputs[0].text = '电脑从睡眠中唤醒后，偶尔连不上核心。帮我查一下原因，补上回归测试。';
    round.steps[2].text = '**旧连接把新连接的重试计时器清掉了。**\n\n两条连接共用一个计时器。新连接已经安排好下一次重试，旧连接的关闭事件才到，把它取消了。';
    round.steps[5].text = '现在每条连接只清理自己的计时器。我补了两条回归测试：\n\n- 连续唤醒两次，只保留一次重试。\n- 旧连接延迟关闭时，新连接的重试仍能按时触发。';
    main.session.rounds = [round];
    d.instruction = '检查连续唤醒和旧连接延迟关闭两种情况，不修改文件。';
    d.task.route.accountLabel = '本机账号';
    d.task.route.routeLabel = '默认渠道';
    d.status = ask ? 'waiting_approval' : complete ? 'completed' : issue ? 'failed' : 'running';
    d.livePreview = '已检查两条回归用例';
    if (ask) main.session.collaboration.pendingApprovals.push({ delegationId: d.id, childStageId: d.childStageId, childAttempt: 1,
      childWorkItemId: 'child', targetEngine: 'codex', targetAgentId: 'codex', title: d.title, approvalId: '0', tool: '运行命令',
      detail: 'pnpm test tests/reconnect.test.ts', kind: 'approval', createdAt: d.createdAt });
    if (complete) {
      d.task.findings = [{ decision: 'adopted', evidence: 'tests/reconnect.test.ts', reason: '已补测试', verification: '两条回归用例通过' }];
      d.conclusion = '两条回归测试都已通过。'; d.readonlyVerification = 'clean'; d.deliveredToParent = true;
      main.session.state = round.state = 'review'; main.session.canAccept = true;
      round.conclusion = '重连逻辑已修复，两条回归测试都已通过。';
      main.session.collaboration.waitingForDelegations = false;
    }
    if (issue) { d.error = '只读复核期间检测到工作区文件变动'; d.readonlyBreachFiles = ['src/reconnect.ts']; d.readonlyVerification = 'breach'; }
    snapshot.projects.push(...['Relay', 'Website'].map(name => ({ ...snapshot.project, id: name, name, workspaceDir: '/demo/' + name })));
    for (const [i, title] of ['整理会话事件订阅','修复大文件预览','优化弱网下的重试策略','补充断线测试','更新接入指南'].entries()) {
      const sample = replayData(1).main;
      const id = 'doc-' + i;
      sample.workItem = { ...sample.workItem, id, title, projectId: i < 2 ? 'p' : i < 4 ? 'Relay' : 'Website' };
      sample.stage = { ...sample.stage, id: 'st-' + i, workItemId: id, agentId: i % 2 ? 'claude' : 'codex' };
      sample.session.stageId = sample.stage.id;
      delete sample.session.collaboration;
      if (i % 2 || i === 4) sample.session.state = 'review';
      snapshot.items.push(sample);
    }
  }
  const root = document.getElementById('app');
  globalThis.fetch = offlineFetch(data.snapshot);
  const { app, showChild, showDiff, feed } = await mountReplay(root, data);
  document.documentElement.dataset.theme = scene.includes('dark') ? 'dark' : 'light';
  await document.fonts.ready;
  await settle();
  const log = root.querySelector('[data-session-log]');
  const count = () => log.querySelectorAll('article[data-round]').length;
  const initial = count();
  for (let i = 0; i < 4 && count() < rounds; i++) log.querySelector('[data-session-load-older]')?.click();
  if (scene.includes('inspect')) {
    const a = data.main.session.collaboration.pendingApprovals[0];
    data.child.session.approvals = [{ id: a.approvalId, status: 'pending', tool: a.tool, at: a.createdAt, detail: a.detail }];
    data.child.session.rounds = data.child.session.rounds.slice(-1);
    const round = data.child.session.rounds[0];
    round.inputs[0].text = data.delegation.instruction;
    round.steps = [round.steps[0], round.steps[1], { ...round.steps[2], text: '两条用例分别覆盖了连续唤醒和旧连接延迟关闭。接下来运行测试，检查重试次数。' }];
    showChild();
  } else if (scene.includes('child')) showChild();
  if (scene.startsWith('read-diff')) {
    const lines = Array.from({ length: 120 }, (_, i) => '-const retry' + i + ' = false;\n+const retry' + i + ' = true;').join('\n');
    showDiff('2', '--- a/src/client.ts\n+++ b/src/client.ts\n@@ -1,120 +1,120 @@\n' + lines + '\n');
  } else if (scene.includes('diff')) showDiff();
  await settle();
  const result = { scene, size: [innerWidth, innerHeight], initial, count: count(), visibility: document.visibilityState };
  check((result.count === rounds || /^(work|ask|complete|issue|nav)/.test(scene)) && document.visibilityState === 'visible', JSON.stringify(result));
  if (scene.startsWith('compose-native')) {
    const editor = root.querySelector('#session-input-editor');
    const events = [];
    for (const type of ['compositionstart', 'compositionend']) editor.addEventListener(type, e => events.push([type, e.data, e.isTrusted]));
    editor.focus();
    await settle();
    window.webkit.messageHandlers.report.postMessage('mark');
    for (let n = 0; n < 30 && !editor.textContent; n++) await paint();
    result.marked = editor.textContent;
    feed('验证', 'main', { approvals: [{ id: '0', tool: 'Bash', detail: 'pnpm test', status: 'pending' }] });
    for (let i = 0; i < 8; i++) { feed('追加'); await paint(); }
    result.beforeCommit = editor.textContent;
    window.webkit.messageHandlers.report.postMessage('commit');
    for (let n = 0; n < 30 && !editor.textContent.includes('唤醒'); n++) await paint();
    await settle();
    result.committed = editor.textContent;
    result.events = events;
    result.draft = root.querySelector('#session-input').value;
    check(result.marked === 'huanxing' && result.beforeCommit === result.marked && result.committed === '唤醒'
      && result.draft === '唤醒' && editor === root.querySelector('#session-input-editor') && events.length === 2 && events.every(e => e[2]), JSON.stringify(result));
    return result;
  }
  if (scene.startsWith('compose')) {
    const find = q => root.querySelector(q);
    const box = el => el.getBoundingClientRect();
    const editor = find('#session-input-editor');
    const stop = find('[data-session-primary]');
    const slot = find('[data-cv-open="review"]');
    const stable = [box(stop).x, box(stop).top, box(log).bottom];
    log.focus({ preventScroll: true });
    await settle();
    result.mouse = matchMedia('(hover: hover) and (pointer: fine)').matches;
    result.idle = getComputedStyle(slot).opacity;
    const form = editor.closest('form');
    if (result.mouse && !form.matches(':hover') && !form.querySelector('[aria-expanded="true"]')) check(result.idle === '0', 'idle controls not quiet');
    editor.focus();
    check(getComputedStyle(slot).opacity === '1' && getComputedStyle(find('.session-switch-action')).opacity === '1', 'controls missing on focus: ' + [document.hasFocus(), document.activeElement.id, editor.contentEditable, editor.matches(':focus-within'), getComputedStyle(slot).opacity, getComputedStyle(find('.session-switch-action')).opacity]);
    check(stable.every((v, i) => v === [box(stop).x, box(stop).top, box(log).bottom][i]), 'controls shifted on focus');
    result.stable = stable;
    for (const [selector, panel] of [['[data-cv-open="review"]', '[data-collab-popover="session"]'],
      ['[data-permission-toggle="session"]','[data-permission-popover="session"]'], ['[data-session-switch-toggle]','[data-handoff-palette]']]) {
      const trigger = () => find(selector);
      trigger().focus(); trigger().click(); await settle();
      const rect = box(find(panel));
      check(rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight, panel + JSON.stringify(rect));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await settle();
      check(document.activeElement === trigger(), 'lost focus: ' + selector);
    }
    editor.focus();
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    editor.textContent = '请补充唤醒测试';
    const text = editor.firstChild;
    getSelection().setBaseAndExtent(text, 1, text, 4);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, inputType: 'insertCompositionText', data: text.data }));
    for (let i = 0; i < 8; i++) {
      feed('处理中', 'main', i === 4 ? { approvals: [{ id: '0', tool: 'Bash', status: 'pending', detail: 'pnpm test' }] } : {});
      await paint();
    }
    const selection = getSelection();
    result.composition = { text: editor.textContent, selected: selection.toString(), same: text === editor.firstChild && document.activeElement === editor };
    check(result.composition.same && selection.toString() === '补充唤', JSON.stringify(result));
    editor.dispatchEvent(new CompositionEvent('compositionend', { data: text.data, bubbles: true }));
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text.data }));
    await settle();
    check(find('#session-input').value === editor.textContent, 'lost draft');
    check(find('[data-approval="0"]') && box(find('[data-session-stop]:not([hidden]), [data-session-primary]')).width > 0, 'approval or stop missing');
  }
  if (scene.startsWith('bench-')) {
    // Consecutive real frames, one accepted append + one input per frame. No timers or manual flush.
    const side = scene.includes('child') ? 'child' : 'main';
    const scroll = side === 'child' ? root.querySelector('[data-wb-dlg-scroll]') : log;
    const last = () => scroll.querySelector('article[data-round="' + rounds + '"]');
    const editor = root.querySelector('#session-input-editor');
    editor.focus();
    await settle();
    const warm = 20, n = 120;
    const samples = [];
    let visible = 0, delivered = '';
    let prior = await paint();
    for (let i = 0; i < warm + n; i++) {
      check(!document.hidden && document.activeElement === editor, 'window hidden or input lost focus');
      const next = i % 2 ? '继续定位' : '继续验证';
      const token = String.fromCharCode(0x4e00 + i);
      delivered += token;
      let frameStart;
      requestAnimationFrame(() => { frameStart = performance.now(); });
      const start = performance.now();
      feed(token, side);
      const input = performance.now();
      editor.textContent = next;
      getSelection().collapse(editor.firstChild, next.length);
      editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: next, bubbles: true }));
      const sent = performance.now();
      const frame = await paint();
      const rendered = performance.now();
      // Reading geometry also forces any outstanding style and layout. It does not wait for the GPU.
      const tail = last();
      const bounds = tail.getBoundingClientRect();
      const inputRect = editor.getBoundingClientRect();
      const layout = performance.now();
      if (!bounds.height || !tail.textContent.includes(delivered) || !inputRect.height || editor.textContent !== next) {
        const state = { i, bounds: bounds.height, input: editor.textContent, expected: next, inputHeight: inputRect.height,
          gap: frame - prior, visibility: document.visibilityState, pending: app.frames?.pending, prev: samples.slice(-2) };
        const lastText = () => last().querySelectorAll('.session-markdown').item(1)?.textContent?.slice(-12);
        state.wanted = delivered.slice(-12);
        state.observed = lastText();
        await paint();
        state.nextFrame = lastText();
        state.complete = last().textContent.includes(delivered);
        throw Error('missing input / append: ' + JSON.stringify(state));
      }
      if (bounds.bottom > scroll.getBoundingClientRect().top && bounds.top < scroll.getBoundingClientRect().bottom) visible++;
      if (i >= warm) samples.push([input - start, sent - input, rendered - frameStart, layout - rendered,
        input - start + layout - frameStart, frame - prior, layout - input]);
      prior = frame;
    }
    check(visible === n + warm, 'tail not visible: ' + visible);
    return { ...result, warm, n, visible, childCount: side === 'child' ? scroll.querySelectorAll('article[data-round]').length : 0,
      columns: ['apply','inputJS','frameJS','layoutRead','update','frameGap','inputToLayout'], samples };
  }
  if (scene.startsWith('wake')) {
    const events = [];
    let updated = false;
    await new Promise(resolve => {
      document.addEventListener('visibilitychange', () => {
        events.push(document.visibilityState);
        if (document.hidden && !updated) {
          for (let i = 0; i < 20; i++) feed('后台' + i);
          updated = true;
          result.hiddenPaint = log.textContent.includes('后台19');
        } else if (updated && !document.hidden) resolve();
      });
      window.webkit.messageHandlers.report.postMessage('background');
    });
    const resume = performance.now();
    await paint();
    result.resumeMs = performance.now() - resume;
    result.events = events;
    result.latest = log.textContent.includes('后台18后台19');
    check(result.latest && !result.hiddenPaint, JSON.stringify(result));
  }
  if (scene.startsWith('journey')) {
    const find = selector => root.querySelector(selector);
    const delay = async test => {
      for (let i = 0; i < 60 && !test(); i++) await paint();
      check(test(), 'timeout: ' + String(test));
    };
    const { child, delegation } = data;
    const client = app.client;
    client.cockpit = async () => app.data;
    const article = log.querySelector('article[data-round="3"]');
    const anchor = article.querySelector('.session-user-row') ?? article;
    const y = () => anchor.getBoundingClientRect().top - log.getBoundingClientRect().top;
    const anchorVisible = () => {
      const box = anchor.getBoundingClientRect();
      return getComputedStyle(anchor).visibility === 'visible' && y() >= 0 && y() < log.clientHeight
        && article.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    };
    log.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }));
    log.scrollTop += y() - 90;
    await settle();
    result.anchor = [y()];
    const request = { id: '0', at: delegation.createdAt, status: 'pending', tool: '运行命令', detail: 'pnpm test tests/reconnect.test.ts' };
    const bubble = { delegationId: delegation.id, childStageId: child.stage.id, childAttempt: 1, childWorkItemId: child.workItem.id,
      targetEngine: 'codex', targetAgentId: 'codex', title: delegation.title, approvalId: request.id, tool: request.tool,
      detail: request.detail, kind: 'approval', createdAt: request.at };
    child.session.approvals = [request];
    const collab = app.current.session.collaboration;
    const waiting = { ...delegation, status: 'waiting_approval' };
    client.delegationDetail = async () => ({ ...child, delegation: waiting });
    const sent = [];
    const parent = '[data-dlg-bubble-approval="0"]';
    const panel = '[data-wb-dlg-approvals-slot] ';
    if (scene.startsWith('journey-ahead')) {
      client.decideStageApproval = async (stage, id, decision, attempt, message) => sent.push([stage, attempt, id, decision, message]);
      showChild(); await settle();
      const deny = () => find(panel + '[data-dlg-approve="deny"]');
      deny().click();
      const note = find(panel + 'textarea');
      note.value = '只检查文件，不运行命令';
      note.dispatchEvent(new Event('input', { bubbles: true }));
      deny().click();
      await delay(() => !app.busy && !!find(panel + '[data-awaiting-decision]'));
      find('[data-wb-close]').click(); await settle();
      check(!find(parent), 'stale child approval copied to parent');
      feed('主流继续'); await settle();
      feed('父会话收到请求', 'main', { collaboration: { ...collab, delegations: [waiting], pendingApprovals: [bubble] } });
      await settle();
      const allow = find(parent + ' [data-dlg-approve="allow"]');
      result.draft = find(parent + ' textarea').value;
      result.waiting = allow.disabled && !!find(parent + ' [data-awaiting-decision]');
      result.anchor.push(y());
      allow.click(); await settle();
      result.sent = sent;
      check(result.waiting && result.draft === note.value && Math.abs(y() - result.anchor[0]) <= 2
        && JSON.stringify(sent) === JSON.stringify([['s-child', 1, '0', 'deny', note.value]]), JSON.stringify(result));
      return result;
    }
    client.decideStageApproval = async (stage, id, decision, attempt) => {
      sent.push([stage, attempt, id, decision]);
      if (sent.length === 1) throw Error('暂未送达');
    };
    for (let i = 0; i < 6; i++) { feed('审阅' + i); await paint(); }
    feed('审批抵达', 'main', { collaboration: { ...collab, delegations: [waiting], pendingApprovals: [bubble] } });
    feed('主流继续');
    await settle();
    result.anchor.push(y());
    check(find(parent + ' .approval-context').textContent.includes(data.main.session.worktree), 'missing shared session worktree');
    find(parent + ' [data-dlg-approve="deny"]').click();
    const note = find(parent + ' textarea');
    note.value = '先看一下测试范围';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    find(parent + ' [data-dlg-open]').click();
    await delay(() => find(panel + 'textarea') && !find(parent));
    const draft = () => find(panel + 'textarea');
    result.handoff = draft().value === note.value && !draft().hidden;
    check(result.handoff, 'lost approval draft');
    const submit = () => find(panel + '[data-dlg-approve="allow"]');
    find(panel + '[data-cancel-rejection]').click();
    check(draft().hidden && !sent.length, 'cancel sent a decision');
    submit().click(); submit().click();
    await delay(() => !app.busy && !!app.error);
    check(draft().value === note.value && sent.length === 1, 'failed submission lost draft');
    submit().click();
    await delay(() => !app.busy && submit()?.disabled);
    result.sent = sent;
    check(JSON.stringify(sent) === JSON.stringify(Array(2).fill(['s-child', 1, '0', 'allow'])), 'wrong identity or duplicate');
    feed('已获准', 'child', { approvals: [{ ...request, status: 'allowed' }] });
    await settle();
    result.noStaleParent = !find('[data-request-key]');
    check(result.noStaleParent, 'parent revived an already resolved request');
    feed('批复确认', 'main', { collaboration: collab });
    await settle();
    check(!find('[data-request-key]'), 'ghost approval');
    result.splitVisible = anchorVisible();
    find('[data-wb-close]').click();
    await settle();
    result.anchor.push(y());
    result.afterCloseVisible = anchorVisible();
    result.unchanged = article === log.querySelector('article[data-round="3"]');
    result.tail = log.textContent.includes('审批抵达主流继续批复确认');
    check(Math.abs(result.anchor[0] - result.anchor[2]) <= 2 && result.splitVisible === (innerWidth > 820)
      && result.afterCloseVisible && result.tail && result.unchanged && Math.abs(result.anchor[0] - result.anchor[1]) <= 2,
      JSON.stringify(result));
  }
  if (scene.startsWith('read-diff')) {
    const find = () => root.querySelector('[data-wb-diff-host] .cm-scroller, .session-diff-patch');
    await settle();
    const pane = find();
    check(pane && pane.scrollHeight > pane.clientHeight, 'Diff does not overflow');
    pane.scrollTop = (pane.scrollHeight - pane.clientHeight) / 2;
    await settle();
    result.diffBefore = pane.scrollTop;
    app.client.cockpit = async () => app.data;
    app.client.decideStageApproval = async () => {};
    feed('已读取', 'main', { approvals: [{ id: '0', tool: 'Bash', status: 'pending', detail: 'pnpm test' }] });
    await settle();
    const button = root.querySelector('[data-approval="0"][data-decision="allow"]');
    button.click();
    result.submitted = app.busy;
    for (let i = 0; i < 10; i++) { feed('追加'); await paint(); }
    result.diffAfter = pane.scrollTop;
    result.same = pane === find();
    check(result.submitted && result.same && result.diffBefore > 0 && result.diffBefore === result.diffAfter && !app.busy, JSON.stringify(result));
  }
  if (scene.startsWith('resize')) {
    const article = log.querySelector('article[data-round="3"]');
    log.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
    log.scrollTop += article.getBoundingClientRect().top - log.getBoundingClientRect().top - 80;
    await settle();
    window.webkit.messageHandlers.report.postMessage('narrow');
    for (let i = 0; i < 30 && innerWidth !== 1024; i++) await paint();
    await settle();
    feed('继续追加');
    await settle();
    result.resized = innerWidth;
    result.y = article.getBoundingClientRect().top - log.getBoundingClientRect().top;
    check(innerWidth === 1024 && result.y >= 0 && result.y < log.clientHeight, JSON.stringify(result));
  }
  if (scene.includes('reduce')) {
    const row = root.querySelector('.cockpit-session.is-selected');
    const dot = row.querySelector('.cockpit-session-dot');
    const luma = color => {
      const [r,g,b] = color.match(/[\d.]+/g).map(c => +c / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
      return .2126*r + .7152*g + .0722*b;
    };
    const ratio = (node, bg) => {
      const fg = luma(getComputedStyle(node).color) + .05;
      const surface = luma(getComputedStyle(bg).backgroundColor) + .05;
      return Math.round(Math.max(fg / surface, surface / fg) * 100) / 100;
    };
    result.contrast = {
      pending: ratio(dot, row),
      list: ratio(root.querySelector('.cockpit-session:not(.is-selected) .cockpit-session-title'), root.querySelector('.cockpit-sidebar')),
      prose: ratio(root.querySelector('.session-markdown'), root.querySelector('.session-chat-pane')),
      command: ratio(root.querySelector('.dlg-bubble-detail'), root.querySelector('.dlg-bubble-approval')),
    };
    result.motion = [getComputedStyle(dot).animationName, getComputedStyle(root.querySelector('[data-session-primary]'), '::after').animationName];
    check(Object.values(result.contrast).every(n => n >= 4.5) && result.motion.every(n => n === 'none'), JSON.stringify(result));
  }
  if (scene.startsWith('nav')) {
    const find = q => root.querySelector(q);
    const key = (key, metaKey = false) => document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, metaKey }));
    const body = find('[data-cockpit-body]');
    const nav = find('[data-cockpit-nav]');
    const toggle = find('[data-rail-toggle-nav]');
    const visible = el => el?.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility === 'visible';
    const fit = el => {
      const b = el.getBoundingClientRect();
      return b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight;
    };
    const wide = innerWidth > 820;
    result.initialNav = nav.offsetWidth;
    result.keyboardReturns = [];
    check(nav.offsetWidth === (wide ? 268 : 0), 'unexpected sidebar width');
    for (const open of [true, false]) {
      if (visible(nav) !== open) toggle.click();
      check(visible(nav) === open && visible(toggle), 'toggle failed');
      const themes = find('[data-rail-popover-toggle="theme"]');
      for (const name of ['core', 'theme']) {
        find('[data-rail-popover-toggle="' + name + '"]').click();
        const panel = find('[data-rail-popover="' + name + '"]');
        check(visible(panel) && fit(panel), 'outside window: ' + name + ' ' + JSON.stringify(panel.getBoundingClientRect()));
        app.render();
        check(panel.isConnected && visible(panel), 'lost global tools');
        key('Escape');
      }
      for (const tool of ['skills', 'engines']) {
        find('[data-rail-' + tool + ']').click();
        await settle();
        check(visible(toggle) && visible(themes) && visible(find('[data-cockpit-' + tool + '-host]')), 'lost tools: ' + tool);
        toggle.focus();
        let enter = false;
        toggle.addEventListener('keydown', event => { enter = event.isTrusted && event.key === 'Enter'; }, { once: true });
        window.webkit.messageHandlers.report.postMessage('return-key');
        const back = () => enter && app.current?.workItem.id === 'main' && document.activeElement === find('[data-session-log]');
        for (let i = 0; i < 45 && !back(); i++) await paint();
        check(back(), 'Return failed: ' + tool + ', trusted Enter=' + enter + ' @' + document.activeElement?.outerHTML?.slice(0, 90));
        result.keyboardReturns.push([tool, open]);
      }
      key('k', true);
      const palette = find('[data-session-palette]');
      check(palette.open, 'search did not open'); palette.close();
      key('n', true); await settle();
      check(visible(find('[data-return-session]')), 'missing back action');
      key('Escape'); await settle();
      check(app.current?.workItem.id === 'main' && document.activeElement === find('[data-session-log]'), 'new session back');
    }
    if (wide && !visible(nav)) toggle.click();
    if (wide) {
      const grip = find('[data-nav-resize]');
      grip.focus();
      grip.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
      result.adjustedWidth = nav.offsetWidth;
      check(result.adjustedWidth > 268, 'nav resize did not change width');
    }
    showChild(); await settle();
    result.autoCollapsed = body.classList.contains('is-nav-collapsed');
    result.overlayWidth = find('[data-session-workbench]').offsetWidth;
    check(visible(find('[data-wb-close]')) && fit(find('[data-wb-close]')) && result.autoCollapsed === (innerWidth < 1280), 'workbench layout');
    if (!wide) check(result.overlayWidth === innerWidth, 'overlay width');
    find('[data-wb-close]').click(); await settle();
    check(visible(nav) === wide && visible(find('[data-session-log]')), 'failed to restore after close');
    if (scene.startsWith('nav-transfer')) {
      if (!visible(nav)) toggle.click();
      const row = find('[data-project-group] [data-session="doc-1"]');
      check(visible(row) && fit(row), 'session row outside sidebar');
      const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.x + 20, clientY: box.y + 12 }));
      const archive = find('[data-context-action="archive"]');
      check(visible(archive) && fit(archive), 'archive action unavailable');
      app.client.archiveCockpitSession = async (id, archived) => {
        check(id === 'doc-1' && archived, 'wrong archive target');
        data.snapshot.items.find(i => i.workItem.id === id).workItem.archivedAt = new Date().toISOString();
        result.archived = id;
      };
      archive.click(); await settle();
      const ended = find('[data-ended-drawer]');
      if (!ended.open) ended.querySelector('summary').click();
      await settle();
      check(visible(find('[data-ended-drawer] [data-session="doc-1"]')) && app.current.workItem.id === 'main',
        'archive did not move the selected row or interrupted the current session');
      // Keep the real switch guard and click handler. Replace only the host picker, never use saved credentials.
      const theme = scene.includes('dark') ? 'dark' : 'light';
      find('[data-rail-popover-toggle="theme"]').click();
      find('[data-theme-choice="' + theme + '"]').click();
      let switches = 0;
      app.onSignOut = () => { switches++; app.stop(); };
      find('[data-rail-popover-toggle="core"]').click();
      const change = find('[data-switch-core]');
      check(visible(change) && fit(change), 'switch action unavailable');
      change.click(); await settle();
      check(switches === 1, 'switch callback count ' + switches);
      const second = replayData(1);
      second.main.session.rounds[0].steps.at(-1).text = '第二台模拟主机';
      globalThis.fetch = offlineFetch(second.snapshot);
      await mountReplay(root, second); await settle();
      result.theme = document.documentElement.dataset.theme;
      check(result.theme === theme, 'switch lost theme');
      result.newHost = find('[data-session-log]').textContent.includes('第二台模拟主机');
      check(result.newHost && !log.isConnected && !find('[data-session="doc-1"]'), 'retained first host content');
    }
  }
  if (scene === 'layout-child') {
    const panel = root.querySelector('[data-wb-dlg-scroll]');
    const anchor = panel.querySelector('[data-round="3"]');
    const y = () => anchor.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    root.querySelector('[data-wb-toggle-tree]').click();
    await settle();
    const jump = root.querySelector('[data-wb-dlg-jump-round="3"]');
    check(jump, 'missing jump');
    jump.click();
    for (let i = 0; i < 36; i++) { feed('追加', 'child'); await paint(); }
    await settle();
    result.jump = y();
    check(Math.abs(result.jump) <= 2 && !app.childView.scroll.follow, JSON.stringify(result));
    const selection = getSelection();
    selection.selectAllChildren(anchor.querySelector('.session-user-row') ?? anchor);
    const text = selection.toString();
    const img = new Image();
    img.style.display = 'block';
    panel.querySelector('[data-round="1"]').prepend(img);
    img.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="36" height="48"></svg>');
    await img.decode(); await settle();
    result.imageHeight = img.offsetHeight;
    result.yAfterImage = y();
    feed('继续', 'child', { approvals: [{ id: '0', tool: '运行命令', detail: 'pnpm test', status: 'pending' }] });
    feed('主会话输出');
    await settle();
    result.finalY = y();
    result.mainGap = app.scrollKeeper(log).distanceToBottom();
    result.selected = text && text === selection.toString();
    check(result.imageHeight > 0 && Math.abs(result.yAfterImage - result.jump) <= 2 && Math.abs(result.finalY - result.jump) <= 2
      && result.selected && result.mainGap <= 2, JSON.stringify(result));
    return result;
  }
  if (scene.includes('scroll')) {
    const keeper = app.scrollKeeper(log);
    keeper.stickToBottom();
    feed('末轮仍在输出。'.repeat(15));
    await settle();
    result.bottomGap = keeper.distanceToBottom();
    const article = log.querySelector('article[data-round="3"]');
    const y = () => article.getBoundingClientRect().top - log.getBoundingClientRect().top;
    log.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
    log.scrollTop += y() - 32;
    await settle();
    const target = article.querySelector('.session-user-row') ?? article;
    const selection = getSelection();
    selection.selectAllChildren(target);
    result.before = y();
    const text = selection.toString();
    for (let i = 0; i < 20; i++) { feed('继续输出' + i); await paint(); }
    await settle();
    result.after = y();
    result.selection = Boolean(text && text === selection.toString());
    result.scrollTop = log.scrollTop;
    result.tail = log.textContent.includes('继续输出19');
    check(result.bottomGap <= 2 && Math.abs(result.before - result.after) <= 2 && result.selection && result.tail && result.scrollTop > 0, JSON.stringify(result));
  }
  if (scene.includes('child')) {
    const panel = root.querySelector('[data-wb-dlg-scroll]');
    const first = panel.querySelector('article[data-round="3"]');
    const position = () => first.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    const mainTop = log.scrollTop;
    panel.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, bubbles: true }));
    panel.scrollTop += position() - 24;
    await settle();
    result.childBefore = position();
    for (let i = 0; i < 10; i++) { feed('子流' + i, 'child'); await paint(); }
    await settle();
    result.childAfter = position();
    result.childTail = panel.textContent.includes('子流9');
    result.independent = log.scrollTop === mainTop;
    check(result.childTail && result.independent && Math.abs(result.childBefore - result.childAfter) <= 2, JSON.stringify(result));
  }
  return result;
}
run().then(report).catch(error => report({ error: String(error), stack: error.stack }));
