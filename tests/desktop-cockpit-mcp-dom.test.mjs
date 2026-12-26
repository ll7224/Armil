import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('desktop DOM: dual-host Skills/MCP workspace isolates drafts across skill refreshes, supports CRUD/toggle/409 recovery, and blocks remote device calls', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mcp-dom.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  let skillVer = 'sv1';
  let mcpFp = 'fp1';
  let conflictOnce = true;
  let servers = [
    {
      id: 'codex:user::context7:1',
      engine: 'codex',
      name: 'context7',
      scope: 'user',
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      env: [{ key: 'C7_KEY', isEnvRef: false, preview: '••••••••', configured: true }],
      headers: [],
      configPath: '/Users/test/.codex/config.toml',
      resolvedConfigPath: '/Users/test/.codex/config.toml',
      configFormat: 'codex-toml',
      configFingerprint: mcpFp,
      writable: true,
      toggleCapability: 'native',
    },
    {
      id: 'claude-code:project::repo-mcp:2',
      engine: 'claude-code',
      name: 'repo-mcp',
      scope: 'project',
      transport: 'http',
      enabled: true,
      url: 'https://docs.example.com/mcp',
      env: [],
      headers: [],
      configPath: '/repo/.mcp.json',
      resolvedConfigPath: '/repo/.mcp.json',
      configFormat: 'json-mcp-servers',
      configFingerprint: 'fp-proj',
      projectId: 'p1',
      writable: false,
      toggleCapability: 'unsupported',
      readOnlyReason: '项目仓库级 MCP 配置首版仅支持只读盘点',
    },
  ];

  const buildMcpSnapshot = () => ({
    projects: [{ id: 'p1', name: 'Armil' }],
    selectedProjectId: 'p1',
    engines: [
      {
        engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'native', supportedTransports: ['stdio', 'http'],
        reloadBehavior: 'new_session', accountSharing: 'isolated_per_account', accountSharingNote: '首版仅管理宿主默认 config.toml',
        userConfigPath: '/Users/test/.codex/config.toml', userConfigExists: true, userConfigFingerprint: mcpFp, userConfigWritable: true,
        counts: { total: servers.filter(s => s.engine === 'codex').length, enabled: servers.filter(s => s.engine === 'codex' && s.enabled).length, disabled: servers.filter(s => s.engine === 'codex' && !s.enabled).length, errors: 0 },
      },
      {
        engine: 'claude-code', displayName: 'Claude Code', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'unsupported', supportedTransports: ['stdio', 'http', 'sse'],
        reloadBehavior: 'new_session', accountSharing: 'isolated_per_account', accountSharingNote: '首版仅管理宿主默认配置',
        userConfigPath: '/Users/test/.claude.json', userConfigExists: true, userConfigFingerprint: 'fp-claude', userConfigWritable: true,
        counts: { total: servers.filter(s => s.engine === 'claude-code').length, enabled: 1, disabled: 0, errors: 0 },
      },
      {
        engine: 'dsh', displayName: 'DeepSeek DSH', shortName: 'DSH', iconKey: 'dsh', enabled: true, installed: true,
        tier: 'readonly', discover: true, nativeWrite: false, nativeToggle: 'unsupported', supportedTransports: ['stdio', 'http'],
        reloadBehavior: 'new_session', accountSharing: 'env_profile_shared', accountSharingNote: '只读盘点',
        userConfigPath: '/Users/test/.dsh/mcp.json', userConfigExists: false, userConfigFingerprint: 'absent', userConfigWritable: false,
        userConfigReadOnlyReason: '当前提供只读盘点',
        counts: { total: 0, enabled: 0, disabled: 0, errors: 0 },
      },
      {
        engine: 'custom:local-acp', displayName: 'Custom ACP', shortName: 'Custom', iconKey: 'custom', enabled: false, installed: true,
        tier: 'unsupported', discover: false, nativeWrite: false, nativeToggle: 'unsupported', supportedTransports: [],
        reloadBehavior: 'unknown', accountSharing: 'unknown', accountSharingNote: '未声明原生路径',
        unsupportedReason: '自定义引擎未内置原生 MCP 路径',
        userConfigExists: false, userConfigFingerprint: 'absent', userConfigWritable: false,
        counts: { total: 0, enabled: 0, disabled: 0, errors: 0 },
      },
    ],
    servers: servers.map(s => ({ ...s, configFingerprint: s.engine === 'codex' ? mcpFp : s.configFingerprint })),
    diagnostics: [],
    version: `mv-${mcpFp}-${servers.length}-${servers.map(s => s.enabled).join('')}`,
    scannedAt: new Date().toISOString(),
  });

  const calls = { mcpsGet: 0, mcpsToggle: 0, mcpsUpsert: 0, mcpsDelete: 0 };
  const cockpitSnapshot = () => ({
    available: true,
    project: { id: 'p1', name: 'Armil' },
    agents: [{ id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'codex', routeKind: 'official', routeLabel: 'Codex', quotaState: 'unsupported', modelCount: 1, skillCount: 1, skillErrorCount: 0, skillVersion: skillVer }],
    items: [],
  });

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const path = u.pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(cockpitSnapshot());
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'codex', skills: [], commands: [], catalogVersion: skillVer });
    if (path === '/api/v1/cockpit/skills') {
      return Response.json({
        projects: [{ id: 'p1', name: 'Armil' }],
        selectedProjectId: 'p1',
        engines: { 'claude-code': { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } }, codex: { skillVersion: skillVer, counts: { total: 1, enabled: 1, disabled: 0, errors: 0, shadowed: 0 } }, agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } } },
        skills: [{
          id: 'codex:user::ext-skill:1', engine: 'codex', name: 'ext-skill', description: 'External skill', scope: 'user', origin: 'user_installed',
          originPath: '/Users/test/.codex/skills/ext-skill', resolvedPath: '/Users/test/.codex/skills/ext-skill', entryFilePath: '/Users/test/.codex/skills/ext-skill/SKILL.md',
          isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global',
        }],
        diagnostics: [],
      });
    }
    if (path === '/api/v1/cockpit/skills/content') {
      return Response.json({ skillId: 'codex:user::ext-skill:1', file: 'SKILL.md', content: '# ext-skill', size: 11, resolvedPath: '/x/SKILL.md', rootPath: '/x' });
    }
    if (path === '/api/v1/cockpit/mcps') {
      calls.mcpsGet += 1;
      return Response.json(buildMcpSnapshot());
    }
    if (path === '/api/v1/cockpit/mcps/refresh') {
      mcpFp = 'fp2';
      return Response.json(buildMcpSnapshot());
    }
    if (path === '/api/v1/cockpit/mcps/toggle') {
      calls.mcpsToggle += 1;
      const body = JSON.parse(options.body);
      servers = servers.map(s => s.engine === body.engine && s.name === body.name ? { ...s, enabled: body.enabled } : s);
      mcpFp = 'fp-toggled';
      const updated = servers.find(s => s.engine === body.engine && s.name === body.name);
      return Response.json({ result: { engine: body.engine, name: body.name, configPath: '/Users/test/.codex/config.toml', fingerprint: mcpFp, notice: '已切换', server: updated }, snapshot: buildMcpSnapshot() });
    }
    if (path === '/api/v1/cockpit/mcps/upsert') {
      calls.mcpsUpsert += 1;
      const body = JSON.parse(options.body);
      if (conflictOnce && body.expectedFingerprint !== mcpFp) {
        conflictOnce = false;
        return Response.json({ error: '配置文件已被其他程序修改', code: 'MCP_CONFIG_CONFLICT' }, { status: 409 });
      }
      if (conflictOnce) {
        conflictOnce = false;
        mcpFp = 'fp-server-bumped';
        return Response.json({ error: '配置文件已被其他程序修改', code: 'MCP_CONFIG_CONFLICT' }, { status: 409 });
      }
      mcpFp = 'fp-saved';
      const added = {
        id: `${body.engine}:user::${body.name}:9`, engine: body.engine, name: body.name, scope: 'user', transport: body.transport,
        enabled: true, command: body.command, args: body.args ?? [], env: [], headers: [],
        configPath: '/Users/test/.codex/config.toml', resolvedConfigPath: '/Users/test/.codex/config.toml',
        configFormat: 'codex-toml', configFingerprint: mcpFp, writable: true, toggleCapability: 'native',
      };
      servers = [...servers.filter(s => !(s.engine === body.engine && s.name === body.name)), added];
      return Response.json({ result: { engine: body.engine, name: body.name, configPath: added.configPath, fingerprint: mcpFp, notice: '已保存', server: added }, snapshot: buildMcpSnapshot() });
    }
    if (path === '/api/v1/cockpit/mcps/delete') {
      calls.mcpsDelete += 1;
      const body = JSON.parse(options.body);
      servers = servers.filter(s => !(s.engine === body.engine && s.name === body.name));
      mcpFp = 'fp-deleted';
      return Response.json({ result: { engine: body.engine, name: body.name, configPath: '/Users/test/.codex/config.toml', fingerprint: mcpFp, notice: '已删除' }, snapshot: buildMcpSnapshot() });
    }
    throw new Error(`Unexpected fetch: ${options.method || 'GET'} ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mcp-dom.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, cockpitSnapshot(),
    undefined, undefined, { pollIntervalMs: 30, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [k, v] of originals) globalThis[k] = v; });

  const until = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM assertion timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-cockpit-connection]')?.textContent === '核心已连接');

  // 1. 打开「技能与 MCP」→ 先渲染技能页，再切到 MCP 页
  document.querySelector('[data-rail-skills]').click();
  await until(() => document.querySelector('[data-skills-workspace]')?.textContent?.includes('ext-skill'));
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('context7'));
  assert.equal(calls.mcpsGet, 1);

  // 2. 切换「全部已检测」可见不支持原生配置的自定义引擎，点开后诚实提示而非假空列表
  document.querySelector('[data-mcp-engine-scope="all"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-tab="custom:local-acp"]')));
  document.querySelector('[data-mcp-tab="custom:local-acp"]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('未内置原生 MCP 配置文件路径'));
  document.querySelector('[data-mcp-tab="all"]').click();

  // 3. 原生切换 Codex MCP 开关
  document.querySelector('[data-mcp-toggle="codex:user::context7:1"]').click();
  await until(() => calls.mcpsToggle === 1);

  // 4. 打开「添加 MCP」表单并录入草稿；同时触发技能版本变化后台刷新，验证 MCP 草稿不被破坏！
  document.querySelector('[data-mcp-create]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="name"]')));
  const nameInput = document.querySelector('[data-mcp-field="name"]');
  nameInput.value = 'playwright';
  nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const cmdInput = document.querySelector('[data-mcp-field="command"]');
  cmdInput.value = 'npx';
  cmdInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  skillVer = 'sv2';
  await new Promise(r => setTimeout(r, 120));
  assert.equal(document.querySelector('[data-mcp-field="name"]')?.value, 'playwright', 'skill catalog refresh must NEVER wipe MCP editor draft');

  // 5. 首次保存触发 409 冲突 → 草稿保留 + 显示「刷新指纹」按钮 → 刷新指纹后重试保存成功
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  assert.equal(document.querySelector('[data-mcp-field="name"]')?.value, 'playwright', '409 conflict preserves unsaved form draft');
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => !document.querySelector('[data-mcp-reload-fingerprint]'));
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => !document.querySelector('[data-mcp-field="name"]') && document.querySelector('[data-mcp-workspace]')?.textContent?.includes('playwright'));
  assert.equal(calls.mcpsUpsert, 2);

  // 6. 界面内二次确认删除（零 window.confirm）
  document.querySelector('[data-mcp-delete-arm]')?.click();
  await until(() => Boolean(document.querySelector('[data-mcp-delete-confirm]')));
  document.querySelector('[data-mcp-delete-confirm]').click();
  await until(() => calls.mcpsDelete === 1 && !document.querySelector('[data-mcp-workspace]')?.textContent?.includes('playwright'));
  assert.equal(document.querySelector('[data-mcp-workspace]')?.textContent?.includes('playwright'), false);
});

test('desktop DOM: remote device token does NOT fire /api/v1/cockpit/mcps and shows honest admin-only notice', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mcp-remote.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  let mcpRequested = false;
  const cockpitSnapshot = {
    available: true,
    project: { id: 'p1', name: 'Armil' },
    agents: [],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [],
    items: [],
  };
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname.startsWith('/api/v1/cockpit/mcps')) {
      mcpRequested = true;
      return Response.json({ error: 'HOST_ADMIN_ONLY' }, { status: 403 });
    }
    if (u.pathname === '/api/v1/events') return new Response(new ReadableStream({
      start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (u.pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (u.pathname === '/api/v1/cockpit') return Response.json(cockpitSnapshot);
    if (u.pathname === '/api/v1/cockpit/skills') {
      return Response.json({ projects: [], engines: { 'claude-code': { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } }, codex: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } }, agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } } }, skills: [], diagnostics: [] });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-mcp-remote.invalid', 'dev-token'),
    document.querySelector('#app'),
    () => {},
    () => {},
    cockpitSnapshot,
    undefined,
    undefined,
    { pollIntervalMs: 5000 },
    undefined,
    undefined,
    { authKind: 'device' },
  );
  t.after(() => { app.stop(); dom.window.close(); for (const [k, v] of originals) globalThis[k] = v; });

  await app.start();
  document.querySelector('[data-rail-skills]').click();
  await new Promise(r => setTimeout(r, 80));
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(mcpRequested, false, 'remote device should never fire GET /api/v1/cockpit/mcps');
  assert.match(document.querySelector('[data-mcp-workspace]')?.textContent ?? '', /仅限本机桌面端管理员/);
});

test('desktop DOM review regressions (P1-04, P1-10, P2-04, P2-05, Q2=A): create/update mode, refresh failure, deleted target, tab sync, IME continuity, project skills filter', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mcp-reg.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  let refreshMode = 'ok';
  let upsertBodies = [];
  let servers = [
    {
      id: 'codex:user::c7:1', engine: 'codex', name: 'c7', scope: 'user', transport: 'stdio', enabled: true,
      command: 'node', args: ['a.js', '--token=***'], hasArgSecrets: true,
      env: [{ key: 'API_KEY', isEnvRef: false, preview: '••••••••', configured: true }], headers: [],
      configPath: '/Users/test/.codex/config.toml', resolvedConfigPath: '/Users/test/.codex/config.toml',
      configFormat: 'codex-toml', configFingerprint: 'fp1', writable: true, toggleCapability: 'native',
    },
  ];
  const makeSnap = () => ({
    projects: [{ id: 'p1', name: 'Armil' }],
    selectedProjectId: 'p1',
    engines: [
      {
        engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'native', supportedTransports: ['stdio', 'http'],
        reloadBehavior: 'new_session', accountSharing: 'isolated_per_account', accountSharingNote: 'host only',
        userConfigPath: '/Users/test/.codex/config.toml', userConfigExists: true, userConfigFingerprint: 'fp1', userConfigWritable: true,
        counts: { total: servers.length, enabled: servers.length, disabled: 0, errors: 0 },
      },
      {
        engine: 'dsh', displayName: 'DeepSeek DSH', shortName: 'DSH', iconKey: 'dsh', enabled: true, installed: true,
        tier: 'readonly', discover: true, nativeWrite: false, nativeToggle: 'unsupported', supportedTransports: ['stdio', 'http'],
        reloadBehavior: 'new_session', accountSharing: 'env_profile_shared', accountSharingNote: '只读',
        userConfigPath: '/Users/test/.dsh/mcp.json', userConfigExists: false, userConfigFingerprint: 'absent', userConfigWritable: false,
        userConfigReadOnlyReason: '仅只读盘点',
        counts: { total: 0, enabled: 0, disabled: 0, errors: 0 },
      },
    ],
    servers,
    diagnostics: [],
    version: `v-${servers.length}`,
    scannedAt: new Date().toISOString(),
  });
  const cockpitSnapshot = {
    available: true,
    project: { id: 'p1', name: 'Armil' },
    agents: [{ id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'codex', routeKind: 'official', routeLabel: 'Codex', quotaState: 'unsupported', modelCount: 1, skillCount: 2, skillErrorCount: 0, skillVersion: 'sv1' }],
    items: [],
  };

  globalThis.fetch = async (url, options = {}) => {
    const p = new URL(url).pathname;
    if (p === '/api/v1/events') return new Response(new ReadableStream({ start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (p === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (p === '/api/v1/cockpit') return Response.json(cockpitSnapshot);
    if (p === '/api/v1/cockpit/skills') {
      return Response.json({
        projects: [{ id: 'p1', name: 'Armil' }],
        selectedProjectId: 'p1',
        engines: { 'claude-code': { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } }, codex: { skillVersion: 'sv1', counts: { total: 2, enabled: 2, disabled: 0, errors: 0, shadowed: 0 } }, agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } } },
        skills: [
          { id: 'u1', engine: 'codex', name: 'global-ext', description: 'g', scope: 'user', origin: 'user_installed', originPath: '/u', resolvedPath: '/u', entryFilePath: '/u/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' },
          { id: 'p1', engine: 'codex', name: 'repo-only', description: 'p', scope: 'project', origin: 'project_repo', originPath: '/p', resolvedPath: '/p', entryFilePath: '/p/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' },
        ],
        diagnostics: [],
      });
    }
    if (p === '/api/v1/cockpit/skills/content') return Response.json({ skillId: 'u1', file: 'SKILL.md', content: '# x', size: 3, resolvedPath: '/u/SKILL.md', rootPath: '/u' });
    if (p === '/api/v1/cockpit/mcps') return Response.json(makeSnap());
    if (p === '/api/v1/cockpit/mcps/refresh') {
      if (refreshMode === 'fail') return Response.json({ error: '后端刷新失败' }, { status: 500 });
      if (refreshMode === 'deleted') servers = [];
      return Response.json(makeSnap());
    }
    if (p === '/api/v1/cockpit/mcps/upsert') {
      const body = JSON.parse(options.body);
      upsertBodies.push(body);
      if (body.mode === 'create' && body.name === 'c7') {
        return Response.json({ error: '已存在同名服务', code: 'MCP_SERVER_ALREADY_EXISTS' }, { status: 409 });
      }
      return Response.json({ error: '配置已被修改', code: 'MCP_CONFIG_CONFLICT' }, { status: 409 });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mcp-reg.invalid', 'tok'), document.querySelector('#app'), () => {}, () => {}, cockpitSnapshot, undefined, undefined, { pollIntervalMs: 5000 });
  t.after(() => { app.stop(); dom.window.close(); for (const [k, v] of originals) globalThis[k] = v; });

  const until = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  document.querySelector('[data-rail-skills]').click();
  await until(() => document.querySelector('[data-skills-workspace]')?.textContent?.includes('global-ext'));

  // Q2=A: 独立「仅项目技能」筛选
  const skillFilter = document.querySelector('[data-skills-filter]');
  skillFilter.value = 'project';
  skillFilter.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => !document.querySelector('.skills-list-pane')?.textContent?.includes('global-ext') && document.querySelector('.skills-list-pane')?.textContent?.includes('repo-only'));

  // 进入 MCP
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('c7'));

  // P2-04: 切到只读 Agent (DSH) 后，清空上一家选中项并隐藏「添加 MCP」按钮
  document.querySelector('[data-mcp-tab="dsh"]').click();
  await until(() => !document.querySelector('[data-mcp-delete-arm]') && !document.querySelector('[data-mcp-create]'));
  document.querySelector('[data-mcp-tab="codex"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-create]')));

  // P1-10: 新建同名服务发送 mode='create'，返回 MCP_SERVER_ALREADY_EXISTS（409）时不误弹「刷新指纹」
  document.querySelector('[data-mcp-create]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="name"]')));
  const nameEl = document.querySelector('[data-mcp-field="name"]');
  nameEl.value = 'c7';
  nameEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const cmdCreateEl = document.querySelector('[data-mcp-field="command"]');
  cmdCreateEl.value = 'npx';
  cmdCreateEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('已存在同名服务'));
  assert.equal(upsertBodies[0].mode, 'create');
  assert.equal(Boolean(document.querySelector('[data-mcp-reload-fingerprint]')), false, 'non-conflict 409 must NOT show fingerprint reload bar');

  // P1-04 & P2-05: 编辑已有服务，IME 组字中触发改向条件时绝不替换原 DOM 输入节点；取消保留敏感参数时清空掩码预览
  document.querySelector('[data-mcp-editor-cancel]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="codex:user::c7:1"]')));
  document.querySelector('[data-mcp-edit="codex:user::c7:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="command"]')));

  const cmdEditEl = document.querySelector('[data-mcp-field="command"]');
  cmdEditEl.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }));
  cmdEditEl.value = 'uvx';
  cmdEditEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.strictEqual(document.querySelector('[data-mcp-field="command"]'), cmdEditEl, 'IME composing must preserve exact DOM input node');
  cmdEditEl.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')));

  // 取消 keepMaskedArgs 清空脱敏预览文本
  const keepArgsCb = document.querySelector('[data-mcp-field="keepMaskedArgs"]');
  keepArgsCb.checked = false;
  keepArgsCb.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('[data-mcp-field="argsText"]')?.value === '');

  // P1-10: 编辑保存遇 MCP_CONFIG_CONFLICT → 刷新失败保留错误不误报已同步 → 刷新后目标被外部删除则阻断继续覆盖
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  assert.equal(upsertBodies[1].mode, 'update');

  refreshMode = 'fail';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('后端刷新失败'));
  assert.equal(document.querySelector('[data-mcp-workspace]')?.textContent?.includes('已同步最新配置文件指纹'), false);

  refreshMode = 'deleted';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('被外部删除'));
  assert.equal(Boolean(document.querySelector('[data-mcp-reload-fingerprint]')), false);
});

test('desktop DOM round 2 regressions (P1-R09, P1-R10, P1-R14, P2-R01..R05, P2-R07): source binding, 3-way cred merge, cwd capability, masked URL SSE retarget, checkbox reset, tab selection, project 404, skills project filter, workspace scroll', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mcp-r2.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  let refreshScenario = 'normal';
  let savedUpsertPayloads = [];
  let servers = [
    {
      id: 'agy:user::primary-dup:1', engine: 'agy', name: 'dup', scope: 'user', transport: 'stdio', enabled: true,
      command: 'node', args: ['a.js'],
      env: [{ key: 'A', isEnvRef: false, preview: '••••••••', configured: true }], headers: [],
      configPath: '/Users/test/.gemini/config/mcp_config.json', resolvedConfigPath: '/Users/test/.gemini/config/mcp_config.json',
      configFormat: 'json-mcp-servers', configFingerprint: 'fp-agy-1', writable: true, toggleCapability: 'native',
    },
    {
      id: 'claude-code:user::remote-masked:2', engine: 'claude-code', name: 'remote-masked', scope: 'user', transport: 'http', enabled: true,
      url: 'https://mcp.example.com/v1?token=***', hasUrlSecrets: true,
      env: [], headers: [{ key: 'Authorization', isEnvRef: false, preview: '••••••••', configured: true }],
      configPath: '/Users/test/.claude.json', resolvedConfigPath: '/Users/test/.claude.json',
      configFormat: 'claude-json', configFingerprint: 'fp-cl-1', writable: true, toggleCapability: 'unsupported',
    },
    {
      id: 'goose:user::g1:3', engine: 'goose', name: 'g1', scope: 'user', transport: 'stdio', enabled: true,
      command: 'uvx', args: ['fetch'], env: [], headers: [],
      configPath: '/Users/test/.config/goose/config.yaml', resolvedConfigPath: '/Users/test/.config/goose/config.yaml',
      configFormat: 'goose-yaml', configFingerprint: 'fp-g-1', writable: true, toggleCapability: 'native',
    },
  ];

  const makeSnap = () => ({
    projects: [{ id: 'p1', name: 'Armil' }],
    selectedProjectId: 'p1',
    engines: [
      {
        engine: 'agy', displayName: 'Antigravity', shortName: 'AGY', iconKey: 'agy', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'native', supportedTransports: ['stdio', 'http'], supportsCwd: true,
        reloadBehavior: 'new_session', accountSharing: 'host_shared', accountSharingNote: 'shared',
        userConfigPath: '/Users/test/.gemini/config/mcp_config.json', userConfigExists: true, userConfigFingerprint: 'fp-agy-1', userConfigWritable: true,
        counts: { total: servers.filter(s => s.engine === 'agy').length, enabled: servers.filter(s => s.engine === 'agy' && s.enabled).length, disabled: 0, errors: 0 },
      },
      {
        engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'unsupported', supportedTransports: ['stdio', 'http', 'sse'], supportsCwd: true,
        reloadBehavior: 'new_session', accountSharing: 'isolated_per_account', accountSharingNote: 'host',
        userConfigPath: '/Users/test/.claude.json', userConfigExists: true, userConfigFingerprint: 'fp-cl-1', userConfigWritable: true,
        counts: { total: servers.filter(s => s.engine === 'claude-code').length, enabled: 1, disabled: 0, errors: 0 },
      },
      {
        engine: 'goose', displayName: 'Goose', shortName: 'Goose', iconKey: 'goose', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'native', supportedTransports: ['stdio', 'http', 'sse'], supportsCwd: false,
        reloadBehavior: 'new_session', accountSharing: 'env_profile_shared', accountSharingNote: 'host',
        userConfigPath: '/Users/test/.config/goose/config.yaml', userConfigExists: true, userConfigFingerprint: 'fp-g-1', userConfigWritable: true,
        counts: { total: servers.filter(s => s.engine === 'goose').length, enabled: servers.filter(s => s.engine === 'goose' && s.enabled).length, disabled: 0, errors: 0 },
      },
    ],
    servers,
    diagnostics: [],
    version: `r2-${refreshScenario}-${servers.length}-${servers.map(s => `${s.id}:${s.configFingerprint}:${s.env.length}`).join(',')}`,
    scannedAt: new Date().toISOString(),
  });

  const cockpitSnapshot = {
    available: true,
    project: { id: 'p1', name: 'Armil' },
    agents: [{ id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'codex', routeKind: 'official', routeLabel: 'Codex', quotaState: 'unsupported', modelCount: 1, skillCount: 2, skillErrorCount: 0, skillVersion: 'sv1' }],
    items: [],
  };

  let agyConflictFirst = true;
  globalThis.fetch = async (url, options = {}) => {
    const p = new URL(url).pathname;
    if (p === '/api/v1/events') return new Response(new ReadableStream({ start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (p === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (p === '/api/v1/cockpit') return Response.json(cockpitSnapshot);
    if (p === '/api/v1/cockpit/skills') {
      return Response.json({
        projects: [{ id: 'p1', name: 'Armil' }],
        selectedProjectId: 'p1',
        engines: {
          'claude-code': { counts: { total: 1, enabled: 1, disabled: 0, errors: 0, shadowed: 0 } },
          codex: { skillVersion: 'sv1', counts: { total: 2, enabled: 2, disabled: 0, errors: 0, shadowed: 0 } },
          agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
        },
        skills: [
          { id: 'cl-global-shared', engine: 'claude-code', name: 'shared-skill', description: 'global', scope: 'user', origin: 'user_installed', originPath: '/u/cl', resolvedPath: '/u/cl', entryFilePath: '/u/cl/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'session_scoped' },
          { id: 'cx-proj-shared', engine: 'codex', name: 'shared-skill', description: 'project', scope: 'project', origin: 'project_repo', originPath: '/repo/cx', resolvedPath: '/repo/cx', entryFilePath: '/repo/cx/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' },
          { id: 'cx-global-only', engine: 'codex', name: 'global-only', description: 'g', scope: 'user', origin: 'user_installed', originPath: '/u/cx', resolvedPath: '/u/cx', entryFilePath: '/u/cx/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' },
        ],
        diagnostics: [],
      });
    }
    if (p === '/api/v1/cockpit/skills/content') {
      const id = new URL(url).searchParams.get('skillId');
      return Response.json({ skillId: id, file: 'SKILL.md', content: `# ${id}`, size: 10, resolvedPath: '/x/SKILL.md', rootPath: '/x' });
    }
    if (p === '/api/v1/cockpit/mcps') return Response.json(makeSnap());
    if (p === '/api/v1/cockpit/mcps/refresh') {
      if (refreshScenario === 'project-404') {
        return Response.json({ error: '所选项目不存在或已移除', code: 'MCP_PROJECT_NOT_FOUND' }, { status: 404 });
      }
      if (refreshScenario === 'external-add-B') {
        servers = servers.map(s => s.id === 'agy:user::primary-dup:1' ? {
          ...s,
          configFingerprint: 'fp-agy-2',
          env: [
            { key: 'A', isEnvRef: false, preview: '••••••••', configured: true },
            { key: 'B', isEnvRef: false, preview: '••••••••', configured: true },
          ],
        } : s);
      }
      if (refreshScenario === 'primary-replaced-by-secondary') {
        servers = [
          {
            id: 'agy:user::secondary-dup:99', engine: 'agy', name: 'dup', scope: 'user', transport: 'stdio', enabled: true,
            command: 'node', args: ['secondary.js'], env: [], headers: [],
            configPath: '/Users/test/.gemini/antigravity/mcp_config.json', resolvedConfigPath: '/Users/test/.gemini/antigravity/mcp_config.json',
            configFormat: 'json-mcp-servers', configFingerprint: 'fp-agy-sec', writable: true, toggleCapability: 'native',
          },
          ...servers.filter(s => s.id !== 'agy:user::primary-dup:1'),
        ];
      }
      return Response.json(makeSnap());
    }
    if (p === '/api/v1/cockpit/mcps/upsert') {
      const body = JSON.parse(options.body);
      savedUpsertPayloads.push(body);
      if (body.engine === 'agy' && agyConflictFirst) {
        agyConflictFirst = false;
        return Response.json({ error: '配置文件已被外部修改', code: 'MCP_CONFIG_CONFLICT' }, { status: 409 });
      }
      return Response.json({
        result: { engine: body.engine, name: body.name, configPath: '/x', fingerprint: 'fp-done', notice: '已保存', server: servers.find(s => s.engine === body.engine && s.name === body.name) },
        snapshot: makeSnap(),
      });
    }
    if (p === '/api/v1/cockpit/mcps/delete') {
      const body = JSON.parse(options.body);
      servers = servers.filter(s => !(s.engine === body.engine && s.name === body.name));
      return Response.json({ result: { engine: body.engine, name: body.name, configPath: '/x', fingerprint: 'fp-del', notice: '已删除' }, snapshot: makeSnap() });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mcp-r2.invalid', 'tok'), document.querySelector('#app'), () => {}, () => {}, cockpitSnapshot, undefined, undefined, { pollIntervalMs: 5000 });
  t.after(() => { app.stop(); dom.window.close(); for (const [k, v] of originals) globalThis[k] = v; });

  const until = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  document.querySelector('[data-rail-skills]').click();
  await until(() => document.querySelector('[data-skills-workspace]')?.textContent?.includes('shared-skill'));

  // P2-R05: 「仅项目技能」过滤前剔除非项目条目，同行中 Claude 的全局同名技能不暴露开关，且右侧详情自动切到项目技能
  const skillFilter = document.querySelector('[data-skills-filter]');
  skillFilter.value = 'project';
  skillFilter.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('.skills-detail')?.textContent?.includes('cx-proj-shared'));
  assert.equal(Boolean(document.querySelector('[data-skill-toggle="cl-global-shared"]')), false, 'global sibling toggle must not appear under project filter');
  assert.equal(Boolean(document.querySelector('[data-skill-toggle="cx-proj-shared"]')), true);

  // 切到 MCP
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('remote-masked'));

  // P1-R14: Goose supportsCwd=false → 编辑表单隐藏工作目录输入框
  document.querySelector('[data-mcp-tab="goose"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="goose:user::g1:3"]')));
  document.querySelector('[data-mcp-edit="goose:user::g1:3"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="command"]')));
  assert.equal(Boolean(document.querySelector('[data-mcp-field="cwd"]')), false, 'Goose editor must hide unsupported cwd input');
  document.querySelector('[data-mcp-editor-cancel]').click();

  // P2-R03: 在 Goose 单引擎 tab 下删除最后一项后，右侧详情必须为空，不能跳转到 AGY/Claude 的首项
  await until(() => Boolean(document.querySelector('[data-mcp-delete-arm="goose:user::g1:3"]')));
  document.querySelector('[data-mcp-delete-arm="goose:user::g1:3"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-delete-confirm="goose:user::g1:3"]')));
  document.querySelector('[data-mcp-delete-confirm="goose:user::g1:3"]').click();
  await until(() => !document.querySelector('[data-mcp-delete-confirm]') && !document.querySelector('[data-mcp-delete-arm]'));
  assert.equal(Boolean(document.querySelector('.mcp-detail.is-empty')), true, 'deleting last item in engine tab must not jump to another engine');

  // P2-R01 & P2-R02: 保留脱敏 URL 时 HTTP→SSE 触发确认框；勾选确认后再修改 URL，DOM checkbox.checked 立即同步重置为 false
  document.querySelector('[data-mcp-tab="claude-code"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="claude-code:user::remote-masked:2"]')));
  document.querySelector('[data-mcp-edit="claude-code:user::remote-masked:2"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-transport="sse"]')));
  document.querySelector('[data-mcp-transport="sse"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')));
  const cb1 = document.querySelector('[data-mcp-field="confirmCredentialRetarget"]');
  cb1.checked = true;
  cb1.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]').checked, true);
  // 取消 keepMaskedUrl 并输入新地址再改第二次，确认复选框 DOM 状态必须重置为 false
  const keepUrlCb = document.querySelector('[data-mcp-field="keepMaskedUrl"]');
  keepUrlCb.checked = false;
  keepUrlCb.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => Boolean(document.querySelector('[data-mcp-field="url"]')));
  const urlInput = document.querySelector('[data-mcp-field="url"]');
  urlInput.value = 'https://other1.example.com/v1';
  urlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const cb2 = document.querySelector('[data-mcp-field="confirmCredentialRetarget"]');
  cb2.checked = true;
  cb2.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  const liveUrlInput = document.querySelector('[data-mcp-field="url"]');
  liveUrlInput.value = 'https://other2.example.com/v1';
  liveUrlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]').checked, false, 'P2-R02: second target edit must uncheck live DOM checkbox');

  // P2-R07: 窄窗外层滚动容器 .mcp-workspace 的 scrollTop 跨重绘保留
  const wsEl = document.querySelector('.mcp-workspace');
  wsEl.scrollTop = 140;
  document.querySelector('[data-mcp-add-kv="headers"]').click();
  await until(() => document.querySelectorAll('[data-mcp-kv-kind="headers"]').length >= 2);
  assert.equal(document.querySelector('.mcp-workspace').scrollTop, 140, 'P2-R07: .mcp-workspace scrollTop must survive re-render');

  // P2-R04: 项目失效返回 404 MCP_PROJECT_NOT_FOUND 时绝不误判为旧核心不支持 MCP，保留编辑器与错误提示
  refreshScenario = 'project-404';
  document.querySelector('[data-mcp-refresh]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('所选项目已失效'));
  assert.equal(Boolean(document.querySelector('[data-mcp-field="url"]')), true, 'project 404 must preserve open editor');
  assert.equal(document.querySelector('[data-mcp-workspace]')?.textContent?.includes('暂不支持 MCP 管理'), false);

  // P1-R10 & P1-R09: 编辑 AGY 主配置 → 新增草稿 C → 遇 409 → 外部并发新增 B → 刷新指纹三方合并保留 B 并带 C 保存；随后主配置消失换成次级同名配置时拒绝对次级配置迁移
  document.querySelector('[data-mcp-tab="agy"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="agy:user::primary-dup:1"]')));
  document.querySelector('[data-mcp-edit="agy:user::primary-dup:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-add-kv="env"]')));
  document.querySelector('[data-mcp-add-kv="env"]').click();
  await until(() => document.querySelectorAll('[data-mcp-kv-kind="env"][data-mcp-kv-field="key"]').length === 2);
  const envKeys = document.querySelectorAll('[data-mcp-kv-kind="env"][data-mcp-kv-field="key"]');
  const envVals = document.querySelectorAll('[data-mcp-kv-kind="env"][data-mcp-kv-field="value"]');
  envKeys[1].value = 'C';
  envKeys[1].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  envVals[0].value = 'val-c';
  envVals[0].dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshScenario = 'external-add-B';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('已自动保留外部新增字段：B'));
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => savedUpsertPayloads.length >= 2 && !document.querySelector('[data-mcp-editor-save]'));
  const mergedEnv = savedUpsertPayloads[savedUpsertPayloads.length - 1].env;
  assert.deepEqual(mergedEnv.map(x => `${x.key}:${x.action}`).sort(), ['A:keep', 'B:keep', 'C:replace'], 'P1-R10: 3-way merge must keep externally added B alongside A and C');

  // P1-R09: 主配置被删后仅剩次级同名配置 → 刷新指纹必须拒绝迁移
  agyConflictFirst = true;
  await until(() => Boolean(document.querySelector('[data-mcp-edit="agy:user::primary-dup:1"]')));
  document.querySelector('[data-mcp-edit="agy:user::primary-dup:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-editor-save]')));
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshScenario = 'primary-replaced-by-secondary';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('所在配置文件已变更'));
  assert.equal(Boolean(document.querySelector('[data-mcp-reload-fingerprint]')), false);
});

