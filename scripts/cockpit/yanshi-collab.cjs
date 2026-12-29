#!/usr/bin/env node
'use strict';
/**
 * 偃师驾驶舱轻量协作 CLI（yanshi-collab，零第三方依赖）。
 *
 * 仅由开启「⇄ 协作」的父会话调用，通过控制目录 File-Box 原子文件 IPC 与驾驶舱核心通信：
 * - 不访问网络、不暴露全局管理员令牌，三引擎（Claude / Codex workspace-write / agy）一致畅通；
 * - 子会话不注入 YANSHI_COLLAB_* 环境变量也不在 PATH 中，机械强制嵌套深度 = 1。
 *
 * 子命令：
 * - yanshi-collab delegate --to <agent|engine> --title <一句话> --task <要求> [--task-file <路径>]
 *     [--mode readonly|write] [--model <模型>] [--files f1,f2] [--include-context] [--continue <delegationId>]
 * - yanshi-collab agents
 * - yanshi-collab status [--id <delegationId>]
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function isWithinRoot(targetPath, rootPath) {
  if (!rootPath) return false;
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function printJson(obj, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(exitCode);
}

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function writeAtomic(filePath, payload) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function sendIpc(dir, nonce, stageId, action, params, timeoutMs = 15_000) {
  const requestId = `req_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
  const reqPath = path.join(dir, `${requestId}.req.json`);
  const resPath = path.join(dir, `${requestId}.res.json`);
  writeAtomic(reqPath, {
    version: 1,
    requestId,
    nonce,
    stageId,
    action,
    ...(params ? { params } : {}),
    createdAt: new Date().toISOString(),
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(resPath)) {
      try {
        return JSON.parse(fs.readFileSync(resPath, 'utf8'));
      } catch {
        // retry on transient read
      }
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return {
    ok: false,
    requestId,
    code: 'IPC_TIMEOUT',
    error: `等待驾驶舱核心响应超时（${timeoutMs}ms）`,
  };
}

function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  const sub = process.argv[2];
  if (!sub || sub === '--help' || sub === '-h') {
    printJson({
      ok: true,
      usage: [
        'yanshi-collab agents',
        'yanshi-collab status [--id <delegationId>]',
        'yanshi-collab decide (--json <JSON> | --stage <assess|plan|delegate|execute|verify|deliver|skip> --decision <结论> --rationale <依据> [--complexity <simple|moderate|complex>] [--choices <JSON数组>] [--evidence <逗号分隔或JSON数组>] [--delegation <delegationId>])',
        'yanshi-collab receipt --id <任务> --revision <版本> --run <工作轮> --attempt <尝试> --decision <adopted|rejected|pending> --evidence <证据位置；改写已有条目须与原记录逐字相同> --reason <决定依据> [--verification <验证结果>]',
        'yanshi-collab plan (--json <JSON> | --plan-file <路径> | --goal <目标> --subtasks <JSON数组> --risk <low|medium|high> [...])',
        'yanshi-collab plan-step --subtask <id> --status <pending|in_progress|done|blocked> [--verification <验证说明>] [--delegation <delegationId>] [--note <备注>]',
        'yanshi-collab deliver (--json <JSON> | --summary <总结> [--tests <JSON数组>] [--branch-slug <分支后缀>] [--commit-message <提交说明>])',
        'yanshi-collab delegate --to <codex|claude|agy|agentId> --title <一句话> --task <要求> [--reason <触发原因>] [--mode readonly|write] [--model <模型>] [--effort <强度>] [--files a.ts,b.ts] [--include-context] [--subtask <id>] [--intent <意图>] [--expected <交付条件>] [--continue <delegationId> --evidence <新证据>]',
      ],
    }, 0);
  }

  const collabDir = process.env.YANSHI_COLLAB_DIR;
  const nonce = process.env.YANSHI_COLLAB_NONCE;
  const stageId = process.env.YANSHI_COLLAB_STAGE_ID;
  if (!collabDir || !nonce || !stageId) {
    printJson({
      ok: false,
      code: 'COLLAB_DISABLED',
      error: '当前会话未启用协作环境（或处于禁止嵌套委派的子会话中）',
    }, 2);
  }

  const { flags } = parseArgs(process.argv.slice(3));
  const timeoutMs = Number(process.env.YANSHI_COLLAB_TIMEOUT_MS || 15_000);

  if (sub === 'agents') {
    const res = await sendIpc(collabDir, nonce, stageId, 'agents', undefined, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  if (sub === 'status') {
    const delegationId = typeof flags.id === 'string' ? flags.id.trim() : undefined;
    const res = await sendIpc(collabDir, nonce, stageId, 'status', delegationId ? { delegationId } : undefined, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  if (sub === 'decide') {
    let payload;
    if (typeof flags.json === 'string') {
      try {
        payload = JSON.parse(flags.json);
      } catch (err) {
        printJson({ ok: false, code: 'INVALID_JSON', error: `--json 不是合法 JSON：${err.message}` }, 1);
      }
    } else {
      const stdinText = !flags.stage && !flags.decision ? readStdinIfPiped().trim() : '';
      if (stdinText) {
        try {
          payload = JSON.parse(stdinText);
        } catch (err) {
          printJson({ ok: false, code: 'INVALID_JSON', error: `stdin 不是合法 JSON：${err.message}` }, 1);
        }
      } else {
        let agentChoices;
        if (typeof flags.choices === 'string') {
          try {
            agentChoices = JSON.parse(flags.choices);
          } catch (err) {
            printJson({ ok: false, code: 'INVALID_JSON', error: `--choices 不是合法 JSON：${err.message}` }, 1);
          }
        } else if (typeof flags.choose === 'string' && flags.choose.trim()) {
          const colonIdx = flags.choose.indexOf(':');
          if (colonIdx > 0) {
            agentChoices = [{
              agentId: flags.choose.slice(0, colonIdx).trim(),
              reason: flags.choose.slice(colonIdx + 1).trim(),
              selected: true,
            }];
          }
        }
        let evidence;
        if (typeof flags.evidence === 'string' && flags.evidence.trim()) {
          const rawEv = flags.evidence.trim();
          if (rawEv.startsWith('[')) {
            try {
              evidence = JSON.parse(rawEv);
            } catch (err) {
              printJson({ ok: false, code: 'INVALID_JSON', error: `--evidence 不是合法 JSON：${err.message}` }, 1);
            }
          } else {
            evidence = rawEv.split(',').map(s => s.trim()).filter(Boolean);
          }
        }
        payload = {
          stage: typeof flags.stage === 'string' ? flags.stage.trim() : 'assess',
          decision: typeof flags.decision === 'string' ? flags.decision.trim() : '',
          rationale: typeof flags.rationale === 'string'
            ? flags.rationale.trim()
            : (typeof flags.reason === 'string' ? flags.reason.trim() : ''),
          ...(typeof flags.complexity === 'string' && flags.complexity.trim() ? { complexity: flags.complexity.trim() } : {}),
          ...(Array.isArray(agentChoices) && agentChoices.length ? { agentChoices } : {}),
          ...(Array.isArray(evidence) && evidence.length ? { evidence } : {}),
          ...(typeof flags.delegation === 'string' && flags.delegation.trim() ? { delegationId: flags.delegation.trim() } : {}),
        };
      }
    }
    const res = await sendIpc(collabDir, nonce, stageId, 'decide', payload, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  if (sub === 'receipt') {
    const res = await sendIpc(collabDir, nonce, stageId, 'receipt', {
      delegationId: flags.id, revision: Number(flags.revision), runNo: Number(flags.run), attemptNo: Number(flags.attempt),
      findings: [{ decision: flags.decision, evidence: flags.evidence, reason: flags.reason, verification: flags.verification }],
    }, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  function readScopedJsonFile(filePath, flagName) {
    let resolved;
    try {
      resolved = fs.realpathSync(path.resolve(filePath));
    } catch (err) {
      printJson({ ok: false, code: 'FILE_READ_FAILED', error: `无法读取 ${flagName}：${err.message}` }, 1);
    }
    const allowedRoots = [safeRealpath(process.cwd()), safeRealpath(collabDir)];
    if (!allowedRoots.some(root => isWithinRoot(resolved, root))) {
      printJson({ ok: false, code: 'FILE_FORBIDDEN', error: `${flagName} 仅允许读取当前工作区或本会话协作控制目录内的文件` }, 1);
    }
    try {
      return JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch (err) {
      printJson({ ok: false, code: 'INVALID_JSON', error: `${flagName} 不是合法 JSON：${err.message}` }, 1);
    }
  }

  function parseJsonFlag(raw, flagName) {
    try {
      return JSON.parse(raw);
    } catch (err) {
      printJson({ ok: false, code: 'INVALID_JSON', error: `${flagName} 不是合法 JSON：${err.message}` }, 1);
    }
  }

  if (sub === 'plan') {
    let payload;
    if (typeof flags['plan-file'] === 'string') {
      payload = readScopedJsonFile(flags['plan-file'], '--plan-file');
    } else if (typeof flags.json === 'string') {
      payload = parseJsonFlag(flags.json, '--json');
    } else {
      const stdinText = !flags.goal ? readStdinIfPiped().trim() : '';
      if (stdinText) {
        payload = parseJsonFlag(stdinText, 'stdin');
      } else {
        payload = {
          goalSummary: typeof flags.goal === 'string' ? flags.goal : '',
          ...(typeof flags.architecture === 'string' ? { architectureSummary: flags.architecture } : {}),
          subtasks: typeof flags.subtasks === 'string' ? parseJsonFlag(flags.subtasks, '--subtasks') : [],
          ...(typeof flags.areas === 'string' ? { affectedAreas: flags.areas.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          riskLevel: typeof flags.risk === 'string' ? flags.risk : 'low',
          ...(typeof flags['risk-factors'] === 'string' ? { riskFactors: flags['risk-factors'].split(',').map(s => s.trim()).filter(Boolean) } : {}),
          ...(typeof flags['high-risks'] === 'string' ? { triggeredHighRisks: flags['high-risks'].split(',').map(s => s.trim()).filter(Boolean) } : {}),
          ...(typeof flags.questions === 'string' ? { openQuestions: parseJsonFlag(flags.questions, '--questions') } : {}),
          ...(typeof flags['challenge-id'] === 'string' ? { challengeDelegationId: flags['challenge-id'].trim() } : {}),
          ...(typeof flags['challenge-verdict'] === 'string' ? { challengeVerdict: flags['challenge-verdict'].trim() } : {}),
          ...(typeof flags['challenge-summary'] === 'string' ? { challengeSummary: flags['challenge-summary'].trim() } : {}),
        };
      }
    }
    const res = await sendIpc(collabDir, nonce, stageId, 'plan', payload, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  if (sub === 'plan-step') {
    const payload = typeof flags.json === 'string'
      ? parseJsonFlag(flags.json, '--json')
      : {
          subtaskId: typeof flags.subtask === 'string' ? flags.subtask.trim() : (typeof flags.id === 'string' ? flags.id.trim() : ''),
          status: typeof flags.status === 'string' ? flags.status.trim() : '',
          ...(typeof flags.verification === 'string' ? { verification: flags.verification.trim() } : {}),
          ...(typeof flags.delegation === 'string' ? { delegationId: flags.delegation.trim() } : {}),
          ...(typeof flags.note === 'string' ? { note: flags.note.trim() } : {}),
        };
    const res = await sendIpc(collabDir, nonce, stageId, 'plan_step', payload, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  if (sub === 'deliver') {
    let payload;
    if (typeof flags['report-file'] === 'string') {
      payload = readScopedJsonFile(flags['report-file'], '--report-file');
    } else if (typeof flags.json === 'string') {
      payload = parseJsonFlag(flags.json, '--json');
    } else {
      const stdinText = !flags.summary ? readStdinIfPiped().trim() : '';
      if (stdinText) {
        payload = parseJsonFlag(stdinText, 'stdin');
      } else {
        payload = {
          summary: typeof flags.summary === 'string' ? flags.summary : '',
          ...(typeof flags.tests === 'string' ? { testCommands: parseJsonFlag(flags.tests, '--tests') } : {}),
          ...(typeof flags['waiver-reason'] === 'string' && flags['waiver-reason'].trim() ? { verificationWaiverReason: flags['waiver-reason'].trim() } : {}),
          ...(typeof flags['branch-slug'] === 'string' ? { branchSlug: flags['branch-slug'].trim() } : {}),
          ...(typeof flags['commit-message'] === 'string' ? { commitMessage: flags['commit-message'].trim() } : {}),
        };
      }
    }
    const res = await sendIpc(collabDir, nonce, stageId, 'deliver', payload, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  if (sub === 'delegate') {
    let task = typeof flags.task === 'string' ? flags.task : '';
    if (!task && typeof flags['task-file'] === 'string') {
      let resolvedTaskFile;
      try {
        resolvedTaskFile = fs.realpathSync(path.resolve(flags['task-file']));
      } catch (err) {
        printJson({ ok: false, code: 'TASK_FILE_READ_FAILED', error: `无法读取 --task-file：${err.message}` }, 1);
      }
      const allowedRoots = [
        safeRealpath(process.cwd()),
        safeRealpath(collabDir),
      ];
      if (!allowedRoots.some(root => isWithinRoot(resolvedTaskFile, root))) {
        printJson({
          ok: false,
          code: 'TASK_FILE_FORBIDDEN',
          error: '--task-file 仅允许读取当前工作区或本会话协作控制目录内的文件',
        }, 1);
      }
      try {
        task = fs.readFileSync(resolvedTaskFile, 'utf8');
      } catch (err) {
        printJson({ ok: false, code: 'TASK_FILE_READ_FAILED', error: `无法读取 --task-file：${err.message}` }, 1);
      }
    }
    if (!task) {
      task = readStdinIfPiped().trim();
    }
    const continueId = typeof flags.continue === 'string' ? flags.continue.trim() : undefined;
    const to = typeof flags.to === 'string' ? flags.to.trim() : undefined;
    const title = typeof flags.title === 'string' ? flags.title.trim() : undefined;
    const reason = typeof flags.reason === 'string' ? flags.reason.trim() : undefined;
    const mode = typeof flags.mode === 'string' ? flags.mode.trim() : undefined;
    const model = typeof flags.model === 'string' ? flags.model.trim() : undefined;
    const effort = typeof flags.effort === 'string' ? flags.effort.trim() : undefined;
    const includeContext = flags['include-context'] === true || flags['include-context'] === 'true';
    const files = typeof flags.files === 'string'
      ? flags.files.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;

    if (!task.trim()) {
      printJson({ ok: false, code: 'MISSING_TASK', error: '缺少 --task（或 --task-file / stdin）任务说明' }, 1);
    }
    if (!continueId && !to) {
      printJson({ ok: false, code: 'MISSING_TARGET', error: '首次委派必须指定 --to <codex|claude|agy|agentId>' }, 1);
    }
    if (mode && mode !== 'readonly' && mode !== 'write') {
      printJson({ ok: false, code: 'INVALID_MODE', error: `--mode 仅支持 readonly 或 write，收到：${mode}` }, 1);
    }

    const res = await sendIpc(collabDir, nonce, stageId, 'delegate', {
      ...(to ? { to } : {}),
      ...(title ? { title } : {}),
      ...(reason ? { reason } : {}),
      task: task.trim(),
      ...(typeof flags.intent === 'string' ? { intent: flags.intent } : {}),
      ...(typeof flags.expected === 'string' ? { expected: flags.expected } : {}),
      ...(typeof flags.evidence === 'string' ? { evidence: flags.evidence } : {}),
      ...(mode ? { mode } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(files && files.length ? { files } : {}),
      ...(includeContext ? { includeContext: true } : {}),
      ...(typeof flags.subtask === 'string' && flags.subtask.trim() ? { subtaskId: flags.subtask.trim() } : {}),
      ...(continueId ? { continueDelegationId: continueId } : {}),
    }, timeoutMs);
    printJson(res, res.ok ? 0 : 1);
  }

  printJson({ ok: false, code: 'UNKNOWN_SUBCOMMAND', error: `未知子命令：${sub}（支持 delegate | decide | agents | status | receipt | plan | plan-step | deliver）` }, 1);
}

main().catch(err => {
  printJson({ ok: false, code: 'CLI_ERROR', error: err instanceof Error ? err.message : String(err) }, 1);
});
