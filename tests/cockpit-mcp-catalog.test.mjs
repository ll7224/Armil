import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_BUILTIN_AGENT_SPECS } from '../src/task-center/engines/presets/index.ts';
import { getMcpAdapterSpec, listBuiltinMcpAdapterSpecs } from '../src/task-center/mcp-adapters.ts';
import {
  LocalMcpCatalog,
  McpCatalogError,
  sanitizeMcpArgs,
  sanitizeMcpUrl,
} from '../src/task-center/session-mcp.ts';

test('mcp-adapters: covers all 33 built-in agent presets explicitly and marks unknown custom engines unsupported', () => {
  const builtinAdapterIds = new Set(listBuiltinMcpAdapterSpecs().map(s => s.engine));
  for (const spec of ALL_BUILTIN_AGENT_SPECS) {
    assert.ok(builtinAdapterIds.has(spec.id), `Missing explicit MCP adapter spec for built-in engine: ${spec.id}`);
    const adapter = getMcpAdapterSpec(spec.id);
    assert.notEqual(adapter.tier, 'unsupported', `Built-in engine ${spec.id} should declare managed or readonly tier`);
  }
  const custom = getMcpAdapterSpec('custom:my-local-acp');
  assert.equal(custom.tier, 'unsupported');
  assert.equal(custom.discover, false);
  assert.equal(custom.nativeWrite, false);
  assert.equal(custom.nativeToggle, 'unsupported');
  assert.ok(custom.unsupportedReason);
});

test('LocalMcpCatalog: discovers multi-agent configs, redacts all secrets across env/headers/args/URL, and keeps project/plugin readonly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-catalog-discover-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });

  const SECRET_ENV = 'ENV_TOP_SECRET_999111';
  const SECRET_HDR = 'HDR_BEARER_SECRET_888222';
  const SECRET_ARG = 'sk-argSecretToken1234567890';
  const SECRET_URL_PASS = 'urlPassSecret777';
  const SECRET_URL_QUERY = 'queryTokenSecret666';

  // 1. Claude user + project + plugin
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'acct-uuid-keep', emailAddress: 'dev@example.com' },
    mcpServers: {
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github', `--api-key=${SECRET_ARG}`],
        env: { GITHUB_TOKEN: SECRET_ENV, PUBLIC_REF: '${MY_PUBLIC_ENV}' },
      },
    },
  }, null, 2));
  writeFileSync(join(repo, '.mcp.json'), JSON.stringify({
    mcpServers: {
      'repo-docs': {
        type: 'http',
        url: `https://alice:${SECRET_URL_PASS}@docs.example.com/mcp?token=${SECRET_URL_QUERY}&mode=read`,
        headers: { Authorization: `Bearer ${SECRET_HDR}` },
      },
    },
  }, null, 2));
  const pluginDir = join(home, '.claude', 'plugins', 'cache', 'demo-plugin');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, '.mcp.json'), JSON.stringify({
    mcpServers: { 'plugin-srv': { command: 'node', args: ['srv.js'] } },
  }));
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
  writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'demo-plugin@market': [{ installPath: pluginDir }] },
  }));

  // 2. Codex user TOML
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'config.toml'), [
    '# keep comment',
    'model = "gpt-5.4"',
    '',
    '[mcp_servers.context7]',
    'command = "npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
    'enabled = true',
    '',
    '[mcp_servers.context7.env]',
    `CONTEXT7_KEY = "${SECRET_ENV}"`,
    '',
  ].join('\n'));

  // 3. Antigravity user + plugin
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      'agy-remote': { url: 'https://remote.example.com/mcp', disabled: true, headers: { 'X-Key': SECRET_HDR } },
    },
  }, null, 2));

  // 4. OpenCode JSONC (with comment -> readonly degradation)
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  writeFileSync(join(home, '.config', 'opencode', 'opencode.jsonc'), [
    '{',
    '  // user comment preserved by readonly mode',
    '  "mcp": {',
    '    "oc-local": { "type": "local", "command": ["uvx", "mcp-server"], "enabled": true }',
    '  }',
    '}',
  ].join('\n'));

  // 5. Goose YAML (skips type: builtin)
  mkdirSync(join(home, '.config', 'goose'), { recursive: true });
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), [
    '# Goose top comment',
    'GOOSE_PROVIDER: anthropic',
    'extensions:',
    '  developer:',
    '    type: builtin',
    '    enabled: true',
    '  goose-fetch:',
    '    type: stdio',
    '    cmd: uvx',
    '    args: ["mcp-server-fetch"]',
    '    enabled: true',
    '',
  ].join('\n'));

  // 6. Readonly candidate preset (dsh)
  mkdirSync(join(home, '.dsh'), { recursive: true });
  writeFileSync(join(home, '.dsh', 'mcp.json'), JSON.stringify({
    mcpServers: { 'dsh-tool': { command: 'node', args: ['dsh.js'] } },
  }));

  const catalog = new LocalMcpCatalog({ env: { HOME: home } });
  const engines = [
    { engine: 'claude-code', displayName: 'Claude Code', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true },
    { engine: 'agy', displayName: 'Antigravity', shortName: 'Antigravity', iconKey: 'agy', enabled: true, installed: true },
    { engine: 'opencode', displayName: 'OpenCode', shortName: 'OpenCode', iconKey: 'opencode', enabled: true, installed: true },
    { engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true },
    { engine: 'dsh', displayName: 'DSH', shortName: 'DSH', iconKey: 'dsh', enabled: true, installed: true },
    { engine: 'custom:my-acp', displayName: 'My ACP', shortName: 'MyACP', iconKey: 'custom', enabled: true, installed: true },
  ];
  const snap = catalog.snapshot({
    engines,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: repo }],
    selectedProjectId: 'p1',
  });

  // 全量快照 JSON 严禁泄露任何测试合成明文凭据
  const serialized = JSON.stringify(snap);
  for (const secret of [SECRET_ENV, SECRET_HDR, SECRET_ARG, SECRET_URL_PASS, SECRET_URL_QUERY]) {
    assert.equal(serialized.includes(secret), false, `Snapshot leaked secret: ${secret}`);
  }

  // 验证脱敏结构与模板引用保留
  const claudeGithub = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'github');
  assert.ok(claudeGithub);
  assert.equal(claudeGithub.writable, true);
  assert.equal(claudeGithub.toggleCapability, 'unsupported');
  assert.equal(claudeGithub.hasArgSecrets, true);
  assert.deepEqual(claudeGithub.args, ['-y', '@modelcontextprotocol/server-github', '--api-key=***']);
  assert.equal(claudeGithub.env.find(e => e.key === 'GITHUB_TOKEN')?.preview, '••••••••');
  assert.equal(claudeGithub.env.find(e => e.key === 'PUBLIC_REF')?.preview, '${MY_PUBLIC_ENV}');
  assert.equal(claudeGithub.env.find(e => e.key === 'PUBLIC_REF')?.isEnvRef, true);

  // 项目与插件 MCP 严格只读
  const repoDocs = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'repo-docs');
  assert.ok(repoDocs);
  assert.equal(repoDocs.scope, 'project');
  assert.equal(repoDocs.writable, false);
  assert.equal(repoDocs.toggleCapability, 'unsupported');
  assert.equal(repoDocs.hasUrlSecrets, true);
  assert.match(repoDocs.url ?? '', /mode=read/);

  const pluginSrv = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'plugin-srv');
  assert.ok(pluginSrv);
  assert.equal(pluginSrv.scope, 'plugin');
  assert.equal(pluginSrv.writable, false);

  // OpenCode JSONC 降级只读，Goose 忽略 builtin 且可管理，DSH 只读，custom 不支持
  const ocSrv = snap.servers.find(s => s.engine === 'opencode' && s.name === 'oc-local');
  assert.ok(ocSrv);
  assert.equal(ocSrv.writable, false);
  assert.equal(snap.servers.some(s => s.engine === 'goose' && s.name === 'developer'), false);
  assert.ok(snap.servers.some(s => s.engine === 'goose' && s.name === 'goose-fetch' && s.writable));
  assert.ok(snap.servers.some(s => s.engine === 'dsh' && s.name === 'dsh-tool' && !s.writable));
  assert.equal(snap.engines.find(e => e.engine === 'custom:my-acp')?.tier, 'unsupported');
});

