// Bundled from either the matching 1.3.4 checkout or the candidate. No production token or external model.
import { CockpitApp } from 'desktop/src/ui/cockpit.ts';
import { CoreClient } from 'desktop/src/api.ts';
import { offlineFetch } from 'tests/helpers/quiet-session.mjs';

const now = () => performance.timeOrigin + performance.now();
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const request = globalThis.fetch.bind(globalThis);
const root = document.querySelector('#app');
const text = () => root.querySelector('[data-session-log]')?.textContent ?? '';
const inView = (log, node) => {
  if (!log || !node || document.hidden) return false;
  const outer = log.getBoundingClientRect(), rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.top < Math.min(innerHeight, outer.bottom)
    && rect.bottom > Math.max(0, outer.top);
};
async function until(test, failure) {
  const start = now();
  while (!test()) {
    if (now() - start > 20000) throw new Error(failure);
    await frame();
  }
}
let app;
globalThis.prepare = async ({ snapshot, token, id, seq, tracing }) => {
  if (app) app.stop();
  root.replaceChildren();
  const fallback = offlineFetch(snapshot);
  const client = new CoreClient(location.origin, token);
  let postCount = 0, acceptedAt, msgId, postStarted, frameAt, frameSource;
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    if (target.origin !== location.origin) throw Error('Unexpected origin');
    const p = target.pathname;
    if (p.endsWith('/input')) {
      postCount++;
      msgId = new Headers(init.headers).get('x-idempotency-key');
      if (tracing) postStarted = now();
      const response = await request(url, init);
      const result = await response.clone().json();
      if (response.status === 202 && result.seq === seq) acceptedAt = now();
      else throw Error('Incorrect acceptance ' + response.status);
      return response;
    }
    if (/\/cockpit\/sessions\/[\da-f-]+(\/stream)?$/.test(p) || p.endsWith('/cockpit')) return request(url, init);
    return fallback(url, init);
  };
  app = new CockpitApp(client, root, () => {}, undefined, snapshot, undefined, undefined, { pollIntervalMs: 60000 });
  await app.start();
  if (tracing) {
    const replace = app.replaceSessionItem;
    app.replaceSessionItem = function (item, options) {
      if (!frameAt && item.workItem.id === id && item.session.rounds.at(-1)?.steps.some(
        s => s.text?.includes('本轮进度' + seq + '已可见'))) {
        frameAt = now();
        frameSource = options?.source;
      }
      return replace.call(this, item, options);
    };
  }
  const longTasks = [];
  const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
    ? new PerformanceObserver(list => longTasks.push(...list.getEntries())) : undefined;
  let from, to;
  globalThis.flow = async () => {
    const nav = root.querySelector('[data-session="' + id + '"]');
    if (!nav || document.hidden) throw Error('No foreground navigation');
    observer?.observe({ entryTypes: ['longtask'] });
    from = performance.now();
    const start = now();
    nav.click();
    await until(() => app.current?.workItem.id === id && app.current.session.state === 'review'
      && text().includes('已核对第' + (seq - 1) + '轮') && !app.current.session.summaryOnly, 'open');
    const log = root.querySelector('[data-session-log]');
    const input = root.querySelector('[data-session-compose] textarea[name="input"]');
    await until(() => inView(log, log.querySelector('article[data-round]:last-of-type')) && input && !input.disabled, 'layout or input unavailable');
    if (text().includes('旧片段')) throw Error('invalid history');
    const openedAt = now();
    const prompt = '请继续核对' + seq + '号文件';
    input.value = prompt;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const submittedAt = now();
    root.querySelector('[data-session-compose]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await until(() => text().includes(prompt), 'bubble');
    log.getBoundingClientRect();
    const bubbleAt = now();
    await until(() => app.current.session.state === 'running' && text().includes('本轮进度' + seq + '已可见'), 'first output');
    const tail = log.querySelector('article[data-round]:last-of-type');
    if (!tail?.textContent.includes('本轮进度' + seq + '已可见')) throw Error('not rendered');
    await until(() => inView(log, tail), 'output not in viewport');
    const visibleAt = now();
    const visibleWall = Date.now();
    await until(() => acceptedAt, 'missing 202');
    to = performance.now();
    const last = app.current.session.rounds.at(-1);
    if (postCount !== 1 || text().includes('旧片段') || text().split(prompt).length !== 2 || !msgId
      || last.inputs.filter(item => item.clientMessageId === msgId && item.delivered).length !== 1) throw Error('wrong or duplicate input');
    return { start, openedAt, submittedAt, bubbleAt, acceptedAt, visibleAt, visibleWall, postCount, postStarted, frameAt, frameSource };
  };
  globalThis.finish = async () => {
    await until(() => app.current.session.state === 'review' && text().includes('已核对第' + seq + '轮'), 'missing final');
    if (observer) longTasks.push(...observer.takeRecords());
    observer?.disconnect();
    app.stop();
    app = undefined;
    return observer ? longTasks.filter(entry => entry.startTime + entry.duration > from && entry.startTime < to)
      .map(entry => entry.duration) : undefined;
  };
};
