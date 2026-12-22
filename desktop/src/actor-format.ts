/**
 * 移动端 / 远端 Mac 操作者展示名格式化工具。
 */

/** 将 `mobile:<deviceId>` 或 `desktop:<deviceId>` 映射为设备名（「来自 iPhone 16 Pro」/「来自 公司 Mac」），找不到时回退短 ID。 */
export function formatMobileActor(actor: string, deviceNames?: ReadonlyMap<string, string>): string {
  const prefix = actor.startsWith('mobile:')
    ? 'mobile:'
    : actor.startsWith('desktop:')
      ? 'desktop:'
      : null;
  if (!prefix) return actor;
  const deviceId = actor.slice(prefix.length);
  const name = deviceNames?.get(actor) ?? deviceNames?.get(deviceId);
  if (name) return `来自 ${name}`;
  const shortId = deviceId.length > 12 ? `${deviceId.slice(0, 12)}…` : deviceId;
  return `${prefix}${shortId}`;
}