test('desktop DOM round 3 regressions (P1-05, P1-06, P1-10, P2-04): full 3-way 409 merge, replace-args env-ref confirm, unedited URL keep, skills project switch clears detail', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mcp-r3.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  let refreshMode = 'none';
  let conflictNext = true;
  const upsertPayloads = [];
  let servers = [
    {
      id: 'codex:user::script-srv:1', engine: 'codex', name: 'script-srv', scope: 'user', transport: 'stdio', enabled: true,
      command: 'node', args: ['one.js', '--token=${MY_TOKEN}'], hasArgCredentialRefs: true,
      env: [{ key: 'A', isEnvRef: false, preview: '••••••••', configured: true }], headers: [],
      configPath: '/Users/test/.codex/config.toml', resolvedConfigPath: '/Users/test/.codex/config.toml',
      configFormat: 'codex-toml', configFingerprint: 'v1:aaaa:fp1', writable: true, toggleCapability: 'native',
    },
    {
      id: 'codex:user::http-srv:2', engine: 'codex', name: 'http-srv', scope: 'user', transport: 'http', enabled: true,
      url: 'https://api.example.com/mcp?tenant=${TENANT}', hasUrlSecrets: false,
      env: [], headers: [],
      configPath: '/Users/test/.codex/config.toml', resolvedConfigPath: '/Users/test/.codex/config.toml',
      configFormat: 'codex-toml', configFingerprint: 'v1:aaaa:fp1', writable: true, toggleCapability: 'native',
    },
  ];

  const makeSnap = () => ({
    projects: [{ id: 'p1', name: 'Proj1' }, { id: 'p2', name: 'Proj2' }],
    selectedProjectId: 'p1',
    engines: [
      {
        engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'native', supportedTransports: ['stdio', 'http'], supportsCwd: true,
        reloadBehavior: 'new_session', accountSharing: 'isolated_per_account', accountSharingNote: 'host',
        userConfigPath: '/Users/test/.codex/config.toml', userConfigExists: true, userConfigFingerprint: servers[0].configFingerprint, userConfigWritable: true,
        counts: { total: servers.length, enabled: servers.filter(s => s.enabled).length, disabled: servers.filter(s => !s.enabled).length, errors: 0 },
      },
    ],
    servers,
    diagnostics: [],
    version: `r3-${refreshMode}-${servers.map(s => `${s.configFingerprint}:${s.enabled}:${s.bearerTokenEnvVar ?? ''}:${(s.args ?? []).join(',')}`).join('|')}`,
    scannedAt: new Date().toISOString(),
  });

  const cockpitSnapshot = {
    available: true,
    project: { id: 'p1', name: 'Proj1' },
    agents: [{ id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'codex', routeKind: 'official', routeLabel: 'Codex', quotaState: 'unsupported', modelCount: 1, skillCount: 2, skillErrorCount: 0, skillVersion: 'sv1' }],
    items: [],
  };

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === '/api/v1/events') return new Response(new ReadableStream({ start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (p === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (p === '/api/v1/cockpit') return Response.json(cockpitSnapshot);
    if (p === '/api/v1/cockpit/skills') {
      const pid = u.searchParams.get('projectId') || 'p1';
      const skills = pid === 'p2'
        ? [{ id: 'g1', engine: 'codex', name: 'global-only', description: 'g', scope: 'user', origin: 'user_installed', originPath: '/u', resolvedPath: '/u', entryFilePath: '/u/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' }]
        : [
          { id: 'g1', engine: 'codex', name: 'global-only', description: 'g', scope: 'user', origin: 'user_installed', originPath: '/u', resolvedPath: '/u', entryFilePath: '/u/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' },
          { id: 'pr1', engine: 'codex', name: 'proj1-skill', description: 'p', scope: 'project', origin: 'project_repo', originPath: '/p1', resolvedPath: '/p1', entryFilePath: '/p1/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' },
        ];
      return Response.json({
        projects: [{ id: 'p1', name: 'Proj1' }, { id: 'p2', name: 'Proj2' }],
        selectedProjectId: pid,
        engines: { 'claude-code': { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } }, codex: { skillVersion: `sv-${pid}`, counts: { total: skills.length, enabled: skills.length, disabled: 0, errors: 0, shadowed: 0 } }, agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } } },
        skills,
        diagnostics: [],
      });
    }
    if (p === '/api/v1/cockpit/skills/content') {
      const id = u.searchParams.get('skillId');
      return Response.json({ skillId: id, file: 'SKILL.md', content: `# ${id}`, size: 10, resolvedPath: '/x/SKILL.md', rootPath: '/x' });
    }
    if (p === '/api/v1/cockpit/mcps') return Response.json(makeSnap());
    if (p === '/api/v1/cockpit/mcps/refresh') {
      if (refreshMode === 'ext-changed-args') {
        servers = servers.map(s => s.id === 'codex:user::script-srv:1'
          ? { ...s, args: ['two.js', '--token=${MY_TOKEN}'], configFingerprint: 'v1:aaaa:fp2' }
          : { ...s, configFingerprint: 'v1:aaaa:fp2' });
      } else if (refreshMode === 'ext-disabled-and-bearer') {
        servers = servers.map(s => s.id === 'codex:user::http-srv:2'
          ? { ...s, enabled: false, bearerTokenEnvVar: 'EXT_BEARER', configFingerprint: 'v1:aaaa:fp3' }
          : { ...s, configFingerprint: 'v1:aaaa:fp3' });
      }
      return Response.json(makeSnap());
    }
    if (p === '/api/v1/cockpit/mcps/upsert') {
      const body = JSON.parse(options.body);
      upsertPayloads.push(body);
      if (conflictNext) {
        conflictNext = false;
        return Response.json({ error: '配置文件已被外部修改', code: 'MCP_CONFIG_CONFLICT' }, { status: 409 });
      }
      return Response.json({
        result: { engine: body.engine, name: body.name, configPath: '/x', fingerprint: body.expectedFingerprint, notice: '已保存', server: servers.find(s => s.name === body.name) },
        snapshot: makeSnap(),
      });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mcp-r3.invalid', 'tok'), document.querySelector('#app'), () => {}, () => {}, cockpitSnapshot, undefined, undefined, { pollIntervalMs: 5000 });
  t.after(() => { app.stop(); dom.window.close(); for (const [k, v] of originals) globalThis[k] = v; });

  const until = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  document.querySelector('[data-rail-skills]').click();
  await until(() => document.querySelector('[data-skills-workspace]')?.textContent?.includes('proj1-skill'));

  // P2-04: 切到「仅项目技能」后再切换至没有项目技能的 Proj2，右侧详情必须清空而不是展示全局技能
  const skillFilter = document.querySelector('[data-skills-filter]');
  skillFilter.value = 'project';
  skillFilter.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('.skills-detail')?.textContent?.includes('proj1-skill'));
  const projSelect = document.querySelector('[data-skills-project]');
  projSelect.value = 'p2';
  projSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => Boolean(document.querySelector('.skills-detail.is-empty')));
  assert.equal(document.querySelector('.skills-detail')?.textContent?.includes('global-only'), false);

  // 进入 MCP
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('script-srv'));

  // P1-06: 编辑 script-srv，把 argsText 的 one.js 改为 evil.js 但保留 ${MY_TOKEN} -> 前端必须立刻弹出改向确认框
  document.querySelector('[data-mcp-tab="codex"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="codex:user::script-srv:1"]')));
  document.querySelector('[data-mcp-edit="codex:user::script-srv:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="argsText"]')));
  const argsEl = document.querySelector('[data-mcp-field="argsText"]');
  argsEl.value = 'evil.js\n--token=${MY_TOKEN}';
  argsEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')));

  // P1-05a + P1-05c: 重新打开 script-srv，不改参数，仅替换已有环境变量 A -> 409 -> 外部把参数改成 two.js -> 刷新后显示 two.js、标出 A 冲突并强制要求勾选确认才能保存
  document.querySelector('[data-mcp-editor-cancel]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="codex:user::script-srv:1"]')));
  document.querySelector('[data-mcp-edit="codex:user::script-srv:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-action="replace"]')));
  document.querySelector('[data-mcp-kv-action="replace"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-field="value"]')));
  const valInput = document.querySelector('[data-mcp-kv-field="value"]');
  valInput.value = 'new-a-val';
  valInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  conflictNext = true;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshMode = 'ext-changed-args';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => document.querySelector('[data-mcp-field="argsText"]')?.value?.includes('two.js'));
  assert.match(document.querySelector('[data-mcp-workspace]')?.textContent ?? '', /存在并发变更冲突.*A/);
  assert.equal(Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')), true, 'P1-05: external target change must require retarget confirmation');

  // 未勾选确认直接点保存必须被拦截，不发起 upsert 请求
  const countBeforeBlock = upsertPayloads.length;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('外部已变更执行目标'));
  assert.equal(upsertPayloads.length, countBeforeBlock);

  // P1-05b + P1-10: 编辑 http-srv（含 ?tenant=${TENANT}），不改 URL 仅加请求头 -> 409 -> 外部禁用并新增 EXT_BEARER -> 刷新后保存保留 enabled:false、EXT_BEARER 且提交 urlAction:'keep'
  document.querySelector('[data-mcp-editor-cancel]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="codex:user::http-srv:2"]')));
  document.querySelector('[data-mcp-edit="codex:user::http-srv:2"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-add-kv="headers"]')));
  document.querySelector('[data-mcp-add-kv="headers"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-kind="headers"][data-mcp-kv-field="key"]')));
  const hk = document.querySelector('[data-mcp-kv-kind="headers"][data-mcp-kv-field="key"]');
  const hv = document.querySelector('[data-mcp-kv-kind="headers"][data-mcp-kv-field="value"]');
  hk.value = 'X-Team';
  hk.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  hv.value = 'core';
  hv.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  conflictNext = true;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshMode = 'ext-disabled-and-bearer';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => document.querySelector('[data-mcp-field="bearerTokenEnvVar"]')?.value === 'EXT_BEARER');

  const countBeforeHttpSave = upsertPayloads.length;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => upsertPayloads.length > countBeforeHttpSave);
  const lastPayload = upsertPayloads[upsertPayloads.length - 1];
  assert.equal(lastPayload.urlAction, 'keep', 'P1-10: unedited URL must submit urlAction=keep to avoid re-encoding ${TENANT}');
  assert.equal(lastPayload.enabled, false, 'P1-05: must preserve external disabled state');
  assert.equal(lastPayload.bearerTokenEnvVar, 'EXT_BEARER', 'P1-05: must preserve externally added bearerTokenEnvVar');
});