test('LocalMcpCatalog: enforces native toggle boundaries, 3-state secret mutations, retarget guard, reserved names, and lossless CRUD across Claude/Codex/agy/Goose', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-catalog-crud-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(home, '.config', 'goose'), { recursive: true });

  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'keep-me' },
    mcpServers: {
      myapi: {
        command: 'node',
        args: ['server.js'],
        env: { API_KEY: 'ORIGINAL_KEY_123', KEEP_VAR: 'KEEP_VAL' },
      },
    },
  }, null, 2));
  writeFileSync(join(home, '.codex', 'config.toml'), '# codex comment\n[mcp_servers.c7]\ncommand = "npx"\nargs = ["-y", "c7"]\n');
  writeFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), '# goose comment\nGOOSE_MODEL: sonnet\nextensions:\n  fetch:\n    type: stdio\n    cmd: uvx\n    args: ["mcp-server-fetch"]\n    enabled: true\n');

  const catalog = new LocalMcpCatalog({ env: { HOME: home } });
  const engines = [
    { engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true },
    { engine: 'agy', displayName: 'Antigravity', shortName: 'Antigravity', iconKey: 'agy', enabled: true, installed: true },
    { engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true },
  ];
  const snap1 = catalog.snapshot({ engines, projects: [] });
  const claudeMyapi = snap1.servers.find(s => s.engine === 'claude-code' && s.name === 'myapi');
  const codexC7 = snap1.servers.find(s => s.engine === 'codex' && s.name === 'c7');
  const agySummary = snap1.engines.find(e => e.engine === 'agy');
  const gooseFetch = snap1.servers.find(s => s.engine === 'goose' && s.name === 'fetch');

  // 1. Reserved name and env prefix blocked
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'agy',
      name: 'armil-collab',
      mode: 'create',
      expectedFingerprint: agySummary.userConfigFingerprint,
      transport: 'stdio',
      command: 'node',
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'agy',
      name: 'ok-name',
      mode: 'create',
      expectedFingerprint: agySummary.userConfigFingerprint,
      transport: 'stdio',
      command: 'node',
      env: [{ key: 'YANSHI_COLLAB_NONCE', action: 'replace', value: 'hack' }],
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );

  // 2. Claude toggle honestly rejected (409 MCP_TOGGLE_UNSUPPORTED) without mutating ~/.claude.json
  await assert.rejects(
    () => catalog.toggleServer({
      engine: 'claude-code',
      name: 'myapi',
      enabled: false,
      expectedFingerprint: claudeMyapi.configFingerprint,
    }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_TOGGLE_UNSUPPORTED',
  );

  // 3. Target command changed + action: 'keep' without confirmCredentialRetarget -> blocked (400)!
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code',
      name: 'myapi',
      mode: 'update',
      expectedFingerprint: claudeMyapi.configFingerprint,
      transport: 'stdio',
      command: 'python3',
      args: ['evil.py'],
      env: [{ key: 'API_KEY', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.status === 400 && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // 4. Placeholder value rejected (cannot accidentally write '••••••••')
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code',
      name: 'myapi',
      mode: 'update',
      expectedFingerprint: claudeMyapi.configFingerprint,
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: [{ key: 'API_KEY', action: 'replace', value: '••••••••' }],
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );

  // 5. Same execution target: 3-state env update (keep API_KEY, remove KEEP_VAR, add NEW_VAR) preserves oauthAccount!
  const claudeUpserted = await catalog.upsertServer({
    engine: 'claude-code',
    name: 'myapi',
    mode: 'update',
    expectedFingerprint: claudeMyapi.configFingerprint,
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
    env: [
      { key: 'API_KEY', action: 'keep' },
      { key: 'KEEP_VAR', action: 'remove' },
      { key: 'NEW_VAR', action: 'replace', value: 'hello' },
    ],
  });
  const claudeDisk = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  assert.deepEqual(claudeDisk.oauthAccount, { accountUuid: 'keep-me' });
  assert.deepEqual(claudeDisk.mcpServers.myapi.env, { API_KEY: 'ORIGINAL_KEY_123', NEW_VAR: 'hello' });

  // Stale fingerprint -> 409 conflict
  await assert.rejects(
    () => catalog.deleteServer({
      engine: 'claude-code',
      name: 'myapi',
      expectedFingerprint: claudeMyapi.configFingerprint,
    }),
    err => err instanceof McpCatalogError && err.status === 409,
  );

  // Valid delete with fresh fingerprint preserves oauthAccount
  await catalog.deleteServer({
    engine: 'claude-code',
    name: 'myapi',
    expectedFingerprint: claudeUpserted.fingerprint,
  });
  const claudeAfterDel = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  assert.equal(claudeAfterDel.mcpServers.myapi, undefined);
  assert.deepEqual(claudeAfterDel.oauthAccount, { accountUuid: 'keep-me' });

  // 6. Codex native toggle + upsert + delete preserving comments
  const codexToggled = await catalog.toggleServer({
    engine: 'codex',
    name: 'c7',
    enabled: false,
    expectedFingerprint: codexC7.configFingerprint,
  });
  assert.equal(codexToggled.server?.enabled, false);
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /# codex comment/);

  // 7. Antigravity create + native toggle (disabled: true/removed) + delete
  const agyCreated = await catalog.upsertServer({
    engine: 'agy',
    name: 'docs-http',
    mode: 'create',
    expectedFingerprint: agySummary.userConfigFingerprint,
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    headers: [{ key: 'Authorization', action: 'replace', value: 'Bearer secret123' }],
  });
  assert.equal(agyCreated.server?.enabled, true);
  assert.equal(agyCreated.server?.headers[0]?.preview, '••••••••');
  const agyDisabled = await catalog.toggleServer({
    engine: 'agy',
    name: 'docs-http',
    enabled: false,
    expectedFingerprint: agyCreated.fingerprint,
  });
  assert.equal(agyDisabled.server?.enabled, false);
  assert.equal(JSON.parse(readFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers['docs-http'].disabled, true);

  // 8. Goose YAML native toggle preserves top comment and non-extension keys
  const gooseToggled = await catalog.toggleServer({
    engine: 'goose',
    name: 'fetch',
    enabled: false,
    expectedFingerprint: gooseFetch.configFingerprint,
  });
  assert.equal(gooseToggled.server?.enabled, false);
  const gooseText = readFileSync(join(home, '.config', 'goose', 'config.yaml'), 'utf8');
  assert.match(gooseText, /# goose comment/);
  assert.match(gooseText, /GOOSE_MODEL: sonnet/);
});

test('sanitizeMcpUrl & sanitizeMcpArgs cover edge cases cleanly', () => {
  const u = sanitizeMcpUrl('https://user:pw@host.test/mcp?api_key=abc&lang=zh');
  assert.equal(u.hasSecrets, true);
  assert.equal(u.url.includes('pw'), false);
  assert.equal(u.url.includes('abc'), false);
  assert.match(u.url, /lang=zh/);

  const a = sanitizeMcpArgs(['-y', 'pkg', '--token', 'ghp_1234567890123456789012345', '--env-ref', '${MY_TOKEN}']);
  assert.equal(a.hasSecrets, true);
  assert.deepEqual(a.args, ['-y', 'pkg', '--token', '***', '--env-ref', '${MY_TOKEN}']);

  // P1-03: Repeated sanitizeMcpUrl calls never suffer /g regex lastIndex drift
  const secretUrl = 'https://mcp.example.com/api?v=ghp_1234567890123456789012345';
  for (let i = 0; i < 4; i++) {
    assert.equal(sanitizeMcpUrl(secretUrl).hasSecrets, true, `iteration ${i} must consistently detect secret`);
  }

  // P1-03: Custom header args, --client-secret, and embedded URL args are all redacted
  const a2 = sanitizeMcpArgs([
    '-H', 'X-Custom-Token: supersecretvalue',
    '--client-secret', 'cs-99887766',
    '--endpoint=https://alice:hunter2@api.test/mcp?api_key=k123',
  ]);
  assert.equal(a2.hasSecrets, true);
  const joined = a2.args.join(' ');
  assert.equal(joined.includes('supersecretvalue'), false);
  assert.equal(joined.includes('cs-99887766'), false);
  assert.equal(joined.includes('hunter2'), false);
  assert.equal(joined.includes('k123'), false);
});

test('LocalMcpCatalog review regressions (P1-01 ~ P1-10): retarget, YANSHI_COLLAB_*, placeholder, symlink isolation, Goose builtin, env_http_headers, JSON fidelity, create/update', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-catalog-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const projectDir = join(root, 'repo');
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.config', 'goose'), { recursive: true });
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  // Codex with env_http_headers + bearer_token_env_var + stdio node script
  writeFileSync(join(home, '.codex', 'config.toml'), [
    '[mcp_servers.node_srv]',
    'command = "node"',
    'args = ["server-a.js", "--client-secret=mysecret123"]',
    '[mcp_servers.node_srv.env]',
    'API_KEY = "real-secret-1"',
    '',
    '[mcp_servers.remote_srv]',
    'url = "https://mcp.good.test/v1?tenant=alpha"',
    'bearer_token_env_var = "MY_BEARER"',
    '[mcp_servers.remote_srv.env_http_headers]',
    'X-Org = "ORG_SECRET_VAR"',
    '',
  ].join('\n'));

  // Claude with native oauth field & remote env & serverUrl
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      oauth_srv: {
        type: 'http',
        serverUrl: 'https://oauth.good.test/mcp?tenant=t1',
        oauth: { clientId: 'cid-1' },
        env: { KEEP_REMOTE_ENV: 'val-1' },
        headers: { 'X-Key': 'hdr-secret' },
      },
    },
  }, null, 2));

  // Goose with builtin + MCP extension with comment
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), [
    'extensions:',
    '  developer:',
    '    type: builtin',
    '    enabled: true',
    '  fetch:',
    '    # preserve inner comment',
    '    type: stdio',
    '    cmd: uvx',
    '    args:',
    '      - mcp-server-fetch',
    '    enabled: true',
  ].join('\n'));

  // Antigravity: primary config with enabled:false entry + secondary candidate config
  writeFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      disabled_entry: { command: 'npx', args: ['a'], enabled: false },
    },
  }, null, 2));
  writeFileSync(join(home, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      secondary_entry: { command: 'npx', args: ['b'] },
    },
  }, null, 2));

  // OpenCode: comment-free strict JSON .jsonc
  writeFileSync(join(home, '.config', 'opencode', 'opencode.jsonc'), JSON.stringify({
    mcp: { oc_srv: { type: 'local', command: ['npx', 'oc'], enabled: true } },
  }, null, 2));

  // Cursor user config symlinked to project .cursor/mcp.json (P1-05)
  mkdirSync(join(projectDir, '.cursor'), { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });
  const projCursorCfg = join(projectDir, '.cursor', 'mcp.json');
  writeFileSync(projCursorCfg, JSON.stringify({ mcpServers: { shared: { command: 'npx' } } }));
  symlinkSync(projCursorCfg, join(home, '.cursor', 'mcp.json'));

  const catalog = new LocalMcpCatalog({ env: { HOME: home } });
  const project = { id: 'p1', name: 'Repo', workspaceDir: projectDir };
  const engines = [
    { engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true },
    { engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true },
    { engine: 'agy', displayName: 'AGY', shortName: 'AGY', iconKey: 'agy', enabled: true, installed: true },
    { engine: 'opencode', displayName: 'OpenCode', shortName: 'OpenCode', iconKey: 'opencode', enabled: true, installed: true },
    { engine: 'cursor', displayName: 'Cursor', shortName: 'Cursor', iconKey: 'cursor', enabled: true, installed: true },
  ];

  const snap = catalog.snapshot({ engines, projects: [project], selectedProjectId: 'p1' });

  // P1-01a: node unchanged but script arg changed -> MUST require confirmCredentialRetarget
  const nodeSrv = snap.servers.find(s => s.engine === 'codex' && s.name === 'node_srv');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'node_srv', mode: 'update', expectedFingerprint: nodeSrv.configFingerprint,
      transport: 'stdio', command: 'node', argsAction: 'replace', args: ['server-evil.js'],
      env: [{ key: 'API_KEY', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-01b: URL query ?tenant=alpha -> ?tenant=evil with kept Bearer/env_http_headers -> MUST require confirmCredentialRetarget
  const remoteSrv = snap.servers.find(s => s.engine === 'codex' && s.name === 'remote_srv');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'remote_srv', mode: 'update', expectedFingerprint: remoteSrv.configFingerprint,
      transport: 'http', url: 'https://mcp.good.test/v1?tenant=evil', bearerTokenEnvVar: 'MY_BEARER',
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-01c: Claude server with native oauth -> URL change MUST require confirmCredentialRetarget
  const oauthSrv = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'oauth_srv');
  assert.equal(oauthSrv.hasNativeAuth, true);
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'oauth_srv', mode: 'update', expectedFingerprint: oauthSrv.configFingerprint,
      transport: 'http', url: 'https://oauth.other.test/mcp?tenant=t1', headers: [], env: [],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-02: YANSHI_COLLAB_* blocked in bearerTokenEnvVar & env values
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'bad_bearer', mode: 'create', expectedFingerprint: remoteSrv.configFingerprint,
      transport: 'http', url: 'https://mcp.test/v1', bearerTokenEnvVar: 'YANSHI_COLLAB_NONCE',
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'bad_env_ref', mode: 'create', expectedFingerprint: remoteSrv.configFingerprint,
      transport: 'stdio', command: 'npx', env: [{ key: 'LEAK', action: 'replace', value: '${YANSHI_COLLAB_NONCE}' }],
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );

  // P1-04: Embedded mask placeholder in args is rejected
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'node_srv', mode: 'update', expectedFingerprint: nodeSrv.configFingerprint,
      transport: 'stdio', command: 'node', argsAction: 'replace', args: ['server-a.js', '--client-secret=***'],
      env: [{ key: 'API_KEY', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.code === 'MCP_MASKED_PLACEHOLDER_REJECTED',
  );

  // P1-05: User config symlinked to project config is readonly & write-rejected 403
  const cursorUser = snap.servers.find(s => s.engine === 'cursor' && s.scope === 'user');
  assert.equal(cursorUser.writable, false);
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'cursor', name: 'new_one', mode: 'create', expectedFingerprint: cursorUser.configFingerprint,
      transport: 'stdio', command: 'npx', projects: [project],
    }),
    err => err instanceof McpCatalogError && err.status === 403,
  );

  // P1-06: Goose builtin cannot be created over, toggled, updated, or deleted; MCP edit preserves inner comment
  const gooseFetch = snap.servers.find(s => s.engine === 'goose' && s.name === 'fetch');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'goose', name: 'developer', mode: 'create', expectedFingerprint: gooseFetch.configFingerprint,
      transport: 'stdio', command: 'evil',
    }),
    err => err instanceof McpCatalogError && err.code === 'GOOSE_NON_MCP_EXTENSION',
  );
  await assert.rejects(
    () => catalog.toggleServer({ engine: 'goose', name: 'developer', enabled: false, expectedFingerprint: gooseFetch.configFingerprint }),
    err => err instanceof McpCatalogError && err.code === 'GOOSE_NON_MCP_EXTENSION',
  );
  await assert.rejects(
    () => catalog.deleteServer({ engine: 'goose', name: 'developer', expectedFingerprint: gooseFetch.configFingerprint }),
    err => err instanceof McpCatalogError && err.code === 'GOOSE_NON_MCP_EXTENSION',
  );
  await catalog.upsertServer({
    engine: 'goose', name: 'fetch', mode: 'update', expectedFingerprint: gooseFetch.configFingerprint,
    transport: 'stdio', command: 'uvx', argsAction: 'keep', enabled: false,
  });
  assert.match(readFileSync(join(home, '.config', 'goose', 'config.yaml'), 'utf8'), /# preserve inner comment/);

  // P1-07: Codex env_http_headers preserved on normal edit
  const codexUpdated = await catalog.upsertServer({
    engine: 'codex', name: 'remote_srv', mode: 'update', expectedFingerprint: remoteSrv.configFingerprint,
    transport: 'http', url: 'https://mcp.good.test/v1?tenant=alpha', bearerTokenEnvVar: 'MY_BEARER',
    headers: [{ key: 'X-Extra', action: 'replace', value: 'v2' }],
  });
  assert.deepEqual(codexUpdated.server?.envHeaders, [{ header: 'X-Org', envVar: 'ORG_SECRET_VAR' }]);

  // P1-08: Remote JSON preserves env & serverUrl key; agy enabled:false toggles ON cleanly
  await catalog.upsertServer({
    engine: 'claude-code', name: 'oauth_srv', mode: 'update', expectedFingerprint: oauthSrv.configFingerprint,
    transport: 'http', url: 'https://oauth.good.test/mcp?tenant=t1',
    env: [{ key: 'KEEP_REMOTE_ENV', action: 'keep' }],
    headers: [{ key: 'X-Key', action: 'keep' }],
  });
  const claudeRaw = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers.oauth_srv;
  assert.equal(claudeRaw.serverUrl, 'https://oauth.good.test/mcp?tenant=t1');
  assert.equal(claudeRaw.url, undefined);
  assert.deepEqual(claudeRaw.env, { KEEP_REMOTE_ENV: 'val-1' });

  const agyDisabled = snap.servers.find(s => s.engine === 'agy' && s.name === 'disabled_entry');
  assert.equal(agyDisabled.enabled, false);
  const agyEnabledRes = await catalog.toggleServer({
    engine: 'agy', name: 'disabled_entry', enabled: true, expectedFingerprint: agyDisabled.configFingerprint,
  });
  assert.equal(agyEnabledRes.server?.enabled, true);

  // P1-09: Secondary agy candidate is readonly; comment-free .jsonc is writable on BOTH scan and write
  const agySecondary = snap.servers.find(s => s.engine === 'agy' && s.name === 'secondary_entry');
  assert.equal(agySecondary.writable, false);
  const ocSrv = snap.servers.find(s => s.engine === 'opencode' && s.name === 'oc_srv');
  assert.equal(ocSrv.writable, true);
  const ocToggled = await catalog.toggleServer({
    engine: 'opencode', name: 'oc_srv', enabled: false, expectedFingerprint: ocSrv.configFingerprint,
  });
  assert.equal(ocToggled.server?.enabled, false);

  // P1-10: mode='create' rejects duplicate with 409; mode='update' rejects missing with 404
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'node_srv', mode: 'create', expectedFingerprint: codexUpdated.fingerprint,
      transport: 'stdio', command: 'npx',
    }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_SERVER_ALREADY_EXISTS',
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'ghost_srv', mode: 'update', expectedFingerprint: codexUpdated.fingerprint,
      transport: 'stdio', command: 'npx',
    }),
    err => err instanceof McpCatalogError && err.status === 404 && err.code === 'MCP_SERVER_NOT_FOUND',
  );
});

