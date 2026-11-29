/**
 * 生成偃师打包的字体（`pnpm desktop:fonts`）。
 *
 * 偃师的 CSP 仅放行 `'self'`，字体必须本地打包进应用（设计规范见 desktop/DESIGN.md）：
 * - Geist（OFL）：全局 UI 字体，latin 子集，400 / 500 / 600 / 700 四档；
 * - Geist Mono（OFL）：等宽代码与路径字体，latin 子集，400 / 500 两档。
 *
 * 字体文件由 Google Fonts 的 css2 接口下载到 desktop/src/fonts/，并同步保存两份官方 OFL 许可证。
 */
import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const OUT = join(import.meta.dirname, '..', 'desktop', 'src', 'fonts');
/** 用桌面版 Chrome 的 UA，css2 才会返回 woff2 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const LEGACY_FILES = [
  'barlow-semi-condensed-500.woff2',
  'barlow-semi-condensed-600.woff2',
  'barlow-semi-condensed-700.woff2',
  'noto-serif-sc-600.woff2',
  'noto-serif-sc-700.woff2',
  'OFL-BarlowSemiCondensed.txt',
  'OFL-NotoSerifSC.txt',
  'serif-text.txt',
];

const LICENSES: Record<string, string> = {
  'OFL-Geist.txt': 'https://raw.githubusercontent.com/google/fonts/main/ofl/geist/OFL.txt',
  'OFL-GeistMono.txt': 'https://raw.githubusercontent.com/google/fonts/main/ofl/geistmono/OFL.txt',
};

const HAS_PROXY = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);

async function fetchBuffer(url: string): Promise<Buffer> {
  if (HAS_PROXY && process.env.NODE_USE_ENV_PROXY !== '1') {
    const { stdout } = await execFileAsync('curl', ['-fsSL', '--max-time', '30', '-A', UA, url], {
      encoding: 'buffer',
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * 取 css2 返回的字体文件地址。
 * @param block 有多个 unicode-range 分块时取哪一块（注释名，如 latin）
 */
async function fontUrl(query: string, block?: string): Promise<string> {
  const css = (await fetchBuffer(`https://fonts.googleapis.com/css2?${query}&display=swap`)).toString('utf8');
  const faces = css.split('@font-face').slice(1);
  const face = block ? css.split(`/* ${block} */`)[1]?.split('@font-face')[1] : faces[0];
  const url = face && /url\((https:[^)]+)\)/.exec(face)?.[1];
  if (!url) throw new Error(`css2 没有返回字体：${query}`);
  return url;
}

async function download(url: string, file: string): Promise<number> {
  const bytes = await fetchBuffer(url);
  await writeFile(join(OUT, file), bytes);
  return bytes.length;
}

async function main(): Promise<void> {
  await mkdir(OUT, { recursive: true });
  for (const legacy of LEGACY_FILES) {
    await rm(join(OUT, legacy), { force: true });
  }
  const files: Array<[string, Promise<string>]> = [
    ...[400, 500, 600, 700].map(weight => [`geist-${weight}.woff2`, fontUrl(`family=Geist:wght@${weight}`, 'latin')] as [string, Promise<string>]),
    ...[400, 500].map(weight => [`geist-mono-${weight}.woff2`, fontUrl(`family=Geist+Mono:wght@${weight}`, 'latin')] as [string, Promise<string>]),
  ];
  for (const [file, url] of files) console.log(`${file}  ${await download(await url, file)} 字节`);
  for (const [file, url] of Object.entries(LICENSES)) console.log(`${file}  ${await download(url, file)} 字节`);
}

await main();
