#!/usr/bin/env node
/**
 * 将 Armil Core 编译产物、可移植本机 Node 运行时与最小生产依赖打包进
 * `desktop/src-tauri/resources/core/`（零符号链接，供 Tauri bundle.resources 内嵌，CR-05）。
 *
 * 硬门禁（P2-01）：
 * - 以实际复制进包的 `bin/node` 探明版本、平台与架构，驱动 `node-pty` 裁剪与 `manifest.json`；
 * - 任何必需生产依赖（`dependencies`）或当前平台 `pty.node` / `spawn-helper` 缺失时立即失败。
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..');
const outRoot = resolve(repoRoot, 'desktop', 'src-tauri', 'resources', 'core');

const SKIP_DIR_NAMES = new Set(['.github', '.vscode']);

function shouldCopyPackageFile(srcPath, pkgName, targetPrebuild) {
  const base = srcPath.split('/').pop() ?? '';
  if (base === '.DS_Store') return false;
  let st;
  try {
    st = statSync(srcPath);
  } catch {
    return false;
  }
  if (st.isDirectory()) {
    if (SKIP_DIR_NAMES.has(base)) return false;
    // node-pty 只保留目标打包平台/架构 prebuilds，裁掉 Linux / Windows / 异构二进制
    if (pkgName === 'node-pty' && srcPath.includes('/prebuilds/')) {
      const match = /\/prebuilds\/([^/]+)$/.exec(srcPath);
      if (match && match[1] !== targetPrebuild) return false;
    }
    return true;
  }
  if (
    base.endsWith('.map')
    || base.endsWith('.d.ts')
    || base.endsWith('.d.cts')
    || base.endsWith('.d.mts')
    || base.endsWith('.tsbuildinfo')
  ) {
    return false;
  }
  return true;
}

function copyFilteredPackage(srcDir, dstDir, pkgName, targetPrebuild) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (!shouldCopyPackageFile(src, pkgName, targetPrebuild)) continue;
    if (entry.isDirectory()) {
      copyFilteredPackage(src, dst, pkgName, targetPrebuild);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const resolved = realpathSync(src);
      const st = statSync(resolved);
      if (st.isDirectory()) {
        copyFilteredPackage(resolved, dst, pkgName, targetPrebuild);
      } else {
        copyFileSync(resolved, dst);
        chmodSync(dst, st.mode & 0o777);
      }
    }
  }
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function siblingNodeModulesOf(realPkgDir, pkgName) {
  return resolve(realPkgDir, pkgName.startsWith('@') ? '../..' : '..');
}

function findPackageDir(depName, searchDirs) {
  for (const dir of searchDirs) {
    const candidate = join(dir, depName);
    if (existsSync(candidate)) {
      return realpathSync(candidate);
    }
  }
  return null;
}

/**
 * 构建零符号链接的纯生产依赖树（fail-closed：必需依赖缺失立即抛错，仅 optionalDependencies 允许缺失）。
 */