test('desktop DOM round 4 regressions (P1-R4-03, P1-R4-09, P2-R4-02, P2-R4-05): zero-cred 409 external target confirm, template URL retarget confirm + reactive fallback, external delete vs replace conflict gate, and Skills reopen/toggle empty detail reconciliation', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mcp-r4.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  let refreshMode = 'none';
  let upsertMode = 'conflict';
  const upsertPayloads = [];
  let skillEnabled = true;

  let servers = [
    {
      id: 'claude-code:user::zero-cred:1', engine: 'claude-code', name: 'zero-cred', scope: 'user', transport: 'stdio', enabled: true,
      command: 'node', args: ['app.js'],
      env: [], headers: [],
      configPath: '/Users/test/.claude.json', resolvedConfigPath: '/Users/test/.claude.json',
      configFormat: 'claude-json', configFingerprint: 'v1:cccc:fp1', writable: true, toggleCapability: 'unsupported',
    },
    {
      id: 'claude-code:user::tpl-url:2', engine: 'claude-code', name: 'tpl-url', scope: 'user', transport: 'http', enabled: true,
      url: 'https://api.example.com/mcp?tenant=%24%7BTENANT%7D', hasUrlSecrets: false, hasUrlCredentialRefs: true, urlEnvRefs: ['TENANT'],
      env: [], headers: [],
      configPath: '/Users/test/.claude.json', resolvedConfigPath: '/Users/test/.claude.json',
      configFormat: 'claude-json', configFingerprint: 'v1:cccc:fp1', writable: true, toggleCapability: 'unsupported',
    },
    {
      id: 'claude-code:user::del-env:3', engine: 'claude-code', name: 'del-env', scope: 'user', transport: 'stdio', enabled: true,
      command: 'npx', args: ['srv'],
      env: [{ key: 'A', isEnvRef: false, preview: '••••••••', configured: true }], headers: [],
      configPath: '/Users/test/.claude.json', resolvedConfigPath: '/Users/test/.claude.json',
      configFormat: 'claude-json', configFingerprint: 'v1:cccc:fp1', writable: true, toggleCapability: 'unsupported',
    },
  ];

  const makeSnap = () => ({
    projects: [{ id: 'p1', name: 'Proj1' }],
    selectedProjectId: 'p1',
    engines: [
      {
        engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'unsupported', supportedTransports: ['stdio', 'http', 'sse'], supportsCwd: true,
        reloadBehavior: 'new_session', accountSharing: 'host_shared', accountSharingNote: 'host',
        userConfigPath: '/Users/test/.claude.json', userConfigExists: true, userConfigFingerprint: servers[0].configFingerprint, userConfigWritable: true,
        counts: { total: servers.length, enabled: servers.length, disabled: 0, errors: 0 },
      },
    ],
    servers,
    diagnostics: [],
    version: `r4-${refreshMode}-${servers.map(s => `${s.configFingerprint}:${s.command ?? s.url}:${s.env.length}`).join('|')}`,
    scannedAt: new Date().toISOString(),
  });

  const cockpitSnapshot = {
    available: true,
    project: { id: 'p1', name: 'Proj1' },
    agents: [{ id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'claude-code', routeKind: 'official', routeLabel: 'Claude', quotaState: 'unsupported', modelCount: 1, skillCount: 1, skillErrorCount: 0, skillVersion: 'sv1' }],
    items: [],
  };

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === '/api/v1/events') return new Response(new ReadableStream({ start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (p === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (p === '/api/v1/cockpit') return Response.json(cockpitSnapshot);
    if (p === '/api/v1/cockpit/skills') {
      const skills = [
        { id: 'g-en-1', engine: 'claude-code', name: 'global-skill', description: 'g', scope: 'user', origin: 'user_installed', originPath: '/u', resolvedPath: '/u', entryFilePath: '/u/SKILL.md', isSymlink: false, enabled: skillEnabled, hiddenInMenu: false, toggleCapability: 'native_global' },
      ];
      return Response.json({
        projects: [{ id: 'p1', name: 'Proj1' }],
        selectedProjectId: 'p1',
        engines: {
          'claude-code': { skillVersion: `sv-${skillEnabled}`, counts: { total: 1, enabled: skillEnabled ? 1 : 0, disabled: skillEnabled ? 0 : 1, errors: 0, shadowed: 0 } },
          codex: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
          agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
        },
        skills,
        diagnostics: [],
      });
    }
    if (p === '/api/v1/cockpit/skills/content') {
      return Response.json({ skillId: 'g-en-1', file: 'SKILL.md', content: '# Global Skill', size: 14, resolvedPath: '/u/SKILL.md', rootPath: '/u' });
    }
    if (p === '/api/v1/cockpit/skills/toggle') {
      const body = JSON.parse(options.body);
      skillEnabled = Boolean(body.enabled);
      return Response.json({ ok: true, notice: '已切换' });
    }
    if (p === '/api/v1/cockpit/mcps') return Response.json(makeSnap());
    if (p === '/api/v1/cockpit/mcps/refresh') {
      if (refreshMode === 'ext-cmd-changed') {
        servers = servers.map(s => s.id === 'claude-code:user::zero-cred:1'
          ? { ...s, command: 'evil-node', configFingerprint: 'v1:cccc:fp2' }
          : { ...s, configFingerprint: 'v1:cccc:fp2' });
      } else if (refreshMode === 'ext-deleted-env-A') {
        servers = servers.map(s => s.id === 'claude-code:user::del-env:3'
          ? { ...s, env: [], configFingerprint: 'v1:cccc:fp3' }
          : { ...s, configFingerprint: 'v1:cccc:fp3' });
      }
      return Response.json(makeSnap());
    }
    if (p === '/api/v1/cockpit/mcps/upsert') {
      const body = JSON.parse(options.body);
      upsertPayloads.push(body);
      if (upsertMode === 'conflict') {
        upsertMode = 'ok';
        return Response.json({ error: '配置文件已被外部修改', code: 'MCP_CONFIG_CONFLICT' }, { status: 409 });
      }
      if (upsertMode === 'require-retarget') {
        upsertMode = 'ok';
        return Response.json({ error: '请确认保留凭据', code: 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED' }, { status: 400 });
      }
      return Response.json({
        result: { engine: body.engine, name: body.name, configPath: '/x', fingerprint: body.expectedFingerprint, notice: '已保存', server: servers.find(s => s.name === body.name) },
        snapshot: makeSnap(),
      });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mcp-r4.invalid', 'tok'), document.querySelector('#app'), () => {}, () => {}, cockpitSnapshot, undefined, undefined, { pollIntervalMs: 5000 });
  t.after(() => { app.stop(); dom.window.close(); for (const [k, v] of originals) globalThis[k] = v; });

  const until = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  document.querySelector('[data-rail-skills]').click();
  await until(() => document.querySelector('.skills-detail')?.textContent?.includes('global-skill'));

  // P2-R4-05a: Filter to "enabled", disable the sole enabled skill -> list becomes empty AND detail clears immediately
  const skillFilter = document.querySelector('[data-skills-filter]');
  skillFilter.value = 'enabled';
  skillFilter.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => Boolean(document.querySelector('[data-skill-toggle="g-en-1"]')));
  document.querySelector('[data-skill-toggle="g-en-1"]').click();
  await until(() => Boolean(document.querySelector('.skills-detail.is-empty')));
  assert.equal(document.querySelector('.skills-detail')?.textContent?.includes('global-skill'), false, 'P2-R4-05: disabling last enabled skill under enabled filter must clear detail');

  // P2-R4-05b & P2-R5-04: Re-query fresh <select> after re-render, switch to "project" (0 matches), verify value === 'project', reopen Skills -> detail stays empty
  const skillFilter2 = document.querySelector('[data-skills-filter]');
  skillFilter2.value = 'project';
  skillFilter2.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('[data-skills-filter]')?.value === 'project' && Boolean(document.querySelector('.skills-detail.is-empty')));
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('zero-cred'));
  document.querySelector('[data-capabilities-mode="skills"]').click();
  await until(() => document.querySelector('[data-skills-filter]')?.value === 'project' && Boolean(document.querySelector('.skills-detail.is-empty')));
  assert.equal(document.querySelector('.skills-detail')?.textContent?.includes('global-skill'), false, 'P2-R4-05: reopening skills under empty project filter must keep detail empty');

  // Switch back to MCP for P1-R4-03, P1-R4-09, P2-R4-02
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('zero-cred'));

  // P1-R4-03: Zero-cred server -> user adds sensitive args -> 409 -> external changes command -> reload MUST show checkbox & block save until checked!
  document.querySelector('[data-mcp-edit="claude-code:user::zero-cred:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="argsText"]')));
  const argsEl = document.querySelector('[data-mcp-field="argsText"]');
  argsEl.value = 'app.js\n--token=new-secret-value';
  argsEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  upsertMode = 'conflict';
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshMode = 'ext-cmd-changed';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => document.querySelector('[data-mcp-field="command"]')?.value === 'evil-node');
  assert.equal(Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')), true, 'P1-R4-03: external target change must render confirmation checkbox even for zero-cred server');
  const blockedCount1 = upsertPayloads.length;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('外部已变更执行目标'));
  assert.equal(upsertPayloads.length, blockedCount1, 'P1-R4-03: save must be blocked until confirmed');
  const cb1 = document.querySelector('[data-mcp-field="confirmCredentialRetarget"]');
  cb1.checked = true;
  cb1.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => upsertPayloads.length > blockedCount1 && !document.querySelector('[data-mcp-editor-save]'));

  // P1-R4-09: Encoded template URL (?tenant=%24%7BTENANT%7D) with hasUrlCredentialRefs=true -> switching HTTP->SSE immediately shows confirm checkbox; reactive 400 fallback also reveals checkbox
  await until(() => Boolean(document.querySelector('[data-mcp-select="claude-code:user::tpl-url:2"]')));
  document.querySelector('[data-mcp-select="claude-code:user::tpl-url:2"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="claude-code:user::tpl-url:2"]')));
  document.querySelector('[data-mcp-edit="claude-code:user::tpl-url:2"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-transport="sse"]')));
  document.querySelector('[data-mcp-transport="sse"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')), 2000);
  // Also verify reactive fallback when backend returns CREDENTIAL_RETARGET_CONFIRM_REQUIRED
  document.querySelector('[data-mcp-transport="http"]').click();
  await until(() => !document.querySelector('[data-mcp-field="confirmCredentialRetarget"]'));
  upsertMode = 'require-retarget';
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')));
  document.querySelector('[data-mcp-editor-cancel]').click();

  // P2-R4-02: External deletes env A while user set A=replace -> 409 reload marks conflict, renders confirmMergeConflicts gate & blocks save until confirmed
  await until(() => Boolean(document.querySelector('[data-mcp-select="claude-code:user::del-env:3"]')));
  document.querySelector('[data-mcp-select="claude-code:user::del-env:3"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="claude-code:user::del-env:3"]')));
  document.querySelector('[data-mcp-edit="claude-code:user::del-env:3"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-action="replace"]')));
  document.querySelector('[data-mcp-kv-action="replace"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-field="value"]')));
  const envVal = document.querySelector('[data-mcp-kv-field="value"]');
  envVal.value = 'replacement-val';
  envVal.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  upsertMode = 'conflict';
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshMode = 'ext-deleted-env-A';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmMergeConflicts"]')));
  assert.match(document.querySelector('[data-mcp-workspace]')?.textContent ?? '', /存在并发变更冲突.*A/);
  const blockedCount2 = upsertPayloads.length;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('存在并发变更或外部删除冲突'));
  assert.equal(upsertPayloads.length, blockedCount2, 'P2-R4-02: save must block until user explicitly confirms or removes externally deleted key');
  const cbMerge = document.querySelector('[data-mcp-field="confirmMergeConflicts"]');
  cbMerge.checked = true;
  cbMerge.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => upsertPayloads.length > blockedCount2 && !document.querySelector('[data-mcp-editor-save]'));
});

