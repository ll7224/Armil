#!/usr/bin/env tsx
/**
 * Armil 版本发布与自更新清单工具（参考 Magpie release + signed SHA256SUMS 模型）：
 *
 * 子命令：
 * 1. `pnpm release <patch|minor|major|X.Y.Z> [--push] [--dry-run] [--allow-dirty] [--notes "..."]`
 *    同步更新根 `package.json`、`desktop/package.json`、`desktop/src-tauri/tauri.conf.json`、
 *    `desktop/src-tauri/Cargo.toml`（及 `Cargo.lock` 根包版本），生成发布提交与 `vX.Y.Z` 标签，
 *    加 `--push` 时直接推送到远端触发 `.github/workflows/release.yml` 云端构建并发布 GitHub Release。
 *
 * 2. `tsx scripts/ops/release.ts manifest --version <X.Y.Z> --repo <owner/repo> --out-dir <dir> [--dmg <path>] [--zip <path>] [--notes <text>]`
 *    为构建产物生成 `SHA256SUMS`、（可选 Ed25519 签名的）`SHA256SUMS.sig` 与 `latest.json`。
 *
 * 3. `tsx scripts/ops/release.ts keygen`
 *    生成一对用于发布签名的 Ed25519 密钥（私钥配入 GitHub Secret `ARMIL_UPDATE_SIGNING_PRIVATE_KEY`，
 *    公钥填入 `desktop/src-tauri/src/app_updater.rs` 的 `EMBEDDED_SIGNING_PUBKEY_SPKI_B64`）。
 */
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ReleaseAssetEntry {
  url: string;
  size: number;
  sha256: string;
}

export interface ReleaseSignedSums {
  sums: string;
  /** Base64 编码的 Ed25519 64 字节签名，签名消息为 `armil release <version>\n<sums>` */
  sig?: string;
}

export interface ReleaseManifest {
  version: string;
  tag: string;
  pubDate: string;
  notes: string;
  url: string;
  assets: Record<string, ReleaseAssetEntry>;
  signed: ReleaseSignedSums;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemverVersion(raw: string): { major: number; minor: number; patch: number; pre?: string } | null {
  const clean = raw.trim().replace(/^v/, '');
  const m = SEMVER_RE.exec(clean);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    ...(m[4] ? { pre: m[4] } : {}),
  };
}

export function computeNextVersion(current: string, bumpOrExplicit: string): string {
  const cur = parseSemverVersion(current);
  if (!cur) throw new Error(`当前版本号格式非法：${current}`);
  const target = bumpOrExplicit.trim();
  if (target === 'patch') return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
  if (target === 'minor') return `${cur.major}.${cur.minor + 1}.0`;
  if (target === 'major') return `${cur.major + 1}.0.0`;
  const explicit = parseSemverVersion(target);
  if (!explicit) {
    throw new Error(`目标版本参数无效：${bumpOrExplicit}（支持 patch | minor | major | X.Y.Z）`);
  }
  return target.replace(/^v/, '');
}

export function updateCargoTomlVersion(cargoToml: string, nextVersion: string): string {
  const pkgBlockRe = /(\[package\][\s\S]*?\nversion\s*=\s*")([^"]+)(")/;
  if (!pkgBlockRe.test(cargoToml)) {
    throw new Error('无法在 Cargo.toml 的 [package] 段定位 version 字段');
  }
  return cargoToml.replace(pkgBlockRe, `$1${nextVersion}$3`);
}

export function updateCargoLockRootVersion(cargoLock: string, pkgName: string, nextVersion: string): string {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = ")([^"]+)(")`);
  if (!re.test(cargoLock)) return cargoLock;
  return cargoLock.replace(re, `$1${nextVersion}$3`);
}

