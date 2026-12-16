#!/usr/bin/env node
/**
 * 按需实网巡检探针：校验内置全部 Agent 预设的 installHint.command 对应上游源（npm / Homebrew / PyPI / curl 脚本）
 * 是否真实存在且非废弃、二进制名与 detect.binaries 一致，防止预设出现批量 404 回归。
 *
 * 用法：node --import tsx scripts/probes/cockpit/verify-preset-installs.mjs
 * （或在已装依赖仓库直接 npx tsx scripts/probes/cockpit/verify-preset-installs.mjs）
 */
import { ALL_BUILTIN_AGENT_SPECS } from '../../../src/task-center/engines/presets/index.ts';

function parseInstallCommand(cmd) {
  const trimmed = cmd.trim();
  if (trimmed.startsWith('npm install -g ')) {
    const pkgs = trimmed.slice('npm install -g '.length).trim().split(/\s+/).filter(t => t && !t.startsWith('-'));
    return { kind: 'npm', pkgs };
  }
  if (trimmed.startsWith('brew install ')) {
    const tokens = trimmed.slice('brew install '.length).trim().split(/\s+/).filter(Boolean);
    const isCask = tokens.includes('--cask');
    const target = tokens.find(t => !t.startsWith('-')) ?? '';
    return { kind: 'brew', isCask, target };
  }
  if (trimmed.startsWith('uv tool install ')) {
    const pkg = trimmed.slice('uv tool install '.length).trim().split(/\s+/).find(t => t && !t.startsWith('-')) ?? '';
    return { kind: 'uv', pkg };
  }
  if (trimmed.startsWith('curl ')) {
    const m = trimmed.match(/https?:\/\/[^\s|]+/);
    return { kind: 'curl', url: m?.[0] ?? '' };
  }
  return { kind: 'other', raw: trimmed };
}

async function fetchWithTimeout(url, headers = { 'user-agent': 'armil-preset-probe/1.0' }, attempt = 0) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal, headers });
    const text = await res.text();
    return { ok: res.ok, status: res.status, finalUrl: res.url, text };
  } catch (err) {
    if (attempt < 1) return fetchWithTimeout(url, headers, attempt + 1);
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function checkSpec(spec) {
  const hint = spec.meta.installHint;
  if (hint.manualOnly) {
    return { id: spec.id, status: 'manual', detail: `manualOnly (${hint.docsUrl})` };
  }
  const parsed = parseInstallCommand(hint.command);
  if (parsed.kind === 'npm') {
    const errors = [];
    const warnings = [];
    const binsFound = [];
    for (const pkg of parsed.pkgs) {
      const clean = pkg.lastIndexOf('@') > 0 ? pkg.slice(0, pkg.lastIndexOf('@')) : pkg;
      const enc = clean.startsWith('@') ? `@${encodeURIComponent(clean.slice(1))}` : encodeURIComponent(clean);
      const res = await fetchWithTimeout(`https://registry.npmjs.org/${enc}`);
      if (!res.ok) {
        errors.push(`${clean}: HTTP ${res.status || res.error}`);
        continue;
      }
      const data = JSON.parse(res.text);
      const latest = data['dist-tags']?.latest;
      const meta = latest ? data.versions?.[latest] : undefined;
      if (meta?.deprecated) warnings.push(`${clean} deprecated: ${meta.deprecated}`);
      const binRaw = meta?.bin;
      const bins = typeof binRaw === 'string'
        ? [clean.includes('/') ? clean.split('/')[1] : clean]
        : (binRaw && typeof binRaw === 'object' ? Object.keys(binRaw) : []);
      binsFound.push(...bins);
    }
    if (!errors.length && !spec.detect.binaries.some(b => binsFound.includes(b))) {
      errors.push(`bin mismatch: expected one of [${spec.detect.binaries.join(', ')}], got [${binsFound.join(', ')}]`);
    }
    if (errors.length) return { id: spec.id, status: 'fail', detail: errors.join('; ') };
    return { id: spec.id, status: warnings.length ? 'warn' : 'ok', detail: warnings.join('; ') || `npm ok (bins: ${binsFound.join(', ')})` };
  }
  if (parsed.kind === 'brew') {
    if (parsed.target.includes('/')) {
      return { id: spec.id, status: 'fail', detail: `unverified tap target: ${parsed.target}` };
    }
    const endpoint = parsed.isCask
      ? `https://formulae.brew.sh/api/cask/${encodeURIComponent(parsed.target)}.json`
      : `https://formulae.brew.sh/api/formula/${encodeURIComponent(parsed.target)}.json`;
    const res = await fetchWithTimeout(endpoint);
    if (!res.ok) return { id: spec.id, status: 'fail', detail: `brew ${parsed.isCask ? 'cask' : 'formula'} ${parsed.target}: HTTP ${res.status || res.error}` };
    const data = JSON.parse(res.text);
    const ver = parsed.isCask ? data.version : data.versions?.stable;
    return { id: spec.id, status: 'ok', detail: `brew ${parsed.isCask ? 'cask' : 'formula'} ${parsed.target} v${ver}` };
  }
  if (parsed.kind === 'uv') {
    const res = await fetchWithTimeout(`https://pypi.org/pypi/${encodeURIComponent(parsed.pkg)}/json`);
    if (!res.ok) return { id: spec.id, status: 'fail', detail: `pypi ${parsed.pkg}: HTTP ${res.status || res.error}` };
    const data = JSON.parse(res.text);
    const summary = data.info?.summary ?? '';
    if (/\[archived\]/i.test(summary)) {
      return { id: spec.id, status: 'warn', detail: `pypi ${parsed.pkg} archived: ${summary}` };
    }
    return { id: spec.id, status: 'ok', detail: `pypi ${parsed.pkg} v${data.info?.version}` };
  }
  if (parsed.kind === 'curl') {
    const res = await fetchWithTimeout(parsed.url, { 'user-agent': 'curl/8.7.1' });
    if (!res.ok) return { id: spec.id, status: 'fail', detail: `curl ${parsed.url}: HTTP ${res.status || res.error}` };
    if (/^\s*<!doctype\s+html|^\s*<html/i.test(res.text)) {
      return { id: spec.id, status: 'fail', detail: `curl ${parsed.url} returned HTML instead of shell script` };
    }
    if (res.text.startsWith('#!/bin/bash') && /\|\s*sh\b/.test(hint.command)) {
      return { id: spec.id, status: 'warn', detail: `bash script piped to sh (${parsed.url})` };
    }
    return { id: spec.id, status: 'ok', detail: `curl script ok (${res.finalUrl})` };
  }
  return { id: spec.id, status: 'fail', detail: `unrecognized install command: ${hint.command}` };
}

const results = await Promise.all(ALL_BUILTIN_AGENT_SPECS.map(checkSpec));
let failed = 0;
let warned = 0;
for (const r of results) {
  const icon = r.status === 'ok' ? 'OK  ' : r.status === 'manual' ? 'DOCS' : r.status === 'warn' ? 'WARN' : 'FAIL';
  console.log(`[${icon}] ${r.id.padEnd(14)} ${r.detail}`);
  if (r.status === 'fail') failed++;
  if (r.status === 'warn') warned++;
}
console.log(`\nChecked ${results.length} built-in presets: ${results.length - failed - warned} ok/manual, ${warned} warn, ${failed} fail`);
if (failed > 0) process.exit(1);