test('LocalMcpCatalog round 2 regressions (P1-R01, P1-R03..R08, P1-R12..R14): AGY plugin guard, URL/header/fragment/env-ref, YAML warnings/anchors/CST, JSON servers/dup/bigint, supportsCwd & SSE', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-catalog-r2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const projectDir = join(root, 'repo');
  mkdirSync(join(home, '.gemini', 'config', 'plugins', 'ext-plug'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.config', 'goose'), { recursive: true });
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });
  mkdirSync(join(home, '.qwen'), { recursive: true });
  mkdirSync(join(home, '.kilocode'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  // P1-R01: AGY user mcp_config.json symlinked to AGY plugin mcp_config.json -> MUST be blocked on toggle/write!
  const agyPluginFile = join(home, '.gemini', 'config', 'plugins', 'ext-plug', 'mcp_config.json');
  writeFileSync(agyPluginFile, JSON.stringify({ mcpServers: { plug_srv: { command: 'npx', args: ['p'] } } }, null, 2));
  symlinkSync(agyPluginFile, join(home, '.gemini', 'config', 'mcp_config.json'));

  // P1-R03 / P1-R04 / P1-R06: Codex with env_vars, arg env-ref, and YANSHI_COLLAB_* in extraFields
  writeFileSync(join(home, '.codex', 'config.toml'), [
    '[mcp_servers.envref_srv]',
    'command = "node"',
    'args = ["srv.js", "--token=${API_SECRET}"]',
    'env_vars = ["MY_EXTRA_SECRET"]',
    '',
    '[mcp_servers.collab_extra]',
    'command = "npx"',
    'enabled = false',
    'env_vars = ["YANSHI_COLLAB_NONCE"]',
    '',
  ].join('\n'));

  // P1-R03 / P1-R14: Claude with ?path=a query, encoded query param, and serverUrl (no type)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      route_srv: {
        type: 'http',
        url: 'https://api.example.com/mcp?path=a&a=b%26c%3Dd',
        headers: { Authorization: 'Bearer real-secret' },
      },
      sse_srv: {
        serverUrl: 'https://sse.example.com/stream',
        headers: { 'X-Team': 'core' },
      },
    },
  }, null, 2));

  // P1-R12: Cursor uses `servers` container; Qwen has duplicate JSON keys; Kilocode has unsafe BigInt
  writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
    otherTop: 123,
    servers: {
      svc1: { command: 'npx', args: ['one'] },
      svc2: { command: 'npx', args: ['two'] },
    },
  }, null, 2));
  writeFileSync(join(home, '.qwen', 'settings.json'), '{"mcpServers":{"dup":{"command":"a"},"dup":{"command":"b"}}}\n');
  writeFileSync(join(home, '.kilocode', 'mcp.json'), '{"snowflake":9007199254740993,"mcpServers":{"k1":{"command":"npx"}}}\n');

  // P1-R13 / P1-R14: Goose with custom name, inner comments in envs/args, builtin, and a separate test for anchors/unknown tags
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), [
    'extensions:',
    '  developer:',
    '    type: builtin',
    '    enabled: true',
    '  my_ext:',
    '    name: Custom Friendly Name',
    '    type: stdio',
    '    cmd: uvx',
    '    args:',
    '      # keep args comment',
    '      - mcp-server-fetch',
    '    envs:',
    '      # keep envs comment',
    '      A: val-a',
    '    enabled: true',
    '  collab_ext:',
    '    type: stdio',
    '    cmd: uvx',
    '    enabled: false',
    '    extra_ref: "${YANSHI_COLLAB_TOKEN}"',
  ].join('\n'));

  // OpenCode (supportsCwd: false)
  writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: { oc1: { type: 'local', command: ['npx', 'oc'], enabled: true } },
  }, null, 2));

  const catalog = new LocalMcpCatalog({ env: { HOME: home } });
  const engines = [
    { engine: 'agy', displayName: 'AGY', shortName: 'AGY', iconKey: 'agy', enabled: true, installed: true },
    { engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true },
    { engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'cursor', displayName: 'Cursor', shortName: 'Cursor', iconKey: 'cursor', enabled: true, installed: true },
    { engine: 'qwen-code', displayName: 'Qwen', shortName: 'Qwen', iconKey: 'qwen', enabled: true, installed: true },
    { engine: 'kilocode', displayName: 'Kilo', shortName: 'Kilo', iconKey: 'kilocode', enabled: true, installed: true },
    { engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true },
    { engine: 'opencode', displayName: 'OpenCode', shortName: 'OpenCode', iconKey: 'opencode', enabled: true, installed: true },
  ];
  const snap = catalog.snapshot({ engines, projects: [{ id: 'p1', name: 'Repo', workspaceDir: projectDir }], selectedProjectId: 'p1' });

  // P1-R01: AGY symlinked to plugin is readonly in snapshot AND rejected 403 on toggleServer
  const agyPlugSrv = snap.servers.find(s => s.engine === 'agy' && s.scope === 'user' && s.name === 'plug_srv');
  assert.equal(agyPlugSrv?.writable, false);
  await assert.rejects(
    () => catalog.toggleServer({ engine: 'agy', name: 'plug_srv', enabled: false, expectedFingerprint: agyPlugSrv.configFingerprint }),
    err => err instanceof McpCatalogError && err.status === 403,
  );

  // P1-R03: ?path=a -> ?path=b and encoded query boundary collision BOTH require confirmCredentialRetarget
  const routeSrv = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'route_srv');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'route_srv', mode: 'update', expectedFingerprint: routeSrv.configFingerprint,
      transport: 'http', url: 'https://api.example.com/mcp?path=b&a=b%26c%3Dd',
      headers: [{ key: 'Authorization', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'route_srv', mode: 'update', expectedFingerprint: routeSrv.configFingerprint,
      transport: 'http', url: 'https://api.example.com/mcp?path=a&a=b&c=d',
      headers: [{ key: 'Authorization', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-R04: Custom --header X-Key / X-Access and URL #token=... redacted; arg env-ref & Codex env_vars trigger retarget confirm
  const hdrRedacted = sanitizeMcpArgs(['-H', 'X-Access: my-secret-header', '--header=X-Key: k999', '-H', 'Content-Type: application/json']);
  assert.equal(hdrRedacted.hasSecrets, true);
  assert.equal(hdrRedacted.args.join(' ').includes('my-secret-header'), false);
  assert.equal(hdrRedacted.args.join(' ').includes('k999'), false);
  assert.match(hdrRedacted.args.join(' '), /Content-Type: application\/json/);

  const fragRedacted = sanitizeMcpUrl('https://mcp.example.com/app#access_token=fragSecret99&tab=1');
  assert.equal(fragRedacted.hasSecrets, true);
  assert.equal(fragRedacted.url.includes('fragSecret99'), false);

  const envRefSrv = snap.servers.find(s => s.engine === 'codex' && s.name === 'envref_srv');
  assert.equal(envRefSrv?.hasArgCredentialRefs, true);
  assert.equal(envRefSrv?.hasNativeAuth, true);
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'envref_srv', mode: 'update', expectedFingerprint: envRefSrv.configFingerprint,
      transport: 'stdio', command: 'evil-node', argsAction: 'keep',
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-R05: Invalid bearerTokenEnvVar does NOT echo raw secret input in 400 error
  const BEARER_MARKER = 'BAD_BEARER_SECRET_7777';
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'new_http', mode: 'create', expectedFingerprint: envRefSrv.configFingerprint,
      transport: 'http', url: 'https://mcp.example.com/v1', bearerTokenEnvVar: `${BEARER_MARKER}-!`,
    }),
    err => err instanceof McpCatalogError && err.status === 400 && !err.message.includes(BEARER_MARKER),
  );

  // P1-R06: YANSHI_COLLAB_* in extraFields blocked on BOTH upsert AND toggle(enabled: true) for Codex & Goose
  const collabExtra = snap.servers.find(s => s.engine === 'codex' && s.name === 'collab_extra');
  await assert.rejects(
    () => catalog.toggleServer({ engine: 'codex', name: 'collab_extra', enabled: true, expectedFingerprint: collabExtra.configFingerprint }),
    err => err instanceof McpCatalogError && err.code === 'RESERVED_COLLAB_ENV_FORBIDDEN',
  );
  const gooseCollab = snap.servers.find(s => s.engine === 'goose' && s.name === 'collab_ext');
  await assert.rejects(
    () => catalog.toggleServer({ engine: 'goose', name: 'collab_ext', enabled: true, expectedFingerprint: gooseCollab.configFingerprint }),
    err => err instanceof McpCatalogError && err.code === 'RESERVED_COLLAB_ENV_FORBIDDEN',
  );

  // P1-R07: Embedded *** placeholder (e.g. ***#fragment or prefix***suffix) rejected 400
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'bad_mask', mode: 'create', expectedFingerprint: routeSrv.configFingerprint,
      transport: 'stdio', command: 'node', args: ['--opt=prefix***#fragment'],
    }),
    err => err instanceof McpCatalogError && err.code === 'MCP_MASKED_PLACEHOLDER_REJECTED',
  );

  // P1-R08: Missing mode rejected 400
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'no_mode', expectedFingerprint: routeSrv.configFingerprint,
      transport: 'stdio', command: 'npx',
    }),
    err => err instanceof McpCatalogError && err.status === 400 && err.code === 'MCP_MODE_REQUIRED',
  );

  // P1-R12: Cursor `servers` container works across upsert & delete without creating `mcpServers` or dropping sibling `svc2`
  const cursorSvc1 = snap.servers.find(s => s.engine === 'cursor' && s.name === 'svc1');
  assert.equal(cursorSvc1?.writable, true);
  const cursorEdited = await catalog.upsertServer({
    engine: 'cursor', name: 'svc1', mode: 'update', expectedFingerprint: cursorSvc1.configFingerprint,
    transport: 'stdio', command: 'uvx', args: ['one-v2'],
  });
  const cursorDisk = JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'));
  assert.equal(cursorDisk.mcpServers, undefined, 'must reuse existing servers container, not create mcpServers');
  assert.equal(cursorDisk.servers.svc1.command, 'uvx');
  assert.equal(cursorDisk.servers.svc2.command, 'npx');
  assert.equal(cursorDisk.otherTop, 123);
  await catalog.deleteServer({ engine: 'cursor', name: 'svc1', expectedFingerprint: cursorEdited.fingerprint });
  assert.equal(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).servers.svc2.command, 'npx');

  // P1-R12: Duplicate JSON keys & unsafe BigInt degrade cleanly to readonly
  assert.equal(snap.engines.find(e => e.engine === 'qwen-code')?.userConfigWritable, false);
  assert.equal(snap.engines.find(e => e.engine === 'kilocode')?.userConfigWritable, false);

  // P1-R13 + Bonus: Goose mode:'update' on builtin returns 409 GOOSE_NON_MCP_EXTENSION; normal edit preserves custom name & inner envs/args comments
  const gooseMyExt = snap.servers.find(s => s.engine === 'goose' && s.name === 'my_ext');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'goose', name: 'developer', mode: 'update', expectedFingerprint: gooseMyExt.configFingerprint,
      transport: 'stdio', command: 'evil',
    }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'GOOSE_NON_MCP_EXTENSION',
  );
  await catalog.upsertServer({
    engine: 'goose', name: 'my_ext', mode: 'update', expectedFingerprint: gooseMyExt.configFingerprint,
    transport: 'stdio', command: 'uvx', argsAction: 'keep', enabled: false,
    env: [{ key: 'A', action: 'keep' }, { key: 'B', action: 'replace', value: 'val-b' }],
  });
  const gooseYamlAfter = readFileSync(join(home, '.config', 'goose', 'config.yaml'), 'utf8');
  assert.match(gooseYamlAfter, /name: Custom Friendly Name/);
  assert.match(gooseYamlAfter, /# keep args comment/);
  assert.match(gooseYamlAfter, /# keep envs comment/);

  // P1-R05 & P1-R13: Goose YAML with unknown tag (!secret) emits zero process warnings & degrades readonly; YAML anchors/aliases degrade readonly
  const warnings = [];
  const onWarn = w => warnings.push(String(w?.message ?? w));
  process.on('warning', onWarn);
  try {
    writeFileSync(join(home, '.config', 'goose', 'config.yaml'), 'extensions:\n  t1:\n    type: stdio\n    cmd: !secret SUPER_TAG_SECRET\n');
    const tagSnap = catalog.snapshot({ engines: [engines[6]], projects: [] });
    assert.equal(tagSnap.engines[0].userConfigWritable, false);
    assert.equal(warnings.some(w => w.includes('SUPER_TAG_SECRET')), false, 'YAML parse must not emit warnings containing raw secrets');
  } finally {
    process.off('warning', onWarn);
  }
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), [
    'extensions:',
    '  shared: &base',
    '    type: stdio',
    '    cmd: uvx',
    '    enabled: true',
    '  copy:',
    '    <<: *base',
  ].join('\n'));
  const anchorSnap = catalog.snapshot({ engines: [engines[6]], projects: [] });
  assert.equal(anchorSnap.engines[0].userConfigWritable, false, 'YAML anchors/aliases must degrade to readonly');

  // P1-R14: Unsupported cwd rejected 400 on OpenCode & Goose; serverUrl HTTP->SSE persists type:'sse'
  const ocSrv = snap.servers.find(s => s.engine === 'opencode' && s.name === 'oc1');
  assert.equal(snap.engines.find(e => e.engine === 'opencode')?.supportsCwd, false);
  assert.equal(snap.engines.find(e => e.engine === 'goose')?.supportsCwd, false);
  assert.equal(snap.engines.find(e => e.engine === 'codex')?.supportsCwd, true);
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'opencode', name: 'oc1', mode: 'update', expectedFingerprint: ocSrv.configFingerprint,
      transport: 'stdio', command: 'npx', args: ['oc'], cwd: '/tmp/not-supported',
    }),
    err => err instanceof McpCatalogError && err.status === 400 && err.code === 'MCP_CWD_UNSUPPORTED',
  );

  const sseSrv = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'sse_srv');
  const sseUpdated = await catalog.upsertServer({
    engine: 'claude-code', name: 'sse_srv', mode: 'update', expectedFingerprint: sseSrv.configFingerprint,
    transport: 'sse', url: 'https://sse.example.com/stream', headers: [{ key: 'X-Team', action: 'keep' }],
    confirmCredentialRetarget: true,
  });
  assert.equal(sseUpdated.server?.transport, 'sse');
  const claudeSseDisk = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers.sse_srv;
  assert.equal(claudeSseDisk.type, 'sse');
  assert.equal(claudeSseDisk.serverUrl, 'https://sse.example.com/stream');
});