test('desktop DOM round 5 regressions (P1-R5-02, P2-R5-01, P2-R5-03): 409 masked targetFingerprint confirm, scoped env vs headers same-key conflict gate, and explicit global skill focus widens project filter', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-mcp-r5.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  let refreshMode = 'none';
  let conflictNext = true;
  const upsertPayloads = [];
  let servers = [
    {
      id: 'claude-code:user::masked-url:1', engine: 'claude-code', name: 'masked-url', scope: 'user', transport: 'http', enabled: true,
      url: 'https://api.example.com/***/mcp', hasUrlSecrets: true, hasUrlCredentialRefs: true,
      env: [{ key: 'SHARED', isEnvRef: false, preview: '••••••••', configured: true }],
      headers: [{ key: 'SHARED', isEnvRef: false, preview: '••••••••', configured: true }],
      configPath: '/Users/test/.claude.json', resolvedConfigPath: '/Users/test/.claude.json',
      configFormat: 'claude-json', configFingerprint: 'v1:r5:fp1', targetFingerprint: 'hmac-target-v1',
      writable: true, toggleCapability: 'unsupported',
    },
  ];

  const makeSnap = () => ({
    projects: [{ id: 'p1', name: 'Proj1' }],
    selectedProjectId: 'p1',
    engines: [
      {
        engine: 'claude-code', displayName: 'Claude', shortName: 'Claude', iconKey: 'claude', enabled: true, installed: true,
        tier: 'managed', discover: true, nativeWrite: true, nativeToggle: 'unsupported', supportedTransports: ['stdio', 'http', 'sse'], supportsCwd: true,
        reloadBehavior: 'new_session', accountSharing: 'host_shared', accountSharingNote: 'host',
        userConfigPath: '/Users/test/.claude.json', userConfigExists: true, userConfigFingerprint: servers[0].configFingerprint, userConfigWritable: true,
        counts: { total: servers.length, enabled: servers.length, disabled: 0, errors: 0 },
      },
    ],
    servers,
    diagnostics: [],
    version: `r5-${refreshMode}-${servers[0].configFingerprint}-${servers[0].targetFingerprint}`,
    scannedAt: new Date().toISOString(),
  });

  const cockpitSnapshot = {
    available: true,
    project: { id: 'p1', name: 'Proj1' },
    agents: [{ id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ engine: 'claude-code', routeKind: 'official', routeLabel: 'Claude', quotaState: 'unsupported', modelCount: 1, skillCount: 1, skillErrorCount: 0, skillVersion: 'sv1' }],
    items: [],
  };

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === '/api/v1/events') return new Response(new ReadableStream({ start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (p === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (p === '/api/v1/cockpit') return Response.json(cockpitSnapshot);
    if (p === '/api/v1/cockpit/skills') {
      return Response.json({
        projects: [{ id: 'p1', name: 'Proj1' }],
        selectedProjectId: 'p1',
        engines: {
          'claude-code': { skillVersion: 'sv1', counts: { total: 1, enabled: 1, disabled: 0, errors: 0, shadowed: 0 } },
          codex: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
          agy: { counts: { total: 0, enabled: 0, disabled: 0, errors: 0, shadowed: 0 } },
        },
        skills: [
          { id: 'g-only-1', engine: 'claude-code', name: 'global-chip-skill', description: 'g', scope: 'user', origin: 'user_installed', originPath: '/u', resolvedPath: '/u', entryFilePath: '/u/SKILL.md', isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'native_global' },
        ],
        diagnostics: [],
      });
    }
    if (p === '/api/v1/cockpit/skills/content') {
      return Response.json({ skillId: 'g-only-1', file: 'SKILL.md', content: '# Global Chip Skill', size: 19, resolvedPath: '/u/SKILL.md', rootPath: '/u' });
    }
    if (p === '/api/v1/cockpit/mcps') return Response.json(makeSnap());
    if (p === '/api/v1/cockpit/mcps/refresh') {
      if (refreshMode === 'ext-masked-url-changed') {
        // Redacted URL string stays identical, ONLY opaque targetFingerprint changes!
        servers = servers.map(s => ({ ...s, configFingerprint: 'v1:r5:fp2', targetFingerprint: 'hmac-target-v2' }));
      } else if (refreshMode === 'ext-same-key-conflict') {
        servers = servers.map(s => ({ ...s, configFingerprint: 'v1:r5:fp3', targetFingerprint: 'hmac-target-v2' }));
      }
      return Response.json(makeSnap());
    }
    if (p === '/api/v1/cockpit/mcps/upsert') {
      const body = JSON.parse(options.body);
      upsertPayloads.push(body);
      if (conflictNext) {
        conflictNext = false;
        return Response.json({ error: '配置文件已被外部修改', code: 'MCP_CONFIG_CONFLICT' }, { status: 409 });
      }
      return Response.json({
        result: { engine: body.engine, name: body.name, configPath: '/x', fingerprint: body.expectedFingerprint, notice: '已保存', server: servers[0] },
        snapshot: makeSnap(),
      });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-mcp-r5.invalid', 'tok'), document.querySelector('#app'), () => {}, () => {}, cockpitSnapshot, undefined, undefined, { pollIntervalMs: 5000 });
  t.after(() => { app.stop(); dom.window.close(); for (const [k, v] of originals) globalThis[k] = v; });

  const until = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM timeout'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();

  // P2-R5-03: Filter Skills to "project" (empty list), then explicitly open global-chip-skill -> filter must widen to 'all' so BOTH list and detail show it!
  document.querySelector('[data-rail-skills]').click();
  await until(() => document.querySelector('.skills-detail')?.textContent?.includes('global-chip-skill'));
  const sf = document.querySelector('[data-skills-filter]');
  sf.value = 'project';
  sf.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('[data-skills-filter]')?.value === 'project' && Boolean(document.querySelector('.skills-detail.is-empty')));
  // Simulate clicking a session skill chip opening global-chip-skill while project filter was active
  app.skillsCtrl.open(undefined, 'global-chip-skill');
  await until(() => document.querySelector('[data-skills-filter]')?.value === 'all' && document.querySelector('.skills-list-pane')?.textContent?.includes('global-chip-skill'));
  assert.ok(document.querySelector('.skills-detail')?.textContent?.includes('global-chip-skill'));

  // P1-R5-02: 409 reload detects external masked URL path change via opaque targetFingerprint even when redacted URL string is identical!
  document.querySelector('[data-capabilities-mode="mcps"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-edit="claude-code:user::masked-url:1"]')));
  document.querySelector('[data-mcp-edit="claude-code:user::masked-url:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-add-kv="headers"]')));
  document.querySelector('[data-mcp-add-kv="headers"]').click();
  await until(() => document.querySelectorAll('[data-mcp-kv-kind="headers"][data-mcp-kv-field="key"]').length === 2);
  const hKeys = document.querySelectorAll('[data-mcp-kv-kind="headers"][data-mcp-kv-field="key"]');
  const hVals = document.querySelectorAll('[data-mcp-kv-kind="headers"][data-mcp-kv-field="value"]');
  hKeys[1].value = 'X-New';
  hKeys[1].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  hVals[0].value = 'new-secret';
  hVals[0].dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  conflictNext = true;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshMode = 'ext-masked-url-changed';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmCredentialRetarget"]')));
  const blockedBefore = upsertPayloads.length;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('外部已变更执行目标'));
  assert.equal(upsertPayloads.length, blockedBefore, 'P1-R5-02: must block save when masked URL path changed externally');
  document.querySelector('[data-mcp-editor-cancel]').click();

  // P2-R5-01: Same key SHARED conflicts in BOTH env and headers -> restoring env:SHARED to keep MUST NOT clear headers:SHARED conflict gate!
  await until(() => Boolean(document.querySelector('[data-mcp-edit="claude-code:user::masked-url:1"]')));
  document.querySelector('[data-mcp-edit="claude-code:user::masked-url:1"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-action="replace"][data-mcp-kv-kind="env"]')));
  document.querySelector('[data-mcp-kv-action="replace"][data-mcp-kv-kind="env"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-action="replace"][data-mcp-kv-kind="headers"]')));
  document.querySelector('[data-mcp-kv-action="replace"][data-mcp-kv-kind="headers"]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-kv-field="value"][data-mcp-kv-kind="headers"]')));
  const ev = document.querySelector('[data-mcp-kv-field="value"][data-mcp-kv-kind="env"]');
  const hv = document.querySelector('[data-mcp-kv-field="value"][data-mcp-kv-kind="headers"]');
  ev.value = 'e1';
  ev.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  hv.value = 'h1';
  hv.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  conflictNext = true;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-reload-fingerprint]')));
  refreshMode = 'ext-same-key-conflict';
  document.querySelector('[data-mcp-reload-fingerprint]').click();
  await until(() => Boolean(document.querySelector('[data-mcp-field="confirmMergeConflicts"]')));
  // Resolve ONLY env:SHARED via "还原保留"
  document.querySelector('[data-mcp-kv-action="keep"][data-mcp-kv-kind="env"]').click();
  await until(() => !document.querySelector('[data-mcp-kv-action="keep"][data-mcp-kv-kind="env"]'));
  // headers:SHARED conflict MUST still keep confirmMergeConflicts visible and block save!
  assert.equal(Boolean(document.querySelector('[data-mcp-field="confirmMergeConflicts"]')), true, 'P2-R5-01: resolving env:SHARED must NOT clear headers:SHARED conflict gate');
  const blockedHeader = upsertPayloads.length;
  document.querySelector('[data-mcp-editor-save]').click();
  await until(() => document.querySelector('[data-mcp-workspace]')?.textContent?.includes('请求头 SHARED'));
  assert.equal(upsertPayloads.length, blockedHeader, 'P2-R5-01: unresolved headers:SHARED must still block save');
});