export function syncRepoVersionFiles(repoRoot: string, nextVersion: string): string[] {
  const modified: string[] = [];

  for (const rel of ['package.json', 'desktop/package.json', 'desktop/src-tauri/tauri.conf.json']) {
    const abs = join(repoRoot, rel);
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
    parsed.version = nextVersion;
    writeFileSync(abs, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    modified.push(rel);
  }

  const cargoTomlRel = 'desktop/src-tauri/Cargo.toml';
  const cargoTomlAbs = join(repoRoot, cargoTomlRel);
  writeFileSync(cargoTomlAbs, updateCargoTomlVersion(readFileSync(cargoTomlAbs, 'utf8'), nextVersion), 'utf8');
  modified.push(cargoTomlRel);

  const cargoLockRel = 'desktop/src-tauri/Cargo.lock';
  const cargoLockAbs = join(repoRoot, cargoLockRel);
  if (existsSync(cargoLockAbs)) {
    const prev = readFileSync(cargoLockAbs, 'utf8');
    const next = updateCargoLockRootVersion(prev, 'agent-os-desktop', nextVersion);
    if (next !== prev) {
      writeFileSync(cargoLockAbs, next, 'utf8');
      modified.push(cargoLockRel);
    }
  }

  return modified;
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

export function buildReleaseSignaturePayload(version: string, sumsText: string): Buffer {
  return Buffer.from(`armil release ${version}\n${sumsText}`, 'utf8');
}

export function signReleaseSumsEd25519(version: string, sumsText: string, pkcs8DerBase64: string): string {
  const keyDer = Buffer.from(pkcs8DerBase64.trim(), 'base64');
  const privKey = createPrivateKey({ key: keyDer, format: 'der', type: 'pkcs8' });
  const payload = buildReleaseSignaturePayload(version, sumsText);
  return sign(null, payload, privKey).toString('base64');
}

export function verifyReleaseSumsEd25519(
  version: string,
  sumsText: string,
  sigBase64: string,
  spkiDerBase64: string,
): boolean {
  const pubDer = Buffer.from(spkiDerBase64.trim(), 'base64');
  const pubKey = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
  const sig = Buffer.from(sigBase64.trim(), 'base64');
  return verify(null, buildReleaseSignaturePayload(version, sumsText), pubKey, sig);
}

export function generateEd25519ReleaseKeypair(): { privateKeyPkcs8Base64: string; publicKeySpkiBase64: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const privDer = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  return {
    privateKeyPkcs8Base64: privDer.toString('base64'),
    publicKeySpkiBase64: pubDer.toString('base64'),
  };
}

export async function generateReleaseArtifacts(options: {
  version: string;
  repo: string;
  files: string[];
  outDir: string;
  notes?: string;
  pubDate?: string;
  signingPrivateKeyBase64?: string;
}): Promise<{ manifestPath: string; sumsPath: string; sigPath?: string; manifest: ReleaseManifest }> {
  const cleanVersion = options.version.trim().replace(/^v/, '');
  if (!parseSemverVersion(cleanVersion)) {
    throw new Error(`非法版本号：${options.version}`);
  }
  const tag = `v${cleanVersion}`;
  const repo = options.repo.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`非法 GitHub 仓库标识：${options.repo}（示例：ll7224/Armil）`);
  }
  if (!options.files.length) {
    throw new Error('至少需要提供一个发布产物文件');
  }

  mkdirSync(options.outDir, { recursive: true });

  const assets: Record<string, ReleaseAssetEntry> = {};
  const sumLines: string[] = [];

  for (const filePath of options.files) {
    const abs = resolve(filePath);
    if (!existsSync(abs)) {
      throw new Error(`发布产物不存在：${abs}`);
    }
    const name = basename(abs);
    const size = statSync(abs).size;
    const sha256 = await sha256File(abs);
    assets[name] = {
      url: `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`,
      size,
      sha256,
    };
    sumLines.push(`${sha256}  ${name}`);
  }

  const sumsText = `${sumLines.join('\n')}\n`;
  const sumsPath = join(options.outDir, 'SHA256SUMS');
  writeFileSync(sumsPath, sumsText, 'utf8');

  let sig: string | undefined;
  let sigPath: string | undefined;
  const privKey = options.signingPrivateKeyBase64?.trim();
  if (privKey) {
    sig = signReleaseSumsEd25519(cleanVersion, sumsText, privKey);
    sigPath = join(options.outDir, 'SHA256SUMS.sig');
    writeFileSync(sigPath, `${sig}\n`, 'utf8');
  }

  const manifest: ReleaseManifest = {
    version: cleanVersion,
    tag,
    pubDate: options.pubDate ?? new Date().toISOString(),
    notes: options.notes?.trim() ?? '',
    url: `https://github.com/${repo}/releases/tag/${tag}`,
    assets,
    signed: {
      sums: sumsText,
      ...(sig ? { sig } : {}),
    },
  };

  const manifestPath = join(options.outDir, 'latest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifestPath, sumsPath, ...(sigPath ? { sigPath } : {}), manifest };
}

function detectGitHubRepoSlug(repoRoot: string): string {
  if (process.env.GITHUB_REPOSITORY?.trim()) {
    return process.env.GITHUB_REPOSITORY.trim();
  }
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote);
    if (m?.[1]) return m[1];
  } catch { /* fallback */ }
  return 'll7224/Armil';
}