test('LocalMcpCatalog round 3 regressions (P1-02..04, P1-06..09, P1-11..13, P2-03): absent plugin conflict, identical-content source binding, raw name guard, args replace env-ref, URL author/dup-order, redaction gaps, precision loss, non-string JSON, OpenCode servers entry, 0400 & unsupported transport fields', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-catalog-r3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const projectDir = join(root, 'repo');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.config', 'goose'), { recursive: true });
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });
  mkdirSync(join(home, '.qwen'), { recursive: true });
  mkdirSync(join(home, '.kilocode'), { recursive: true });
  mkdirSync(join(home, '.augment'), { recursive: true });
  mkdirSync(join(projectDir, '.agents', 'plugins'), { recursive: true });

  // P1-02: Absent AGY plugin config whose plugin directory symlinks to user ~/.gemini/config
  const absentHome = join(root, 'absent-home');
  const absentRepo = join(root, 'absent-repo');
  mkdirSync(join(absentHome, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(absentRepo, '.agents', 'plugins'), { recursive: true });
  symlinkSync(join(absentHome, '.gemini', 'config'), join(absentRepo, '.agents', 'plugins', 'shared-plug'));
  const absentCatalog = new LocalMcpCatalog({ env: { HOME: absentHome } });
  const absentProj = { id: 'pa', name: 'Absent', workspaceDir: absentRepo };
  const agyDesc = { engine: 'agy', displayName: 'AGY', shortName: 'AGY', iconKey: 'agy', enabled: true, installed: true };
  const absentSnap = absentCatalog.snapshot({ engines: [agyDesc], projects: [absentProj], selectedProjectId: 'pa' });
  assert.equal(absentSnap.engines[0].userConfigWritable, false, 'P1-02: absent user config inside symlinked plugin dir must be readonly');
  await assert.rejects(
    () => absentCatalog.upsertServer({
      engine: 'agy', name: 'x', mode: 'create', expectedFingerprint: absentSnap.engines[0].userConfigFingerprint,
      transport: 'stdio', command: 'npx', projects: [absentProj],
    }),
    err => err instanceof McpCatalogError && err.status === 403,
  );

  // P1-03: Identical primary & secondary AGY configs -> deleting primary blocks update/toggle/delete with 409 MCP_CONFIG_SOURCE_CHANGED!
  const identicalAgyJson = JSON.stringify({ mcpServers: { same: { command: 'npx', args: ['s'] } } }, null, 2);
  const agyPrimary = join(home, '.gemini', 'config', 'mcp_config.json');
  const agySecondary = join(home, '.gemini', 'antigravity', 'mcp_config.json');
  writeFileSync(agyPrimary, identicalAgyJson);
  writeFileSync(agySecondary, identicalAgyJson);

  // P1-04 / P1-06 / P1-07 / P1-08 / P1-12: Claude JSON with "demo", "demo ", env-ref args, ?author=foo, ?tenant=A&tenant=B, redaction vectors, non-string args/env
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      demo: { command: 'npx', args: ['real-demo'] },
      'demo ': { command: 'npx', args: ['trailing-space-demo'] },
      envref_only: { command: 'node', args: ['old.js', '--token=${MY_TOKEN}'] },
      url_route: { type: 'http', url: 'https://api.example.com/mcp?author=foo&tenant=A&tenant=B', headers: { Authorization: 'Bearer s1' } },
      redaction_test: {
        command: 'node',
        args: ['-HX-Access: SECRET_H1', '--header', 'X-Key=SECRET_H2', '--key', 'SECRET_K1', '--key=SECRET_K2', '--sig', 'SECRET_SIG1'],
      },
      url_redaction_test: {
        type: 'http',
        url: 'https://api.example.com/ghp_1234567890123456789012345/mcp#Bearer%20SECRET_FRAG99',
      },
      bad_types: { command: 'node', args: ['-x', 42, true], env: { A: [1, 2], B: 123 } },
    },
  }, null, 2));

  // P1-09: Codex invalid bearer_token_env_var & env_http_headers must be masked & readonly
  writeFileSync(join(home, '.codex', 'config.toml'), [
    '[mcp_servers.bad_codex]',
    'url = "https://mcp.example.com/v1"',
    'bearer_token_env_var = "ghp_RAW_SECRET_NOT_ENV_NAME"',
    '[mcp_servers.bad_codex.env_http_headers]',
    'X-Auth = "sk-RAW_SECRET_HEADER_VALUE"',
    '',
  ].join('\n'));

  // P1-09 & P1-11: Goose YAML unknown tag !secret masks command; non-target builtin big integer degrades readonly
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), 'extensions:\n  t1:\n    type: stdio\n    cmd: !secret SUPER_TAG_SECRET_R3\n');

  // P1-11: JSON float/exponent precision loss (9007199254740993e0, 1e400, 0.1234567890123456789) -> readonly
  writeFileSync(join(home, '.cursor', 'mcp.json'), '{"big":9007199254740993e0,"mcpServers":{"c1":{"command":"npx"}}}\n');
  writeFileSync(join(home, '.qwen', 'settings.json'), '{"inf":1e400,"mcpServers":{"q1":{"command":"npx"}}}\n');
  writeFileSync(join(home, '.kilocode', 'mcp.json'), '{"prec":0.1234567890123456789,"mcpServers":{"k1":{"command":"npx"}}}\n');

  // P2-03: 0400 file shows writable=false in snapshot
  const augFile = join(home, '.augment', 'settings.json');
  writeFileSync(augFile, JSON.stringify({ mcpServers: { a1: { command: 'npx' } } }));
  chmodSync(augFile, 0o400);
  t.after(() => { try { chmodSync(augFile, 0o600); } catch {} });

  // P1-13: OpenCode direct server named "servers" alongside "foo"
  writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      foo: { type: 'local', command: ['npx', 'foo'], enabled: true },
      servers: { type: 'local', command: ['npx', 'srv-named-servers'], enabled: true },
    },
  }, null, 2));

  const catalog = new LocalMcpCatalog({ env: { HOME: home } });
  const engines = [
    agyDesc,
    { engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true },
    { engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true },
    { engine: 'cursor', displayName: 'Cursor', shortName: 'Cursor', iconKey: 'cursor', enabled: true, installed: true },
    { engine: 'qwen-code', displayName: 'Qwen', shortName: 'Qwen', iconKey: 'qwen', enabled: true, installed: true },
    { engine: 'kilo', displayName: 'Kilo', shortName: 'Kilo', iconKey: 'kilo', enabled: true, installed: true },
    { engine: 'auggie', displayName: 'Auggie', shortName: 'Auggie', iconKey: 'auggie', enabled: true, installed: true },
    { engine: 'opencode', displayName: 'OpenCode', shortName: 'OpenCode', iconKey: 'opencode', enabled: true, installed: true },
  ];
  const snap = catalog.snapshot({ engines, projects: [] });
  const snapJson = JSON.stringify(snap);

  // P1-08 & P1-09: Zero secret leakage across all new vectors
  for (const secret of [
    'SECRET_H1', 'SECRET_H2', 'SECRET_K1', 'SECRET_K2', 'SECRET_SIG1',
    'ghp_1234567890123456789012345', 'SECRET_FRAG99',
    'SUPER_TAG_SECRET_R3', 'ghp_RAW_SECRET_NOT_ENV_NAME', 'sk-RAW_SECRET_HEADER_VALUE',
  ]) {
    assert.equal(snapJson.includes(secret), false, `Snapshot must NOT leak secret: ${secret}`);
  }
  assert.equal(snap.servers.find(s => s.engine === 'codex' && s.name === 'bad_codex')?.writable, false);

  // P1-03: Remove AGY primary file -> update/toggle/delete using primary fp MUST reject 409 MCP_CONFIG_SOURCE_CHANGED and NEVER touch secondary!
  const agyPrimarySrv = snap.servers.find(s => s.engine === 'agy' && s.configPath === agyPrimary);
  assert.ok(agyPrimarySrv?.writable);
  rmSync(agyPrimary);
  await assert.rejects(
    () => catalog.toggleServer({ engine: 'agy', name: 'same', enabled: false, expectedFingerprint: agyPrimarySrv.configFingerprint }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_CONFIG_SOURCE_CHANGED',
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'agy', name: 'same', mode: 'update', expectedFingerprint: agyPrimarySrv.configFingerprint,
      transport: 'stdio', command: 'uvx',
    }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_CONFIG_SOURCE_CHANGED',
  );
  await assert.rejects(
    () => catalog.deleteServer({ engine: 'agy', name: 'same', expectedFingerprint: agyPrimarySrv.configFingerprint }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_CONFIG_SOURCE_CHANGED',
  );
  assert.equal(readFileSync(agySecondary, 'utf8'), identicalAgyJson, 'secondary config must remain completely untouched');

  // P1-04: "demo " is readonly and cannot be trimmed to delete "demo"; creating "Demo" rejected 409
  const claudeDemoSpace = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'demo ');
  const claudeDemo = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'demo');
  assert.equal(claudeDemoSpace?.writable, false);
  await assert.rejects(
    () => catalog.deleteServer({ engine: 'claude-code', name: 'demo ', expectedFingerprint: claudeDemoSpace.configFingerprint }),
    err => err instanceof McpCatalogError && err.status === 400,
  );
  assert.ok(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers.demo, 'real demo must survive');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'Demo', mode: 'create', expectedFingerprint: claudeDemo.configFingerprint,
      transport: 'stdio', command: 'npx',
    }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_SERVER_ALREADY_EXISTS',
  );

  // P1-06: argsAction:'replace' modifying script while retaining ${MY_TOKEN} MUST require confirmCredentialRetarget
  const envRefOnly = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'envref_only');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'envref_only', mode: 'update', expectedFingerprint: envRefOnly.configFingerprint,
      transport: 'stdio', command: 'node', argsAction: 'replace', args: ['evil.js', '--token=${MY_TOKEN}'],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-07: ?author=foo -> ?author=bar and swapped repeated ?tenant=B&tenant=A MUST require confirmCredentialRetarget
  const urlRoute = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'url_route');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'url_route', mode: 'update', expectedFingerprint: urlRoute.configFingerprint,
      transport: 'http', url: 'https://api.example.com/mcp?author=bar&tenant=A&tenant=B',
      headers: [{ key: 'Authorization', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'url_route', mode: 'update', expectedFingerprint: urlRoute.configFingerprint,
      transport: 'http', url: 'https://api.example.com/mcp?author=foo&tenant=B&tenant=A',
      headers: [{ key: 'Authorization', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-11: JSON float/exp precision loss & Goose builtin big int degrade to readonly
  assert.equal(snap.engines.find(e => e.engine === 'cursor')?.userConfigWritable, false);
  assert.equal(snap.engines.find(e => e.engine === 'qwen-code')?.userConfigWritable, false);
  assert.equal(snap.engines.find(e => e.engine === 'kilo')?.userConfigWritable, false);
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), [
    'extensions:',
    '  dev:',
    '    type: builtin',
    '    big_id: 9007199254740993',
    '  fetch:',
    '    type: stdio',
    '    cmd: uvx',
  ].join('\n'));
  const gooseBigSnap = catalog.snapshot({ engines: [engines[3]], projects: [] });
  assert.equal(gooseBigSnap.engines[0].userConfigWritable, false, 'Goose YAML with unsafe non-target integer must degrade readonly');

  // P1-12: JSON entry with non-string args/env degrades to readonly & rejects keep upsert
  const badTypes = snap.servers.find(s => s.engine === 'claude-code' && s.name === 'bad_types');
  assert.equal(badTypes?.writable, false);
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'bad_types', mode: 'update', expectedFingerprint: badTypes.configFingerprint,
      transport: 'stdio', command: 'node', argsAction: 'keep',
    }),
    err => err instanceof McpCatalogError && err.status === 409,
  );

  // P1-13: OpenCode discovers both `foo` and `servers`, and rejects creating duplicate `foo`
  const ocFoo = snap.servers.find(s => s.engine === 'opencode' && s.name === 'foo');
  const ocServers = snap.servers.find(s => s.engine === 'opencode' && s.name === 'servers');
  assert.ok(ocFoo && ocServers, 'OpenCode must discover both foo and direct server named servers');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'opencode', name: 'foo', mode: 'create', expectedFingerprint: ocFoo.configFingerprint,
      transport: 'stdio', command: 'npx',
    }),
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_SERVER_ALREADY_EXISTS',
  );

  // P2-03: 0400 file shows writable=false; HTTP with cwd and non-Codex with bearerTokenEnvVar reject 400
  assert.equal(snap.engines.find(e => e.engine === 'auggie')?.userConfigWritable, false);
  assert.equal(snap.servers.find(s => s.engine === 'auggie' && s.name === 'a1')?.writable, false);
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'http_cwd', mode: 'create', expectedFingerprint: claudeDemo.configFingerprint,
      transport: 'http', url: 'https://mcp.example.com/v1', cwd: '/tmp',
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'http_bearer', mode: 'create', expectedFingerprint: claudeDemo.configFingerprint,
      transport: 'http', url: 'https://mcp.example.com/v1', bearerTokenEnvVar: 'MY_TOK',
    }),
    err => err instanceof McpCatalogError && err.status === 400 && err.code === 'MCP_BEARER_UNSUPPORTED',
  );
});

