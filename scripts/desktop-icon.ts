/**
 * 生成偃师的应用图标（`pnpm desktop:icon`）。
 *
 * 图标「瞬目」的源文件是 desktop/src-tauri/icons/source/icon.svg，典故、配色与外形写在 SVG 开头的注释里。
 * 深色外观 icon-dark.svg 留给以后用 Icon Composer 做 Liquid Glass 分层，现在的 .icns 只有一种外观。
 *
 * 用桌面包里的 Tauri CLI（`tauri icon` 直接读 SVG）在临时目录生成全套图标，只把仓库保留的七个文件拷回
 * desktop/src-tauri/icons/：`tauri icon` 还会生成 Windows 商店与 Android / iOS 的图标，偃师用不到。
 * 改了 SVG 后重新运行本脚本并提交产物。
 */
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DESKTOP = join(import.meta.dirname, '..', 'desktop');
const ICONS = join(DESKTOP, 'src-tauri', 'icons');
const SOURCE = join(ICONS, 'source', 'icon.svg');
/** 仓库保留的图标：`tauri icon` 默认的桌面图标，tauri.conf.json 的 bundle.icon 从中取用 */
const KEEP = ['32x32.png', '64x64.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.icns', 'icon.ico'];

/**
 * 把 .icns 里的条目按类型排好再写回。`tauri icon` 每次写出的条目顺序不固定（内容相同），
 * 不排序的话每重跑一次 icon.icns 都会变；顺序对 macOS 没有影响。可选的目录条目 `TOC ` 一并去掉。
 */
async function normalizeIcns(path: string): Promise<void> {
  const data = await readFile(path);
  if (data.toString('latin1', 0, 4) !== 'icns') throw new Error(`${path} 不是 icns 文件`);
  const entries: Buffer[] = [];
  for (let pos = 8; pos < data.length; pos += data.readUInt32BE(pos + 4)) {
    const entry = data.subarray(pos, pos + data.readUInt32BE(pos + 4));
    if (entry.toString('latin1', 0, 4) !== 'TOC ') entries.push(entry);
  }
  entries.sort((a, b) => Buffer.compare(a.subarray(0, 4), b.subarray(0, 4)));
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'latin1');
  header.writeUInt32BE(8 + entries.reduce((sum, entry) => sum + entry.length, 0), 4);
  await writeFile(path, Buffer.concat([header, ...entries]));
}

async function main(): Promise<void> {
  const conf = JSON.parse(await readFile(join(DESKTOP, 'src-tauri', 'tauri.conf.json'), 'utf8')) as { bundle: { icon: string[] } };
  const missing = conf.bundle.icon.filter(path => !KEEP.includes(path.replace(/^icons\//, '')));
  if (missing.length) throw new Error(`bundle.icon 用到了本脚本不生成的文件：${missing.join('、')}`);

  const out = await mkdtemp(join(tmpdir(), 'yanshi-icon-'));
  try {
    execFileSync('pnpm', ['exec', 'tauri', 'icon', SOURCE, '--output', out], { cwd: DESKTOP, stdio: 'inherit' });
    for (const file of KEEP) {
      await copyFile(join(out, file), join(ICONS, file));
      if (file.endsWith('.icns')) await normalizeIcns(join(ICONS, file));
      console.log(`${file}  ${(await stat(join(ICONS, file))).size} 字节`);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

await main();
