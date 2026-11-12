/**
 * 生成偃师打包的字体（`pnpm desktop:fonts`）。
 *
 * 偃师的 CSP 不放行外部字体源，字体必须打包进应用（设计见 docs/superpowers/specs/2026-11-12-lobby-design.md 第 10 节）：
 * - Barlow Semi Condensed（OFL）：数字、编号、时刻，只取 latin 子集，500 / 600 / 700 三档；
 * - Noto Serif SC（OFL）：品牌字、章节名与阶段名，只取 `SERIF_TEXT` 里用到的字，600 / 700 两档。
 *
 * 子集由 Google Fonts 的 css2 接口按 `text=` 生成，下载到 desktop/src/fonts/，同时写入用到的字（serif-text.txt，
 * 测试据此核对子集覆盖了界面上的衬线文字）与两份字体的许可证。改了 SERIF_TEXT 后重新运行本脚本并提交产物。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SERIF_TEXT } from '../desktop/src/lobby.ts';

const OUT = join(import.meta.dirname, '..', 'desktop', 'src', 'fonts');
/** 用桌面版 Chrome 的 UA，css2 才会返回 woff2 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const LICENSES = {
  'OFL-BarlowSemiCondensed.txt': 'https://raw.githubusercontent.com/google/fonts/main/ofl/barlowsemicondensed/OFL.txt',
  'OFL-NotoSerifSC.txt': 'https://raw.githubusercontent.com/google/fonts/main/ofl/notoserifsc/OFL.txt',
};

async function fetchOk(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, headers: { 'user-agent': UA, ...init?.headers } });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res;
}

/**
 * 取 css2 返回的字体文件地址。
 * @param block 有多个 unicode-range 分块时取哪一块（注释名，如 latin）；按 text= 取子集时只有一块
 */
async function fontUrl(query: string, block?: string): Promise<string> {
  const css = await (await fetchOk(`https://fonts.googleapis.com/css2?${query}&display=swap`)).text();
  const faces = css.split('@font-face').slice(1);
  const face = block ? css.split(`/* ${block} */`)[1]?.split('@font-face')[1] : faces[0];
  const url = face && /url\((https:[^)]+)\)/.exec(face)?.[1];
  if (!url) throw new Error(`css2 没有返回字体：${query}`);
  return url;
}

async function download(url: string, file: string): Promise<number> {
  const bytes = Buffer.from(await (await fetchOk(url)).arrayBuffer());
  await writeFile(join(OUT, file), bytes);
  return bytes.length;
}

async function main(): Promise<void> {
  await mkdir(OUT, { recursive: true });
  const chars = [...new Set(SERIF_TEXT)].join('');
  const files: Array<[string, Promise<string>]> = [
    ...[500, 600, 700].map(weight => [`barlow-semi-condensed-${weight}.woff2`, fontUrl(`family=Barlow+Semi+Condensed:wght@${weight}`, 'latin')] as [string, Promise<string>]),
    ...[600, 700].map(weight => [`noto-serif-sc-${weight}.woff2`, fontUrl(`family=Noto+Serif+SC:wght@${weight}&text=${encodeURIComponent(chars)}`)] as [string, Promise<string>]),
  ];
  for (const [file, url] of files) console.log(`${file}  ${await download(await url, file)} 字节`);
  for (const [file, url] of Object.entries(LICENSES)) await download(url, file);
  await writeFile(join(OUT, 'serif-text.txt'), `${chars}\n`);
  console.log(`衬线子集 ${chars.length} 个字：${chars}`);
}

await main();
