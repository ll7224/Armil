/**
 * 本地产品文档存在性与完整性校验模块 (Product Spec Document Checker)
 *
 * 功能：
 * 当 deliveryMode=local 时，校验工作区内的 specPath 文件与 ticketsPath 目录是否存在且包含有效的 Markdown 任务拆解文件。
 */
import { readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { LocalProductSpecRequest } from '../core/product-spec.js';

/**
 * 校验本地产品说明书与 Tickets 文件是否已真实写入工作区
 */
export async function assertProductSpecDocuments(
  workspaceDir: string,
  request: LocalProductSpecRequest,
): Promise<void> {
  const missing: string[] = [];

  try {
    const info = await stat(resolve(workspaceDir, request.specPath));
    if (!info.isFile()) missing.push(`Spec: ${request.specPath}`);
  } catch {
    missing.push(`Spec: ${request.specPath}`);
  }

  try {
    const ticketsDir = resolve(workspaceDir, request.ticketsPath);
    const info = await stat(ticketsDir);
    const entries = info.isDirectory()
      ? await readdir(ticketsDir, { withFileTypes: true })
      : [];
    const hasTicket = entries.some(
      (entry) => entry.isFile() && entry.name.endsWith(".md"),
    );
    if (!info.isDirectory() || !hasTicket) {
      missing.push(`Tickets: ${request.ticketsPath}`);
    }
  } catch {
    missing.push(`Tickets: ${request.ticketsPath}`);
  }

  if (missing.length) {
    throw new Error(
      [
        "产品方案尚未完整写入工作区，不能展示。",
        ...missing.map((item) => `- ${item}`),
      ].join("\n"),
    );
  }
}
