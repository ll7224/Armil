/**
 * 工作空间与目录管理模块 (Workspace & Directory Management)
 *
 * 功能定位：
 * 1. 提供工作目录路径的解析与规范化（支持绝对路径与相对基准路径的转换）；
 * 2. 校验指定工作目录是否存在且为合法文件夹，防止 CLI 在非法路径中启动。
 */

import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

/**
 * 解析并规范化工作目录路径
 *
 * @param input 用户输入或配置的工作目录字符串
 * @param baseDirectory 基准目录（默认为 process.cwd()）
 * @returns 解析后的绝对路径
 * @throws 当输入为空时抛出异常
 */
export function resolveWorkspacePath(
  input: string,
  baseDirectory = process.cwd(),
): string {
  const value = input.trim();
  if (!value) throw new Error("工作目录不能为空");
  return isAbsolute(value) ? resolve(value) : resolve(baseDirectory, value);
}

/**
 * 校验指定路径是否存在且确为目录
 *
 * @param path 待校验的绝对或相对路径
 * @throws 若路径不存在或不是文件夹时抛出异常
 */
export async function ensureWorkspaceDirectory(path: string): Promise<void> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`工作目录不存在: ${path}`);
  }
  if (!info.isDirectory()) throw new Error(`工作目录不是文件夹: ${path}`);
}

