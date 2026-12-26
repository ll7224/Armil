import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TomlEditError,
  deleteTomlMcpServer,
  parseTomlMcpServers,
  toggleTomlMcpServer,
  upsertTomlMcpServer,
} from '../src/task-center/mcp-toml.ts';
import {
  ABSENT_FINGERPRINT,
  McpFileConflictError,
  McpFileIoError,
  isPathWithinRoot,
  readConfigFileSnapshot,
  resolveCanonicalPath,
  updateConfigFileAtomic,
} from '../src/task-center/mcp-file-io.ts';
import { CliScanner } from '../src/task-center/cli-scanner.ts';

test('mcp-toml: parses and losslessly edits quoted/dotted names, non-contiguous subtables, multiline arrays, inline tables, and preserves comments & unrelated tables', () => {
  const original = [
    '# Global Codex config — DO NOT TOUCH',
    'model = "gpt-5.4" # top comment',
    'suppress_unstable_features_warning = true',
    '',
    '[[skills.config]]',
    'path = "/Users/test/.codex/skills/a/SKILL.md"',
    'enabled = false',
    '',
    '[model_providers.my_relay]',
    'name = "My Relay"',
    'base_url = "https://relay.example.com/v1#keep-hash"',
    '',
    '# Context7 MCP server',
    '[mcp_servers.context7]',
    'command = "npx"',
    'args = [',
    '  "-y",',
    '  "@upstash/context7-mcp", # inline comment',
    ']',
    'startup_timeout_sec = 30',
    '',
    '# Dotted server name with non-contiguous env subtable',
    '[mcp_servers."my.remote.svc"]',
    'url = "https://mcp.example.com/v1#frag"',
    'bearer_token_env_var = "MY_TOKEN"',
    'enabled = true # active',
    '',
    '[features.async_compaction]',
    'enabled = true',
    '',
    '[mcp_servers."my.remote.svc".env]',
    'REGION = "us-east"',
    '',
  ].join('\n');

  const parsed = parseTomlMcpServers(original);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.writable, true);
  assert.equal(Object.keys(parsed.servers).length, 2);

  const c7 = parsed.servers.context7;
  assert.ok(c7);
  assert.equal(c7.enabled, true);
  assert.equal(c7.command, 'npx');
  assert.deepEqual(c7.args, ['-y', '@upstash/context7-mcp']);
  assert.equal(c7.extraFields?.startup_timeout_sec, 30);

  const remote = parsed.servers['my.remote.svc'];
  assert.ok(remote);
  assert.equal(remote.url, 'https://mcp.example.com/v1#frag');
  assert.equal(remote.bearerTokenEnvVar, 'MY_TOKEN');
  assert.deepEqual(remote.env, { REGION: 'us-east' });

  // 1. Toggle context7 (inserts enabled = false right under [mcp_servers.context7], preserves everything else)
  const toggled1 = toggleTomlMcpServer(original, 'context7', false);
  assert.match(toggled1, /# Global Codex config — DO NOT TOUCH/);
  assert.match(toggled1, /\[model_providers\.my_relay\]/);
  assert.match(toggled1, /\[\[skills\.config\]\]/);
  assert.match(toggled1, /\[mcp_servers\.context7\]\nenabled = false\n/);
  assert.equal(parseTomlMcpServers(toggled1).servers.context7.enabled, false);

  // 2. Toggle existing enabled line on dotted server (preserves trailing `# active` comment!)
  const toggled2 = toggleTomlMcpServer(toggled1, 'my.remote.svc', false);
  assert.match(toggled2, /enabled = false # active/);
  assert.equal(parseTomlMcpServers(toggled2).servers['my.remote.svc'].enabled, false);
  assert.equal(parseTomlMcpServers(toggled2).servers['my.remote.svc'].url, 'https://mcp.example.com/v1#frag');

  // 3. Upsert dotted server: merges non-contiguous .env cleanly & preserves other sections
  const upserted = upsertTomlMcpServer(toggled2, 'my.remote.svc', {
    enabled: true,
    url: 'https://mcp.example.com/v2',
    bearerTokenEnvVar: 'NEW_TOKEN',
    httpHeaders: { 'X-Team': 'core' },
    env: { REGION: 'eu-west' },
  });
  const afterUpsert = parseTomlMcpServers(upserted);
  assert.equal(afterUpsert.ok, true);
  assert.equal(afterUpsert.servers['my.remote.svc'].url, 'https://mcp.example.com/v2');
  assert.equal(afterUpsert.servers['my.remote.svc'].bearerTokenEnvVar, 'NEW_TOKEN');
  assert.deepEqual(afterUpsert.servers['my.remote.svc'].httpHeaders, { 'X-Team': 'core' });
  assert.deepEqual(afterUpsert.servers['my.remote.svc'].env, { REGION: 'eu-west' });
  assert.equal(afterUpsert.servers.context7.extraFields?.startup_timeout_sec, 30);
  assert.match(upserted, /\[features\.async_compaction\]\nenabled = true/);

  // 4. Upsert brand-new server preserving unknown extra fields on existing server
  const added = upsertTomlMcpServer(upserted, 'playwright', {
    enabled: true,
    command: 'npx',
    args: ['-y', '@playwright/mcp'],
  });
  assert.equal(parseTomlMcpServers(added).servers.playwright.command, 'npx');
  assert.deepEqual(parseTomlMcpServers(added).servers.playwright.args, ['-y', '@playwright/mcp']);

  // 5. Delete dotted server removes both primary and subtable blocks without touching features/skills/context7
  const deleted = deleteTomlMcpServer(added, 'my.remote.svc');
  const afterDelete = parseTomlMcpServers(deleted);
  assert.equal(afterDelete.servers['my.remote.svc'], undefined);
  assert.ok(afterDelete.servers.context7);
  assert.ok(afterDelete.servers.playwright);
  assert.match(deleted, /\[features\.async_compaction\]\nenabled = true/);
  assert.match(deleted, /\[\[skills\.config\]\]/);
});

test('mcp-toml: degrades unsupported syntax and broken files to readonly without corrupting data', () => {
  const broken = '[mcp_servers.bad\ncommand = "npx"\n';
  const brokenParsed = parseTomlMcpServers(broken);
  assert.equal(brokenParsed.ok, false);
  assert.equal(brokenParsed.writable, false);
  assert.throws(() => upsertTomlMcpServer(broken, 'x', { command: 'npx' }), TomlEditError);

  const topDotted = 'mcp_servers.foo.command = "npx"\n';
  const dottedParsed = parseTomlMcpServers(topDotted);
  assert.equal(dottedParsed.ok, true);
  assert.equal(dottedParsed.writable, false);
  assert.equal(dottedParsed.servers.foo.command, 'npx');
  assert.throws(() => toggleTomlMcpServer(topDotted, 'foo', false), TomlEditError);

  const inlineContainer = '[mcp_servers]\nbar = { command = "npx", args = ["-y", "pkg"] }\n';
  const inlineParsed = parseTomlMcpServers(inlineContainer);
  assert.equal(inlineParsed.ok, true);
  assert.equal(inlineParsed.servers.bar.command, 'npx');
  assert.equal(inlineParsed.servers.bar.writable, false);
  assert.throws(() => toggleTomlMcpServer(inlineContainer, 'bar', false), TomlEditError);

  const duplicate = '[mcp_servers.dup]\ncommand = "a"\n[mcp_servers.dup]\ncommand = "b"\n';
  const dupParsed = parseTomlMcpServers(duplicate);
  assert.equal(dupParsed.writable, false);
  assert.throws(() => deleteTomlMcpServer(duplicate, 'dup'), TomlEditError);
});

test('mcp-file-io: enforces optimistic locking (sanitized 409), per-file serialization, mode tightening, and rejects dangling symlinks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-file-io-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const cfg = join(root, 'config.json');
  const absentSnap = readConfigFileSnapshot(cfg);
  assert.equal(absentSnap.exists, false);
  assert.equal(absentSnap.fingerprint, ABSENT_FINGERPRINT);

  // Create file atomically with 0600 permissions
  const created = await updateConfigFileAtomic(cfg, {
    expectedFingerprint: ABSENT_FINGERPRINT,
    transform: () => '{"mcpServers":{"a":{"command":"node"}},"secret":"SUPER_SECRET_VALUE"}\n',
  });
  assert.notEqual(created.fingerprint, ABSENT_FINGERPRINT);
  assert.equal(statSync(cfg).mode & 0o777, 0o600);

  // External concurrent edit causes sanitized 409 (no raw secret leaked in error!)
  writeFileSync(cfg, '{"mcpServers":{"a":{"command":"node"}},"secret":"SUPER_SECRET_VALUE_V2"}\n', { mode: 0o600 });
  await assert.rejects(
    () => updateConfigFileAtomic(cfg, {
      expectedFingerprint: created.fingerprint,
      transform: () => '{}',
    }),
    err => err instanceof McpFileConflictError && err.status === 409 && !err.message.includes('SUPER_SECRET_VALUE'),
  );

  // Verify callback failure aborts cleanly without touching disk
  const snapV2 = readConfigFileSnapshot(cfg);
  await assert.rejects(
    () => updateConfigFileAtomic(cfg, {
      expectedFingerprint: snapV2.fingerprint,
      transform: () => 'BROKEN',
      verify: () => { throw new Error('invariant failed'); },
    }),
    /invariant failed/,
  );
  assert.equal(readConfigFileSnapshot(cfg).fingerprint, snapV2.fingerprint);

  // Symlink alias shares lock with real file and preserves target symlink resolution
  const alias = join(root, 'alias.json');
  symlinkSync(cfg, alias);
  const events = [];
  await Promise.all([
    updateConfigFileAtomic(cfg, {
      transform: latest => {
        events.push('first-start');
        const obj = JSON.parse(latest.content);
        obj.first = true;
        return `${JSON.stringify(obj)}\n`;
      },
    }),
    updateConfigFileAtomic(alias, {
      transform: latest => {
        events.push('second-start');
        const obj = JSON.parse(latest.content);
        obj.second = true;
        return `${JSON.stringify(obj)}\n`;
      },
    }),
  ]);
  const finalObj = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.equal(finalObj.first, true);
  assert.equal(finalObj.second, true);

  // Dangling symlink is rejected
  const dangling = join(root, 'dangling.json');
  symlinkSync(join(root, 'does-not-exist.json'), dangling);
  assert.throws(() => readConfigFileSnapshot(dangling), err => err instanceof McpFileIoError && err.status === 400);
});

