#!/usr/bin/env node
'use strict';
// Core-owned node:test driver for ST-06 trusted execution receipts.
// Reads exact absolute file + nonce + allowedFiles + in-memory pinnedContents from stdin;
// serves pinned files strictly from memory via module.registerHooks at their real workspace paths
// and writes nonce-stamped NDJSON strictly to fd 3.
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { run } = require('node:test');

const UNSAFE_BUILTINS = new Set([
  'vm', 'module', 'inspector', 'inspector/promises', 'v8', 'repl', 'worker_threads',
]);

// Capture critical intrinsics before any test code executes.
const rawWriteSync = fs.writeSync.bind(fs);
const rawRealpathSync = fs.realpathSync.bind(fs);
const rawReadFileSync = fs.readFileSync.bind(fs);
const rawStringify = JSON.stringify;

function sendFrame(nonce, payload) {
  try {
    rawWriteSync(3, rawStringify({ ...payload, nonce }) + '\n', null, 'utf8');
  } catch { /* pipe closed */ }
}

function isUnsafeBuiltin(name) {
  const clean = String(name || '').replace(/^node:/, '');
  return UNSAFE_BUILTINS.has(clean);
}

function detectJsFormat(canonicalPath, source, ctxFormat, pinnedMap) {
  if (canonicalPath.endsWith('.cjs')) return 'commonjs';
  if (canonicalPath.endsWith('.json')) return 'json';
  if (canonicalPath.endsWith('.mjs')) return 'module';
  if (ctxFormat === 'module' || ctxFormat === 'commonjs' || ctxFormat === 'json') return ctxFormat;
  let dir = path.dirname(canonicalPath);
  for (let i = 0; i < 32; i++) {
    const pkgPath = path.join(dir, 'package.json');
    let pkgRaw;
    if (pinnedMap.has(pkgPath)) pkgRaw = pinnedMap.get(pkgPath);
    else {
      try { pkgRaw = rawReadFileSync(pkgPath, 'utf8'); } catch { pkgRaw = undefined; }
    }
    if (pkgRaw !== undefined) {
      try {
        const parsed = JSON.parse(pkgRaw);
        if (parsed && parsed.type === 'module') return 'module';
        if (parsed && parsed.type === 'commonjs') return 'commonjs';
      } catch { /* ignore malformed package.json */ }
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return /(?:^|[;\n])\s*(?:import|export)\s/m.test(source) ? 'module' : 'commonjs';
}

(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const config = JSON.parse(raw);
  const nonce = String(config.nonce || '');
  const file = String(config.file || '');
  const timeout = Number(config.timeoutMs) || 30000;
  const rawAllowed = Array.isArray(config.allowedFiles) ? config.allowedFiles.map(String) : [file];
  const rawPinned = config.pinnedContents && typeof config.pinnedContents === 'object' ? config.pinnedContents : {};
  if (!nonce || !file) process.exit(2);

  const allowedReal = new Set();
  for (const p of [...rawAllowed, file, __filename]) {
    try { allowedReal.add(rawRealpathSync(p)); } catch { allowedReal.add(p); }
  }
  const pinnedMap = new Map();
  for (const [k, v] of Object.entries(rawPinned)) {
    if (typeof v !== 'string') continue;
    let canonical = k;
    try { canonical = rawRealpathSync(k); } catch { /* keep k */ }
    pinnedMap.set(canonical, v);
    pinnedMap.set(k, v);
    allowedReal.add(canonical);
  }

  let runtimeGuardSupported = false;
  const reportedBreaches = new Set();
  const reportBreach = (reason) => {
    const key = String(reason).slice(0, 240);
    if (reportedBreaches.has(key)) return;
    reportedBreaches.add(key);
    sendFrame(nonce, { type: 'driver:isolation_breach', reason: key });
  };

  const resolveFileCanonical = (urlStr) => {
    const parsed = new URL(urlStr);
    parsed.search = '';
    parsed.hash = '';
    const fsPath = fileURLToPath(parsed);
    let canonical = fsPath;
    try { canonical = rawRealpathSync(fsPath); } catch { /* keep fsPath */ }
    return { fsPath, canonical };
  };

  const checkLoadedUrl = (urlStr) => {
    const u = String(urlStr || '');
    if (u.startsWith('node:')) {
      if (isUnsafeBuiltin(u)) reportBreach(`unsafe_builtin:${u}`);
      return;
    }
    if (u.startsWith('file:')) {
      try {
        const { canonical } = resolveFileCanonical(u);
        if (!allowedReal.has(canonical)) {
          reportBreach(`unpinned_file:${canonical}`);
        }
      } catch {
        reportBreach(`unparseable_file_url:${u}`);
      }
      return;
    }
    if (isUnsafeBuiltin(u)) {
      reportBreach(`unsafe_builtin:${u}`);
      return;
    }
    reportBreach(`untrusted_module:${u}`);
  };

  if (typeof Module.registerHooks === 'function') {
    runtimeGuardSupported = true;
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if ((specifier.startsWith('node:') && isUnsafeBuiltin(specifier)) || isUnsafeBuiltin(specifier)) {
          reportBreach(`unsafe_builtin:${specifier}`);
        }
        const resolved = nextResolve(specifier, context);
        if (resolved && resolved.url) checkLoadedUrl(resolved.url);
        return resolved;
      },
      load(url, context, nextLoad) {
        checkLoadedUrl(url);
        if (url.startsWith('file:')) {
          try {
            const { fsPath, canonical } = resolveFileCanonical(url);
            const source = pinnedMap.has(canonical) ? pinnedMap.get(canonical)
              : (pinnedMap.has(fsPath) ? pinnedMap.get(fsPath) : undefined);
            if (source !== undefined) {
              const format = detectJsFormat(canonical, source, context && context.format, pinnedMap);
              return { format, source, shortCircuit: true };
            }
          } catch { /* fall through */ }
        }
        return nextLoad(url, context);
      },
    });
  }

  // Also guard process.getBuiltinModule (bypasses module loader for unsafe builtins like inspector/vm/module).
  if (typeof process.getBuiltinModule === 'function') {
    const origGetBuiltin = process.getBuiltinModule.bind(process);
    process.getBuiltinModule = function guardedGetBuiltinModule(id) {
      if (isUnsafeBuiltin(id)) reportBreach(`getBuiltinModule:${String(id)}`);
      return origGetBuiltin(id);
    };
  }

  sendFrame(nonce, { type: 'driver:runtime_guard', supported: runtimeGuardSupported });

  const stack = [];
  let hasError = false;
  let summarySuccess = true;

  const onFatal = (kind, err) => {
    hasError = true;
    const msg = err && err.message ? err.message : String(err);
    sendFrame(nonce, { type: 'driver:error', message: `${kind}: ${String(msg).slice(0, 360)}` });
  };
  process.on('uncaughtException', err => onFatal('uncaughtException', err));
  process.on('unhandledRejection', err => onFatal('unhandledRejection', err));

  try {
    const stream = run({ files: [file], isolation: 'none', timeout });
    for await (const event of stream) {
      const data = event.data || {};
      if (event.type === 'test:start') {
        const nesting = Number(data.nesting) || 0;
        stack.length = nesting;
        stack[nesting] = String(data.name || '');
      } else if (event.type === 'test:pass' || event.type === 'test:fail') {
        const nesting = Number(data.nesting) || 0;
        const casePath = stack.slice(0, nesting);
        casePath[nesting] = String(data.name || '');
        const details = data.details || {};
        const err = details.error;
        let errorText;
        if (err) {
          const msg = err.cause?.message || err.message || String(err);
          errorText = String(msg).slice(0, 600);
        }
        const isSkip = data.skip !== undefined && data.skip !== false;
        const isTodo = data.todo !== undefined && data.todo !== false;
        const isExpectFailure = data.expectFailure !== undefined && data.expectFailure !== false;
        sendFrame(nonce, {
          type: event.type,
          name: String(data.name || ''),
          nesting,
          casePath,
          file: data.file ? String(data.file) : file,
          skip: isSkip,
          todo: isTodo,
          expectFailure: isExpectFailure,
          detailsType: details.type ? String(details.type) : (event.type === 'test:fail' ? 'hook_or_suite' : 'test'),
          durationMs: typeof details.duration_ms === 'number' ? Math.round(details.duration_ms * 100) / 100 : undefined,
          ...(errorText ? { error: errorText } : {}),
        });
        if (event.type === 'test:fail' && !isTodo) hasError = true;
      } else if (event.type === 'test:diagnostic') {
        const msg = String(data.message || '');
        // Only treat Node's post-test async error diagnostics as fatal (avoid false positive on user t.diagnostic('Error: ...')).
        if (/generated asynchronous activity after the test ended/i.test(msg)) {
          hasError = true;
          sendFrame(nonce, { type: 'driver:error', message: msg.slice(0, 400) });
        }
      } else if (event.type === 'test:summary') {
        if (data.success === false) {
          summarySuccess = false;
          hasError = true;
        }
        sendFrame(nonce, {
          type: 'test:summary',
          success: Boolean(data.success),
          counts: data.counts || {},
        });
      }
    }

    // Re-check cached entry module rejection: in isolation:'none', node:test swallows top-level throws
    // that occur after registering passing tests. Re-importing the cached URL does not re-execute passing
    // ESM or CJS modules, but reliably re-throws any top-level failure.
    try {
      await import(pathToFileURL(file).href);
    } catch (topErr) {
      hasError = true;
      summarySuccess = false;
      const msg = topErr && topErr.message ? topErr.message : String(topErr);
      sendFrame(nonce, { type: 'driver:error', message: `topLevelError: ${String(msg).slice(0, 360)}` });
    }

    const existingCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
    const finalCode = hasError || !summarySuccess ? (existingCode !== 0 ? existingCode : 1) : existingCode;
    sendFrame(nonce, { type: 'driver:done', exitCode: finalCode, summarySuccess });
    process.exitCode = finalCode;
  } catch (error) {
    sendFrame(nonce, {
      type: 'driver:error',
      message: String(error && error.message ? error.message : error).slice(0, 400),
    });
    process.exitCode = 1;
  }
})();
