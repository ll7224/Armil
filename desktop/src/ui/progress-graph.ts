/**
 * 进度图的 SVG（纯函数，返回 HTML）。坐标来自 ../progress.ts 的 buildGraph。
 *
 * 每个任务是一组 <g class="train">：底线是经过的阶段（墨色，已结束的淡灰），上面叠执行中（信号蓝）
 * 与等你处理（红、加粗）的那几段；当前没结束的任务在「现在」右侧写编号、状态与标题。
 * 任务组可以聚焦，回车或点击打开详情；悬停或聚焦一条线时其余淡出（CSS 的 :has 实现）。
 */
import { GRAPH, type GraphModel } from '../progress.js';
import { callsign, esc } from './dom.js';

/** 标签里的标题截断长度（按字数，中文一个字约等于两个拉丁字母宽） */
const TITLE_CHARS = 13;

/** 进度图 */
export function progressGraph(model: GraphModel): string {
  const { plot } = model;
  const labelX = model.nowX + 10;
  const bands = model.lanes.map((lane, i) => `<rect class="band${i % 2 ? ' alt' : ''}" x="0" y="${lane.y0}" width="${model.width}" height="${lane.y1 - lane.y0}"/>
    <line class="hgrid" x1="0" x2="${model.width}" y1="${lane.y1}" y2="${lane.y1}"/>
    <text class="st" x="12" y="${(lane.y0 + lane.y1) / 2 + 5}">${esc(lane.label)}</text>
    ${lane.more ? `<text class="more" x="12" y="${lane.y1 - 6}">还有 ${lane.more} 个</text>` : ''}`).join('');
  const ticks = model.ticks.map(tick => `<line class="vgrid day" x1="${tick.x}" x2="${tick.x}" y1="${GRAPH.top}" y2="${model.height - GRAPH.bottom}"/><text class="tick" x="${tick.x}" y="${GRAPH.top - 9}" text-anchor="middle">${esc(tick.label)}</text>`).join('');
  const gaps = model.gaps.map(gap => {
    const mid = (gap.x0 + gap.x1) / 2;
    const top = GRAPH.top;
    const bottom = model.height - GRAPH.bottom;
    // 断轴记号：上下各一对斜线
    const mark = (y: number) => `<path class="gap-mark" d="M${mid - 5} ${y + 4}l4 -8M${mid + 1} ${y + 4}l4 -8"/>`;
    return `<rect class="gap" x="${gap.x0}" y="${top}" width="${gap.x1 - gap.x0}" height="${bottom - top}"/>${mark(top)}${mark(bottom)}<text class="gap-label" x="${mid}" y="${top - 9}" text-anchor="middle">无变化</text>`;
  }).join('');
  const relations = model.relations.map(relation => `<path class="relay" d="${relation.d}"><title>${relation.kind === 'depends_on' ? '前置依赖' : '资料关联'}</title></path>`).join('');
  const trains = model.trains.map(train => {
    const id = train.item.id;
    const active = train.tone !== 'done';
    const title = train.item.title.length > TITLE_CHARS ? `${train.item.title.slice(0, TITLE_CHARS)}…` : train.item.title;
    // 宽屏一行写编号、状态、标题；窄屏（CSS 切换）在前面加阶段名，标题换到第二行
    const label = active
      ? `<text class="label label-wide" x="${labelX}" y="${train.end.y + 4}"><tspan class="cs">${esc(callsign(id))}</tspan><tspan class="state" dx="8">${esc(train.text)}</tspan><tspan class="t" dx="8">${esc(title)}</tspan></text>`
        + `<text class="label label-narrow" x="${labelX}" y="${train.end.y - 2}"><tspan class="cs">${esc(train.stage)} · ${esc(callsign(id))}</tspan><tspan class="state" dx="6">${esc(train.text)}</tspan><tspan class="t" x="${labelX}" dy="11">${esc(title)}</tspan></text>`
      : `<text class="label done-label" x="${train.end.x + 4}" y="${train.end.y + 13}">${esc(callsign(id))}</text>`;
    const cross = train.stopped ? `<path class="cross" d="M${train.end.x - 4} ${train.end.y - 4}l8 8M${train.end.x + 4} ${train.end.y - 4}l-8 8"/>` : '';
    const lead = train.item.incomplete ? `<path class="lead" d="M${Math.max(plot.x0, train.start.x - 18)} ${train.start.y}H${train.start.x}"/>` : '';
    const sig = active ? `<circle class="sig" cx="${train.end.x}" cy="${train.end.y}" r="3.5"/>` : '';
    return `<g class="train tone-${train.tone}" data-task="${esc(id)}" tabindex="0" role="button" aria-label="${esc(`${callsign(id)} ${train.item.title}：${train.text}`)}">
      <path class="hit" d="${train.d}"/>${lead}<path class="line" d="${train.d}"/>${train.depart ? `<path class="depart" pathLength="100" d="${train.depart}"/>` : ''}${train.marks.map(mark => `<path class="mark-${mark.tone}" d="${mark.d}"/>`).join('')}${sig}${cross}${label}
    </g>`;
  }).join('');
  const now = `<line class="now" x1="${model.nowX}" x2="${model.nowX}" y1="${GRAPH.top - 4}" y2="${model.height - GRAPH.bottom}"/><text class="now-label" x="${model.nowX}" y="${GRAPH.top - 9}" text-anchor="middle">现在</text>`;
  return `<div class="graph-wrap" data-graph-scroll><svg class="graph" viewBox="0 0 ${model.width} ${model.height}" aria-label="进度图：竖轴是阶段，横轴是时间">
    ${bands}<line class="hgrid" x1="0" x2="${model.width}" y1="${GRAPH.top}" y2="${GRAPH.top}"/><line class="vgrid" x1="${plot.x0}" x2="${plot.x0}" y1="${GRAPH.top}" y2="${model.height - GRAPH.bottom}"/>
    ${ticks}${gaps}${relations}${now}${trains}
  </svg></div>
  <div class="graph-foot">
    <span><i class="key run"></i>进行中</span><span><i class="key stop"></i>等你处理</span><span><i class="key"></i>经过的阶段（竖线为很快通过）</span><span><i class="key done"></i>已结束</span>
    ${model.relations.length ? '<span><i class="key relay"></i>任务关系</span>' : ''}${model.gaps.length ? '<span>灰色竖条：所有任务都没有变化的时段，已压窄</span>' : ''}
    ${model.incomplete ? '<span>点线开头：较早的记录已清理，之前的时刻不完整</span>' : ''}
  </div>`;
}