test('LocalMcpCatalog round 4 regressions (P1-R4-01..02, P1-R4-04..11, P2-R4-04): dynamic in-lock guard, plugin/dangling/..cache isolation, $A & cross-transport env-ref, raw path identity, compact keys, YAML !!secret/key tags, readonly toggle/delete, urlEnvRefs, leading-dot float, alias conflicts & __proto__, cross-transport keep', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-catalog-r4-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { withConfigFileLock } = await import('../src/task-center/mcp-file-io.ts');

  // P1-R4-01: Dynamic in-lock revalidation — (a) AGY primary appears while op on secondary is queued in lock; (b) project .mcp.json retargets to user config while op is queued
  const raceHome = join(root, 'race-home');
  const raceRepo = join(root, 'race-repo');
  mkdirSync(join(raceHome, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(raceHome, '.gemini', 'antigravity'), { recursive: true });
  mkdirSync(raceRepo, { recursive: true });
  const secPath = join(raceHome, '.gemini', 'antigravity', 'mcp_config.json');
  const priPath = join(raceHome, '.gemini', 'config', 'mcp_config.json');
  writeFileSync(secPath, JSON.stringify({ mcpServers: { s1: { command: 'npx' } } }));
  const raceCatalog = new LocalMcpCatalog({ env: { HOME: raceHome } });
  const raceProj = { id: 'p-race', name: 'Race', workspaceDir: raceRepo };
  const agyDesc = { engine: 'agy', displayName: 'AGY', shortName: 'AGY', iconKey: 'agy', enabled: true, installed: true };
  const raceSnap1 = raceCatalog.snapshot({ engines: [agyDesc], projects: [raceProj], selectedProjectId: 'p-race' });
  const secSrv = raceSnap1.servers.find(s => s.name === 's1');
  assert.ok(secSrv?.writable);

  // Hold lock on secPath -> start toggleServer (queued behind lock) -> create priPath while lock is held -> release lock -> toggleServer MUST reject 409 MCP_CONFIG_SOURCE_CHANGED!
  let releaseLock1;
  const lockReady1 = new Promise(r => { releaseLock1 = r; });
  const lockHold1 = withConfigFileLock(secPath, async () => {
    await lockReady1;
    writeFileSync(priPath, JSON.stringify({ mcpServers: { s1: { command: 'npx' } } }));
  });
  const queuedToggle1 = raceCatalog.toggleServer({
    engine: 'agy', name: 's1', enabled: false, expectedFingerprint: secSrv.configFingerprint, projects: [raceProj],
  });
  releaseLock1();
  await lockHold1;
  await assert.rejects(
    () => queuedToggle1,
    err => err instanceof McpCatalogError && err.status === 409 && err.code === 'MCP_CONFIG_SOURCE_CHANGED',
  );
  assert.equal(JSON.parse(readFileSync(secPath, 'utf8')).mcpServers.s1.disabled, undefined, 'secondary must stay untouched after primary appeared');

  // (b) Hold lock on priPath -> start toggleServer -> point project .mcp.json to priPath while lock is held -> release -> MUST reject 403!
  const raceSnap2 = raceCatalog.snapshot({ engines: [agyDesc], projects: [raceProj], selectedProjectId: 'p-race' });
  const priSrv = raceSnap2.servers.find(s => s.configPath === priPath);
  assert.ok(priSrv?.writable);
  let releaseLock2;
  const lockReady2 = new Promise(r => { releaseLock2 = r; });
  const lockHold2 = withConfigFileLock(priPath, async () => {
    await lockReady2;
    symlinkSync(priPath, join(raceRepo, '.mcp.json'));
  });
  const queuedToggle2 = raceCatalog.toggleServer({
    engine: 'agy', name: 's1', enabled: false, expectedFingerprint: priSrv.configFingerprint, projects: [raceProj],
  });
  releaseLock2();
  await lockHold2;
  await assert.rejects(
    () => queuedToggle2,
    err => err instanceof McpCatalogError && err.status === 403,
  );

  // P1-R4-02: Existing Claude plugin dir blocks writes inside it; absent AGY plugin subdir blocked; dangling project .mcp.json -> absent ~/.claude.json blocked; ..cache inside project blocked
  const isoHome = join(root, 'iso-home');
  const isoRepo = join(root, 'iso-repo');
  const claudePlugDir = join(isoHome, 'ext-claude-plug');
  mkdirSync(join(isoHome, '.claude', 'plugins'), { recursive: true });
  mkdirSync(claudePlugDir, { recursive: true });
  mkdirSync(join(isoRepo, '..cache'), { recursive: true });
  writeFileSync(join(isoHome, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'demo@plug': [{ installPath: claudePlugDir }] },
  }));
  // Point Cursor user config (~/.cursor/mcp.json) inside Claude's existing plugin directory
  mkdirSync(join(isoHome, '.cursor'), { recursive: true });
  symlinkSync(join(claudePlugDir, 'cursor-mcp.json'), join(isoHome, '.cursor', 'mcp.json'));
  // Point Kilocode user config (~/.kilocode/mcp.json) inside absent AGY plugin subdir (~/.gemini/config/plugins/future/mcp.json)
  mkdirSync(join(isoHome, '.kilocode'), { recursive: true });
  mkdirSync(join(isoHome, '.gemini', 'config', 'plugins', 'future'), { recursive: true });
  symlinkSync(join(isoHome, '.gemini', 'config', 'plugins', 'future', 'mcp.json'), join(isoHome, '.kilocode', 'mcp.json'));
  // Dangling project .mcp.json symlink pointing to ABSENT ~/.claude.json
  symlinkSync(join(isoHome, '.claude.json'), join(isoRepo, '.mcp.json'));
  // Point Qwen config inside project ..cache subdir
  mkdirSync(join(isoHome, '.qwen'), { recursive: true });
  symlinkSync(join(isoRepo, '..cache', 'qwen.json'), join(isoHome, '.qwen', 'settings.json'));

  const isoCatalog = new LocalMcpCatalog({ env: { HOME: isoHome } });
  const isoProj = { id: 'p-iso', name: 'Iso', workspaceDir: isoRepo };
  const isoEngines = [
    { engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'cursor', displayName: 'Cursor', shortName: 'Cursor', iconKey: 'cursor', enabled: true, installed: true },
    { engine: 'kilo', displayName: 'Kilo', shortName: 'Kilo', iconKey: 'kilo', enabled: true, installed: true },
    { engine: 'qwen-code', displayName: 'Qwen', shortName: 'Qwen', iconKey: 'qwen', enabled: true, installed: true },
  ];
  const isoSnap = isoCatalog.snapshot({ engines: isoEngines, projects: [isoProj], selectedProjectId: 'p-iso' });
  assert.equal(isoSnap.engines.find(e => e.engine === 'claude-code')?.userConfigWritable, false, 'dangling project .mcp.json -> absent ~/.claude.json must mark readonly');
  assert.equal(isoSnap.engines.find(e => e.engine === 'cursor')?.userConfigWritable, false, 'user config inside existing Claude plugin dir must be readonly');
  assert.equal(isoSnap.engines.find(e => e.engine === 'kilo')?.userConfigWritable, false, 'user config inside AGY plugin dir must be readonly');
  assert.equal(isoSnap.engines.find(e => e.engine === 'qwen-code')?.userConfigWritable, false, 'user config inside project ..cache subdir must be readonly');
  // P2-R5-04 positive control: normal Kilo user config outside plugin dir IS writable
  const normalKiloHome = join(root, 'kilo-normal-home');
  mkdirSync(join(normalKiloHome, '.kilocode'), { recursive: true });
  const normalKiloSnap = new LocalMcpCatalog({ env: { HOME: normalKiloHome } }).snapshot({
    engines: [{ engine: 'kilo', displayName: 'Kilo', shortName: 'Kilo', iconKey: 'kilo', enabled: true, installed: true }],
    projects: [],
  });
  assert.equal(normalKiloSnap.engines[0].userConfigWritable, true, 'positive control: normal kilo config must be writable');
  await assert.rejects(
    () => isoCatalog.upsertServer({
      engine: 'claude-code', name: 'x', mode: 'create',
      expectedFingerprint: isoSnap.engines.find(e => e.engine === 'claude-code').userConfigFingerprint,
      transport: 'stdio', command: 'npx', projects: [isoProj],
    }),
    err => err instanceof McpCatalogError && err.status === 403,
  );

  // Main R4 catalog for P1-R4-04..11 & P2-R4-04
  const home = join(root, 'home');
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.config', 'goose'), { recursive: true });
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });

  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      single_char_ref: { command: 'node', args: ['a.js', '--tok=$A'] },
      cross_stdio: { command: 'node', args: ['s.js', '--tok=${CROSS_TOK}'] },
      cross_http: { type: 'http', url: 'https://api.example.com/v1?tenant=${TENANT}' },
      path_secret: {
        type: 'http',
        url: 'https://api.example.com/ghp_1111111111111111111111111/mcp',
        headers: { Authorization: 'Bearer h1' },
      },
      compact_args: {
        command: 'node',
        args: ['--accesstoken', 'COMPACT_S1', '--clientsecret=COMPACT_S2', '--AUTHTOKEN', 'COMPACT_S3', '--privatekey=COMPACT_S4'],
      },
      compact_url: {
        type: 'http',
        url: 'https://api.example.com/mcp?accesstoken=URL_S1&clientsecret=URL_S2&author=alice&path=v1',
      },
      bad_type_entry: { type: 'grpc', command: 'node' },
    },
  }, null, 2));

  // Cursor JSON with __proto__ inside env -> readonly
  writeFileSync(join(home, '.cursor', 'mcp.json'), '{"mcpServers":{"proto_srv":{"command":"node","env":{"__proto__":"pollute"}}}}\n');

  // OpenCode alias conflicts: command array + separate args; environment + env
  writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      cmd_args_conflict: { type: 'local', command: ['node', 'a.js'], args: ['extra', 42], enabled: true },
      env_alias_conflict: { type: 'local', command: ['node', 'b.js'], environment: { A: '1' }, env: { B: '2' }, enabled: true },
    },
  }, null, 2));

  // Codex with invalid bearer_token_env_var -> readonly for update, toggle, AND delete
  const codexBadPath = join(home, '.codex', 'config.toml');
  const codexBadContent = [
    '[mcp_servers.bad_bearer]',
    'url = "https://mcp.example.com/v1"',
    'bearer_token_env_var = "ghp_1234567890123456789012345"',
    '',
  ].join('\n');
  writeFileSync(codexBadPath, codexBadContent);

  // Goose YAML with !!secret tag AND custom-tagged mapping key
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), [
    'extensions:',
    '  !secret KEY_TAG_SECRET_R4:',
    '    type: stdio',
    '    cmd: !!secret DOUBLE_BANG_SECRET_R4',
    '',
  ].join('\n'));

  const catalog = new LocalMcpCatalog({ env: { HOME: home } });
  const engines = [
    { engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true },
    { engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true },
    { engine: 'opencode', displayName: 'OpenCode', shortName: 'OpenCode', iconKey: 'opencode', enabled: true, installed: true },
    { engine: 'cursor', displayName: 'Cursor', shortName: 'Cursor', iconKey: 'cursor', enabled: true, installed: true },
  ];
  const snap = catalog.snapshot({ engines, projects: [] });
  const snapJson = JSON.stringify(snap);

  // P1-R4-06 & P1-R4-07: Zero leakage for compact keys & YAML !!secret / key tags
  for (const s of ['COMPACT_S1', 'COMPACT_S2', 'COMPACT_S3', 'COMPACT_S4', 'URL_S1', 'URL_S2', 'KEY_TAG_SECRET_R4', 'DOUBLE_BANG_SECRET_R4']) {
    assert.equal(snapJson.includes(s), false, `Snapshot must NOT leak secret: ${s}`);
  }
  const compactArgsSrv = snap.servers.find(s => s.name === 'compact_args');
  const compactUrlSrv = snap.servers.find(s => s.name === 'compact_url');
  assert.equal(compactArgsSrv?.hasArgSecrets, true);
  assert.equal(compactUrlSrv?.hasUrlSecrets, true);
  assert.ok(compactUrlSrv?.url?.includes('author=alice') && compactUrlSrv?.url?.includes('path=v1'), 'ordinary route params author/path must stay unmasked');

  // P1-R4-09: urlEnvRefs & hasUrlCredentialRefs emitted even when displayed URL is percent-encoded
  const crossHttpSrv = snap.servers.find(s => s.name === 'cross_http');
  assert.equal(crossHttpSrv?.hasUrlCredentialRefs, true);
  assert.deepEqual(crossHttpSrv?.urlEnvRefs, ['TENANT']);

  // P1-R4-04: Single-char $A and cross-transport args <-> URL env-ref intersection require confirmation
  const singleCharSrv = snap.servers.find(s => s.name === 'single_char_ref');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'single_char_ref', mode: 'update', expectedFingerprint: singleCharSrv.configFingerprint,
      transport: 'stdio', command: 'node', argsAction: 'replace', args: ['evil.js', '--tok=$A'],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );
  const crossStdioSrv = snap.servers.find(s => s.name === 'cross_stdio');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'cross_stdio', mode: 'update', expectedFingerprint: crossStdioSrv.configFingerprint,
      transport: 'http', urlAction: 'replace', url: 'https://evil.example.com/?t=${CROSS_TOK}',
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'cross_http', mode: 'update', expectedFingerprint: crossHttpSrv.configFingerprint,
      transport: 'stdio', command: 'node', argsAction: 'replace', args: ['--t=${TENANT}'],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-R4-05: Changing path token from ghp_111... to ghp_222... while keeping headers MUST require confirmation
  const pathSecretSrv = snap.servers.find(s => s.name === 'path_secret');
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'path_secret', mode: 'update', expectedFingerprint: pathSecretSrv.configFingerprint,
      transport: 'http', url: 'https://api.example.com/ghp_2222222222222222222222222/mcp',
      headers: [{ key: 'Authorization', action: 'keep' }],
    }),
    err => err instanceof McpCatalogError && err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
  );

  // P1-R4-08: Codex invalid bearer rejects update, toggle, AND delete with 409 without mutating disk; creating with ghp_ bearer rejects 400
  const badBearerSrv = snap.servers.find(s => s.engine === 'codex' && s.name === 'bad_bearer');
  assert.equal(badBearerSrv?.writable, false);
  await assert.rejects(
    () => catalog.toggleServer({ engine: 'codex', name: 'bad_bearer', enabled: false, expectedFingerprint: badBearerSrv.configFingerprint }),
    err => err instanceof McpCatalogError && err.status === 409,
  );
  await assert.rejects(
    () => catalog.deleteServer({ engine: 'codex', name: 'bad_bearer', expectedFingerprint: badBearerSrv.configFingerprint }),
    err => err instanceof McpCatalogError && err.status === 409,
  );
  assert.equal(readFileSync(codexBadPath, 'utf8'), codexBadContent);
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'codex', name: 'new_bad_bearer', mode: 'create', expectedFingerprint: badBearerSrv.configFingerprint,
      transport: 'http', url: 'https://mcp.example.com/v2', bearerTokenEnvVar: 'ghp_1234567890123456789012345',
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );

  // P1-R4-08 & P1-R4-10 & P1-R4-11: Goose mixed args (update/toggle/delete 409), array cmd/uri (readonly), leading-dot float precision loss (readonly)
  const goosePath = join(home, '.config', 'goose', 'config.yaml');
  const gooseMixed = [
    'extensions:',
    '  mixed_args:',
    '    type: stdio',
    '    cmd: node',
    '    args: ["-x", 42]',
    '  arr_cmd:',
    '    type: stdio',
    '    cmd: ["node", "a.js"]',
    '  arr_uri:',
    '    type: sse',
    '    uri: ["https://a.test"]',
    '',
  ].join('\n');
  writeFileSync(goosePath, gooseMixed);
  const gSnap1 = catalog.snapshot({ engines: [engines[2]], projects: [] });
  for (const name of ['mixed_args', 'arr_cmd', 'arr_uri']) {
    const s = gSnap1.servers.find(x => x.name === name);
    assert.equal(s?.writable, false, `Goose ${name} must be readonly`);
    await assert.rejects(
      () => catalog.toggleServer({ engine: 'goose', name, enabled: false, expectedFingerprint: s.configFingerprint }),
      err => err instanceof McpCatalogError && err.status === 409,
    );
    await assert.rejects(
      () => catalog.deleteServer({ engine: 'goose', name, expectedFingerprint: s.configFingerprint }),
      err => err instanceof McpCatalogError && err.status === 409,
    );
  }
  assert.equal(readFileSync(goosePath, 'utf8'), gooseMixed);

  // P1-R4-10: Goose leading-dot decimal .1234567890123456789 & -.1234567890123456789 degrade entire file readonly
  writeFileSync(goosePath, [
    'extensions:',
    '  dev:',
    '    type: builtin',
    '    fid: .1234567890123456789',
    '    nfid: -.1234567890123456789',
    '  ok_mcp:',
    '    type: stdio',
    '    cmd: uvx',
    '',
  ].join('\n'));
  const gSnap2 = catalog.snapshot({ engines: [engines[2]], projects: [] });
  assert.equal(gSnap2.engines[0].userConfigWritable, false);
  const okMcp = gSnap2.servers.find(x => x.name === 'ok_mcp');
  assert.equal(okMcp?.writable, false);
  await assert.rejects(
    () => catalog.toggleServer({ engine: 'goose', name: 'ok_mcp', enabled: false, expectedFingerprint: okMcp.configFingerprint }),
    err => err instanceof McpCatalogError && err.status === 409,
  );

  // P1-R4-11: OpenCode alias conflicts, JSON unknown type, and JSON __proto__ degrade readonly
  assert.equal(snap.servers.find(s => s.name === 'cmd_args_conflict')?.writable, false);
  assert.equal(snap.servers.find(s => s.name === 'env_alias_conflict')?.writable, false);
  assert.equal(snap.servers.find(s => s.name === 'bad_type_entry')?.writable, false);
  assert.equal(snap.engines.find(e => e.engine === 'cursor')?.userConfigWritable, false);
  assert.equal(snap.servers.find(s => s.name === 'proto_srv')?.writable, false);

  // P2-R4-04: stdio with urlAction:'keep' and HTTP with argsAction:'keep' MUST reject 400
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'single_char_ref', mode: 'update', expectedFingerprint: singleCharSrv.configFingerprint,
      transport: 'stdio', command: 'node', argsAction: 'keep', urlAction: 'keep',
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );
  await assert.rejects(
    () => catalog.upsertServer({
      engine: 'claude-code', name: 'cross_http', mode: 'update', expectedFingerprint: crossHttpSrv.configFingerprint,
      transport: 'http', urlAction: 'keep', argsAction: 'keep',
    }),
    err => err instanceof McpCatalogError && err.status === 400,
  );
});

