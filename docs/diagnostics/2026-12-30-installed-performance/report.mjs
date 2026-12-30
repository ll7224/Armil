// Usage: node report.mjs [results.json]. All time statistics are nearest-rank, in milliseconds.
// node report.mjs --collect <directory> > results.json, for the reproducible offline batch in RESULTS.md.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const variants = ['stock', 'candidate'];
const groups = ['long1','long4','cold1','cold4','off1','off4','short1','short4','tiny1','tiny4'];
function publish(result) {
  // Only the aggregate JSON emitted by our synthetic probes. Never include logs, file names, or protocol payloads.
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /\/Users\/|\/private\/|Bearer |\/var\/folders\/|clientMessageId|bootstrapToken/i);
  console.log(serialized);
}
function supplement(root) {
  const read = file => readFileSync(join(root, file), 'utf8');
  const json = file => JSON.parse(read(file));
  const lines = file => read(file).trim().split('\n').filter(s => s.startsWith('{"')).map(s => JSON.parse(s));
  const tiny1 = Object.fromEntries(variants.map(v => [v, [0,1,2,3].flatMap(i => {
    const folder = 'short/' + i;
    assert.equal(readdirSync(join(root, folder)).filter(file => file.endsWith('.failed')).length, 0);
    return [0,1,2,3].map(j => json(folder + '/tiny1-' + v + '-' + j + '.json'));
  })]));
  const archive = lines('archive.jsonl'), buttons = lines('buttons.jsonl');
  const timeline = Object.fromEntries(variants.map(v => [v, [12,13].map(n => json('timeline/' + v + '-' + n + '.json'))]));
  const mixed = { newDesktop: json('newDesktop.json'), newCore: json('newCore.json') };
  const display = ['browser', 'narrow', 'sealed', 'switch', 'delayed'].flatMap(k => lines(k + '.log'));
  publish({ archive, buttons, mixed, display, timeline, flows: { tiny1 } });
}
function collect(root) {
  const raw = file => readFileSync(join(root, file), 'utf8');
  const read = file => JSON.parse(raw(file));
  const lines = file => raw(file).trim().split('\n').filter(s => s.startsWith('{"')).map(s => JSON.parse(s));
  const batches = prefix => Object.fromEntries(variants.map(key => [key, [0,1,2,3].map(i => read(prefix + '-' + key + '-' + i + '.json'))]));
  const failures = readdirSync(join(root, 'flows')).filter(file => file.endsWith('.failed'));
  if (failures.length) throw Error('Incomplete batch: ' + failures.join(', '));
  const recovery = lines('recovery.log');
  const result = {
    boot: lines('boot.jsonl'), history: read('history.json'), poll: read('poll.json'),
    flows: Object.fromEntries(groups.map(group => [group, batches('flows/' + group)])),
    recovery: Object.fromEntries(['auto','slowAck'].map(scene => [scene, recovery.filter(r => r.scene === scene)])),
    maintenance: batches('flows/sweep'), core: read('core.json'), routing: read('routing.json'),
    browser: lines('browser.log'), narrow: lines('narrow.log'), sealed: lines('sealed.log'), legacy: lines('switch.log'),
    rollback: read('rollback.json'),
    dense: Object.fromEntries(variants.map(v => [v, [0,1,2,3].map(i => lines('dense/' + v + '-' + i + '.log'))])),
    soak: read('soak.json'),
    ...(existsSync(join(root, 'parser.json')) ? { nativeParser: read('parser.json') } : {}),
    failures,
  };
  assert.ok(result.boot.length === 100 && result.history.trials.length === 100 && result.history.trials.every(row => row.preloading));
  assert.ok(result.sealed.length === 1 && result.sealed[0].rounds === 10 && result.sealed[0].detailCount === 1 && !result.sealed[0].postCount);
  assert.ok(result.legacy.length === 1 && result.legacy[0].recoveredMs < 2000 && result.legacy[0].detailCount === 1
    && result.legacy[0].postCount === 1 && result.legacy[0].progressReads === 0);
  assert.ok(recovery.length === 200 && result.recovery.auto.length === 100 && result.recovery.slowAck.length === 100);
  assert.ok(result.browser.length === 11 && result.narrow.length && ![...result.browser, ...result.narrow].some(r => r.error));
  assert.ok(result.rollback.n === 2 && result.rollback.history.length === 2 && result.rollback.long && result.rollback.enabled);
  assert.ok(variants.every(v => result.dense[v].every(batch => batch.length === 25)));
  assert.ok(result.soak.residency.length === 20 && result.soak.n === 200 && result.soak.concurrency === 4);
  publish(result);
}
if (process.argv[2] === '--collect-extra') {
  supplement(process.argv[3]);
} else if (process.argv[2] === '--collect') {
  collect(process.argv[3]);
  process.exitCode = 0;
} else {
  render(JSON.parse(readFileSync(process.argv[2] ?? new URL('./results.json', import.meta.url), 'utf8')));
}

