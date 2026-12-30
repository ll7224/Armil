import { readFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { buildOpenApiDocument } from './api-contract.js';
import { performanceEnabled } from './interactive-performance.js';

export const API_VERSION = '1.0.0';
export const openApiAsset = new URL('./openapi.json.gz', import.meta.url);

export function generateOpenApi() {
  const json = Buffer.from(JSON.stringify(buildOpenApiDocument(API_VERSION)), 'utf8');
  return { json, compressed: gzipSync(json, { level: 6 }) };
}

/** 两种响应来自同一个构建产物，不能让 gzip 与 identity 悄悄使用两版合约。 */
export function readOpenApiAsset(asset: URL) {
  const compressed = readFileSync(asset);
  const json = gunzipSync(compressed, { maxOutputLength: 8 * 1024 * 1024 });
  const spec = JSON.parse(json.toString('utf8'));
  if (spec?.info?.version !== API_VERSION || spec.openapi !== '3.1.0' || !spec.paths?.['/api/v1/health']?.get) {
    throw new Error('OpenAPI version mismatch');
  }
  return { json, compressed };
}

let buffers: ReturnType<typeof generateOpenApi> | undefined;

export function openApiBuffers() {
  if (buffers) return buffers;
  if (performanceEnabled('startup') && import.meta.url.endsWith('.js')) {
    try {
      return buffers = readOpenApiAsset(openApiAsset);
    } catch (error) {
      console.warn('[openapi] ' + ((error as NodeJS.ErrnoException).code === 'ENOENT'
        ? '缺少预生成合约' : '合约文件损坏或版本不匹配') + '，启动时重新生成');
    }
  }
  return buffers = generateOpenApi();
}