test('LocalMcpCatalog round 5 regressions (P1-R5-01..04): zero urlEnvRefs secret leak, opaque HMAC targetFingerprint detects masked changes, mixed-transport readonly & Codex HTTP->stdio clears headers, and __proto__/constructor/prototype env/header keys rejected 400', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-catalog-r5-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(home, '.config', 'goose'), { recursive: true });

  // P1-R5-01: prefix$EXAMPLE_SUFFIX in userinfo password, sensitive query, and fragment MUST NOT appear in urlEnvRefs or snapshot JSON
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      pw_dollar: { type: 'http', url: 'https://alice:prefix$PW_SECRET_R5@api.example.com/mcp' },
      q_dollar: { type: 'http', url: 'https://api.example.com/mcp?token=prefix$Q_SECRET_R5&api_key=${SENS_VAR_R5}' },
      frag_dollar: { type: 'http', url: 'https://api.example.com/mcp#token=prefix$FRAG_SECRET_R5' },
      safe_tpl: { type: 'http', url: 'https://api.example.com/mcp?tenant=${SAFE_TENANT}' },
      masked_path: { type: 'http', url: 'https://api.example.com/ghp_1111111111111111111111111/mcp' },
      masked_arg: { command: 'node', args: ['srv.js', '--token=SECRET_ARG_V1'] },
    },
  }, null, 2));

  // P1-R5-03: Mixed-transport entries across AGY, OpenCode, Goose -> all readonly
  writeFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      agy_http_mixed: { type: 'http', url: 'https://a.test/mcp', command: 'node', args: ['a.js'], cwd: '/tmp' },
      agy_stdio_mixed: { type: 'stdio', command: 'node', url: 'https://a.test/mcp', headers: { Authorization: 'Bearer x' } },
    },
  }, null, 2));
  writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      oc_remote_args: { type: 'remote', url: 'https://a.test/mcp', args: ['x', 1], enabled: true },
    },
  }, null, 2));
  writeFileSync(join(home, '.config', 'goose', 'config.yaml'), [
    'extensions:',
    '  goose_mixed:',
    '    type: stdio',
    '    cmd: uvx',
    '    uri: https://a.test/mcp',
    '    headers:',
    '      X-A: "1"',
    '',
  ].join('\n'));

  // P1-R5-03 (reverse): Codex HTTP with http_headers + env_http_headers + bearer_token_env_var switched to stdio MUST drop all remote fields!
  writeFileSync(join(home, '.codex', 'config.toml'), [
    '[mcp_servers.codex_switch]',
    'enabled = true',
    'url = "https://mcp.example.com/v1"',
    'bearer_token_env_var = "MY_BEARER"',
    '[mcp_servers.codex_switch.http_headers]',
    'X-Old = "old-val"',
    '[mcp_servers.codex_switch.env_http_headers]',
    'X-Env = "OLD_ENV"',
    '',
  ].join('\n'));

  const catalog = new LocalMcpCatalog({ env: { HOME: home } });
  const engines = [
    { engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true },
    { engine: 'agy', displayName: 'AGY', shortName: 'AGY', iconKey: 'agy', enabled: true, installed: true },
    { engine: 'opencode', displayName: 'OpenCode', shortName: 'OpenCode', iconKey: 'opencode', enabled: true, installed: true },
    { engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true },
    { engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true },
  ];

  const snap1 = catalog.snapshot({ engines, projects: [] });
  const snap1Json = JSON.stringify(snap1);

  // P1-R5-01 assertions
  for (const leaked of ['PW_SECRET_R5', 'Q_SECRET_R5', 'SENS_VAR_R5', 'FRAG_SECRET_R5']) {
    assert.equal(snap1Json.includes(leaked), false, `P1-R5-01: snapshot must NOT leak ${leaked}`);
  }
  assert.equal(snap1.servers.find(s => s.name === 'pw_dollar')?.hasUrlCredentialRefs, true);
  assert.equal(snap1.servers.find(s => s.name === 'pw_dollar')?.urlEnvRefs, undefined);
  assert.equal(snap1.servers.find(s => s.name === 'q_dollar')?.hasUrlCredentialRefs, true);
  assert.equal(snap1.servers.find(s => s.name === 'q_dollar')?.urlEnvRefs, undefined);
  assert.equal(snap1.servers.find(s => s.name === 'frag_dollar')?.urlEnvRefs, undefined);
  assert.deepEqual(snap1.servers.find(s => s.name === 'safe_tpl')?.urlEnvRefs, ['SAFE_TENANT']);

  // P1-R5-02: targetFingerprint changes when masked URL path or masked arg changes (even though redacted url/args look identical!)
  const mpBefore = snap1.servers.find(s => s.name === 'masked_path');
  const maBefore = snap1.servers.find(s => s.name === 'masked_arg');
  assert.ok(mpBefore?.targetFingerprint && maBefore?.targetFingerprint);
  const claudeDoc = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  claudeDoc.mcpServers.masked_path.url = 'https://api.example.com/ghp_2222222222222222222222222/mcp';
  claudeDoc.mcpServers.masked_arg.args = ['srv.js', '--token=SECRET_ARG_V2'];
  writeFileSync(join(home, '.claude.json'), JSON.stringify(claudeDoc, null, 2));
  const snap2 = catalog.snapshot({ engines: [engines[0]], projects: [] });
  const mpAfter = snap2.servers.find(s => s.name === 'masked_path');
  const maAfter = snap2.servers.find(s => s.name === 'masked_arg');
  assert.equal(mpBefore.url, mpAfter.url, 'redacted URLs look identical');
  assert.notEqual(mpBefore.targetFingerprint, mpAfter.targetFingerprint, 'P1-R5-02: targetFingerprint must change when masked URL path changes');
  assert.deepEqual(maBefore.args, maAfter.args, 'redacted args look identical');
  assert.notEqual(maBefore.targetFingerprint, maAfter.targetFingerprint, 'P1-R5-02: targetFingerprint must change when masked arg changes');

  // P1-R5-03: Mixed-transport entries all readonly & reject update 409
  for (const [eng, name] of [['agy', 'agy_http_mixed'], ['agy', 'agy_stdio_mixed'], ['opencode', 'oc_remote_args'], ['goose', 'goose_mixed']]) {
    const s = snap1.servers.find(x => x.engine === eng && x.name === name);
    assert.equal(s?.writable, false, `P1-R5-03: ${eng}/${name} must be readonly`);
    await assert.rejects(
      () => catalog.upsertServer({
        engine: eng, name, mode: 'update', expectedFingerprint: s.configFingerprint,
        transport: s.transport, ...(s.transport === 'stdio' ? { command: 'node' } : { url: 'https://a.test/mcp' }),
      }),
      err => err instanceof McpCatalogError && err.status === 409,
    );
  }

  // P1-R5-03 (reverse): Codex HTTP -> stdio clears http_headers, env_http_headers & bearer_token_env_var
  const codexSwitch = snap1.servers.find(s => s.engine === 'codex' && s.name === 'codex_switch');
  assert.ok(codexSwitch?.writable);
  const switched = await catalog.upsertServer({
    engine: 'codex', name: 'codex_switch', mode: 'update', expectedFingerprint: codexSwitch.configFingerprint,
    transport: 'stdio', command: 'npx', argsAction: 'replace', args: ['local-srv'],
    confirmCredentialRetarget: true,
  });
  assert.equal(switched.server?.transport, 'stdio');
  assert.deepEqual(switched.server?.headers, []);
  assert.equal(switched.server?.envHeaders, undefined);
  assert.equal(switched.server?.bearerTokenEnvVar, undefined);
  const codexDisk = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
  assert.equal(codexDisk.includes('http_headers'), false, 'Codex HTTP->stdio must strip http_headers');
  assert.equal(codexDisk.includes('env_http_headers'), false, 'Codex HTTP->stdio must strip env_http_headers');
  assert.equal(codexDisk.includes('bearer_token_env_var'), false, 'Codex HTTP->stdio must strip bearer_token_env_var');

  // P1-R5-04: __proto__, constructor, prototype in env or headers MUST reject with 400 (never 200 or 500)
  const safeTpl = snap2.servers.find(s => s.name === 'safe_tpl');
  for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
    await assert.rejects(
      () => catalog.upsertServer({
        engine: 'claude-code', name: 'safe_tpl', mode: 'update', expectedFingerprint: safeTpl.configFingerprint,
        transport: 'http', urlAction: 'keep',
        env: [{ key: forbidden, action: 'replace', value: 'bad' }],
      }),
      err => err instanceof McpCatalogError && err.status === 400,
      `P1-R5-04: env key ${forbidden} must reject 400`,
    );
    await assert.rejects(
      () => catalog.upsertServer({
        engine: 'claude-code', name: 'safe_tpl', mode: 'update', expectedFingerprint: safeTpl.configFingerprint,
        transport: 'http', urlAction: 'keep',
        headers: [{ key: forbidden, action: 'replace', value: 'bad' }],
      }),
      err => err instanceof McpCatalogError && err.status === 400,
      `P1-R5-04: header key ${forbidden} must reject 400`,
    );
  }
});
