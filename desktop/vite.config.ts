import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const desktopDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(desktopDir, '..');

function readDesktopVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch { /* ignore */ }
  return '1.0.0';
}

function readExpectedSchemaVersion(): number {
  try {
    const src = readFileSync(join(repoRoot, 'src', 'task-center', 'db.ts'), 'utf8');
    let maxVersion = 0;
    for (const match of src.matchAll(/\bversion:\s*(\d+)\b/g)) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > maxVersion) maxVersion = n;
    }
    if (maxVersion > 0) return maxVersion;
  } catch { /* ignore */ }
  return 65;
}

function readGitCommitShort(): string {
  try {
    const dotGit = join(repoRoot, '.git');
    const st = statSync(dotGit);
    let gitDir = dotGit;
    let commonDir = dotGit;
    if (st.isFile()) {
      const content = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (!match) return '';
      const rawDir = match[1].trim();
      gitDir = isAbsolute(rawDir) ? rawDir : resolve(repoRoot, rawDir);
      commonDir = gitDir;
      try {
        const commondirText = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
        if (commondirText) {
          commonDir = isAbsolute(commondirText) ? commondirText : resolve(gitDir, commondirText);
        }
      } catch { /* ignore */ }
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7).toLowerCase();
    const refMatch = /^ref:\s*(.+)$/i.exec(head);
    if (!refMatch) return '';
    const refName = refMatch[1].trim();
    for (const base of [gitDir, commonDir]) {
      try {
        const val = readFileSync(join(base, refName), 'utf8').trim();
        if (/^[0-9a-f]{7,40}$/i.test(val)) return val.slice(0, 7).toLowerCase();
      } catch { /* try next */ }
    }
    const packed = readFileSync(join(commonDir, 'packed-refs'), 'utf8');
    for (const line of packed.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
      const space = trimmed.indexOf(' ');
      if (space > 0 && trimmed.slice(space + 1).trim() === refName) {
        const hash = trimmed.slice(0, space).trim();
        if (/^[0-9a-f]{7,40}$/i.test(hash)) return hash.slice(0, 7).toLowerCase();
      }
    }
  } catch { /* ignore */ }
  return '';
}

// Tauri 开发模式固定使用 1420 端口（与 tauri.conf.json 的 devUrl、核心默认 CORS 白名单一致）
export default defineConfig({
  clearScreen: false,
  define: {
    __ARMIL_DESKTOP_VERSION__: JSON.stringify(readDesktopVersion()),
    __ARMIL_EXPECTED_SCHEMA_VERSION__: JSON.stringify(readExpectedSchemaVersion()),
    __ARMIL_BUILD_COMMIT__: JSON.stringify(readGitCommitShort()),
  },
  server: {
    port: 1420,
    strictPort: true,
    fs: {
      allow: [desktopDir, resolve(repoRoot, 'src/task-center/steward/attention-key.ts')],
      deny: ['.env', '.env.*', 'config', 'data', '*.db', '*.db-*'],
    },
  },
  build: { target: 'safari16', outDir: 'dist', emptyOutDir: true },
});
