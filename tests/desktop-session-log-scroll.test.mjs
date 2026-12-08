import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { SessionLogScroll, FOLLOW_SNAP_PX } from '../desktop/src/ui/session-log-scroll.ts';

/**
 * 一个最小的「纵向堆叠」布局：叶子元素的高度写在 data-h，父元素高度为子元素之和；
 * 日志视口高 500px，scrollTop 按浏览器那样钳在 [0, scrollHeight - clientHeight]。
 */
function makeLog() {
  const dom = new JSDOM('<!doctype html><body></body>');
  const doc = dom.window.document;
  const log = doc.createElement('div');
  doc.body.append(log);
  const VIEW = 500;
  let top = 0;
  let writes = 0;
  const heightOf = el => (el.children.length ? [...el.children].reduce((sum, child) => sum + heightOf(child), 0) : Number(el.dataset.h ?? 0));
  const offsetOf = el => {
    let offset = 0;
    for (let node = el; node !== log; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling === node) break;
        offset += heightOf(sibling);
      }
    }
    return offset;
  };
  const max = () => Math.max(0, heightOf(log) - VIEW);
  Object.defineProperty(log, 'clientHeight', { get: () => VIEW, configurable: true });
  Object.defineProperty(log, 'scrollHeight', { get: () => Math.max(VIEW, heightOf(log)) });
  Object.defineProperty(log, 'scrollTop', { get: () => top, set: value => { writes++; top = Math.max(0, Math.min(value, max())); } });
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this === log) return { top: 0, bottom: VIEW, height: VIEW, width: 800, left: 0, right: 800 };
    if (!log.contains(this)) return { top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0 };
    const y = offsetOf(this) - top;
    const h = heightOf(this);
    return { top: y, bottom: y + h, height: h, width: 800, left: 0, right: 800 };
  };
  /** 一轮：用户消息 + 若干段结论 */
  const round = (n, paragraphs = [80, 300, 300]) => {
    const article = doc.createElement('article');
    article.dataset.round = String(n);
    for (const h of paragraphs) {
      const p = doc.createElement('p');
      p.dataset.h = String(h);
      article.append(p);
    }
    return article;
  };
  /** 用户在视口里看到的某个元素离视口顶边多远 */
  const visibleTop = el => el.getBoundingClientRect().top;
  return {
    dom, doc, log, round, visibleTop, max,
    writes: () => writes,
    resetWrites: () => { writes = 0; },
    /** 模拟一次用户 / 程序滚动并派发滚动事件（滚动保持器在事件里同步更新） */
    scrollTo(keeper, value) { log.scrollTop = value; keeper.onScroll(); },
  };
}

test('进入会话停在最新一轮，之后的输出持续贴底', () => {
  const env = makeLog();
  for (let n = 1; n <= 5; n++) env.log.append(env.round(n));
  const keeper = new SessionLogScroll(env.log);
  keeper.stickToBottom();
  assert.equal(env.log.scrollTop, env.max(), '进入会话直接到底');
  assert.equal(keeper.follow, true);
  // 流式输出：最后一轮长高
  keeper.beforeChange();
  const streamed = env.doc.createElement('p');
  streamed.dataset.h = '240';
  env.log.lastElementChild.append(streamed);
  keeper.afterChange();
  assert.equal(env.log.scrollTop, env.max(), '跟随时新输出贴底');
  // 异步长高（图片加载完）同样贴底
  env.log.lastElementChild.firstElementChild.dataset.h = '400';
  keeper.afterChange();
  assert.equal(env.log.scrollTop, env.max());
});

test('往上滚一点（滚轮意图）后，新输出不再把视图拽回底部，也不写 scrollTop', () => {
  let now = 1_000;
  const env = makeLog();
  for (let n = 1; n <= 5; n++) env.log.append(env.round(n));
  const keeper = new SessionLogScroll(env.log, () => now);
  keeper.stickToBottom();
  // 滚轮向上：先到 wheel 事件，再到滚动事件（只往上 10px，仍在底部余量内）
  keeper.noteUpIntent();
  env.scrollTo(keeper, env.max() - 10);
  assert.equal(keeper.follow, false, '有向上意图时哪怕还在余量内也停止跟随');
  const reading = env.log.scrollTop;
  env.resetWrites();
  keeper.beforeChange();
  env.log.lastElementChild.lastElementChild.dataset.h = '900';
  keeper.afterChange();
  assert.equal(env.log.scrollTop, reading, '输出只在下方增长，视口不动');
  assert.equal(env.writes(), 0, '位置没变就不写 scrollTop，避免打断惯性滚动');
  // 滚回底部即恢复跟随
  now += 2_000;
  env.scrollTo(keeper, env.max());
  assert.equal(keeper.follow, true);
});

test('没有向上意图时，内容收缩被浏览器钳回底部仍保持跟随；拖动滚动条往上超过余量则停止跟随', () => {
  const env = makeLog();
  for (let n = 1; n <= 5; n++) env.log.append(env.round(n));
  const keeper = new SessionLogScroll(env.log);
  keeper.stickToBottom();
  // 最后一段收缩：scrollTop 被钳小，方向是「往上」，但人还在底部
  env.log.lastElementChild.lastElementChild.dataset.h = '100';
  env.log.scrollTop = env.log.scrollTop; // 浏览器钳位
  keeper.onScroll();
  assert.equal(keeper.follow, true, '钳回底部不算用户往上看');
  // 拖动滚动条（没有滚轮意图）往上超过余量
  env.scrollTo(keeper, env.max() - FOLLOW_SNAP_PX - 40);
  assert.equal(keeper.follow, false);
});

