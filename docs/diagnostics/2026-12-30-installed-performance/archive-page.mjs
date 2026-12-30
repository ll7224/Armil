// Real CockpitApp with only the session read endpoints connected to the isolated HTTP fixture.
import { CockpitApp } from 'desktop/src/ui/cockpit.ts';
import { CoreClient } from 'desktop/src/api.ts';
import { offlineFetch } from 'tests/helpers/quiet-session.mjs';

const root = document.querySelector('#app');
const request = globalThis.fetch.bind(globalThis);
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const ms = t => Math.round((performance.now() - t) * 10) / 10;
const check = (value, why) => { if (!value) throw Error(why); };
async function until(test, why) {
  const start = performance.now();
  while (!test()) {
    if (ms(start) > 10000) throw Error(why);
    await frame();
  }
}

globalThis.archiveTrial = async ({ snapshot, token, id, stageId, readAll, showGap, scroll, narrow }) => {
  root.replaceChildren();
  let details = 0, pages = 0, delivered, began;
  const fallback = offlineFetch(snapshot);
  globalThis.fetch = async (url, opts = {}) => {
    const target = new URL(url);
    check(target.origin === location.origin && (!opts.method || opts.method === 'GET'), 'unexpected host or mutation');
    if (target.pathname === '/api/v1/cockpit/sessions/' + stageId) {
      details++;
      const response = await request(url, opts);
      delivered = ms(began);
      return response;
    }
    if (target.pathname.endsWith('/session-history')) { pages++; return request(url, opts); }
    if (target.pathname === '/api/v1/cockpit') return request(url, opts);
    return fallback(url, opts);
  };
  const app = new CockpitApp(new CoreClient(location.origin, token), root, () => {}, undefined, snapshot,
    undefined, undefined, { pollIntervalMs: 60000 });
  const log = () => root.querySelector('[data-session-log]');
  const numbers = () => Array.from(log()?.querySelectorAll('article[data-round]') ?? [], r => Number(r.dataset.round));
  const first = () => numbers()[0];
  const error = () => root.querySelector('[data-session-load-state="load_error"]');
  const contiguous = () => numbers().every((n, i, a) => n === 58 - (a.length - i - 1));
  try {
    await app.start();
    if (narrow) {
      root.querySelector('[data-theme-choice="dark"]').click();
      check(document.documentElement.dataset.theme === 'dark' && innerWidth === 600, 'narrow theme');
    }
    check(!document.hidden && !app.selected && !details, 'unexpected initial selection or warmup');
    began = performance.now();
    app.focusTask(id);
    let notice;
    await until(() => {
      if (!notice && root.querySelector('[data-session-detail-retry]')) notice = ms(began);
      return error() || numbers().length >= 10;
    }, 'no detail');
    if (error()) return { retry: true, wait: ms(began), notice, details, pages };
    const end = log().querySelector('article[data-round]:last-of-type');
    const rect = end.getBoundingClientRect(), view = log().getBoundingClientRect();
    check(rect.height && rect.top < view.bottom && rect.bottom > view.top && !document.hidden
      && log().scrollHeight > log().clientHeight && end.textContent.includes('已完成 21-2'), 'tail not visible');
    const open = ms(began);
    check(app.current.session.state === 'accepted' && app.current.session.history.totalRounds === 58
      && first() === 49 && contiguous() && details === 1, 'incorrect or duplicate detail');
    const result = { open, headers: delivered, notice, details, pages, rounds: numbers().length, elements: log().querySelectorAll('*').length };
    if (readAll) {
      const cursors = [first()], latencies = [], actions = [];
      const seen = new Set();
      const gapButton = () => log().querySelector('[data-session-load-newer]');
      let maxDisplayed = numbers().length;
      function verify(reopened) {
        const articles = [...log().querySelectorAll('article[data-round]')];
        const ns = articles.map(r => Number(r.dataset.round));
        maxDisplayed = Math.max(maxDisplayed, ns.length);
        const gaps = [];
        ns.forEach((n, i) => {
          check(Number.isInteger(n) && n >= 1 && n <= 58, 'invalid round');
          if (!seen.has(n) || reopened === n) {
            const attempt = n <= 48 ? Math.ceil(n / 3) : 16 + Math.ceil((n - 48) / 2);
            const seq = n <= 48 ? (n - 1) % 3 + 1 : (n - 49) % 2 + 1;
            const text = articles[i].textContent;
            check(articles[i].getBoundingClientRect().height > 0 && text.includes('对比第 ' + attempt + ' 次执行的 ' + seq + ' 号结果')
              && text.includes('已完成 ' + attempt + '-' + seq), 'incorrect input or answer for round ' + n);
            const round = app.current.session.rounds.find(r => r.number === n);
            const tools = round?.steps.filter(step => step.kind !== 'text').length;
            check(tools === (attempt >= 20 ? 260 : 46), 'incorrect tool count for round ' + n + ': ' + tools);
            seen.add(n);
          }
          if (!i) return;
          check(n > ns[i - 1], 'duplicate or shuffled rounds');
          if (ns[i - 1] + 1 !== n) gaps.push([ns[i - 1] + 1, n - 1]);
        });
        check(ns.at(-1) === 58 && log().querySelector('article[data-round="58"]').textContent.includes('已完成 21-2'), 'lost tail');
        check(gaps.length === Number(!!gapButton()), 'unannounced gap');
        if (!gaps.length) return;
        const [a,b] = gaps[0];
        check(gapButton().textContent.includes(a === b ? String(a) : a + '–' + b), 'incorrect gap label');
        return a;
      }
      verify();
      for (let turn = 0; turn < 8 && first() > 1; turn++) {
        const button = log().querySelector('[data-session-load-older]');
        if (!button || button.disabled) break;
        const at = performance.now(), start = pages;
        const action = scroll && log().scrollTop > 12 ? 'scroll' : 'click';
        if (scroll && !turn) check(action === 'scroll', 'missing initial scroll');
        actions.push(action);
        if (action === 'scroll') log().scrollTop = 0;
        else button.click();
        await until(() => pages > start, 'top did not load');
        await until(() => app.historyLoading.size === 0, 'history never returned');
        await frame();
        verify();
        latencies.push(ms(at));
        cursors.push(first());
        if (cursors.at(-1) === cursors.at(-2)) break;
      }
      const loaded = numbers().length;
      await app.refresh();
      await frame();
      result.history = { cursors, latencies, actions, loaded, afterRefresh: numbers().length, firstAfterRefresh: first(),
        contiguous: contiguous(), noEarlier: !log().querySelector('[data-session-load-older]') };
      let gap = verify();
      const gaps = [], forward = [];
      while (gap && gaps.length < 8) {
        const button = gapButton();
        button.scrollIntoView({ block: 'center' });
        await frame();
        const rect = button.getBoundingClientRect(), view = log().getBoundingClientRect();
        check(!button.disabled && rect.height && rect.top >= view.top && rect.bottom <= view.bottom, 'gap not visible');
        if (narrow) check(rect.left >= 0 && rect.right <= innerWidth
          && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === button, 'gap not clickable');
        if (showGap) break;
        const at = performance.now();
        button.click();
        await until(() => app.historyLoading.size === 0, 'next page did not return');
        await frame();
        forward.push(ms(at));
        gaps.push(gap);
        check(numbers().includes(gap), 'next page did not include the requested round');
        const opened = log().querySelector('article[data-round="' + gap + '"]').getBoundingClientRect();
        const visible = log().getBoundingClientRect();
        check(opened.height > 0 && opened.top < visible.bottom && opened.bottom > visible.top, 'next page is off screen');
        gap = verify(gap);
        check(!gap || gap > gaps.at(-1), 'next page did not progress');
      }
      Object.assign(result.history, { seen: seen.size, maxDisplayed, gaps, forward, closedGap: contiguous() });
      if (!showGap) {
        app.requestSelect();
        await frame();
        const retained = app.data.items.find(i => i.workItem.id === id).session.rounds;
        check(!app.selected && !app.loadedOlderRounds.size && !app.summaryRounds.size && !app.historyLoading.size
          && retained.length === 10 && retained[0].number === 49, 'old pages still resident after deselection');
        result.history.retained = retained.length;
        app.focusTask(id);
        await until(() => first() === 49 && numbers().length === 10, 'reselection retained old pages');
        const last = log().querySelector('article[data-round="58"]').getBoundingClientRect();
        const view = log().getBoundingClientRect();
        check(last.height > 0 && last.top < view.bottom && last.bottom > view.top, 'tail hidden on return');
      }
      result.pages = pages;
    }
    return result;
  } finally { app.stop(); }
};