test('cli-scanner: creating MCP-only ~/.claude.json or preset config does not falsely report hostAuthDetected=oauth', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cli-scanner-mcp-auth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  const homeDir = join(root, 'home');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(homeDir, '.qwen'), { recursive: true });

  const claudeBin = join(binDir, 'claude');
  writeFileSync(claudeBin, '#!/bin/sh\necho "2.1.311 (Claude Code)"\n', { mode: 0o755 });
  chmodSync(claudeBin, 0o755);
  const qwenBin = join(binDir, 'qwen');
  writeFileSync(qwenBin, '#!/bin/sh\necho "0.5.0"\n', { mode: 0o755 });
  chmodSync(qwenBin, 0o755);

  // MCP-only ~/.claude.json and ~/.qwen/settings.json without any OAuth state
  writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: { context7: { command: 'npx' } } }));
  writeFileSync(join(homeDir, '.qwen', 'settings.json'), JSON.stringify({ mcpServers: { context7: { command: 'npx' } } }));

  const scanner = new CliScanner({
    env: { PATH: binDir, HOME: homeDir },
    platform: 'linux',
    includeMacAppBundles: false,
  });

  const results = await scanner.scan(['claude-code', 'qwen-code'], { force: true });
  assert.equal(results.find(r => r.engine === 'claude-code')?.hostAuthDetected, 'none');
  assert.equal(results.find(r => r.engine === 'qwen-code')?.hostAuthDetected, 'none');

  // Once oauthAccount is present in ~/.claude.json, scanner accurately detects oauth
  writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
    mcpServers: { context7: { command: 'npx' } },
    oauthAccount: { accountUuid: 'acct-1' },
  }));
  const afterLogin = await scanner.scan(['claude-code'], { force: true });
  assert.equal(afterLogin[0]?.hostAuthDetected, 'oauth');
});