test('往上翻阅读时在上方插入更早的轮次，正在读的内容停在原处（「加载更早轮次」按钮不作锚点）', () => {
  const env = makeLog();
  const older = env.doc.createElement('button');
  older.setAttribute('data-session-load-older', '');
  older.dataset.h = '40';
  env.log.append(older);
  for (let n = 21; n <= 25; n++) env.log.append(env.round(n));
  const keeper = new SessionLogScroll(env.log, () => 0);
  keeper.stickToBottom();
  env.scrollTo(keeper, 0); // 翻到最上面：按钮完整可见，第 21 轮从 40px 开始
  assert.equal(keeper.follow, false);
  const round21 = env.log.querySelector('[data-round="21"]');
  const before = env.visibleTop(round21);
  keeper.beforeChange();
  const fragment = env.doc.createDocumentFragment();
  for (let n = 11; n <= 20; n++) fragment.append(env.round(n));
  older.after(fragment); // 更早的轮次插在按钮下面
  keeper.afterChange();
  assert.equal(env.visibleTop(round21), before, '第 21 轮仍在原来的位置');
  assert.ok(env.log.scrollTop > 6_000, '视口随插入的高度下移');
});

test('视口顶边那一轮被整体重绘（换了新节点）时按轮次找回，内容不跳', () => {
  const env = makeLog();
  for (let n = 1; n <= 6; n++) env.log.append(env.round(n, [100, 400, 400]));
  const keeper = new SessionLogScroll(env.log, () => 0);
  keeper.stickToBottom();
  env.scrollTo(keeper, 1_000); // 视口顶边落在第 2 轮里
  const anchorBefore = env.visibleTop(env.log.querySelector('[data-round="2"]'));
  keeper.beforeChange();
  // 第 1 轮（在上方）变高、第 2 轮被换成新节点
  env.log.querySelector('[data-round="1"]').lastElementChild.dataset.h = '1200';
  env.log.querySelector('[data-round="2"]').replaceWith(env.round(2, [100, 400, 400]));
  keeper.afterChange();
  assert.equal(env.visibleTop(env.log.querySelector('[data-round="2"]')), anchorBefore);
});

test('用户在底部展开内容：被点的内容不动，展开后离开了底部就停止跟随', () => {
  const env = makeLog();
  for (let n = 1; n <= 4; n++) env.log.append(env.round(n));
  const keeper = new SessionLogScroll(env.log, () => 0);
  keeper.stickToBottom();
  const bottomBefore = env.log.scrollTop;
  keeper.noteUserAction();
  keeper.beforeChange();
  env.log.lastElementChild.lastElementChild.dataset.h = '1500'; // 在视口下方展开
  keeper.afterChange();
  assert.equal(env.log.scrollTop, bottomBefore, '不因展开而滚动');
  assert.equal(keeper.follow, false);
  // 原生 details 展开（没有重绘日志）：按实际位置决定
  keeper.stickToBottom();
  env.log.lastElementChild.lastElementChild.dataset.h = '2500';
  keeper.onUserLayoutChange();
  assert.equal(keeper.follow, false);
});

test('内容不满一屏或已在顶部时，滚轮向上不会丢掉跟随', () => {
  const env = makeLog();
  env.log.append(env.round(1, [80, 100]));
  const keeper = new SessionLogScroll(env.log, () => 0);
  keeper.stickToBottom();
  keeper.noteUpIntent();
  assert.equal(keeper.follow, true);
  keeper.beforeChange();
  env.log.lastElementChild.lastElementChild.dataset.h = '1200';
  keeper.afterChange();
  assert.equal(env.log.scrollTop, env.max(), '第一轮输出超过一屏后仍贴底');
});

test('点击引起的重绘只在同一任务里按用户操作处理，之后的流式输出照常贴底', async () => {
  const env = makeLog();
  for (let n = 1; n <= 4; n++) env.log.append(env.round(n));
  const keeper = new SessionLogScroll(env.log, () => 0);
  keeper.stickToBottom();
  keeper.noteUserAction(); // 点了一个没有引起重绘的链接
  await Promise.resolve();
  keeper.beforeChange();
  env.log.lastElementChild.lastElementChild.dataset.h = '700';
  keeper.afterChange();
  assert.equal(keeper.follow, true);
  assert.equal(env.log.scrollTop, env.max());
});

test('日志暂时隐藏（没有布局）时保留锚点，重新显示后回到原来读的位置', () => {
  const env = makeLog();
  for (let n = 1; n <= 6; n++) env.log.append(env.round(n, [100, 400, 400]));
  let visible = true;
  Object.defineProperty(env.log, 'clientHeight', { get: () => (visible ? 500 : 0) });
  const keeper = new SessionLogScroll(env.log, () => 0);
  keeper.stickToBottom();
  env.scrollTo(keeper, 1_000);
  const round3 = env.log.querySelector('[data-round="3"]');
  const before = env.visibleTop(round3);
  visible = false;
  keeper.beforeChange();
  env.log.querySelector('[data-round="1"]').lastElementChild.dataset.h = '900'; // 隐藏期间上方变高
  keeper.afterChange();
  visible = true;
  keeper.afterChange(); // 重新显示：尺寸变化触发
  assert.equal(env.visibleTop(round3), before);
});
