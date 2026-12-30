import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { processStartedAt } from '../process-identity.js';
import type { StewardCheckCase, StewardEvidenceCaseResult, StewardIsolationLevel, StewardRecordedVerdict } from './contract.js';

const DRIVER_PATH = fileURLToPath(new URL('../../../scripts/cockpit/steward-node-test.cjs', import.meta.url));
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 512 * 1024;

let cachedSecurityFlags: { disableSigusr1: boolean; disallowCodegen: boolean } | undefined;
function probeSecurityFlags(): { disableSigusr1: boolean; disallowCodegen: boolean } {
  if (cachedSecurityFlags) return cachedSecurityFlags;
  const check = (flag: string): boolean => {
    try {
      execFileSync(process.execPath, [flag, '-e', ''], { stdio: 'ignore', timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  };
  cachedSecurityFlags = {
    disableSigusr1: check('--disable-sigusr1'),
    disallowCodegen: check('--disallow-code-generation-from-strings'),
  };
  return cachedSecurityFlags;
}

export function redactDiagnosticText(raw: string, maxLen = 400): string {
  const cleaned = raw
    .replace(/(?:sk-[a-zA-Z0-9_-]{12,}|Bearer\s+[a-zA-Z0-9._-]{12,}|x-api-key['":\s=]+[a-zA-Z0-9._-]{8,}|gh[pousr]_[a-zA-Z0-9]{16,})/gi, '[REDACTED]')
    .trim();
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen - 1) + '…';
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try { process.kill(-pid, signal); } catch {
    try { process.kill(pid, signal); } catch { /* already exited */ }
  }
}

export interface NodeTestRunInput {
  cwd: string;
  testFiles: readonly string[];
  lockedFiles?: readonly string[];
  baselineContents?: Readonly<Record<string, string>>;
  requiredCases: readonly StewardCheckCase[];
  isolationLevel: StewardIsolationLevel;
  timeoutMs: number;
  signal: AbortSignal;
  /** 每个文件启动前复查工作区锁定文件完整性，返回发生变化的相对路径列表。 */
  verifyWorkspaceLockedFiles?: () => string[];
  onSpawn?: (pid: number, startedAt: string) => void;
}

export interface NodeTestRunResult {
  verdict: StewardRecordedVerdict;
  effectiveIsolationLevel: StewardIsolationLevel;
  failureKind?: 'assertion_failed' | 'timeout' | 'spawn_failed' | 'aborted' | 'incomplete_cases' | 'check_changed';
  summary: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  todoCount: number;
  expectedFailureCount: number;
  changedFiles?: string[];
  isolationBreaches: string[];
  cases: StewardEvidenceCaseResult[];
  receipt: {
    adapter: 'node_test';
    nodeVersion: string;
    isolationLevel: StewardIsolationLevel;
    runtimeGuardSupported: boolean;
    isolationBreaches: string[];
    files: Array<{
      file: string;
      exitCode: number | null;
      signal: string | null;
      driverDone: boolean;
      summarySuccess: boolean;
      suiteFailures: number;
      driverError?: string;
      timedOut: boolean;
      stdoutExcerpt: string;
      stderrExcerpt: string;
    }>;
    cases: StewardEvidenceCaseResult[];
    missingCases: Array<{ id: string; label: string; file: string; casePath: string[] }>;
  };
}

function sameCasePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function buildAllowlistedEnv(tmpHome: string): Record<string, string> {
  // 严格白名单：不继承核心进程由 main.ts 载入的 .env、NODE_OPTIONS、NODE_TEST_CONTEXT 或 YANSHI_COLLAB_*。
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: tmpHome,
    TMPDIR: tmpHome,
    LANG: process.env.LANG ?? 'C.UTF-8',
    LC_ALL: process.env.LC_ALL ?? 'C.UTF-8',
    TZ: process.env.TZ ?? 'UTC',
  };
}

interface SingleFileRun {
  file: string;
  exitCode: number | null;
  signal: string | null;
  driverDone: boolean;
  summarySuccess: boolean;
  suiteFailures: number;
  suiteSkips: number;
  runtimeGuardSupported: boolean;
  isolationBreaches: string[];
  driverError?: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  cases: StewardEvidenceCaseResult[];
}

function runSingleFile(
  cwd: string,
  relFile: string,
  absFile: string,
  allowedFiles: readonly string[],
  pinnedContents: Readonly<Record<string, string>> | undefined,
  enforceNoCodegen: boolean,
  timeoutMs: number,
  tmpHome: string,
  abortSignal: AbortSignal,
  onSpawn?: (pid: number, startedAt: string) => void,
): Promise<SingleFileRun> {
  return new Promise(resolveRun => {
    if (abortSignal.aborted) {
      resolveRun({
        file: relFile, exitCode: null, signal: null, driverDone: false, summarySuccess: false,
        suiteFailures: 0, suiteSkips: 0, runtimeGuardSupported: false, isolationBreaches: [],
        timedOut: false, aborted: true, stdoutExcerpt: '', stderrExcerpt: '', cases: [],
      });
      return;
    }
    const nonce = randomBytes(24).toString('hex');
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let driverDone = false;
    let summarySuccess = true;
    let suiteFailures = 0;
    let suiteSkips = 0;
    let runtimeGuardSupported = false;
    const isolationBreaches: string[] = [];
    let driverError: string | undefined;
    const cases: StewardEvidenceCaseResult[] = [];
    let stdoutBytes = 0, stderrBytes = 0, frameBytes = 0;
    const stdoutChunks: Buffer[] = [], stderrChunks: Buffer[] = [];
    let frameRemainder = '';
    let lastExitCode: number | null = null;
    let lastSignal: NodeJS.Signals | null = null;

    const flags = probeSecurityFlags();
    const nodeArgs: string[] = [];
    if (flags.disableSigusr1) nodeArgs.push('--disable-sigusr1');
    if (enforceNoCodegen && flags.disallowCodegen) nodeArgs.push('--disallow-code-generation-from-strings');
    nodeArgs.push(DRIVER_PATH);
    let child;
    try {
      child = spawn(process.execPath, nodeArgs, {
        cwd,
        env: buildAllowlistedEnv(tmpHome),
        shell: false,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolveRun({
        file: relFile, exitCode: null, signal: null, driverDone: false, summarySuccess: false,
        suiteFailures: 0, suiteSkips: 0, runtimeGuardSupported: false, isolationBreaches: [],
        timedOut: false, aborted: false,
        spawnError: redactDiagnosticText(error instanceof Error ? error.message : String(error)),
        stdoutExcerpt: '', stderrExcerpt: '', cases: [],
      });
      return;
    }

    if (child.pid) {
      const started = processStartedAt(child.pid) ?? new Date().toISOString();
      onSpawn?.(child.pid, started);
    }

    const pipeFd3 = child.stdio[3] as Readable | null;
    let killTimer: NodeJS.Timeout | undefined;
    let settleGraceTimer: NodeJS.Timeout | undefined;

    const destroyStreams = () => {
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { pipeFd3?.destroy(); } catch { /* ignore */ }
    };

    const parseFrameLine = (line: string) => {
      try {
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (frame.nonce !== nonce) return;
        if (frame.type === 'driver:runtime_guard') {
          runtimeGuardSupported = Boolean(frame.supported);
          return;
        }
        if (frame.type === 'driver:isolation_breach') {
          const reason = redactDiagnosticText(String(frame.reason ?? 'untrusted_load'), 240);
          if (!isolationBreaches.includes(reason)) isolationBreaches.push(reason);
          return;
        }
        if (frame.type === 'driver:done') {
          driverDone = true;
          if (frame.summarySuccess === false) summarySuccess = false;
          return;
        }
        if (frame.type === 'driver:error') {
          driverError = redactDiagnosticText(String(frame.message ?? '驱动执行异常'));
          return;
        }
        if (frame.type === 'test:summary') {
          if (frame.success === false) summarySuccess = false;
          return;
        }
        if (frame.type === 'test:pass' || frame.type === 'test:fail') {
          const isSuiteOrHook = frame.detailsType === 'suite' || frame.detailsType === 'hook_or_suite';
          if (isSuiteOrHook) {
            if (frame.skip) suiteSkips++;
            if (frame.type === 'test:fail' && !frame.todo) {
              suiteFailures++;
              if (typeof frame.error === 'string' && frame.error && !driverError) {
                driverError = redactDiagnosticText(frame.error, 300);
              }
            }
            return;
          }
          const rawPath = Array.isArray(frame.casePath) ? frame.casePath.map(String) : [String(frame.name ?? '')];
          const status: StewardEvidenceCaseResult['status'] = frame.skip
            ? 'skipped'
            : frame.todo
              ? 'todo'
              : frame.expectFailure
                ? 'expected_failure'
                : frame.type === 'test:fail'
                  ? 'failed'
                  : 'passed';
          cases.push({
            file: relFile,
            casePath: rawPath,
            name: String(frame.name ?? rawPath.at(-1) ?? ''),
            status,
            ...(typeof frame.durationMs === 'number' ? { durationMs: frame.durationMs } : {}),
            ...(typeof frame.error === 'string' && frame.error ? { error: redactDiagnosticText(frame.error, 400) } : {}),
          });
        }
      } catch { /* ignore malformed lines */ }
    };

    const finish = (exitCode: number | null, sig: NodeJS.Signals | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (killTimer) clearTimeout(killTimer);
      if (settleGraceTimer) clearTimeout(settleGraceTimer);
      abortSignal.removeEventListener('abort', onAbort);
      // 无论通过、失败、超时或中止，结束时均强制清理同组残留后台子进程并释放管道，防止后代继承 stdio 拖死名额。
      killProcessGroup(child.pid, 'SIGKILL');
      destroyStreams();
      if (frameRemainder.trim()) parseFrameLine(frameRemainder);
      resolveRun({
        file: relFile,
        exitCode,
        signal: sig,
        driverDone,
        summarySuccess,
        suiteFailures,
        suiteSkips,
        runtimeGuardSupported,
        isolationBreaches,
        ...(driverError ? { driverError } : {}),
        timedOut,
        aborted,
        ...(spawnError ? { spawnError } : {}),
        stdoutExcerpt: redactDiagnosticText(Buffer.concat(stdoutChunks).toString('utf8'), 800),
        stderrExcerpt: redactDiagnosticText(Buffer.concat(stderrChunks).toString('utf8'), 800),
        cases,
      });
    };

    const forceTerminate = () => {
      killProcessGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 150);
      killTimer.unref?.();
      // 即使存在 detached 孙进程继承了 stdio 导致 close 永远不触发，也在 350ms 内强制收尾释放名额。
      if (!settleGraceTimer) {
        settleGraceTimer = setTimeout(() => finish(lastExitCode, lastSignal ?? 'SIGKILL'), 350);
        settleGraceTimer.unref?.();
      }
    };

    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      forceTerminate();
    }, timeoutMs);
    deadlineTimer.unref?.();

    const onAbort = () => {
      aborted = true;
      killProcessGroup(child.pid, 'SIGKILL');
      if (!settleGraceTimer) {
        settleGraceTimer = setTimeout(() => finish(lastExitCode, lastSignal ?? 'SIGKILL'), 200);
        settleGraceTimer.unref?.();
      }
    };
    abortSignal.addEventListener('abort', onAbort, { once: true });

    child.stdin?.on('error', () => { /* child exited or aborted before finishing stdin read */ });
    child.stdout?.on('error', () => { /* ignore pipe error on teardown */ });
    child.stderr?.on('error', () => { /* ignore pipe error on teardown */ });
    pipeFd3?.on('error', () => { /* ignore pipe error on teardown */ });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes);
      stdoutBytes += slice.length;
      stdoutChunks.push(slice);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes);
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });
    pipeFd3?.on('data', (chunk: Buffer) => {
      if (frameBytes >= MAX_FRAME_BYTES) return;
      const slice = chunk.subarray(0, MAX_FRAME_BYTES - frameBytes);
      frameBytes += slice.length;
      const text = frameRemainder + slice.toString('utf8');
      const lines = text.split('\n');
      frameRemainder = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) parseFrameLine(line);
    });

    child.on('error', err => finish(null, null, redactDiagnosticText(err.message)));
    child.on('exit', (code, sig) => {
      lastExitCode = code;
      lastSignal = sig;
      killProcessGroup(child.pid, 'SIGKILL');
      if (!settleGraceTimer) {
        settleGraceTimer = setTimeout(() => finish(code, sig), 150);
        settleGraceTimer.unref?.();
      }
    });
    child.on('close', (code, sig) => finish(code, sig));

    try {
      child.stdin?.end(JSON.stringify({
        file: absFile,
        nonce,
        timeoutMs,
        allowedFiles,
        ...(pinnedContents ? { pinnedContents } : {}),
      }));
    } catch { /* child exited early */ }
  });
}