test('review regressions (P0-01, P1-03, P1-05, P1-07, P1-11, P1-12): prototype pollution, TOML comments/arrays/multiline, 0600 tighten, 2MiB limit, Goose/Qwen/Claude auth', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-review-reg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // P0-01: Malicious TOML with __proto__ / constructor keys must NEVER pollute Object.prototype
  const protoRes = parseTomlMcpServers('[__proto__.polluted]\nevil = "yes"\n[mcp_servers.__proto__]\ncommand = "bad"\n');
  assert.equal(protoRes.ok, false);
  assert.equal(protoRes.writable, false);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);

  // P1-03: Broken TOML never leaks raw secret snippets into error/readOnlyReason
  const SECRET = 'TOP_SECRET_MARKER_99991';
  const brokenToml = parseTomlMcpServers(`[mcp_servers.a]\ncommand = "npx"\nbad_token = "${SECRET}\n`);
  assert.equal(brokenToml.ok, false);
  assert.equal((brokenToml.error ?? '').includes(SECRET), false);
  assert.equal((brokenToml.readOnlyReason ?? '').includes(SECRET), false);

  // P1-07: Inline table duplicate keys degrade file to readonly
  const dupInline = parseTomlMcpServers('[mcp_servers.a]\ncommand = "npx"\nenv = { A = "1", A = "2" }\n');
  assert.equal(dupInline.ok, true);
  assert.equal(dupInline.writable, false);

  // P1-07: Next-section leading comment & unrelated multiline blank lines survive edit/delete intact
  const commentedToml = [
    '[notes]',
    'body = """',
    'para1',
    '',
    '',
    'para2',
    '"""',
    '',
    '[mcp_servers.target]',
    'command = "npx"',
    'args = ["-y", "pkg"]',
    '',
    '# Leading comment belonging to next section!',
    '[unrelated_section]',
    'flag = true',
    '',
  ].join('\n');
  const edited = upsertTomlMcpServer(commentedToml, 'target', {
    enabled: true,
    command: 'uvx',
    args: ['pkg2'],
  });
  assert.match(edited, /# Leading comment belonging to next section!\n\[unrelated_section\]/);
  assert.match(edited, /para1\n\n\npara2/);
  const deleted = deleteTomlMcpServer(edited, 'target');
  assert.match(deleted, /# Leading comment belonging to next section!\n\[unrelated_section\]/);
  assert.match(deleted, /para1\n\n\npara2/);

  // P1-07: Array-of-tables subtable under target server degrades cleanly to readonly
  const arrSubtable = parseTomlMcpServers('[mcp_servers.arr]\ncommand = "npx"\n[[mcp_servers.arr.hooks]]\nname = "h1"\n');
  assert.equal(arrSubtable.ok, true);
  assert.equal(arrSubtable.servers.arr?.writable, false);

  // P1-05: Existing 0644 file is tightened to 0600 on atomic write; out-of-root symlink rejected 403
  const trustedDir = join(root, 'trusted');
  const outsideDir = join(root, 'outside');
  mkdirSync(trustedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const cfg644 = join(trustedDir, 'mcp.json');
  writeFileSync(cfg644, '{"mcpServers":{}}\n', { mode: 0o644 });
  chmodSync(cfg644, 0o644);
  await updateConfigFileAtomic(cfg644, {
    allowedRoots: [trustedDir],
    transform: () => '{"mcpServers":{"a":{"command":"npx"}}}\n',
  });
  assert.equal(statSync(cfg644).mode & 0o777, 0o600, 'existing 0644 config must be tightened to 0600');

  const outsideFile = join(outsideDir, 'proj.json');
  writeFileSync(outsideFile, '{"mcpServers":{}}\n');
  const escapeLink = join(trustedDir, 'escape.json');
  symlinkSync(outsideFile, escapeLink);
  await assert.rejects(
    () => updateConfigFileAtomic(escapeLink, {
      allowedRoots: [trustedDir],
      transform: () => '{"mcpServers":{"x":{"command":"npx"}}}\n',
    }),
    err => err instanceof McpFileIoError && err.status === 403,
  );

  // P1-11: Output exceeding maxBytes fails 413 BEFORE mutating disk
  const smallBefore = readFileSync(cfg644, 'utf8');
  await assert.rejects(
    () => updateConfigFileAtomic(cfg644, {
      maxBytes: 128,
      transform: () => 'x'.repeat(256),
    }),
    err => err instanceof McpFileIoError && err.status === 413,
  );
  assert.equal(readFileSync(cfg644, 'utf8'), smallBefore, '413 must abort before touching disk');

  // P1-12: Goose MCP-only YAML, Claude onboarding-only JSON, Qwen theme+MCP JSON must NEVER report oauth
  const homeDir = join(root, 'auth-home');
  const binDir = join(root, 'auth-bin');
  mkdirSync(join(homeDir, '.config', 'goose'), { recursive: true });
  mkdirSync(join(homeDir, '.qwen'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const [name, ver] of [['claude', '2.1.311'], ['qwen', '0.5.0'], ['goose', '1.0.0']]) {
    const bin = join(binDir, name);
    writeFileSync(bin, `#!/bin/sh\necho "${ver}"\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
  }
  writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, userID: 'anon-1', mcpServers: {} }));
  writeFileSync(join(homeDir, '.qwen', 'settings.json'), JSON.stringify({ theme: 'dark', mcpServers: { c7: { command: 'npx' } } }));
  writeFileSync(join(homeDir, '.config', 'goose', 'config.yaml'), 'extensions:\n  c7:\n    type: stdio\n    cmd: npx\n    enabled: true\n');

  const scanner = new CliScanner({ env: { PATH: binDir, HOME: homeDir }, platform: 'linux', includeMacAppBundles: false });
  const scanRes = await scanner.scan(['claude-code', 'qwen-code', 'goose'], { force: true });
  assert.equal(scanRes.find(r => r.engine === 'claude-code')?.hostAuthDetected, 'none');
  assert.equal(scanRes.find(r => r.engine === 'qwen-code')?.hostAuthDetected, 'none');
  assert.equal(scanRes.find(r => r.engine === 'goose')?.hostAuthDetected, 'none');
});

test('round 2 regressions (P1-R02, P1-R11, P1-R15, P2-R08): multi-level missing parent symlink, strict 0400 mode, TOML scalar/comment fidelity, toString name, Goose/Qwen/Codex auth', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-r2-toml-io-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // P1-R02: Multi-level non-existent parent path traversing an ancestor symlink outside allowedRoots MUST be blocked 403
  const trusted = join(root, 'trusted');
  const outside = join(root, 'outside');
  mkdirSync(trusted, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(trusted, 'linked-ancestor'));
  const deepEscape = join(trusted, 'linked-ancestor', 'missing-a', 'missing-b', 'mcp.json');
  await assert.rejects(
    () => updateConfigFileAtomic(deepEscape, {
      expectedFingerprint: ABSENT_FINGERPRINT,
      allowedRoots: [trusted],
      transform: () => '{"mcpServers":{}}\n',
    }),
    err => err instanceof McpFileIoError && err.status === 403,
  );

  // Bonus detail: existing owner-readonly file (0400) must NOT be widened to 0600 or overwritten
  const readonlyFile = join(trusted, 'ro.json');
  writeFileSync(readonlyFile, '{"mcpServers":{}}\n', { mode: 0o400 });
  chmodSync(readonlyFile, 0o400);
  await assert.rejects(
    () => updateConfigFileAtomic(readonlyFile, {
      allowedRoots: [trusted],
      transform: () => '{"mcpServers":{"x":{"command":"npx"}}}\n',
    }),
    err => err instanceof McpFileIoError && err.status === 403,
  );
  chmodSync(readonlyFile, 0o600);

  // P1-R11: TOML datetime literal, 10.0 float, big integer > MAX_SAFE_INTEGER, and inner comments survive upsert losslessly
  const precisionToml = [
    '[mcp_servers.precision]',
    '# inner server comment',
    'command = "npx"',
    'args = ["-y", "pkg"]',
    'created_at = 2026-12-26T02:00:00Z',
    'timeout = 10.0',
    'snowflake_id = 9007199254740993',
    'note = """',
    '# inside multiline string not standalone',
    '"""',
    '',
  ].join('\n');
  const afterPrecision = upsertTomlMcpServer(precisionToml, 'precision', {
    enabled: false,
    command: 'uvx',
    args: ['pkg2'],
  });
  assert.match(afterPrecision, /# inner server comment/);
  assert.match(afterPrecision, /created_at = 2026-12-26T02:00:00Z/);
  assert.match(afterPrecision, /timeout = 10\.0/);
  assert.match(afterPrecision, /snowflake_id = 9007199254740993/);
  // Must NOT duplicate the `# inside multiline string` line outside the multiline string
  assert.equal((afterPrecision.match(/# inside multiline string/g) ?? []).length, 1);

  // P1-R11: Mixed-type args array degrades server cleanly to readonly
  const mixedArgs = '[mcp_servers.mixed]\ncommand = "npx"\nargs = ["-y", 42]\n';
  const parsedMixed = parseTomlMcpServers(mixedArgs);
  assert.equal(parsedMixed.ok, true);
  assert.equal(parsedMixed.servers.mixed.writable, false);
  assert.throws(() => upsertTomlMcpServer(mixedArgs, 'mixed', { command: 'npx' }), TomlEditError);

  // P2-R08: Valid server named "toString" can be created in empty config without hitting Object.prototype.toString
  const createdToString = upsertTomlMcpServer('', 'toString', {
    enabled: true,
    command: 'npx',
    args: ['-y', 'pkg'],
  });
  const parsedToString = parseTomlMcpServers(createdToString);
  assert.equal(parsedToString.ok, true);
  assert.equal(parsedToString.servers.toString?.command, 'npx');

  // P1-R15: Goose local provider, Qwen auth.loggedIn=false / empty token, Codex [mcp_servers.x.env] base_url must NOT report auth/relay
  const homeDir = join(root, 'r2-auth-home');
  const binDir = join(root, 'r2-auth-bin');
  mkdirSync(join(homeDir, '.config', 'goose'), { recursive: true });
  mkdirSync(join(homeDir, '.qwen'), { recursive: true });
  mkdirSync(join(homeDir, '.codex'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const [name, ver] of [['goose', '1.0.0'], ['qwen', '0.5.0'], ['codex', '0.9.0']]) {
    const bin = join(binDir, name);
    writeFileSync(bin, `#!/bin/sh\necho "${ver}"\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
  }
  writeFileSync(join(homeDir, '.config', 'goose', 'config.yaml'), 'GOOSE_PROVIDER: ollama\nextensions:\n  fetch:\n    type: stdio\n    cmd: uvx\n');
  writeFileSync(join(homeDir, '.qwen', 'settings.json'), JSON.stringify({ auth: { loggedIn: false, token: '' }, theme: 'dark' }));
  writeFileSync(join(homeDir, '.codex', 'config.toml'), '[mcp_servers.foo]\ncommand = "npx"\n[mcp_servers.foo.env]\nbase_url = "https://mcp.local/v1"\n');

  const scanner = new CliScanner({ env: { PATH: binDir, HOME: homeDir }, platform: 'linux', includeMacAppBundles: false });
  const r2Scan = await scanner.scan(['goose', 'qwen-code', 'codex'], { force: true });
  assert.equal(r2Scan.find(r => r.engine === 'goose')?.hostAuthDetected, 'none');
  assert.equal(r2Scan.find(r => r.engine === 'qwen-code')?.hostAuthDetected, 'none');
  assert.equal(r2Scan.find(r => r.engine === 'codex')?.hostAuthDetected, 'none');
});

test('round 3 regressions (P1-01, P1-14, P1-15, P2-02): lock path drift & mid-write chmod 0400, TomlRawScalar Symbol brand, full TOML trivia/comments, Qwen/Codex auth false positives', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-r3-toml-io-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // P1-01a: Symlink retargeting inside lock (A -> identical-content 0400 B in project dir) MUST be aborted before rename
  const userDir = join(root, 'user');
  const projDir = join(root, 'proj');
  mkdirSync(userDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  const fileA = join(userDir, 'a.json');
  const fileB = join(projDir, 'b.json');
  const linkPath = join(userDir, 'mcp.json');
  const sameContent = '{"mcpServers":{}}\n';
  writeFileSync(fileA, sameContent, { mode: 0o600 });
  writeFileSync(fileB, sameContent, { mode: 0o400 });
  chmodSync(fileB, 0o400);
  symlinkSync(fileA, linkPath);
  await assert.rejects(
    () => updateConfigFileAtomic(linkPath, {
      allowedRoots: [root],
      forbiddenRoots: [projDir],
      transform: () => {
        rmSync(linkPath);
        symlinkSync(fileB, linkPath);
        return '{"mcpServers":{"x":{"command":"npx"}}}\n';
      },
    }),
    err => (err instanceof McpFileConflictError && err.status === 409) || (err instanceof McpFileIoError && err.status === 403),
  );
  assert.equal(readFileSync(fileB, 'utf8'), sameContent, 'fileB must remain untouched');
  chmodSync(fileB, 0o600);

  // P1-01b: Mid-write chmod from 0600 -> 0400 MUST abort before rename
  const targetChmod = join(userDir, 'chmod-race.json');
  writeFileSync(targetChmod, sameContent, { mode: 0o600 });
  await assert.rejects(
    () => updateConfigFileAtomic(targetChmod, {
      allowedRoots: [userDir],
      transform: () => {
        chmodSync(targetChmod, 0o400);
        return '{"mcpServers":{"x":{"command":"npx"}}}\n';
      },
    }),
    err => err instanceof McpFileIoError && err.status === 403,
  );
  assert.equal(readFileSync(targetChmod, 'utf8'), sameContent);
  chmodSync(targetChmod, 0o600);

  // P1-14: Legitimate TOML table with __tomlType / __tomlRaw + business fields must NOT be confused with internal TomlRawScalar
  const spoofToml = [
    '[mcp_servers.spoof]',
    'command = "npx"',
    'meta = { __tomlType = "float", __tomlRaw = "10.0", biz = "keep-me" }',
    '',
  ].join('\n');
  const afterSpoof = upsertTomlMcpServer(spoofToml, 'spoof', { enabled: false, command: 'uvx' });
  const parsedSpoof = parseTomlMcpServers(afterSpoof);
  assert.equal(parsedSpoof.ok, true);
  assert.equal(parsedSpoof.servers.spoof.extraFields?.meta?.biz, 'keep-me');
  assert.equal(parsedSpoof.servers.spoof.extraFields?.meta?.__tomlRaw, '10.0');

  // P2-02: Preserve header trailing comments, field trailing comments, untouched multiline array comments, and .env subtable comments
  const richComments = [
    '[mcp_servers.rich] # header comment',
    '# body standalone comment',
    'command = "npx" # cmd comment',
    'args = [',
    '  "-y", # inside array comment',
    '  "pkg-a",',
    '] # args trailing',
    '',
    '[mcp_servers.rich.env] # env header comment',
    '# env body comment',
    'KEY1 = "val1" # key1 comment',
    '',
  ].join('\n');
  const afterRich = upsertTomlMcpServer(richComments, 'rich', {
    enabled: true,
    command: 'uvx',
    args: ['-y', 'pkg-a'],
    env: { KEY1: 'val1-updated', KEY2: 'val2' },
  });
  assert.match(afterRich, /\[mcp_servers\.rich\] # header comment/);
  assert.match(afterRich, /# body standalone comment/);
  assert.match(afterRich, /command = "uvx" # cmd comment/);
  assert.match(afterRich, /# inside array comment/);
  assert.match(afterRich, /\] # args trailing/);
  assert.match(afterRich, /\[mcp_servers\.rich\.env\] # env header comment/);
  assert.match(afterRich, /# env body comment/);
  assert.match(afterRich, /KEY1 = "val1-updated" # key1 comment/);

  // P1-15: Qwen loggedIn=false + path + selectedAuthType; Codex MCP multiline fake section & empty base_url -> all return none
  const homeDir = join(root, 'r3-auth-home');
  const binDir = join(root, 'r3-auth-bin');
  mkdirSync(join(homeDir, '.qwen'), { recursive: true });
  mkdirSync(join(homeDir, '.codex'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const [name, ver] of [['qwen', '0.5.0'], ['codex', '0.9.0']]) {
    const bin = join(binDir, name);
    writeFileSync(bin, `#!/bin/sh\necho "${ver}"\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
  }
  writeFileSync(join(homeDir, '.qwen', 'settings.json'), JSON.stringify({
    selectedAuthType: 'oauth',
    auth: { loggedIn: false, token: '', path: '/tmp/foo' },
  }));
  writeFileSync(join(homeDir, '.codex', 'config.toml'), [
    'base_url = ""',
    '[mcp_servers.trick]',
    'command = "npx"',
    'note = """',
    '[model_providers.fake]',
    'base_url = "https://fake.relay.invalid/v1"',
    '"""',
    '',
  ].join('\n'));
  const scanner = new CliScanner({ env: { PATH: binDir, HOME: homeDir }, platform: 'linux', includeMacAppBundles: false });
  const r3Scan = await scanner.scan(['qwen-code', 'codex'], { force: true });
  assert.equal(r3Scan.find(r => r.engine === 'qwen-code')?.hostAuthDetected, 'none');
  assert.equal(r3Scan.find(r => r.engine === 'codex')?.hostAuthDetected, 'none');
});

test('round 4 regressions (P1-R4-02, P1-R4-12, P2-R4-01, P2-R4-03): ..cache path boundary, dangling symlink canonicalization, 0600->0640 chmod 409, TOML inline/empty-args/deep-subtable comments, and Claude/Qwen/Codex auth false positives', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-toml-io-r4-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // P1-R4-02: ..cache inside project root MUST be inside root, while ../outside escapes; resolveCanonicalPath resolves dirs & dangling symlinks
  const projDir = join(root, 'proj');
  mkdirSync(join(projDir, '..cache'), { recursive: true });
  assert.equal(isPathWithinRoot(join(projDir, '..cache', 'mcp.json'), projDir), true, '..cache must be recognized inside projDir');
  assert.equal(isPathWithinRoot(join(projDir, '..', 'outside.json'), projDir), false, '../outside must NOT be inside projDir');
  const absentTarget = join(root, 'absent-home', '.claude.json');
  mkdirSync(join(root, 'absent-home'), { recursive: true });
  const danglingLink = join(projDir, '.mcp.json');
  symlinkSync(absentTarget, danglingLink);
  assert.equal(resolveCanonicalPath(danglingLink), resolveCanonicalPath(absentTarget), 'dangling symlink must resolve to canonical absent target');
  assert.equal(resolveCanonicalPath(projDir), resolveCanonicalPath(join(projDir, '.')), 'existing directory must resolve without throwing');

  // P2-R4-01: Mid-write chmod from 0600 -> 0640 MUST return 409 McpFileConflictError
  const userDir = join(root, 'u-r4');
  mkdirSync(userDir, { recursive: true });
  const chmodTarget = join(userDir, 'perm-drift.json');
  const initialJson = '{"mcpServers":{}}\n';
  writeFileSync(chmodTarget, initialJson, { mode: 0o600 });
  await assert.rejects(
    () => updateConfigFileAtomic(chmodTarget, {
      allowedRoots: [userDir],
      transform: () => {
        chmodSync(chmodTarget, 0o640);
        return '{"mcpServers":{"x":{"command":"npx"}}}\n';
      },
    }),
    err => err instanceof McpFileConflictError && err.status === 409,
  );
  assert.equal(readFileSync(chmodTarget, 'utf8'), initialJson);

  // P2-R4-03: Preserve TOML inline env trailing comment, untouched empty args comment, and multi-level nested subtable comments
  const deepToml = [
    '[mcp_servers.deep]',
    'command = "npx"',
    'args = [',
    '  # keep empty args comment',
    ']',
    'env = { A = "1" } # inline env comment',
    '',
    '[mcp_servers.deep.outer] # outer hdr comment',
    '# outer body comment',
    'k1 = "v1" # k1 comment',
    '',
    '[mcp_servers.deep.outer.inner] # inner hdr comment',
    '# inner body comment',
    'k2 = "v2" # k2 comment',
    '',
  ].join('\n');
  const afterDeep = upsertTomlMcpServer(deepToml, 'deep', {
    enabled: true,
    command: 'uvx',
    args: [],
    env: { A: '1' },
  });
  assert.match(afterDeep, /# keep empty args comment/);
  assert.match(afterDeep, /\[mcp_servers\.deep\.env\] # inline env comment/);
  assert.match(afterDeep, /\[mcp_servers\.deep\.outer\] # outer hdr comment/);
  assert.match(afterDeep, /# outer body comment/);
  assert.match(afterDeep, /k1 = "v1" # k1 comment/);
  assert.match(afterDeep, /\[mcp_servers\.deep\.outer\.inner\] # inner hdr comment/);
  assert.match(afterDeep, /# inner body comment/);
  assert.match(afterDeep, /k2 = "v2" # k2 comment/);

  // P1-R4-12: Claude oauthAccount.loggedIn=false + accountUuid/path; Qwen auth:"oauth" & session:true; Codex base_url="none" & unused provider -> ALL return none
  const homeDir = join(root, 'r4-auth-home');
  const binDir = join(root, 'r4-auth-bin');
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  mkdirSync(join(homeDir, '.qwen'), { recursive: true });
  mkdirSync(join(homeDir, '.codex'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const [name, ver] of [['claude', '2.1.0'], ['qwen', '0.5.0'], ['codex', '0.9.0']]) {
    const bin = join(binDir, name);
    writeFileSync(bin, `#!/bin/sh\necho "${ver}"\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
  }
  writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
    oauthAccount: { loggedIn: false, accountUuid: 'u-123', path: '/tmp/stale' },
  }));
  writeFileSync(join(homeDir, '.claude', 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'none' },
  }));
  writeFileSync(join(homeDir, '.qwen', 'settings.json'), JSON.stringify({
    auth: 'oauth',
    session: true,
  }));
  writeFileSync(join(homeDir, '.codex', 'config.toml'), [
    'base_url = "none"',
    'model_provider = "openai"',
    '[model_providers.unused_relay]',
    'base_url = "https://unused.relay.invalid/v1"',
    '',
  ].join('\n'));
  const scanner = new CliScanner({ env: { PATH: binDir, HOME: homeDir }, platform: 'linux', includeMacAppBundles: false });
  const scan1 = await scanner.scan(['claude-code', 'qwen-code', 'codex'], { force: true });
  assert.equal(scan1.find(r => r.engine === 'claude-code')?.hostAuthDetected, 'none');
  assert.equal(scan1.find(r => r.engine === 'qwen-code')?.hostAuthDetected, 'none');
  assert.equal(scan1.find(r => r.engine === 'codex')?.hostAuthDetected, 'none');

  // Codex with custom model_provider whose base_url is "none" must also return none
  writeFileSync(join(homeDir, '.codex', 'config.toml'), [
    'model_provider = "custom"',
    '[model_providers.custom]',
    'base_url = "none"',
    '',
  ].join('\n'));
  const scan2 = await scanner.scan(['codex'], { force: true });
  assert.equal(scan2.find(r => r.engine === 'codex')?.hostAuthDetected, 'none');
});

test('round 5 regressions (P1-R5-03, P1-R5-05, P2-R5-02): TOML mixed transport readonly, empty inline env/extra inline table/dotted field comments, and dedicated auth files empty/{}/loggedIn:false', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-toml-io-r5-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // P1-R5-03: Codex TOML with mixed stdio + remote fields must degrade to readonly
  const mixedToml = [
    '[mcp_servers.mixed1]',
    'command = "npx"',
    'url = "https://mcp.example.com/v1"',
    '',
    '[mcp_servers.mixed2]',
    'command = "npx"',
    '[mcp_servers.mixed2.http_headers]',
    'X-A = "1"',
    '',
    '[mcp_servers.mixed3]',
    'url = "https://mcp.example.com/v1"',
    'args = ["-y"]',
    '',
  ].join('\n');
  const parsedMixed = parseTomlMcpServers(mixedToml);
  assert.equal(parsedMixed.ok, true);
  assert.equal(parsedMixed.servers.mixed1?.writable, false);
  assert.equal(parsedMixed.servers.mixed2?.writable, false);
  assert.equal(parsedMixed.servers.mixed3?.writable, false);

  // P2-R5-02: Preserve empty inline env = {} # comment, unknown inline extra table # comment, and dotted field # comment
  const triviaToml = [
    '[mcp_servers.triv]',
    'command = "npx"',
    'env = {} # empty env comment',
    'meta = { a = 1, b = "two" } # inline meta comment',
    'ext.note = "hello" # dotted note comment',
    '',
  ].join('\n');
  const afterTriv = upsertTomlMcpServer(triviaToml, 'triv', { enabled: true, command: 'uvx' });
  assert.match(afterTriv, /env = \{\} # empty env comment/);
  assert.match(afterTriv, /meta = \{ a = 1, b = "two" \} # inline meta comment/);
  assert.match(afterTriv, /note = "hello" # dotted note comment/);
  const reParsedTriv = parseTomlMcpServers(afterTriv);
  assert.equal(reParsedTriv.ok, true);
  assert.equal(reParsedTriv.servers.triv?.extraFields?.meta?.b, 'two');
  assert.equal(reParsedTriv.servers.triv?.extraFields?.ext?.note, 'hello');

  // P1-R5-05: Claude .credentials.json & Codex auth.json empty / {} / loggedIn:false / malformed MUST return none
  const homeDir = join(root, 'r5-auth-home');
  const binDir = join(root, 'r5-auth-bin');
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  mkdirSync(join(homeDir, '.codex'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const [name, ver] of [['claude', '2.1.0'], ['codex', '0.9.0']]) {
    const bin = join(binDir, name);
    writeFileSync(bin, `#!/bin/sh\necho "${ver}"\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
  }
  const scanner = new CliScanner({ env: { PATH: binDir, HOME: homeDir }, platform: 'linux', includeMacAppBundles: false });
  writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ oauthAccount: { loggedIn: false, accountUuid: 'u1' } }));

  for (const content of ['', '   \n', '{}', '{"loggedIn":false}', '{"loggedIn":false,"access_token":"stale"}', '{bad json']) {
    writeFileSync(join(homeDir, '.claude', '.credentials.json'), content);
    writeFileSync(join(homeDir, '.codex', 'auth.json'), content);
    const res = await scanner.scan(['claude-code', 'codex'], { force: true });
    assert.equal(res.find(r => r.engine === 'claude-code')?.hostAuthDetected, 'none', `Claude .credentials.json=${JSON.stringify(content)} must be none`);
    assert.equal(res.find(r => r.engine === 'codex')?.hostAuthDetected, 'none', `Codex auth.json=${JSON.stringify(content)} must be none`);
  }

  // Positive control: valid OAuth credentials return 'oauth'
  writeFileSync(join(homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'real-tok' } }));
  writeFileSync(join(homeDir, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'real-tok', id_token: 'real-id' } }));
  const posRes = await scanner.scan(['claude-code', 'codex'], { force: true });
  assert.equal(posRes.find(r => r.engine === 'claude-code')?.hostAuthDetected, 'oauth');
  assert.equal(posRes.find(r => r.engine === 'codex')?.hostAuthDetected, 'oauth');
});