export interface PushTargetResolution {
  /** 要推送的远端分支名（保持单一常驻主分支，绝不因发版新建或切换分支） */
  branch: string;
  /** 当前工作区是否处于分离 HEAD（如 Armil Worktree 会话） */
  detachedHead: boolean;
}

export function selectPushTargetFromRefs(input: {
  explicitTargetBranch?: string;
  currentBranch?: string | null;
  originDefaultRef?: string | null;
}): PushTargetResolution {
  const explicit = input.explicitTargetBranch?.trim();
  const current = input.currentBranch?.trim() || '';
  if (explicit) {
    return { branch: explicit.replace(/^refs\/heads\//, '').replace(/^origin\//, ''), detachedHead: !current };
  }
  if (current) {
    return { branch: current, detachedHead: false };
  }
  const originHead = (input.originDefaultRef ?? '')
    .trim()
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^origin\//, '');
  if (originHead) {
    return { branch: originHead, detachedHead: true };
  }
  throw new Error('当前处于分离 HEAD（Worktree）且未能自动识别 origin 默认主分支，请附加 --target-branch <分支名>');
}

function resolvePushTargetBranch(repoRoot: string, explicitTargetBranch?: string): PushTargetResolution {
  let currentBranch = '';
  try {
    currentBranch = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
  } catch {
    currentBranch = '';
  }

  let originDefaultRef = '';
  try {
    originDefaultRef = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
  } catch {
    originDefaultRef = '';
  }

  return selectPushTargetFromRefs({
    explicitTargetBranch,
    currentBranch,
    originDefaultRef,
  });
}

function printUsage(): void {
  console.log(`用法：
  1. 升级版本号并打标签（无需切换或新建版本分支，支持主目录或 Worktree 直接发版）：
     pnpm release <patch|minor|major|X.Y.Z> [--push] [--target-branch <branch>] [--dry-run] [--allow-dirty] [--notes "更新说明"]

  2. 为已构建的 DMG / ZIP 生成 latest.json 与 SHA256SUMS：
     tsx scripts/ops/release.ts manifest --version <X.Y.Z> [--repo ll7224/Armil] --out-dir <dir> --dmg <file> --zip <file>

  3. 生成 Ed25519 发布签名密钥对（可选加固）：
     tsx scripts/ops/release.ts keygen`);
}

async function runCli(argv: string[]): Promise<void> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '..', '..');

  if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
    printUsage();
    return;
  }

  const sub = argv[0]!;
  if (sub === 'keygen') {
    const pair = generateEd25519ReleaseKeypair();
    console.log('# 1) 将以下私钥存入 GitHub Actions Secret: ARMIL_UPDATE_SIGNING_PRIVATE_KEY');
    console.log(`ARMIL_UPDATE_SIGNING_PRIVATE_KEY=${pair.privateKeyPkcs8Base64}`);
    console.log('\n# 2) 将以下公钥填入 desktop/src-tauri/src/app_updater.rs 的 EMBEDDED_SIGNING_PUBKEY_SPKI_B64');
    console.log(`ARMIL_UPDATE_SIGNING_PUBKEY=${pair.publicKeySpkiBase64}`);
    return;
  }

  if (sub === 'manifest') {
    let version = '';
    let repo = detectGitHubRepoSlug(repoRoot);
    let outDir = '';
    let notes = '';
    const files: string[] = [];

    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === '--version' && argv[i + 1]) { version = argv[++i]!; continue; }
      if (arg === '--repo' && argv[i + 1]) { repo = argv[++i]!; continue; }
      if (arg === '--out-dir' && argv[i + 1]) { outDir = argv[++i]!; continue; }
      if (arg === '--notes' && argv[i + 1]) { notes = argv[++i]!; continue; }
      if ((arg === '--dmg' || arg === '--zip' || arg === '--file') && argv[i + 1]) {
        files.push(argv[++i]!);
        continue;
      }
      throw new Error(`未知参数：${arg}`);
    }
    if (!version) {
      const pkg = JSON.parse(readFileSync(join(repoRoot, 'desktop/package.json'), 'utf8')) as { version: string };
      version = pkg.version;
    }
    if (!outDir) throw new Error('manifest 子命令缺少 --out-dir');
    const res = await generateReleaseArtifacts({
      version,
      repo,
      files,
      outDir: resolve(repoRoot, outDir),
      notes,
      signingPrivateKeyBase64: process.env.ARMIL_UPDATE_SIGNING_PRIVATE_KEY,
    });
    console.log(`[release:manifest] 已生成 ${res.manifestPath} 与 ${res.sumsPath}${res.sigPath ? '（含 Ed25519 签名）' : ''}`);
    return;
  }

  // 版本推进 + git tag 子命令
  let doPush = false;
  let dryRun = false;
  let allowDirty = false;
  let notes = '';
  let explicitTargetBranch = '';
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--push') { doPush = true; continue; }
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--allow-dirty') { allowDirty = true; continue; }
    if (arg === '--notes' && argv[i + 1]) { notes = argv[++i]!; continue; }
    if (arg === '--target-branch' && argv[i + 1]) { explicitTargetBranch = argv[++i]!; continue; }
    throw new Error(`未知选项：${arg}`);
  }

  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string };
  const nextVersion = computeNextVersion(rootPkg.version, sub);
  const tag = `v${nextVersion}`;
  const pushTarget = resolvePushTargetBranch(repoRoot, explicitTargetBranch || undefined);

  if (!allowDirty) {
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    if (status) {
      throw new Error(`工作区存在未提交改动，请先提交或加 --allow-dirty：\n${status}`);
    }
  }

  const existingTag = execFileSync('git', ['tag', '-l', tag], { cwd: repoRoot, encoding: 'utf8' }).trim();
  if (existingTag === tag) {
    throw new Error(`Git 标签 ${tag} 已存在`);
  }

  if (dryRun) {
    console.log(
      `[release] dry-run: ${rootPkg.version} -> ${nextVersion} (${tag}) -> origin/${pushTarget.branch}${pushTarget.detachedHead ? ' (from detached HEAD worktree)' : ''}${doPush ? ' + git push' : ''}`,
    );
    return;
  }

  if (doPush) {
    execFileSync('git', ['fetch', 'origin', pushTarget.branch], { cwd: repoRoot, stdio: 'inherit' });
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', `origin/${pushTarget.branch}`, 'HEAD'], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
    } catch {
      throw new Error(
        `远端分支 origin/${pushTarget.branch} 含有本地尚未合并的新提交；为避免非快进冲突，请先执行 git pull --rebase origin ${pushTarget.branch} 后再发版`,
      );
    }
  }

  const modified = syncRepoVersionFiles(repoRoot, nextVersion);
  execFileSync('git', ['add', '--', ...modified], { cwd: repoRoot, stdio: 'inherit' });
  execFileSync('git', ['commit', '-m', `chore(release): ${tag}`], { cwd: repoRoot, stdio: 'inherit' });
  execFileSync('git', ['tag', '-a', tag, '-m', notes ? `Armil ${tag}\n\n${notes}` : `Armil ${tag}`], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  console.log(`[release] 已创建提交与标签 ${tag}（更新文件：${modified.join(', ')}）`);

  if (doPush) {
    execFileSync('git', ['push', 'origin', `HEAD:refs/heads/${pushTarget.branch}`], { cwd: repoRoot, stdio: 'inherit' });
    execFileSync('git', ['push', 'origin', tag], { cwd: repoRoot, stdio: 'inherit' });
    const repoSlug = detectGitHubRepoSlug(repoRoot);
    console.log(
      `[release] 已推送至 origin/${pushTarget.branch} 并发布标签 ${tag}（零切分支），GitHub Actions 自动构建发版中：https://github.com/${repoSlug}/actions`,
    );
  } else {
    console.log(
      `[release] 执行以下命令即可推送并触发 GitHub Release 自动发版：\n  git push origin HEAD:refs/heads/${pushTarget.branch} && git push origin ${tag}`,
    );
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(`[release] 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