export async function runNodeTestCheck(input: NodeTestRunInput): Promise<NodeTestRunResult> {
  const tmpHome = mkdtempSync(join(tmpdir(), 'armil-steward-check-'));
  const deadline = Date.now() + input.timeoutMs;
  const fileRuns: SingleFileRun[] = [];
  const allCases: StewardEvidenceCaseResult[] = [];
  let midRunChangedFiles: string[] | undefined;

  // 保持真实工作区路径执行（保留 import.meta.url / __dirname 语义），并通过 stdin 把已固定基线内容注入
  // 驱动进程内存（不写盘到 $TMPDIR，防止同用户被测子进程改写临时副本），由 registerHooks.load 直接从内存提供。
  const allowedFiles: string[] = [];
  const pinnedContentsByCanonical: Record<string, string> = {};
  const allPinnedRel = [...new Set([...input.testFiles, ...(input.lockedFiles ?? [])])];
  for (const rel of allPinnedRel) {
    const target = resolve(input.cwd, rel);
    let canonical = target;
    try { canonical = realpathSync(target); } catch { /* keep target */ }
    allowedFiles.push(canonical);
    if (input.baselineContents && input.baselineContents[rel] !== undefined) {
      pinnedContentsByCanonical[canonical] = input.baselineContents[rel]!;
    }
  }
  const hasInMemoryPinned = Object.keys(pinnedContentsByCanonical).length > 0;
  const enforceNoCodegen = input.isolationLevel === 'isolated_blackbox';

  try {
    for (const relFile of input.testFiles) {
      if (input.signal.aborted) {
        fileRuns.push({
          file: relFile, exitCode: null, signal: null, driverDone: false, summarySuccess: false,
          suiteFailures: 0, suiteSkips: 0, runtimeGuardSupported: false, isolationBreaches: [],
          timedOut: false, aborted: true, stdoutExcerpt: '', stderrExcerpt: '', cases: [],
        });
        break;
      }
      if (input.verifyWorkspaceLockedFiles) {
        const changed = input.verifyWorkspaceLockedFiles();
        if (changed.length > 0) {
          midRunChangedFiles = changed;
          break;
        }
      }
      const remaining = Math.max(200, deadline - Date.now());
      const absFile = resolve(input.cwd, relFile);
      const run = await runSingleFile(
        input.cwd,
        relFile,
        absFile,
        allowedFiles,
        hasInMemoryPinned ? pinnedContentsByCanonical : undefined,
        enforceNoCodegen,
        remaining,
        tmpHome,
        input.signal,
        input.onSpawn,
      );
      fileRuns.push(run);
      allCases.push(...run.cases);
      if (run.aborted || run.timedOut || run.spawnError) break;
    }
  } finally {
    try { rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const aborted = input.signal.aborted || fileRuns.some(r => r.aborted);
  const timedOut = fileRuns.some(r => r.timedOut);
  const spawnError = fileRuns.find(r => r.spawnError)?.spawnError;
  const passedCount = allCases.filter(c => c.status === 'passed').length;
  const failedCount = allCases.filter(c => c.status === 'failed').length;
  const skippedCount = allCases.filter(c => c.status === 'skipped').length
    + fileRuns.reduce((acc, r) => acc + r.suiteSkips, 0);
  const todoCount = allCases.filter(c => c.status === 'todo').length;
  const expectedFailureCount = allCases.filter(c => c.status === 'expected_failure').length;
  const suiteFailures = fileRuns.reduce((acc, r) => acc + r.suiteFailures, 0);
  const hasDriverError = fileRuns.some(r => Boolean(r.driverError));
  const allSummarySuccess = fileRuns.every(r => r.summarySuccess);
  const allDriverDone = !midRunChangedFiles
    && fileRuns.length === input.testFiles.length
    && fileRuns.every(r => r.driverDone && !r.driverError);
  const nonZeroRun = fileRuns.find(r => r.exitCode !== 0);
  const exitCode = nonZeroRun ? nonZeroRun.exitCode : (fileRuns.at(-1)?.exitCode ?? null);

  const isolationBreaches = [...new Set(fileRuns.flatMap(r => r.isolationBreaches))];
  const runtimeGuardSupported = fileRuns.length > 0 && fileRuns.every(r => r.runtimeGuardSupported);
  const flags = probeSecurityFlags();
  // 运行期若缺少 registerHooks 守卫、禁用 SIGUSR1 / 字符串代码生成不可用或检测到加载了未锁定模块/危险内置，一律降级为 in_process。
  const effectiveIsolationLevel: StewardIsolationLevel =
    input.isolationLevel === 'isolated_blackbox'
    && runtimeGuardSupported
    && flags.disableSigusr1
    && flags.disallowCodegen
    && isolationBreaches.length === 0
      ? 'isolated_blackbox'
      : 'in_process';

  const missingCases: Array<{ id: string; label: string; file: string; casePath: string[] }> = [];
  for (const req of input.requiredCases) {
    const fileRun = fileRuns.find(r => r.file === req.file);
    const matching = allCases.filter(c => c.file === req.file && sameCasePath(c.casePath, req.casePath));
    const cleanPass = Boolean(fileRun?.driverDone)
      && !fileRun?.driverError
      && fileRun?.summarySuccess !== false
      && (fileRun?.suiteFailures ?? 0) === 0
      && matching.length === 1
      && matching[0]!.status === 'passed';
    if (!cleanPass) {
      missingCases.push({ id: req.id, label: req.label, file: req.file, casePath: req.casePath });
    }
  }

  let verdict: StewardRecordedVerdict;
  let failureKind: NodeTestRunResult['failureKind'];
  let summary: string;

  if (aborted) {
    verdict = 'aborted';
    failureKind = 'aborted';
    summary = '检查运行途中被中止（控制权、会话状态或授权已变更）';
  } else if (midRunChangedFiles?.length) {
    verdict = 'check_changed';
    failureKind = 'check_changed';
    summary = `检查运行期间锁定文件发生变化（${midRunChangedFiles.join('、')}），结果不可采用`;
  } else if (spawnError) {
    verdict = 'unavailable';
    failureKind = 'spawn_failed';
    summary = `检查进程启动失败：${spawnError}`;
  } else if (timedOut) {
    verdict = 'failed';
    failureKind = 'timeout';
    summary = `受信检查执行超时（>${Math.round(input.timeoutMs / 1000)}s），已终止进程组`;
  } else if (failedCount > 0 || suiteFailures > 0 || hasDriverError || !allSummarySuccess || (exitCode !== null && exitCode !== 0)) {
    verdict = 'failed';
    failureKind = 'assertion_failed';
    const firstErr = fileRuns.find(r => r.driverError)?.driverError;
    summary = failedCount > 0
      ? `实测失败：${failedCount} 项用例未通过（通过 ${passedCount}，退出码 ${exitCode ?? '未知'}）`
      : firstErr
        ? `实测失败（钩子/顶层/异步异常）：${firstErr}`
        : `检查进程异常退出（退出码 ${exitCode ?? '未知'}），结果不可信`;
  } else if (!allDriverDone || passedCount === 0 || skippedCount > 0 || todoCount > 0 || expectedFailureCount > 0 || missingCases.length > 0) {
    verdict = 'incomplete';
    failureKind = 'incomplete_cases';
    const reasons: string[] = [];
    if (!allDriverDone) reasons.push('检查进程提前退出或未完整回传回执');
    if (passedCount === 0) reasons.push('未执行任何通过用例（空回执）');
    if (skippedCount > 0) reasons.push(`存在 ${skippedCount} 项跳过用例`);
    if (todoCount > 0) reasons.push(`存在 ${todoCount} 项 todo 用例`);
    if (expectedFailureCount > 0) reasons.push(`存在 ${expectedFailureCount} 项 expectFailure 用例`);
    if (missingCases.length > 0) reasons.push(`缺失或未唯一通过必需用例：${missingCases.map(c => c.label).join('、')}`);
    summary = `证据不完整，不能通过：${reasons.join('；')}`;
  } else if (effectiveIsolationLevel === 'isolated_blackbox') {
    verdict = 'verified';
    summary = `黑盒隔离实测通过：${input.requiredCases.length}/${input.requiredCases.length} 项必需用例通过（共 ${passedCount} 项，跳过 0，退出码 0）`;
  } else {
    verdict = 'passed_in_process';
    const breachHint = isolationBreaches.length
      ? `运行期检测到加载未锁定模块（${isolationBreaches[0]}）`
      : '同进程检查';
    summary = `实测通过，可受被测代码影响（${breachHint}）：${input.requiredCases.length}/${input.requiredCases.length} 项必需用例通过，不能自动验收`;
  }

  return {
    verdict,
    effectiveIsolationLevel,
    ...(failureKind ? { failureKind } : {}),
    summary,
    exitCode,
    timedOut,
    aborted,
    passedCount,
    failedCount,
    skippedCount,
    todoCount,
    expectedFailureCount,
    ...(midRunChangedFiles?.length ? { changedFiles: midRunChangedFiles } : {}),
    isolationBreaches,
    cases: allCases,
    receipt: {
      adapter: 'node_test',
      nodeVersion: process.version,
      isolationLevel: effectiveIsolationLevel,
      runtimeGuardSupported,
      isolationBreaches,
      files: fileRuns.map(r => ({
        file: r.file,
        exitCode: r.exitCode,
        signal: r.signal,
        driverDone: r.driverDone,
        summarySuccess: r.summarySuccess,
        suiteFailures: r.suiteFailures,
        ...(r.driverError ? { driverError: r.driverError } : {}),
        timedOut: r.timedOut,
        stdoutExcerpt: r.stdoutExcerpt,
        stderrExcerpt: r.stderrExcerpt,
      })),
      cases: allCases,
      missingCases,
    },
  };
}
