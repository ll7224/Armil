/**
 * 飞书消息解析模块
 *
 * 负责解析飞书推送的原始消息数据：
 * 1. 提取结构化的 @提及（Mention）信息；
 * 2. 将消息正文中的占位符（如 @_user_1）还原为真实显示名；
 * 3. 从各类消息（图片、文件、富文本）中提取文件/图片资源的 key 与文件名。
 */

/**
 * 结构化的用户/机器人提及信息
 */
export interface Mention {
  /** 飞书在消息正文里使用的占位符，例如 "@_user_1" */
  key: string;
  /** 被提及者的显示名称，例如 "MyBot" 或 "张三" */
  name: string;
  /** 被提及者的 open_id，例如 "ou_xxx" */
  openId: string;
}

/**
 * 从飞书事件的 mentions 原始数组中提取结构化提及信息
 *
 * @param raw 飞书消息事件原始数据中的 mentions 数组
 * @returns 格式化后的 Mention 数组
 */
export function parseMentions(raw: any[] | undefined): Mention[] {
  if (!raw?.length) return [];
  return raw.map((item) => ({
    key: item.key,
    name: item.name ?? "",
    openId: item.id?.open_id ?? "",
  }));
}

/**
 * 将正文中的占位符（如 @_user_1）替换成可读的 @显示名
 *
 * @param text 包含占位符的原始消息文本
 * @param mentions 结构化提及信息列表
 * @returns 替换完成后的可读文本
 */
export function resolveMentions(text: string, mentions: Mention[]): string {
  let resolved = text;
  for (const mention of mentions) {
    resolved = resolved.replaceAll(mention.key, `@${mention.name}`);
  }
  return resolved.trim();
}

/**
 * 从消息内容（JSON 字符串）中提取需要下载的资源 key（image_key / file_key）
 *
 * 支持处理：
 * - 'image' 纯图片消息：提取 image_key
 * - 'file' 文件消息：提取 file_key 及 file_name
 * - 'post' 富文本消息：遍历段落内容，提取内嵌的图片 img 标签
 *
 * @param messageType 飞书消息类型（'image' | 'file' | 'post' | ...）
 * @param content 飞书消息内容的 JSON 字符串
 * @returns 提取到的资源列表
 */
export function extractResourceKeys(
  messageType: string,
  content: string,
): {
  type: "image" | "file";
  key: string;
  fileName?: string;
}[] {
  const parsed = JSON.parse(content);
  const resources: {
    type: "image" | "file";
    key: string;
    fileName?: string;
  }[] = [];

  // 1. 纯图片消息
  if (messageType === "image" && parsed.image_key) {
    resources.push({
      type: "image",
      key: parsed.image_key,
    });
  }

  // 2. 文件消息
  if (messageType === "file" && parsed.file_key) {
    resources.push({
      type: "file",
      key: parsed.file_key,
      fileName: parsed.file_name,
    });
  }

  // 3. post（富文本）消息：可能内嵌多张图片，需扁平化遍历所有元素
  if (messageType === "post") {
    const paragraphs: any[][] = parsed.content ?? [];
    for (const el of paragraphs.flat()) {
      if (el.tag === "img" && el.image_key) {
        resources.push({ type: "image", key: el.image_key });
      }
    }
  }

  return resources;
}