function stageProductionNodeModules(rootPkg, dstNodeModules, targetPrebuild) {
  mkdirSync(dstNodeModules, { recursive: true });
  const rootNodeModules = join(repoRoot, 'node_modules');
  const hoisted = new Map(); // pkgName -> { version, realDir }
  let copiedCount = 0;

  function installDep(depName, parentSearchDirs, parentDstNodeModules, activeStack, required, parentLabel) {
    const realDir = findPackageDir(depName, [...parentSearchDirs, rootNodeModules]);
    if (!realDir) {
      if (required) {
        throw new Error(`找不到必需生产依赖 ${depName}（由 ${parentLabel} 声明）`);
      }
      return;
    }
    const pkgJsonPath = join(realDir, 'package.json');
    if (!existsSync(pkgJsonPath)) {
      if (required) {
        throw new Error(`生产依赖 ${depName} 缺少 package.json：${realDir}`);
      }
      return;
    }
    const pkgMeta = readJson(pkgJsonPath);
    const version = String(pkgMeta.version ?? '0.0.0');
    const visitKey = `${depName}@${version}:${realDir}`;
    if (activeStack.has(visitKey)) return;

    const existingHoisted = hoisted.get(depName);
    let targetDir;
    let alreadyInstalled = false;

    if (!existingHoisted) {
      targetDir = join(dstNodeModules, depName);
      hoisted.set(depName, { version, realDir });
    } else if (existingHoisted.version === version) {
      alreadyInstalled = true;
      targetDir = join(dstNodeModules, depName);
    } else {
      targetDir = join(parentDstNodeModules, depName);
      if (existsSync(join(targetDir, 'package.json'))) {
        alreadyInstalled = true;
      }
    }

    if (!alreadyInstalled) {
      copyFilteredPackage(realDir, targetDir, depName, targetPrebuild);
      copiedCount++;
    } else {
      return;
    }

    const nextStack = new Set(activeStack);
    nextStack.add(visitKey);
    const nextSearch = [siblingNodeModulesOf(realDir, depName), ...parentSearchDirs];
    const nextParentNm = join(targetDir, 'node_modules');
    const reqDeps = Object.keys(pkgMeta.dependencies ?? {});
    const optDeps = new Set(Object.keys(pkgMeta.optionalDependencies ?? {}));
    for (const childName of reqDeps) {
      installDep(childName, nextSearch, nextParentNm, nextStack, !optDeps.has(childName), `${depName}@${version}`);
    }
    for (const childName of optDeps) {
      if (!reqDeps.includes(childName)) {
        installDep(childName, nextSearch, nextParentNm, nextStack, false, `${depName}@${version}`);
      }
    }
  }

  for (const depName of Object.keys(rootPkg.dependencies ?? {})) {
    installDep(depName, [rootNodeModules], dstNodeModules, new Set(), true, 'root package.json');
  }

  // 强制校验目标平台 node-pty 原生扩展与 spawn-helper 均存在且可执行
  const prebuildDir = join(dstNodeModules, 'node-pty', 'prebuilds', targetPrebuild);
  const ptyNode = join(prebuildDir, 'pty.node');
  const spawnHelper = join(prebuildDir, 'spawn-helper');
  if (!existsSync(ptyNode)) {
    throw new Error(`内嵌依赖缺少 node-pty 原生扩展：${ptyNode}`);
  }
  if (targetPrebuild.startsWith('darwin-')) {
    if (!existsSync(spawnHelper)) {
      throw new Error(`内嵌依赖缺少 node-pty spawn-helper：${spawnHelper}`);
    }
    chmodSync(spawnHelper, 0o755);
  }
  return copiedCount;
}

function readExpectedSchemaVersion() {
  const src = readFileSync(join(repoRoot, 'src', 'task-center', 'db.ts'), 'utf8');
  let maxVersion = 0;
  for (const match of src.matchAll(/\bversion:\s*(\d+)\b/g)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > maxVersion) maxVersion = n;
  }
  return maxVersion;
}

function ensureCleanCoreDir() {
  mkdirSync(outRoot, { recursive: true });
  for (const entry of readdirSync(outRoot)) {
    if (entry === '.gitkeep') continue;
    rmSync(join(outRoot, entry), { recursive: true, force: true });
  }
}

function probeBundledNodeMeta(nodeBinPath) {
  const raw = execFileSync(
    nodeBinPath,
    ['-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})'],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } },
  ).trim();
  const meta = JSON.parse(raw);
  if (!meta.version || !meta.platform || !meta.arch) {
    throw new Error(`无法探测内嵌 Node 二进制元信息：${raw}`);
  }
  return meta;
}