function render(data) {
  const sum = a => a.reduce((x, y) => x + y, 0);
  function quantile(a, p) {
    assert.ok(a.length && a.every(x => Number.isFinite(x) && x >= 0), 'Missing or invalid timing');
    return [...a].sort((x, y) => x - y)[Math.ceil(p * a.length) - 1];
  }
  const p95 = a => quantile(a, 0.95);
  const stat = a => [0.5, 0.95, a.length < 100 ? 1 : 0.99].map(p => quantile(a, p)).join('/');
  const ratio = (a,b) => (a/b).toFixed(2) + '×';
  const row = (...xs) => console.log('| ' + xs.join(' | ') + ' |');
  const heading = (name, ...columns) => {
    console.log('\n## ' + name + '\n');
    row(...columns);
    row(...columns.map(() => '---'));
  };
  const change = (x,y) => ((y / x - 1) * 100).toFixed(1) + '%';
  console.log(data.archive ? '# 历史翻页、慢响应、消息时间线与短会话补测\n' : '# 安装版与候选版：原始计时分位数\n');
  console.log('[验收结论、口径与复现](./RESULTS.md) · [数据](./' + (data.archive ? 'extra' : 'results') + '.json) · [重算](./report.mjs)\n');
  console.log('耗时用毫秒，按 P50/P95/P99 排列；N < 100 时第三数为最大值。开销变化为正表示增加。');

  if (data.archive) {
    const counts = data.archive;
    assert.equal(counts.length, 300);
    heading('真实 HTTP 到浏览器：21 次尝试、58 轮', '路径', '次数', '异常/加载失败/慢提示', '详情响应头', '最新一轮可读', 'P95 加速', '读全 58 轮', '最多挂载轮数');
    const base = counts.filter(r => r.mode === 'stock' && r.open);
    const pages = [], p95Open = {};
    for (const mode of ['stock','empty','indexed']) {
      const rows = counts.filter(r => r.mode === mode);
      assert.deepEqual(rows.map(r => r.i), Array.from({ length: 100 }, (_,i) => i));
      const ok = rows.filter(r => !r.retry && !r.failure);
      const complete = ok.filter(r => r.history.seen === 58 && r.history.firstAfterRefresh === 1 && r.history.noEarlier && r.history.closedGap);
      const failed = rows.filter(r => r.failure).length, retries = rows.filter(r => r.retry).length;
      if (failed || retries || (mode !== 'stock' && complete.length !== rows.length)) process.exitCode = 1;
      for (const r of ok) {
        assert.ok(r.rounds === 10 && r.details === 1 && r.history.retained === 10 && r.elements === 14717);
        assert.equal(r.hits, mode === 'indexed' ? 21 : 0);
        assert.equal(r.history.actions[0], 'scroll');
        assert.ok(r.history.actions.every(a => a === 'scroll' || a === 'click'));
        assert.equal(r.history.actions.length, r.history.latencies.length);
        if (mode === 'stock') continue;
        assert.deepEqual(r.history.cursors, [49,39,29,19,9,1]);
        assert.deepEqual(r.history.gaps, [18,28,38,48]);
        assert.ok(r.pages === 9 && r.history.latencies.length === 5 && r.history.forward.length === 4);
      }
      const opens = ok.map(r => r.open);
      if (opens.length === 100) p95Open[mode] = p95(opens);
      row(mode, rows.length, [failed,retries,rows.filter(r => r.notice).length].join('/'), ok.length ? stat(ok.map(r => r.headers)) : '—',
        ok.length ? stat(opens) : '—', base.length === 100 && ok.length === 100 ? ratio(p95(base.map(r => r.open)),p95(opens)) : '—',
        complete.length, Math.max(0,...ok.map(r => r.history.maxDisplayed)));
      for (const k of ['latencies','forward']) {
        const timings = ok.flatMap(r => r.history[k]);
        const scrolled = k === 'latencies' ? ok.reduce((n, r) => n + r.history.actions.filter(a => a === 'scroll').length, 0) : 0;
        if (timings.length) pages.push([mode, k === 'latencies' ? '读更早' : '补读中间', scrolled, timings.length - scrolled, stat(timings)]);
      }
    }
    console.log('\nstock：原版；empty：空索引；indexed：已有索引。首屏计时在翻页前完成。出现慢提示后继续等待；有异常或无法打开时单列，不对缺样组报加速。');
    if (p95Open.empty && p95Open.indexed) console.log('\n同一候选版，已有索引相对空索引的首屏 P95 加速：'
      + ratio(p95Open.empty, p95Open.indexed) + '。计时从选中会话起算，不含提前生成索引。');
    heading('滚动或按键到更新后的布局', '路径','方向','滚动次数','按钮次数','耗时');
    for (const fields of pages) row(...fields);
    const stuck = base.filter(r => r.history.cursors.join(',') === '49,40,40' && r.history.seen === 19);
    console.log('\n原版有 ' + stuck.length + '/' + base.length + ' 组在第二次翻页后仍停在第 40 轮，耗时包含该次未前进的操作。每轮首次挂载检查非零布局、输入、结论和工具步数；补读还要求请求起始轮进入视口。');
    assert.deepEqual(data.buttons.map(r => r.mode), ['stock','empty','indexed']);
    heading('仅点按钮的独立复查（各 1 次）', '路径','历次最早轮次','补读起点','核对轮数','切走后保留');
    for (const r of data.buttons) {
      const h = r.history;
      assert.ok(h.actions.every(action => action === 'click') && h.retained === 10);
      if (r.mode !== 'stock') assert.ok(h.seen === 58 && h.firstAfterRefresh === 1 && h.closedGap && h.noEarlier);
      row(r.mode, h.cursors.join(' → '), h.gaps.join(' → ') || '—', h.seen, h.retained);
    }
    heading('桌面与核心交叉兼容', '组合', '通过流程数','并发数');
    for (const [k,r] of Object.entries(data.mixed)) {
      assert.ok(r.long && r.enabled && r.concurrency === 4 && r.n === 2 && r.history.length === 8);
      assert.ok(r.history.every(x => x.open > 0 && x.post > 0 && x.progress >= 0 && x.flow > 0));
      row(k === 'newDesktop' ? '新桌面 + 原核心' : '原桌面 + 新核心', r.history.length, r.concurrency);
    }
    assert.equal(data.display.length, 17);
    assert.ok(data.display.every(x => !x.error));
    assert.ok(data.display.some(x => x.theme === 'dark' && x.width === 600 && x.scene === 'auto' && x.draftPreserved));
    assert.deepEqual(data.display.filter(x => x.theme === 'light').map(r => r.scene).sort(),
      ['auto','slowAck','manual','quiet','pending','retry','pendingGit','plain','path','skill','long',
        'sealed','switch','longRead','pollRead','stalled'].sort());
    heading('已完成会话慢响应', '场景','注入时长','提示出现','可读','对账次数','详情 GET','发送');
    for (const scene of ['sealed','longRead','pollRead']) {
      const x = data.display.find(r => r.scene === scene);
      assert.ok(x.rounds === 10 && x.detailCount === 1 && !x.detailAborts && !x.postCount);
      if (scene !== 'sealed') assert.ok(x.noticeMs > 0 && x.noticeMs < x.visibleMs);
      if (scene === 'pollRead') assert.ok(x.polls > 0);
      row(scene, x.delayMs, x.noticeMs?.toFixed(1) ?? '—', x.visibleMs.toFixed(1), x.polls ?? '—', x.detailCount, x.postCount);
    }
    const stalled = data.display.find(r => r.scene === 'stalled');
    assert.ok(stalled.detailAborts === 1 && stalled.detailCount === 2 && !stalled.postCount);
    console.log('\n一直无响应：' + stalled.noticeMs.toFixed(1) + ' ms 提供重试，' + stalled.timeoutMs.toFixed(1)
      + ' ms 中止请求，点击重试后 ' + stalled.restoredMs.toFixed(1) + ' ms 可读。');
    if (data.timeline) {
      const groups = variants.map(v => {
        const datasets = data.timeline[v];
        assert.deepEqual(datasets.map(d => d.n), [12,13]);
        assert.ok(datasets.every(d => d.concurrency === 4 && d.long && d.enabled && !d.evict && d.history.length === d.n * 4));
        const traces = datasets.flatMap(d => d.history.map(h => h.timeline));
        assert.ok(traces.every(t => t && (t.source === 'stream_snapshot' || t.source === 'stream_patch')
          && t.accepted >= t.postStarted && t.frame <= t.visible && t.otherChainOverlap >= 0));
        return traces;
      });
      const fmt = dates => dates.map(t => Math.round(t * 10) / 10);
      heading('四路协作发送：同一消息的时间线', '从点击发送起算', '1.3.4（100 条）', '候选（100 条）');
      for (const [k,name] of [
        ['postStarted','发起 POST'], ['request','核心开始处理 HTTP 请求'], ['locked','锁内查幂等表'],
        ['route','开始生成协作指令'], ['writeDone','输入入箱完成'], ['acked','模拟转发回执落盘'],
        ['chainDone','正式协作链已绑定'], ['indexDone','消息幂等索引已记下'], ['eventDone','输入事件已提交'],
        ['finish','核心结束响应'], ['accepted','桌面解析到 202'], ['output','本轮模拟输出写出'],
        ['frame','桌面接纳匹配流帧'], ['visible','新进度在视口内'],
      ]) row(name,...groups.map(g => stat(g.map(t => t[k]))));
      console.log('\n以上为各里程碑相对于同一次提交的时差；回执、受理和模型输出是并行路径。下表先逐条做差，再取分位数。');
      heading('四路协作发送：耗时分解', '区间', '1.3.4', '候选');
      for (const [start,end,stage] of [
        ['postStarted','request','浏览器发起 POST 到核心处理请求'],
        ['request','locked','请求处理至首次锁内查询（含读请求体）'],
        ['preview','previewDone','异步预览（含等待调度）'],
        ['route','routeDone','同步生成协作指令'], ['write','writeDone','写入收件箱'],
        ['chain','chainDone','同步绑定协作链'], ['index','indexDone','写入幂等索引'],
        ['event','eventDone','写入输入事件'], ['writeDone','eventDone','入箱到输入事件提交'],
        ['output','frame','新进度写出到桌面接纳匹配流帧'],
        ['frame','visible','匹配流帧接纳到进度可见'],
        ['output','visible','新进度写出到视口可见'],
      ]) row(stage,...groups.map(g => g.every(t => t[start] !== undefined) ? stat(fmt(g.map(t => t[end] - t[start]))) : '—'));
      row('异步预览与其他路同步建链重叠', '—', stat(groups[1].map(t => t.otherChainOverlap)));
      console.log('\n两版各 25 批 × 4 路。有插桩，不与主对照合并。计数按各自的消息逐条比较，基于同机毫秒时钟。POST 开始到核心处理包含浏览器、传输和服务器调度，不是纯网络耗时。异步预览与同步建链的重叠区间不可相加。');
      heading('并发时的先后关系', '版本','提交超过 250 ms','回执早于 202','已写出新内容但尚未收到 202','进展先于 202 可见','时钟差上界样本');
      for (const [i,g] of groups.entries()) {
        const earlier = k => g.filter(t => t[k] < t.accepted).length;
        row(variants[i],g.filter(t => t.accepted > 250).length,earlier('acked'),earlier('output'),earlier('visible'),
          Math.max(...data.timeline[variants[i]].map(d => d.maxClockSkew)));
      }
    }
    console.log('\n下表为短会话无协作单路的独立补测，4 组 × 4 对 × 25 次。它不替换[主对照](./TIMINGS.md)中的 100 次。');
  }
  if (data.boot) {
    const failed = data.boot.filter(b => variants.some(v => b[v].error));
    heading('新进程和常驻重连（' + data.boot.length + ' 对，失败 ' + failed.length + '）', '阶段', '1.3.4', '候选', 'P95 加速');
    if (!failed.length) for (const k of ['ready','health','who','sidebar','total','repeat','reconnect']) {
      const [a,b] = variants.map(v => data.boot.map(r => r[v][k]));
      row(k, stat(a), stat(b), ratio(p95(a), p95(b)));
    } else process.exitCode = 1;
  }
  if (data.history) {
    const base = data.history.trials.map(t => t.stock.elapsed);
    heading('21 次尝试 / 58 轮', '路径', '首次', '同实例热读', 'CPU ms', '最长心跳间隔', '首次 P95 加速');
    for (const k of ['stock','raw','creating','preloading','indexed']) {
      if (!data.history.trials[0][k]) continue;
      const times = name => data.history.trials.map(t => t[k][name]);
      row(k, stat(times('elapsed')), stat(times('hot')), stat(times('cpuMs')),
        data.history.trials[0][k].gap === undefined ? '—' : stat(times('gap')), ratio(p95(base),p95(times('elapsed'))));
    }
    console.log('\nstock：原版；raw：直接解析；creating：同步首读空缓存并安排写入；preloading：空缓存交互预读后取会话；indexed：读既有索引。心跳间隔取每轮 8 ms 定时器与首尾边界之间的最长间隔，非用户等待。');
  }
  if (data.maintenance) {
    heading('与启动引用维护同时发起请求', '指标', '每版 N', '原版', '候选', 'P95 加速');
    for (const k of ['postMs', 'healthMs', 'sweepMs']) {
      const [a,b] = variants.map(v => data.maintenance[v].flatMap(r => r.data.map(t => t[k])));
      assert.equal(a.length, 100);
      assert.equal(a.length, b.length);
      row(k, a.length, stat(a), stat(b), ratio(p95(a), p95(b)));
    }
  }
  if (data.flows) {
    const resources = [], details = [], gates = [];
    console.log('\nlong：64 MiB + 协作；cold：同 long、每次清回放；off：同 long、关协作；short：短会话 + 协作；tiny：短会话、关协作。数字为并发数。');
    heading('交互吞吐', '负载', '每版流程数', '原版次/分', '候选次/分', '倍速', '原版全程', '候选全程');
    for (const [group, records] of Object.entries(data.flows)) {
      const pair = variants.map(v => {
        const runs = records[v], points = runs.flatMap(run => run.history);
        assert.equal(runs.length, data.archive ? 16 : 4);
        assert.ok(runs.every(r => r.n === 25 && r.concurrency === Number(group.at(-1)) && r.history.length === r.n * r.concurrency));
        assert.ok(runs.every(r => r.long === /^(cold|long|off)/.test(group)
          && r.enabled === !/^(off|tiny)/.test(group) && r.evict === group.startsWith('cold')));
        assert.ok(points.every(p => Array.isArray(p.longTasks)), 'Long task measurement not supported');
        for (const r of runs) {
          const ids = r.history.map(p => p.i * r.concurrency + p.lane);
          assert.deepEqual(ids, Array.from(ids.keys()));
          const sumDuration = sum(r.history.filter(p => p.lane === 0).map(p => p.batch));
          assert.ok(Math.abs(sumDuration - r.duration) <= r.n * 0.05 + 0.1);
        }
        const values = (key, cond = () => true) => points.filter(cond).map(p => p[key]);
        const tasks = points.flatMap(p => p.longTasks);
        return { values, n: points.length, rate: 60000 * points.length / sum(runs.map(r => r.duration)),
          cpu: sum(runs.map(r => r.cpuMs)) / points.length, memory: Math.max(...runs.map(r => r.peakKiB)) / 1024,
          loop: Math.max(...runs.map(r => r.loopMax)), skew: Math.max(...runs.map(r => r.maxClockSkew)),
          longTasks: tasks.length, maxTask: Math.max(0, ...tasks) };
      });
      const [a,b] = pair;
      assert.equal(a.n, b.n);
      const heavy = /^(cold|long|off)/.test(group);
      const over = (metrics, violates) => metrics.filter(field => violates(p95(a.values(field)), p95(b.values(field)), field)).join(', ') || '—';
      const budgets = { open: 800, bubble: 100, post: 250, progress: 150 };
      gates.push([group, heavy ? b.rate >= a.rate * 3 ? '是' : '否' : '短会话',
        over(Object.keys(budgets), (_, next, k) => next > budgets[k]),
        heavy ? over(['open', 'post', 'progress'], (old, next) => 3 * next > old) : '不适用',
        over([...Object.keys(budgets), 'flow'], (old, next) => 10 * next > 11 * old),
        ['cpu', 'memory'].filter(k => b[k] > a[k] * 1.1).join(', ') || '—']);
      row(group, a.n, a.rate.toFixed(1), b.rate.toFixed(1), ratio(b.rate,a.rate), stat(a.values('flow')),stat(b.values('flow')));
      resources.push([group, a.cpu.toFixed(2), b.cpu.toFixed(2), change(a.cpu,b.cpu), a.memory.toFixed(1), b.memory.toFixed(1),
        change(a.memory,b.memory), a.loop + '→' + b.loop, a.longTasks + '→' + b.longTasks, a.maxTask + '→' + b.maxTask, Math.max(a.skew,b.skew)]);
      for (const [name, condition] of [['全部', () => true], ...(group.startsWith('cold') ? [] :
        [['首次', x => !x.i], ['后续', x => !!x.i]])]) {
        for (const field of ['open','bubble','post','relay','progress','flow']) {
          const [before,after] = pair.map(r => r.values(field, condition));
          details.push([group, name, field, before.length, stat(before), stat(after), ratio(p95(before), p95(after))]);
        }
      }
    }
    heading('交互门槛逐组核对', '组', '吞吐 ≥3 倍', 'P95 超绝对预算', '重负载 P95 未到 3 倍速', 'P95 比原版增加 >10%', '资源增加 >10%');
    for (const values of gates) row(...values);
    console.log('\n— 表示该列无超标项。打开 / 提交 / 有效输出分别限 800 / 250 / 150 ms，并与基线的 1/3 比较。本地气泡单列 100 ms；短会话逐段和全程检查 10% 退化线。relay 是注入的等待，单列但不用于评判客户端。');
    heading('资源（仅基准进程）及 Chromium 长任务', '组', '原 CPU/次', '候选 CPU/次', 'CPU 变化', '原峰值 MiB', '候选峰值 MiB',
      '峰值变化', '事件循环最大延迟', '长任务数', '最长任务', '时钟差上界样本');
    for (const values of resources) row(...values);
    console.log('\nopen：点击到可读；bubble：提交到气泡；post：提交到 202；relay：观察到入箱到模拟输出；progress：输出到可见；flow：点击到 202 与进度均完成。首次指每批第一轮；后续为余下各轮。');
    heading('分段耗时', '组', '缓存', '指标', 'N', '1.3.4', '候选', 'P95 加速');
    for (const values of details) row(...values);
  }
  if (data.dense) {
    heading('121 条侧栏摘要，1,327 步，14,798 个日志元素', '指标', '每版 N', '原版', '候选', 'P95 加速');
    const records = variants.map(v => data.dense[v].flat());
    for (const rows of records) assert.ok(rows.length === 100 && rows.every(r => r.items === 121 && r.dom === 14798
      && r.bytes === 6553172 && r.postCount === 1 && !r.error));
    for (const k of ['firstLayoutMs', 'bubbleMs', 'postStartMs']) {
      const [a, b] = records.map(rows => rows.map(r => Number(r[k].toFixed(1))));
      row(k, a.length, stat(a), stat(b), ratio(p95(a), p95(b)));
    }
    console.log('\nfirstLayoutMs：从注入首帧到 10 轮可读布局。bubbleMs：同步提交到气泡布局。postStartMs：提交到发起 POST。此处没有计入后端。');
  }
  if (data.soak) {
    const runs = data.soak;
    const mib = bytes => (bytes / 1048576).toFixed(1);
    assert.ok(runs.long && runs.enabled && !runs.evict && runs.history.length === 800);
    heading('候选独立长跑（每 10 批收集一次，四路共 800 条）', '批次', '关闭后订阅数', '尝试数', '回放估算 KiB', '堆 MiB', 'RSS MiB', '近 40 条流程 P95');
    for (const [i, r] of runs.residency.entries()) {
      assert.ok(r.step === (i + 1) * 10 && r.subscriptions === 0 && r.replay.entries <= 4);
      const sample = runs.history.filter(p => p.i < r.step && p.i >= r.step - 10);
      assert.equal(sample.length, 40);
      row(r.step, r.subscriptions, r.replay.entries, (r.replay.bytes / 1024).toFixed(1), mib(r.heapUsed), mib(r.rss), p95(sample.map(s => s.flow)));
    }
    console.log('\n每次采样先关闭流、等待服务端释放订阅，并显式回收基准进程的 JS 垃圾；这些样本不计入吞吐对照。');
  }
  if (data.recovery) {
    heading('静默连接恢复', '场景','次数','提交到进度可读');
    for (const [name, cases] of Object.entries(data.recovery)) {
      assert.ok(cases.every(r => r.postCount === 1 && r.bubbles === 1 && r.detailCount === 1 && r.draftPreserved &&
        r.patched && r.lateGetIgnored && r.oldStreamAborted && r.state === 'running'), 'Recovery check failed');
      row(name, cases.length, stat(cases.map(r => Number(r.recoveredMs.toFixed(1)))));
    }
    const readings = Object.values(data.recovery).flat().map(r => r.recoveredMs);
    console.log('\n超过 2,000 ms：' + readings.filter(ms => ms > 2000).length + '；最长 ' + Math.max(...readings).toFixed(1) + ' ms。');
  }
  if (data.failures?.length) {
    console.error('Failures retained: ' + JSON.stringify(data.failures));
    process.exitCode = 1;
  }
}
