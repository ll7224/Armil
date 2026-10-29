/**
 * 界面通用工具：HTML 转义、时间显示、短编号。
 * 界面用模板字符串拼 HTML，所有来自核心的文本（任务标题、方案正文、Issue 内容）都必须先经 esc 转义。
 */

/** 转义后再插入 HTML */
export function esc(text: unknown): string {
  return String(text ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** 工作项的短编号：取 UUID 前 6 位，像进程单上的呼号，便于口头指代 */
export function callsign(id: string): string {
  return id.slice(0, 6).toUpperCase();
}

/** 时刻：今天只显示时:分，其余显示月-日 时:分 */
export function clock(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const hm = at.toTimeString().slice(0, 5);
  return at.toDateString() === now.toDateString() ? hm : `${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${hm}`;
}

/** 距今多久：用于「等了多久」 */
export function since(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.round(hours / 24)} 天`;
}

/** 金额：美元，两位小数 */
export function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** token 数量：按千 / 百万缩写，如 12.3K、4.56M */
export function tokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

/** 长文本是否需要折叠 */
export function isLong(text: string, lines = 6): boolean {
  return text.length > 280 || text.split('\n').length > lines;
}
