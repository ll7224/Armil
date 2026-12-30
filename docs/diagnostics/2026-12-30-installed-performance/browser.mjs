// Synthetic payloads only. Exercise the real CockpitApp, stream reader and DOM, not a model.
import { mountReplay, offlineFetch, replayData, tailPatch } from 'tests/helpers/quiet-session.mjs';
import { SseParser } from 'desktop/src/sse.ts';

const scene = location.hash.slice(1).replace(/^bench-/, '');
const catalogText = { plain: '请检查 http.ts', path: '请检查 src/task-center/http.ts', skill: '请检查 /lint' }[scene];
const auto = scene === 'auto' || scene === 'slowAck' || scene === 'manual';
const delayed = scene === 'longRead' || scene === 'pollRead';
const closed = scene === 'sealed' || scene === 'stalled' || delayed;
const sending = catalogText || auto || ['gap', 'reconcile', 'recover', 'dense', 'switch'].includes(scene);
const now = () => performance.now();
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const enc = new TextEncoder();
const report = value => window.webkit.messageHandlers.report.postMessage(JSON.stringify(value));
const at = seq => ({ epoch: 'probe', seq });
const check = (ok, label) => { if (!ok) throw new Error(label); };
const root = document.querySelector('#app');
const text = () => root.querySelector('[data-session-log]')?.textContent ?? '';
const snapshotFrame = (item, seq) =>
  'event: session.snapshot\ndata: ' + JSON.stringify({ revision: seq, item, asOf: at(seq) }) + '\n\n';
async function waitFor(test) {
  for (let n = 0; n < 180 && !test(); n++) await frame();
  check(test(), 'condition timed out: ' + String(test));
}