function main() {
  const skipTsc = process.argv.includes('--skip-tsc');
  if (!skipTsc) {
    console.log('[bundle-sidecar-core] 编译 Core TypeScript（pnpm build）…');
    execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'inherit' });
  }

  // tsc 不清除已删除模块的旧产物。按 tsconfig 的 src/**/*.ts → dist/**/*.js
  // 映射组装，不把本地增量构建目录里的历史工厂代码带进安装包。
  const modules = readdirSync(join(repoRoot, 'src'), { recursive: true })
    .filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map(name => name.slice(0, -3) + '.js');
  for (const entry of ['task-center/main.js', 'task-center/token-cli.js']) {
    if (!modules.includes(entry)) throw new Error(`找不到核心入口：${entry}`);
  }
  for (const name of modules) {
    if (!existsSync(join(repoRoot, 'dist', name))) throw new Error(`缺少核心编译产物：${name}，请先运行 pnpm build`);
  }

  const rootPkg = readJson(join(repoRoot, 'package.json'));
  const nodeBinSrc = process.env.ARMIL_BUNDLE_NODE_BIN?.trim() || process.execPath;
  if (!existsSync(nodeBinSrc)) {
    throw new Error(`找不到可打包的 Node 运行时：${nodeBinSrc}`);
  }

  console.log(`[bundle-sidecar-core] 清理并组装 ${outRoot}…`);
  ensureCleanCoreDir();

  // 1. 便携 Node.js 运行时，并直接探测该实际二进制的版本/平台/架构（P2-01）
  const binDir = join(outRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const nodeBinDst = join(binDir, 'node');
  copyFileSync(realpathSync(nodeBinSrc), nodeBinDst);
  chmodSync(nodeBinDst, 0o755);

  const nodeMeta = probeBundledNodeMeta(nodeBinDst);
  const targetPrebuild = `${nodeMeta.platform}-${nodeMeta.arch}`;

  // 2. 最小 package.json（供 ESM 解析与 core-runtime.ts 读取 coreVersion）
  const minimalPkg = {
    name: 'armil-core',
    version: rootPkg.version ?? '1.0.0',
    type: 'module',
    private: true,
  };
  writeFileSync(join(outRoot, 'package.json'), `${JSON.stringify(minimalPkg, null, 2)}\n`, 'utf8');

  // 3. 编译后的 dist/
  for (const name of modules) {
    const dst = join(outRoot, 'dist', name);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(repoRoot, 'dist', name), dst);
  }
  if (skipTsc) execFileSync(process.execPath, ['scripts/ops/build-openapi.mjs'], { cwd: repoRoot });
  const asset = 'dist/task-center/openapi.json.gz';
  copyFileSync(join(repoRoot, asset), join(outRoot, asset));

  // 4. 运行时伴生脚本与内置协作技能（保持 ../../ 相对路径一致）
  const cockpitScriptsDst = join(outRoot, 'scripts', 'cockpit');
  mkdirSync(cockpitScriptsDst, { recursive: true });
  for (const [name, mode] of [
    ['agent-os-relay', 0o755],
    ['local-snapshots.cjs', 0o644],
    ['yanshi-collab.cjs', 0o755],
    ['yanshi-collab-mcp.cjs', 0o755],
    ['steward-node-test.cjs', 0o755],
  ]) {
    const src = join(repoRoot, 'scripts', 'cockpit', name);
    if (!existsSync(src)) throw new Error(`缺少必需伴生脚本：${src}`);
    const dst = join(cockpitScriptsDst, name);
    copyFileSync(src, dst);
    chmodSync(dst, mode);
  }

  const bundledSkillsSrc = join(repoRoot, 'agent', 'skills');
  if (existsSync(bundledSkillsSrc)) {
    cpSync(bundledSkillsSrc, join(outRoot, 'agent', 'skills'), {
      recursive: true,
      dereference: true,
    });
  }

  // 5. 纯生产 node_modules（零符号链接、无 devDependencies、强校验必需依赖与 node-pty）
  const pkgCount = stageProductionNodeModules(rootPkg, join(outRoot, 'node_modules'), targetPrebuild);

  // 6. 构建元信息清单（含 Git 短哈希，供 launchd 等直接运行内嵌核心时自动感知 Armil.app 更新）
  let buildCommit;
  try {
    const sha = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(sha)) buildCommit = sha.slice(0, 7);
  } catch { /* ignore when built outside git */ }
  const manifest = {
    version: minimalPkg.version,
    ...(buildCommit ? { buildCommit } : {}),
    schemaVersion: readExpectedSchemaVersion(),
    nodeVersion: nodeMeta.version,
    platform: nodeMeta.platform,
    arch: nodeMeta.arch,
    prodPackages: pkgCount,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(join(outRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log(
    `[bundle-sidecar-core] 完成：v${manifest.version} · schema ${manifest.schemaVersion} · Node ${manifest.nodeVersion} (${manifest.arch}) · ${pkgCount} 个生产包`,
  );
}

main();