async function run() {
  const data = replayData(10);
  const { snapshot, main } = data;
  if (scene === 'pendingGit') {
    delete snapshot.project.isGitRepo;
    snapshot.project.projectInfoPending = true;
  }
  delete main.session.collaboration;
  delete main.workItem.collaboration;
  const result = { scene };
  if (scene === 'long' || scene === 'parser' || scene === 'dense') {
    // Match the observed step counts, not the user's text or individual tool output.
    const counts = [24,42,37,10,11,59,3,103,378,660];
    for (const [i, r] of main.session.rounds.entries()) {
      r.steps = Array.from({ length: counts[i] }, (_, j) => {
        const id = i + '-' + j;
        return j === counts[i] - 1 || j % 30 === 29
          ? { id, kind: 'text', name: 'text', text: '检查第 ' + (j + 1) + ' 步的结果。', status: 'ok' }
          : { id, kind: 'command', name: 'Bash', status: 'ok', input: { command: 'test ' + j }, output: 'x'.repeat(5020) };
      });
    }
  }
  if (scene === 'parser') {
    // A pure CPU test even if the native window is occluded. No layout or foreground claim.
    const bytes = enc.encode(snapshotFrame(main, 2));
    return { scene, bytes: bytes.length, visibility: document.visibilityState, parserMs: await parseChunks(bytes, false) };
  }
  if (sending) {
    main.session.state = main.session.rounds.at(-1).state = 'review';
    main.session.rounds.at(-1).conclusion = '上一轮已完成。';
    main.session.canAccept = true;
  }
  if (closed) {
    main.stage.status = main.workItem.status = 'completed';
    main.session.state = 'accepted';
    main.session.rounds.at(-1).state = 'review';
    main.session.rounds.at(-1).conclusion = '已完成的历史记录。';
    main.asOf = at(2);
  }
  const full = structuredClone(main);
  if (closed) main.asOf = at(1);
  if (scene === 'switch') {
    main.asOf = at(1);
    const other = structuredClone(main);
    other.workItem.id = other.stage.workItemId = 'other';
    other.stage.id = other.session.stageId = 's-other';
    other.workItem.title = '另一条会话';
    snapshot.items.push(other);
  } else {
    main.session.rounds = [];
    main.session.summaryOnly = true;
  }
  if (scene === 'dense') {
    for (let i = 0; i < 120; i++) {
      const row = structuredClone(main);
      row.workItem.id = row.stage.workItemId = 'sample-' + i;
      row.stage.id = row.session.stageId = 's-sample-' + i;
      row.workItem.title = '示例 ' + (i + 1);
      snapshot.items.push(row);
    }
  }
  snapshot.sessionStream = true;
  if (auto || scene === 'quiet') snapshot.sessionProgress = true;
  snapshot.asOf = at(1);
  if (scene === 'reconcile') snapshot.latestEventSeq = 1;
  const automatic = [];
  let stream, latest = snapshot, detailCount = 0, postCount = 0, msgId, postAt;
  let detailAborts = 0, polls = 0;
  let catalogCount = 0, sentSkills = [], progressReads = 0, resolveAck;
  const fallback = offlineFetch(snapshot);
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (catalogText && path.endsWith('/slash-catalog')) {
      catalogCount++;
      await delay(1200);
      return Response.json({ engine: 'claude-code', commands: [], catalogVersion: 'v1',
        skills: [{ id: 'lint', name: 'lint', description: 'fixture', scope: 'project', entryFilePath: '/demo/lint/SKILL.md' }] });
    }
    if (scene === 'switch' && path.endsWith('/stream')) return new Response(null, { status: 405 });
    if (path.endsWith('/stream')) return new Response(new ReadableStream({
      start(c) {
        stream = c;
        c.enqueue(enc.encode('retry: 2000\n\n'));
        init.signal?.addEventListener('abort', () => c.close(), { once: true });
      }
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/sessions/s-main')) {
      if (new URL(url).searchParams.get('view') === 'progress') {
        progressReads++;
        return Response.json({ stageId: full.stage.id, attempt: full.stage.attempts,
          status: full.stage.status, frameAsOf: at(2) });
      }
      detailCount++;
      if (scene === 'sealed') await delay(1550);
      if (scene === 'stalled' && detailCount === 1) return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          detailAborts++;
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
      if (delayed) {
        const aborted = () => { detailAborts++; };
        init.signal.addEventListener('abort', aborted, { once: true });
        await delay(2450);
        init.signal.removeEventListener('abort', aborted);
      }
      if (scene === 'pending' || (scene === 'retry' && detailCount === 1)) return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
      return Response.json(auto || scene === 'switch' ? latest.items[0] : full);
    }
    if (path.endsWith('/cockpit')) {
      polls++;
      if (scene === 'reconcile' && postAt) {
        automatic.push({ afterPostMs: now() - postAt, seq: latest.asOf.seq, state: latest.items[0].session.state });
      }
      return Response.json(latest);
    }
    if (path.endsWith('/input')) {
      postCount++;
      postAt = now();
      msgId = new Headers(init.headers).get('x-idempotency-key');
      if (scene === 'slowAck' || scene === 'dense' || scene === 'switch') await new Promise(resolve => { resolveAck = resolve; });
      if (scene === 'manual') throw new TypeError('Network request failed');
      if (catalogText) sentSkills = JSON.parse(init.body).skills ?? [];
      return Response.json({ seq: 11 }, { status: 202 });
    }
    return fallback(url, init);
  };
  const { app, client, feed } = await mountReplay(root, data, scene === 'reconcile' || scene === 'pollRead' ? { pollIntervalMs: 1500 } : {});
  const theme = typeof ARMIL_PROBE_THEME === 'string' ? ARMIL_PROBE_THEME : 'light';
  root.querySelector('[data-theme-choice="' + theme + '"]').click();
  check(document.documentElement.dataset.theme === theme, 'theme was not applied');
  result.theme = theme;
  result.width = innerWidth;
  if (scene === 'stalled') {
    const start = now();
    let noticeMs;
    while (!root.querySelector('[data-session-load-state="load_error"]') && now() - start < 8200) {
      if (!noticeMs && root.querySelector('[data-session-detail-retry]')) noticeMs = now() - start;
      await frame();
    }
    const timeoutMs = now() - start;
    const retry = root.querySelector('[data-session-load-state="load_error"] [data-session-detail-retry]');
    check(retry && noticeMs < 2200 && timeoutMs < 8000 && detailCount === 1 && detailAborts === 1, 'unbounded stalled read');
    retry.click();
    await waitFor(() => root.querySelectorAll('article[data-round]').length === 10);
    check(!document.hidden && detailCount === 2 && !postCount && text().includes('已完成的历史记录。')
      && !root.querySelector('[data-session-detail-retry]'), 'hard timeout could not be retried');
    return { ...result, noticeMs, timeoutMs, restoredMs: now() - start - timeoutMs, detailAborts, detailCount, postCount };
  }
  if (delayed) {
    const start = now();
    let noticeMs;
    while (app.current?.session.summaryOnly && now() - start < 3600) {
      if (!noticeMs && root.querySelector('[data-session-detail-retry]')) noticeMs = now() - start;
      await frame();
    }
    const visibleMs = now() - start;
    await frame();
    const rounds = root.querySelectorAll('article[data-round]').length;
    const metrics = { ...result, delayMs: 2450, visibleMs, noticeMs, rounds, polls, detailCount, detailAborts, postCount };
    check(!document.hidden && !stream && !postCount && detailCount === 1 && !detailAborts && rounds === 10
      && (scene !== 'pollRead' || polls > 0) && noticeMs > 0 && noticeMs < 2200
      && !root.querySelector('[data-session-detail-retry]') && text().includes('已完成的历史记录。'),
      'lost slow response: ' + JSON.stringify(metrics));
    return metrics;
  }
  if (scene === 'sealed') {
    const start = now();
    while (app.current?.session.summaryOnly && !root.querySelector('[data-session-detail-retry]')
      && now() - start < 2600) await frame();
    check(!stream && !postCount && detailCount === 1, 'unexpected stream, send or duplicate detail');
    check(!root.querySelector('[data-session-detail-retry]'), '1550ms read was dropped before the 2s loading budget');
    await waitFor(() => root.querySelectorAll('article[data-round]').length === 10);
    check(!document.hidden && app.current.session.state === 'accepted' && text().includes('已完成的历史记录。'), 'history not visible');
    return { ...result, delayMs: 1550, visibleMs: now() - start, rounds: app.current.session.rounds.length, detailCount, postCount };
  }
  if (scene === 'switch') {
    await waitFor(() => app.sessionStreamUnsupported && !app.sessionStreamAbort);
    const input = root.querySelector('[data-session-compose] textarea[name="input"]');
    input.value = '切走前已发出';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const start = now();
    root.querySelector('[data-session-compose]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => postCount === 1 && !!msgId && !!resolveAck);
    app.focusTask('other');
    await frame();
    check(app.current.workItem.id === 'other' && !text().includes('切走前已发出'), 'input leaked across sessions');
    const incoming = structuredClone(full);
    incoming.asOf = at(3);
    incoming.session.state = 'running';
    incoming.session.rounds.push({ number: 11, state: 'running',
      inputs: [{ seq: 11, text: '切走前已发出', at: new Date().toISOString(), delivered: true, clientMessageId: msgId }],
      steps: [{ id: 'back11', kind: 'text', name: 'text', text: '切回后显示正文' }] });
    app.focusTask('main');
    // 旧核心返回 202 后立即触发整包对账，此时尚没有新正文。下一轮定时轮询被刻意延后。
    latest = { ...snapshot, asOf: at(2), items: [{ ...full, asOf: at(2) }, snapshot.items[1]] };
    resolveAck();
    await waitFor(() => app.current.asOf?.seq === 2 && !app.reading);
    latest = { ...snapshot, asOf: at(3), items: [incoming, snapshot.items[1]] };
    await waitFor(() => text().includes('切回后显示正文'));
    const recoveredMs = now() - start;
    await frame();
    check(!document.hidden && detailCount === 1 && postCount === 1 && !progressReads && recoveredMs < 2000
      && text().split('切走前已发出').length === 2, 'old core fallback duplicated or lost an input');
    return { ...result, postCount, detailCount, progressReads, recoveredMs };
  }
  await waitFor(() => !!stream);
  check(!document.hidden, 'window not visible');
  if (scene === 'pendingGit') {
    const row = root.querySelector('[data-project-group="p"] summary');
    check(row?.title.includes('正在检查') && !row.querySelector('[data-project-legacy-count]'), 'unknown metadata misrepresented');
    root.querySelector('[data-project-new="p"]').click();
    const mode = m => root.querySelector('[data-new-workspace-mode="' + m + '"]');
    await waitFor(() => mode('worktree') && mode('local'));
    check(mode('worktree').disabled && mode('worktree').title.includes('正在检查') && !mode('local').disabled, 'unknown Git enabled');
    const fresh = structuredClone(snapshot);
    delete fresh.project.projectInfoPending;
    fresh.project.isGitRepo = true;
    fresh.project.legacyCleanupCount = 3;
    fresh.projects = [fresh.project];
    latest = { ...fresh, asOf: at(2) };
    await app.refresh();
    await waitFor(() => !mode('worktree').disabled && root.querySelector('[data-project-legacy-count="3"]'));
    return { ...result, unknownDisabled: true, restored: true, postCount };
  }
  if (scene === 'pending' || scene === 'retry') {
    const openAt = now();
    while (!root.querySelector('[data-session-detail-retry]') && now() - openAt < 7000) await frame();
    result.retryAfterMs = now() - openAt;
    if (scene === 'retry') {
      const button = root.querySelector('[data-session-detail-retry]');
      check(button && detailCount === 1, 'initial retry unavailable or repeated requests');
      const start = now();
      button.click();
      await waitFor(() => root.querySelectorAll('article[data-round]').length === 10);
      check(detailCount === 2 && !postCount && !root.querySelector('[data-session-detail-retry]')
        && !app.current.session.summaryOnly && !document.hidden, 'unexpected retry state');
      result.restoredMs = now() - start;
      result.rounds = app.current.session.rounds.length;
      result.postCount = postCount;
    }
    return { ...result, detailCount, loading: !!root.querySelector('[data-session-load-state="loading"]'),
      retry: !!root.querySelector('[data-session-detail-retry]') };
  }
  const sse = snapshotFrame(full, 2);
  const bytes = enc.encode(sse);
  result.bytes = bytes.length;
  const start = now();
  for (let p = 0; p < bytes.length; p += 65536) stream.enqueue(bytes.subarray(p, p + 65536));
  await waitFor(() => root.querySelectorAll('article[data-round]').length === 10);
  const log = root.querySelector('[data-session-log]');
  check(log.getBoundingClientRect().height > 0 && !document.hidden, 'window not visible');
  result.firstLayoutMs = now() - start;
  result.dom = log.querySelectorAll('*').length;
  if (scene === 'quiet') {
    await delay(2450);
    check(progressReads === 2 && !detailCount, 'idle stream reloaded the full body');
    return { ...result, progressReads, detailCount };
  }
  if (sending) {
    const input = root.querySelector('[data-session-compose] textarea[name="input"]');
    const message = scene === 'dense' ? '请继续核对 <b>文字</b> & 目录' : catalogText || '请处理下一步';
    input.value = message;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const submitAt = now();
    root.querySelector('[data-session-compose]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    if (scene === 'dense') {
      const queued = () => log.querySelectorAll('[data-session-queued] .session-user.is-pending');
      const bubble = queued()[0];
      check(bubble && !bubble.querySelector('b') && bubble.textContent.includes(message) && !input.value,
        'missing, unsafe or delayed optimistic input');
      const rect = bubble.getBoundingClientRect(), view = log.getBoundingClientRect();
      const bubbleMs = now() - submitAt;
      check(rect.height && rect.bottom > view.top && rect.top < view.bottom && !document.hidden, 'pending input is not in the viewport');
      await waitFor(() => postCount === 1 && !!msgId);
      await frame();
      await frame();
      check(postCount === 1 && queued().length === 1 && queued()[0].textContent.includes(message), 'duplicate or lost pending input');
      resolveAck();
      await frame();
      check(postCount === 1 && queued().length === 1, 'late 202 lost or duplicated the input');
      return { ...result, items: snapshot.items.length, bubbleMs, postStartMs: postAt - submitAt, postCount };
    }
    if (catalogText) {
      await delay(150);
      const postBy150 = postCount, bubbleBy150 = text().includes(catalogText);
      await waitFor(() => postCount === 1 && !!msgId);
      check(scene === 'skill' ? sentSkills.length === 1 && sentSkills[0].name === 'lint'
        && sentSkills[0].path === '/demo/lint/SKILL.md' : !sentSkills.length, 'unexpected skill matching');
      return { ...result, injectedCatalogMs: 1200, catalogCount, bubbleBy150, postBy150,
        postStartMs: postAt - submitAt, postCount, sentSkillCount: sentSkills.length };
    }
    await waitFor(() => postCount === 1 && !!msgId);
    result.postStartMs = postAt - submitAt;
    result.bubble = text().includes('请处理下一步');
    const next = structuredClone(full);
    next.session.state = 'running';
    next.session.canAccept = false;
    next.session.rounds.push({ number: 11, state: 'running',
      inputs: [{ seq: 11, text: '请处理下一步', at: new Date().toISOString(), delivered: true, clientMessageId: msgId }],
      steps: [{ id: 'msg11', kind: 'text', name: 'text', text: '模拟中间进展' }] });
    result.gets = [];
    await delay(250);
    if (scene === 'recover' || auto) {
      // "recover" manually requests a fresh view for the baseline counterfactual.
      // "auto" and "slowAck" wait for the product watchdog without calling any refresh.
      const oldStream = stream, oldSignal = app.sessionStreamAbort.signal;
      const before = app.captureRefreshContext();
      const stale = { ...snapshot, asOf: at(2), items: [structuredClone(full)] };
      const compose = () => root.querySelector('[data-session-compose] textarea[name="input"]');
      compose().value = '下一条草稿';
      compose().dispatchEvent(new Event('input', { bubbles: true }));
      next.asOf = at(3);
      latest = { ...snapshot, asOf: at(3), items: [next] };
      if (auto) {
        stream.enqueue(enc.encode(': ping\n\n'));
        if (scene === 'manual') {
          await waitFor(() => root.querySelector('[data-local-recheck]'));
          check(!detailCount, 'unexpected automatic resend or lookup');
          root.querySelector('[data-local-recheck]').click();
        }
        await waitFor(() => oldSignal.aborted && stream !== oldStream && text().includes('模拟中间进展'));
        result.detailCount = detailCount;
        result.recoveredMs = now() - submitAt;
        check(result.recoveredMs < 2000 && detailCount === 1, 'recovery was late or duplicated');
        if (resolveAck) resolveAck();
      } else {
      await delay(Math.max(0, 1000 - (now() - submitAt)));
      const capture = app.captureRefreshContext();
      const response = await client.cockpit(app.lifetime.signal, { history: 'summary', limit: 10,
        view: 'sidebar', selectedWorkItemId: 'main', archivedLimit: 20 });
      const newer = response.items[0];
      result.gets.push({ seq: newer.asOf.seq, state: newer.session.state, elapsedMs: now() - submitAt });
      check(newer.workItem.id === app.selected && newer.stage.id === app.current.stage.id
        && newer.stage.attempts === app.current.stage.attempts && !newer.session.summaryOnly
        && newer.asOf.epoch === app.current.asOf.epoch && newer.asOf.seq > app.current.asOf.seq
        && newer.session.rounds.at(-1).inputs[0].clientMessageId === msgId
        && newer.session.state === 'running' && app.current.session.state === 'review'
        && oldSignal === app.sessionStreamAbort.signal, 'unexpected fixture identity or state');
      app.stopSessionStream();
      check(app.applyCockpitSnapshot(response, capture).applied, 'new full snapshot rejected');
      await waitFor(() => oldSignal.aborted && stream !== oldStream && text().includes('模拟中间进展'));
      result.recoveredMs = now() - submitAt;
      }
      check(!text().includes('正在送达') && !root.querySelector('[data-local-failed]'), 'pending state survived recovery');
      next.asOf = at(4);
      stream.enqueue(enc.encode(snapshotFrame(next, 4)));
      await waitFor(() => app.current.asOf.seq === 4 && app.sessionStreamLive);
      const patch = { ...tailPatch(next, '，继续执行。', 5), asOf: at(5) };
      stream.enqueue(enc.encode('event: session.patch\ndata: ' + JSON.stringify(patch) + '\n\n'));
      await waitFor(() => text().includes('模拟中间进展，继续执行。'));
      app.applyCockpitSnapshot(stale, before);
      await frame();
      const bubbles = text().split('请处理下一步').length - 1;
      check(app.current.asOf.seq === 5 && app.current.session.state === 'running'
        && text().includes('模拟中间进展，继续执行。'), 'late stale GET replaced the patch');
      check(postCount === 1 && bubbles === 1 && compose().value === '下一条草稿', 'duplicate or lost draft');
      return { ...result, postCount, bubbles, draftPreserved: true, oldStreamAborted: true,
        lateGetIgnored: true, patched: true, state: app.current.session.state };
    }
    if (scene === 'reconcile') {
      next.asOf = at(3);
      latest = { ...snapshot, asOf: at(3), items: [next] };
      const pollMs = app.activePollIntervalMs();
      await delay(14750);
      stream.enqueue(enc.encode(': ping\n\n'));
      await delay(1000);
      await frame();
      return { ...result, gets: automatic, pollMs, elapsedMs: now() - submitAt,
        shown: text().includes('模拟中间进展'), state: app.current.session.state, sending: text().includes('正在送达'),
        postCount, bubbles: text().split('请处理下一步').length - 1 };
    }
    for (const seq of [3, 4]) {
      next.asOf = at(seq);
      latest = { ...snapshot, asOf: at(seq), items: [next] };
      await app.refresh();
      await frame();
      result.gets.push({ seq, shown: text().includes('模拟中间进展'), state: app.current.session.state,
        sending: text().includes('正在送达'), elapsedMs: now() - submitAt });
      await delay(500);
    }
    check(postCount === 1, 'unexpected additional POST');
    next.asOf = at(5);
    next.session.state = next.session.rounds.at(-1).state = 'review';
    next.session.rounds.at(-1).conclusion = '模拟最终结果';
    next.session.canAccept = true;
    stream.enqueue(enc.encode(snapshotFrame(next, 5)));
    await waitFor(() => text().includes('模拟最终结果'));
    return { ...result, final: true, postCount, bubbles: text().split('请处理下一步').length - 1 };
  }
  const tail = () => log.querySelector('article[data-round="10"]');
  let cumulative = '';
  const gaps = [];
  for (let i = 0; i < 25; i++) {
    const char = String.fromCharCode(0x4e00 + i);
    cumulative += char;
    const before = now();
    feed(char);
    await frame();
    check(tail().getBoundingClientRect().height && tail().textContent.includes(cumulative), 'append dropped');
    if (i >= 5) gaps.push(now() - before);
  }
  result.appendToLayoutMs = gaps;
  result.parserMs = await parseChunks(bytes, true);
  return result;
}

async function parseChunks(bytes, render) {
  const times = {};
  for (const kib of [64, 16, 256, 8192]) {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const parser = new SseParser();
      const decoder = new TextDecoder();
      const t = now();
      const frames = [];
      for (let p = 0; p < bytes.length; p += kib * 1024)
        frames.push(...parser.push(decoder.decode(bytes.subarray(p, p + kib * 1024), { stream: true })));
      samples.push(now() - t);
      check(frames.length === 1 && JSON.parse(frames[0].data).item.session.rounds.length === 10, 'invalid frame');
      if (render) await frame();
    }
    times[kib] = samples;
  }
  return times;
}
run().then(report, err => report({ error: String(err), detail: err.stack?.slice(0, 400) }));
